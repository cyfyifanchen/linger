package plugins

import (
	"crypto/sha256"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"gopkg.in/yaml.v3"
)

var (
	authorizationOrigin = regexp.MustCompile(`^https://(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$`)
	pluginIDPattern     = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)
	envKeyPattern       = regexp.MustCompile(`^[A-Z][A-Z0-9_]{0,63}$`)
	npmPackagePattern   = regexp.MustCompile(`^(?:@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*(?:@[a-zA-Z0-9.+_-]{1,64})?$`)
	reservedIDs         = map[string]bool{
		"codex":             true,
		"claude":            true,
		"pi":                true,
		"antigravity":       true,
		"acp":               true,
		LocalPolicyPluginID: true,
	}
	paintURL       = regexp.MustCompile(`(?i)url\s*\(`)
	localPaint     = regexp.MustCompile(`(?i)^url\(\s*#[a-z_][a-z0-9_.:-]*\s*\)$`)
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
		"GLIBC_TUNABLES":           true,
		"GCONV_PATH":               true,
		"HOSTALIASES":              true,
		"RES_OPTIONS":              true,
		"DOTNET_STARTUP_HOOKS":     true,
		"JAVA_TOOL_OPTIONS":        true,
		"JDK_JAVA_OPTIONS":         true,
		"HTTP_PROXY":               true,
		"HTTPS_PROXY":              true,
		"NO_PROXY":                 true,
		"ALL_PROXY":                true,
		"DBUS_SESSION_BUS_ADDRESS": true,
		"DISPLAY":                  true,
		"WAYLAND_DISPLAY":          true,
		"XDG_RUNTIME_DIR":          true,
		"XAUTHORITY":               true,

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

// CLIAuthorization lists the browser origins a bundled Skill can use in chat.
type CLIAuthorization struct {
	Origins []string `json:"origins" yaml:"origins"`
}

