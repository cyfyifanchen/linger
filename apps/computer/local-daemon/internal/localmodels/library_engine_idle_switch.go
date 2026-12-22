package localmodels

import (
	"context"
	"os"
	"runtime"
	"slices"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	backgroundEngineSwitchCooldown = 5 * time.Minute
	backgroundEngineStageInterval  = 5 * time.Minute
)

func (u *KitUpdater) requestEngineStaging() {
	if u == nil {
		return
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	if !u.engineAutoEnabled || u.closed || u.library == nil {
		return
	}
	select {
	case u.stageRequested <- struct{}{}:
	default:
	}
}

func (u *KitUpdater) canMaintainEngine(ctx context.Context) bool {
	if u == nil || ctx.Err() != nil || u.library == nil {
		return false
	}
	u.mu.Lock()
	enabled := u.engineAutoEnabled && !u.closed
	u.mu.Unlock()
	return enabled && !u.library.isStoppingOrClosed()
}

func (u *KitUpdater) isOpBusy() bool {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.opBusy || u.closed
}

func (u *KitUpdater) runEngineMaintenance(parent context.Context) {
	ctx, cancel := u.bindOperationContext(parent)
	defer cancel()
	stop := context.AfterFunc(u.library.ctx, cancel)
	defer stop()
	ticker := time.NewTicker(u.library.idleSweepInterval)
	defer ticker.Stop()
	stageTicker := time.NewTicker(backgroundEngineStageInterval)
	defer stageTicker.Stop()
	u.stageEngineUpdates(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-u.stageRequested:
			u.stageEngineUpdates(ctx)
		case <-stageTicker.C:
			u.stageEngineUpdates(ctx)
		case <-ticker.C:
			if u.canMaintainEngine(ctx) && !u.isOpBusy() {
				u.library.sweepIdleEngines(ctx, ctx, u.voiceActive)
			}
		}
	}
}

func (u *KitUpdater) stageEngineUpdates(ctx context.Context) {
	if u.canMaintainEngine(ctx) && !u.isOpBusy() && u.library.hasEngineCandidates() {
		u.library.StageDriftedEnginesBackground(ctx, runtime.GOOS, u.isOpBusy)
	}
}

func (l *Library) hasEngineCandidates() bool {
	l.mu.Lock()
	if l.current != nil && l.current.Available {
		defer l.mu.Unlock()
		return len(l.current.Models) > 0
	}
	l.mu.Unlock()
	tool := l.currentTool()
	return tool != nil && tool.StateDirectory != "" && hasLocalModelsOrResume(tool.StateDirectory)
}

func (l *Library) sweepIdleEngines(serviceCtx, ctx context.Context, voiceActive func() bool) {
	if !l.lifecycleMu.TryLock() {
		return
	}
	defer l.lifecycleMu.Unlock()
	tool := l.currentTool()
	if ctx.Err() != nil || !tool.SupportsEngineUpgrade() || tool.StateDirectory == "" {
		return
	}
	versioned := tool.SupportsVersionedEngineStaging()
	receipts := l.reconcileStagedEngines()
	l.mu.Lock()
	var candidates []engineTarget
	if l.current != nil && l.current.Available {
		for _, model := range l.current.Models {
			if target, ok := l.idleEngineTargetLocked(model, receipts[model.ID], versioned); ok {
				candidates = append(candidates, target)
			}
		}
	}
	l.mu.Unlock()
	for _, target := range candidates {
		if ctx.Err() != nil || l.engineUpgradeBlocked(target) {
			continue
		}
		if l.switchIdleEngine(serviceCtx, ctx, tool, target, receipts[target.modelID], voiceActive) {
			// Let the next tick reassess live memory and activity after a restart.
			return
		}
	}
}

// Start the clock at the first positive status.
func (l *Library) observeEngineReadinessLocked(act *modelActivity, model wire.LocalModel, now time.Time) {
	target, drift := engineDrift(model)
	ready, known := l.engines.pendingReady[target]
	if !drift || known && !ready {
		act.eligibleVersion = ""
	} else if target.version != act.eligibleVersion && (ready || isEngineUpdateAlreadyStaged(model.EngineUpdate)) {
		act.eligibleVersion = target.version
		act.eligibleAt = now
	}
}

