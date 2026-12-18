package localtools

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"math"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

const (
	liveViewportSourceAgentBrowser  = "agent_browser"
	liveViewportSourceDesktopWindow = "desktop_window"
	liveViewportSourceUserChrome    = "user_chrome"

	liveViewportModeObserving = "observing"
	liveViewportModeTakeover  = "takeover"

	liveViewportDefaultMaxWidth = 960
	liveViewportMinMaxWidth     = 240
	liveViewportMaxMaxWidth     = 1280
	liveViewportDefaultQuality  = 70
	liveViewportMinQuality      = 30
	liveViewportMaxQuality      = 90
	liveViewportMaxFrameBytes   = 2 << 20
	liveViewportCaptureTimeout  = 4 * time.Second
)

type liveViewportRequest struct {
	PhoneID   string        `json:"phoneId"`
	SessionID string        `json:"sessionId"`
	RoomID    string        `json:"roomId"`
	Runs      []takeoverRun `json:"runs"`
}

type liveViewportFrameRequest struct {
	PhoneID           string        `json:"phoneId"`
	SessionID         string        `json:"sessionId"`
	RoomID            string        `json:"roomId"`
	ViewportSessionID string        `json:"viewportSessionId"`
	Runs              []takeoverRun `json:"runs"`
	MaxWidth          int           `json:"maxWidth,omitempty"`
	Quality           int           `json:"quality,omitempty"`
	IfNoneMatch       string        `json:"ifNoneMatch,omitempty"`
	SinceVersion      uint64        `json:"sinceVersion,omitempty"`
}

type liveViewportControlRequest struct {
	PhoneID           string        `json:"phoneId"`
	SessionID         string        `json:"sessionId"`
	RoomID            string        `json:"roomId"`
	ViewportSessionID string        `json:"viewportSessionId"`
	Runs              []takeoverRun `json:"runs"`
	Action            string        `json:"action"`
}

type liveViewportTakeover struct {
	ID        string    `json:"id"`
	Origin    string    `json:"origin"`
	Kind      string    `json:"kind"`
	Status    string    `json:"status"`
	ExpiresAt time.Time `json:"expiresAt"`
	TaskID    string    `json:"taskId,omitempty"`
}

type liveViewportState struct {
	Mode                    string                `json:"mode"`
	SessionID               string                `json:"sessionId"`
	RunID                   string                `json:"runId"`
	TaskID                  string                `json:"taskId,omitempty"`
	AgentActorID            string                `json:"agentActorId"`
	Source                  string                `json:"source"`
	AppName                 string                `json:"appName"`
	BundleID                string                `json:"bundleId,omitempty"`
	Summary                 string                `json:"summary,omitempty"`
	Paused                  bool                  `json:"paused"`
	PauseBudgetRemainingSec int                   `json:"pauseBudgetRemainingSec"`
	CanPause                bool                  `json:"canPause"`
	CanObserveFrame         bool                  `json:"canObserveFrame"`
	CanTakeover             bool                  `json:"canTakeover"`
	Takeover                *liveViewportTakeover `json:"takeover,omitempty"`
}

type liveViewportResponse struct {
	Viewport *liveViewportState `json:"viewport"`
}

type liveViewportControlResponse struct {
	Paused                  bool `json:"paused"`
	PauseBudgetRemainingSec int  `json:"pauseBudgetRemainingSec"`
}

type liveViewportCaptureSpec struct {
	Source   string
	WindowID uint32
	BundleID string
	MaxWidth int
	Quality  int
}

type operationViewportSnapshot struct {
	sessionID     string
	closing       bool
	source        string
	appName       string
	bundleID      string
	windowID      uint32
	pid           int
	summary       string
	updatedAt     time.Time
	nativeBrowser *nativeBrowser
	nativeProxy   *nativeCDPProxy
}

