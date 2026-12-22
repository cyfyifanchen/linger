package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

const (
	defaultRoomWarmupDebounce = 300 * time.Millisecond
	defaultRoomWarmupTimeout  = 25 * time.Second
	roomPreparePresenceTTL    = 2 * time.Minute
	maxRoomPrepareAgents      = 64
	roomContextRuntimeTTL     = 10 * time.Minute
	maxRoomContextRuntimes    = 256
	roomWarmupWarmedTTL       = 5 * time.Minute
	maxRoomWarmupWarmed       = 32
	roomWarmupCapCacheTTL     = 30 * time.Second
	maxRoomWarmupCapCache     = 16
)

type roomPrepareRecord struct {
	agentIDs map[string]struct{}
	lastSeen time.Time
}

type roomContextRuntimeRecord struct {
	runtimeType  string
	runtimeModel string
	epoch        uint64
	lastSeen     time.Time
}

type roomWarmupSlot struct {
	cancel       context.CancelFunc
	roomID       string
	agentID      string
	contextKey   string
	contextEpoch uint64
}

type roomWarmupWarmedEntry struct {
	fingerprint string
	warmedAt    time.Time
}

type roomWarmupCapEntry struct {
	caps     localmodels.PolyStrataWarmupCapabilities
	probedAt time.Time
}

type roomPrefixWarmupTarget struct {
	agentID     string
	roomID      string
	contextKey  string
	fingerprint string
	spec        provider.OperationSpec
	req         RoomPrefixWarmupRequest
}

func roomWarmupWarmedTimestamp(e roomWarmupWarmedEntry) time.Time      { return e.warmedAt }
func roomPrepareTimestamp(r roomPrepareRecord) time.Time               { return r.lastSeen }
func roomContextRuntimeTimestamp(r roomContextRuntimeRecord) time.Time { return r.lastSeen }
func roomWarmupCapTimestamp(e roomWarmupCapEntry) time.Time            { return e.probedAt }

func evictOldestMapKey[V any](entries map[string]V, timestamp func(V) time.Time) {
	var oldestKey string
	var oldestTime time.Time
	first := true
	for key, entry := range entries {
		ts := timestamp(entry)
		if first || ts.Before(oldestTime) || (ts.Equal(oldestTime) && key < oldestKey) {
			oldestKey = key
			oldestTime = ts
			first = false
		}
	}
	if !first {
		delete(entries, oldestKey)
	}
}

func pruneBoundedTTLMap[V any](entries map[string]V, now time.Time, ttl time.Duration, maxEntries int, timestamp func(V) time.Time) {
	for key, entry := range entries {
		if now.Sub(timestamp(entry)) > ttl {
			delete(entries, key)
		}
	}
	for len(entries) > maxEntries {
		evictOldestMapKey(entries, timestamp)
	}
}

func putBoundedTTLMap[V any](entries *map[string]V, key string, value V, now time.Time, ttl time.Duration, maxEntries int, timestamp func(V) time.Time) {
	if *entries == nil {
		*entries = make(map[string]V)
	}
	pruneBoundedTTLMap(*entries, now, ttl, maxEntries, timestamp)
	if _, exists := (*entries)[key]; !exists {
		for len(*entries) >= maxEntries {
			evictOldestMapKey(*entries, timestamp)
		}
	}
	(*entries)[key] = value
}

func parseMetaRoomContextKey(key string) (agentID, roomID string, ok bool) {
	var parts []string
	if json.Unmarshal([]byte(key), &parts) != nil {
		return "", "", false
	}
	if len(parts) != 4 || parts[0] != "meta" || parts[2] != "room" {
		return "", "", false
	}
	if strings.TrimSpace(parts[1]) == "" || strings.TrimSpace(parts[3]) == "" {
		return "", "", false
	}
	return parts[1], parts[3], true
}

func roomPrefixWarmupFingerprint(model, effort, workingDir, skillsDir, contextSkillDigest, effectivePrompt string) string {
	h := sha256.New()
	for i, part := range []string{model, effort, workingDir, skillsDir, contextSkillDigest, effectivePrompt} {
		if i > 0 {
			_, _ = h.Write([]byte{0})
		}
		_, _ = h.Write([]byte(part))
	}
	return hex.EncodeToString(h.Sum(nil))
}

