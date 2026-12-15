// Package plugins manages local runtimes, MCP connectors and Skills
// (owner-only manifests in
// `~/.linger/plugins/`) and persists owner-configured business credentials
// in `<state_directory>/local-plugins.json` via `privatefs`. Executable
// commands and arguments never arrive over the network.
package plugins

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/browser"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/netguard"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	storeSchema           = "linger.local-plugins/v1"
	storeFileName         = "local-plugins.json"
	maxManifestBytes      = 64 * 1024
	maxIconSVGBytes       = 16 * 1024
	maxStoreBytes         = 256 * 1024
	maxEnvValueBytes      = 4096
	defaultProbeTimeout   = 15 * time.Second
	defaultVersionTimeout = 3 * time.Second

	// LocalPolicyPluginID is the synthetic target used to toggle AllowUnverified
	// without addressing a single installed plugin.
	LocalPolicyPluginID = "local-policy"
)

// Structured refusal codes returned by Manager.Configure.
const (
	CodeNotFound      = "LOCAL_PLUGIN_NOT_FOUND"
	CodeInvalidConfig = "LOCAL_PLUGIN_INVALID_CONFIG"
	CodeAuthFailed    = "LOCAL_PLUGIN_AUTH_FAILED"
	CodeProbeFailed   = "LOCAL_PLUGIN_PROBE_FAILED"
)

// PluginError is a structured refusal from a local plugin configuration call.
type PluginError struct {
	Code      string
	Message   string
	Retryable bool
}

func (e *PluginError) Error() string { return e.Message }

// ConfigureInput carries an owner's data-only update for one plugin.
type ConfigureInput struct {
	AuthorizeConnector  string
	DisconnectConnector string
	Fingerprint         string
	PluginID            string
	Enabled             *bool
	AllowUnverified     *bool
	Uninstall           bool
	EnvEntries          []wire.PluginEnvEntry
	ClearEnvKeys        []string
}

type storedState struct {
	sealed          bool
	Schema          string                       `json:"schema"`
	AllowUnverified bool                         `json:"allow_unverified,omitempty"`
	Plugins         map[string]storedPluginEntry `json:"plugins"`
}

type storedPluginEntry struct {
	OAuth       map[string]oauthGrant `json:"oauth,omitempty"`
	Fingerprint string                `json:"fingerprint,omitempty"`
	Enabled     *bool                 `json:"enabled,omitempty"`
	Env         map[string]string     `json:"env,omitempty"`
}

// Options configures a local plugin Manager.
type Options struct {
	ComputerID       string
	DisableACP       bool
	StateDirectory   string
	PluginsDirectory string
	TempBase         string
	Environment      func() map[string]string
	ProbeTimeout     time.Duration
	OnChanged        func(context.Context)
}

// Manager discovers locally trusted ACP 1.0 plugins, persists owner-supplied
// business keys via `privatefs`, and resolves per-model execution profiles.
type Manager struct {
	computerID   string
	oauthClient  *http.Client
	openBrowser  func(string) error
	disableACP   bool
	stateDir     string
	pluginsDir   string
	tempBase     string
	baseEnvFn    func() map[string]string
	probeTimeout time.Duration
	onChanged    func(context.Context)

	writeMu            sync.Mutex
	authorizations     map[connectorKey]*browserAuthorization
	mutationSeq        uint64
	skillIndex         atomic.Pointer[provider.PluginSkills]
	activeSkillDigests map[string]string
	cacheMu            sync.Mutex
	stdioGeneration    uint64
	cache              map[probeCacheKey]cachedProbe
	connectorCache     map[connectorProbeKey]cachedConnectorProbe
	active             map[string]resolvedPlugin
}

type resolvedPlugin struct {
	grant          uint64
	spec           Spec
	enabled        bool
	installed      bool
	executablePath string
	entryPath      string
	env            map[string]string
	connectors     []resolvedConnector
	diagnostic     wire.PluginDiagnostic
}