func (l *Library) idleEngineTargetLocked(model wire.LocalModel, receipt stagedEngine, versioned bool) (engineTarget, bool) {
	act := l.activity[model.ID]
	if act == nil {
		return engineTarget{}, false
	}
	target, drift := engineDrift(model)
	if model.State != "loaded" || !drift || !l.locallyStagedLocked(target, model.EngineUpdate, receipt, versioned) {
		act.eligibleVersion = ""
		return engineTarget{}, false
	}
	now := l.now()
	if act.eligibleVersion != target.version {
		act.eligibleVersion = target.version
		act.eligibleAt = now
		if receipt.TargetVersion == target.version && !receipt.StagedAt.IsZero() {
			act.eligibleAt = receipt.StagedAt
		}
	}
	if receipt.TargetVersion == target.version && receipt.StagedAt.After(act.eligibleAt) {
		act.eligibleAt = receipt.StagedAt
	}
	_, probing := l.probes[model.ID]
	_, warming := l.prefixWarmups[model.ID]
	if l.closed || l.stoppingCount > 0 || l.kitSwitchDone != nil || probing || warming || act.activeLeases > 0 ||
		(model.ConcurrencyProbing != nil && *model.ConcurrencyProbing) ||
		l.hasPendingOrActiveEngineUpgradeLocked(model.ID) || l.activeJobCountLocked() != 0 {
		return engineTarget{}, false
	}
	return target, now.Sub(act.lastUsedAt) >= l.engines.cooldown &&
		now.Sub(act.loadedAt) >= l.engines.cooldown && now.Sub(act.eligibleAt) >= l.engines.cooldown
}

func (l *Library) deferEngineSwitch(target engineTarget) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if act := l.activity[target.modelID]; act != nil && act.eligibleVersion == target.version {
		act.eligibleAt = l.now()
	}
}

// Keep foreground admission open during the probes. Recheck the catalog
// endpoint and leases after taking the turn.
func (l *Library) canRestartEngine(ctx context.Context, stateDir string, action Action, endpoint string) bool {
	index, ok := readRuntimeIndex(stateDir)
	if !ok || index.hadParseErrors {
		return false
	}
	var rec *diskModelRecord
	for i := range index.models {
		if index.models[i].ID == action.Model {
			if rec != nil {
				return false
			}
			rec = &index.models[i]
		}
	}
	return rec != nil && l.engineActivityIdle(ctx, *rec, endpoint)
}

func (u *KitUpdater) voiceActive() bool {
	return u.speech.activeForEngineSwitch() || u.tts.activeForEngineSwitch()
}

func (s *SpeechLibrary) activeForEngineSwitch() bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.activeLoad != nil || s.lastLoadedModel != "" || len(s.jobs) != 0 {
		return true
	}
	if s.current == nil {
		return false
	}
	if rt := s.current.Runtime; rt != nil && (rt.Running || rt.ActiveModel != "" || rt.State == "loading" || rt.State == "loaded") {
		return true
	}
	for _, model := range s.current.Models {
		if model.State == "loading" || model.State == "loaded" {
			return true
		}
	}
	return false
}

