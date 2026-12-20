package localmodels

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// gatewayHealthTimeout bounds loopback health checks against local inference
// servers.
const gatewayHealthTimeout = 2 * time.Second

// GatewayMode names the managed model source mode runtimeType reaches its
// model through, "local" or "byok", read from the saved source; it is empty
// when runtimeType reaches its vendor subscription directly. Only Pi uses a
// Daemon-managed source.
func (m *ModelSource) GatewayMode(runtimeType string) string {
	if m.stateDir == "" || runtimeType != "pi" {
		return ""
	}
	overlay := ReadOverlay(m.stateDir)
	if overlay == nil || (overlay.Mode != "local" && overlay.Mode != "byok") ||
		!GatewayRuntime(overlay.Environment, m.stateDir, runtimeType) {
		return ""
	}
	return overlay.Mode
}

// ReconcileOnStartup scrubs legacy Bifrost-era CODEX_HOME/CLAUDE_CONFIG_DIR
// overrides and stale gateway URLs from model-source.json for both BYOK and
// local modes, migrates Pi into the unified pi-home profile, and binds the
// in-process path proxy when saved BYOK credentials use a non-standard custom
// path. Returns true when model-source.json changed.
func (m *ModelSource) ReconcileOnStartup(ctx context.Context) bool {
	if m.stateDir == "" || m.oneShot {
		return false
	}
	before := ReadOverlay(m.stateDir)
	if err := m.EnsureGateway(ctx, "pi"); err != nil {
		slog.Warn("model_source.startup_reconcile_failed", "error", err)
	}
	if before != nil && before.Mode == "subscription" && before.NeedsCleanup {
		m.mu.Lock()
		current := ReadOverlay(m.stateDir)
		if current != nil && current.Mode == "subscription" && current.NeedsCleanup {
			previousPaths := m.readExecutableRuntimePaths()
			if err := WriteModelSourceState(m.stateDir, storedModelSourceFile{
				Schema:       modelSourceSchema,
				Mode:         "subscription",
				Runtime:      current.Runtime,
				RuntimeModel: "",
				GatewayURL:   nil,
				Environment:  map[string]string{},
				RuntimePaths: previousPaths,
			}); err != nil {
				slog.Warn("model_source.startup_subscription_cleanup_failed", "error", err)
			}
		}
		m.mu.Unlock()
	}
	if before != nil && before.Mode == "local" && (before.NeedsCleanup || NormalizeLocalPiModel(before.RuntimeModel) != before.RuntimeModel) {
		m.mu.Lock()
		current := ReadOverlay(m.stateDir)
		if current != nil && current.Mode == "local" {
			normalizedModel := NormalizeLocalPiModel(current.RuntimeModel)
			if current.NeedsCleanup || normalizedModel != current.RuntimeModel {
				previousPaths := m.readExecutableRuntimePaths()
				if err := WriteModelSourceState(m.stateDir, storedModelSourceFile{
					Schema:       modelSourceSchema,
					Mode:         "local",
					Runtime:      "pi",
					RuntimeModel: normalizedModel,
					GatewayURL:   nil,
					Environment:  map[string]string{"PI_CODING_AGENT_DIR": ManagedPiDir(m.stateDir)},
					RuntimePaths: previousPaths,
				}); err != nil {
					slog.Warn("model_source.startup_local_cleanup_failed", "error", err)
				}
			}
		}
		m.mu.Unlock()
	}
	after := ReadOverlay(m.stateDir)
	if before == nil || after == nil {
		return before != after
	}
	return before.NeedsCleanup != after.NeedsCleanup ||
		before.Runtime != after.Runtime ||
		before.RuntimeModel != after.RuntimeModel ||
		before.GatewayURL != after.GatewayURL ||
		before.Environment["PI_CODING_AGENT_DIR"] != after.Environment["PI_CODING_AGENT_DIR"]
}

// EnsureGateway ensures the saved BYOK provider is materialized inside Pi's
// unified managed profile and, when a custom non-standard endpoint path
// requires the in-process loopback path-rewriting proxy, ensures that proxy is
// running. It operates only on Pi and never affects external subscription
// Runtimes (Codex, Claude, Antigravity).
func (m *ModelSource) EnsureGateway(ctx context.Context, runtimeType string) error {
	return m.EnsureGatewayForModel(ctx, runtimeType, "")
}