func (op *operation) acquireViewportCaptureSlot(ctx context.Context) (func(), error) {
	op.mu.Lock()
	if op.viewportCaptureSlot == nil {
		op.viewportCaptureSlot = make(chan struct{}, 1)
	}
	slot := op.viewportCaptureSlot
	op.mu.Unlock()
	select {
	case slot <- struct{}{}:
		return func() { <-slot }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (op *operation) takeoverRunKey() takeoverRun {
	s := op.spec
	return takeoverRun{
		RunID:        s.ExecutionRunRef,
		ContextKey:   s.ScopeID,
		TenantID:     s.TenantID,
		OwnerActorID: s.OwnerActorID,
		ComputerID:   s.ComputerID,
		AgentID:      s.AgentID,
	}
}

func normalizeRunKey(run takeoverRun) takeoverRun {
	run.TaskID = ""
	run.AgentActorID = ""
	return run
}

func completeRunKey(run takeoverRun) bool {
	return run.RunID != "" &&
		run.ContextKey != "" &&
		run.TenantID != "" &&
		run.OwnerActorID != "" &&
		run.ComputerID != "" &&
		run.AgentID != ""
}

func browserIdentityForExecutable(executable string) (appName, bundleID string) {
	lower := strings.ToLower(strings.TrimSpace(executable))
	switch {
	case strings.Contains(lower, "chrome canary"):
		return "Google Chrome Canary", "com.google.Chrome.canary"
	case strings.Contains(lower, "chrome beta"):
		return "Google Chrome Beta", "com.google.Chrome.beta"
	case strings.Contains(lower, "brave"):
		return "Brave Browser", "com.brave.Browser"
	case strings.Contains(lower, "microsoft edge"), strings.Contains(lower, "msedge"):
		return "Microsoft Edge", "com.microsoft.edgemac"
	case strings.Contains(lower, "arc.app"), filepath.Base(lower) == "arc":
		return "Arc", "company.thebrowser.Browser"
	case strings.Contains(lower, "chromium"):
		return "Chromium", "org.chromium.Chromium"
	default:
		return "Google Chrome", "com.google.Chrome"
	}
}

func (op *operation) recordViewportAgentBrowser(nb *nativeBrowser, proxy *nativeCDPProxy) {
	if op == nil {
		return
	}
	appName, bundleID := "Google Chrome", "com.google.Chrome"
	if op.manager != nil {
		if exe := managedBrowserExecutable(op.manager.env); exe != "" {
			appName, bundleID = browserIdentityForExecutable(exe)
		}
	}
	op.mu.Lock()
	if op.viewportSessionID == "" {
		op.viewportSessionID = "vp_" + rand.Text()
	}
	op.viewportSource = liveViewportSourceAgentBrowser
	op.viewportAppName = appName
	op.viewportBundleID = bundleID
	op.viewportWindowID = 0
	op.viewportPID = 0
	op.viewportNativeBrowser = nb
	op.viewportNativeProxy = proxy
	op.viewportUpdatedAt = time.Now()
	op.mu.Unlock()
}

func (op *operation) recordViewportUserChrome(chrome *browserConnection) {
	if op == nil {
		return
	}
	exe := ""
	if chrome != nil {
		exe = chrome.BrowserExecutable
	}
	appName, bundleID := browserIdentityForExecutable(exe)
	op.mu.Lock()
	if op.viewportSessionID == "" {
		op.viewportSessionID = "vp_" + rand.Text()
	}
	op.viewportSource = liveViewportSourceUserChrome
	op.viewportAppName = appName
	op.viewportBundleID = bundleID
	op.viewportWindowID = 0
	op.viewportPID = 0
	op.viewportUpdatedAt = time.Now()
	op.mu.Unlock()
}

func (op *operation) recordViewportDesktopWindow(pid int, bundleID, appName string, windowID uint32) {
	if op == nil || windowID == 0 {
		return
	}
	bundleID = strings.TrimSpace(bundleID)
	appName = strings.TrimSpace(appName)
	if appName == "" {
		if bundleID != "" {
			appName = bundleID
		} else if pid > 0 {
			appName = fmt.Sprintf("PID %d", pid)
		} else {
			appName = "Desktop"
		}
	}
	op.mu.Lock()
	if op.viewportSessionID == "" {
		op.viewportSessionID = "vp_" + rand.Text()
	}
	op.viewportSource = liveViewportSourceDesktopWindow
	op.viewportAppName = appName
	op.viewportBundleID = bundleID
	op.viewportWindowID = windowID
	op.viewportPID = pid
	op.viewportUpdatedAt = time.Now()
	op.mu.Unlock()
}

func (op *operation) removeViewportDesktopWindow(windowID uint32, fallback *activeComputerUseWindow) {
	if op == nil || windowID == 0 {
		return
	}
	op.mu.Lock()
	defer op.mu.Unlock()
	if op.viewportSource != liveViewportSourceDesktopWindow || op.viewportWindowID != windowID {
		return
	}
	if fallback != nil && fallback.windowID != 0 {
		op.viewportWindowID = fallback.windowID
		op.viewportPID = fallback.pid
		op.viewportBundleID = strings.TrimSpace(fallback.bundleID)
		op.viewportAppName = strings.TrimSpace(fallback.appName)
		if op.viewportAppName == "" {
			op.viewportAppName = op.viewportBundleID
		}
		if op.viewportAppName == "" {
			op.viewportAppName = "Desktop"
		}
		op.viewportUpdatedAt = time.Now()
		return
	}
	op.viewportSource = ""
	op.viewportWindowID = 0
	op.viewportPID = 0
	op.viewportAppName = ""
	op.viewportBundleID = ""
}

func (op *operation) clearViewportDesktopWindow() {
	if op == nil {
		return
	}
	op.mu.Lock()
	if op.viewportSource == liveViewportSourceDesktopWindow {
		op.viewportSource = ""
		op.viewportWindowID = 0
		op.viewportPID = 0
		op.viewportAppName = ""
		op.viewportBundleID = ""
	}
	op.mu.Unlock()
}

func (op *operation) setViewportSummary(summary string) {
	if op == nil {
		return
	}
	op.mu.Lock()
	op.viewportSummary = summary
	op.mu.Unlock()
}

func (op *operation) viewportSnapshot() operationViewportSnapshot {
	op.mu.Lock()
	defer op.mu.Unlock()
	if op.viewportSessionID == "" {
		op.viewportSessionID = "vp_" + rand.Text()
	}
	return operationViewportSnapshot{
		sessionID:     op.viewportSessionID,
		closing:       op.closing,
		source:        op.viewportSource,
		appName:       op.viewportAppName,
		bundleID:      op.viewportBundleID,
		windowID:      op.viewportWindowID,
		pid:           op.viewportPID,
		summary:       op.viewportSummary,
		updatedAt:     op.viewportUpdatedAt,
		nativeBrowser: op.viewportNativeBrowser,
		nativeProxy:   op.viewportNativeProxy,
	}
}

func nativeBrowserAlive(nb *nativeBrowser) bool {
	if nb == nil || strings.TrimSpace(nb.webSocketEndpoint) == "" {
		return false
	}
	if nb.done == nil {
		return true
	}
	select {
	case <-nb.done:
		return false
	default:
		return true
	}
}

func durationToRemainingSec(d time.Duration) int {
	if d <= 0 {
		return 0
	}
	return int(math.Ceil(d.Seconds()))
}

func (b *takeoverBridge) activeOperations() []*operation {
	if b == nil || b.manager == nil {
		return nil
	}
	b.manager.mu.Lock()
	ops := make([]*operation, 0, len(b.manager.operations))
	for op := range b.manager.operations {
		ops = append(ops, op)
	}
	b.manager.mu.Unlock()
	return ops
}

func (b *takeoverBridge) canObserveOperationFrame(snap operationViewportSnapshot) bool {
	if b == nil || b.manager == nil || snap.closing || snap.source == "" {
		return false
	}
	if b.manager.captureLiveViewportFrameFn != nil {
		return true
	}
	switch snap.source {
	case liveViewportSourceAgentBrowser:
		return nativeBrowserAlive(snap.nativeBrowser)
	case liveViewportSourceDesktopWindow:
		if snap.windowID == 0 {
			return false
		}
		if watcher := b.manager.sharedWindowShareIfStarted(); watcher != nil {
			return watcher.canCaptureFrame()
		}
		return b.manager.windowShareHelperAvailable()
	case liveViewportSourceUserChrome:
		if snap.bundleID == "" {
			return false
		}
		if watcher := b.manager.sharedWindowShareIfStarted(); watcher != nil {
			return watcher.canCaptureFrame()
		}
		return b.manager.windowShareHelperAvailable()
	default:
		return false
	}
}

func (m *Manager) windowShareHelperAvailable() bool {
	if m == nil {
		return false
	}
	if m.goos != "" && m.goos != "darwin" {
		return false
	}
	watcher := newWindowShareWatcher(m.options.WindowShareHelperPath, nil)
	return watcher != nil && watcher.canCaptureFrame()
}

func (b *takeoverBridge) findOperationForRun(key takeoverRun) *operation {
	if !completeRunKey(key) {
		return nil
	}
	for _, op := range b.activeOperations() {
		if op.takeoverRunKey() == key {
			return op
		}
	}
	return nil
}

func (b *takeoverBridge) activeTakeoverForRuns(runs []takeoverRun) (*liveViewportState, *handoff) {
	b.mu.Lock()
	defer b.mu.Unlock()
	h := b.current
	if h == nil {
		return nil, nil
	}
	now := time.Now()
	if h.ctx.Err() != nil || !now.Before(h.expires) {
		h.finish("expired")
		return nil, nil
	}
	h.releaseInactive(now)
	if h.status != "pending" && h.status != "controlled" {
		return nil, nil
	}
	for _, run := range runs {
		if normalizeRunKey(run) != h.run {
			continue
		}
		sessionID := "vp_" + h.id
		appName := "Google Chrome"
		bundleID := "com.google.Chrome"
		summary := ""
		remainingSec := 0
		if op := b.findOperationForRun(h.run); op != nil {
			snap := op.viewportSnapshot()
			sessionID = snap.sessionID
			if snap.appName != "" {
				appName = snap.appName
			}
			if snap.bundleID != "" {
				bundleID = snap.bundleID
			}
			summary = snap.summary
			if op.pauseGate != nil {
				_, rem, closed := op.pauseGate.State()
				if !closed {
					remainingSec = durationToRemainingSec(rem)
				}
			}
		}
		takeover := &liveViewportTakeover{
			ID:        h.id,
			Origin:    h.origin,
			Kind:      h.kind,
			Status:    h.status,
			ExpiresAt: h.expires.UTC(),
			TaskID:    run.TaskID,
		}
		return &liveViewportState{
			Mode:                    liveViewportModeTakeover,
			SessionID:               sessionID,
			RunID:                   run.RunID,
			TaskID:                  run.TaskID,
			AgentActorID:            run.AgentActorID,
			Source:                  liveViewportSourceAgentBrowser,
			AppName:                 appName,
			BundleID:                bundleID,
			Summary:                 summary,
			Paused:                  false,
			PauseBudgetRemainingSec: remainingSec,
			CanPause:                false,
			CanObserveFrame:         false,
			CanTakeover:             true,
			Takeover:                takeover,
		}, h
	}
	return nil, nil
}

func (b *takeoverBridge) resolveViewportState(req liveViewportRequest) liveViewportResponse {
	if state, _ := b.activeTakeoverForRuns(req.Runs); state != nil {
		return liveViewportResponse{Viewport: state}
	}
	type candidate struct {
		op       *operation
		snap     operationViewportSnapshot
		run      takeoverRun
		runOrder int
	}
	runIndex := make(map[takeoverRun]struct {
		run   takeoverRun
		order int
	}, len(req.Runs))
	for i, run := range req.Runs {
		key := normalizeRunKey(run)
		if !completeRunKey(key) {
			continue
		}
		if _, exists := runIndex[key]; !exists {
			runIndex[key] = struct {
				run   takeoverRun
				order int
			}{run: run, order: i}
		}
	}
	var best *candidate
	for _, op := range b.activeOperations() {
		matched, ok := runIndex[op.takeoverRunKey()]
		if !ok {
			continue
		}
		snap := op.viewportSnapshot()
		if snap.closing || snap.source == "" {
			continue
		}
		if snap.source == liveViewportSourceAgentBrowser && b.manager.captureLiveViewportFrameFn == nil && !nativeBrowserAlive(snap.nativeBrowser) {
			continue
		}
		if best == nil ||
			snap.updatedAt.After(best.snap.updatedAt) ||
			(snap.updatedAt.Equal(best.snap.updatedAt) && matched.order < best.runOrder) {
			best = &candidate{op: op, snap: snap, run: matched.run, runOrder: matched.order}
		}
	}
	if best == nil {
		return liveViewportResponse{Viewport: nil}
	}
	paused, remaining, closed := best.op.pauseGate.State()
	remainingSec := durationToRemainingSec(remaining)
	canPause := !closed && (paused || remainingSec > 0)
	appName := best.snap.appName
	if appName == "" {
		appName = "Desktop"
	}
	return liveViewportResponse{
		Viewport: &liveViewportState{
			Mode:                    liveViewportModeObserving,
			SessionID:               best.snap.sessionID,
			RunID:                   best.run.RunID,
			TaskID:                  best.run.TaskID,
			AgentActorID:            best.run.AgentActorID,
			Source:                  best.snap.source,
			AppName:                 appName,
			BundleID:                best.snap.bundleID,
			Summary:                 best.snap.summary,
			Paused:                  paused,
			PauseBudgetRemainingSec: remainingSec,
			CanPause:                canPause,
			CanObserveFrame:         b.canObserveOperationFrame(best.snap),
			CanTakeover:             false,
		},
	}
}

func (b *takeoverBridge) matchAuthorizedSession(runs []takeoverRun, viewportSessionID string) (*operation, operationViewportSnapshot, takeoverRun, bool) {
	if viewportSessionID == "" {
		return nil, operationViewportSnapshot{}, takeoverRun{}, false
	}
	runSet := make(map[takeoverRun]takeoverRun, len(runs))
	for _, run := range runs {
		key := normalizeRunKey(run)
		if completeRunKey(key) {
			runSet[key] = run
		}
	}
	for _, op := range b.activeOperations() {
		matchedRun, ok := runSet[op.takeoverRunKey()]
		if !ok {
			continue
		}
		snap := op.viewportSnapshot()
		if snap.closing || snap.sessionID != viewportSessionID {
			continue
		}
		return op, snap, matchedRun, true
	}
	return nil, operationViewportSnapshot{}, takeoverRun{}, false
}

func (b *takeoverBridge) isTakeoverSession(runs []takeoverRun, viewportSessionID string) bool {
	state, _ := b.activeTakeoverForRuns(runs)
	return state != nil && state.SessionID == viewportSessionID
}

func (b *takeoverBridge) serveLiveViewport(w http.ResponseWriter, r *http.Request) {
	var req liveViewportRequest
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req) != nil || req.PhoneID == "" || req.SessionID == "" || req.RoomID == "" {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	resp := b.resolveViewportState(req)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(resp)
}

func clampLiveViewportMaxWidth(v int) int {
	if v <= 0 {
		return liveViewportDefaultMaxWidth
	}
	if v < liveViewportMinMaxWidth {
		return liveViewportMinMaxWidth
	}
	if v > liveViewportMaxMaxWidth {
		return liveViewportMaxMaxWidth
	}
	return v
}

func clampLiveViewportQuality(v int) int {
	if v <= 0 {
		return liveViewportDefaultQuality
	}
	if v < liveViewportMinQuality {
		return liveViewportMinQuality
	}
	if v > liveViewportMaxQuality {
		return liveViewportMaxQuality
	}
	return v
}

func (b *takeoverBridge) serveLiveViewportFrame(w http.ResponseWriter, r *http.Request) {
	var req liveViewportFrameRequest
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req) != nil ||
		req.PhoneID == "" || req.SessionID == "" || req.RoomID == "" || req.ViewportSessionID == "" {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	if b.isTakeoverSession(req.Runs, req.ViewportSessionID) {
		w.WriteHeader(http.StatusConflict)
		return
	}
	op, snap, _, ok := b.matchAuthorizedSession(req.Runs, req.ViewportSessionID)
	if !ok {
		w.WriteHeader(http.StatusGone)
		return
	}
	if snap.source == "" || !b.canObserveOperationFrame(snap) || op.viewportTakeoverBusy.Load() {
		w.WriteHeader(http.StatusConflict)
		return
	}
	captureCtx, cancel := context.WithTimeout(r.Context(), liveViewportCaptureTimeout)
	defer cancel()
	releaseSlot, err := op.acquireViewportCaptureSlot(captureCtx)
	if err != nil {
		w.WriteHeader(http.StatusConflict)
		return
	}
	defer releaseSlot()
	if op.viewportTakeoverBusy.Load() {
		w.WriteHeader(http.StatusConflict)
		return
	}
	// Re-snapshot inside the capture slot so source transitions are current.
	snap = op.viewportSnapshot()
	if snap.closing {
		w.WriteHeader(http.StatusGone)
		return
	}
	if snap.source == "" || !b.canObserveOperationFrame(snap) {
		w.WriteHeader(http.StatusConflict)
		return
	}
	spec := liveViewportCaptureSpec{
		Source:   snap.source,
		WindowID: snap.windowID,
		BundleID: snap.bundleID,
		MaxWidth: clampLiveViewportMaxWidth(req.MaxWidth),
		Quality:  clampLiveViewportQuality(req.Quality),
	}
	jpegBytes, width, height, err := b.captureLiveViewportFrame(captureCtx, op, snap, spec)
	if err != nil || len(jpegBytes) == 0 || width < 1 || height < 1 || len(jpegBytes) > liveViewportMaxFrameBytes {
		w.WriteHeader(http.StatusConflict)
		return
	}
	sum := sha256.Sum256(jpegBytes)
	op.viewportFrameMu.Lock()
	if !op.viewportHasFrame || sum != op.viewportFrameHash {
		op.viewportFrameVer++
		op.viewportFrameHash = sum
		op.viewportFrameETag = fmt.Sprintf(`"vp-%d-%x"`, op.viewportFrameVer, sum[:8])
		op.viewportHasFrame = true
	}
	version := op.viewportFrameVer
	etag := op.viewportFrameETag
	op.viewportFrameMu.Unlock()

	if etagMatches(req.IfNoneMatch, etag) || (req.SinceVersion > 0 && req.SinceVersion == version) {
		w.Header().Set("ETag", etag)
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("ETag", etag)
	w.Header().Set("X-Frame-Width", strconv.Itoa(width))
	w.Header().Set("X-Frame-Height", strconv.Itoa(height))
	w.Header().Set("X-Frame-Version", strconv.FormatUint(version, 10))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(jpegBytes)
}

func (b *takeoverBridge) serveLiveViewportControl(w http.ResponseWriter, r *http.Request) {
	var req liveViewportControlRequest
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req) != nil ||
		req.PhoneID == "" || req.SessionID == "" || req.RoomID == "" || req.ViewportSessionID == "" ||
		(req.Action != "pause" && req.Action != "resume") {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	if b.isTakeoverSession(req.Runs, req.ViewportSessionID) {
		w.WriteHeader(http.StatusConflict)
		return
	}
	op, _, _, ok := b.matchAuthorizedSession(req.Runs, req.ViewportSessionID)
	if !ok {
		w.WriteHeader(http.StatusGone)
		return
	}
	wantPaused := req.Action == "pause"
	paused, remaining, err := op.pauseGate.TrySetPaused(wantPaused)
	if err != nil {
		w.WriteHeader(http.StatusConflict)
		return
	}
	op.syncWindowSharePaused(paused)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(liveViewportControlResponse{
		Paused:                  paused,
		PauseBudgetRemainingSec: durationToRemainingSec(remaining),
	})
}

func (b *takeoverBridge) captureLiveViewportFrame(ctx context.Context, op *operation, snap operationViewportSnapshot, spec liveViewportCaptureSpec) ([]byte, int, int, error) {
	if b.manager != nil && b.manager.captureLiveViewportFrameFn != nil {
		raw, width, height, err := b.manager.captureLiveViewportFrameFn(ctx, op, spec)
		if err != nil {
			return nil, 0, 0, err
		}
		if width > 0 && height > 0 && len(raw) <= liveViewportMaxFrameBytes {
			return raw, width, height, nil
		}
		return normalizeLiveViewportJPEG(raw, spec.MaxWidth, spec.Quality)
	}
	switch spec.Source {
	case liveViewportSourceAgentBrowser:
		if !nativeBrowserAlive(snap.nativeBrowser) {
			return nil, 0, 0, errors.New("agent browser is not running")
		}
		preferredTarget := op.pages.currentTargetID()
		if preferredTarget == "" && snap.nativeProxy != nil {
			preferredTarget = snap.nativeProxy.anyPage()
		}
		raw, err := captureAgentBrowserReadOnlyJPEG(ctx, snap.nativeBrowser.webSocketEndpoint, preferredTarget, spec.Quality)
		if err != nil {
			return nil, 0, 0, err
		}
		return normalizeLiveViewportJPEG(raw, spec.MaxWidth, spec.Quality)
	case liveViewportSourceDesktopWindow:
		if b.manager == nil || spec.WindowID == 0 {
			return nil, 0, 0, errors.New("desktop window target unavailable")
		}
		watcher := b.manager.sharedWindowShare()
		if watcher == nil {
			return nil, 0, 0, errors.New("window capture helper unavailable")
		}
		raw, width, height, err := watcher.captureFrame(ctx, spec.WindowID, "", spec.MaxWidth, spec.Quality)
		if err != nil {
			return nil, 0, 0, err
		}
		return normalizeCapturedWindowJPEG(raw, width, height, spec.MaxWidth, spec.Quality)
	case liveViewportSourceUserChrome:
		if b.manager == nil || spec.BundleID == "" {
			return nil, 0, 0, errors.New("everyday chrome target unavailable")
		}
		watcher := b.manager.sharedWindowShare()
		if watcher == nil {
			return nil, 0, 0, errors.New("window capture helper unavailable")
		}
		raw, width, height, err := watcher.captureFrame(ctx, 0, spec.BundleID, spec.MaxWidth, spec.Quality)
		if err != nil {
			return nil, 0, 0, err
		}
		return normalizeCapturedWindowJPEG(raw, width, height, spec.MaxWidth, spec.Quality)
	default:
		return nil, 0, 0, errors.New("unsupported viewport source")
	}
}

func normalizeCapturedWindowJPEG(raw []byte, width, height, maxWidth, quality int) ([]byte, int, int, error) {
	dim, err := jpeg.DecodeConfig(bytes.NewReader(raw))
	if err != nil || dim.Width < 1 || dim.Height < 1 || dim.Width > 8192 || dim.Height > 8192 {
		return nil, 0, 0, errors.New("invalid captured jpeg")
	}
	if dim.Width <= maxWidth && len(raw) <= liveViewportMaxFrameBytes {
		return raw, dim.Width, dim.Height, nil
	}
	return normalizeLiveViewportJPEG(raw, maxWidth, quality)
}

func normalizeLiveViewportJPEG(raw []byte, maxWidth, quality int) ([]byte, int, int, error) {
	dim, err := jpeg.DecodeConfig(bytes.NewReader(raw))
	if err != nil || dim.Width < 1 || dim.Height < 1 || dim.Width > 8192 || dim.Height > 8192 {
		return nil, 0, 0, errors.New("invalid jpeg frame")
	}
	if dim.Width <= maxWidth && len(raw) <= liveViewportMaxFrameBytes {
		return raw, dim.Width, dim.Height, nil
	}
	img, err := jpeg.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, 0, 0, err
	}
	targetW := dim.Width
	targetH := dim.Height
	if targetW > maxWidth {
		scale := float64(maxWidth) / float64(targetW)
		targetW = maxWidth
		targetH = max(1, int(math.Round(float64(targetH)*scale)))
	}
	scaled := img
	if targetW != dim.Width || targetH != dim.Height {
		scaled = resizeImageBilinear(img, targetW, targetH)
	}
	for _, q := range []int{quality, min(quality, 55), 40} {
		var buf bytes.Buffer
		if err := jpeg.Encode(&buf, scaled, &jpeg.Options{Quality: clampLiveViewportQuality(q)}); err != nil {
			return nil, 0, 0, err
		}
		if buf.Len() <= liveViewportMaxFrameBytes {
			return buf.Bytes(), targetW, targetH, nil
		}
	}
	return nil, 0, 0, errors.New("viewport frame exceeds maximum size")
}

func resizeImageBilinear(src image.Image, dstW, dstH int) *image.RGBA {
	sb := src.Bounds()
	srcW := sb.Dx()
	srcH := sb.Dy()
	dst := image.NewRGBA(image.Rect(0, 0, dstW, dstH))
	if srcW <= 0 || srcH <= 0 || dstW <= 0 || dstH <= 0 {
		return dst
	}
	srcRGBA := image.NewRGBA(image.Rect(0, 0, srcW, srcH))
	for y := 0; y < srcH; y++ {
		for x := 0; x < srcW; x++ {
			srcRGBA.Set(x, y, src.At(sb.Min.X+x, sb.Min.Y+y))
		}
	}
	scaleX := float64(srcW) / float64(dstW)
	scaleY := float64(srcH) / float64(dstH)
	for dy := 0; dy < dstH; dy++ {
		sy := (float64(dy)+0.5)*scaleY - 0.5
		if sy < 0 {
			sy = 0
		}
		y0 := int(sy)
		y1 := min(y0+1, srcH-1)
		fy := sy - float64(y0)
		for dx := 0; dx < dstW; dx++ {
			sx := (float64(dx)+0.5)*scaleX - 0.5
			if sx < 0 {
				sx = 0
			}
			x0 := int(sx)
			x1 := min(x0+1, srcW-1)
			fx := sx - float64(x0)

			i00 := srcRGBA.PixOffset(x0, y0)
			i10 := srcRGBA.PixOffset(x1, y0)
			i01 := srcRGBA.PixOffset(x0, y1)
			i11 := srcRGBA.PixOffset(x1, y1)
			di := dst.PixOffset(dx, dy)
			for c := 0; c < 4; c++ {
				top := float64(srcRGBA.Pix[i00+c])*(1-fx) + float64(srcRGBA.Pix[i10+c])*fx
				bot := float64(srcRGBA.Pix[i01+c])*(1-fx) + float64(srcRGBA.Pix[i11+c])*fx
				v := top*(1-fy) + bot*fy
				if v < 0 {
					v = 0
				} else if v > 255 {
					v = 255
				}
				dst.Pix[di+c] = uint8(math.Round(v))
			}
		}
	}
	return dst
}

// captureAgentBrowserReadOnlyJPEG opens a short-lived read-only CDP session to
// the Agent Chrome browser WebSocket, captures one JPEG screenshot without
// modifying viewport metrics or interrupting Playwright, and immediately
// detaches and closes the connection.
func captureAgentBrowserReadOnlyJPEG(ctx context.Context, wsEndpoint, preferredTargetID string, quality int) ([]byte, error) {
	ws, _, err := (&websocket.Dialer{HandshakeTimeout: 2 * time.Second}).DialContext(ctx, wsEndpoint, nil) //nolint:bodyclose // WebSocket owns the upgraded connection
	if err != nil {
		return nil, err
	}
	defer func() { _ = ws.Close() }()
	ws.SetReadLimit(8 << 20)

	var seq uint64
	call := func(sessionID, method string, params any, out any) error {
		deadline := time.Now().Add(3 * time.Second)
		if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
			deadline = d
		}
		_ = ws.SetWriteDeadline(deadline)
		_ = ws.SetReadDeadline(deadline)
		seq++
		req := map[string]any{"id": seq, "method": method}
		if params != nil {
			req["params"] = params
		}
		if sessionID != "" {
			req["sessionId"] = sessionID
		}
		if err := ws.WriteJSON(req); err != nil {
			return err
		}
		for {
			var resp struct {
				ID        uint64          `json:"id"`
				SessionID string          `json:"sessionId"`
				Result    json.RawMessage `json:"result"`
				Error     json.RawMessage `json:"error"`
			}
			if err := ws.ReadJSON(&resp); err != nil {
				return err
			}
			if resp.ID == 0 {
				continue
			}
			if resp.ID != seq {
				continue
			}
			if resp.Error != nil {
				return errors.New("cdp command failed")
			}
			if out != nil && len(resp.Result) > 0 {
				return json.Unmarshal(resp.Result, out)
			}
			return nil
		}
	}

	var targets struct {
		TargetInfos []struct {
			Type     string `json:"type"`
			TargetID string `json:"targetId"`
			URL      string `json:"url"`
		} `json:"targetInfos"`
	}
	if err := call("", "Target.getTargets", nil, &targets); err != nil {
		return nil, err
	}
	targetID := selectReadOnlyPageTarget(targets.TargetInfos, preferredTargetID)
	if targetID == "" {
		return nil, errors.New("no observable page target")
	}

	var attached struct {
		SessionID string `json:"sessionId"`
	}
	if err := call("", "Target.attachToTarget", map[string]any{"targetId": targetID, "flatten": true}, &attached); err != nil || attached.SessionID == "" {
		return nil, errors.New("failed to attach read-only target")
	}
	defer func() {
		detachCtx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
		defer cancel()
		_ = ws.SetWriteDeadline(time.Now().Add(500 * time.Millisecond))
		_ = ws.WriteJSON(map[string]any{
			"id":     seq + 1,
			"method": "Target.detachFromTarget",
			"params": map[string]any{"sessionId": attached.SessionID},
		})
		_ = detachCtx
	}()

	var shot struct {
		Data []byte `json:"data"`
	}
	params := map[string]any{
		"format":                "jpeg",
		"quality":               clampLiveViewportQuality(quality),
		"fromSurface":           true,
		"captureBeyondViewport": false,
	}
	if err := call(attached.SessionID, "Page.captureScreenshot", params, &shot); err != nil || len(shot.Data) == 0 {
		return nil, errors.New("failed to capture browser screenshot")
	}
	return shot.Data, nil
}

func selectReadOnlyPageTarget(targets []struct {
	Type     string `json:"type"`
	TargetID string `json:"targetId"`
	URL      string `json:"url"`
}, preferred string) string {
	var firstHTTP string
	var firstAny string
	for _, t := range targets {
		if t.Type != "page" || t.TargetID == "" {
			continue
		}
		if preferred != "" && t.TargetID == preferred {
			return t.TargetID
		}
		lowerURL := strings.ToLower(strings.TrimSpace(t.URL))
		if strings.HasPrefix(lowerURL, "devtools://") {
			continue
		}
		if firstAny == "" {
			firstAny = t.TargetID
		}
		if firstHTTP == "" && (strings.HasPrefix(lowerURL, "http://") || strings.HasPrefix(lowerURL, "https://")) {
			firstHTTP = t.TargetID
		}
	}
	if firstHTTP != "" {
		return firstHTTP
	}
	return firstAny
}

func etagMatches(headerValue, current string) bool {
	if strings.TrimSpace(headerValue) == "" || current == "" {
		return false
	}
	normCurrent := strings.TrimPrefix(strings.TrimSpace(current), "W/")
	for _, part := range strings.Split(headerValue, ",") {
		token := strings.TrimSpace(part)
		if token == "*" {
			return true
		}
		if strings.TrimPrefix(token, "W/") == normCurrent {
			return true
		}
	}
	return false
}
