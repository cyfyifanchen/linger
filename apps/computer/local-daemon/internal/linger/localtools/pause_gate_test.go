package localtools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
)

func TestPauseGateWaitResumeAndRevisionBump(t *testing.T) {
	t.Parallel()
	gate := newPauseGate(5 * time.Second)
	defer gate.Close()

	// Fast path when unpaused does not block or bump revision.
	if _, resumed, err := gate.Wait(context.Background()); err != nil || resumed {
		t.Fatalf("unpaused Wait = (%v, %v), want (false, nil)", resumed, err)
	}
	if got := gate.Revision(); got != 0 {
		t.Fatalf("initial revision = %d, want 0", got)
	}

	// Pause blocks waiter until Resume, then bumps revision and returns resumed=true.
	gate.SetPaused(true)
	if !gate.IsPaused() {
		t.Fatal("expected IsPaused()=true")
	}
	done := make(chan struct{})
	var resumedFlag bool
	var waitErr error
	go func() {
		defer close(done)
		_, resumedFlag, waitErr = gate.Wait(context.Background())
	}()

	time.Sleep(25 * time.Millisecond)
	select {
	case <-done:
		t.Fatal("Wait returned early while still paused")
	default:
	}

	gate.SetPaused(false)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Wait did not unblock after Resume")
	}
	if waitErr != nil || !resumedFlag {
		t.Fatalf("Wait after Resume = (resumed=%v, err=%v), want (true, nil)", resumedFlag, waitErr)
	}
	if got := gate.Revision(); got != 1 {
		t.Fatalf("revision after Resume = %d, want 1", got)
	}
}

type fakePauseTimer struct {
	ch      chan time.Time
	stopped atomic.Bool
}

func (f *fakePauseTimer) Chan() <-chan time.Time { return f.ch }
func (f *fakePauseTimer) Stop() bool             { return !f.stopped.Swap(true) }

func TestPauseAwareBudgetExtendsAcrossPauseWithoutKillingSandbox(t *testing.T) {
	t.Parallel()
	var clockMu sync.Mutex
	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	getNow := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}

	gate := newPauseGate(2 * time.Second)
	gate.now = getNow
	defer gate.Close()

	type armedStep struct {
		paused bool
		limit  time.Duration
		timer  *fakePauseTimer
	}
	armedCh := make(chan armedStep, 8)
	var latestMu sync.Mutex
	var latestTimer *fakePauseTimer
	clk := pauseBudgetClock{
		now: getNow,
		newTimer: func(_ time.Duration) pauseBudgetTimer {
			ft := &fakePauseTimer{ch: make(chan time.Time, 1)}
			latestMu.Lock()
			latestTimer = ft
			latestMu.Unlock()
			return ft
		},
		onStepArmed: func(paused bool, limit time.Duration) {
			latestMu.Lock()
			ft := latestTimer
			latestMu.Unlock()
			armedCh <- armedStep{paused: paused, limit: limit, timer: ft}
		},
	}

	// Active budget is 100ms, pause lasts 180ms (> active budget).
	// Deterministic clock guarantees zero wall-clock flake under CI load.
	ctx, cancel := pauseAwareBudgetContextWithClock(context.Background(), 100*time.Millisecond, 2*time.Second, gate, clk)
	defer cancel()

	// Step 1: initial active step armed with 100ms.
	step1 := <-armedCh
	if step1.paused || step1.limit != 100*time.Millisecond {
		t.Fatalf("initial armed step = (%v, %v), want (false, 100ms)", step1.paused, step1.limit)
	}

	// Spend 20ms active, then pause -> step 2 arms with 2s pause budget.
	advance(20 * time.Millisecond)
	gate.SetPaused(true)
	step2 := <-armedCh
	if !step2.paused || step2.limit != 2*time.Second {
		t.Fatalf("paused armed step = (%v, %v), want (true, 2s)", step2.paused, step2.limit)
	}

	// Spend 180ms paused (> active budget): context MUST remain live.
	advance(180 * time.Millisecond)
	if err := ctx.Err(); err != nil {
		t.Fatalf("context expired during pause: %v", err)
	}

	// Resume -> step 3 MUST arm with remaining 80ms active budget.
	gate.SetPaused(false)
	step3 := <-armedCh
	if step3.paused || step3.limit != 80*time.Millisecond {
		t.Fatalf("resumed armed step = (%v, %v), want (false, 80ms)", step3.paused, step3.limit)
	}
	if err := ctx.Err(); err != nil {
		t.Fatalf("context expired immediately after resume: %v", err)
	}

	// Firing the remaining 80ms active timer expires ctx with DeadlineExceeded.
	advance(80 * time.Millisecond)
	step3.timer.ch <- getNow()
	select {
	case <-ctx.Done():
		if !errors.Is(ctx.Err(), context.DeadlineExceeded) {
			t.Fatalf("ctx.Err() = %v, want DeadlineExceeded", ctx.Err())
		}
	case <-time.After(2 * time.Second):
		t.Fatal("context did not expire after remaining active budget elapsed")
	}
}

