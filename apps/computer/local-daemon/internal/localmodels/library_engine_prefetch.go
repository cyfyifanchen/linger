package localmodels

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"os"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	maxPrefetchStageLogBytes = 16 << 20
	prefetchYieldWaitBudget  = 7 * time.Second
)

type bgPrefetchStageHandle struct {
	cancel     func()
	done       chan struct{}
	cleanupErr error
}

// libraryPrefetchState coordinates background --stage-only preemption with
// user-initiated Library actions and KitUpdater Apply/Rollback without nesting
// locks with Library.mu.
type libraryPrefetchState struct {
	mu           sync.Mutex
	activeHandle *bgPrefetchStageHandle
	userOpCount  int
}

type prefetchStageStatus string

const (
	prefetchStageStaged   prefetchStageStatus = "staged"
	prefetchStageSkipped  prefetchStageStatus = "skipped"
	prefetchStageDeferred prefetchStageStatus = "deferred"
	prefetchStageYielded  prefetchStageStatus = "yielded"
	prefetchStageCanceled prefetchStageStatus = "canceled"
	prefetchStageFailed   prefetchStageStatus = "failed"
)

type prefetchStageOutcome struct {
	status     prefetchStageStatus
	reason     string
	userBusy   bool
	cleanupErr error
}

func isEngineUpdateAlreadyStaged(eu *wire.LocalModelEngineUpdate) bool {
	return eu != nil &&
		eu.DownloadBytes != nil && *eu.DownloadBytes == 0 &&
		eu.DiskDeltaBytes != nil && *eu.DiskDeltaBytes == 0
}

func effectivePrefetchModelState(model wire.LocalModel) string {
	if model.State == "loading" && model.ConcurrencyProbing != nil && *model.ConcurrencyProbing {
		return "loaded"
	}
	return model.State
}

func hasLoadedPolyStrataModel(models []wire.LocalModel) bool {
	for _, model := range models {
		if effectivePrefetchModelState(model) == "loaded" && isPolyStrataEngine(normalizeEngineName(model.Engine)) {
			return true
		}
	}
	return false
}

func shouldDeferWindowsPolyStrataLiveVenv(goos string, model wire.LocalModel, anyLoadedPolyStrata, supportsVersionedStaging bool) bool {
	return goos == "windows" &&
		!supportsVersionedStaging &&
		isPolyStrataEngine(normalizeEngineName(model.Engine)) &&
		(anyLoadedPolyStrata || effectivePrefetchModelState(model) == "loaded")
}

// yieldBackgroundPrefetchStage cancels any active background --stage-only
// subprocess owned by l and waits briefly for it to exit so user-initiated
// actions and KitUpdater Apply/Rollback never race with background staging.
func (l *Library) yieldBackgroundPrefetchStage(ctx context.Context) error {
	if l == nil {
		return nil
	}
	l.prefetchStage.mu.Lock()
	handle := l.prefetchStage.activeHandle
	l.prefetchStage.mu.Unlock()
	return waitPrefetchHandleDone(ctx, handle)
}

// beginUserPrefetchPreemption prevents new staging while foreground work runs.
func (l *Library) beginUserPrefetchPreemption(ctx context.Context) (func(), error) {
	if l == nil {
		return func() {}, nil
	}
	l.prefetchStage.mu.Lock()
	l.prefetchStage.userOpCount++
	handle := l.prefetchStage.activeHandle
	l.prefetchStage.mu.Unlock()
	var released atomic.Bool
	release := func() {
		if released.CompareAndSwap(false, true) {
			l.prefetchStage.mu.Lock()
			l.prefetchStage.userOpCount--
			l.prefetchStage.mu.Unlock()
		}
	}
	if err := waitPrefetchHandleDone(ctx, handle); err != nil {
		release()
		return nil, err
	}
	return release, nil
}

func waitPrefetchHandleDone(ctx context.Context, handle *bgPrefetchStageHandle) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if handle == nil {
		return nil
	}
	handle.cancel()
	timer := time.NewTimer(prefetchYieldWaitBudget)
	defer timer.Stop()
	select {
	case <-handle.done:
		return handle.cleanupErr
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return errors.New("engine staging did not stop")
	}
}

func foregroundPrefetchContext(ctx, lifetime context.Context, deadline time.Time) (context.Context, func()) {
	if ctx == nil {
		ctx = context.Background()
	}
	var wait context.Context
	var cancel context.CancelFunc
	if deadline.IsZero() {
		wait, cancel = context.WithCancel(ctx)
	} else {
		wait, cancel = context.WithDeadline(ctx, deadline)
	}
	stop := func() bool { return false }
	if lifetime != nil {
		stop = context.AfterFunc(lifetime, cancel)
	}
	return wait, func() { stop(); cancel() }
}

