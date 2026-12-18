package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	benchEventSchema   = "localmodels.bench-event/v1"
	benchHistorySchema = "localmodels.bench-history/v1"

	// CodeBenchUnsupported reports that the installed localmodels kit does not
	// advertise the post-deploy benchmark capability.
	CodeBenchUnsupported = "BENCH_UNSUPPORTED"
	// CodeBenchAlreadyRunning reports that a post-deploy benchmark is already
	// running on this Computer.
	CodeBenchAlreadyRunning = "BENCH_ALREADY_RUNNING"
	// CodeBenchFailed reports an unexpected benchmark execution failure.
	CodeBenchFailed = "BENCH_FAILED"
	// CodeBenchTimeout reports that a benchmark exceeded its startup,
	// inactivity, or total wall-clock budget.
	CodeBenchTimeout = "BENCH_TIMEOUT"

	defaultBenchStartAckTimeout   = 15 * time.Second
	defaultBenchInactivityTimeout = 240 * time.Second
	defaultBenchQuickHardCap      = 6 * time.Minute
	defaultBenchThoroughHardCap   = 18 * time.Minute
	defaultBenchCancelGrace       = 5 * time.Second
	defaultBenchRetainedTTL       = 15 * time.Minute
	defaultBenchMaxRetainedRuns   = 16
	defaultBenchMaxEventsPerRun   = 128
	defaultBenchMaxResultBytes    = 512 << 10
	defaultBenchMaxHistoryBytes   = 256 << 10
	defaultBenchMaxHistoryEntries = 20
	benchMaxStderrBytes           = 64 << 10
	benchDetailLimit              = 500
	benchMaxRunIDBytes            = 128
)

var validBenchPillars = []string{"throughput", "accuracy", "context"}
var validBenchPresets = []string{"quick", "thorough"}
var validBenchEventTypes = []string{"start", "progress", "pillar_done", "done", "cancelled", "error"}
var validBenchRefusalCodes = []string{
	"BENCH_UNSUPPORTED",
	"MODEL_IDLE",
	"MODEL_UNKNOWN",
	"SLOTS_BUSY",
	"JOB_RUNNING",
	"BENCH_ALREADY_RUNNING",
	"ENDPOINT_UNREACHABLE",
	"TOOL_NOT_INSTALLED",
	"INVALID_STATE",
	"INVALID_ARGUMENT",
	"NON_LOOPBACK_REFUSED",
	"BENCH_FAILED",
	"BENCH_TIMEOUT",
}

// BenchConfig customizes post-deploy benchmark budgets and retention limits.
// Zero values fall back to production defaults.
type BenchConfig struct {
	StartAckTimeout   time.Duration
	InactivityTimeout time.Duration
	QuickHardCap      time.Duration
	ThoroughHardCap   time.Duration
	CancelGrace       time.Duration
	RetainedTTL       time.Duration
	MaxRetainedRuns   int
	MaxEventsPerRun   int
	MaxResultBytes    int
	MaxHistoryBytes   int64
}

func (c BenchConfig) withDefaults() BenchConfig {
	if c.StartAckTimeout <= 0 {
		c.StartAckTimeout = defaultBenchStartAckTimeout
	}
	if c.InactivityTimeout <= 0 {
		c.InactivityTimeout = defaultBenchInactivityTimeout
	}
	if c.QuickHardCap <= 0 {
		c.QuickHardCap = defaultBenchQuickHardCap
	}
	if c.ThoroughHardCap <= 0 {
		c.ThoroughHardCap = defaultBenchThoroughHardCap
	}
	if c.CancelGrace <= 0 {
		c.CancelGrace = defaultBenchCancelGrace
	}
	if c.RetainedTTL <= 0 {
		c.RetainedTTL = defaultBenchRetainedTTL
	}
	if c.MaxRetainedRuns <= 0 {
		c.MaxRetainedRuns = defaultBenchMaxRetainedRuns
	}
	if c.MaxEventsPerRun <= 0 {
		c.MaxEventsPerRun = defaultBenchMaxEventsPerRun
	}
	if c.MaxResultBytes <= 0 {
		c.MaxResultBytes = defaultBenchMaxResultBytes
	}
	if c.MaxHistoryBytes <= 0 {
		c.MaxHistoryBytes = defaultBenchMaxHistoryBytes
	}
	return c
}