func (t *TtsLibrary) activeForEngineSwitch() bool {
	if t == nil {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.activeLoad != nil || t.lastLoadedModel != "" || len(t.jobs) != 0 {
		return true
	}
	if t.current == nil {
		return false
	}
	if rt := t.current.Runtime; rt != nil && (rt.Running || rt.ActiveModel != "" || rt.State == "loading" || rt.State == "loaded") {
		return true
	}
	for _, model := range t.current.Models {
		if model.State == "loading" || model.State == "loaded" {
			return true
		}
	}
	return false
}

// Existing turns win. Claim the restart under the same lock used to grant
// inference leases, then keep the turn until the new descriptor is published.
func (l *Library) switchIdleEngine(serviceCtx, ctx context.Context, tool *Tool, target engineTarget, receipt stagedEngine, voiceActive func() bool) bool {
	id := target.modelID
	action := Action{Name: ActionUpgradeEngine, Model: id, applyStaged: tool.SupportsVersionedEngineStaging()}
	l.prefetchStage.mu.Lock()
	userBusy := l.prefetchStage.userOpCount > 0 || l.prefetchStage.activeHandle != nil
	l.prefetchStage.mu.Unlock()
	if userBusy {
		return false
	}
	l.mu.Lock()
	ensure := l.engineTurnLocked(id)
	row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == id })
	if len(ensure.turn) != 0 || row == nil || row.Endpoint == nil {
		l.mu.Unlock()
		return false
	}
	endpoint := row.Endpoint.BaseURL
	l.mu.Unlock()
	action.preserveVoice = tool.supportsEngineUpgradeVersion(2)
	if !action.applyStaged {
		checkCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		fresh, ok := l.legacyStagedTarget(checkCtx, tool, id, "loaded", runtime.GOOS)
		cancel()
		if !ok || fresh != target {
			return false
		}
	}
	if !l.canRestartEngine(ctx, tool.StateDirectory, action, endpoint) {
		l.deferEngineSwitch(target)
		return false
	}
	if !action.preserveVoice {
		resume, idle := l.toolHandle.voice.pauseIfIdle()
		if !idle {
			l.deferEngineSwitch(target)
			return false
		}
		defer resume()
		if voiceActive != nil && voiceActive() || voiceRuntimePresent(tool.StateDirectory) {
			l.deferEngineSwitch(target)
			return false
		}
	}
	select {
	case ensure.turn <- struct{}{}:
	default:
		return false
	}
	defer func() { <-ensure.turn }()
	// Skip an in-flight refresh that might still start a probe or warm-up.
	if !l.refreshMu.TryLock() {
		return false
	}
	l.mu.Lock()
	var claim *deferredEngineUpgradeLaunch
	row = l.rowLocked(func(model wire.LocalModel) bool { return model.ID == id })
	if row != nil && row.Endpoint != nil && row.Endpoint.BaseURL == endpoint && l.current.Available && ctx.Err() == nil {
		if current, ok := l.idleEngineTargetLocked(*row, receipt, action.applyStaged); ok && current == target {
			claim = l.prepareDeferredEngineUpgradeLocked(id, pendingEngineUpgrade{action: action, staged: true})
		}
	}
	l.refreshMu.Unlock()
	if claim == nil {
		l.mu.Unlock()
		return false
	}
	l.engineUpgrades[id].silent = true
	l.engineUpgrades[id].piModel = row.PiModel
	gen := l.stopGen
	launchCtx := l.launchCtx
	l.mu.Unlock()

	// Opt-out can cancel staging and admission. Once the engine is claimed,
	// finish the atomic restart unless the service or library shuts down.
	swapCtx, cancel := context.WithTimeout(serviceCtx, l.actionTimeout)
	stop := context.AfterFunc(launchCtx, cancel)
	deferred := l.applyStaged(swapCtx, tool, target, action)
	stop()
	cancel()
	if deferred {
		l.deferEngineSwitch(target)
		l.releasePreclaimedEngineUpgrade(id, claim.overlayID)
		return true
	}
	l.publishSwitchedEngine(serviceCtx, tool, target.modelID, claim.overlayID, gen)
	l.releasePreclaimedEngineUpgrade(id, claim.overlayID)
	if serviceCtx.Err() == nil && launchCtx.Err() == nil {
		l.runtimeChanged()
	}
	return true
}

// An authoritative snapshot and synced profile resolve each pending selector.
func (l *Library) resolveRestartedModelsLocked(snapshot wire.LocalModelsSnapshot, minCatalog uint64) bool {
	resolved := false
	for id, entry := range l.engines.unpublished {
		if minCatalog != 0 && (entry.committedSpecGen == 0 || minCatalog < entry.committedSpecGen) {
			continue
		}
		index := slices.IndexFunc(snapshot.Models, func(row wire.LocalModel) bool { return row.ID == id })
		if index < 0 {
			delete(l.engines.unpublished, id)
			resolved = true
			continue
		}
		row := snapshot.Models[index]
		if row.State != "loaded" || row.Endpoint != nil && slices.ContainsFunc(l.specs, func(spec DirectPiModelSpec) bool {
			return sameLocalPiModel(spec.PiModel, row.PiModel) && spec.BaseURL != ""
		}) {
			delete(l.engines.unpublished, id)
			resolved = true
		}
	}
	return resolved
}

