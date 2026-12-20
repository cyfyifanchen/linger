package localmodels

import (
	"context"
	"encoding/json"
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
// selector outside the loaded local library.
func (l *Library) LoadedPiModel(piModel string) *PiModelInstance {
	piModel = NormalizeLocalPiModel(piModel)
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || l.stoppingCount > 0 || (l.current != nil && !l.current.Available) {
		return nil
	}
	for id, instance := range l.piInstances {
		if instance.piModel == piModel && !l.isUnloadingLocked(id) && !l.isEngineRestartingLocked(id) {
			return instance
		}
	}
	return nil
}

// HasConversationCache asks the Kit for live model-wide disk evidence. An
// unavailable or invalid answer cannot establish that the cache is cold.
func (l *Library) HasConversationCache(ctx context.Context, instance *PiModelInstance) (present, known bool) {
	tool := l.currentTool()
	if instance == nil || tool == nil || ctx.Err() != nil || tool.Python == "" ||
		tool.StateDirectory == "" || !ValidModelID(instance.id) {
		return false, false
	}
	model := instance.id
	probe, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	const limit = 4096
	args := []string{"-P", "-s", "-m", "localmodels", "library", "conversation-cache", model, "--base-dir", tool.BaseDirectory, "--json"}
	raw, _, code, err := tool.runBuffered(probe, l.environment, l.jobDirectory, "conversation-cache", limit+1, args, nil)
	if err != nil || code != 0 || len(raw) > limit || probe.Err() != nil {
		return false, false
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
	return *answer.Present, true
}