func TestPauseGateEnforcesMaxPauseBudgetAndUnblocksOnCancel(t *testing.T) {
	t.Parallel()
	gate := newPauseGate(60 * time.Millisecond)
	defer gate.Close()

	gate.SetPaused(true)
	_, resumed, err := gate.Wait(context.Background())
	if !errors.Is(err, errPauseBudgetExceeded) || resumed {
		t.Fatalf("Wait over maxPause = (resumed=%v, err=%v), want errPauseBudgetExceeded", resumed, err)
	}

	// Cancellation unblocks immediately.
	gate2 := newPauseGate(5 * time.Second)
	defer gate2.Close()
	gate2.SetPaused(true)
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(20 * time.Millisecond)
		cancel()
	}()
	_, resumed, err = gate2.Wait(ctx)
	if !errors.Is(err, context.Canceled) || resumed {
		t.Fatalf("Wait after cancel = (resumed=%v, err=%v), want context.Canceled", resumed, err)
	}
}

func TestSnapshotRowsInvalidateAllBumpsGenerationAndRejectsOldTokens(t *testing.T) {
	t.Parallel()
	var gen atomic.Uint64
	s := newSnapshotRows(&gen)
	s.record(windowRead{
		Snapshot: "snap-1",
		PID:      100,
		Window:   200,
		Tree:     "[1] AXButton \"Save\"\n",
	})
	if !s.hasBaseline(float64(100), float64(200)) {
		t.Fatal("expected recorded baseline")
	}
	beforeGen := gen.Load()
	s.invalidateAll()
	if gen.Load() <= beforeGen {
		t.Fatalf("expected generation bump after invalidateAll, before=%d after=%d", beforeGen, gen.Load())
	}
	if s.hasBaseline(float64(100), float64(200)) {
		t.Fatal("expected baseline cleared after invalidateAll")
	}
	if !s.staleWindowToken(map[string]any{"pid": float64(100), "window_id": float64(200), "element_token": "snap-1:1"}) {
		t.Fatal("expected pre-pause element_token to be treated as stale after invalidateAll")
	}
}

func TestCuaSessionBatchCallAbortsOnMidBatchPauseWithoutBlocking(t *testing.T) {
	t.Parallel()
	gate := newPauseGate(5 * time.Second)
	defer gate.Close()

	var gen atomic.Uint64
	reads := newSnapshotRows(&gen)
	reads.record(windowRead{Snapshot: "snap-1", PID: 100, Window: 200, Tree: "[1] AXButton \"OK\"\n"})
	op := &operation{
		pauseGate: gate,
	}
	sess := &cuaSession{
		op:        op,
		snapshots: reads,
	}
	batchCtx := context.WithValue(context.Background(), cuaInternalInput{}, cuaBatchContext{journaled: true})

	// Case 1: Paused mid-batch -> must return errNotSent immediately without blocking on pauseGate.Wait.
	gate.SetPaused(true)
	start := time.Now()
	_, err := sess.call(batchCtx, "click", json.RawMessage(`{"pid":100,"window_id":200}`))
	if elapsed := time.Since(start); elapsed > 200*time.Millisecond {
		t.Fatalf("batch call blocked for %v while paused, want immediate abort", elapsed)
	}
	if !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_STALE_SNAPSHOT") {
		t.Fatalf("mid-batch paused call err = %v, want COMPUTER_STALE_SNAPSHOT wrapping errNotSent", err)
	}
	if reads.hasBaseline(100, 200) {
		t.Fatal("expected snapshots invalidated on mid-batch pause abort")
	}

	// Case 2: Paused and resumed mid-batch -> revision advanced past lastPauseRev, must still abort without dispatching.
	reads.record(windowRead{Snapshot: "snap-2", PID: 100, Window: 200, Tree: "[1] AXButton \"OK\"\n"})
	gate.SetPaused(false)
	if gate.Revision() == sess.lastPauseRev.Load() {
		t.Fatalf("expected gate revision (%d) to advance past lastPauseRev (%d)", gate.Revision(), sess.lastPauseRev.Load())
	}
	_, err = sess.call(batchCtx, "click", json.RawMessage(`{"pid":100,"window_id":200}`))
	if !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_STALE_SNAPSHOT") {
		t.Fatalf("mid-batch resumed call err = %v, want COMPUTER_STALE_SNAPSHOT wrapping errNotSent", err)
	}
	if reads.hasBaseline(100, 200) {
		t.Fatal("expected snapshots invalidated on mid-batch revision-change abort")
	}
}