func (d *Daemon) roomWarmupNow() time.Time {
	if d != nil && d.now != nil {
		return d.now()
	}
	return time.Now()
}

func (d *Daemon) effectiveRoomWarmupDebounce() time.Duration {
	if d != nil && d.roomWarmupDebounce > 0 {
		return d.roomWarmupDebounce
	}
	return defaultRoomWarmupDebounce
}

func (d *Daemon) effectiveRoomWarmupTimeout() time.Duration {
	if d != nil && d.roomWarmupTimeout > 0 {
		return d.roomWarmupTimeout
	}
	return defaultRoomWarmupTimeout
}

func (d *Daemon) hostRAMBytes() uint64 {
	if d == nil || d.hostRAMBytesFn == nil {
		return 0
	}
	return d.hostRAMBytesFn()
}

// hasActiveRoomWarmupBlocker checks whether draining, active Operations, a
// locally stopped Agent, active session compactions, or active model
// invocations should block Layer-2 Room warm-up. Callers must not hold
// d.roomWarmupMu so d.roomWarmupMu stays strictly a leaf lock.
func (d *Daemon) hasActiveRoomWarmupBlocker(agentID string) bool {
	d.admissionMu.Lock()
	draining := d.draining
	d.admissionMu.Unlock()
	if draining {
		return true
	}
	d.activeMu.Lock()
	activeOps := len(d.activeOperations)
	stopped := agentID != "" && d.locallyStopped[agentID]
	d.activeMu.Unlock()
	if activeOps > 0 || stopped {
		return true
	}
	d.sessionCompactMu.Lock()
	activeCompacts := len(d.sessionCompacts)
	d.sessionCompactMu.Unlock()
	if activeCompacts > 0 {
		return true
	}
	d.modelInvokeMu.Lock()
	activeInvokes := len(d.modelInvokes)
	d.modelInvokeMu.Unlock()
	return activeInvokes > 0
}

// clearRoomWarmupSlotLocked clears the active Layer-2 warm-up slot and returns
// its cancel function so callers can invoke it after releasing roomWarmupMu.
func (d *Daemon) clearRoomWarmupSlotLocked() context.CancelFunc {
	cancel := d.roomWarmupActive.cancel
	d.roomWarmupActive = roomWarmupSlot{}
	return cancel
}

// reserveProviderPrepareComposeSeq allocates a monotonic compose arrival
// sequence on the receive loop before per-Context dispatch so a compose queued
// behind a busy Context worker keeps its earlier arrival order relative to a
// newer Room's compose. Bare browse hints and non-Pi or non-Meta-Room prepares
// return 0 without advancing the sequence.
func (d *Daemon) reserveProviderPrepareComposeSeq(command protocol.Command) uint64 {
	if d == nil || command.RuntimeType != "pi" {
		return 0
	}
	if _, _, ok := parseMetaRoomContextKey(command.ExecutionContextKey); !ok {
		return 0
	}
	var req struct {
		WarmPrefix bool `json:"warm_prefix"`
	}
	if json.Unmarshal(command.Payload, &req) != nil || !req.WarmPrefix {
		return 0
	}
	d.roomWarmupMu.Lock()
	d.roomComposeSeq++
	seq := d.roomComposeSeq
	d.roomWarmupMu.Unlock()
	return seq
}

