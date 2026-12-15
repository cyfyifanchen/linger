package plugins

import (
	"context"
	"maps"
	"slices"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// publish is the only writer of active grants. The caller holds writeMu.
// Probe results are immutable once published. Never hold cacheMu across I/O.
func (m *Manager) publish(next map[string]resolvedPlugin, allowUnverified bool) map[string][]SkillSpec {
	m.mutationSeq++
	previous := m.active
	for id, item := range next {
		if old := previous[id]; old.sameGrant(item) {
			item.grant = old.grant
		} else {
			item.grant = m.mutationSeq
		}
		next[id] = item
	}
	m.reconcileAuthorizations(next, allowUnverified)
	m.cacheMu.Lock()
	// Revoke prepared stdio bindings atomically with the grants, even on rediscovery.
	if !allowUnverified {
		m.stdioGeneration = m.mutationSeq
	}
	m.active = next
	m.cacheMu.Unlock()
	for id, old := range previous {
		if current, ok := next[id]; !ok || current.grant != old.grant || current.executablePath != old.executablePath {
			_ = native.StopParkedExternalACPResidents(id, "plugin_revoked")
		}
	}
	return m.syncActiveSkills(next, allowUnverified)
}

func (m *Manager) revokePlugin(id string, allowUnverified bool) {
	next := maps.Clone(m.active)
	delete(next, id)
	m.invalidateCacheForPlugin(id)
	m.publish(next, allowUnverified)
}

func (p resolvedPlugin) sameGrant(other resolvedPlugin) bool {
	return p.spec.ID == other.spec.ID && p.diagnostic.Enabled == other.diagnostic.Enabled &&
		p.spec.fingerprint == other.spec.fingerprint && maps.Equal(p.env, other.env)
}

// Snapshot keeps the Computer inventory independent of ACP availability.
type Snapshot struct {
	provider.RuntimeDiagnostic
	*wire.PluginInventory
	HasRuntime bool
}

// Discover reconciles installed packages with their reviewed grants.
func (m *Manager) Discover(ctx context.Context, baseEnv map[string]string) Snapshot {
	return m.discoverWithRetry(ctx, baseEnv, false)
}

func (m *Manager) discoverWithRetry(ctx context.Context, baseEnv map[string]string, serialized bool) Snapshot {
	snapshot := Snapshot{
		RuntimeDiagnostic: provider.RuntimeDiagnostic{Type: "acp", Protocol: "acp", CheckedAt: time.Now().UTC(), Models: []provider.RuntimeModel{}},
	}
	if m == nil {
		snapshot.Status = "not_installed"
		snapshot.Error = &provider.DiagnosticError{Code: "RUNTIME_NOT_INSTALLED", Message: "No ACP 1.0 CLI plugin is installed"}
		return snapshot
	}
	if baseEnv == nil {
		baseEnv = m.baseEnvironment()
	}
	m.writeMu.Lock()
	state, err := m.loadGrants()
	if err != nil {
		m.writeMu.Unlock()
		snapshot.Status = "error"
		snapshot.Error = &provider.DiagnosticError{Code: "RUNTIME_DIAGNOSTIC_FAILED", Message: err.Error()}
		return snapshot
	}
	for id, entry := range state.Plugins {
		if len(entry.OAuth) == 0 || !entry.enabled() {
			continue
		}
		for _, g := range entry.OAuth {
			if !g.expiring() {
				continue
			}
			if spec := m.lookupSpecForConfigure(id); spec != nil {
				m.refreshExpired(ctx, state, *spec)
			}
			break
		}
	}
	startSeq := m.mutationSeq
	// A racing owner update wins. Retry once under the same lock as Configure.
	if !serialized {
		m.writeMu.Unlock()
	}
	specs := LoadLocalManifests(m.pluginsDir)
	if len(specs) > 32 {
		specs = specs[:32]
	}
	next := make(map[string]resolvedPlugin, len(specs))
	for _, spec := range specs {
		next[spec.ID] = m.evaluatePlugin(ctx, spec, state.Plugins[spec.ID], state.AllowUnverified, baseEnv, false)
	}
	if !serialized {
		m.writeMu.Lock()
		if m.mutationSeq != startSeq {
			m.writeMu.Unlock()
			return m.discoverWithRetry(ctx, baseEnv, true)
		}
	}
	mounted := m.publish(next, state.AllowUnverified)
	m.writeMu.Unlock()
	snapshot.PluginInventory = &wire.PluginInventory{AllowUnverified: state.AllowUnverified, Plugins: make([]wire.PluginDiagnostic, 0, len(specs))}
	for _, spec := range specs {
		diag := next[spec.ID].diagnostic
		diag.AllowUnverified = nil
		diag.Skills = wirePluginSkills(mounted[spec.ID])
		snapshot.Plugins = append(snapshot.Plugins, diag)
	}
	snapshot.aggregateACP(specs, next, m.disableACP)
	return snapshot
}

func (snapshot *Snapshot) aggregateACP(specs []Spec, active map[string]resolvedPlugin, disabled bool) {
	diag := &snapshot.RuntimeDiagnostic
	anyReady := false
	anyAuthRequired := false
	anyError := false
	var firstError *provider.DiagnosticError
	defaultAssigned := false

	for _, spec := range specs {
		resolved := active[spec.ID]
		if disabled || spec.Command == "" || !resolved.diagnostic.Enabled {
			continue
		}
		snapshot.HasRuntime = true
		if !resolved.diagnostic.Installed {
			continue
		}
		if diag.ExecutablePath == "" && resolved.executablePath != "" {
			diag.ExecutablePath = resolved.executablePath
			diag.EntryPath = resolved.entryPath
			diag.Version = resolved.diagnostic.Version
		}
		switch resolved.diagnostic.Status {
		case "ready":
			anyReady = true
			if resolved.executablePath != "" {
				diag.ExecutablePath = resolved.executablePath
				diag.EntryPath = resolved.entryPath
				diag.Version = resolved.diagnostic.Version
			}
			for _, wm := range resolved.diagnostic.Models {
				rm := provider.RuntimeModel{
					ID:                     wm.ID,
					Label:                  wm.Label,
					AllowedReasoningEffort: slices.Clone(wm.AllowedReasoningEffort),
					DefaultReasoningEffort: wm.DefaultReasoningEffort,
					Link:                   "api",
				}
				if wm.ContextWindow != nil && *wm.ContextWindow > 0 {
					rm.ContextWindow = int(*wm.ContextWindow)
				}
				if !defaultAssigned && wm.IsDefault != nil && *wm.IsDefault {
					rm.IsDefault = true
					defaultAssigned = true
				}
				diag.Models = append(diag.Models, rm)
			}
		case "authentication_required":
			anyAuthRequired = true
			if firstError == nil && resolved.diagnostic.Error != nil {
				firstError = &provider.DiagnosticError{Code: resolved.diagnostic.Error.Code, Message: resolved.diagnostic.Error.Message}
			}
		case "error", "incompatible":
			anyError = true
			if firstError == nil && resolved.diagnostic.Error != nil {
				firstError = &provider.DiagnosticError{Code: resolved.diagnostic.Error.Code, Message: resolved.diagnostic.Error.Message}
			}
		}
	}
	if len(diag.Models) > 100 {
		diag.Models = diag.Models[:100]
	}
	if !defaultAssigned && len(diag.Models) > 0 {
		diag.Models[0].IsDefault = true
	}

	switch {
	case anyReady:
		diag.Status = "ready"
	case anyAuthRequired:
		diag.Status = "authentication_required"
		if firstError != nil {
			diag.Error = firstError
		} else {
			diag.Error = &provider.DiagnosticError{
				Code:    "RUNTIME_AUTHENTICATION_REQUIRED",
				Message: "Configure an API key for the installed local plugin in Settings > Plugins",
			}
		}
	case anyError:
		diag.Status = "error"
		if firstError != nil {
			diag.Error = firstError
		} else {
			diag.Error = &provider.DiagnosticError{
				Code:    "RUNTIME_DIAGNOSTIC_FAILED",
				Message: "local plugin probe failed",
			}
		}
	default:
		diag.Status = "not_installed"
		diag.Error = &provider.DiagnosticError{
			Code:    "RUNTIME_NOT_INSTALLED",
			Message: "No enabled ACP 1.0 CLI plugin is installed on this Computer",
		}
	}
}