// Read the new descriptor without serializing unrelated model status calls.
// Only the owner of the original restart can publish it.
func (l *Library) publishSwitchedEngine(ctx context.Context, tool *Tool, id string, overlayID, stopGen uint64) {
	// Drain reads from before the restart. A subsequent full refresh may
	// finish ahead of our read and publish the new descriptor itself.
	l.refreshMu.Lock()
	l.mu.Lock()
	claim := l.engineUpgrades[id]
	if l.closed || claim == nil || claim.id != overlayID || l.stopGen != stopGen {
		l.mu.Unlock()
		l.refreshMu.Unlock()
		return
	}
	if l.engines.unpublished == nil {
		l.engines.unpublished = make(map[string]unpublishedEngine)
	}
	l.engines.unpublished[id] = unpublishedEngine{piModel: claim.piModel}
	specGen, commits := l.specGen, l.commits
	l.mu.Unlock()
	l.refreshMu.Unlock()

	ready := make(map[engineTarget]bool)
	snapshot, specs := l.readToolStatus(ctx, tool, ready)
	l.refreshMu.Lock()
	defer l.refreshMu.Unlock()
	l.mu.Lock()
	_, pending := l.engines.unpublished[id]
	valid := !l.closed && l.stopGen == stopGen && l.specGen == specGen
	l.mu.Unlock()
	if !pending {
		return
	}
	syncDeferred := false
	if valid && ctx.Err() == nil && snapshot.Available {
		l.engines.pendingReady = ready
		l.finishRefreshLocked(ctx, tool, snapshot, specs, stopGen, l.settled(), &switchedEngineRead{id: id, commits: commits, syncDeferred: &syncDeferred}, nil)
	}
	l.mu.Lock()
	entry, pending := l.engines.unpublished[id]
	l.mu.Unlock()
	if pending && (!syncDeferred || entry.committedSpecGen == 0) {
		l.markModelsUnloaded(map[string]struct{}{id: {}})
		l.reconcile(unavailable(CodeToolFailed, "", l.now()))
	}
}

type switchedEngineRead struct {
	id           string
	commits      uint64
	syncDeferred *bool
}

func (l *Library) canApplySwitchedEngineLocked(snapshot wire.LocalModelsSnapshot, read switchedEngineRead) bool {
	if l.commits == read.commits {
		return true
	}
	if l.current == nil || !l.current.Available {
		return false
	}
	match := func(m wire.LocalModel) bool { return m.ID == read.id }
	return slices.IndexFunc(snapshot.Models, match) >= 0 && slices.IndexFunc(l.current.Models, match) >= 0
}

// Job progress can advance commits even during Pi sync. Merge under the
// same lock that installs the catalog so other jobs keep their latest phase.
func (l *Library) mergeSwitchedEngineLocked(snapshot *wire.LocalModelsSnapshot, read switchedEngineRead) bool {
	if l.commits == read.commits {
		return true
	}
	if l.current == nil || !l.current.Available {
		return false
	}
	match := func(m wire.LocalModel) bool { return m.ID == read.id }
	fresh := slices.IndexFunc(snapshot.Models, match)
	current := slices.IndexFunc(l.current.Models, match)
	if current < 0 || fresh < 0 {
		return false
	}
	latest := cloneSnapshot(*l.current)
	latest.Models[current] = snapshot.Models[fresh]
	*snapshot = latest
	for key := range l.engines.pendingReady {
		if key.modelID != read.id {
			delete(l.engines.pendingReady, key)
		}
	}
	for key, staged := range l.engines.ready {
		if key.modelID != read.id {
			l.engines.pendingReady[key] = staged
		}
	}
	return true
}

func hasLocalModelsOrResume(stateDir string) bool {
	if info, err := os.Lstat(ResumeModelsFile(stateDir)); err == nil && info.Mode().IsRegular() {
		return true
	}
	scan := readDiskModelRecords(stateDir)
	if scan.fromRuntimeIndex {
		scan.records = mergeDiskRecords(scan.records, scanLibraryModelFiles(stateDir).records)
	}
	for _, rec := range scan.records {
		if rec.State != "absent" {
			return true
		}
	}
	return false
}
