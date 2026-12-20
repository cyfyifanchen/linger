package localmodels

import (
	"context"
	"log/slog"
	"slices"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// StartStartupByokMetadataRefresh refreshes the active private BYOK model in
// the background and requests runtime discovery only when its metadata changes.
func (m *ModelSource) StartStartupByokMetadataRefresh(ctx context.Context, onUpdated func()) {
	if m == nil || m.stateDir == "" || m.oneShot || ctx.Err() != nil {
		return
	}
	m.mu.Lock()
	if m.closed || m.bgCtx == nil {
		m.mu.Unlock()
		return
	}
	gen, bgCtx := m.byokGeneration, m.bgCtx
	m.bgWG.Add(1)
	m.mu.Unlock()

	go func() {
		defer m.bgWG.Done()
		runCtx, cancel := context.WithCancel(ctx)
		defer cancel()
		stop := context.AfterFunc(bgCtx, cancel)
		defer stop()
		if m.refreshByokMetadataWithGen(runCtx, gen, true) && onUpdated != nil {
			onUpdated()
		}
	}()
}

// RefreshAutomaticByokWindow lets the next idle discovery recover a missing
// or stale automatic window without changing a manual or legacy pin.
func (m *ModelSource) RefreshAutomaticByokWindow(ctx context.Context) {
	if m == nil || m.stateDir == "" || m.oneShot || ctx.Err() != nil {
		return
	}
	m.mu.Lock()
	gen := m.byokGeneration
	m.mu.Unlock()
	m.refreshByokMetadataWithGen(ctx, gen, false)
}

func (m *ModelSource) refreshByokMetadataWithGen(ctx context.Context, expectedGen uint64, startup bool) bool {
	if !kitpolicy.Available() {
		return false
	}
	if overlay := ReadOverlay(m.stateDir); overlay == nil || overlay.Mode != "byok" {
		return false
	}
	creds, err := LoadByokCredentials(m.stateDir)
	if err != nil || creds == nil {
		return false
	}
	endpoint, err := creds.probeEndpoint()
	if err != nil || (startup && !endpoint.Private) || (!startup && endpoint.ExplicitContextWindow) {
		return false
	}
	m.mu.Lock()
	stale := m.closed || m.byokGeneration != expectedGen
	m.mu.Unlock()
	if stale || ctx.Err() != nil {
		return false
	}

	client := m.httpClient
	if client == nil && endpoint.Private {
		// Private hostnames must also resolve to private addresses over HTTPS.
		client = byokHTTPClient(nil, true, true)
		defer client.CloseIdleConnections()
	}
	// Each GET has its own deadline so a missing or slow model list cannot
	// prevent a capability refresh.
	listCtx, cancel := context.WithTimeout(ctx, byokModelListTimeout)
	defer cancel()
	if !startup {
		ctx = listCtx
	}
	rows, _ := fetchByokListedModels(listCtx, client, endpoint)
	foundWindow, foundEfforts, _ := byokListedModelMetadata(rows, endpoint.ModelID)
	policy := kitpolicy.Current()
	var found byokMetadata
	if startup {
		found = discoverByokMetadata(ctx, client, endpoint, creds)
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed || m.byokGeneration != expectedGen || ctx.Err() != nil || policy != kitpolicy.Current() {
		return false
	}
	// Merge into the latest saved credentials so concurrent capability probes
	// and a newly pinned window survive the network round trip.
	updated, err := LoadByokCredentials(m.stateDir)
	if err != nil || !endpoint.matches(updated) {
		return false
	}
	if overlay := ReadOverlay(m.stateDir); overlay == nil || overlay.Mode != "byok" {
		return false
	}
	previousSchemaThinking := updated.schemaThinking()
	previousControl := updated.ThinkingControl
	windowChanged := !updated.ExplicitContextWindow && foundWindow > 0 && foundWindow != updated.ContextWindow
	effortsChanged := startup && len(foundEfforts) > 0 && !slices.Equal(updated.SupportedEfforts, foundEfforts)
	changed := windowChanged || effortsChanged
	if windowChanged {
		updated.ContextWindow = foundWindow
	}
	if startup {
		if effortsChanged {
			updated.SupportedEfforts = foundEfforts
		}
		if updated.Concurrency < minByokConcurrency && found.slots > 0 && updated.ProbedSlots != found.slots {
			updated.ProbedSlots = found.slots
			changed = true
		}
		if found.engine != "" && updated.Engine != found.engine {
			updated.Engine = found.engine
			changed = true
		}
		if found.thinkingControl != "" && updated.ThinkingControl != found.thinkingControl &&
			(found.controlFromStatus || updated.ThinkingControl == "") {
			updated.ThinkingControl = found.thinkingControl
			changed = true
		}
	}

	nextSchemaThinking := updated.schemaThinking()
	resetProbeState := false
	if startup && updated.Protocol == "openai-chat" {
		switch found.schema {
		case piNativeJSONSchemaSupportedStreaming:
			// Status proves streaming, but a newly applicable budget needs a completion.
			controlChanged := previousControl != updated.ThinkingControl && !updated.StreamingLowSupported
			if updated.NativeJSONSchema != found.schema || (nextSchemaThinking.Budget && (!previousSchemaThinking.Budget || controlChanged)) {
				updated.NativeJSONSchema = found.schema
				updated.ReasoningBudgetSupported = false
				updated.StreamingLowSupported = false
				if nextSchemaThinking.Budget {
					updated.NativeJSONSchemaProbeVersion = policy.SchemaProbe.Streaming
				} else {
					updated.NativeJSONSchemaProbeVersion = policy.SchemaProbe.Current
				}
				resetProbeState = true
				changed = true
			} else if nextSchemaThinking.Budget {
				if updated.NativeJSONSchemaProbeVersion < policy.SchemaProbe.Streaming {
					updated.NativeJSONSchemaProbeVersion = policy.SchemaProbe.Streaming
					resetProbeState = true
					changed = true
				}
			} else if updated.StreamingLowSupported || updated.NativeJSONSchemaProbeVersion != policy.SchemaProbe.Current {
				updated.ReasoningBudgetSupported = false
				updated.StreamingLowSupported = false
				updated.NativeJSONSchemaProbeVersion = policy.SchemaProbe.Current
				changed = true
			}
		case piNativeJSONSchemaUnsupported, piNativeJSONSchemaSupportedBuffered:
			if updated.NativeJSONSchema != found.schema ||
				updated.NativeJSONSchemaProbeVersion != policy.SchemaProbe.Current || updated.ReasoningBudgetSupported {
				updated.NativeJSONSchema = found.schema
				updated.NativeJSONSchemaProbeVersion = policy.SchemaProbe.Current
				updated.ReasoningBudgetSupported = false
				updated.StreamingLowSupported = false
				resetProbeState = true
				changed = true
			}
		case "":
			if previousSchemaThinking != nextSchemaThinking {
				updated.NativeJSONSchema = ""
				updated.NativeJSONSchemaProbeVersion = 0
				updated.ReasoningBudgetSupported = false
				updated.StreamingLowSupported = false
				resetProbeState = true
				changed = true
			}
		}
	}
	if !changed {
		return false
	}
	_, err = m.withSettingsSyncWriteLocked(func() (wire.ModelSourceStatus, error) {
		if err := ctx.Err(); err != nil {
			return wire.ModelSourceStatus{}, err
		}
		if err := SaveByokCredentials(m.stateDir, *updated); err != nil {
			return wire.ModelSourceStatus{}, err
		}
		if resetProbeState {
			// An older probe can no longer publish results for this configuration.
			m.resetByokProbeStateLocked()
		}
		return m.materializeByokLocked(*updated, m.readExecutableRuntimePaths())
	})
	if err != nil {
		slog.Warn("model_source.byok_metadata_refresh_failed", "error", err)
		return false
	}
	if resetProbeState && updated.NativeJSONSchema == "" {
		// ReconcileOnStartup may already have run with the old efforts.
		// Replace the invalidated probe without waiting for a user turn.
		m.scheduleByokBackfillLocked(*updated)
	}
	return true
}