func prefetchBusyRefusal() *wire.LocalModelActionRefusal {
	return &wire.LocalModelActionRefusal{Code: CodeModelBusy, Detail: "engine staging is still stopping"}
}

// hasActiveUserWorkLocked reports whether any user-initiated or adopted library
// CLI job is active. Active LLM inference leases (activity[id].activeLeases)
// are checked separately by StageDriftedEnginesBackground so background staging
// yields immediately whenever inference leases are active. Caller holds l.mu.
func (l *Library) hasActiveUserWorkLocked(modelID string, selfHoldingPreLaunch bool) bool {
	if len(l.jobs) > 0 || len(l.engineUpgrades) > 0 || len(l.unloading) > 0 {
		return true
	}
	minPreLaunch := 0
	if selfHoldingPreLaunch {
		minPreLaunch = 1
	}
	if l.activePreLaunch > minPreLaunch {
		return true
	}
	if modelID != "" {
		if _, pending := l.pendingEngineUpgrades[modelID]; pending {
			return true
		}
	}
	if l.current != nil {
		for i := range l.current.Models {
			if l.isAdoptedJobLocked(&l.current.Models[i]) {
				return true
			}
		}
	}
	return false
}

func (l *Library) prefetchStageOutput() (*os.File, error) {
	if strings.TrimSpace(l.jobDirectory) != "" {
		return l.jobOutput()
	}
	return os.CreateTemp("", "localmodels-prefetch-*.jsonl")
}

// stageEngineUpgradeBackground runs `localmodels library upgrade --model <id>
// --stage-only --base-dir <base> --jsonl` in the background without modifying
// user-visible overlays or failure banners, without restarting any loaded
// server, yielding cleanly to user actions or BUSY, and terminating cleanly
// when ctx or StopAll cancels.
func (l *Library) stageEngineUpgradeBackground(ctx context.Context, modelID, effectiveGOOS string, shouldYield func() bool) prefetchStageOutcome {
	if l == nil {
		return prefetchStageOutcome{status: prefetchStageSkipped, reason: "nil_library"}
	}
	if ctx.Err() != nil {
		return prefetchStageOutcome{status: prefetchStageCanceled}
	}

	launchCtx, gen, refusal := l.enterPreLaunch()
	if refusal != nil {
		return prefetchStageOutcome{status: prefetchStageSkipped, reason: refusal.Code}
	}
	var preLaunchReleased atomic.Bool
	releasePreLaunch := func() {
		if preLaunchReleased.CompareAndSwap(false, true) {
			l.leavePreLaunch()
			l.wg.Done()
		}
	}
	defer releasePreLaunch()

	tool := l.currentTool()
	if tool == nil || tool.StateDirectory == "" || !tool.installed() || !tool.SupportsEngineUpgrade() {
		return prefetchStageOutcome{status: prefetchStageSkipped, reason: "tool_unavailable"}
	}
	// Resolve manifest capabilities before acquiring l.mu so no synchronous
	// filesystem I/O runs while holding the hot-path mutex.
	supportsVersionedStaging := tool.SupportsVersionedEngineStaging()

	timeout := l.actionTimeout
	if timeout <= 0 {
		timeout = defaultActionTimeout
	}
	stageCtx, stageCancel := context.WithTimeout(ctx, timeout)
	defer stageCancel()
	stopLaunchWatch := context.AfterFunc(launchCtx, stageCancel)
	defer stopLaunchWatch()

	var userYielded atomic.Bool
	handle := &bgPrefetchStageHandle{
		cancel: func() {
			userYielded.Store(true)
			stageCancel()
		},
		done: make(chan struct{}),
	}
	if !l.registerPrefetchStageHandle(handle) {
		return prefetchStageOutcome{status: prefetchStageYielded, reason: "user_activity", userBusy: true}
	}
	defer l.finishPrefetchStage(handle, releasePreLaunch)

	if shouldYield != nil && shouldYield() {
		return prefetchStageOutcome{status: prefetchStageYielded, reason: "user_activity", userBusy: true}
	}
	target, early := l.checkPrefetchStagePreconditions(gen, modelID, effectiveGOOS, supportsVersionedStaging)
	if early.status != "" {
		return early
	}
	if l.engineUpgradeBlocked(target) {
		return prefetchStageOutcome{status: prefetchStageSkipped, reason: "backoff"}
	}

	stopWatcher := l.startPrefetchStageWatcher(stageCtx, stageCancel, gen, modelID, shouldYield, &userYielded)
	defer stopWatcher()
	outcome := l.executePrefetchStageCommand(ctx, launchCtx, stageCtx, tool, modelID, &userYielded)
	handle.cleanupErr = outcome.cleanupErr
	switch outcome.status {
	case prefetchStageStaged:
		l.setStagedEngine(modelID, target.version)
		l.recordEngineOutcome(target, engineSucceeded)
	case prefetchStageFailed:
		if deterministicEngineFailure(outcome.reason) {
			l.recordEngineOutcome(target, engineRejected)
		} else {
			l.recordEngineOutcome(target, engineTransientFailure)
		}
	}
	return outcome
}

