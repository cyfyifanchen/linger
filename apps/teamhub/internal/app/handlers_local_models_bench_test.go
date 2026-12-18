package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type fakeBenchLocalComputerManager struct {
	fakeLocalComputerManager
	startResult   roomagent.LocalModelBenchStartResult
	startErr      error
	cancelResult  roomagent.LocalModelBenchCancelResult
	cancelErr     error
	historyResult *nodeservicesinternal.LocalModelBenchHistory
	historyErr    error
	streamResp    *http.Response
	streamErr     error
	openStreamFn  func(ctx context.Context, req roomagent.LocalModelBenchStreamRequest) (*http.Response, error)

	startCalls   int
	cancelCalls  int
	streamCalls  int
	historyCalls int
	lastStart    roomagent.LocalModelBenchStartCommand
	lastCancel   roomagent.LocalModelBenchCancelCommand
	lastStream   roomagent.LocalModelBenchStreamRequest
}

func (f *fakeBenchLocalComputerManager) StartLocalModelBenchmark(_ context.Context, cmd roomagent.LocalModelBenchStartCommand) (roomagent.LocalModelBenchStartResult, error) {
	f.startCalls++
	f.lastStart = cmd
	return f.startResult, f.startErr
}

func (f *fakeBenchLocalComputerManager) CancelLocalModelBenchmark(_ context.Context, cmd roomagent.LocalModelBenchCancelCommand) (roomagent.LocalModelBenchCancelResult, error) {
	f.cancelCalls++
	f.lastCancel = cmd
	return f.cancelResult, f.cancelErr
}

func (f *fakeBenchLocalComputerManager) OpenLocalModelBenchmarkStream(ctx context.Context, req roomagent.LocalModelBenchStreamRequest) (*http.Response, error) {
	f.streamCalls++
	f.lastStream = req
	if f.openStreamFn != nil {
		return f.openStreamFn(ctx, req)
	}
	return f.streamResp, f.streamErr
}

func (f *fakeBenchLocalComputerManager) GetLocalModelBenchmarkHistory(_ context.Context, _ roomagent.LocalModelBenchHistoryCommand) (*nodeservicesinternal.LocalModelBenchHistory, error) {
	f.historyCalls++
	return f.historyResult, f.historyErr
}

func newBenchTestContext(method, path, body, viewerActorID string, params any) (*gin.Context, *httptest.ResponseRecorder) {
	gin.SetMode(gin.TestMode)
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	c.Request = req
	c.Params = gin.Params{
		{Key: "tenantId", Value: "tenant_1"},
		{Key: "computerId", Value: "computer_1"},
		{Key: "modelId", Value: "qwen3-4b:Q4_K_M"},
	}
	c.Set("request_id", "req-bench")
	c.Set(principalKey, principal{
		Session: store.GetActiveSessionRow{HumanTenantID: "tenant_1", HumanActorID: viewerActorID},
	})
	if params != nil {
		c.Set(contractParamsKey, params)
	}
	return c, rec
}

