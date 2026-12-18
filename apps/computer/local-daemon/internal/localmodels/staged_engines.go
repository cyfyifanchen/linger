package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type engineTarget struct {
	modelID string
	version string
}

type stagedEngine struct {
	TargetVersion string    `json:"target_version"`
	StagedAt      time.Time `json:"staged_at"`
}

type engineMaintenance struct {
	cooldown      time.Duration
	running       bool
	cleanupFenced bool
	stagedMu      sync.Mutex
	policyMu      sync.Mutex
	// Status reads hold refreshMu until publication. Commit readiness alongside
	// the corresponding model rows under Library.mu.
	pendingReady map[engineTarget]bool
	ready        map[engineTarget]bool
	// A failed post-restart read must keep fencing the Pi selector even
	// after the CLI job has exited and the row has disappeared from status.
	unpublished map[string]string
}

func (l *Library) mapEngineStatus(stdout []byte) (wire.LocalModelsSnapshot, []DirectPiModelSpec, error) {
	l.engines.pendingReady = make(map[engineTarget]bool)
	return mapStatusWithStaging(stdout, l.now(), l.engines.pendingReady)
}

func readEngineState[T any](path string) map[string]T {
	var entries map[string]T
	raw, err := privatefs.ReadFile(path, 1<<20)
	if err != nil || json.Unmarshal(raw, &entries) != nil || entries == nil {
		return make(map[string]T)
	}
	return entries
}

func (l *Library) stagedEngines() map[string]stagedEngine {
	l.engines.stagedMu.Lock()
	defer l.engines.stagedMu.Unlock()
	return readEngineState[stagedEngine](filepath.Join(l.currentTool().StateDirectory, "staged-engines.json"))
}

func (l *Library) setStagedEngine(id, version string) {
	tool := l.currentTool()
	if tool == nil || tool.StateDirectory == "" {
		return
	}
	l.engines.stagedMu.Lock()
	defer l.engines.stagedMu.Unlock()
	path := filepath.Join(tool.StateDirectory, "staged-engines.json")
	entries := readEngineState[stagedEngine](path)
	if entries[id].TargetVersion == version {
		return
	}
	if version == "" {
		delete(entries, id)
	} else {
		entries[id] = stagedEngine{TargetVersion: version, StagedAt: l.now().UTC()}
	}
	if err := writePrivateJSON(path, entries); err != nil {
		slog.Warn("local_models.staged_engines_write_failed", "error", err)
	}
}

func engineDrift(model wire.LocalModel) (engineTarget, bool) {
	update := model.EngineUpdate
	if !ValidModelID(model.ID) || update == nil || !update.Available || !update.Upgradeable ||
		update.TargetVersion == "" || update.TargetVersion == update.InstalledVersion ||
		(update.ReusesWeights != nil && !*update.ReusesWeights) {
		return engineTarget{}, false
	}
	return engineTarget{model.ID, update.TargetVersion}, true
}

func (l *Library) locallyStagedLocked(target engineTarget, update *wire.LocalModelEngineUpdate, receipt stagedEngine, versioned bool) bool {
	ready, known := l.engines.ready[target]
	if !versioned {
		return (!known || ready) && isEngineUpdateAlreadyStaged(update)
	}
	if known {
		return ready
	}
	return receipt.TargetVersion == target.version || isEngineUpdateAlreadyStaged(update)
}

// Legacy upgrade can fetch an engine. Re-read status immediately before use
// because prune can remove the staged directory after a successful stage.
func (l *Library) legacyStagedTarget(ctx context.Context, tool *Tool, id, state, goos string) (engineTarget, bool) {
	stdout, code, err := l.runOnceWithTool(ctx, tool, Action{Name: ActionRefresh})
	if err != nil || code != 0 {
		return engineTarget{}, false
	}
	readiness := make(map[engineTarget]bool)
	snap, _, err := mapStatusWithStaging(stdout, l.now(), readiness)
	if err != nil || !snap.Available {
		return engineTarget{}, false
	}
	i := slices.IndexFunc(snap.Models, func(m wire.LocalModel) bool { return m.ID == id })
	if i < 0 {
		l.setStagedEngine(id, "")
		return engineTarget{}, false
	}
	row := snap.Models[i]
	target, drift := engineDrift(row)
	ready, known := readiness[target]
	staged := drift && (!known || ready) && isEngineUpdateAlreadyStaged(row.EngineUpdate)
	if !staged || l.stagedEngines()[id].TargetVersion != target.version {
		l.setStagedEngine(id, "")
	}
	if !staged || row.State != state || shouldDeferWindowsPolyStrataLiveVenv(goos, row, hasLoadedPolyStrataModel(snap.Models), false) {
		return engineTarget{}, false
	}
	return target, true
}