func (l *Library) finishPrefetchStage(handle *bgPrefetchStageHandle, releasePreLaunch func()) {
	if handle.cleanupErr != nil {
		l.fenceEngineMaintenance()
	} else {
		l.unregisterPrefetchStageHandle(handle)
	}
	releasePreLaunch()
	close(handle.done)
}

func (l *Library) registerPrefetchStageHandle(handle *bgPrefetchStageHandle) bool {
	l.prefetchStage.mu.Lock()
	defer l.prefetchStage.mu.Unlock()
	if l.prefetchStage.userOpCount > 0 || l.prefetchStage.activeHandle != nil {
		return false
	}
	l.prefetchStage.activeHandle = handle
	return true
}

func (l *Library) unregisterPrefetchStageHandle(handle *bgPrefetchStageHandle) {
	l.prefetchStage.mu.Lock()
	if l.prefetchStage.activeHandle == handle {
		l.prefetchStage.activeHandle = nil
	}
	l.prefetchStage.mu.Unlock()
}

func (l *Library) checkPrefetchStagePreconditions(
	gen uint64,
	modelID, effectiveGOOS string,
	supportsVersionedStaging bool,
) (engineTarget, prefetchStageOutcome) {
	receipt := l.reconcileStagedEngines()[modelID]
	l.mu.Lock()
	defer l.mu.Unlock()

	if l.launchRefusalLocked(gen) != nil {
		return engineTarget{}, prefetchStageOutcome{status: prefetchStageSkipped, reason: "library_stopping"}
	}
	if l.hasActiveUserWorkLocked(modelID, true) {
		return engineTarget{}, prefetchStageOutcome{status: prefetchStageYielded, reason: "user_activity", userBusy: true}
	}
	row := l.rowLocked(func(m wire.LocalModel) bool { return m.ID == modelID })
	if row == nil {
		return engineTarget{}, prefetchStageOutcome{status: prefetchStageSkipped, reason: "unknown_model"}
	}
	state := effectivePrefetchModelState(*row)
	if state != "loaded" && state != "idle" {
		return engineTarget{}, prefetchStageOutcome{status: prefetchStageSkipped, reason: "state_changed"}
	}
	target, drift := engineDrift(*row)
	if !drift || l.locallyStagedLocked(target, row.EngineUpdate, receipt, supportsVersionedStaging) {
		return engineTarget{}, prefetchStageOutcome{status: prefetchStageSkipped, reason: "not_upgradeable"}
	}
	anyLoadedPolyStrata := l.current != nil && hasLoadedPolyStrataModel(l.current.Models)
	if shouldDeferWindowsPolyStrataLiveVenv(effectiveGOOS, *row, anyLoadedPolyStrata, supportsVersionedStaging) {
		slog.Info("localmodels.kit_prefetch.phase2_deferred_windows_live_venv",
			"model", modelID,
			"engine", row.Engine,
		)
		return engineTarget{}, prefetchStageOutcome{status: prefetchStageDeferred, reason: "windows_live_venv"}
	}
	return target, prefetchStageOutcome{}
}