// BenchStartRequest asks the Local Computer to run a post-deploy benchmark
// against an already-loaded local model.
type BenchStartRequest struct {
	ModelID   string
	Tests     []string
	Preset    string
	NoHistory bool
}

// BenchStartResult is the immediate acknowledgement of a benchmark start.
// Exactly one of RunID or Refusal is populated.
type BenchStartResult struct {
	RunID   string
	Refusal *wire.LocalModelBenchRefusal
}

// BenchCancelResult reports whether a running benchmark was signaled to stop.
type BenchCancelResult struct {
	Cancelled bool
	RunID     string
}

type benchRun struct {
	modelID    string
	runID      string
	preset     string
	tests      []string
	stateDir   string
	startedAt  time.Time
	finishedAt time.Time
	active     bool
	lastSeq    uint64
	events     []wire.LocalModelBenchEventRecord

	cancelOnce sync.Once
	cancelCh   chan string
	doneCh     chan struct{}
}

func (r *benchRun) requestCancel(reason string) {
	r.cancelOnce.Do(func() {
		r.cancelCh <- reason
	})
}

// BenchManager supervises post-deploy local model benchmark runs and retains
// bounded per-model event ring buffers for reconnect replay.
type BenchManager struct {
	cfg     BenchConfig
	now     func() time.Time
	onEvent func(wire.LocalModelBenchEventRecord)

	mu        sync.Mutex
	activeRun *benchRun
	runs      map[string]*benchRun // keyed by modelID
}

func newBenchManager(cfg BenchConfig, now func() time.Time, onEvent func(wire.LocalModelBenchEventRecord)) *BenchManager {
	if now == nil {
		now = time.Now
	}
	if onEvent == nil {
		onEvent = func(wire.LocalModelBenchEventRecord) {}
	}
	return &BenchManager{
		cfg:     cfg.withDefaults(),
		now:     now,
		onEvent: onEvent,
		runs:    make(map[string]*benchRun),
	}
}

