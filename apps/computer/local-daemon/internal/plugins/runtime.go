package plugins

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// Execution holds the locally resolved binary, fixed argv, isolated environment,
// and raw model ID for one ACP turn.
type Execution struct {
	PluginID       string
	PluginName     string
	ExecutablePath string
	EntryPath      string
	LaunchArgs     []string
	Environment    map[string]string
	RawModel       string
}

type probeCacheKey struct {
	pluginID   string
	executable string
	modUnixNs  int64
	envDigest  string
}

type cachedProbe struct {
	version string
	status  string
	models  []provider.RuntimeModel
	errCode string
	errMsg  string
}

// Only the bundled catalog may name a host credential file. A local manifest
// cannot grant itself access to a different program's sign-in state.
func (spec Spec) localCredential(env map[string]string) os.FileInfo {
	if spec.credentialFile == "" {
		return nil
	}
	home := strings.TrimSpace(env["HOME"])
	if home == "" {
		home = strings.TrimSpace(env["USERPROFILE"])
	}
	if !filepath.IsAbs(home) {
		return nil
	}
	info, err := os.Stat(filepath.Join(home, spec.credentialFile))
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
		return nil
	}
	return info
}

func specHasConfiguredCredential(spec Spec, env map[string]string) bool {
	for _, item := range spec.AllowedEnv {
		if item.Required && strings.TrimSpace(env[item.Key]) == "" {
			return spec.localCredential(env) != nil
		}
	}
	return true
}

// SplitModelID splits a namespaced `<pluginID>/<rawModelID>` model identifier.
func SplitModelID(model string) (pluginID, rawModel string, ok bool) {
	h, r, found := strings.Cut(strings.TrimSpace(model), "/")
	if !found || !pluginIDPattern.MatchString(h) || strings.TrimSpace(r) == "" {
		return "", "", false
	}
	return h, strings.TrimSpace(r), true
}

