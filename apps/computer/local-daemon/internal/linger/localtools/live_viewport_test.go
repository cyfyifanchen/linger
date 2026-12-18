package localtools

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func makeTestJPEG(t *testing.T, width, height int, fill color.RGBA) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, width, height))
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			img.SetRGBA(x, y, fill)
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 80}); err != nil {
		t.Fatalf("encode test jpeg: %v", err)
	}
	return buf.Bytes()
}

func testLiveViewportFixture(t *testing.T) (*takeoverBridge, *Manager, *operation, takeoverRun) {
	t.Helper()
	m := &Manager{
		goos:       "darwin",
		operations: map[*operation]bool{},
	}
	b := &takeoverBridge{
		manager: m,
		secret:  "0123456789abcdef0123456789abcdef",
	}
	m.takeover = b
	run := takeoverRun{
		RunID:        "run_1",
		ContextKey:   `["meta","agent_1","room","room_1"]`,
		TenantID:     "tenant_1",
		OwnerActorID: "actor_owner",
		ComputerID:   "comp_1",
		AgentID:      "agent_1",
		AgentActorID: "actor_agent_1",
		TaskID:       "task_1",
	}
	gate := newPauseGate(10 * time.Minute)
	t.Cleanup(gate.Close)
	op := &operation{
		manager: m,
		spec: provider.OperationSpec{
			ExecutionRunRef: run.RunID,
			ScopeID:         run.ContextKey,
			TenantID:        run.TenantID,
			OwnerActorID:    run.OwnerActorID,
			ComputerID:      run.ComputerID,
			AgentID:         run.AgentID,
		},
		label:               "linger-op-1",
		pauseGate:           gate,
		viewportSessionID:   "vp_test_1",
		viewportCaptureSlot: make(chan struct{}, 1),
	}
	m.operations[op] = true
	return b, m, op, run
}

func postBridge(b *takeoverBridge, path string, body any, auth bool) *httptest.ResponseRecorder {
	raw, _ := json.Marshal(body)
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(raw))
	if auth {
		req.Header.Set("Authorization", "Bearer "+b.secret)
	}
	w := httptest.NewRecorder()
	b.ServeHTTP(w, req)
	return w
}