// recordRoomPresencePrepare records every Meta Room Agent, requested Runtime,
// and requested Pi model observed on provider.prepare so multi-Agent Room
// fan-out and same-context switches to another Runtime or Pi model cancel any
// matching pending or active Layer-2 warm-up and invalidate superseded Pi
// completions. For Pi compose-intent requests (warmPrefix == true), it preserves
// any preassigned pre-dispatch compose arrival sequence (or allocates one when
// called directly without pre-dispatch reservation) so an older delayed compose
// cannot cancel or overwrite a newer eligible Room's warm-up.
func (d *Daemon) recordRoomPresencePrepare(contextKey, runtimeType, runtimeModel string, warmPrefix bool, preassignedComposeSeq uint64) (epoch, composeSeq uint64) {
	if d == nil {
		return 0, 0
	}
	agentID, roomID, ok := parseMetaRoomContextKey(contextKey)
	if !ok {
		return 0, 0
	}
	model := ""
	if runtimeType == "pi" {
		model = strings.TrimSpace(runtimeModel)
	}
	now := d.roomWarmupNow()
	var cancel context.CancelFunc
	d.roomWarmupMu.Lock()
	if d.roomPrepareAgents == nil {
		d.roomPrepareAgents = make(map[string]roomPrepareRecord)
	}
	pruneBoundedTTLMap(d.roomPrepareAgents, now, roomPreparePresenceTTL, maxRoomPrepareAgents, roomPrepareTimestamp)
	rec, exists := d.roomPrepareAgents[roomID]
	if !exists {
		for len(d.roomPrepareAgents) >= maxRoomPrepareAgents {
			evictOldestMapKey(d.roomPrepareAgents, roomPrepareTimestamp)
		}
		rec = roomPrepareRecord{agentIDs: make(map[string]struct{}, 2)}
	}
	rec.agentIDs[agentID] = struct{}{}
	rec.lastSeen = now
	d.roomPrepareAgents[roomID] = rec
	if len(rec.agentIDs) > 1 && d.roomWarmupActive.roomID == roomID && d.roomWarmupActive.cancel != nil {
		d.roomWarmupGen++
		cancel = d.clearRoomWarmupSlotLocked()
	}
	pruneBoundedTTLMap(d.roomContextRuntimes, now, roomContextRuntimeTTL, maxRoomContextRuntimes, roomContextRuntimeTimestamp)
	rtRec, rtExists := d.roomContextRuntimes[contextKey]
	changed := !rtExists || rtRec.runtimeType != runtimeType || rtRec.runtimeModel != model
	if changed {
		d.roomContextRuntimeEpoch++
		rtRec = roomContextRuntimeRecord{
			runtimeType:  runtimeType,
			runtimeModel: model,
			epoch:        d.roomContextRuntimeEpoch,
			lastSeen:     now,
		}
	} else {
		rtRec.lastSeen = now
	}
	putBoundedTTLMap(&d.roomContextRuntimes, contextKey, rtRec, now, roomContextRuntimeTTL, maxRoomContextRuntimes, roomContextRuntimeTimestamp)
	if d.roomWarmupActive.contextKey == contextKey && d.roomWarmupActive.cancel != nil && (runtimeType != "pi" || d.roomWarmupActive.contextEpoch != rtRec.epoch) {
		d.roomWarmupGen++
		cancel = d.clearRoomWarmupSlotLocked()
	}
	if runtimeType == "pi" && warmPrefix {
		if preassignedComposeSeq > 0 {
			composeSeq = preassignedComposeSeq
		} else {
			d.roomComposeSeq++
			composeSeq = d.roomComposeSeq
		}
	}
	epoch = rtRec.epoch
	d.roomWarmupMu.Unlock()
	if cancel != nil {
		cancel()
	}
	return epoch, composeSeq
}

func (d *Daemon) roomContextRuntimeEligibleLocked(contextKey string, expectedEpoch uint64, now time.Time) bool {
	pruneBoundedTTLMap(d.roomContextRuntimes, now, roomContextRuntimeTTL, maxRoomContextRuntimes, roomContextRuntimeTimestamp)
	rec, exists := d.roomContextRuntimes[contextKey]
	if expectedEpoch > 0 {
		return exists && rec.runtimeType == "pi" && rec.epoch == expectedEpoch
	}
	return !exists || rec.runtimeType == "pi"
}