func TestManagerPauseGateOnlyCreatedOnMacOSWithPiP(t *testing.T) {
	t.Parallel()
	allOn := computerconfig.DefaultUIFeatures()
	pipOff := computerconfig.ParseUIFeatures("-pip")
	bridge := &takeoverBridge{secret: "test"}

	cases := []struct {
		name     string
		goos     string
		features computerconfig.UIFeatures
		takeover *takeoverBridge
		want     bool
	}{
		{name: "darwin with pip enabled", goos: "darwin", features: allOn, want: true},
		{name: "darwin with pip disabled and no mobile bridge", goos: "darwin", features: pipOff, want: false},
		{name: "darwin with pip disabled and mobile bridge enabled", goos: "darwin", features: pipOff, takeover: bridge, want: true},
		{name: "windows with pip enabled", goos: "windows", features: allOn, takeover: bridge, want: false},
		{name: "linux with pip enabled", goos: "linux", features: allOn, takeover: bridge, want: false},
	}
	for _, tc := range cases {
		m := &Manager{goos: tc.goos, uiFeatures: tc.features, takeover: tc.takeover}
		if got := m.pauseGateEnabled(); got != tc.want {
			t.Errorf("%s: pauseGateEnabled() = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestNativeBrowserCallWaitsOnPauseGate(t *testing.T) {
	t.Parallel()
	gate := newPauseGate(5 * time.Second)
	defer gate.Close()
	gate.SetPaused(true)

	op := &operation{
		manager:   &Manager{goos: "darwin"},
		pauseGate: gate,
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	defer cancel()
	_, err := op.nativeBrowserCall(ctx, "browser_snapshot", json.RawMessage(`{}`))
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("paused nativeBrowserCall err = %v, want context.DeadlineExceeded", err)
	}
}

func TestToolServerWithPauseGateBoundsUnpausedExecutionAndRPCBudgetHeader(t *testing.T) {
	t.Parallel()
	gate := newPauseGate(defaultMaxPauseBudget)
	defer gate.Close()

	// 1. Inner toolServer with pauseGate must enforce active X-Linger-Tool-Budget-Ms
	// strictly when unpaused instead of inflating the deadline to 10-20 minutes.
	callCtxCanceled := make(chan error, 1)
	srv, err := openToolServerWithPauseGate(
		t.Context(),
		mcpproxy.OperationIdentity{OperationID: "op-1", ExecutionLeaseID: "lease-1"},
		[]tool{{Name: "click"}},
		func(ctx context.Context, _ string, _ json.RawMessage) (json.RawMessage, error) {
			<-ctx.Done()
			callCtxCanceled <- ctx.Err()
			return nil, ctx.Err()
		},
		mcpproxy.LocalToolTimeout,
		gate,
	)
	if err != nil {
		t.Fatalf("openToolServerWithPauseGate: %v", err)
	}
	defer func() { _ = srv.server.Close() }()

	body := []byte(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"click","arguments":{}}}`)
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, srv.url, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	// toolResponseMargin is 5s, so 5150ms leaves a 150ms active inner-tool budget.
	req.Header.Set("X-Linger-Tool-Budget-Ms", strconv.FormatInt((toolResponseMargin+150*time.Millisecond).Milliseconds(), 10))
	start := time.Now()
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST toolServer: %v", err)
	}
	_ = resp.Body.Close()
	elapsed := time.Since(start)
	if elapsed > 2*time.Second {
		t.Fatalf("unpaused hung inner call took %v, want ~150ms (not inflated to pause budget)", elapsed)
	}
	select {
	case cerr := <-callCtxCanceled:
		if !errors.Is(cerr, context.DeadlineExceeded) {
			t.Fatalf("inner call ctx.Err() = %v, want DeadlineExceeded", cerr)
		}
	case <-time.After(time.Second):
		t.Fatal("inner tool call context did not cancel promptly")
	}

	// 2. uiExecution.rpc must forward only the remaining active budget (never +defaultMaxPauseBudget).
	var gotBudgetHeader string
	echo := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotBudgetHeader = r.Header.Get("X-Linger-Tool-Budget-Ms")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"content":[]}}`))
	}))
	defer echo.Close()

	u := &uiExecution{pauseGate: gate}
	ctx, cancel := pauseAwareBudgetContext(t.Context(), 30*time.Second, defaultMaxPauseBudget, gate)
	defer cancel()
	if _, err := u.rpc(ctx, mcpproxy.ToolEndpoint{Name: "computer", URL: echo.URL}, "tools/call", map[string]any{"name": "click"}); err != nil {
		t.Fatalf("u.rpc: %v", err)
	}
	gotMS, err := strconv.ParseInt(gotBudgetHeader, 10, 64)
	if err != nil {
		t.Fatalf("invalid X-Linger-Tool-Budget-Ms %q: %v", gotBudgetHeader, err)
	}
	if gotMS > 30_000 {
		t.Fatalf("X-Linger-Tool-Budget-Ms = %dms, want <= 30000ms (must not add defaultMaxPauseBudget)", gotMS)
	}
}
