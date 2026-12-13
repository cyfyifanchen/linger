// Package plugins manages local runtimes, MCP connectors and Skills
// (built-in curated specs such as `dsh` plus owner-only local manifests in
// `~/.linger/plugins/`) and persists owner-configured business credentials
// in `<state_directory>/local-plugins.json` via `privatefs`. Executable
// commands and arguments never arrive over the network.
package plugins

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"gopkg.in/yaml.v3"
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

// DeepSeekIconSVG is the sanitized brand icon for the curated DeepSeek Harness.
const DeepSeekIconSVG = `<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><title>DeepSeek</title><path d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z" fill="#4D6BFE"/></svg>`

// Structured refusal codes returned by Manager.Configure.
const (
	CodeNotFound      = "LOCAL_PLUGIN_NOT_FOUND"
	CodeInvalidConfig = "LOCAL_PLUGIN_INVALID_CONFIG"
	CodeAuthFailed    = "LOCAL_PLUGIN_AUTH_FAILED"
	CodeProbeFailed   = "LOCAL_PLUGIN_PROBE_FAILED"
)

var (
	pluginIDPattern   = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)
	envKeyPattern     = regexp.MustCompile(`^[A-Z][A-Z0-9_]{0,63}$`)
	npmPackagePattern = regexp.MustCompile(`^(?:@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*(?:@[a-zA-Z0-9.+_-]{1,64})?$`)
	reservedIDs       = map[string]bool{
		"codex":             true,
		"claude":            true,
		"pi":                true,
		"antigravity":       true,
		"acp":               true,
		LocalPolicyPluginID: true,
	}
	allowedSVGTags = map[string]bool{
		"svg":            true,
		"title":          true,
		"desc":           true,
		"path":           true,
		"g":              true,
		"circle":         true,
		"rect":           true,
		"line":           true,
		"polyline":       true,
		"polygon":        true,
		"ellipse":        true,
		"defs":           true,
		"lineargradient": true,
		"radialgradient": true,
		"stop":           true,
		"clippath":       true,
		"mask":           true,
		"symbol":         true,
		"use":            true,
	}
	forbiddenExactEnvKeys = map[string]bool{
		"PATH":                   true,
		"HOME":                   true,
		"USERPROFILE":            true,
		"SHELL":                  true,
		"COMSPEC":                true,
		"PWD":                    true,
		"TMPDIR":                 true,
		"TMP":                    true,
		"TEMP":                   true,
		"NODE_OPTIONS":           true,
		"NODE_PATH":              true,
		"NODE_EXTRA_CA_CERTS":    true,
		"NODE_REDIRECT_WARNINGS": true,
		"PYTHONPATH":             true,
		"PYTHONHOME":             true,
		"PYTHONSTARTUP":          true,
		"PERL5OPT":               true,
		"RUBYOPT":                true,
		"BASH_ENV":               true,
		"ENV":                    true,
		"ZDOTDIR":                true,
		"IFS":                    true,
		"CDPATH":                 true,
		"SSL_CERT_FILE":          true,
		"SSL_CERT_DIR":           true,
		"CURL_CA_BUNDLE":         true,
		"REQUESTS_CA_BUNDLE":     true,
		"GIT_SSH":                true,
		"GIT_SSH_COMMAND":        true,
		"GIT_EXEC_PATH":          true,
		"SERVICE_TOKEN":          true,
	}
	forbiddenEnvPrefixes = []string{
		"LD_",
		"DYLD_",
		"LINGER_",
		"TEAMHUB_",
		"RUNNER_GATEWAY_",
		"MIRROR_",
		"ELECTRON_",
		"UV_",
		"NPM_CONFIG_",
	}
)

// PluginError is a structured refusal from a local plugin configuration call.
type PluginError struct {
	Code      string
	Message   string
	Retryable bool
}

func (e *PluginError) Error() string { return e.Message }

// EnvKeySpec describes one allowlisted business environment variable declared
// by a trusted local plugin definition.
type EnvKeySpec struct {
	Key         string `json:"key" yaml:"key"`
	Label       string `json:"label" yaml:"label"`
	Secret      bool   `json:"secret" yaml:"secret"`
	Required    bool   `json:"required,omitempty" yaml:"required,omitempty"`
	Placeholder string `json:"placeholder,omitempty" yaml:"placeholder,omitempty"`
}

// RuntimeManifestSpec allows an optional nested `runtime:` block in plugin manifests.
type RuntimeManifestSpec struct {
	Command     string   `json:"command,omitempty" yaml:"command,omitempty"`
	Args        []string `json:"args,omitempty" yaml:"args,omitempty"`
	NPMPackage  string   `json:"npm_package,omitempty" yaml:"npm_package,omitempty"`
	InstallHint string   `json:"install_hint,omitempty" yaml:"install_hint,omitempty"`
}