// Resolve an unpublished target from local status. Explicit facts keep a
// missing or invalid cache from triggering a live hardware probe.
func (l *Library) versionedStartupTarget(ctx context.Context, tool *Tool, id string) (engineTarget, bool) {
	l.mu.Lock()
	row := l.rowLocked(func(m wire.LocalModel) bool { return m.ID == id })
	if row != nil && l.current.Available {
		model := *row
		model.EngineUpdate = cloneEngineUpdate(row.EngineUpdate)
		l.mu.Unlock()
		target, drift := engineDrift(model)
		return target, drift && model.State == "idle"
	}
	l.mu.Unlock()
	checkCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	args := append(tool.arguments(Action{Name: ActionRefresh}), "--facts", filepath.Join(tool.StateDirectory, "facts", "local.json"))
	data, _, exit, err := tool.runBuffered(checkCtx, l.environment, l.jobDirectory, "engine-check", maxStatusOutputBytes, args, nil)
	if err != nil || exit != 0 || checkCtx.Err() != nil {
		return engineTarget{}, false
	}
	snap, _, err := mapStatusWithSpecs(data, l.now())
	if err == nil && snap.Available {
		for _, model := range snap.Models {
			if model.ID == id && model.State == "idle" {
				return engineDrift(model)
			}
		}
	}
	return engineTarget{}, false
}