func TestLiveViewportDiscoveryZeroCaptureOverhead(t *testing.T) {
	t.Parallel()
	b, m, op, run := testLiveViewportFixture(t)
	var captureCalls atomic.Int32
	m.captureLiveViewportFrameFn = func(_ context.Context, _ *operation, _ liveViewportCaptureSpec) ([]byte, int, int, error) {
		captureCalls.Add(1)
		return makeTestJPEG(t, 640, 400, color.RGBA{R: 30, G: 90, B: 180, A: 255}), 640, 400, nil
	}

	req := liveViewportRequest{
		PhoneID:   "phone_1",
		SessionID: "sess_1",
		RoomID:    "room_1",
		Runs:      []takeoverRun{run},
	}

	// Missing auth must be rejected.
	if w := postBridge(b, "/live-viewport", req, false); w.Code != http.StatusForbidden {
		t.Fatalf("unauthenticated status = %d, want 403", w.Code)
	}

	// Operation with no desktop or browser activity returns viewport=null and zero captures.
	w := postBridge(b, "/live-viewport", req, true)
	if w.Code != http.StatusOK {
		t.Fatalf("idle discovery status = %d, want 200", w.Code)
	}
	var idleResp liveViewportResponse
	if err := json.Unmarshal(w.Body.Bytes(), &idleResp); err != nil {
		t.Fatalf("decode idle response: %v", err)
	}
	if idleResp.Viewport != nil {
		t.Fatalf("expected nil viewport when idle, got %+v", idleResp.Viewport)
	}

	// Activate desktop window + sanitized summary.
	m.recordComputerUseWindow(op, 420, "com.apple.Notes", "Notes", 9001)
	op.setViewportSummary(sanitizeProgressSummary("Searching notes for travel itinerary"))

	w = postBridge(b, "/live-viewport", req, true)
	if w.Code != http.StatusOK {
		t.Fatalf("active discovery status = %d, want 200", w.Code)
	}
	var resp liveViewportResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode active response: %v", err)
	}
	if resp.Viewport == nil {
		t.Fatal("expected active viewport")
	}
	v := resp.Viewport
	if v.Mode != "observing" || v.SessionID != "vp_test_1" || v.RunID != "run_1" || v.TaskID != "task_1" ||
		v.AgentActorID != "actor_agent_1" || v.Source != "desktop_window" || v.AppName != "Notes" ||
		v.BundleID != "com.apple.Notes" || v.Summary != "Searching notes for travel itinerary" ||
		v.Paused || v.PauseBudgetRemainingSec != 600 || !v.CanPause || !v.CanObserveFrame || v.CanTakeover {
		t.Fatalf("unexpected viewport state: %+v", v)
	}
	if got := captureCalls.Load(); got != 0 {
		t.Fatalf("discovery triggered %d frame captures, want 0", got)
	}

	// Takeover handoff preempts observing mode while preserving sessionId.
	b.mu.Lock()
	b.current = &handoff{
		ctx:     t.Context(),
		run:     normalizeRunKey(run),
		id:      "tk_1",
		origin:  "https://example.com",
		kind:    "login_required",
		status:  "pending",
		expires: time.Now().Add(5 * time.Minute),
		done:    make(chan struct{}),
	}
	b.mu.Unlock()

	w = postBridge(b, "/live-viewport", req, true)
	if w.Code != http.StatusOK {
		t.Fatalf("takeover discovery status = %d, want 200", w.Code)
	}
	var tkResp liveViewportResponse
	if err := json.Unmarshal(w.Body.Bytes(), &tkResp); err != nil {
		t.Fatalf("decode takeover response: %v", err)
	}
	if tkResp.Viewport == nil || tkResp.Viewport.Mode != "takeover" || !tkResp.Viewport.CanTakeover ||
		tkResp.Viewport.CanObserveFrame || tkResp.Viewport.CanPause || tkResp.Viewport.SessionID != "vp_test_1" ||
		tkResp.Viewport.Takeover == nil || tkResp.Viewport.Takeover.ID != "tk_1" || tkResp.Viewport.Takeover.TaskID != "task_1" {
		t.Fatalf("unexpected takeover viewport state: %+v", tkResp.Viewport)
	}

	// Frame and control requests return 409 Conflict during takeover.
	frameReq := liveViewportFrameRequest{
		PhoneID:           "phone_1",
		SessionID:         "sess_1",
		RoomID:            "room_1",
		ViewportSessionID: "vp_test_1",
		Runs:              []takeoverRun{run},
	}
	if w := postBridge(b, "/live-viewport/frame", frameReq, true); w.Code != http.StatusConflict {
		t.Fatalf("frame during takeover status = %d, want 409", w.Code)
	}
	ctrlReq := liveViewportControlRequest{
		PhoneID:           "phone_1",
		SessionID:         "sess_1",
		RoomID:            "room_1",
		ViewportSessionID: "vp_test_1",
		Runs:              []takeoverRun{run},
		Action:            "pause",
	}
	if w := postBridge(b, "/live-viewport/control", ctrlReq, true); w.Code != http.StatusConflict {
		t.Fatalf("control during takeover status = %d, want 409", w.Code)
	}

	// Closing the operation clears discovery and turns session requests into 410 Gone.
	b.mu.Lock()
	b.current = nil
	b.mu.Unlock()
	op.mu.Lock()
	op.closing = true
	op.mu.Unlock()

	w = postBridge(b, "/live-viewport", req, true)
	var closedResp liveViewportResponse
	_ = json.Unmarshal(w.Body.Bytes(), &closedResp)
	if closedResp.Viewport != nil {
		t.Fatalf("expected nil viewport after closing, got %+v", closedResp.Viewport)
	}
	if w := postBridge(b, "/live-viewport/frame", frameReq, true); w.Code != http.StatusGone {
		t.Fatalf("frame after close status = %d, want 410", w.Code)
	}
	if w := postBridge(b, "/live-viewport/control", ctrlReq, true); w.Code != http.StatusGone {
		t.Fatalf("control after close status = %d, want 410", w.Code)
	}
}