// Spec is a locally trusted plugin definition providing an ACP 1.0 runtime,
// MCP connectors, and/or Agent Skills.
type Spec struct {
	fingerprint   string
	sourcePath    string
	ID            string               `json:"id" yaml:"id"`
	Name          string               `json:"name" yaml:"name"`
	PluginVersion string               `json:"plugin_version,omitempty" yaml:"plugin_version,omitempty"`
	IconSVG       string               `json:"icon_svg,omitempty" yaml:"icon_svg,omitempty"`
	Description   string               `json:"description,omitempty" yaml:"description,omitempty"`
	Source        string               `json:"-" yaml:"-"`
	Command       string               `json:"command,omitempty" yaml:"command,omitempty"`
	Args          []string             `json:"args,omitempty" yaml:"args,omitempty"`
	NPMPackage    string               `json:"npm_package,omitempty" yaml:"npm_package,omitempty"`
	InstallHint   string               `json:"install_hint,omitempty" yaml:"install_hint,omitempty"`
	Runtime       *RuntimeManifestSpec `json:"runtime,omitempty" yaml:"runtime,omitempty"`
	Connectors    []ConnectorSpec      `json:"connectors,omitempty" yaml:"connectors,omitempty"`
	Skills        []SkillSpec          `json:"-" yaml:"-"`
	DocsURL       string               `json:"docs_url,omitempty" yaml:"docs_url,omitempty"`

	AllowedEnv         []EnvKeySpec                     `json:"allowed_env,omitempty" yaml:"allowed_env,omitempty"`
	HasLocalCredential func(env map[string]string) bool `json:"-" yaml:"-"`
}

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

// ConfigureInput carries an owner's data-only update for one plugin.
type ConfigureInput struct {
	Fingerprint     string
	PluginID        string
	Enabled         *bool
	AllowUnverified *bool
	Uninstall       bool
	EnvEntries      []wire.PluginEnvEntry
	ClearEnvKeys    []string
}

type storedState struct {
	sealed          bool
	Schema          string                       `json:"schema"`
	AllowUnverified bool                         `json:"allow_unverified,omitempty"`
	Plugins         map[string]storedPluginEntry `json:"plugins"`
}

type storedPluginEntry struct {
	Fingerprint string            `json:"fingerprint,omitempty"`
	Enabled     *bool             `json:"enabled,omitempty"`
	Env         map[string]string `json:"env,omitempty"`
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

// Options configures a local plugin Manager.
type Options struct {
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
	disableACP   bool
	stateDir     string
	pluginsDir   string
	tempBase     string
	baseEnvFn    func() map[string]string
	probeTimeout time.Duration
	onChanged    func(context.Context)

	writeMu            sync.Mutex
	mutationSeq        atomic.Uint64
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
	return &Manager{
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
	}
}

// IsForbiddenEnvKey reports whether key is malformed or reserved by the OS,
// runtime loader, or Linger control plane.
func IsForbiddenEnvKey(key string) bool {
	if !envKeyPattern.MatchString(key) {
		return true
	}
	if forbiddenExactEnvKeys[key] {
		return true
	}
	for _, prefix := range forbiddenEnvPrefixes {
		if strings.HasPrefix(key, prefix) {
			return true
		}
	}
	return false
}

// BuiltinSpecs returns the curated ACP 1.0 CLI catalog compiled into the Daemon.
func BuiltinSpecs() []Spec {
	return []Spec{
		{
			ID:            "dsh",
			Name:          "DeepSeek Harness",
			PluginVersion: "0.2.2",
			IconSVG:       DeepSeekIconSVG,
			Description:   "DeepSeek coding agent plugin (dsh) over Agent Client Protocol.",
			Source:        "builtin",
			Command:       "dsh",
			Args:          []string{"--profile", "acp"},
			NPMPackage:    "@deepseek-ai/dsh",
			InstallHint:   "npm install -g @deepseek-ai/dsh",
			DocsURL:       "https://platform.deepseek.com/api_keys",

			AllowedEnv: []EnvKeySpec{
				{
					Key:         "DEEPSEEK_API_KEY",
					Label:       "DeepSeek API key",
					Secret:      true,
					Required:    true,
					Placeholder: "sk-...",
				},
				{
					Key:         "DEEPSEEK_BASE_URL",
					Label:       "Custom base URL",
					Secret:      false,
					Required:    false,
					Placeholder: "https://api.deepseek.com",
				},
			},
			HasLocalCredential: dshHasLocalCredential,
		},
	}
}

// SanitizeIconSVG validates a static brand SVG icon, rejecting scripts,
// external resource references, event handlers, and XML directives.
func SanitizeIconSVG(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > maxIconSVGBytes || strings.ContainsRune(trimmed, '\x00') {
		return ""
	}
	decoder := xml.NewDecoder(strings.NewReader(trimmed))
	sawRoot := false
	depth := 0
	for {
		tok, err := decoder.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return ""
		}
		switch node := tok.(type) {
		case xml.Directive, xml.ProcInst:
			return ""
		case xml.StartElement:
			tag := strings.ToLower(node.Name.Local)
			if !allowedSVGTags[tag] {
				return ""
			}
			if depth == 0 {
				if sawRoot || tag != "svg" {
					return ""
				}
				sawRoot = true
			}
			depth++
			for _, attr := range node.Attr {
				attrName := strings.ToLower(attr.Name.Local)
				val := strings.TrimSpace(attr.Value)
				lowerVal := strings.ToLower(val)
				if strings.HasPrefix(attrName, "on") {
					return ""
				}
				if strings.Contains(lowerVal, "javascript:") ||
					strings.Contains(lowerVal, "vbscript:") ||
					strings.Contains(lowerVal, "data:") ||
					strings.Contains(lowerVal, "<script") {
					return ""
				}
				if attrName == "href" || attrName == "src" {
					if val != "" && !strings.HasPrefix(val, "#") {
						return ""
					}
				}
				if attrName == "style" {
					if strings.Contains(lowerVal, "url(") ||
						strings.Contains(lowerVal, "@import") ||
						strings.Contains(lowerVal, "expression") {
						return ""
					}
				}
			}
		case xml.EndElement:
			depth--
		}
	}
	if !sawRoot || depth != 0 {
		return ""
	}
	return trimmed
}

