package localmodels

import (
	"context"
	"encoding/json"
	"io"
	"strings"
	"time"
)

// PiModelInstance identifies one continuous load. Its pointer stays stable
// across status refreshes, even when a disk fast path precedes the first one.
type PiModelInstance struct {
	id, piModel, endpoint string
}

func (l *Library) observePiModelLocked(id, piModel, endpoint string) {
	piModel = NormalizeLocalPiModel(piModel)
	endpoint = validatedLoopbackURL(endpoint)
	if !ValidModelID(id) || !strings.HasPrefix(piModel, localPiProviderPrefix) || endpoint == "" {
		delete(l.piInstances, id)
		return
	}
	next := PiModelInstance{id, piModel, endpoint}
	if current := l.piInstances[id]; current == nil || *current != next {
		l.piInstances[id] = &next
	}
}

// LoadedPiModel returns the library's current load identity, or nil for a
// selector outside the loaded local library or without cache lookup support.
func (l *Library) LoadedPiModel(piModel string) *PiModelInstance {
	piModel = NormalizeLocalPiModel(piModel)
	l.mu.Lock()
	defer l.mu.Unlock()
	if load := l.remote[piModel]; load != nil && !load.spec.runtime.cacheDisabled {
		return load.instance
	}
	if l.closed || l.stoppingCount > 0 || (l.current != nil && !l.current.Available) {
		return nil
	}
	for id, instance := range l.piInstances {
		if instance.piModel == piModel && !l.runtimeByModel[id].cacheDisabled && !l.isUnloadingLocked(id) && !l.isEngineRestartingLocked(id) {
			return instance
		}
	}
	return nil
}

// HasConversationCache asks the Kit for live model-wide disk evidence. An
// unavailable or invalid answer cannot establish that the cache is cold.
func (l *Library) HasConversationCache(ctx context.Context, instance *PiModelInstance) (present, known bool) {
	if l == nil || l.kitGate == nil || instance == nil || ctx.Err() != nil || !ValidModelID(instance.id) {
		return false, false
	}
	model := instance.id
	probe, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	if l.LoadedPiModel(instance.piModel) != instance {
		return false, false
	}
	tool, gen := l.toolHandle.Snapshot()
	client, id, err := l.clientForLoad(probe, instance.piModel, model, tool, gen)
	if err != nil {
		return false, false
	}
	var raw []byte
	if client != nil {
		raw, err = client.readInstance(probe, model, id, "conversation-cache", cacheReplyLimit)
		if err != nil {
			return false, false
		}
	} else {
		if tool == nil || tool.Python == "" || tool.StateDirectory == "" {
			return false, false
		}
		raw = l.legacyCacheLookup(probe, tool, gen, instance)
	}
	var answer struct {
		Schema  string `json:"schema"`
		ModelID string `json:"model_id"`
		Present *bool  `json:"present"`
	}
	if json.Unmarshal(raw, &answer) != nil || answer.Schema != "localmodels.conversation-cache/v1" ||
		answer.ModelID != model || answer.Present == nil {
		return false, false
	}
	if probe.Err() != nil || l.ctx.Err() != nil || (!IsRemoteKitModel(instance.piModel) && l.toolHandle.Generation() != gen) || l.LoadedPiModel(instance.piModel) != instance {
		return false, false
	}
	return *answer.Present, true
}

const cacheReplyLimit = 4096

// Older signed Kits expose only the reader pipe or a one-shot CLI.
func (l *Library) legacyCacheLookup(ctx context.Context, tool *Tool, gen uint64, instance *PiModelInstance) []byte {
	select {
	case l.kitGate <- struct{}{}:
		defer func() { <-l.kitGate }()
	case <-ctx.Done():
		return nil
	}
	if ctx.Err() != nil || l.ctx.Err() != nil || l.toolHandle.Generation() != gen || l.LoadedPiModel(instance.piModel) != instance {
		return nil
	}
	if r := l.prepareKitProcess(ctx, tool, gen, false); r != nil {
		stop := context.AfterFunc(ctx, r.kill)
		_, err := io.WriteString(r.input, instance.id+"\n")
		var raw []byte
		if err == nil {
			raw, err = r.output.ReadSlice('\n')
		}
		if !stop() || err != nil || r.output.Buffered() != 0 {
			l.stopKitProcess()
			return nil
		}
		return append([]byte(nil), raw...)
	}
	args := []string{"-P", "-s", "-m", "localmodels", "library", "conversation-cache", instance.id, "--base-dir", tool.BaseDirectory, "--json"}
	data, _, code, err := tool.runBuffered(ctx, l.environment, l.jobDirectory, "conversation-cache", cacheReplyLimit+1, args, nil)
	if err != nil || code != 0 || len(data) > cacheReplyLimit {
		return nil
	}
	return data
}
