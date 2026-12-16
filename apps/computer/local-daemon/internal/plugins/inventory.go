package plugins

import (
	"context"
	"maps"
	"slices"
	"sort"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// The Runner Gateway bounds PluginInventory.plugins.
const maxInstalledPlugins = 32

// publish is the only writer of active grants. The caller holds writeMu.
// Probe results are immutable once published. Never hold cacheMu across I/O.
func (m *Manager) publish(next map[string]resolvedPlugin, allowUnverified bool) {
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
	mounted := m.syncActiveSkills(next, allowUnverified)
	m.inventory = m.projectInventory(next, mounted, allowUnverified)
	m.inventorySeq = m.mutationSeq
}

// Settings and authorization responses must see exactly the same mounted
// Skills and permitted origins as a subsequent inventory reload.
func (m *Manager) ownerDiagnostic(p resolvedPlugin) wire.PluginDiagnostic {
	diag := p.diagnostic
	for _, published := range m.inventory.Plugins {
		if published.ID == p.spec.ID {
			diag.Skills = published.Skills
			diag.AuthorizationOrigins = published.AuthorizationOrigins
			break
		}
	}
	return diag
}

func (m *Manager) revokePlugin(id string, allowUnverified bool) {
	next := maps.Clone(m.active)
	delete(next, id)
	m.probes.forget(id)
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

// MonitorSnapshot reuses the most recent publication between integrity
// and probe sweeps. Owner actions always validate the package directly.
func (m *Manager) MonitorSnapshot(ctx context.Context) Snapshot {
	m.writeMu.Lock()
	if m.inventorySeq == m.mutationSeq && time.Since(m.lastScan) < time.Minute {
		snapshot := m.inventory
		m.writeMu.Unlock()
		return snapshot
	}
	m.writeMu.Unlock()
	return m.discover(ctx, nil, true)
}

// Discover reconciles installed packages with their reviewed grants.
func (m *Manager) Discover(ctx context.Context, baseEnv map[string]string) Snapshot {
	return m.discover(ctx, baseEnv, false)
}

func (m *Manager) discover(ctx context.Context, baseEnv map[string]string, monitor bool) Snapshot {
	if m == nil {
		return Snapshot{RuntimeDiagnostic: provider.RuntimeDiagnostic{Type: "acp", Protocol: "acp", Status: "not_installed", CheckedAt: time.Now().UTC(), Models: []provider.RuntimeModel{}, Error: &provider.DiagnosticError{Code: "RUNTIME_NOT_INSTALLED", Message: "No ACP 1.0 CLI plugin is installed"}}}
	}
	if baseEnv == nil {
		baseEnv = m.baseEnvironment()
	}
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	// A later publication wins. Retry a superseded scan once without blocking
	// owner changes, then return the latest publication under contention.
	for attempt := range 2 {
		start := m.mutationSeq
		var previous map[string]resolvedPlugin
		if monitor {
			previous = m.active
		}
		m.writeMu.Unlock()
		specs := scanLocalManifests(m.pluginsDir, "", previous)
		m.writeMu.Lock()
		if start != m.mutationSeq {
			continue
		}
		state, err := m.loadGrants()
		// A successful refresh changes mutationSeq. The retry must not spend
		// another rotating refresh token, even for a very short-lived grant.
		if err == nil && attempt == 0 {
			for _, spec := range specs {
				if state.Plugins[spec.ID].enabled() && m.refreshExpired(ctx, state, spec) {
					state, err = m.loadGrants()
					if err != nil {
						break
					}
				}
			}
		}
		if err != nil {
			snapshot := m.inventory
			snapshot.PluginInventory = nil
			snapshot.Status = "error"
			snapshot.Error = &provider.DiagnosticError{Code: "RUNTIME_DIAGNOSTIC_FAILED", Message: err.Error()}
			return snapshot
		}
		if start != m.mutationSeq {
			continue
		}
		probes := m.probes.snapshot()
		m.writeMu.Unlock()
		if len(specs) > maxInstalledPlugins {
			// Keep matching grants first when manual installs exceed the Desktop limit.
			enabled := func(spec Spec) bool { return state.Plugins[spec.ID].forSpec(spec).enabled() }
			sort.SliceStable(specs, func(i, j int) bool { return enabled(specs[i]) && !enabled(specs[j]) })
			specs = specs[:maxInstalledPlugins]
		}
		next := make(map[string]resolvedPlugin, len(specs))
		for _, spec := range specs {
			next[spec.ID] = m.evaluatePlugin(ctx, spec, state.Plugins[spec.ID], state.AllowUnverified, baseEnv, probes)
		}
		m.writeMu.Lock()
		if start == m.mutationSeq {
			m.probes = probes
			m.publish(next, state.AllowUnverified)
			m.lastScan = time.Now()
			break
		}
	}
	return m.inventory
}

func (m *Manager) projectInventory(next map[string]resolvedPlugin, mounted map[string][]SkillSpec, allow bool) Snapshot {
	snapshot := Snapshot{
		RuntimeDiagnostic: provider.RuntimeDiagnostic{Type: "acp", Protocol: "acp", CheckedAt: time.Now().UTC(), Models: []provider.RuntimeModel{}},
		PluginInventory:   &wire.PluginInventory{AllowUnverified: allow, Plugins: make([]wire.PluginDiagnostic, 0, len(next))},
	}
	ids := slices.Sorted(maps.Keys(next))
	for _, id := range ids {
		diag := next[id].diagnostic
		diag.AllowUnverified = nil
		diag.Skills = wirePluginSkills(mounted[id])
		if auth := next[id].spec.Authorization; auth != nil && len(diag.Skills) > 0 {
			diag.AuthorizationOrigins = auth.Origins
		}
		snapshot.Plugins = append(snapshot.Plugins, diag)
	}
	snapshot.aggregateACP(ids, next, m.disableACP)
	return snapshot
}

func (snapshot *Snapshot) aggregateACP(ids []string, active map[string]resolvedPlugin, disabled bool) {
	diag := &snapshot.RuntimeDiagnostic
	anyReady := false
	anyAuthRequired := false
	anyError := false
	var firstError *provider.DiagnosticError
	defaultAssigned := false

	for _, id := range ids {
		resolved := active[id]
		spec := resolved.spec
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
				if len(diag.Models) == provider.MaxRuntimeModels {
					break
				}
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