func (l *Library) startPrefetchStageWatcher(
	stageCtx context.Context,
	stageCancel context.CancelFunc,
	gen uint64,
	modelID string,
	shouldYield func() bool,
	userYielded *atomic.Bool,
) func() {
	watcherDone := make(chan struct{})
	go func() {
		defer close(watcherDone)
		ticker := time.NewTicker(250 * time.Millisecond)
		defer ticker.Stop()
		for {
			l.mu.Lock()
			stopping := l.closed || l.stoppingCount > 0 || l.stopGen != gen
			busy := !stopping && l.hasActiveUserWorkLocked(modelID, true)
			ch := l.changed
			l.mu.Unlock()
			if stopping {
				stageCancel()
				return
			}
			if busy || (shouldYield != nil && shouldYield()) {
				userYielded.Store(true)
				stageCancel()
				return
			}
			select {
			case <-stageCtx.Done():
				return
			case <-ch:
			case <-ticker.C:
			}
		}
	}()
	return func() {
		stageCancel()
		<-watcherDone
	}
}

func (l *Library) executePrefetchStageCommand(
	parentCtx, launchCtx, stageCtx context.Context,
	tool *Tool,
	modelID string,
	userYielded *atomic.Bool,
) prefetchStageOutcome {
	output, err := l.prefetchStageOutput()
	if err != nil {
		slog.Warn("localmodels.kit_prefetch.phase2_output_failed", "model", modelID, "error", err)
		return prefetchStageOutcome{status: prefetchStageFailed, reason: "output_failed"}
	}
	outputPath := output.Name()
	defer func() {
		_ = output.Close()
		_ = os.Remove(outputPath)
	}()

	cmd := tool.command(l.environment, Action{
		Name:      ActionUpgradeEngine,
		Model:     modelID,
		StageOnly: true,
	})
	cmd.Stdout, cmd.Stderr = output, output

	slog.Info("localmodels.kit_prefetch.phase2_stage_started", "model", modelID)
	runErr := process.Run(stageCtx, cmd, time.Second)
	_ = output.Close()
	var cleanupErr error
	if errors.Is(runErr, process.ErrCleanupUnconfirmed) {
		cleanupErr = process.ErrCleanupUnconfirmed
		slog.Warn("localmodels.engine_stage_cleanup_unconfirmed", "model", modelID)
	}

	if userYielded.Load() {
		slog.Info("localmodels.kit_prefetch.phase2_yielded", "model", modelID, "reason", "user_activity")
		return prefetchStageOutcome{status: prefetchStageYielded, reason: "user_activity", userBusy: true, cleanupErr: cleanupErr}
	}
	if parentCtx.Err() != nil || launchCtx.Err() != nil {
		slog.Info("localmodels.kit_prefetch.phase2_canceled", "model", modelID)
		return prefetchStageOutcome{status: prefetchStageCanceled, cleanupErr: cleanupErr}
	}

	outcome := classifyPrefetchStageResult(modelID, outputPath, runErr)
	outcome.cleanupErr = cleanupErr
	return outcome
}

func classifyPrefetchStageResult(modelID, outputPath string, runErr error) prefetchStageOutcome {
	file, err := os.Open(outputPath)
	if err != nil {
		return prefetchStageOutcome{status: prefetchStageFailed, reason: "output_unreadable"}
	}
	defer file.Close()
	parsed := parseEngineUpgradeOutput(file, modelID)
	errCode := ""
	errDetail := ""
	if parsed.lastError != nil {
		errCode = strings.ToUpper(strings.TrimSpace(parsed.lastError.effectiveCode()))
		errDetail = parsed.lastError.effectiveDetail()
	}
	if isPrefetchBusyCode(errCode) {
		slog.Info("localmodels.kit_prefetch.phase2_yielded", "model", modelID, "code", errCode)
		return prefetchStageOutcome{status: prefetchStageYielded, reason: errCode}
	}

	stageOK := parsed.stageDone == nil || parsed.stageDone.OK == nil || *parsed.stageDone.OK
	resultOK := parsed.finalResult == nil || parsed.finalResult.OK == nil || *parsed.finalResult.OK
	if parsed.finalResult != nil && slices.Contains(parsed.finalResult.Skipped, modelID) {
		return prefetchStageOutcome{status: prefetchStageSkipped, reason: "skipped"}
	}
	confirmed := parsed.stageDone != nil && parsed.stageDone.OK != nil || parsed.finalResult != nil && parsed.finalResult.OK != nil
	if runErr == nil && stageOK && resultOK && parsed.lastError == nil && confirmed {
		slog.Info("localmodels.kit_prefetch.phase2_model_staged", "model", modelID)
		return prefetchStageOutcome{status: prefetchStageStaged}
	}

	attrs := []any{"model", modelID}
	if errCode != "" {
		attrs = append(attrs, "code", errCode)
	}
	if errDetail != "" {
		attrs = append(attrs, "detail", redact.Text(clip(errDetail, 500)))
	}
	if runErr != nil {
		attrs = append(attrs, "error", redact.Text(clip(runErr.Error(), 500)))
	}
	slog.Warn("localmodels.kit_prefetch.phase2_stage_failed", attrs...)
	return prefetchStageOutcome{status: prefetchStageFailed, reason: errCode}
}