// NewManager constructs a local plugin Manager rooted at opts.StateDirectory.
func NewManager(opts Options) *Manager {
	timeout := opts.ProbeTimeout
	if timeout <= 0 {
		timeout = defaultProbeTimeout
	}
	pluginsDir := strings.TrimSpace(opts.PluginsDirectory)
	if pluginsDir == "" && opts.Environment != nil {
		env := opts.Environment()
		home := strings.TrimSpace(env["HOME"])
		if home == "" {
			home = strings.TrimSpace(env["USERPROFILE"])
		}
		if filepath.IsAbs(home) {
			pluginsDir = filepath.Join(home, ".linger", "plugins")
		}
	}
	m := &Manager{
		computerID:         opts.ComputerID,
		oauthClient:        netguard.NewPublicHTTPClient(defaultConnectorTimeout),
		disableACP:         opts.DisableACP,
		stateDir:           strings.TrimSpace(opts.StateDirectory),
		pluginsDir:         pluginsDir,
		tempBase:           strings.TrimSpace(opts.TempBase),
		baseEnvFn:          opts.Environment,
		probeTimeout:       timeout,
		onChanged:          opts.OnChanged,
		activeSkillDigests: map[string]string{},
		cache:              map[probeCacheKey]cachedProbe{},
		connectorCache:     map[connectorProbeKey]cachedConnectorProbe{},
		active:             map[string]resolvedPlugin{},
		authorizations:     make(map[connectorKey]*browserAuthorization),
	}
	m.openBrowser = func(target string) error { return browser.Open(target, runtime.GOOS, m.baseEnvironment()) }
	return m
}

func (m *Manager) storePath() string {
	if m.stateDir == "" {
		return ""
	}
	return filepath.Join(m.stateDir, storeFileName)
}

// The caller holds writeMu. Unreadable state cannot authorize existing bindings.
func (m *Manager) loadGrants() (storedState, error) {
	state, err := m.readStore()
	if err != nil {
		m.publish(map[string]resolvedPlugin{}, false)
	}
	return state, err
}

func (m *Manager) readStore() (storedState, error) {
	data, err := privatefs.ReadFile(m.storePath(), 2*maxStoreBytes)
	if errors.Is(err, os.ErrNotExist) || m.storePath() == "" {
		return storedState{Schema: storeSchema, Plugins: map[string]storedPluginEntry{}}, nil
	}
	if err == nil {
		if state, decodeErr := m.decodeStore(data); decodeErr == nil {
			return state, nil
		}
	}
	return storedState{}, &PluginError{Code: CodeProbeFailed, Message: "Cannot read local plugin settings. Check the system credential store and the settings file."}
}

func (m *Manager) writeStore(state storedState) error {
	path := m.storePath()
	if path == "" {
		return &PluginError{Code: CodeProbeFailed, Message: "Computer state directory is not configured."}
	}
	state.Schema = storeSchema
	if state.Plugins == nil {
		state.Plugins = map[string]storedPluginEntry{}
	}
	encoded, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	if len(encoded) > maxStoreBytes {
		return &PluginError{Code: CodeInvalidConfig, Message: "Local plugin settings exceed the size limit."}
	}
	protect := state.hasCredentials()
	if protect {
		aead, keyErr := m.storeCipher(true)
		if keyErr != nil {
			return &PluginError{Code: CodeProbeFailed, Message: "Set up or unlock the system credential store before saving plugin settings."}
		}
		encoded, err = json.Marshal(sealedStore{Schema: sealedSchema, Ciphertext: aead.Seal(nil, nil, encoded, []byte(sealedSchema))})
		if err != nil {
			return err
		}
	}
	if err := privatefs.WriteFile(path, encoded, false); err != nil {
		return err
	}
	if state.sealed && !protect {
		m.forgetWrappingKey()
	}
	return nil
}

func (m *Manager) lookupSpecForConfigure(pluginID string) *Spec {
	if specs := loadLocalManifests(m.pluginsDir, pluginID); len(specs) > 0 {
		return &specs[0]
	}
	return nil
}

func (m *Manager) baseEnvironment() map[string]string {
	if m.baseEnvFn != nil {
		if env := m.baseEnvFn(); env != nil {
			return maps.Clone(env)
		}
	}
	out := map[string]string{}
	for _, entry := range os.Environ() {
		if k, v, ok := strings.Cut(entry, "="); ok {
			out[k] = v
		}
	}
	return out
}