func (d *Daemon) probeRoomWarmupCapabilities(ctx context.Context, model string) localmodels.PolyStrataWarmupCapabilities {
	if d == nil || d.probeRoomWarmupCaps == nil || strings.TrimSpace(model) == "" {
		return localmodels.PolyStrataWarmupCapabilities{}
	}
	now := d.roomWarmupNow()
	d.roomWarmupMu.Lock()
	pruneBoundedTTLMap(d.roomWarmupCapCache, now, roomWarmupCapCacheTTL, maxRoomWarmupCapCache, roomWarmupCapTimestamp)
	if entry, ok := d.roomWarmupCapCache[model]; ok && now.Sub(entry.probedAt) < roomWarmupCapCacheTTL {
		d.roomWarmupMu.Unlock()
		return entry.caps
	}
	capGen := d.roomWarmupCapGen
	probeFn := d.probeRoomWarmupCaps
	d.roomWarmupMu.Unlock()

	caps := probeFn(ctx, model)
	if ctx.Err() != nil || !caps.Probed {
		return caps
	}
	// Never cache affirmative capability decisions so a backend rolled back to
	// an older PolyStrata version at the same endpoint within the TTL window is
	// detected on the very next cold-Room compose probe.
	if allow, _ := localmodels.ShouldRunRoomPrefixWarmup(caps, d.hostRAMBytes()); allow {
		return caps
	}

	cacheAt := d.roomWarmupNow()
	d.roomWarmupMu.Lock()
	if !d.roomWarmupClosed && d.roomWarmupCapGen == capGen {
		putBoundedTTLMap(&d.roomWarmupCapCache, model, roomWarmupCapEntry{caps: caps, probedAt: cacheAt}, cacheAt, roomWarmupCapCacheTTL, maxRoomWarmupCapCache, roomWarmupCapTimestamp)
	}
	d.roomWarmupMu.Unlock()
	return caps
}

func (d *Daemon) roomWarmupStillEligible(roomID, contextKey string, gen, expectedEpoch uint64) bool {
	now := d.roomWarmupNow()
	d.roomWarmupMu.Lock()
	defer d.roomWarmupMu.Unlock()
	if d.roomWarmupClosed || d.roomWarmupGen != gen {
		return false
	}
	if !d.roomContextRuntimeEligibleLocked(contextKey, expectedEpoch, now) {
		return false
	}
	pruneBoundedTTLMap(d.roomPrepareAgents, now, roomPreparePresenceTTL, maxRoomPrepareAgents, roomPrepareTimestamp)
	if rec, exists := d.roomPrepareAgents[roomID]; exists && len(rec.agentIDs) > 1 {
		return false
	}
	return true
}

func (d *Daemon) clearRoomWarmupSlot(gen uint64) {
	d.roomWarmupMu.Lock()
	if d.roomWarmupGen == gen {
		d.clearRoomWarmupSlotLocked()
	}
	d.roomWarmupMu.Unlock()
}