type engineUpgradeOutput struct {
	modelDone   *upgradeEvent
	stageDone   *upgradeEvent
	finalResult *upgradeEvent
	lastError   *upgradeEvent
}

func parseEngineUpgradeOutput(file io.Reader, modelID string) engineUpgradeOutput {
	var out engineUpgradeOutput

	reader := bufio.NewReader(io.LimitReader(file, maxPrefetchStageLogBytes))
	var pending []byte
	consume := func(line []byte) {
		event, ok := parseUpgradeEvent(bytes.TrimSpace(line))
		if !ok || (event.ModelID != "" && event.ModelID != modelID) {
			return
		}
		switch event.Event {
		case "model_done":
			out.modelDone = &event
			if event.OK != nil && !*event.OK || event.RolledBack {
				out.lastError = &event
			}
		case "stage_done":
			out.stageDone = &event
			if event.OK != nil && !*event.OK {
				out.lastError = &event
			}
		case "result":
			out.finalResult = &event
			if event.OK != nil && !*event.OK && out.lastError == nil {
				out.lastError = &event
			}
		case "error":
			out.lastError = &event
		}
	}
	for {
		chunk, readErr := reader.ReadBytes('\n')
		if len(chunk) > 0 {
			pending = append(pending, chunk...)
			if len(pending) > maxEventLine {
				pending = nil
			}
		}
		if readErr == nil {
			consume(pending)
			pending = nil
			continue
		}
		if len(pending) > 0 {
			consume(pending)
		}
		break
	}
	return out
}

func isPrefetchBusyCode(code string) bool {
	switch code {
	case "BUSY", "JOB_RUNNING", "MODEL_BUSY", "LOCK_BUSY", "CANCELLED", "CANCELED":
		return true
	default:
		return false
	}
}

// EnginePrefetchReport summarizes a background engine staging pass.
type EnginePrefetchReport struct {
	Staged    []string
	Skipped   []string
	Failed    []string
	Preempted bool
}

// CancelBackgroundEnginePrefetch cancels and waits for engine staging to exit.
func (l *Library) CancelBackgroundEnginePrefetch(ctx context.Context) error {
	return l.yieldBackgroundPrefetchStage(ctx)
}

// StageDriftedEnginesBackground stages installed engines one at a time.
func (l *Library) StageDriftedEnginesBackground(ctx context.Context, goos string, shouldYield func() bool) EnginePrefetchReport {
	var report EnginePrefetchReport
	if l == nil {
		return report
	}
	if ctx == nil {
		ctx = l.ctx
	}
	if goos == "" {
		goos = runtime.GOOS
	}
	shouldPreempt := func() bool {
		return l.ActiveInferenceLeaseCount() > 0 || shouldYield != nil && shouldYield()
	}
	if shouldPreempt() {
		report.Preempted = true
		return report
	}
	tool := l.currentTool()
	if tool == nil || !tool.installed() || !tool.SupportsEngineUpgrade() {
		return report
	}
	snap := l.Snapshot()
	if snap == nil || !snap.Available || normalizeToolVersion(snap.ToolVersion) != normalizeToolVersion(tool.VersionFromDisk()) || !tool.SupportsVersionedEngineStaging() {
		refreshed := l.Refresh(ctx)
		snap = &refreshed
	}
	if !snap.Available || ctx.Err() != nil {
		return report
	}
	l.reconcileStagedEngines()
	for _, model := range snap.Models {
		if ctx.Err() != nil {
			report.Preempted = true
			break
		}
		if _, drift := engineDrift(model); !drift {
			continue
		}
		outcome := l.stageEngineUpgradeBackground(ctx, model.ID, goos, shouldPreempt)
		switch outcome.status {
		case prefetchStageStaged:
			report.Staged = append(report.Staged, model.ID)
		case prefetchStageFailed:
			report.Failed = append(report.Failed, model.ID)
		case prefetchStageYielded, prefetchStageCanceled:
			report.Preempted = true
			return report
		default:
			report.Skipped = append(report.Skipped, model.ID)
		}
	}
	if len(report.Staged) > 0 && ctx.Err() == nil {
		l.Refresh(ctx)
		l.reconcileStagedEngines()
	}
	return report
}
