package localmodels

import (
	"context"
	"log/slog"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type probeTarget struct{ instanceID, key string }
type activeProbe struct {
	target probeTarget
	cancel context.CancelFunc
}

// Keep the model unavailable while the Kit measures it. A pending key after an
// inconclusive attempt means unknown capacity for this load, never a retry loop.
func (l *Library) reconcileProbes(ctx context.Context, snapshot *wire.LocalModelsSnapshot, specs []DirectPiModelSpec) {
	observed := make(map[string]runtimeObservation, len(specs))
	for _, spec := range specs {
		if spec.runtime.instanceID != "" {
			observed[spec.libraryID] = spec.runtime
		}
	}
	replaced := false
	l.mu.Lock()
	defer func() {
		l.mu.Unlock()
		if replaced {
			l.notifyBeforeModelTeardown()
		}
	}()
	if ctx.Err() != nil || l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 {
		return
	}
	pending := make(map[string]probeTarget)
	for i := range snapshot.Models {
		row := &snapshot.Models[i]
		row.ConcurrencyProbing = nil
		o := observed[row.ID]
		if !o.matches(*row) {
			delete(observed, row.ID)
			continue
		}
		if o.probeKey != "" {
			pending[row.ID] = probeTarget{o.instanceID, o.probeKey}
		}
	}
	for id, old := range l.runtimeByModel {
		if next := observed[id]; next.instanceID != old.instanceID {
			replaced = true
			l.cancelPrefixWarmupLocked(id)
			// A replacement can reuse both the Pi selector and the endpoint.
			delete(l.piInstances, id)
			if next.instanceID != "" {
				l.observePiModelLocked(id, next.piModel, next.baseURL)
			}
		}
	}
	l.runtimeByModel = observed
	for id, active := range l.probes {
		if target, ok := pending[id]; !ok || active.target != target {
			active.cancel()
			delete(l.probes, id)
		}
	}
	for id, done := range l.probeAttempts {
		if pending[id] != done {
			delete(l.probeAttempts, id)
		}
	}
	for i := range snapshot.Models {
		row := &snapshot.Models[i]
		id := row.ID
		target, ok := pending[id]
		if !ok {
			continue
		}
		row.Concurrency = nil
		if l.probeAttempts[id] == target {
			continue
		}
		if _, running := l.probes[id]; !running {
			l.wg.Add(1)
			probeCtx, cancel := context.WithCancel(l.ctx)
			active := &activeProbe{target: target, cancel: cancel}
			l.probes[id] = active
			go l.runConcurrencyProbe(probeCtx, active, id)
		}
		probing := true
		row.State = "loading"
		row.Endpoint = nil
		row.ConcurrencyProbing = &probing
	}
}

func (l *Library) runConcurrencyProbe(ctx context.Context, probe *activeProbe, modelID string) {
	defer l.wg.Done()
	defer probe.cancel()
	run, cancel := context.WithTimeout(ctx, 75*time.Second)
	defer cancel()
	if tool := l.currentTool(); tool != nil {
		args := []string{"-P", "-s", "-m", "localmodels", "library", "probe-concurrency", modelID,
			"--instance-id", probe.target.instanceID, "--probe-key", probe.target.key, "--json"}
		_, _, code, err := tool.runBuffered(run, l.environment, l.jobDirectory, "probe-concurrency", 4096, args, nil)
		if (err != nil || code != 0) && ctx.Err() == nil {
			slog.Warn("local_models.concurrency_probe_failed", "model", modelID, "exit_code", code)
		}
	}
	l.mu.Lock()
	if l.probes[modelID] != probe || ctx.Err() != nil || l.closed {
		l.mu.Unlock()
		return
	}
	delete(l.probes, modelID)
	l.probeAttempts[modelID] = probe.target
	l.mu.Unlock()
	l.Refresh(l.ctx)
}

func (l *Library) cancelProbe(modelID string) bool {
	if modelID == "" {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.cancelProbeLocked(modelID)
}

func (l *Library) cancelProbeLocked(modelID string) bool {
	if modelID == "" {
		return false
	}
	delete(l.probeAttempts, modelID)
	delete(l.runtimeByModel, modelID)
	active, ok := l.probes[modelID]
	if !ok {
		return false
	}
	active.cancel()
	delete(l.probes, modelID)
	return true
}

func (l *Library) cancelAllProbes() {
	l.mu.Lock()
	defer l.mu.Unlock()
	for id, active := range l.probes {
		active.cancel()
		delete(l.probes, id)
	}
	clear(l.probeAttempts)
	clear(l.runtimeByModel)
}