func (d *Daemon) prepareRoomPrefixWarmupTarget(command protocol.Command, spec provider.OperationSpec) (roomPrefixWarmupTarget, bool) {
	if command.RuntimeType != "pi" || spec.OperationKind != "run.start" {
		return roomPrefixWarmupTarget{}, false
	}
	model := strings.TrimSpace(spec.Model)
	if model == "" || model == "pi-default" {
		model = strings.TrimSpace(spec.DefaultModel)
	}
	if model == "" || model == "pi-default" {
		return roomPrefixWarmupTarget{}, false
	}
	if _, normalized := d.managedPiDirForModel("pi", model); normalized != "" {
		model = normalized
	}
	if localmodels.IsByokRuntimeModel(model) || d.isByokRun(spec) {
		return roomPrefixWarmupTarget{}, false
	}
	if d.isLocalModelStandby("pi", model) {
		return roomPrefixWarmupTarget{}, false
	}
	if spec.LocalEngine == "" {
		spec.LocalEngine = d.resolveLocalPiEngine("pi", model)
		spec.ThinkingLevel = d.resolveLocalPiThinkingLevel("pi", model, spec.ThinkingLevel)
		spec.ContextWindow = d.resolveLocalModelContextWindow("pi", model, spec.ContextWindow)
	}
	if !native.IsPolyStrataLocalEngine(spec.LocalEngine) {
		return roomPrefixWarmupTarget{}, false
	}
	agentID, roomID, ok := parseMetaRoomContextKey(command.ExecutionContextKey)
	if !ok {
		return roomPrefixWarmupTarget{}, false
	}
	workingDir := strings.TrimSpace(spec.WorkingDirectory)
	if workingDir == "" {
		return roomPrefixWarmupTarget{}, false
	}
	if info, err := os.Stat(workingDir); err != nil || !info.IsDir() {
		return roomPrefixWarmupTarget{}, false
	}
	if d.executor.PiSessionHasHistory(spec) {
		slog.Info("local_models.room_prefix_warmup_skipped",
			"agent_id", agentID,
			"room_id", roomID,
			"model", model,
			"engine", spec.LocalEngine,
			"reason", "session_has_history",
		)
		return roomPrefixWarmupTarget{}, false
	}

	d.applyPinnedMinimalSkills(&spec)

	runSpec := native.RunSpec{
		Dir:                workingDir,
		Model:              spec.Model,
		DefaultModel:       spec.DefaultModel,
		ContextWindow:      spec.ContextWindow,
		DisableMicroPrefix: d.executor.DisableMicroPrefix,
		SystemPrompt:       spec.SystemPrompt,
		SkillsIndexed:      spec.SkillsIndexed,
	}
	var skillsDir string
	if !native.UsesMinimalSkillIndex(runSpec) {
		candidate := filepath.Join(workingDir, ".agents", "skills")
		if info, err := os.Stat(candidate); err == nil && info.IsDir() {
			skillsDir = candidate
		}
	}
	effectivePrompt := native.EffectivePiSystemPrompt(runSpec)
	if strings.TrimSpace(effectivePrompt) == "" {
		return roomPrefixWarmupTarget{}, false
	}
	if d.hasActiveRoomWarmupBlocker(agentID) {
		return roomPrefixWarmupTarget{}, false
	}

	return roomPrefixWarmupTarget{
		agentID:     agentID,
		roomID:      roomID,
		contextKey:  command.ExecutionContextKey,
		fingerprint: roomPrefixWarmupFingerprint(model, spec.ThinkingLevel, workingDir, skillsDir, spec.ContextSkillDigest, effectivePrompt),
		spec:        spec,
		req: RoomPrefixWarmupRequest{
			Model:        model,
			Effort:       spec.ThinkingLevel,
			Engine:       spec.LocalEngine,
			WorkingDir:   workingDir,
			SkillsDir:    skillsDir,
			SystemPrompt: effectivePrompt,
		},
	}, true
}

func (d *Daemon) scheduleRoomPrefixWarmupSlot(target roomPrefixWarmupTarget, expectedEpoch, composeSeq uint64) (context.Context, context.CancelFunc, uint64, bool) {
	now := d.roomWarmupNow()
	timeout := d.effectiveRoomWarmupTimeout()

	d.roomWarmupMu.Lock()
	if d.roomWarmupClosed {
		d.roomWarmupMu.Unlock()
		return nil, nil, 0, false
	}
	pruneBoundedTTLMap(d.roomPrepareAgents, now, roomPreparePresenceTTL, maxRoomPrepareAgents, roomPrepareTimestamp)
	pruneBoundedTTLMap(d.roomWarmupWarmed, now, roomWarmupWarmedTTL, maxRoomWarmupWarmed, roomWarmupWarmedTimestamp)
	if !d.roomContextRuntimeEligibleLocked(target.contextKey, expectedEpoch, now) {
		d.roomWarmupMu.Unlock()
		return nil, nil, 0, false
	}
	if composeSeq > 0 && composeSeq < d.roomWarmupLatestSeq {
		d.roomWarmupMu.Unlock()
		return nil, nil, 0, false
	}
	if rec, exists := d.roomPrepareAgents[target.roomID]; exists && len(rec.agentIDs) > 1 {
		d.roomWarmupMu.Unlock()
		return nil, nil, 0, false
	}
	// A cache hit still supersedes older composes, including delayed receipts.
	d.roomWarmupLatestSeq = max(d.roomWarmupLatestSeq, composeSeq)
	d.roomWarmupGen++
	if prevCancel := d.clearRoomWarmupSlotLocked(); prevCancel != nil {
		defer prevCancel() // after unlocking
	}
	if entry, warmed := d.roomWarmupWarmed[target.req.Model]; warmed && entry.fingerprint == target.fingerprint {
		d.roomWarmupMu.Unlock()
		return nil, nil, 0, false
	}

	myGen := d.roomWarmupGen
	warmCtx, cancel := context.WithTimeout(context.Background(), timeout)
	d.roomWarmupActive = roomWarmupSlot{
		cancel:       cancel,
		roomID:       target.roomID,
		agentID:      target.agentID,
		contextKey:   target.contextKey,
		contextEpoch: expectedEpoch,
	}
	d.roomWarmupWG.Add(1)
	d.roomWarmupMu.Unlock()
	return warmCtx, cancel, myGen, true
}