func (m *Manager) unlockAndNotify(ctx context.Context, start uint64) {
	changed := start != m.mutationSeq
	m.writeMu.Unlock()
	if changed && m.onChanged != nil {
		m.onChanged(ctx)
	}
}

// Configure applies one owner action to the reviewed plugin and returns its
// redacted diagnostic. Browser authorization completes asynchronously.
func (m *Manager) Configure(ctx context.Context, input ConfigureInput) (wire.PluginDiagnostic, error) {
	m.writeMu.Lock()
	defer m.unlockAndNotify(ctx, m.mutationSeq)

	pluginID := strings.TrimSpace(input.PluginID)
	if !pluginIDPattern.MatchString(pluginID) {
		return wire.PluginDiagnostic{}, &PluginError{Code: CodeInvalidConfig, Message: "Plugin ID is invalid."}
	}

	state, err := m.loadGrants()
	if err != nil {
		return wire.PluginDiagnostic{}, err
	}

	authAction := input.AuthorizeConnector != "" || input.DisconnectConnector != ""
	settingsChange := input.Enabled != nil || input.AllowUnverified != nil || input.Uninstall || len(input.EnvEntries)+len(input.ClearEnvKeys) != 0
	if authAction && (settingsChange || pluginID == LocalPolicyPluginID || input.AuthorizeConnector != "" && input.DisconnectConnector != "") {
		return wire.PluginDiagnostic{}, &PluginError{Code: CodeInvalidConfig, Message: "Connect or disconnect one connector without changing settings."}
	}
	if pluginID == LocalPolicyPluginID {
		if input.AllowUnverified == nil || input.Enabled != nil || input.Uninstall || len(input.EnvEntries) > 0 || len(input.ClearEnvKeys) > 0 {
			return wire.PluginDiagnostic{}, &PluginError{Code: CodeInvalidConfig, Message: "Local plugin policy only accepts allow_unverified."}
		}
		wasAllowed := state.AllowUnverified
		state.AllowUnverified = *input.AllowUnverified
		if err := m.writeStore(state); err != nil {
			return wire.PluginDiagnostic{}, &PluginError{Code: CodeProbeFailed, Message: "Could not save local plugin policy on this Computer."}
		}
		if wasAllowed != state.AllowUnverified {
			next := maps.Clone(m.active)
			if !state.AllowUnverified {
				for id, item := range next {
					item.executablePath = ""
					item.diagnostic.Models = nil
					item.connectors = slices.Clone(item.connectors)
					for i, conn := range item.connectors {
						if conn.spec.Transport == "stdio" {
							item.connectors[i].status = "error"
						}
					}
					next[id] = item
				}
			}
			m.publish(next, state.AllowUnverified)
		}
		allowVal := state.AllowUnverified
		return wire.PluginDiagnostic{
			ID:                LocalPolicyPluginID,
			Name:              "Local plugin execution",
			Source:            "local",
			Enabled:           allowVal,
			Installed:         true,
			Status:            "ready",
			AllowUnverified:   &allowVal,
			AllowedEnv:        []wire.PluginEnvKeySpec{},
			ConfiguredEnvKeys: []string{},
			Models:            []wire.RuntimeModel{},
		}, nil
	}

	target := m.lookupSpecForConfigure(pluginID)
	active, present := m.active[pluginID]
	if present && (target == nil || active.spec.fingerprint != target.fingerprint) {
		m.revokePlugin(pluginID, state.AllowUnverified)
	}
	if err := ctx.Err(); err != nil {
		return wire.PluginDiagnostic{}, err
	}
	if target == nil {
		return wire.PluginDiagnostic{}, &PluginError{Code: CodeNotFound, Message: fmt.Sprintf("local plugin %q is not registered on this Computer.", pluginID)}
	}

	refreshOnly := !settingsChange && !authAction
	if !refreshOnly && input.Fingerprint != target.fingerprint {
		return wire.PluginDiagnostic{}, &PluginError{Code: CodeInvalidConfig, Message: "Plugin contents changed. Refresh and review the installed version."}
	}
	if input.AllowUnverified != nil && pluginID != LocalPolicyPluginID {
		return wire.PluginDiagnostic{}, &PluginError{Code: CodeInvalidConfig, Message: "Change computer policy separately."}
	}
	if authAction {
		entry := state.Plugins[pluginID]
		if !present || active.spec.fingerprint != target.fingerprint || entry.Fingerprint != target.fingerprint || entry.Enabled == nil || !*entry.Enabled {
			return wire.PluginDiagnostic{}, &PluginError{Code: CodeInvalidConfig, Message: "Enable the current plugin version before signing in."}
		}
		if input.DisconnectConnector == "" {
			return m.authorizeConnector(active, input.AuthorizeConnector, state.AllowUnverified)
		}
		id := input.DisconnectConnector
		key := connectorKey{pluginID, id}
		if _, exists := entry.OAuth[id]; !exists && (m.authorizations[key] == nil || !m.authorizations[key].http) {
			return wire.PluginDiagnostic{}, &PluginError{Code: CodeInvalidConfig, Message: "No local OAuth grant for this connector."}
		}
		if job := m.authorizations[key]; job != nil {
			job.cancel()
			delete(m.authorizations, key)
			m.mutationSeq++
		}
		delete(entry.OAuth, id)
	}
	if input.Uninstall {
		if input.Enabled != nil || len(input.EnvEntries) > 0 || len(input.ClearEnvKeys) > 0 {
			return wire.PluginDiagnostic{}, &PluginError{Code: CodeInvalidConfig, Message: "Uninstall cannot be combined with credential or enable updates."}
		}
		if err := m.preserveConnectorData(*target); err != nil {
			return wire.PluginDiagnostic{}, &PluginError{Code: CodeProbeFailed, Message: "Could not preserve connector data. The plugin is still installed.", Retryable: true}
		}
		delete(state.Plugins, pluginID)
		if err := m.writeStore(state); err != nil {
			return wire.PluginDiagnostic{}, &PluginError{Code: CodeProbeFailed, Message: "Could not update local plugin store on this Computer."}
		}
		m.revokePlugin(pluginID, state.AllowUnverified)
		var removeErr error
		if target.sourcePath != "" {
			removeErr = os.RemoveAll(target.sourcePath)
		}
		allowVal := state.AllowUnverified
		if removeErr != nil || m.lookupSpecForConfigure(pluginID) != nil {
			return wire.PluginDiagnostic{}, &PluginError{Code: CodeProbeFailed, Message: "Plugin files remain on this Computer. Retry uninstall.", Retryable: true}
		}
		uninstalled := true
		return wire.PluginDiagnostic{
			ID:                target.ID,
			Fingerprint:       target.fingerprint,
			Name:              target.Name,
			PluginVersion:     target.PluginVersion,
			IconSvg:           target.IconSVG,
			Description:       target.Description,
			Source:            "local",
			Enabled:           false,
			Installed:         false,
			Uninstalled:       &uninstalled,
			AllowUnverified:   &allowVal,
			Status:            "not_installed",
			AllowedEnv:        []wire.PluginEnvKeySpec{},
			ConfiguredEnvKeys: []string{},
			Models:            []wire.RuntimeModel{},
		}, nil
	}

	allowedByKey := make(map[string]EnvKeySpec, len(target.AllowedEnv))
	for _, item := range target.AllowedEnv {
		allowedByKey[item.Key] = item
	}
	for _, entry := range input.EnvEntries {
		key := strings.TrimSpace(entry.Key)
		if IsForbiddenEnvKey(key) {
			return wire.PluginDiagnostic{}, &PluginError{Code: CodeInvalidConfig, Message: fmt.Sprintf("Environment variable %q is forbidden.", key)}
		}
		if _, ok := allowedByKey[key]; !ok {
			return wire.PluginDiagnostic{}, &PluginError{Code: CodeInvalidConfig, Message: fmt.Sprintf("Environment variable %q is not allowlisted for %s.", key, target.Name)}
		}
	}
	for _, rawKey := range input.ClearEnvKeys {
		key := strings.TrimSpace(rawKey)
		if IsForbiddenEnvKey(key) {
			return wire.PluginDiagnostic{}, &PluginError{Code: CodeInvalidConfig, Message: fmt.Sprintf("Environment variable %q is forbidden.", key)}
		}
		if _, ok := allowedByKey[key]; !ok {
			return wire.PluginDiagnostic{}, &PluginError{Code: CodeInvalidConfig, Message: fmt.Sprintf("Environment variable %q is not allowlisted for %s.", key, target.Name)}
		}
	}

	existing := state.Plugins[pluginID]
	if existing.Fingerprint != target.fingerprint {
		existing = storedPluginEntry{}
	}
	nextEnv := maps.Clone(existing.Env)
	if nextEnv == nil {
		nextEnv = map[string]string{}
	}
	for _, rawKey := range input.ClearEnvKeys {
		delete(nextEnv, strings.TrimSpace(rawKey))
	}
	for _, entry := range input.EnvEntries {
		key := strings.TrimSpace(entry.Key)
		spec := allowedByKey[key]
		cleaned, err := validateEnvValue(spec, entry.Value)
		if err != nil {
			return wire.PluginDiagnostic{}, err
		}
		if cleaned == "" {
			delete(nextEnv, key)
			continue
		}
		nextEnv[key] = cleaned
	}

	enabled := false
	if existing.Enabled != nil {
		enabled = *existing.Enabled
	}
	if input.Enabled != nil {
		enabled = *input.Enabled
	}
	candidate := storedPluginEntry{
		Fingerprint: target.fingerprint,
		Enabled:     &enabled,
		Env:         nextEnv,
		OAuth:       existing.OAuth,
	}

	if enabled {
		m.refreshExpired(ctx, state, *target)
	}
	baseEnv := m.baseEnvironment()
	m.invalidateCacheForPlugin(pluginID)
	resolved := m.evaluatePlugin(ctx, *target, candidate, state.AllowUnverified, baseEnv, true)
	// A runtime-only grant is useful only after a successful probe. A
	// composite package can still supply tools or Skills independently.
	if !refreshOnly && enabled && target.Command != "" && len(target.Connectors) == 0 && len(target.Skills) == 0 {
		if resolved.diagnostic.Status == "authentication_required" {
			return wire.PluginDiagnostic{}, &PluginError{
				Code:    CodeAuthFailed,
				Message: fmt.Sprintf("%s rejected the configured credentials or returned no authorized models.", target.Name),
			}
		}
		if resolved.diagnostic.Status != "ready" {
			msg := fmt.Sprintf("%s could not be verified on this Computer.", target.Name)
			if resolved.diagnostic.Error != nil && resolved.diagnostic.Error.Message != "" {
				msg = resolved.diagnostic.Error.Message
			}
			return wire.PluginDiagnostic{}, &PluginError{Code: CodeProbeFailed, Message: msg, Retryable: true}
		}
	}

	if ctx.Err() != nil {
		return wire.PluginDiagnostic{}, ctx.Err()
	}
	if !refreshOnly {
		state.Plugins[pluginID] = candidate
		if err := m.writeStore(state); err != nil {
			var diagnostic *PluginError
			if errors.As(err, &diagnostic) {
				return wire.PluginDiagnostic{}, diagnostic
			}
			return wire.PluginDiagnostic{}, &PluginError{Code: CodeProbeFailed, Message: "Could not save local plugin configuration on this Computer."}
		}
	}
	next := maps.Clone(m.active)
	next[pluginID] = resolved
	mounted := m.publish(next, state.AllowUnverified)
	resolved = next[pluginID]
	resolved.diagnostic.Skills = wirePluginSkills(mounted[pluginID])

	return resolved.diagnostic, nil
}

func (m *Manager) invalidateCacheForPlugin(pluginID string) {
	m.cacheMu.Lock()
	for k := range m.cache {
		if k.pluginID == pluginID {
			delete(m.cache, k)
		}
	}
	for k := range m.connectorCache {
		if k.pluginID == pluginID {
			delete(m.connectorCache, k)
		}
	}
	m.cacheMu.Unlock()
}

func clipString(s string, limit int) string {
	if len(s) <= limit {
		return s
	}
	return strings.TrimSpace(s[:limit])
}