func dshHasLocalCredential(env map[string]string) bool {
	home := strings.TrimSpace(env["HOME"])
	if home == "" {
		home = strings.TrimSpace(env["USERPROFILE"])
	}
	if !filepath.IsAbs(home) {
		return false
	}
	info, err := os.Stat(filepath.Join(home, ".dsh", ".credentials.yaml"))
	return err == nil && info.Mode().IsRegular() && info.Size() > 0
}

func specHasConfiguredCredential(spec Spec, env map[string]string) bool {
	for _, item := range spec.AllowedEnv {
		if item.Required && strings.TrimSpace(env[item.Key]) == "" {
			return spec.HasLocalCredential != nil && spec.HasLocalCredential(env)
		}
	}
	return true
}

// LoadLocalManifests reads owner-only (`0600`) plugin manifests from dir
// (either flat `*.{yaml,yml,json}` files or `<id>/manifest.{json,yaml,yml}`
// plugin directories). Invalid, non-private, or colliding files are logged and skipped.
func LoadLocalManifests(dir string) []Spec {
	if strings.TrimSpace(dir) == "" || !filepath.IsAbs(dir) {
		return nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	builtins := map[string]Spec{}
	for _, b := range BuiltinSpecs() {
		builtins[b.ID] = b
	}
	seen := map[string]bool{}
	var out []Spec
	loadOne := func(manifestPath, iconFallbackPath, pluginSubDir string) {
		data, readErr := privatefs.ReadFile(manifestPath, maxManifestBytes)
		if readErr != nil {
			slog.Warn("local_plugin.manifest_rejected", "path", manifestPath, "reason", "not_private_or_unreadable")
			return
		}
		var spec Spec
		if err := yaml.Unmarshal(data, &spec); err != nil {
			slog.Warn("local_plugin.manifest_rejected", "path", manifestPath, "reason", "invalid_syntax")
			return
		}
		if strings.TrimSpace(spec.IconSVG) == "" && iconFallbackPath != "" {
			if iconBytes, iconErr := privatefs.ReadFile(iconFallbackPath, maxIconSVGBytes); iconErr == nil {
				spec.IconSVG = string(iconBytes)
			}
		}
		if pluginSubDir != "" {
			spec.Skills = discoverPluginSkills(pluginSubDir)
		}
		normalized, valid := normalizeLocalSpec(spec, builtins, seen)
		if !valid {
			slog.Warn("local_plugin.manifest_rejected", "path", manifestPath, "id", spec.ID, "reason", "invalid_fields")
			return
		}
		// A manifest cannot opt itself into execution or inherit a prior grant.

		normalized.sourcePath = manifestPath
		normalized.fingerprint = fmt.Sprintf("%x", sha256.Sum256(data))
		if pluginSubDir != "" {
			if filepath.Base(pluginSubDir) != normalized.ID {
				return
			}
			digest, err := digestPluginTree(pluginSubDir)
			if err != nil {
				return
			}
			normalized.sourcePath, normalized.fingerprint = pluginSubDir, digest
		}
		seen[normalized.ID] = true
		out = append(out, normalized)
	}
	for _, entry := range entries {
		if entry.IsDir() {
			if !pluginIDPattern.MatchString(entry.Name()) {
				continue
			}
			subDir := filepath.Join(dir, entry.Name())
			for _, candidate := range []string{"manifest.json", "manifest.yaml", "manifest.yml"} {
				manifestPath := filepath.Join(subDir, candidate)
				if info, statErr := os.Lstat(manifestPath); statErr == nil && info.Mode().IsRegular() {
					loadOne(manifestPath, filepath.Join(subDir, "icon.svg"), subDir)
					break
				}
			}
			continue
		}
		ext := strings.ToLower(filepath.Ext(entry.Name()))
		if ext != ".yaml" && ext != ".yml" && ext != ".json" {
			continue
		}
		loadOne(filepath.Join(dir, entry.Name()), "", "")
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func normalizeLocalSpec(spec Spec, builtins map[string]Spec, seen map[string]bool) (Spec, bool) {
	if spec.Runtime != nil && strings.TrimSpace(spec.Command) == "" {
		spec.Command = spec.Runtime.Command
		if len(spec.Args) == 0 {
			spec.Args = spec.Runtime.Args
		}
		if spec.NPMPackage == "" {
			spec.NPMPackage = spec.Runtime.NPMPackage
		}
		if spec.InstallHint == "" {
			spec.InstallHint = spec.Runtime.InstallHint
		}
	}
	spec.Runtime = nil

	spec.ID = strings.TrimSpace(spec.ID)
	spec.Name = strings.TrimSpace(spec.Name)
	spec.PluginVersion = clipString(strings.TrimSpace(spec.PluginVersion), 64)
	spec.Description = clipString(strings.TrimSpace(spec.Description), 280)
	spec.Command = strings.TrimSpace(spec.Command)
	spec.NPMPackage = strings.TrimSpace(spec.NPMPackage)
	spec.InstallHint = clipString(strings.TrimSpace(spec.InstallHint), 240)
	spec.DocsURL = clipString(strings.TrimSpace(spec.DocsURL), 512)
	if !pluginIDPattern.MatchString(spec.ID) || reservedIDs[spec.ID] || seen[spec.ID] {
		return Spec{}, false
	}
	if spec.NPMPackage != "" && !npmPackagePattern.MatchString(spec.NPMPackage) {
		return Spec{}, false
	}
	cleanedConnectors, connOK := normalizeConnectorSpecs(spec.Connectors)
	if !connOK {
		return Spec{}, false
	}
	spec.Connectors = cleanedConnectors

	if builtin, isBuiltin := builtins[spec.ID]; isBuiltin {
		if len(spec.Skills) > 0 || len(spec.Connectors) > 0 {
			return Spec{}, false
		}
		if spec.Command != builtin.Command || !slices.Equal(spec.Args, builtin.Args) {
			return Spec{}, false
		}
		if spec.NPMPackage != "" &&
			spec.NPMPackage != builtin.NPMPackage &&
			!strings.HasPrefix(spec.NPMPackage, builtin.NPMPackage+"@") {
			return Spec{}, false
		}
		merged := builtin
		if spec.Name != "" && len(spec.Name) <= 120 {
			merged.Name = spec.Name
		}
		if spec.PluginVersion != "" {
			merged.PluginVersion = spec.PluginVersion
		}
		if sanitized := SanitizeIconSVG(spec.IconSVG); sanitized != "" {
			merged.IconSVG = sanitized
		}
		if spec.Description != "" {
			merged.Description = spec.Description
		}
		if spec.NPMPackage != "" {
			merged.NPMPackage = spec.NPMPackage
		}
		if spec.InstallHint != "" {
			merged.InstallHint = spec.InstallHint
		}
		if spec.DocsURL != "" {
			if cleanedURL, err := validateHTTPURL(spec.DocsURL); err == nil {
				merged.DocsURL = cleanedURL
			}
		}
		merged.Source = "builtin"
		return merged, true
	}
	if spec.Name == "" || len(spec.Name) > 120 {
		return Spec{}, false
	}
	if spec.Command == "" && len(spec.Skills) == 0 && len(spec.Connectors) == 0 {
		return Spec{}, false
	}
	if spec.Command != "" {
		if strings.ContainsRune(spec.Command, '\x00') {
			return Spec{}, false
		}
		// Command must be either a bare executable name (resolved on PATH) or an
		// explicit absolute path; relative paths with directory traversal are refused.
		if !filepath.IsAbs(spec.Command) && (strings.ContainsRune(spec.Command, '/') || strings.ContainsRune(spec.Command, '\\')) {
			return Spec{}, false
		}
		if len(spec.Args) > 16 {
			return Spec{}, false
		}
		for _, arg := range spec.Args {
			if strings.ContainsRune(arg, '\x00') || len(arg) > 512 {
				return Spec{}, false
			}
		}
	} else if len(spec.Args) > 0 || spec.NPMPackage != "" {
		return Spec{}, false
	}
	if len(spec.AllowedEnv) > 16 {
		return Spec{}, false
	}
	if spec.DocsURL != "" {
		if _, err := validateHTTPURL(spec.DocsURL); err != nil {
			return Spec{}, false
		}
	}
	envSeen := map[string]bool{}
	cleanedEnv := make([]EnvKeySpec, 0, len(spec.AllowedEnv))
	for _, item := range spec.AllowedEnv {
		item.Key = strings.TrimSpace(item.Key)
		item.Label = strings.TrimSpace(item.Label)
		item.Placeholder = clipString(strings.TrimSpace(item.Placeholder), 160)
		if IsForbiddenEnvKey(item.Key) || envSeen[item.Key] || item.Label == "" || len(item.Label) > 120 {
			return Spec{}, false
		}
		envSeen[item.Key] = true
		cleanedEnv = append(cleanedEnv, item)
	}
	for _, conn := range spec.Connectors {
		if conn.AuthEnv != "" && !envSeen[conn.AuthEnv] {
			return Spec{}, false
		}
	}
	spec.IconSVG = SanitizeIconSVG(spec.IconSVG)
	spec.AllowedEnv = cleanedEnv
	spec.Source = "local"
	return spec, true
}

func validateHTTPURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 2048 || strings.Contains(trimmed, "#") {
		return "", errors.New("URL is invalid")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" {
		return "", errors.New("URL must be an http or https origin/path without credentials or query parameters")
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", errors.New("URL scheme must be http or https")
	}
	return strings.TrimRight(trimmed, "/"), nil
}

func validateEnvValue(spec EnvKeySpec, raw string) (string, error) {
	if strings.ContainsRune(raw, '\x00') || len(raw) > maxEnvValueBytes {
		return "", &PluginError{Code: CodeInvalidConfig, Message: fmt.Sprintf("%s exceeds the allowed length or contains invalid characters.", spec.Key)}
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if strings.HasSuffix(spec.Key, "_URL") {
		cleaned, err := validateHTTPURL(trimmed)
		if err != nil {
			return "", &PluginError{Code: CodeInvalidConfig, Message: fmt.Sprintf("%s must be a valid http or https URL.", spec.Key)}
		}
		return cleaned, nil
	}
	return trimmed, nil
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
		m.cacheMu.Lock()
		clear(m.active)
		m.cacheMu.Unlock()
		m.mutationSeq.Add(1)
		m.syncActiveSkills(nil, false)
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

func (m *Manager) activeSpecs(state storedState) []Spec {
	localSpecs := LoadLocalManifests(m.pluginsDir)
	present := make(map[string]bool, len(localSpecs))
	for _, s := range localSpecs {
		present[s.ID] = true
	}
	var specs []Spec
	for _, b := range BuiltinSpecs() {
		if present[b.ID] {
			continue
		}
		if stored, configured := state.Plugins[b.ID]; configured && stored.Fingerprint == "" {
			specs = append(specs, b)
		}
	}
	specs = append(specs, localSpecs...)
	sort.Slice(specs, func(i, j int) bool {
		if specs[i].Source != specs[j].Source {
			return specs[i].Source == "builtin"
		}
		return specs[i].ID < specs[j].ID
	})
	return specs
}

func (m *Manager) lookupSpecForConfigure(pluginID string, state storedState) *Spec {
	for _, spec := range m.activeSpecs(state) {
		if spec.ID == pluginID {
			s := spec
			return &s
		}
	}
	for _, spec := range BuiltinSpecs() {
		if spec.ID == pluginID {
			s := spec
			return &s
		}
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
	activeSnapshot := maps.Clone(m.active)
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

// Revoke before deleting package files or returning a stale-approval error.
// The caller holds writeMu so a racing discovery cannot restore this binding.
func (m *Manager) revokePlugin(id string, allowUnverified bool) {
	m.mutationSeq.Add(1)
	m.cacheMu.Lock()
	delete(m.active, id)
	remaining := sortedActiveSlice(m.active)
	m.cacheMu.Unlock()
	m.invalidateCacheForPlugin(id)
	m.syncActiveSkills(remaining, allowUnverified)
	_ = native.StopParkedExternalACPResidents(id, "plugin_revoked")
}

func (p resolvedPlugin) sameGrant(other resolvedPlugin) bool {
	return p.spec.ID == other.spec.ID && p.enabled == other.enabled &&
		p.spec.fingerprint == other.spec.fingerprint && maps.Equal(p.env, other.env)
}

// Configure updates the persisted `enabled` flag, local trust policy,
// uninstall state, and allowlisted `env` keys for one trusted plugin on this
// Computer, probes its live ACP catalog when enabled and installed, and
// returns its redacted diagnostic view.
func (m *Manager) Configure(ctx context.Context, input ConfigureInput) (wire.PluginDiagnostic, error) {
	m.writeMu.Lock()
	locked := true
	unlock := func() {
		if locked {
			locked = false
			m.writeMu.Unlock()
		}
	}
	defer unlock()

	pluginID := strings.TrimSpace(input.PluginID)
	if !pluginIDPattern.MatchString(pluginID) {
		return wire.PluginDiagnostic{}, &PluginError{Code: CodeInvalidConfig, Message: "Plugin ID is invalid."}
	}

	state, err := m.loadGrants()
	if err != nil {
		return wire.PluginDiagnostic{}, err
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
		m.mutationSeq.Add(1)
		if wasAllowed != state.AllowUnverified {
			m.cacheMu.Lock()
			m.stdioGeneration++
			for id, item := range m.active {
				if item.spec.Source == "local" {
					if !state.AllowUnverified {
						item.executablePath = ""
						item.diagnostic.Models = nil
						for i, conn := range item.connectors {
							if conn.spec.Transport == "stdio" {
								item.connectors[i].status = "error"
							}
						}
						_ = native.StopParkedExternalACPResidents(id, "unverified_disabled")
					}
					m.active[id] = item
				}
			}
			activeSlice := sortedActiveSlice(m.active)
			m.cacheMu.Unlock()
			m.syncActiveSkills(activeSlice, state.AllowUnverified)
		}
		allowVal := state.AllowUnverified
		onChanged := m.onChanged
		unlock()
		if onChanged != nil {
			onChanged(ctx)
		}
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

	target := m.lookupSpecForConfigure(pluginID, state)
	m.cacheMu.Lock()
	active, present := m.active[pluginID]
	m.cacheMu.Unlock()
	if present && (target == nil || active.spec.fingerprint != target.fingerprint) {
		m.revokePlugin(pluginID, state.AllowUnverified)
	}
	if target == nil {
		return wire.PluginDiagnostic{}, &PluginError{Code: CodeNotFound, Message: fmt.Sprintf("local plugin %q is not registered on this Computer.", pluginID)}
	}

	refreshOnly := input.Enabled == nil && input.AllowUnverified == nil && !input.Uninstall && len(input.EnvEntries) == 0 && len(input.ClearEnvKeys) == 0
	if !refreshOnly && input.Fingerprint != target.fingerprint {
		return wire.PluginDiagnostic{}, &PluginError{Code: CodeInvalidConfig, Message: "Plugin contents changed. Refresh and review the installed version."}
	}
	if input.AllowUnverified != nil && pluginID != LocalPolicyPluginID {
		return wire.PluginDiagnostic{}, &PluginError{Code: CodeInvalidConfig, Message: "Change computer policy separately."}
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
		onChanged := m.onChanged
		unlock()
		if onChanged != nil {
			onChanged(ctx)
		}
		if removeErr != nil || m.lookupSpecForConfigure(pluginID, state) != nil && target.Source != "builtin" {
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
			Source:            target.Source,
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
	submittedCredentials := false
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
		submittedCredentials = true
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
	}

	baseEnv := m.baseEnvironment()
	m.invalidateCacheForPlugin(pluginID)
	resolved := m.evaluatePlugin(ctx, *target, candidate, state.AllowUnverified, baseEnv, true)
	if enabled && resolved.installed && submittedCredentials && len(target.Connectors) == 0 && len(target.Skills) == 0 {
		if resolved.diagnostic.Status == "authentication_required" {
			return wire.PluginDiagnostic{}, &PluginError{
				Code:    CodeAuthFailed,
				Message: fmt.Sprintf("%s rejected the configured credentials or returned no authorized models.", target.Name),
			}
		}
		if resolved.diagnostic.Status == "error" {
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
	seq := m.mutationSeq.Add(1)
	if resolved.sameGrant(active) {
		resolved.grant = active.grant
	} else {
		resolved.grant = seq
	}
	m.cacheMu.Lock()
	m.active[pluginID] = resolved
	activeSlice := sortedActiveSlice(m.active)
	m.cacheMu.Unlock()
	if resolved.grant != active.grant {
		_ = native.StopParkedExternalACPResidents(pluginID, "config_changed")
	}
	mounted := m.syncActiveSkills(activeSlice, state.AllowUnverified)
	resolved.diagnostic.Skills = wirePluginSkills(mounted[pluginID])

	onChanged := m.onChanged
	unlock()
	if onChanged != nil {
		onChanged(ctx)
	}
	return resolved.diagnostic, nil
}

// Discover evaluates all trusted ACP 1.0 plugins on this Computer and builds
// the aggregate `type: "acp"` RuntimeDiagnostic.
func (m *Manager) Discover(ctx context.Context, baseEnv map[string]string) provider.RuntimeDiagnostic {
	return m.discoverWithRetry(ctx, baseEnv, false)
}

func (m *Manager) discoverWithRetry(ctx context.Context, baseEnv map[string]string, serialized bool) provider.RuntimeDiagnostic {
	checkedAt := time.Now().UTC()
	if m == nil {
		return provider.RuntimeDiagnostic{
			Type:      "acp",
			Status:    "not_installed",
			Protocol:  "acp",
			CheckedAt: checkedAt,
			Models:    []provider.RuntimeModel{},
			Error:     &provider.DiagnosticError{Code: "RUNTIME_NOT_INSTALLED", Message: "No ACP 1.0 CLI plugin is installed"},
		}
	}
	if baseEnv == nil {
		baseEnv = m.baseEnvironment()
	}
	m.writeMu.Lock()
	startSeq := m.mutationSeq.Load()
	state, err := m.loadGrants()
	if err != nil {
		m.writeMu.Unlock()
		return provider.RuntimeDiagnostic{Type: "acp", Protocol: "acp", CheckedAt: checkedAt, Status: "error", Models: []provider.RuntimeModel{}, Error: &provider.DiagnosticError{Code: "RUNTIME_DIAGNOSTIC_FAILED", Message: err.Error()}}
	}
	// A racing owner update wins. Retry once under the same lock as Configure.
	if !serialized {
		m.writeMu.Unlock()
	}
	allowVal := state.AllowUnverified
	specs := m.activeSpecs(state)
	if len(specs) > 32 {
		specs = specs[:32]
	}

	plugins := make([]wire.PluginDiagnostic, 0, len(specs))
	aggregatedModels := make([]provider.RuntimeModel, 0)
	nextActive := make(map[string]resolvedPlugin, len(specs))

	anyReady := false
	anyAuthRequired := false
	anyError := false
	var firstError *provider.DiagnosticError
	var firstExec, firstEntry, firstVersion string
	defaultAssigned := false

	resolvedList := make([]resolvedPlugin, 0, len(specs))
	for _, spec := range specs {
		entry := state.Plugins[spec.ID]
		resolved := m.evaluatePlugin(ctx, spec, entry, state.AllowUnverified, baseEnv, false)
		nextActive[spec.ID] = resolved
		resolvedList = append(resolvedList, resolved)
		plugins = append(plugins, resolved.diagnostic)
		if m.disableACP || spec.Command == "" || !resolved.enabled || !resolved.installed {
			continue
		}
		if firstExec == "" && resolved.executablePath != "" {
			firstExec = resolved.executablePath
			firstEntry = resolved.entryPath
			firstVersion = resolved.diagnostic.Version
		}
		switch resolved.diagnostic.Status {
		case "ready":
			anyReady = true
			if resolved.executablePath != "" {
				firstExec = resolved.executablePath
				firstEntry = resolved.entryPath
				firstVersion = resolved.diagnostic.Version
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
				aggregatedModels = append(aggregatedModels, rm)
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
	if len(aggregatedModels) > 100 {
		aggregatedModels = aggregatedModels[:100]
	}
	if !defaultAssigned && len(aggregatedModels) > 0 {
		aggregatedModels[0].IsDefault = true
	}

	if !serialized {
		m.writeMu.Lock()
		if m.mutationSeq.Load() != startSeq {
			m.writeMu.Unlock()
			return m.discoverWithRetry(ctx, baseEnv, true)
		}
	}
	defer m.writeMu.Unlock()
	m.cacheMu.Lock()
	for id, item := range nextActive {
		// A rediscovery of the same grant preserves prepared connector bindings.
		prev := m.active[id]
		if prev.sameGrant(item) {
			item.grant = prev.grant
		} else {
			item.grant = m.mutationSeq.Add(1)
		}
		nextActive[id] = item
	}
	m.active = nextActive
	m.cacheMu.Unlock()
	mounted := m.syncActiveSkills(resolvedList, state.AllowUnverified)
	for i, item := range resolvedList {
		plugins[i].Skills = wirePluginSkills(mounted[item.spec.ID])
	}

	diag := provider.RuntimeDiagnostic{
		Type:            "acp",
		Protocol:        "acp",
		CheckedAt:       checkedAt,
		Version:         firstVersion,
		Models:          aggregatedModels,
		Plugins:         plugins,
		AllowUnverified: &allowVal,
		ExecutablePath:  firstExec,
		EntryPath:       firstEntry,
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
	return diag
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
	forceLive bool,
) resolvedPlugin {
	if stored.Fingerprint != spec.fingerprint {
		stored = storedPluginEntry{}
	}
	enabled := false
	if stored.Enabled != nil {
		enabled = *stored.Enabled
	}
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
	credEnv := mergedEnv
	if spec.Source == "local" {
		credEnv = filteredEnv
	}
	envDigest := spec.fingerprint + digestEnvForPlugin(spec, credEnv)
	resolvedConns := m.evaluateConnectors(ctx, spec, enabled, allowUnverified, filteredEnv, mergedEnv, envDigest, forceLive)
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
		entryPath, execPath, modUnixNs = findPluginExecutable(spec, m.pluginsDir, baseEnv)
		installed = execPath != ""
	} else if len(spec.Connectors) > 0 {
		for _, conn := range spec.Connectors {
			if conn.Transport == "stdio" {
				if _, p, _ := findCommandExecutable(conn.Command, spec.ID, m.pluginsDir, mergedEnv, spec.Source != "builtin"); p == "" {
					installed = false
					break
				}
			}
		}
	}
	allowCopy := allowUnverified

	out := resolvedPlugin{

		spec:           spec,
		enabled:        enabled,
		installed:      installed,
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
			Source:            spec.Source,
			Enabled:           enabled,
			Installed:         installed,
			AllowUnverified:   &allowCopy,
			AllowedEnv:        allowedWire,
			ConfiguredEnvKeys: configuredKeys,
			Models:            []wire.RuntimeModel{},
			Capabilities:      specCapabilities(spec),

			Connectors:  wireConns,
			InstallHint: spec.InstallHint,
			DocsURL:     spec.DocsURL,
		},
	}

	if !hasRuntime {
		if !enabled {
			out.diagnostic.Status = "not_installed"
			out.diagnostic.Error = &wire.PluginDiagnosticError{
				Code:    "RUNTIME_NOT_INSTALLED",
				Message: fmt.Sprintf("%s is disabled on this Computer", spec.Name),
			}
			return out
		}
		anyScriptSkill := false
		for _, s := range spec.Skills {
			if s.HasScripts {
				anyScriptSkill = true
				break
			}
		}
		if spec.Source == "local" && anyScriptSkill && !allowUnverified {
			out.diagnostic.Status = "error"
			out.diagnostic.Error = &wire.PluginDiagnosticError{
				Code:    "RUNTIME_DIAGNOSTIC_FAILED",
				Message: "Enable 'Allow unverified local plugins' in Settings > Plugins to run script-bearing skills.",
			}
			return out
		}
		if len(resolvedConns) > 0 {
			connReady := false
			connAuth := false
			connErr := false
			var connMsg string
			for _, rc := range resolvedConns {
				switch rc.status {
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
			case connReady && !connAuth && !connErr:
				out.diagnostic.Status = "ready"
			case connAuth:
				out.diagnostic.Status = "authentication_required"
				out.diagnostic.Error = &wire.PluginDiagnosticError{
					Code:    "RUNTIME_AUTHENTICATION_REQUIRED",
					Message: clipString(connMsg, 240),
				}
			case connErr:
				out.diagnostic.Status = "error"
				out.diagnostic.Error = &wire.PluginDiagnosticError{
					Code:    "RUNTIME_DIAGNOSTIC_FAILED",
					Message: clipString(connMsg, 240),
				}
			case connReady:
				out.diagnostic.Status = "ready"
			default:
				out.diagnostic.Status = "not_installed"
				out.diagnostic.Error = &wire.PluginDiagnosticError{
					Code:    "RUNTIME_NOT_INSTALLED",
					Message: fmt.Sprintf("%s is not installed on this Computer", spec.Name),
				}
			}
			return out
		}
		out.diagnostic.Status = "ready"
		return out
	}

	if m.disableACP || spec.Source == "local" && !allowUnverified {
		out.executablePath = ""
		out.entryPath = ""
		if !enabled {
			out.diagnostic.Status = "not_installed"
			out.diagnostic.Error = &wire.PluginDiagnosticError{
				Code:    "RUNTIME_NOT_INSTALLED",
				Message: fmt.Sprintf("%s is disabled on this Computer", spec.Name),
			}
			return out
		}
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

	if !enabled {
		out.diagnostic.Status = "not_installed"
		out.diagnostic.Error = &wire.PluginDiagnosticError{
			Code:    "RUNTIME_NOT_INSTALLED",
			Message: fmt.Sprintf("%s is disabled on this Computer", spec.Name),
		}
		return out
	}

	if !specHasConfiguredCredential(spec, credEnv) {
		out.diagnostic.Status = "authentication_required"
		out.diagnostic.Error = &wire.PluginDiagnosticError{
			Code:    "RUNTIME_AUTHENTICATION_REQUIRED",
			Message: fmt.Sprintf("Configure an API key for %s in Settings > Plugins", spec.Name),
		}
		return out
	}

	key := probeCacheKey{
		pluginID:   spec.ID,
		executable: execPath,
		modUnixNs:  modUnixNs,
		envDigest:  envDigest,
	}
	if !forceLive {
		m.cacheMu.Lock()
		cached, ok := m.cache[key]
		m.cacheMu.Unlock()
		if ok {
			applyProbeToDiagnostic(&out.diagnostic, spec, cached)
			return out
		}
	}

	probed := m.runProbe(ctx, spec, execPath, mergedEnv)
	if probed.status == "ready" || probed.status == "authentication_required" {
		m.cacheMu.Lock()
		m.cache[key] = probed
		m.cacheMu.Unlock()
	}
	applyProbeToDiagnostic(&out.diagnostic, spec, probed)
	return out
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

func sortedActiveSlice(active map[string]resolvedPlugin) []resolvedPlugin {
	out := make([]resolvedPlugin, 0, len(active))
	for _, item := range active {
		out = append(out, item)
	}
	slices.SortFunc(out, func(a, b resolvedPlugin) int {
		return strings.Compare(a.spec.ID, b.spec.ID)
	})
	return out
}

func findPluginExecutable(spec Spec, pluginsDir string, env map[string]string) (entryPath, resolvedPath string, modUnixNs int64) {
	return findCommandExecutable(spec.Command, spec.ID, pluginsDir, env, spec.Source != "builtin")
}

func findCommandExecutable(rawCommand, pluginID, pluginsDir string, env map[string]string, allowBundledBin bool) (entryPath, resolvedPath string, modUnixNs int64) {
	if entry, resolved, mod := provider.ResolvePluginExecutable(rawCommand, env); resolved != "" {
		return entry, resolved, mod
	}
	command := strings.TrimSpace(rawCommand)
	if command == "" || filepath.IsAbs(command) || strings.TrimSpace(pluginsDir) == "" || !filepath.IsAbs(pluginsDir) {
		return "", "", 0
	}
	pluginDir := filepath.Join(pluginsDir, pluginID)
	var candidates []string
	if runtime.GOOS == "windows" {
		if allowBundledBin {
			candidates = append(candidates,
				filepath.Join(pluginDir, "bin", command+".exe"),
				filepath.Join(pluginDir, "bin", command+".cmd"),
				filepath.Join(pluginDir, "bin", command),
			)
		}
		candidates = append(candidates,
			filepath.Join(pluginDir, "runtime", "node_modules", ".bin", command+".cmd"),
			filepath.Join(pluginDir, "runtime", "node_modules", ".bin", command+".exe"),
			filepath.Join(pluginDir, "runtime", "node_modules", ".bin", command),
		)
	} else {
		if allowBundledBin {
			candidates = append(candidates, filepath.Join(pluginDir, "bin", command))
		}
		candidates = append(candidates, filepath.Join(pluginDir, "runtime", "node_modules", ".bin", command))
	}
	root, err := filepath.EvalSymlinks(pluginDir)
	if err != nil {
		return "", "", 0
	}
	for _, candidate := range candidates {
		resolved, err := filepath.EvalSymlinks(candidate)
		if err != nil {
			continue
		}
		rel, err := filepath.Rel(root, resolved)
		if err != nil || !filepath.IsLocal(rel) {
			continue
		}
		info, statErr := os.Stat(resolved)
		if statErr != nil || !info.Mode().IsRegular() {
			continue
		}
		if runtime.GOOS != "windows" && info.Mode().Perm()&0o111 == 0 {
			continue
		}
		return candidate, resolved, info.ModTime().UnixNano()
	}
	return "", "", 0
}

func augmentPluginRuntimeEnv(baseEnv map[string]string) map[string]string {
	env := map[string]string{}
	for _, key := range []string{"PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "SystemRoot", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "PATHEXT", "WINDIR"} {
		if value := baseEnv[key]; value != "" {
			env[key] = value
		}
	}
	toolsNode := strings.TrimSpace(baseEnv["LINGER_TOOLS_NODE_PATH"])
	if filepath.IsAbs(toolsNode) {
		if info, err := os.Stat(toolsNode); err == nil && info.Mode().IsRegular() {
			nodeDir := filepath.Dir(toolsNode)
			entries := filepath.SplitList(env["PATH"])
			if !slices.Contains(entries, nodeDir) {
				if env["PATH"] == "" {
					env["PATH"] = nodeDir
				} else {
					env["PATH"] = env["PATH"] + string(os.PathListSeparator) + nodeDir
				}
			}
		}
	}
	return env
}

func digestEnvForPlugin(spec Spec, env map[string]string) string {
	h := sha256.New()
	for _, item := range spec.AllowedEnv {
		_, _ = h.Write([]byte(item.Key))
		_, _ = h.Write([]byte{0})
		_, _ = h.Write([]byte(env[item.Key]))
		_, _ = h.Write([]byte{0})
	}
	if spec.ID == "dsh" {
		home := strings.TrimSpace(env["HOME"])
		if home == "" {
			home = strings.TrimSpace(env["USERPROFILE"])
		}
		if filepath.IsAbs(home) {
			if info, err := os.Stat(filepath.Join(home, ".dsh", ".credentials.yaml")); err == nil {
				_, _ = fmt.Fprintf(h, "dsh-cred:%d:%d\x00", info.Size(), info.ModTime().UnixNano())
			}
		}
	}
	return hex.EncodeToString(h.Sum(nil))
}

func clipString(s string, limit int) string {
	if len(s) <= limit {
		return s
	}
	return strings.TrimSpace(s[:limit])
}