func TestLocalModelBenchmarkOwnerAuthorizationAndErrors(t *testing.T) {
	now := time.Now().UTC()
	seen := now.Add(-5 * time.Second)
	computer := agentruntimestate.LocalComputer{
		ComputerID: "computer_1",
		Status:     "online",
		LastSeenAt: &seen,
		Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
	}

	t.Run("non-owner receives 403 LOCAL_MODEL_ACTION_FORBIDDEN across all 4 endpoints", func(t *testing.T) {
		mgr := &fakeBenchLocalComputerManager{}
		a := &App{
			logger:                  slog.Default(),
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: computer},
			localComputers:          mgr,
		}

		c1, r1 := newBenchTestContext(http.MethodPost, "/benchmark", `{"tests":["throughput"],"preset":"quick"}`, "actor_other", nil)
		a.startLocalComputerModelBenchmark(c1)
		c2, r2 := newBenchTestContext(http.MethodPost, "/benchmark/cancel", `{}`, "actor_other", nil)
		a.cancelLocalComputerModelBenchmark(c2)
		c3, r3 := newBenchTestContext(http.MethodGet, "/benchmark/stream", "", "actor_other", httpapi.StreamLocalComputerModelBenchmarkParams{})
		a.streamLocalComputerModelBenchmark(c3)
		c4, r4 := newBenchTestContext(http.MethodGet, "/benchmark/history", "", "actor_other", nil)
		a.getLocalComputerModelBenchmarkHistory(c4)

		for name, rec := range map[string]*httptest.ResponseRecorder{"start": r1, "cancel": r2, "stream": r3, "history": r4} {
			if rec.Code != http.StatusForbidden {
				t.Fatalf("%s status = %d, want 403 body=%s", name, rec.Code, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), "LOCAL_MODEL_ACTION_FORBIDDEN") {
				t.Fatalf("%s body = %s, want LOCAL_MODEL_ACTION_FORBIDDEN", name, rec.Body.String())
			}
		}
		if mgr.startCalls+mgr.cancelCalls+mgr.streamCalls+mgr.historyCalls != 0 {
			t.Fatal("non-owner must never reach Agent Service")
		}
	})

	t.Run("maps benchmark refusal and gateway errors cleanly", func(t *testing.T) {
		cases := []struct {
			name       string
			result     roomagent.LocalModelBenchStartResult
			err        error
			wantStatus int
			wantCode   string
		}{
			{
				name:       "SLOTS_BUSY",
				result:     roomagent.LocalModelBenchStartResult{Refusal: &roomagent.LocalModelBenchRefusal{Code: "SLOTS_BUSY", Detail: "chat active"}},
				wantStatus: http.StatusConflict,
				wantCode:   "LOCAL_MODEL_SLOTS_BUSY",
			},
			{
				name:       "MODEL_IDLE",
				result:     roomagent.LocalModelBenchStartResult{Refusal: &roomagent.LocalModelBenchRefusal{Code: "MODEL_IDLE"}},
				wantStatus: http.StatusConflict,
				wantCode:   "LOCAL_MODEL_IDLE",
			},
			{
				name:       "BENCH_UNSUPPORTED",
				err:        roomagent.ErrLocalModelBenchUnsupported,
				wantStatus: http.StatusUnprocessableEntity,
				wantCode:   "LOCAL_MODEL_BENCH_UNSUPPORTED",
			},
			{
				name:       "BENCH_ALREADY_RUNNING",
				result:     roomagent.LocalModelBenchStartResult{Refusal: &roomagent.LocalModelBenchRefusal{Code: "BENCH_ALREADY_RUNNING"}},
				wantStatus: http.StatusConflict,
				wantCode:   "LOCAL_MODEL_JOB_RUNNING",
			},
			{
				name:       "OFFLINE",
				err:        roomagent.ErrLocalComputerOffline,
				wantStatus: http.StatusServiceUnavailable,
				wantCode:   "LOCAL_COMPUTER_OFFLINE",
			},
			{
				name:       "BENCH_TIMEOUT refusal maps to 504 LOCAL_MODEL_ACTION_UNCONFIRMED",
				result:     roomagent.LocalModelBenchStartResult{Refusal: &roomagent.LocalModelBenchRefusal{Code: "BENCH_TIMEOUT"}},
				wantStatus: http.StatusGatewayTimeout,
				wantCode:   "LOCAL_MODEL_ACTION_UNCONFIRMED",
			},
			{
				name:       "Upstream 502 ErrLocalModelBenchFailed maps to 502 LOCAL_MODEL_ACTION_FAILED",
				err:        roomagent.ErrLocalModelBenchFailed,
				wantStatus: http.StatusBadGateway,
				wantCode:   "LOCAL_MODEL_ACTION_FAILED",
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				mgr := &fakeBenchLocalComputerManager{startResult: tc.result, startErr: tc.err}
				a := &App{
					logger:                  slog.Default(),
					localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: computer},
					localComputers:          mgr,
				}
				c, rec := newBenchTestContext(http.MethodPost, "/benchmark", `{"tests":["throughput"],"preset":"quick"}`, "actor_owner", nil)
				a.startLocalComputerModelBenchmark(c)
				if rec.Code != tc.wantStatus {
					t.Fatalf("status = %d, want %d body=%s", rec.Code, tc.wantStatus, rec.Body.String())
				}
				var body struct {
					Error struct {
						Code string `json:"code"`
					} `json:"error"`
				}
				if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
					t.Fatal(err)
				}
				if body.Error.Code != tc.wantCode {
					t.Fatalf("code = %q, want %q", body.Error.Code, tc.wantCode)
				}
			})
		}
	})

	t.Run("owner SSE proxy streams events and flushes with required headers", func(t *testing.T) {
		ssePayload := "id: run-1:1\nevent: bench.event\ndata: {\"seq\":1,\"event_type\":\"start\"}\n\n: keepalive\n\nid: run-1:2\nevent: bench.event\ndata: {\"seq\":2,\"event_type\":\"done\"}\n\n"
		mgr := &fakeBenchLocalComputerManager{
			streamResp: &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
				Body:       io.NopCloser(strings.NewReader(ssePayload)),
			},
		}
		a := &App{
			logger:                  slog.Default(),
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: computer},
			localComputers:          mgr,
		}
		after := 1
		lastID := "run-1:1"
		c, rec := newBenchTestContext(
			http.MethodGet,
			"/benchmark/stream?after_seq=1",
			"",
			"actor_owner",
			httpapi.StreamLocalComputerModelBenchmarkParams{AfterSeq: &after, LastEventID: &lastID},
		)
		a.streamLocalComputerModelBenchmark(c)

		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		if got := rec.Header().Get("Content-Type"); got != "text/event-stream" {
			t.Fatalf("Content-Type = %q, want text/event-stream", got)
		}
		if got := rec.Header().Get("X-Accel-Buffering"); got != "no" {
			t.Fatalf("X-Accel-Buffering = %q, want no", got)
		}
		if !rec.Flushed {
			t.Fatal("expected SSE response to flush")
		}
		if rec.Body.String() != ssePayload {
			t.Fatalf("proxied SSE body mismatch:\ngot:  %q\nwant: %q", rec.Body.String(), ssePayload)
		}
		if mgr.lastStream.AfterSeq == nil || *mgr.lastStream.AfterSeq != 1 || mgr.lastStream.LastEventID != "run-1:1" {
			t.Fatalf("unexpected upstream stream params: %+v", mgr.lastStream)
		}
	})

	t.Run("owner view exposes benchmark_supported while non-owner view hides it", func(t *testing.T) {
		snap := json.RawMessage(`{"available":true,"observed_at":"2026-12-19T00:00:00Z","pools":[],"models":[],"benchmark_supported":true}`)
		rec := agentruntimestate.LocalModelsRecord{
			ComputerID: "computer_1", DisplayName: "Studio", Status: "online", LastSeenAt: &seen,
			Owner:    agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
			Snapshot: snap,
		}
		ownerView, err := localModelsView(rec, "actor_owner", now)
		if err != nil {
			t.Fatal(err)
		}
		if ownerView.BenchmarkSupported == nil || !*ownerView.BenchmarkSupported {
			t.Fatalf("expected ownerView.BenchmarkSupported=true, got %v", ownerView.BenchmarkSupported)
		}
		otherView, err := localModelsView(rec, "actor_other", now)
		if err != nil {
			t.Fatal(err)
		}
		if otherView.BenchmarkSupported != nil {
			t.Fatalf("expected non-owner BenchmarkSupported omitted, got %v", *otherView.BenchmarkSupported)
		}
	})

	t.Run("SSE proxy terminates promptly when streamsDone closes", func(t *testing.T) {
		pr, pw := io.Pipe()
		mgr := &fakeBenchLocalComputerManager{
			openStreamFn: func(ctx context.Context, _ roomagent.LocalModelBenchStreamRequest) (*http.Response, error) {
				go func() {
					<-ctx.Done()
					_ = pw.CloseWithError(ctx.Err())
				}()
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
					Body:       pr,
				}, nil
			},
		}
		streamsCtx, stopStreams := context.WithCancel(context.Background())
		defer stopStreams()
		a := &App{
			logger:                  slog.Default(),
			streamsDone:             streamsCtx,
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: computer},
			localComputers:          mgr,
		}
		c, _ := newBenchTestContext(
			http.MethodGet,
			"/benchmark/stream",
			"",
			"actor_owner",
			httpapi.StreamLocalComputerModelBenchmarkParams{},
		)

		done := make(chan struct{})
		go func() {
			a.streamLocalComputerModelBenchmark(c)
			close(done)
		}()

		// Write one initial keepalive so the handler enters its read loop, then trigger shutdown.
		if _, err := io.WriteString(pw, ": keepalive\n\n"); err != nil {
			t.Fatal(err)
		}
		stopStreams()

		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("SSE proxy did not exit promptly after streamsDone cancellation")
		}
	})

	t.Run("SSE proxy arms and clears write deadline across every streamed chunk deterministically", func(t *testing.T) {
		pr, pw := io.Pipe()
		mgr := &fakeBenchLocalComputerManager{
			streamResp: &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
				Body:       pr,
			},
		}
		a := &App{
			logger:                  slog.Default(),
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: computer},
			localComputers:          mgr,
		}
		gin.SetMode(gin.TestMode)
		dw := &deadlineRecordingWriter{
			ResponseRecorder: httptest.NewRecorder(),
			clearedCh:        make(chan struct{}, 16),
		}
		c, _ := gin.CreateTestContext(dw)
		c.Request = httptest.NewRequest(http.MethodGet, "/benchmark/stream", nil)
		c.Params = gin.Params{
			{Key: "tenantId", Value: "tenant_1"},
			{Key: "computerId", Value: "computer_1"},
			{Key: "modelId", Value: "qwen3-4b:Q4_K_M"},
		}
		c.Set("request_id", "req-bench-deadline")
		c.Set(principalKey, principal{
			Session: store.GetActiveSessionRow{HumanTenantID: "tenant_1", HumanActorID: "actor_owner"},
		})
		c.Set(contractParamsKey, httpapi.StreamLocalComputerModelBenchmarkParams{})

		writeErrCh := make(chan error, 1)
		go func() {
			waitCleared := func(step string) error {
				select {
				case <-dw.clearedCh:
					return nil
				case <-time.After(2 * time.Second):
					return errors.New("timed out waiting for deadline clear at " + step)
				}
			}
			// Initial header flush clears the write deadline before entering the read loop.
			if err := waitCleared("initial-flush"); err != nil {
				writeErrCh <- err
				_ = pw.Close()
				return
			}
			lines := []string{
				"id: run-1:1\n",
				"event: bench.event\n",
				"data: {\"seq\":1}\n",
				"\n",
				": keepalive\n",
				"\n",
			}
			for _, line := range lines {
				if _, err := io.WriteString(pw, line); err != nil {
					writeErrCh <- err
					_ = pw.Close()
					return
				}
				if err := waitCleared(line); err != nil {
					writeErrCh <- err
					_ = pw.Close()
					return
				}
			}
			_ = pw.Close()
			writeErrCh <- nil
		}()

		a.streamLocalComputerModelBenchmark(c)

		if err := <-writeErrCh; err != nil {
			t.Fatalf("producer failed: %v", err)
		}
		if err := dw.violation(); err != nil {
			t.Fatalf("write deadline transition invariant violated: %v", err)
		}
		if armed, cleared, last := dw.stats(); armed < 7 || cleared < 7 || !last.IsZero() {
			t.Fatalf("expected >=7 armed/cleared deadline pairs ending cleared, got armed=%d cleared=%d last=%v", armed, cleared, last)
		}
		if !strings.Contains(dw.Body.String(), "id: run-1:1") || !strings.Contains(dw.Body.String(), ": keepalive") {
			t.Fatalf("unexpected SSE body: %q", dw.Body.String())
		}
	})

	t.Run("owner start happy path, input validation, and refusal detail scrubbing", func(t *testing.T) {
		mgr := &fakeBenchLocalComputerManager{
			startResult: roomagent.LocalModelBenchStartResult{Accepted: true, RunID: "run-ok-1"},
		}
		a := &App{
			logger:                  slog.Default(),
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: computer},
			localComputers:          mgr,
		}
		noHistory := true
		c, rec := newBenchTestContext(http.MethodPost, "/benchmark", `{"tests":["throughput","accuracy"],"preset":"quick","no_history":true}`, "actor_owner", nil)
		a.startLocalComputerModelBenchmark(c)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200 body=%s", rec.Code, rec.Body.String())
		}
		var startResp httpapi.LocalModelBenchStartResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &startResp); err != nil {
			t.Fatal(err)
		}
		if startResp.Outcome != httpapi.LocalModelBenchStartResponseAccepted || startResp.RunId != "run-ok-1" || startResp.ComputerId != "computer_1" || startResp.ModelId != "qwen3-4b:Q4_K_M" {
			t.Fatalf("unexpected start response: %+v", startResp)
		}
		if mgr.lastStart.NoHistory == nil || *mgr.lastStart.NoHistory != noHistory || len(mgr.lastStart.Tests) != 2 || mgr.lastStart.Preset != "quick" {
			t.Fatalf("unexpected forwarded start command: %+v", mgr.lastStart)
		}

		for _, badBody := range []string{
			`{"tests":["throughput","throughput"],"preset":"quick"}`,
			`{"tests":["unknown"],"preset":"quick"}`,
			`{"tests":[],"preset":"quick"}`,
			`{"tests":["throughput"],"preset":"deep"}`,
		} {
			cBad, recBad := newBenchTestContext(http.MethodPost, "/benchmark", badBody, "actor_owner", nil)
			a.startLocalComputerModelBenchmark(cBad)
			if recBad.Code != http.StatusBadRequest {
				t.Fatalf("body %s -> status %d, want 400 body=%s", badBody, recBad.Code, recBad.Body.String())
			}
		}

		// Refusal detail must scrub user home paths before returning error details.
		scrubMgr := &fakeBenchLocalComputerManager{
			startResult: roomagent.LocalModelBenchStartResult{
				Refusal: &roomagent.LocalModelBenchRefusal{
					Code:   "SLOTS_BUSY",
					Detail: "slot busy while reading /Users/alice/secret/model.gguf",
				},
			},
		}
		aScrub := &App{
			logger:                  slog.Default(),
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: computer},
			localComputers:          scrubMgr,
		}
		cScrub, recScrub := newBenchTestContext(http.MethodPost, "/benchmark", `{"tests":["throughput"],"preset":"quick"}`, "actor_owner", nil)
		aScrub.startLocalComputerModelBenchmark(cScrub)
		if recScrub.Code != http.StatusConflict {
			t.Fatalf("status = %d, want 409", recScrub.Code)
		}
		if strings.Contains(recScrub.Body.String(), "/Users/alice") {
			t.Fatalf("expected user home path scrubbed from refusal detail: %s", recScrub.Body.String())
		}
	})

	t.Run("owner cancel supports empty body, valid run_id, and rejects invalid run_id", func(t *testing.T) {
		mgr := &fakeBenchLocalComputerManager{
			cancelResult: roomagent.LocalModelBenchCancelResult{Cancelled: true, RunID: "run-7"},
		}
		a := &App{
			logger:                  slog.Default(),
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: computer},
			localComputers:          mgr,
		}

		cEmpty, rEmpty := newBenchTestContext(http.MethodPost, "/benchmark/cancel", "", "actor_owner", nil)
		a.cancelLocalComputerModelBenchmark(cEmpty)
		if rEmpty.Code != http.StatusOK || mgr.lastCancel.RunID != "" {
			t.Fatalf("empty cancel status=%d runID=%q body=%s", rEmpty.Code, mgr.lastCancel.RunID, rEmpty.Body.String())
		}

		cValid, rValid := newBenchTestContext(http.MethodPost, "/benchmark/cancel", `{"run_id":"run-7"}`, "actor_owner", nil)
		a.cancelLocalComputerModelBenchmark(cValid)
		if rValid.Code != http.StatusOK || mgr.lastCancel.RunID != "run-7" {
			t.Fatalf("valid cancel status=%d runID=%q body=%s", rValid.Code, mgr.lastCancel.RunID, rValid.Body.String())
		}
		var cancelResp httpapi.LocalModelBenchCancelResponse
		if err := json.Unmarshal(rValid.Body.Bytes(), &cancelResp); err != nil {
			t.Fatal(err)
		}
		if !cancelResp.Cancelled || cancelResp.RunId == nil || *cancelResp.RunId != "run-7" {
			t.Fatalf("unexpected cancel response: %+v", cancelResp)
		}

		oversized := `{"run_id":"` + strings.Repeat("r", 129) + `"}`
		for _, bad := range []string{`{"run_id":"   "}`, oversized} {
			cBad, rBad := newBenchTestContext(http.MethodPost, "/benchmark/cancel", bad, "actor_owner", nil)
			a.cancelLocalComputerModelBenchmark(cBad)
			if rBad.Code != http.StatusBadRequest {
				t.Fatalf("bad cancel %q -> status %d, want 400", bad, rBad.Code)
			}
		}
	})

	t.Run("owner history projects empirical summary entries cleanly", func(t *testing.T) {
		prefill, decode, ttft, ttfo := 420.5, 68.25, 115.0, 210.5
		ctxTok := int64(8192)
		updatedAt := "2026-12-19T00:05:00Z"
		mgr := &fakeBenchLocalComputerManager{
			historyResult: &nodeservicesinternal.LocalModelBenchHistory{
				ModelId:   "qwen3-4b:Q4_K_M",
				UpdatedAt: &updatedAt,
				Entries: []nodeservicesinternal.LocalModelBenchHistoryEntry{
					{
						PrefillTokS:           &prefill,
						DecodeTokS:            &decode,
						TtftMs:                &ttft,
						TtfoMs:                &ttfo,
						ContextTokens:         &ctxTok,
						DeployedContextTokens: 32768,
						Engine:                "polystrata",
						EngineVersion:         "0.5.0",
						Timestamp:             "2026-12-19T00:04:00Z",
						Validity:              nodeservicesinternal.LocalModelBenchValidityValid,
						Confidence:            nodeservicesinternal.LocalModelBenchConfidenceHigh,
					},
				},
			},
		}
		a := &App{
			logger:                  slog.Default(),
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: computer},
			localComputers:          mgr,
		}
		c, rec := newBenchTestContext(http.MethodGet, "/benchmark/history", "", "actor_owner", nil)
		a.getLocalComputerModelBenchmarkHistory(c)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200 body=%s", rec.Code, rec.Body.String())
		}
		var histResp httpapi.LocalModelBenchHistoryResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &histResp); err != nil {
			t.Fatal(err)
		}
		if histResp.ComputerId != "computer_1" || histResp.ModelId != "qwen3-4b:Q4_K_M" || histResp.UpdatedAt == nil || *histResp.UpdatedAt != updatedAt {
			t.Fatalf("unexpected history response header: %+v", histResp)
		}
		if len(histResp.Entries) != 1 || histResp.Entries[0].DecodeTokS == nil || *histResp.Entries[0].DecodeTokS != decode || histResp.Entries[0].DeployedContextTokens != 32768 {
			t.Fatalf("unexpected history entries: %+v", histResp.Entries)
		}
	})

	t.Run("requireOwnedLocalModelBenchComputer enforces 60s offline gate, cross-tenant 404, and modelId format", func(t *testing.T) {
		mgr := &fakeBenchLocalComputerManager{}

		// 1. Stale last_seen (>60s) -> 503 LOCAL_COMPUTER_OFFLINE.
		staleSeen := now.Add(-90 * time.Second)
		staleComputer := computer
		staleComputer.LastSeenAt = &staleSeen
		aStale := &App{
			logger:                  slog.Default(),
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: staleComputer},
			localComputers:          mgr,
		}
		cStale, rStale := newBenchTestContext(http.MethodGet, "/benchmark/history", "", "actor_owner", nil)
		aStale.getLocalComputerModelBenchmarkHistory(cStale)
		if rStale.Code != http.StatusServiceUnavailable || !strings.Contains(rStale.Body.String(), "LOCAL_COMPUTER_OFFLINE") {
			t.Fatalf("stale computer status=%d body=%s, want 503 LOCAL_COMPUTER_OFFLINE", rStale.Code, rStale.Body.String())
		}

		// 2. Cross-tenant computer -> 404 NOT_FOUND.
		otherTenantComputer := computer
		otherTenantComputer.Owner.TenantID = "tenant_other"
		aOtherTenant := &App{
			logger:                  slog.Default(),
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: otherTenantComputer},
			localComputers:          mgr,
		}
		cOtherTenant, rOtherTenant := newBenchTestContext(http.MethodGet, "/benchmark/history", "", "actor_owner", nil)
		aOtherTenant.getLocalComputerModelBenchmarkHistory(cOtherTenant)
		if rOtherTenant.Code != http.StatusNotFound {
			t.Fatalf("cross-tenant computer status=%d body=%s, want 404", rOtherTenant.Code, rOtherTenant.Body.String())
		}

		// 3. Invalid modelId -> 400 INVALID_REQUEST.
		aValid := &App{
			logger:                  slog.Default(),
			localModelRuntimeReader: &fakeLocalModelRuntimeReader{computer: computer},
			localComputers:          mgr,
		}
		cBadModel, rBadModel := newBenchTestContext(http.MethodGet, "/benchmark/history", "", "actor_owner", nil)
		cBadModel.Params = gin.Params{
			{Key: "tenantId", Value: "tenant_1"},
			{Key: "computerId", Value: "computer_1"},
			{Key: "modelId", Value: "../escape"},
		}
		aValid.getLocalComputerModelBenchmarkHistory(cBadModel)
		if rBadModel.Code != http.StatusBadRequest {
			t.Fatalf("invalid modelId status=%d body=%s, want 400", rBadModel.Code, rBadModel.Body.String())
		}
		if mgr.historyCalls != 0 {
			t.Fatalf("gateway must not be called on rejected pre-checks, got %d calls", mgr.historyCalls)
		}
	})
}