// ResolveModelExecution resolves the trusted binary, argv, isolated environment,
// and raw model ID for a namespaced `<pluginID>/<rawModelID>` model (or the
// default ready plugin when model is empty or `"acp-default"`).
func (m *Manager) ResolveModelExecution(model string, baseEnv map[string]string) (Execution, bool) {
	if m == nil {
		return Execution{}, false
	}
	m.cacheMu.Lock()
	activeSnapshot := m.active
	m.cacheMu.Unlock()

	trimmed := strings.TrimSpace(model)
	var chosen resolvedPlugin
	var rawModel string
	if trimmed == "" || trimmed == "acp-default" {
		ids := make([]string, 0, len(activeSnapshot))
		for id := range activeSnapshot {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		found := false
		for _, id := range ids {
			item := activeSnapshot[id]
			if item.enabled && item.installed && item.diagnostic.Status == "ready" && len(item.diagnostic.Models) > 0 {
				chosen = item
				_, rawModel, _ = SplitModelID(item.diagnostic.Models[0].ID)
				for _, dm := range item.diagnostic.Models {
					if dm.IsDefault != nil && *dm.IsDefault {
						_, rawModel, _ = SplitModelID(dm.ID)
						break
					}
				}
				found = true
				break
			}
		}
		if !found {
			return Execution{}, false
		}
	} else {
		pluginID, parsedModel, ok := SplitModelID(trimmed)
		if !ok {
			return Execution{}, false
		}
		item, exists := activeSnapshot[pluginID]
		if !exists || !item.enabled || !item.installed || item.executablePath == "" || item.diagnostic.Status != "ready" ||
			!slices.ContainsFunc(item.diagnostic.Models, func(m wire.RuntimeModel) bool { return m.ID == trimmed }) {
			return Execution{}, false
		}
		chosen = item
		rawModel = parsedModel
	}

	env := augmentPluginRuntimeEnv(baseEnv)
	for k, v := range chosen.env {
		if !IsForbiddenEnvKey(k) && v != "" {
			env[k] = v
		}
	}
	return Execution{
		PluginID:       chosen.spec.ID,
		PluginName:     chosen.spec.Name,
		ExecutablePath: chosen.executablePath,
		EntryPath:      chosen.entryPath,
		LaunchArgs:     slices.Clone(chosen.spec.Args),
		Environment:    env,
		RawModel:       rawModel,
	}, true
}

func applyProbeToDiagnostic(diag *wire.PluginDiagnostic, spec Spec, probed cachedProbe) {
	diag.Version = probed.version
	diag.Status = probed.status
	if probed.errCode != "" && probed.errMsg != "" {
		diag.Error = &wire.PluginDiagnosticError{
			Code:    probed.errCode,
			Message: clipString(probed.errMsg, 240),
		}
	}
	if probed.status != "ready" {
		diag.Models = []wire.RuntimeModel{}
		return
	}
	cappedModels := probed.models
	if len(cappedModels) > 100 {
		cappedModels = cappedModels[:100]
	}
	models := make([]wire.RuntimeModel, 0, len(cappedModels))
	for _, rm := range cappedModels {
		var winPtr *uint64
		if rm.ContextWindow > 0 {
			w := uint64(rm.ContextWindow)
			winPtr = &w
		}
		var defPtr *bool
		if rm.IsDefault {
			d := true
			defPtr = &d
		}
		efforts := rm.AllowedReasoningEffort
		if efforts == nil {
			efforts = []string{}
		}
		models = append(models, wire.RuntimeModel{
			ID:                     spec.ID + "/" + rm.ID,
			Label:                  spec.Name + " · " + rm.Label,
			AllowedReasoningEffort: efforts,
			DefaultReasoningEffort: rm.DefaultReasoningEffort,
			ContextWindow:          winPtr,
			Link:                   "api",
			IsDefault:              defPtr,
		})
	}
	diag.Models = models
}

func (m *Manager) runProbe(ctx context.Context, spec Spec, execPath string, env map[string]string) cachedProbe {
	version := probeExecutableVersion(ctx, execPath, env)

	probeCtx, cancel := context.WithTimeout(ctx, m.probeTimeout)
	defer cancel()
	inv := native.NewInvocation(execPath, nil).WithEnvironment(env)
	probe, err := native.ProbeACPCatalog(probeCtx, inv, native.ACPProbeOptions{
		ProviderID:  spec.ID,
		DisplayName: spec.Name,
		Args:        spec.Args,
		TempBase:    m.tempBase,
	})
	if err != nil {
		msg := fmt.Sprintf("%s ACP handshake failed", spec.Name)
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(probeCtx.Err(), context.DeadlineExceeded) {
			msg = fmt.Sprintf("%s ACP probe timed out", spec.Name)
		}
		slog.Warn("local_plugin.probe_failed", "plugin_id", spec.ID, "error", redact.Text(err.Error()))
		return cachedProbe{
			version: version,
			status:  "error",
			errCode: "RUNTIME_DIAGNOSTIC_FAILED",
			errMsg:  msg,
		}
	}
	if probe.AuthenticationRequired {
		return cachedProbe{
			version: version,
			status:  "authentication_required",
			errCode: "RUNTIME_AUTHENTICATION_REQUIRED",
			errMsg:  fmt.Sprintf("Sign in or configure an API key for %s", spec.Name),
		}
	}
	if len(probe.Models.Models) == 0 {
		return cachedProbe{
			version: version,
			status:  "authentication_required",
			errCode: "RUNTIME_AUTHENTICATION_REQUIRED",
			errMsg:  fmt.Sprintf("%s returned no authorized models; check your API key", spec.Name),
		}
	}
	models := make([]provider.RuntimeModel, 0, len(probe.Models.Models))
	for _, m := range probe.Models.Models {
		var allowed []string
		var defEffort string
		if m.Effort != nil {
			for _, opt := range m.Effort.Options {
				if opt.Value != "" && !slices.Contains(allowed, opt.Value) {
					allowed = append(allowed, opt.Value)
				}
			}
			defEffort = m.Effort.Default
		}
		label := strings.TrimSpace(m.Label)
		if label == "" {
			label = m.ID
		}
		models = append(models, provider.RuntimeModel{
			ID:                     m.ID,
			Label:                  label,
			AllowedReasoningEffort: allowed,
			DefaultReasoningEffort: defEffort,
			ContextWindow:          m.ContextWindow,
			Link:                   "api",
			IsDefault:              m.Default,
		})
	}
	return cachedProbe{
		version: version,
		status:  "ready",
		models:  models,
	}
}

func probeExecutableVersion(parent context.Context, execPath string, env map[string]string) string {
	ctx, cancel := context.WithTimeout(parent, defaultVersionTimeout)
	defer cancel()
	inv := native.NewInvocation(execPath, nil).WithEnvironment(env)
	cmd := exec.CommandContext(ctx, inv.Program, inv.Args("--version")...)
	cmd.Env = inv.Env
	var out bytes.Buffer
	cmd.Stdout = &out
	process.Prepare(cmd)
	if err := cmd.Run(); err != nil {
		return ""
	}
	line, _, _ := strings.Cut(strings.TrimSpace(out.String()), "\n")
	return clipString(strings.TrimSpace(redact.Text(line)), 120)
}