// ActiveCount reports the number of currently running post-deploy benchmarks
// (0 or 1 per Computer).
func (m *BenchManager) ActiveCount() int {
	if m == nil {
		return 0
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.activeRun != nil && m.activeRun.active {
		return 1
	}
	return 0
}

func validateBenchStartRequest(req BenchStartRequest) ([]string, *wire.LocalModelBenchRefusal) {
	if !ValidModelID(req.ModelID) {
		return nil, &wire.LocalModelBenchRefusal{Code: "INVALID_ARGUMENT", Detail: "invalid local model id"}
	}
	if !slices.Contains(validBenchPresets, req.Preset) {
		return nil, &wire.LocalModelBenchRefusal{Code: "INVALID_ARGUMENT", Detail: "preset must be quick or thorough"}
	}
	if len(req.Tests) == 0 || len(req.Tests) > len(validBenchPillars) {
		return nil, &wire.LocalModelBenchRefusal{Code: "INVALID_ARGUMENT", Detail: "tests must contain 1 to 3 pillars"}
	}
	deduped := make([]string, 0, len(req.Tests))
	for _, raw := range req.Tests {
		pillar := strings.TrimSpace(raw)
		if !slices.Contains(validBenchPillars, pillar) {
			return nil, &wire.LocalModelBenchRefusal{Code: "INVALID_ARGUMENT", Detail: "unknown benchmark pillar"}
		}
		if !slices.Contains(deduped, pillar) {
			deduped = append(deduped, pillar)
		}
	}
	if len(deduped) == 0 {
		return nil, &wire.LocalModelBenchRefusal{Code: "INVALID_ARGUMENT", Detail: "tests must contain at least one pillar"}
	}
	return deduped, nil
}

// SupportsBenchmark reports whether the active localmodels kit supports
// post-deploy benchmarks without spawning Python.
func (l *Library) SupportsBenchmark() bool {
	if l == nil {
		return false
	}
	tool := l.currentTool()
	return tool != nil && tool.installed() && tool.SupportsBenchmark()
}

// StartBenchmark validates request inputs, fences launch against StopAll and
// Close, spawns `localmodels library bench --jsonl` with file-backed output
// tailing, answers immediately upon the first `start` or pre-start refusal,
// and supervises the run asynchronously.
func (l *Library) StartBenchmark(ctx context.Context, req BenchStartRequest) BenchStartResult {
	if l == nil || l.bench == nil {
		return BenchStartResult{Refusal: &wire.LocalModelBenchRefusal{Code: CodeToolNotInstalled, Detail: "local model library is unavailable"}}
	}
	tests, refusal := validateBenchStartRequest(req)
	if refusal != nil {
		return BenchStartResult{Refusal: refusal}
	}
	tool := l.currentTool()
	if tool == nil || !tool.installed() {
		return BenchStartResult{Refusal: &wire.LocalModelBenchRefusal{Code: CodeToolNotInstalled, Detail: "localmodels is not installed"}}
	}
	if !tool.SupportsBenchmark() {
		return BenchStartResult{Refusal: &wire.LocalModelBenchRefusal{Code: CodeBenchUnsupported, Detail: "installed localmodels kit does not support benchmarks"}}
	}
	if ctx.Err() != nil {
		return BenchStartResult{Refusal: &wire.LocalModelBenchRefusal{Code: CodeBenchTimeout, Detail: "benchmark start request was cancelled"}}
	}
	waitBudget := l.bench.cfg.StartAckTimeout
	if deadline, ok := ctx.Deadline(); ok {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return BenchStartResult{Refusal: &wire.LocalModelBenchRefusal{Code: CodeBenchTimeout, Detail: "benchmark start request was cancelled"}}
		}
		if remaining < waitBudget {
			waitBudget = remaining
		}
	}

	// Join Library's pre-launch barrier so StopAll waits until this launch
	// either aborts cleanly or registers activeRun + supervisor.
	_, gen, preRefusal := l.enterPreLaunch()
	if preRefusal != nil {
		return BenchStartResult{Refusal: &wire.LocalModelBenchRefusal{Code: "INVALID_STATE", Detail: "local model library is stopping"}}
	}
	preLaunchDone := false
	finishPreLaunch := func() {
		if !preLaunchDone {
			preLaunchDone = true
			l.leavePreLaunch()
			l.wg.Done()
		}
	}
	defer finishPreLaunch()

	run := &benchRun{
		modelID:   req.ModelID,
		preset:    req.Preset,
		tests:     tests,
		stateDir:  tool.StateDirectory,
		startedAt: l.now().UTC(),
		active:    true,
		events:    make([]wire.LocalModelBenchEventRecord, 0, 16),
		cancelCh:  make(chan string, 1),
		doneCh:    make(chan struct{}),
	}

	// Atomically check lifecycle state and register activeRun under l.mu ->
	// l.bench.mu (matching ActiveJobCount's lock order).
	if refusal := l.reserveBenchSlot(req.ModelID, gen, run); refusal != nil {
		return BenchStartResult{Refusal: refusal}
	}

	releasePending := func() {
		l.bench.mu.Lock()
		if l.bench.activeRun == run {
			l.bench.activeRun = nil
		}
		run.active = false
		l.bench.mu.Unlock()
		close(run.doneCh)
	}

	output, err := l.jobOutputWithPrefix("bench-")
	if err != nil {
		slog.Warn("local_models.bench_output_failed", "model", req.ModelID, "error", err)
		releasePending()
		return BenchStartResult{Refusal: &wire.LocalModelBenchRefusal{Code: CodeBenchFailed, Detail: "could not create benchmark output log"}}
	}
	outputPath := output.Name()

	args := buildBenchCLIArgs(req.ModelID, tests, req.Preset, tool.BaseDirectory, req.NoHistory)
	cmd := tool.commandArgs(l.environment, args)
	stderrBuf := newLimitedBuffer(benchMaxStderrBytes)
	cmd.Stdout = output
	cmd.Stderr = stderrBuf

	if err := process.Start(cmd); err != nil {
		_ = output.Close()
		_ = os.Remove(outputPath)
		slog.Warn("local_models.bench_start_failed", "model", req.ModelID, "error", err)
		releasePending()
		return BenchStartResult{Refusal: &wire.LocalModelBenchRefusal{Code: CodeBenchFailed, Detail: "could not start localmodels benchmark process"}}
	}
	_ = output.Close()

	// Fence against StopAll or Close racing with process.Start(cmd) before
	// leaving pre-launch, matching launchJob's stopGen barrier.
	l.mu.Lock()
	fenced := l.closed || l.stoppingCount > 0 || l.stopGen != gen
	if !fenced {
		l.wg.Add(1)
	}
	l.mu.Unlock()
	if fenced {
		_ = process.Signal(cmd, syscall.SIGKILL)
		_ = cmd.Wait()
		process.Release(cmd)
		_ = os.Remove(outputPath)
		releasePending()
		return BenchStartResult{Refusal: &wire.LocalModelBenchRefusal{Code: "INVALID_STATE", Detail: "local model library is stopping"}}
	}

	// Wait on cmd.Wait in a dedicated goroutine and always Release handles after Wait.
	exitedCh := make(chan int, 1)
	go func() {
		waitErr := cmd.Wait()
		code := 0
		if waitErr != nil {
			var exitErr *exec.ExitError
			if errors.As(waitErr, &exitErr) {
				code = exitErr.ExitCode()
			} else {
				code = -1
			}
		}
		process.Release(cmd)
		exitedCh <- code
		close(exitedCh)
	}()

	ackCh := make(chan BenchStartResult, 1)
	sup := newBenchSupervisor(l, run, cmd, outputPath, stderrBuf, exitedCh, ackCh)
	go func() {
		defer l.wg.Done()
		sup.run(ctx, waitBudget)
	}()

	// activeRun and the supervisor goroutine are now live; release the
	// pre-launch barrier so StopAll can observe and cancel activeRun.
	finishPreLaunch()

	// benchSupervisor exclusively owns the accept-vs-timeout decision and
	// releases activeRun before replying on ackCh on any pre-start failure.
	return <-ackCh
}