func (d *Daemon) runRoomPrefixWarmup(
	warmCtx context.Context,
	cancel context.CancelFunc,
	gen uint64,
	expectedEpoch uint64,
	target roomPrefixWarmupTarget,
	warmupFn func(context.Context, RoomPrefixWarmupRequest) (int, error),
) {
	defer d.roomWarmupWG.Done()
	defer cancel()
	defer d.clearRoomWarmupSlot(gen)

	timer := time.NewTimer(d.effectiveRoomWarmupDebounce())
	select {
	case <-warmCtx.Done():
		if !timer.Stop() {
			select {
			case <-timer.C:
			default:
			}
		}
		return
	case <-timer.C:
	}

	if d.hasActiveRoomWarmupBlocker(target.agentID) || !d.roomWarmupStillEligible(target.roomID, target.contextKey, gen, expectedEpoch) {
		return
	}

	caps := d.probeRoomWarmupCapabilities(warmCtx, target.req.Model)
	if warmCtx.Err() != nil {
		return
	}
	if allow, reason := localmodels.ShouldRunRoomPrefixWarmup(caps, d.hostRAMBytes()); !allow {
		slog.Info("local_models.room_prefix_warmup_skipped",
			"agent_id", target.agentID,
			"room_id", target.roomID,
			"model", target.req.Model,
			"engine", target.req.Engine,
			"reason", reason,
		)
		return
	}
	if d.executor.PiSessionHasHistory(target.spec) {
		slog.Info("local_models.room_prefix_warmup_skipped",
			"agent_id", target.agentID,
			"room_id", target.roomID,
			"model", target.req.Model,
			"engine", target.req.Engine,
			"reason", "session_has_history",
		)
		return
	}
	if d.hasActiveRoomWarmupBlocker(target.agentID) || !d.roomWarmupStillEligible(target.roomID, target.contextKey, gen, expectedEpoch) {
		return
	}

	warmedTokens, err := func() (int, error) {
		releaseUse := d.acquireLocalModelUse("pi", target.req.Model)
		defer releaseUse()
		if err := warmCtx.Err(); err != nil {
			return 0, err
		}
		// PolyStrata can evict the previous prefix even if this prefill fails
		// or is canceled. Only the current generation may retire it.
		d.roomWarmupMu.Lock()
		if d.roomWarmupGen != gen {
			d.roomWarmupMu.Unlock()
			return 0, context.Canceled
		}
		delete(d.roomWarmupWarmed, target.req.Model)
		d.roomWarmupMu.Unlock()
		return warmupFn(warmCtx, target.req)
	}()

	recorded := false
	d.roomWarmupMu.Lock()
	if d.roomWarmupGen == gen {
		d.clearRoomWarmupSlotLocked()
		if err == nil && warmCtx.Err() == nil && warmedTokens > 0 && !d.roomWarmupClosed {
			now := d.roomWarmupNow()
			putBoundedTTLMap(&d.roomWarmupWarmed, target.req.Model, roomWarmupWarmedEntry{
				fingerprint: target.fingerprint,
				warmedAt:    now,
			}, now, roomWarmupWarmedTTL, maxRoomWarmupWarmed, roomWarmupWarmedTimestamp)
			recorded = true
		}
	}
	d.roomWarmupMu.Unlock()

	if recorded {
		slog.Info("local_models.room_prefix_warmed",
			"agent_id", target.agentID,
			"room_id", target.roomID,
			"model", target.req.Model,
			"engine", target.req.Engine,
			"prompt_tokens", warmedTokens,
		)
	} else if err == nil && warmCtx.Err() == nil && warmedTokens == 0 {
		slog.Info("local_models.room_prefix_warmup_skipped",
			"agent_id", target.agentID,
			"room_id", target.roomID,
			"model", target.req.Model,
			"engine", target.req.Engine,
			"reason", "zero_tokens",
		)
	} else {
		slog.Debug("local_models.room_prefix_warmup_aborted",
			"agent_id", target.agentID,
			"room_id", target.roomID,
			"model", target.req.Model,
			"engine", target.req.Engine,
			"error", err,
			"ctx_error", warmCtx.Err(),
		)
	}
}

