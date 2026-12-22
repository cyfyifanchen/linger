package localmodels

import (
	"context"
	"log/slog"
	"slices"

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
	listCtx, cancel := context.WithTimeout(ctx, byokModelListTimeout)
	defer cancel()
	rows, _ := fetchByokListedModels(listCtx, client, endpoint)
	foundWindow, foundEfforts, levelsOnly := byokListedModelMetadata(rows, endpoint.ModelID)
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed || m.byokGeneration != expectedGen || ctx.Err() != nil {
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
	windowChanged := !updated.ExplicitContextWindow && foundWindow > 0 && foundWindow != updated.ContextWindow
	effortsChanged := startup && len(foundEfforts) > 0 && (updated.LevelsOnly != levelsOnly || !slices.Equal(updated.SupportedEfforts, foundEfforts))
	if !windowChanged && !effortsChanged {
		return false
	}
	if windowChanged {
		updated.ContextWindow = foundWindow
	}
	if effortsChanged {
		updated.SupportedEfforts = foundEfforts
		updated.LevelsOnly = levelsOnly
	}
	_, err = m.withSettingsSyncWriteLocked(func() (wire.ModelSourceStatus, error) {
		if err := ctx.Err(); err != nil {
			return wire.ModelSourceStatus{}, err
		}
		if err := SaveByokCredentials(m.stateDir, *updated); err != nil {
			return wire.ModelSourceStatus{}, err
		}
		return m.materializeByokLocked(*updated, m.readExecutableRuntimePaths())
	})
	if err != nil {
		slog.Warn("model_source.byok_metadata_refresh_failed", "error", err)
		return false
	}
	return true
}