func (l *Library) reserveBenchSlot(modelID string, gen uint64, run *benchRun) *wire.LocalModelBenchRefusal {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || l.stoppingCount > 0 || l.stopGen != gen {
		return &wire.LocalModelBenchRefusal{Code: "INVALID_STATE", Detail: "local model library is stopping"}
	}
	if _, busy := l.jobs[modelID]; busy {
		return &wire.LocalModelBenchRefusal{Code: "JOB_RUNNING", Detail: "another operation is running on this model"}
	}
	if _, unloading := l.unloading[modelID]; unloading {
		return &wire.LocalModelBenchRefusal{Code: "JOB_RUNNING", Detail: "model is currently unloading"}
	}
	if _, upgrading := l.engineUpgrades[modelID]; upgrading {
		return &wire.LocalModelBenchRefusal{Code: "JOB_RUNNING", Detail: "model is currently upgrading its engine"}
	}

	// Enforce single active benchmark per Computer so concurrent runs never
	// distort GPU/unified-memory throughput or memory-brake telemetry.
	l.bench.mu.Lock()
	defer l.bench.mu.Unlock()
	l.bench.evictExpiredLocked()
	if l.bench.activeRun != nil && l.bench.activeRun.active {
		detail := "another post-deploy benchmark is already running on this Computer"
		if l.bench.activeRun.modelID == modelID {
			detail = "a post-deploy benchmark is already running for this model"
		}
		return &wire.LocalModelBenchRefusal{Code: CodeBenchAlreadyRunning, Detail: detail}
	}
	l.bench.activeRun = run
	return nil
}

// CancelBenchmark signals an active post-deploy benchmark for modelID to stop
// via dual-track cancellation (atomic .cancel file on all OSes + POSIX SIGTERM)
// and waits briefly for the process to unwind.
func (l *Library) CancelBenchmark(modelID, runID string) BenchCancelResult {
	if l == nil || l.bench == nil {
		return BenchCancelResult{}
	}
	if !ValidModelID(modelID) {
		return BenchCancelResult{}
	}
	l.bench.mu.Lock()
	run := l.bench.activeRun
	if run == nil || !run.active || run.modelID != modelID {
		l.bench.mu.Unlock()
		return BenchCancelResult{}
	}
	if runID != "" && run.runID != "" && run.runID != runID {
		l.bench.mu.Unlock()
		return BenchCancelResult{}
	}
	activeRunID := run.runID
	doneCh := run.doneCh
	l.bench.mu.Unlock()

	run.requestCancel("user_cancel")

	// Wait briefly for cooperative exit without exceeding HTTP cancel budgets.
	wait := min(l.bench.cfg.CancelGrace+time.Second, 6*time.Second)
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-doneCh:
	case <-timer.C:
	}
	return BenchCancelResult{Cancelled: true, RunID: activeRunID}
}