// Spec is a locally trusted plugin definition providing an ACP 1.0 runtime,
// MCP connectors, and/or Agent Skills.
type Spec struct {
	surfaceDigest   string
	verifiedAt      time.Time
	fingerprint     string
	sourcePath      string
	ID              string               `json:"id" yaml:"id"`
	Name            string               `json:"name" yaml:"name"`
	PluginVersion   string               `json:"plugin_version,omitempty" yaml:"plugin_version,omitempty"`
	IconSVG         string               `json:"icon_svg,omitempty" yaml:"icon_svg,omitempty"`
	Description     string               `json:"description,omitempty" yaml:"description,omitempty"`
	Command         string               `json:"command,omitempty" yaml:"command,omitempty"`
	Args            []string             `json:"args,omitempty" yaml:"args,omitempty"`
	NPMPackage      string               `json:"npm_package,omitempty" yaml:"npm_package,omitempty"`
	InstallHint     string               `json:"install_hint,omitempty" yaml:"install_hint,omitempty"`
	Runtime         *RuntimeManifestSpec `json:"runtime,omitempty" yaml:"runtime,omitempty"`
	Connectors      []ConnectorSpec      `json:"connectors,omitempty" yaml:"connectors,omitempty"`
	Skills          []SkillSpec          `json:"-" yaml:"-"`
	Authorization   *CLIAuthorization    `json:"authorization,omitempty" yaml:"authorization,omitempty"`
	SubscriptionURL string               `json:"subscription_url,omitempty" yaml:"subscription_url,omitempty"`
	DocsURL         string               `json:"docs_url,omitempty" yaml:"docs_url,omitempty"`

	AllowedEnv []EnvKeySpec `json:"allowed_env,omitempty" yaml:"allowed_env,omitempty"`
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
				if (paintURL.MatchString(val) && !localPaint.MatchString(val)) || strings.Contains(val, "\\") || strings.Contains(lowerVal, "/*") || strings.Contains(lowerVal, "@import") {
					return ""
				}
				if attrName == "style" && strings.Contains(lowerVal, "expression") {
					return ""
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

// LoadLocalManifests reads owner-only (`0600`) plugin manifests from dir
// (either flat `*.{yaml,yml,json}` files or `<id>/manifest.{json,yaml,yml}`
// plugin directories). Invalid, non-private, or colliding files are logged and skipped.
func LoadLocalManifests(dir string) []Spec {
	return loadLocalManifests(dir, "")
}

// A targeted change must hash the reviewed package, but never walk unrelated
// dependency trees. Flat manifests have arbitrary names, so still check their IDs.
func loadLocalManifests(dir, targetID string) []Spec {
	return scanLocalManifests(dir, targetID, nil)
}

func scanLocalManifests(dir, targetID string, previous map[string]resolvedPlugin) []Spec {
	if strings.TrimSpace(dir) == "" || !filepath.IsAbs(dir) {
		return nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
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
		if targetID != "" && strings.TrimSpace(spec.ID) != targetID {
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
		normalized, validationErr := normalizeLocalSpec(spec, seen)
		if validationErr != nil {
			slog.Warn("local_plugin.manifest_rejected", "path", manifestPath, "id", spec.ID, "reason", validationErr.Error())
			return
		}
		// A manifest cannot opt itself into execution or inherit a prior grant.
		normalized.sourcePath = manifestPath
		normalized.fingerprint = fmt.Sprintf("%x", sha256.Sum256(data))
		if pluginSubDir != "" {
			if filepath.Base(pluginSubDir) != normalized.ID {
				return
			}
			normalized.sourcePath = pluginSubDir
			if err := normalized.verifyPackage(previous[normalized.ID].spec); err != nil {
				return
			}
		}
		seen[normalized.ID] = true
		out = append(out, normalized)
	}
	for _, entry := range entries {
		if entry.IsDir() {
			if (targetID != "" && entry.Name() != targetID) || !pluginIDPattern.MatchString(entry.Name()) {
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

func normalizeLocalSpec(spec Spec, seen map[string]bool) (Spec, error) {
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
	spec.DocsURL = strings.TrimSpace(spec.DocsURL)
	if !pluginIDPattern.MatchString(spec.ID) || reservedIDs[spec.ID] || seen[spec.ID] {
		return Spec{}, errors.New("invalid, reserved or duplicate plugin id")
	}
	if spec.NPMPackage != "" && !npmPackagePattern.MatchString(spec.NPMPackage) {
		return Spec{}, errors.New("invalid npm_package")
	}
	cleanedConnectors, connOK := normalizeConnectorSpecs(spec.Connectors)
	if !connOK {
		return Spec{}, errors.New("invalid connector definition or data_file")
	}
	spec.Connectors = cleanedConnectors

	if spec.Name == "" || len(spec.Name) > 120 {
		return Spec{}, errors.New("a plugin name of up to 120 bytes is required")
	}
	if spec.Command == "" && len(spec.Skills) == 0 && len(spec.Connectors) == 0 {
		return Spec{}, errors.New("declare a runtime command, a connector or a Skill")
	}
	if spec.Command != "" {
		if strings.ContainsRune(spec.Command, '\x00') {
			return Spec{}, errors.New("invalid runtime command")
		}
		// Command must be either a bare executable name (resolved on PATH) or an
		// explicit absolute path; relative paths with directory traversal are refused.
		if !filepath.IsAbs(spec.Command) && (strings.ContainsRune(spec.Command, '/') || strings.ContainsRune(spec.Command, '\\')) {
			return Spec{}, errors.New("use a command name or an absolute path")
		}
		if len(spec.Args) > 16 {
			return Spec{}, errors.New("runtime args must have at most 16 entries")
		}
		for _, arg := range spec.Args {
			if strings.ContainsRune(arg, '\x00') || len(arg) > 512 {
				return Spec{}, errors.New("invalid runtime argument or argument exceeds 512 bytes")
			}
		}
	} else if len(spec.Args) > 0 || spec.NPMPackage != "" {
		return Spec{}, errors.New("runtime args and npm_package require a command")
	}
	if len(spec.AllowedEnv) > 16 {
		return Spec{}, errors.New("at most 16 allowed_env entries are supported")
	}
	if auth := spec.Authorization; auth != nil {
		if len(spec.Skills) == 0 || len(auth.Origins) == 0 || len(auth.Origins) > 8 {
			return Spec{}, errors.New("authorization requires a bundled Skill and 1 to 8 origins")
		}
		origins := make(map[string]bool)
		for i, raw := range auth.Origins {
			origin := strings.ToLower(strings.TrimSuffix(raw, "/"))
			if len(origin) > 255 || !authorizationOrigin.MatchString(origin) || !publicEndpoint(origin) || origins[origin] {
				return Spec{}, errors.New("authorization.origins must be distinct public HTTPS origins without paths or ports")
			}
			auth.Origins[i], origins[origin] = origin, true
		}
	}
	spec.SubscriptionURL = strings.TrimSpace(spec.SubscriptionURL)
	if link := spec.SubscriptionURL; link != "" {
		if _, err := validateHTTPURL(link); err != nil || spec.Command == "" || len(link) > 512 || !strings.HasPrefix(strings.ToLower(link), "https://") || strings.ContainsAny(link, "?\\") {
			return Spec{}, errors.New("runtime subscription_url must be an HTTPS link without credentials, query or fragment")
		}
	}
	if spec.DocsURL != "" {
		if _, err := validateHTTPURL(spec.DocsURL); err != nil || len(spec.DocsURL) > 512 || strings.ContainsAny(spec.DocsURL, "?\\") {
			return Spec{}, errors.New("invalid docs_url")
		}
	}
	envSeen := map[string]bool{}
	cleanedEnv := make([]EnvKeySpec, 0, len(spec.AllowedEnv))
	for _, item := range spec.AllowedEnv {
		item.Key = strings.TrimSpace(item.Key)
		item.Label = strings.TrimSpace(item.Label)
		item.Placeholder = clipString(strings.TrimSpace(item.Placeholder), 160)
		if IsForbiddenEnvKey(item.Key) || envSeen[item.Key] || item.Label == "" || len(item.Label) > 120 {
			return Spec{}, errors.New("invalid or duplicate allowed_env key or label")
		}
		envSeen[item.Key] = true
		cleanedEnv = append(cleanedEnv, item)
	}
	for _, conn := range spec.Connectors {
		if (conn.AuthEnv != "" && !envSeen[conn.AuthEnv]) || (conn.DataFile != nil && envSeen[conn.DataFile.Env]) {
			return Spec{}, errors.New("connector auth_env must be in allowed_env and data_file.env must be separate")
		}
	}
	spec.IconSVG = SanitizeIconSVG(spec.IconSVG)
	spec.AllowedEnv = cleanedEnv
	return spec, nil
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
