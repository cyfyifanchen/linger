package localmodels

import (
	"context"
	"encoding/json"
	"log/slog"
	"sync"
	"sync/atomic"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// PrefixWarmupTarget identifies a loaded local model eligible for post-load
// static system-prompt prefix warm-up and KV pinning.
type PrefixWarmupTarget struct {
	Plan          *PrefixWarmupPlan
	EngineFamily  string
	ModelID       string
	PiModel       string
	ContextTokens uint64
	// BeginIdleStep waits (until waitCtx expires) until the model has no active
	// user leases and atomically registers a preemption handle derived from
	// stepParentCtx that is cancelled immediately if AcquireUse takes a lease
	// while the low-priority step is running.
	BeginIdleStep func(stepParentCtx, waitCtx context.Context) (stepCtx context.Context, preempted func() bool, release func(), err error)
}

type idleWarmupHandle struct {
	preempted atomic.Bool
	cancel    context.CancelFunc
}

type prefixWarmupFingerprint struct {
	InstanceID, PiModel, EndpointBaseURL, ToolVersion, Plan, Engine string
	ContextTokens                                                   uint64
}

type activePrefixWarmup struct {
	fp     prefixWarmupFingerprint
	cancel context.CancelFunc
}

func (l *Library) broadcastLeaseIdleLocked() {
	if l.leaseChanged != nil {
		close(l.leaseChanged)
	}
	l.leaseChanged = make(chan struct{})
}

func (l *Library) takeIdlePreemptLocked(modelID string) []context.CancelFunc {
	handles := l.idlePreempt[modelID]
	if len(handles) == 0 {
		return nil
	}
	delete(l.idlePreempt, modelID)
	cancels := make([]context.CancelFunc, 0, len(handles))
	for _, h := range handles {
		h.preempted.Store(true)
		cancels = append(cancels, h.cancel)
	}
	return cancels
}

func (l *Library) beginIdleWarmupStep(stepParentCtx, waitCtx context.Context, modelID string) (context.Context, func() bool, func(), error) {
	for {
		l.mu.Lock()
		if l.closed {
			l.mu.Unlock()
			return nil, nil, nil, context.Canceled
		}
		if err := stepParentCtx.Err(); err != nil {
			l.mu.Unlock()
			return nil, nil, nil, err
		}
		if err := waitCtx.Err(); err != nil {
			l.mu.Unlock()
			return nil, nil, nil, err
		}
		act := l.activity[modelID]
		if act == nil || act.activeLeases == 0 {
			stepCtx, stepCancel := context.WithCancel(stepParentCtx)
			handle := &idleWarmupHandle{cancel: stepCancel}
			if l.idlePreempt == nil {
				l.idlePreempt = make(map[string][]*idleWarmupHandle)
			}
			l.idlePreempt[modelID] = append(l.idlePreempt[modelID], handle)
			l.mu.Unlock()

			var once sync.Once
			release := func() {
				once.Do(func() {
					l.mu.Lock()
					list := l.idlePreempt[modelID]
					for i, item := range list {
						if item == handle {
							list = append(list[:i], list[i+1:]...)
							break
						}
					}
					if len(list) == 0 {
						delete(l.idlePreempt, modelID)
					} else {
						l.idlePreempt[modelID] = list
					}
					l.mu.Unlock()
					stepCancel()
				})
			}
			return stepCtx, handle.preempted.Load, release, nil
		}
		ch := l.leaseChanged
		if ch == nil {
			ch = make(chan struct{})
			l.leaseChanged = ch
		}
		l.mu.Unlock()
		select {
		case <-stepParentCtx.Done():
			return nil, nil, nil, stepParentCtx.Err()
		case <-waitCtx.Done():
			return nil, nil, nil, waitCtx.Err()
		case <-ch:
		}
	}
}

// reconcilePrefixWarmups schedules one-shot background prefix warm-ups for
// loaded models without delaying availability or changing model.State.
func (l *Library) reconcilePrefixWarmups(snapshot *wire.LocalModelsSnapshot, expectedStopGen uint64) {
	if l.warmupPrefix == nil {
		return
	}
	l.mu.Lock()
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.stopGen != expectedStopGen {
		l.mu.Unlock()
		return
	}
	desired := make(map[string]bool)
	for i := range snapshot.Models {
		model := &snapshot.Models[i]
		if !snapshot.Available || model.State != "loaded" || model.PiModel == "" {
			continue
		}
		modelID := model.ID
		observed := l.runtimeByModel[modelID]
		if !observed.matches(*model) || observed.warmup == nil {
			continue
		}
		desired[modelID] = true
		l.schedulePrefixWarmupLocked(modelID, observed, effectiveContextTokens(*model), snapshot.ToolVersion)
	}
	// A refresh of on-device deployments cannot evict independent Kit loads.
	for id := range l.prefixWarmed {
		if !desired[id] && !IsRemoteKitModel(id) {
			l.cancelPrefixWarmupLocked(id)
		}
	}
	for id := range l.prefixWarmups {
		if !desired[id] && !IsRemoteKitModel(id) {
			l.cancelPrefixWarmupLocked(id)
		}
	}
	l.mu.Unlock()
}

// key is a local library ID or a fully qualified remote selector. Two servers
// may serve the same library ID with unrelated idle leases and cache state.
func (l *Library) schedulePrefixWarmupLocked(key string, observed runtimeObservation, window uint64, version string) {
	if l.warmupPrefix == nil || l.closed || l.stoppingCount > 0 {
		return
	}
	if observed.warmup == nil {
		l.cancelPrefixWarmupLocked(key)
		return
	}
	target := PrefixWarmupTarget{
		ModelID: key, PiModel: observed.piModel, Plan: observed.warmup, EngineFamily: observed.engineFamily,
		ContextTokens: window,
		BeginIdleStep: func(stepParentCtx, waitCtx context.Context) (context.Context, func() bool, func(), error) {
			return l.beginIdleWarmupStep(stepParentCtx, waitCtx, key)
		},
	}
	encoded, _ := json.Marshal(target.Plan.Steps)
	fp := prefixWarmupFingerprint{
		InstanceID: observed.instanceID, PiModel: target.PiModel, EndpointBaseURL: observed.baseURL,
		ContextTokens: window, ToolVersion: version, Plan: string(encoded), Engine: target.EngineFamily,
	}
	if warmed, ok := l.prefixWarmed[key]; ok && warmed == fp {
		return
	}
	if active := l.prefixWarmups[key]; active != nil && active.fp == fp {
		return
	}
	l.cancelPrefixWarmupLocked(key)
	warmupCtx, cancel := context.WithCancel(l.ctx)
	active := &activePrefixWarmup{fp: fp, cancel: cancel}
	l.prefixWarmups[key] = active
	l.wg.Add(1)
	go l.runPrefixWarmup(warmupCtx, active, target, fp, l.stopGen)
}

func (l *Library) runPrefixWarmup(
	ctx context.Context,
	active *activePrefixWarmup,
	target PrefixWarmupTarget,
	fp prefixWarmupFingerprint,
	expectedStopGen uint64,
) {
	defer l.wg.Done()
	defer active.cancel()

	if ctx.Err() != nil {
		return
	}
	done, err := l.warmupPrefix(ctx, target)

	l.mu.Lock()
	current := l.prefixWarmups[target.ModelID]
	if current == active {
		delete(l.prefixWarmups, target.ModelID)
		if ctx.Err() == nil && !l.closed && l.stoppingCount == 0 && l.stopGen == expectedStopGen && (done || err != nil) {
			l.prefixWarmed[target.ModelID] = fp
		}
	}
	l.mu.Unlock()

	if ctx.Err() != nil {
		return
	}
	if err != nil {
		slog.Warn("local_models.prefix_warmup_failed", "model", target.ModelID, "pi_model", target.PiModel, "error", err)
		return
	}
	if done {
		slog.Info("local_models.prefix_warmed", "model", target.ModelID, "pi_model", target.PiModel)
	}
}

func (l *Library) notifyBeforeModelTeardown() {
	if l == nil || l.beforeModelTeardown == nil {
		return
	}
	l.beforeModelTeardown()
}

func (l *Library) cancelPrefixWarmup(modelID string) {
	if modelID == "" {
		return
	}
	l.mu.Lock()
	l.cancelPrefixWarmupLocked(modelID)
	l.mu.Unlock()
	l.notifyBeforeModelTeardown()
}

func (l *Library) cancelPrefixWarmupLocked(modelID string) {
	if modelID == "" {
		return
	}
	delete(l.prefixWarmed, modelID)
	if active, ok := l.prefixWarmups[modelID]; ok {
		active.cancel()
		delete(l.prefixWarmups, modelID)
	}
	for _, cancel := range l.takeIdlePreemptLocked(modelID) {
		cancel()
	}
}

func (l *Library) cancelAllPrefixWarmups() {
	l.mu.Lock()
	l.cancelAllPrefixWarmupsLocked()
	l.mu.Unlock()
	l.notifyBeforeModelTeardown()
}

func (l *Library) cancelAllPrefixWarmupsLocked() {
	for id, active := range l.prefixWarmups {
		active.cancel()
		delete(l.prefixWarmups, id)
	}
	for id := range l.idlePreempt {
		for _, cancel := range l.takeIdlePreemptLocked(id) {
			cancel()
		}
	}
	clear(l.prefixWarmed)
}