func TestLiveViewportFrameOnDemandETagResizeAndErrors(t *testing.T) {
	t.Parallel()
	b, m, op, run := testLiveViewportFixture(t)
	op.recordViewportUserChrome(&browserConnection{BrowserExecutable: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"})

	frameA := makeTestJPEG(t, 1280, 720, color.RGBA{R: 12, G: 34, B: 56, A: 255})
	frameB := makeTestJPEG(t, 1280, 720, color.RGBA{R: 200, G: 100, B: 20, A: 255})
	var current atomic.Value
	current.Store(frameA)
	var failCapture atomic.Bool
	m.captureLiveViewportFrameFn = func(_ context.Context, _ *operation, spec liveViewportCaptureSpec) ([]byte, int, int, error) {
		if failCapture.Load() {
			return nil, 0, 0, errors.New("window minimized")
		}
		if spec.Source != liveViewportSourceUserChrome || spec.BundleID != "com.google.Chrome" {
			t.Errorf("unexpected capture spec: %+v", spec)
		}
		raw := current.Load().([]byte)
		return normalizeLiveViewportJPEG(raw, spec.MaxWidth, spec.Quality)
	}

	req := liveViewportFrameRequest{
		PhoneID:           "phone_1",
		SessionID:         "sess_1",
		RoomID:            "room_1",
		ViewportSessionID: "vp_test_1",
		Runs:              []takeoverRun{run},
		MaxWidth:          640,
		Quality:           70,
	}

	// First frame returns 200 image/jpeg downscaled to maxWidth=640 (640x360).
	w := postBridge(b, "/live-viewport/frame", req, true)
	if w.Code != http.StatusOK {
		t.Fatalf("first frame status = %d, want 200", w.Code)
	}
	if ct := w.Header().Get("Content-Type"); ct != "image/jpeg" {
		t.Fatalf("Content-Type = %q, want image/jpeg", ct)
	}
	if w.Header().Get("X-Frame-Width") != "640" || w.Header().Get("X-Frame-Height") != "360" || w.Header().Get("X-Frame-Version") != "1" {
		t.Fatalf("unexpected frame headers: W=%q H=%q V=%q", w.Header().Get("X-Frame-Width"), w.Header().Get("X-Frame-Height"), w.Header().Get("X-Frame-Version"))
	}
	etag1 := w.Header().Get("ETag")
	if etag1 == "" {
		t.Fatal("missing ETag on frame response")
	}
	dim, err := jpeg.DecodeConfig(bytes.NewReader(w.Body.Bytes()))
	if err != nil || dim.Width != 640 || dim.Height != 360 {
		t.Fatalf("decoded jpeg = (%dx%d, %v), want 640x360", dim.Width, dim.Height, err)
	}

	// Identical frame with matching If-None-Match returns 304 with zero body.
	req.IfNoneMatch = etag1
	w = postBridge(b, "/live-viewport/frame", req, true)
	if w.Code != http.StatusNotModified || w.Body.Len() != 0 || w.Header().Get("ETag") != etag1 {
		t.Fatalf("If-None-Match 304 response = (%d, len=%d, etag=%q)", w.Code, w.Body.Len(), w.Header().Get("ETag"))
	}

	// Identical frame with matching sinceVersion also returns 304.
	req.IfNoneMatch = ""
	req.SinceVersion = 1
	w = postBridge(b, "/live-viewport/frame", req, true)
	if w.Code != http.StatusNotModified || w.Body.Len() != 0 {
		t.Fatalf("sinceVersion 304 response = (%d, len=%d)", w.Code, w.Body.Len())
	}

	// Changed frame bumps version to 2 and returns 200 image/jpeg.
	current.Store(frameB)
	req.IfNoneMatch = etag1
	req.SinceVersion = 1
	w = postBridge(b, "/live-viewport/frame", req, true)
	if w.Code != http.StatusOK || w.Header().Get("X-Frame-Version") != "2" || w.Header().Get("ETag") == etag1 {
		t.Fatalf("changed frame response = (%d, V=%q, ETag=%q)", w.Code, w.Header().Get("X-Frame-Version"), w.Header().Get("ETag"))
	}

	// Transient capture failure returns 409 Conflict (never 404).
	failCapture.Store(true)
	if w := postBridge(b, "/live-viewport/frame", req, true); w.Code != http.StatusConflict {
		t.Fatalf("capture failure status = %d, want 409", w.Code)
	}

	// Unknown session returns 410 Gone (never 404).
	req.ViewportSessionID = "vp_unknown"
	if w := postBridge(b, "/live-viewport/frame", req, true); w.Code != http.StatusGone {
		t.Fatalf("unknown session status = %d, want 410", w.Code)
	}
}

func TestLiveViewportAgentBrowserReadOnlyCDP(t *testing.T) {
	t.Parallel()
	testJPEG := makeTestJPEG(t, 1200, 800, color.RGBA{R: 40, G: 160, B: 80, A: 255})
	var methods []string
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	cdpServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		for {
			var req struct {
				ID        uint64          `json:"id"`
				SessionID string          `json:"sessionId"`
				Method    string          `json:"method"`
				Params    json.RawMessage `json:"params"`
			}
			if err := conn.ReadJSON(&req); err != nil {
				return
			}
			methods = append(methods, req.Method)
			switch req.Method {
			case "Target.getTargets":
				_ = conn.WriteJSON(map[string]any{
					"id": req.ID,
					"result": map[string]any{
						"targetInfos": []map[string]any{
							{"type": "page", "targetId": "target_page_1", "url": "https://example.com/search"},
						},
					},
				})
			case "Target.attachToTarget":
				_ = conn.WriteJSON(map[string]any{
					"id":     req.ID,
					"result": map[string]any{"sessionId": "cdp_ro_1"},
				})
			case "Page.captureScreenshot":
				_ = conn.WriteJSON(map[string]any{
					"id":        req.ID,
					"sessionId": req.SessionID,
					"result":    map[string]any{"data": base64.StdEncoding.EncodeToString(testJPEG)},
				})
			case "Target.detachFromTarget":
				_ = conn.WriteJSON(map[string]any{"id": req.ID, "result": map[string]any{}})
			default:
				t.Errorf("unexpected mutating/unsolicited CDP method %q", req.Method)
			}
		}
	}))
	defer cdpServer.Close()

	b, _, op, run := testLiveViewportFixture(t)
	wsURL := "ws" + strings.TrimPrefix(cdpServer.URL, "http")
	op.recordViewportAgentBrowser(&nativeBrowser{
		webSocketEndpoint: wsURL,
		done:              make(chan struct{}),
	}, nil)
	op.pages.setTargetID("target_page_1")

	w := postBridge(b, "/live-viewport/frame", liveViewportFrameRequest{
		PhoneID:           "phone_1",
		SessionID:         "sess_1",
		RoomID:            "room_1",
		ViewportSessionID: "vp_test_1",
		Runs:              []takeoverRun{run},
		MaxWidth:          600,
		Quality:           70,
	}, true)
	if w.Code != http.StatusOK {
		t.Fatalf("read-only CDP frame status = %d, want 200", w.Code)
	}
	if w.Header().Get("X-Frame-Width") != "600" || w.Header().Get("X-Frame-Height") != "400" {
		t.Fatalf("unexpected scaled dimensions: %sx%s", w.Header().Get("X-Frame-Width"), w.Header().Get("X-Frame-Height"))
	}
	joined := strings.Join(methods, ",")
	if !strings.Contains(joined, "Target.getTargets,Target.attachToTarget,Page.captureScreenshot") {
		t.Fatalf("unexpected CDP call sequence: %v", methods)
	}
}