// The caller holds lifecycleMu. Only a versioned kit with a matching staged
// receipt can apply an engine before restoring the stopped model.
func (l *Library) applyStagedBeforeLoad(ctx context.Context, id string) {
	launchCtx, gen, refusal := l.enterPreLaunch()
	if refusal != nil {
		return
	}
	defer l.wg.Done()
	defer l.leavePreLaunch()
	tool := l.currentTool()
	if !tool.SupportsVersionedEngineStaging() || l.toolHandle.ActiveOrigin() == KitOriginDev || IsDevLocalModelsEnvironment(l.environment) {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	defer context.AfterFunc(launchCtx, cancel)()
	target, ok := l.versionedStartupTarget(ctx, tool, id)
	if ok && l.stagedEngines()[id].TargetVersion != target.version {
		l.setStagedEngine(id, "")
		return
	}
	if !ok || ctx.Err() != nil || l.engineUpgradeBlocked(target) {
		return
	}
	action := Action{Name: ActionUpgradeEngine, Model: id, applyStaged: true, onlyUnloaded: true}
	l.mu.Lock()
	ensure := l.engineTurnLocked(id)
	if l.launchRefusalLocked(gen) != nil || l.hasActiveUserWorkLocked(id, true) || l.probes[id] != nil || l.prefixWarmups[id] != nil ||
		(l.activity[id] != nil && l.activity[id].activeLeases > 0) {
		l.mu.Unlock()
		return
	}
	select {
	case ensure.turn <- struct{}{}:
	default:
		l.mu.Unlock()
		return
	}
	l.jobs[id] = &job{action: action}
	l.mu.Unlock()
	defer func() {
		l.mu.Lock()
		delete(l.jobs, id)
		l.wakeChangedLocked()
		l.mu.Unlock()
		<-ensure.turn
	}()

	l.applyStaged(ctx, tool, target, action)
}

func (l *Library) engineTurnLocked(id string) *ensureLoad {
	ensure := l.ensures[id]
	if ensure == nil {
		ensure = &ensureLoad{turn: make(chan struct{}, 1)}
		l.ensures[id] = ensure
	}
	return ensure
}

func (l *Library) applyStaged(ctx context.Context, tool *Tool, target engineTarget, action Action) (deferred bool) {
	stdout, _, exitCode, err := tool.runBuffered(ctx, l.environment, l.jobDirectory, "engine-switch", maxPrefetchStageLogBytes, tool.arguments(action), nil)
	out := parseEngineUpgradeOutput(bytes.NewReader(stdout), target.modelID)
	result := out.finalResult
	// A recovered rollback exits nonzero and reports ok:false. Preserve
	// the live engine and retire the broken target before interpreting exit.
	rolledBack := out.modelDone != nil && out.modelDone.RolledBack ||
		result != nil && (result.RolledBack || slices.Contains(result.RolledBackIDs, target.modelID))
	switch {
	case rolledBack:
		l.recordEngineOutcome(target, engineRejected)
		slog.Info("local_models.staged_engine_rolled_back", "model", target.modelID)
	case action.preserveVoice && out.voiceDeferred(target.modelID):
		return true
	case result != nil && slices.Contains(result.Skipped, target.modelID) || out.modelDone != nil && out.modelDone.Status == "skipped":
		l.setStagedEngine(target.modelID, "")
		return false
	case err != nil || exitCode != 0 || out.lastError != nil || result == nil || result.OK == nil || !*result.OK:
		code := ""
		if out.lastError != nil {
			code = out.lastError.effectiveCode()
		}
		if isPrefetchBusyCode(code) || ctx.Err() != nil {
			return false
		}
		if out.modelDone != nil || deterministicEngineFailure(code) {
			l.recordEngineOutcome(target, engineRejected)
			l.setStagedEngine(target.modelID, "")
		} else {
			l.recordEngineOutcome(target, engineTransientFailure)
		}
		slog.Warn("local_models.staged_engine_apply_failed", "model", target.modelID, "exit_code", exitCode)
		return false
	default:
		l.recordEngineOutcome(target, engineSucceeded)
	}
	l.setStagedEngine(target.modelID, "")
	l.invalidateEngineUpgradeCaches(target.modelID)
	return false
}

func (out engineUpgradeOutput) voiceDeferred(id string) bool {
	const reason = "VOICE_ACTIVE_MEMORY_TIGHT"
	if event := out.modelDone; event != nil && event.Status == "skipped" && event.Reason == reason {
		return true
	}
	result := out.finalResult
	if result == nil {
		return false
	}
	for _, detail := range result.Details {
		if (detail.ModelID == "" || detail.ModelID == id) && detail.Status == "skipped" && detail.Reason == reason {
			return true
		}
	}
	return false
}

// Discard receipts for removed models and superseded or installed targets.
// Serialize the comparison with stage writers, snapshotting rows only while
// holding the library lock. A failed status read carries no deletion evidence.
func (l *Library) reconcileStagedEngines() map[string]stagedEngine {
	l.engines.stagedMu.Lock()
	defer l.engines.stagedMu.Unlock()
	tool := l.currentTool()
	versioned := tool.SupportsVersionedEngineStaging()
	path := filepath.Join(tool.StateDirectory, "staged-engines.json")
	entries := readEngineState[stagedEngine](path)
	before := len(entries)
	if before == 0 {
		return entries
	}
	l.mu.Lock()
	if l.current != nil && l.current.Available {
		for id, receipt := range entries {
			row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == id })
			if row == nil || row.State == "absent" {
				delete(entries, id)
				continue
			}
			target := engineTarget{id, receipt.TargetVersion}
			if !versioned && !l.locallyStagedLocked(target, row.EngineUpdate, receipt, false) {
				delete(entries, id)
				continue
			}
			if update := row.EngineUpdate; update != nil && (update.InstalledVersion == receipt.TargetVersion ||
				update.TargetVersion != "" && update.TargetVersion != receipt.TargetVersion) {
				delete(entries, id)
			}
		}
	}
	l.mu.Unlock()
	if len(entries) != before {
		if err := writePrivateJSON(path, entries); err != nil {
			slog.Warn("local_models.staged_engines_write_failed", "error", err)
		}
	}
	return entries
}
