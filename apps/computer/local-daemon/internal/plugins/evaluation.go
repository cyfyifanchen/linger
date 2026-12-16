package plugins

import (
	"context"
	"fmt"
	"maps"
	"sort"
	"strings"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// Each evaluation writes to its own snapshot. A discarded discovery must not
// repopulate the next one's cache after a newer grant or login wins.
type probeCache struct {
	runtimes   map[probeCacheKey]cachedProbe
	connectors map[connectorProbeKey]cachedConnectorProbe
}

func (c probeCache) snapshot() probeCache {
	cutoff := time.Now().Add(-time.Minute)
	next := probeCache{runtimes: make(map[probeCacheKey]cachedProbe), connectors: make(map[connectorProbeKey]cachedConnectorProbe)}
	for key, probe := range c.runtimes {
		if probe.checkedAt.After(cutoff) {
			next.runtimes[key] = probe
		}
	}
	for key, probe := range c.connectors {
		if probe.checkedAt.After(cutoff) {
			next.connectors[key] = probe
		}
	}
	return next
}

func (c probeCache) forget(id string) {
	maps.DeleteFunc(c.runtimes, func(k probeCacheKey, _ cachedProbe) bool { return k.pluginID == id })
	maps.DeleteFunc(c.connectors, func(k connectorProbeKey, _ cachedConnectorProbe) bool { return k.pluginID == id })
}

func specCapabilities(spec Spec) []string {
	caps := make([]string, 0, 3)
	if spec.Command != "" {
		caps = append(caps, "runtime")
	}
	if len(spec.Connectors) > 0 {
		caps = append(caps, "connector")
	}
	if len(spec.Skills) > 0 {
		caps = append(caps, "skill")
	}
	return caps
}

func wirePluginSkills(skills []SkillSpec) []wire.PluginSkill {
	if len(skills) == 0 {
		return nil
	}
	out := make([]wire.PluginSkill, 0, len(skills))
	for _, s := range skills {
		var hasScripts *bool
		if s.HasScripts {
			v := true
			hasScripts = &v
		}
		out = append(out, wire.PluginSkill{
			Name:        s.Name,
			Description: s.Description,
			HasScripts:  hasScripts,
		})
	}
	return out
}

func (m *Manager) evaluatePlugin(
	ctx context.Context,
	spec Spec,
	stored storedPluginEntry,
	allowUnverified bool,
	baseEnv map[string]string,
	probes probeCache,
) resolvedPlugin {
	stored = stored.forSpec(spec)
	enabled := stored.enabled()
	allowedSet := make(map[string]bool, len(spec.AllowedEnv))
	allowedWire := make([]wire.PluginEnvKeySpec, 0, len(spec.AllowedEnv))
	for _, item := range spec.AllowedEnv {
		allowedSet[item.Key] = true
		var reqPtr *bool
		if item.Required {
			req := true
			reqPtr = &req
		}
		allowedWire = append(allowedWire, wire.PluginEnvKeySpec{
			Key:         item.Key,
			Label:       item.Label,
			Secret:      item.Secret,
			Required:    reqPtr,
			Placeholder: item.Placeholder,
		})
	}

	filteredEnv := map[string]string{}
	configuredKeys := make([]string, 0, len(stored.Env))
	for k, v := range stored.Env {
		if allowedSet[k] && !IsForbiddenEnvKey(k) && strings.TrimSpace(v) != "" {
			filteredEnv[k] = v
			configuredKeys = append(configuredKeys, k)
		}
	}
	sort.Strings(configuredKeys)

	mergedEnv := augmentPluginRuntimeEnv(baseEnv)
	for k, v := range filteredEnv {
		mergedEnv[k] = v
	}
	envDigest := spec.fingerprint + digestEnvForPlugin(spec, filteredEnv)
	resolvedConns := m.evaluateConnectors(ctx, spec, enabled, allowUnverified, filteredEnv, mergedEnv, stored.OAuth, envDigest, probes)
	var wireConns []wire.PluginConnector
	if len(resolvedConns) > 0 {
		wireConns = make([]wire.PluginConnector, 0, len(resolvedConns))
		for _, rc := range resolvedConns {
			wireConns = append(wireConns, rc.diagnostic)
		}
	}

	hasRuntime := spec.Command != ""
	var entryPath, execPath string
	var modUnixNs int64
	installed := true
	if hasRuntime {
		entryPath, execPath, modUnixNs = spec.findCommandExecutable(spec.Command, baseEnv)
		installed = execPath != ""
	} else if len(spec.Connectors) > 0 {
		for _, conn := range spec.Connectors {
			if conn.Transport == "stdio" {
				if _, p, _ := spec.findCommandExecutable(conn.Command, mergedEnv); p == "" {
					installed = false
					break
				}
			}
		}
	}
	allowCopy := allowUnverified

	out := resolvedPlugin{
		spec:           spec,
		executablePath: execPath,
		entryPath:      entryPath,
		env:            filteredEnv,
		connectors:     resolvedConns,
		diagnostic: wire.PluginDiagnostic{
			ID:                spec.ID,
			Fingerprint:       spec.fingerprint,
			Name:              spec.Name,
			PluginVersion:     spec.PluginVersion,
			IconSvg:           spec.IconSVG,
			Description:       spec.Description,
			Source:            "local",
			Enabled:           enabled,
			Installed:         installed,
			AllowUnverified:   &allowCopy,
			AllowedEnv:        allowedWire,
			ConfiguredEnvKeys: configuredKeys,
			Models:            []wire.RuntimeModel{},
			Capabilities:      specCapabilities(spec),
			Connectors:        wireConns,
			InstallHint:       spec.InstallHint,
			SubscriptionURL:   spec.SubscriptionURL,
			DocsURL:           spec.DocsURL,
		},
	}

	if stored.locked != nil && stored.Enabled != nil && *stored.Enabled {
		out.diagnostic.Status = "error"
		out.diagnostic.Error = &wire.PluginDiagnosticError{Code: "RUNTIME_DIAGNOSTIC_FAILED", Message: lockedCredentialsError().Message}
		return out
	}
	if !enabled {
		out.diagnostic.Status = "not_installed"
		out.diagnostic.Error = &wire.PluginDiagnosticError{Code: "RUNTIME_NOT_INSTALLED", Message: fmt.Sprintf("%s is disabled on this Computer", spec.Name)}
		return out
	}
	if !hasRuntime {
		return out.evaluateToolsAndSkills(allowUnverified)
	}

	if m.disableACP || !allowUnverified {
		out.executablePath = ""
		out.entryPath = ""
		out.diagnostic.Status = "error"
		out.diagnostic.Error = &wire.PluginDiagnosticError{
			Code:    "RUNTIME_DIAGNOSTIC_FAILED",
			Message: "Local runtime execution is disabled on this Computer.",
		}
		return out
	}
	if !installed {
		out.diagnostic.Status = "not_installed"
		out.diagnostic.Error = &wire.PluginDiagnosticError{
			Code:    "RUNTIME_NOT_INSTALLED",
			Message: fmt.Sprintf("%s is not installed on this Computer", spec.Name),
		}
		return out
	}

	if !specHasConfiguredCredential(spec, filteredEnv) {
		out.diagnostic.Status = "authentication_required"
		out.diagnostic.Error = &wire.PluginDiagnosticError{
			Code:    "RUNTIME_AUTHENTICATION_REQUIRED",
			Message: fmt.Sprintf("Complete the required settings for %s in Settings > Plugins", spec.Name),
		}
		return out
	}

	key := probeCacheKey{
		pluginID:   spec.ID,
		executable: execPath,
		modUnixNs:  modUnixNs,
		envDigest:  envDigest,
	}
	probed, ok := probes.runtimes[key]
	if !ok {
		probed = m.runProbe(ctx, spec, execPath, mergedEnv)
		if probed.status == "ready" {
			probed.checkedAt = time.Now()
			probes.runtimes[key] = probed
		}
	}
	applyProbeToDiagnostic(&out.diagnostic, probed)
	return out
}

func (p resolvedPlugin) evaluateToolsAndSkills(allowUnverified bool) resolvedPlugin {
	anyScriptSkill := false
	for _, s := range p.spec.Skills {
		if s.HasScripts {
			anyScriptSkill = true
			break
		}
	}
	if anyScriptSkill && !allowUnverified {
		p.diagnostic.Status = "error"
		p.diagnostic.Error = &wire.PluginDiagnosticError{
			Code:    "RUNTIME_DIAGNOSTIC_FAILED",
			Message: "Enable 'Allow unverified local plugins' in Settings > Plugins to run script-bearing skills.",
		}
		return p
	}
	if len(p.connectors) > 0 {
		connReady := false
		connAuth := false
		connErr := false
		var connMsg string
		for _, rc := range p.connectors {
			switch rc.diagnostic.Status {
			case "ready":
				connReady = true
			case "authentication_required":
				connAuth = true
				if connMsg == "" {
					connMsg = rc.diagnostic.Message
				}
			case "error":
				connErr = true
				if connMsg == "" {
					connMsg = rc.diagnostic.Message
				}
			}
		}
		switch {
		case connAuth:
			p.diagnostic.Status = "authentication_required"
			p.diagnostic.Error = &wire.PluginDiagnosticError{
				Code:    "RUNTIME_AUTHENTICATION_REQUIRED",
				Message: clipString(connMsg, 240),
			}
		case connErr:
			p.diagnostic.Status = "error"
			p.diagnostic.Error = &wire.PluginDiagnosticError{
				Code:    "RUNTIME_DIAGNOSTIC_FAILED",
				Message: clipString(connMsg, 240),
			}
		case connReady:
			p.diagnostic.Status = "ready"
		default:
			p.diagnostic.Status = "not_installed"
			p.diagnostic.Error = &wire.PluginDiagnosticError{
				Code:    "RUNTIME_NOT_INSTALLED",
				Message: fmt.Sprintf("%s is not installed on this Computer", p.spec.Name),
			}
		}
		return p
	}
	p.diagnostic.Status = "ready"
	return p
}