// CancelAllBenchmarks cancels any running post-deploy benchmark and waits for
// it to terminate cleanly. Called from Library.StopAll and Daemon.Drain;
// Library.Close stops active benchmarks via l.ctx.Done() and l.wg.Wait().
func (l *Library) CancelAllBenchmarks() {
	if l == nil || l.bench == nil {
		return
	}
	l.bench.mu.Lock()
	run := l.bench.activeRun
	if run == nil || !run.active {
		l.bench.mu.Unlock()
		return
	}
	doneCh := run.doneCh
	l.bench.mu.Unlock()

	run.requestCancel("daemon_stop")

	wait := l.bench.cfg.CancelGrace + 2*time.Second
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-doneCh:
	case <-timer.C:
	}
}

// BenchmarkStatus returns the active or most recently retained benchmark run
// state for modelID, filtering buffered events strictly after afterSeq.
func (l *Library) BenchmarkStatus(modelID string, afterSeq uint64) (wire.LocalModelBenchStatus, error) {
	if !ValidModelID(modelID) {
		return wire.LocalModelBenchStatus{}, errors.New("invalid local model id")
	}
	empty := wire.LocalModelBenchStatus{
		Active:  false,
		ModelID: modelID,
		LastSeq: 0,
		Events:  []wire.LocalModelBenchEventRecord{},
	}
	if l == nil || l.bench == nil {
		return empty, nil
	}
	l.bench.mu.Lock()
	defer l.bench.mu.Unlock()
	l.bench.evictExpiredLocked()

	run := l.bench.runs[modelID]
	if run == nil {
		if l.bench.activeRun != nil && l.bench.activeRun.active && l.bench.activeRun.modelID == modelID {
			run = l.bench.activeRun
		}
	}
	if run == nil {
		return empty, nil
	}
	filtered := make([]wire.LocalModelBenchEventRecord, 0, len(run.events))
	for _, ev := range run.events {
		if ev.Seq > afterSeq {
			filtered = append(filtered, ev)
		}
	}
	return wire.LocalModelBenchStatus{
		Active:  run.active,
		ModelID: modelID,
		RunID:   run.runID,
		LastSeq: run.lastSeq,
		Events:  filtered,
	}, nil
}

func (l *Library) finishBenchRun(run *benchRun, retain bool) {
	l.bench.mu.Lock()
	run.active = false
	run.finishedAt = l.now().UTC()
	if l.bench.activeRun == run {
		l.bench.activeRun = nil
	}
	if !retain {
		if l.bench.runs[run.modelID] == run {
			delete(l.bench.runs, run.modelID)
		}
	} else {
		l.bench.runs[run.modelID] = run
		l.bench.evictExpiredLocked()
	}
	l.bench.mu.Unlock()
}

func (m *BenchManager) appendEventLocked(
	run *benchRun,
	eventType string,
	rawEvent json.RawMessage,
) wire.LocalModelBenchEventRecord {
	run.lastSeq++
	rec := wire.LocalModelBenchEventRecord{
		Seq:        run.lastSeq,
		RunID:      run.runID,
		ModelID:    run.modelID,
		EventType:  eventType,
		ObservedAt: m.now().UTC().Format(time.RFC3339Nano),
		Event:      append(json.RawMessage(nil), rawEvent...),
	}
	if len(run.events) >= m.cfg.MaxEventsPerRun {
		evictBenchEventLocked(run)
	}
	run.events = append(run.events, rec)
	return rec
}

// evictBenchEventLocked drops the oldest progress event so start, pillar_done,
// and terminal events are always preserved in the ring buffer.
func evictBenchEventLocked(run *benchRun) {
	for i, ev := range run.events {
		if ev.EventType == "progress" {
			run.events = append(run.events[:i], run.events[i+1:]...)
			return
		}
	}
	if len(run.events) > 1 {
		run.events = append(run.events[:1], run.events[2:]...)
	} else if len(run.events) == 1 {
		run.events = run.events[:0]
	}
}

func (m *BenchManager) evictExpiredLocked() {
	now := m.now().UTC()
	for modelID, run := range m.runs {
		if run.active {
			continue
		}
		if !run.finishedAt.IsZero() && now.Sub(run.finishedAt) > m.cfg.RetainedTTL {
			delete(m.runs, modelID)
		}
	}
	// Enforce LRU cap over completed runs.
	for len(m.runs) > m.cfg.MaxRetainedRuns {
		var oldestID string
		var oldestAt time.Time
		for modelID, run := range m.runs {
			if run.active {
				continue
			}
			if oldestID == "" || run.finishedAt.Before(oldestAt) {
				oldestID = modelID
				oldestAt = run.finishedAt
			}
		}
		if oldestID == "" {
			break
		}
		delete(m.runs, oldestID)
	}
}