type deadlineRecordingWriter struct {
	*httptest.ResponseRecorder
	clearedCh    chan struct{}
	mu           sync.Mutex
	deadline     time.Time
	armedCount   int
	clearedCount int
	violationErr error
}

func (d *deadlineRecordingWriter) SetWriteDeadline(t time.Time) error {
	d.mu.Lock()
	d.deadline = t
	if t.IsZero() {
		d.clearedCount++
		select {
		case d.clearedCh <- struct{}{}:
		default:
		}
	} else {
		d.armedCount++
	}
	d.mu.Unlock()
	return nil
}

func (d *deadlineRecordingWriter) Write(p []byte) (int, error) {
	d.mu.Lock()
	if d.deadline.IsZero() && d.violationErr == nil {
		d.violationErr = errors.New("write occurred without an armed write deadline")
	}
	d.mu.Unlock()
	return d.ResponseRecorder.Write(p)
}

func (d *deadlineRecordingWriter) Flush() {
	d.mu.Lock()
	if d.deadline.IsZero() && d.violationErr == nil {
		d.violationErr = errors.New("flush occurred without an armed write deadline")
	}
	d.mu.Unlock()
	d.ResponseRecorder.Flush()
}

func (d *deadlineRecordingWriter) violation() error {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.violationErr
}

func (d *deadlineRecordingWriter) stats() (int, int, time.Time) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.armedCount, d.clearedCount, d.deadline
}