// maybeScheduleRoomPrefixWarmup schedules one detached, single-flight,
// best-effort Layer-2 ephemeral warm-up for a cold single-Agent PolyStrata
// Meta Room after compose-intent provider.prepare.
func (d *Daemon) maybeScheduleRoomPrefixWarmup(command protocol.Command, spec provider.OperationSpec, expectedEpoch, composeSeq uint64) {
	if d == nil || d.warmupRoomPrefix == nil {
		return
	}
	target, ok := d.prepareRoomPrefixWarmupTarget(command, spec)
	if !ok {
		return
	}
	warmCtx, cancel, gen, ok := d.scheduleRoomPrefixWarmupSlot(target, expectedEpoch, composeSeq)
	if !ok {
		return
	}
	go d.runRoomPrefixWarmup(warmCtx, cancel, gen, expectedEpoch, target, d.warmupRoomPrefix)
}

// cancelRoomPrefixWarmup cancels any pending or in-flight Layer-2 Room warm-up
// and advances the generation fence so a racing completion cannot record its
// fingerprint.
func (d *Daemon) cancelRoomPrefixWarmup() {
	if d == nil {
		return
	}
	d.roomWarmupMu.Lock()
	d.roomWarmupGen++
	cancel := d.clearRoomWarmupSlotLocked()
	d.roomWarmupMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// cancelRoomPrefixWarmupForAgent cancels any pending or in-flight Layer-2 Room
// warm-up belonging to agentID without disturbing other Agents.
func (d *Daemon) cancelRoomPrefixWarmupForAgent(agentID string) {
	if d == nil || agentID == "" {
		return
	}
	var cancel context.CancelFunc
	d.roomWarmupMu.Lock()
	if d.roomWarmupActive.agentID == agentID && d.roomWarmupActive.cancel != nil {
		d.roomWarmupGen++
		cancel = d.clearRoomWarmupSlotLocked()
	}
	d.roomWarmupMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// closeRoomPrefixWarmup cancels any pending or in-flight Layer-2 Room warm-up
// and prevents new ones from starting while the Daemon shuts down.
func (d *Daemon) closeRoomPrefixWarmup() {
	if d == nil {
		return
	}
	d.roomWarmupMu.Lock()
	d.roomWarmupClosed = true
	d.roomWarmupGen++
	d.roomWarmupCapGen++
	cancel := d.clearRoomWarmupSlotLocked()
	d.roomWarmupMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// InvalidateRoomPrefixWarmups cancels any active Layer-2 Room warm-up,
// invalidates outstanding Room prepare epochs, and clears both the
// warmed-fingerprint and PolyStrata capability probe caches when local models
// unload, reload, or switch. It is safe to call on a nil Daemon.
func (d *Daemon) InvalidateRoomPrefixWarmups() {
	if d == nil {
		return
	}
	d.roomWarmupMu.Lock()
	d.roomWarmupGen++
	d.roomWarmupCapGen++
	d.roomContextRuntimeEpoch++
	cancel := d.clearRoomWarmupSlotLocked()
	clear(d.roomContextRuntimes)
	clear(d.roomWarmupWarmed)
	clear(d.roomWarmupCapCache)
	d.roomWarmupMu.Unlock()
	if cancel != nil {
		cancel()
	}
}