func TestLiveViewportControlPauseResumeAndBudget(t *testing.T) {
	t.Parallel()
	b, _, op, run := testLiveViewportFixture(t)
	now := time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)
	op.pauseGate.now = func() time.Time { return now }
	op.recordViewportUserChrome(nil)

	ctrl := func(action string) *httptest.ResponseRecorder {
		return postBridge(b, "/live-viewport/control", liveViewportControlRequest{
			PhoneID:           "phone_1",
			SessionID:         "sess_1",
			RoomID:            "room_1",
			ViewportSessionID: "vp_test_1",
			Runs:              []takeoverRun{run},
			Action:            action,
		}, true)
	}

	// Invalid action returns 400.
	if w := ctrl("stop"); w.Code != http.StatusBadRequest {
		t.Fatalf("invalid action status = %d, want 400", w.Code)
	}

	// Pause succeeds and reports full 600s budget.
	w := ctrl("pause")
	if w.Code != http.StatusOK {
		t.Fatalf("pause status = %d, want 200", w.Code)
	}
	var res liveViewportControlResponse
	if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil {
		t.Fatalf("decode pause response: %v", err)
	}
	if !res.Paused || res.PauseBudgetRemainingSec != 600 {
		t.Fatalf("pause response = %+v, want paused=true, remaining=600", res)
	}

	// Advance 35s while paused -> idempotent pause returns 565s remaining.
	now = now.Add(35 * time.Second)
	w = ctrl("pause")
	_ = json.Unmarshal(w.Body.Bytes(), &res)
	if w.Code != http.StatusOK || !res.Paused || res.PauseBudgetRemainingSec != 565 {
		t.Fatalf("idempotent pause response = (%d, %+v), want (200, paused=true, remaining=565)", w.Code, res)
	}

	// Resume succeeds, bumps revision, preserves remaining budget.
	w = ctrl("resume")
	_ = json.Unmarshal(w.Body.Bytes(), &res)
	if w.Code != http.StatusOK || res.Paused || res.PauseBudgetRemainingSec != 565 || op.pauseGate.Revision() != 1 {
		t.Fatalf("resume response = (%d, %+v, rev=%d)", w.Code, res, op.pauseGate.Revision())
	}

	// Exhaust budget -> next pause returns 409 Conflict and does NOT enter paused state.
	op.pauseGate.mu.Lock()
	op.pauseGate.totalPaused = op.pauseGate.maxPause
	op.pauseGate.mu.Unlock()
	if w := ctrl("pause"); w.Code != http.StatusConflict {
		t.Fatalf("exhausted budget pause status = %d, want 409", w.Code)
	}
	if op.pauseGate.IsPaused() {
		t.Fatal("pauseGate must not enter paused state when budget is exhausted")
	}
}
