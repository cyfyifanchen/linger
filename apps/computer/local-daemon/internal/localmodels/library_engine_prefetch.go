package localmodels

import (
	"context"
	"log/slog"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	defaultEnginePrefetchPerModelTimeout = 10 * time.Minute
	enginePrefetchYieldPollInterval      = 250 * time.Millisecond
	maxEnginePrefetchOutputBytes         = 1 << 20
)

// EnginePrefetchReport summarizes one background --stage-only engine pre-warming pass.
type EnginePrefetchReport struct {
	Staged    []string
	Skipped   []string
	Failed    []string
	Preempted bool
}

// StageDriftedEnginesBackground runs sequential, low-priority `--stage-only`
// engine pre-warming for installed models whose inference engine drifted after
// a localmodels kit swap.
//
// Invariants:
//   - Processes at most one model at a time (never parallel).
//   - Never restarts a loaded inference server and never emits user-facing
//     engine-upgrade failure notices.
//   - Yields immediately when a user library action starts, active CLI jobs or
//     inference leases are present, `shouldYield()` returns true, or the
//     Library/context is shutting down.
//   - Honors the Kit's platform exclusions for loaded engines.
func (l *Library) StageDriftedEnginesBackground(
	ctx context.Context,
	goos string,
	shouldYield func() bool,
) EnginePrefetchReport {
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

	tool := l.currentTool()
	if tool == nil || !tool.installed() || !tool.SupportsEngineUpgrade() {
		return report
	}

	l.mu.Lock()
	if l.closed || l.stoppingCount > 0 || l.prefetchUserPreempt > 0 || l.prefetchActive {
		l.mu.Unlock()
		report.Preempted = true
		return report
	}
	runCtx, cancel := context.WithCancel(ctx)
	stopWatch := context.AfterFunc(l.ctx, cancel)
	l.prefetchCancel = cancel
	l.prefetchActive = true
	if l.stagedPrefetchTargets == nil {
		l.stagedPrefetchTargets = make(map[string]string)
	}
	l.mu.Unlock()

	defer func() {
		stopWatch()
		cancel()
		l.mu.Lock()
		l.prefetchActive = false
		l.prefetchCancel = nil
		l.mu.Unlock()
	}()

	isBusy := func() bool {
		if runCtx.Err() != nil {
			return true
		}
		if shouldYield != nil && shouldYield() {
			return true
		}
		l.mu.Lock()
		preempted := l.closed || l.stoppingCount > 0 || l.prefetchUserPreempt > 0
		l.mu.Unlock()
		if preempted {
			return true
		}
		return l.ActiveJobCount() > 0 || l.ActiveInferenceLeaseCount() > 0
	}

	if isBusy() {
		report.Preempted = true
		return report
	}

	snap := l.Snapshot()
	if snap == nil || !snap.Available {
		refreshed := l.Refresh(runCtx)
		snap = &refreshed
	}
	if snap == nil || !snap.Available {
		return report
	}

	type candidate struct {
		id            string
		state         string
		engine        string
		targetVersion string
	}
	var candidates []candidate
	for _, model := range snap.Models {
		if model.State != "idle" && model.State != "loaded" {
			continue
		}
		if model.EngineUpdate == nil || !model.EngineUpdate.Available || !model.EngineUpdate.Upgradeable {
			continue
		}
		candidates = append(candidates, candidate{
			id:            model.ID,
			state:         model.State,
			engine:        model.Engine,
			targetVersion: strings.TrimSpace(model.EngineUpdate.TargetVersion),
		})
	}
	if len(candidates) == 0 {
		return report
	}

	for _, cand := range candidates {
		if isBusy() {
			report.Preempted = true
			return report
		}

		if shouldSkipBackgroundPrefetchForModel(goos, cand.state, cand.engine) {
			report.Skipped = append(report.Skipped, cand.id)
			continue
		}

		l.mu.Lock()
		_, jobRunning := l.jobs[cand.id]
		hasUpgrade := l.hasPendingOrActiveEngineUpgradeLocked(cand.id)
		unloading := l.isUnloadingLocked(cand.id)
		alreadyStaged := cand.targetVersion != "" && l.stagedPrefetchTargets[cand.id] == cand.targetVersion
		l.mu.Unlock()
		if jobRunning || hasUpgrade || unloading || alreadyStaged {
			report.Skipped = append(report.Skipped, cand.id)
			continue
		}

		currentTool := l.currentTool()
		if currentTool == nil || !currentTool.installed() || !currentTool.SupportsEngineUpgrade() {
			report.Preempted = true
			return report
		}

		stageAction := Action{
			Name:      ActionUpgradeEngine,
			Model:     cand.id,
			StageOnly: true,
		}
		stageCtx, stageCancel := context.WithTimeout(runCtx, defaultEnginePrefetchPerModelTimeout)
		var stopYieldWatcher func()
		if shouldYield != nil {
			watchDone := make(chan struct{})
			go func() {
				ticker := time.NewTicker(enginePrefetchYieldPollInterval)
				defer ticker.Stop()
				for {
					select {
					case <-watchDone:
						return
					case <-stageCtx.Done():
						return
					case <-ticker.C:
						if shouldYield() {
							stageCancel()
							return
						}
					}
				}
			}()
			stopYieldWatcher = func() { close(watchDone) }
		}
		_, stderr, exitCode, err := currentTool.runBuffered(
			stageCtx,
			l.environment,
			"",
			"engine-prefetch",
			maxEnginePrefetchOutputBytes,
			currentTool.arguments(stageAction),
			nil,
		)
		if stopYieldWatcher != nil {
			stopYieldWatcher()
		}
		stageCancel()

		if runCtx.Err() != nil || isBusy() {
			report.Preempted = true
			return report
		}
		if err != nil || exitCode != 0 {
			slog.Warn("local_models.engine_prefetch.stage_failed",
				"model", cand.id,
				"exit_code", exitCode,
				"error", err,
				"stderr", summarizeSmokeStderr(stderr),
			)
			report.Failed = append(report.Failed, cand.id)
			continue
		}

		l.mu.Lock()
		if cand.targetVersion != "" && l.stagedPrefetchTargets != nil {
			l.stagedPrefetchTargets[cand.id] = cand.targetVersion
		}
		l.mu.Unlock()
		report.Staged = append(report.Staged, cand.id)
		slog.Info("local_models.engine_prefetch.staged",
			"model", cand.id,
			"target_version", cand.targetVersion,
		)
	}

	return report
}

// shouldSkipBackgroundPrefetchForModel enforces the Windows PolyStrata guard so
// background --stage-only prefetch never contends with loaded Windows executables.
func shouldSkipBackgroundPrefetchForModel(goos, state, engine string) bool {
	return state == "loaded" && slices.Contains(kitpolicy.Current().PrefetchExclusions[goos], kitpolicy.EngineName(engine))
}

// Compile-time check that wire.LocalModel stays imported for snapshot fields.
var _ wire.LocalModel