// EnsureGatewayForModel behaves like EnsureGateway and additionally ensures an
// explicitly requested `localmodels-byok/*` model is materialized (with any
// custom-path loopback proxy running) even when the Computer's primary source
// mode is `subscription`, without changing `settings.json`'s default provider.
func (m *ModelSource) EnsureGatewayForModel(ctx context.Context, runtimeType, model string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if m.stateDir == "" || m.oneShot || runtimeType != "pi" {
		return nil
	}
	explicitByok := IsByokRuntimeModel(model)
	overlay := ReadOverlay(m.stateDir)
	if overlay != nil && overlay.Mode == "subscription" && !explicitByok {
		return nil
	}
	isByokMode := overlay != nil && overlay.Mode == "byok"
	// Snapshot byokGeneration before loading credentials so a concurrent Apply
	// cannot cause a stale pre-Apply snapshot to inherit the newer generation.
	m.mu.Lock()
	expectedByokGen := m.byokGeneration
	m.mu.Unlock()
	creds, err := LoadByokCredentials(m.stateDir)
	if err != nil {
		if !isByokMode && !explicitByok {
			slog.Warn("local_models.byok_secondary_sync_failed", "error", err)
			return nil
		}
		return err
	}
	if creds == nil {
		return nil
	}
	// Schedule legacy BYOK metadata backfill asynchronously so the active user
	// message -> provider_ready path never blocks on remote probe round trips.
	if m.needsByokThinkingBackfill(*creds) || m.needsByokNativeJSONSchemaBackfill(*creds) {
		m.scheduleByokBackfill(*creds, expectedByokGen)
	}
	piBaseURL, piAPI, direct := DirectPiByokTarget(*creds)
	expectedModel := byokPiProviderID + "/" + creds.ModelID
	piDir := ManagedPiDir(m.stateDir)
	if isByokMode {
		if !overlay.NeedsCleanup && direct && overlay.Runtime == "pi" && overlay.GatewayURL == "" &&
			overlay.RuntimeModel == expectedModel && overlay.Environment["PI_CODING_AGENT_DIR"] == piDir &&
			managedPiMatchesByok(m.stateDir, *creds, piBaseURL, piAPI) {
			return nil
		}
	} else if direct && managedPiMatchesByok(m.stateDir, *creds, piBaseURL, piAPI) {
		return nil
	}

	if m.waiting != nil {
		m.waiting()
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}

	overlay = ReadOverlay(m.stateDir)
	if overlay != nil && overlay.Mode == "subscription" && !explicitByok {
		return nil
	}
	isByokMode = overlay != nil && overlay.Mode == "byok"
	creds, err = LoadByokCredentials(m.stateDir)
	if err != nil {
		if !isByokMode && !explicitByok {
			slog.Warn("local_models.byok_secondary_sync_failed", "error", err)
			return nil
		}
		return err
	}
	if creds == nil {
		return nil
	}
	piBaseURL, piAPI, direct = DirectPiByokTarget(*creds)
	expectedModel = byokPiProviderID + "/" + creds.ModelID
	if isByokMode {
		if !overlay.NeedsCleanup && direct && overlay.Runtime == "pi" && overlay.GatewayURL == "" &&
			overlay.RuntimeModel == expectedModel && overlay.Environment["PI_CODING_AGENT_DIR"] == piDir &&
			managedPiMatchesByok(m.stateDir, *creds, piBaseURL, piAPI) {
			return nil
		}
		if !overlay.NeedsCleanup && !direct && m.byokProxy != nil && m.byokProxy.Matches(*creds) &&
			overlay.Runtime == "pi" && overlay.GatewayURL == m.byokProxy.GatewayURL() &&
			overlay.RuntimeModel == expectedModel && overlay.Environment["PI_CODING_AGENT_DIR"] == piDir &&
			managedPiMatchesByok(m.stateDir, *creds, m.byokProxy.PiBaseURL(creds.Protocol), piAPI) {
			return nil
		}
		previousPaths := m.readExecutableRuntimePaths()
		_, err = m.withSettingsSyncWriteLocked(func() (wire.ModelSourceStatus, error) {
			return m.materializeByokLocked(*creds, previousPaths)
		})
		return err
	}

	// Local, subscription (explicit BYOK model), or uninitialized mode: keep the
	// saved BYOK provider and any custom-path loopback proxy materialized inside
	// Pi's unified models.json without overwriting model-source.json or
	// settings.json's default. Only fail the call when it explicitly targeted BYOK.
	if direct && managedPiMatchesByok(m.stateDir, *creds, piBaseURL, piAPI) {
		return nil
	}
	if !direct && m.byokProxy != nil && m.byokProxy.Matches(*creds) &&
		managedPiMatchesByok(m.stateDir, *creds, m.byokProxy.PiBaseURL(creds.Protocol), piAPI) {
		return nil
	}
	resolvedBaseURL, resolvedAPI, _, err := m.ensureByokTargetLocked(*creds)
	if err != nil {
		if explicitByok {
			return err
		}
		slog.Warn("local_models.byok_secondary_sync_failed", "error", err)
		return nil
	}
	if _, err = m.withSettingsSyncWriteLocked(func() (wire.ModelSourceStatus, error) {
		_, _, syncErr := SyncByokProviderOnly(m.stateDir, *creds, resolvedBaseURL, resolvedAPI)
		return wire.ModelSourceStatus{}, syncErr
	}); err != nil {
		if explicitByok {
			return err
		}
		slog.Warn("local_models.byok_secondary_sync_failed", "error", err)
	}
	return nil
}

func gatewayAnswers(ctx context.Context, healthURL string) bool {
	requestCtx, cancel := context.WithTimeout(ctx, gatewayHealthTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(requestCtx, http.MethodGet, healthURL, nil)
	if err != nil {
		return false
	}
	client := http.Client{
		Transport:     &http.Transport{Proxy: nil, DisableKeepAlives: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	response, err := client.Do(request)
	if err != nil {
		return false
	}
	_ = response.Body.Close()
	return response.StatusCode == http.StatusOK
}
