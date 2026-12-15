package plugins

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/netguard"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	maxPluginConnectors     = 16
	maxConnectorTools       = 128
	defaultConnectorTimeout = 8 * time.Second
	connectorCallTimeout    = 120 * time.Second
	maxMCPFrameBytes        = 2 * 1024 * 1024
)

var reservedConnectorIDs = map[string]bool{
	"computer": true,
	"browser":  true,
	"teamhub":  true,
}

// ConnectorSpec describes one MCP connector (stdio or HTTP) declared in a local
// plugin manifest.
type ConnectorSpec struct {
	ID          string             `json:"id" yaml:"id"`
	Name        string             `json:"name" yaml:"name"`
	Description string             `json:"description,omitempty" yaml:"description,omitempty"`
	Transport   string             `json:"transport" yaml:"transport"`
	Command     string             `json:"command,omitempty" yaml:"command,omitempty"`
	Args        []string           `json:"args,omitempty" yaml:"args,omitempty"`
	NPMPackage  string             `json:"npm_package,omitempty" yaml:"npm_package,omitempty"`
	URL         string             `json:"url,omitempty" yaml:"url,omitempty"`
	AuthEnv     string             `json:"auth_env,omitempty" yaml:"auth_env,omitempty"`
	DataFile    *ConnectorDataFile `json:"data_file,omitempty" yaml:"data_file,omitempty"`
}

type connectorProbeKey struct {
	pluginID     string
	connectorID  string
	target       string
	modUnixNs    int64
	envDigest    string
	accessDigest [32]byte
}

type mcpToolDef struct {
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	InputSchema json.RawMessage `json:"inputSchema,omitempty"`
}

type resolvedConnector struct {
	challenge oauthChallenge
	oauth     oauthGrant

	binding        *connectorBinding
	pluginID       string
	spec           ConnectorSpec
	executablePath string
	env            map[string]string
	tools          []mcpToolDef
	diagnostic     wire.PluginConnector
}

func normalizeConnectorSpecs(raw []ConnectorSpec) ([]ConnectorSpec, bool) {
	if len(raw) > maxPluginConnectors {
		return nil, false
	}
	seen := map[string]bool{}
	out := make([]ConnectorSpec, 0, len(raw))
	for _, item := range raw {
		item.ID = strings.TrimSpace(item.ID)
		item.Name = strings.TrimSpace(item.Name)
		item.Description = clipString(strings.TrimSpace(item.Description), 280)
		item.Transport = strings.ToLower(strings.TrimSpace(item.Transport))
		item.Command = strings.TrimSpace(item.Command)
		item.NPMPackage = strings.TrimSpace(item.NPMPackage)
		item.URL = strings.TrimSpace(item.URL)
		item.AuthEnv = strings.TrimSpace(item.AuthEnv)

		if !pluginIDPattern.MatchString(item.ID) || reservedConnectorIDs[item.ID] || seen[item.ID] {
			return nil, false
		}
		if item.Name == "" || len(item.Name) > 120 {
			return nil, false
		}
		if item.AuthEnv != "" && IsForbiddenEnvKey(item.AuthEnv) {
			return nil, false
		}
		if item.DataFile != nil && (item.Transport != "stdio" || !item.DataFile.valid()) {
			return nil, false
		}
		switch item.Transport {
		case "stdio":
			if item.Command == "" || strings.ContainsRune(item.Command, '\x00') || item.URL != "" {
				return nil, false
			}
			if !filepath.IsAbs(item.Command) && (strings.ContainsRune(item.Command, '/') || strings.ContainsRune(item.Command, '\\')) {
				return nil, false
			}
			if len(item.Args) > 16 {
				return nil, false
			}
			for _, arg := range item.Args {
				if strings.ContainsRune(arg, '\x00') || len(arg) > 512 {
					return nil, false
				}
			}
			if item.NPMPackage != "" && !npmPackagePattern.MatchString(item.NPMPackage) {
				return nil, false
			}
		case "http":
			if item.Command != "" || len(item.Args) > 0 || item.NPMPackage != "" {
				return nil, false
			}
			cleanedURL, ok := validateConnectorHTTPURL(item.URL)
			if !ok {
				return nil, false
			}
			item.URL = cleanedURL
		default:
			return nil, false
		}
		seen[item.ID] = true
		out = append(out, item)
	}
	return out, true
}

func classifyConnectorHTTPURL(raw string) (cleaned string, privateHost bool, requirePrivate bool, ok bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 2048 || strings.Contains(trimmed, "#") {
		return "", false, false, false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" || parsed.User != nil {
		return "", false, false, false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", false, false, false
	}
	private, err := netguard.ClassifyHost(parsed.Hostname())
	if err != nil {
		return "", false, false, false
	}
	reqPriv := scheme == "http"
	if reqPriv && !private {
		return "", false, false, false
	}
	return trimmed, private, reqPriv, true
}

func validateConnectorHTTPURL(raw string) (string, bool) {
	cleaned, _, _, ok := classifyConnectorHTTPURL(raw)
	return cleaned, ok
}

func (m *Manager) evaluateConnectors(
	ctx context.Context,
	pluginSpec Spec,
	enabled bool,
	allowUnverified bool,
	filteredEnv map[string]string,
	mergedEnv map[string]string,
	grants map[string]oauthGrant,
	envDigest string,
	forceLive bool,
) []resolvedConnector {
	if len(pluginSpec.Connectors) == 0 {
		return nil
	}
	out := make([]resolvedConnector, 0, len(pluginSpec.Connectors))
	for _, conn := range pluginSpec.Connectors {
		connectorEnv := mergedEnv
		if conn.Transport == "http" {
			connectorEnv = filteredEnv
		}
		rc := resolvedConnector{
			pluginID: pluginSpec.ID,
			spec:     conn,
			env:      maps.Clone(connectorEnv),
			diagnostic: wire.PluginConnector{
				ID:          conn.ID,
				Name:        conn.Name,
				Description: conn.Description,
				Transport:   conn.Transport,
				ToolNames:   []string{},
			},
		}
		if !enabled {
			rc.diagnostic.Status = "not_installed"
			rc.diagnostic.Message = fmt.Sprintf("%s is disabled on this Computer", conn.Name)
			out = append(out, rc)
			continue
		}
		if conn.Transport == "stdio" && !allowUnverified {
			rc.diagnostic.Status = "error"
			rc.diagnostic.Message = "Enable 'Allow unverified local plugins' in Settings > Plugins to run this connector."
			out = append(out, rc)
			continue
		}
		var execPath string
		var modUnixNs int64
		targetKey := conn.URL
		if conn.Transport == "stdio" {
			_, execPath, modUnixNs = pluginSpec.findCommandExecutable(conn.Command, mergedEnv)
			if execPath == "" {
				rc.diagnostic.Status = "not_installed"
				rc.diagnostic.Message = fmt.Sprintf("%s CLI (%s) is not installed on this Computer", conn.Name, conn.Command)
				out = append(out, rc)
				continue
			}
			if conn.DataFile != nil {
				path, err := m.connectorDataPath(pluginSpec, conn)
				if err != nil {
					rc.diagnostic.Status = "error"
					rc.diagnostic.Message = "Cannot prepare the connector data file."
					out = append(out, rc)
					continue
				}
				rc.env[conn.DataFile.Env] = path
			}
			rc.executablePath = execPath
			targetKey = execPath
		}
		if conn.AuthEnv != "" && strings.TrimSpace(filteredEnv[conn.AuthEnv]) == "" {
			rc.diagnostic.Status = "authentication_required"
			rc.diagnostic.Message = fmt.Sprintf("Configure %s in Settings > Plugins", conn.AuthEnv)
			out = append(out, rc)
			continue
		}
		if !specHasConfiguredCredential(pluginSpec, filteredEnv) {
			rc.diagnostic.Status = "authentication_required"
			rc.diagnostic.Message = fmt.Sprintf("Configure credentials for %s in Settings > Plugins", pluginSpec.Name)
			out = append(out, rc)
			continue
		}

		if conn.Transport == "http" && conn.AuthEnv == "" {
			rc.oauth = grants[conn.ID]
		}
		cacheKey := connectorProbeKey{
			pluginID:     pluginSpec.ID,
			connectorID:  conn.ID,
			target:       targetKey,
			modUnixNs:    modUnixNs,
			envDigest:    envDigest,
			accessDigest: sha256.Sum256([]byte(rc.oauth.Access)),
		}
		var probed cachedConnectorProbe
		cachedOK := false
		if !forceLive {
			m.cacheMu.Lock()
			probed, cachedOK = m.connectorCache[cacheKey]
			m.cacheMu.Unlock()
		}
		// A local CLI may sign in or out without changing its executable or grant.
		if !cachedOK || ((conn.Transport == "stdio" || probed.authorization != "") && time.Since(probed.checkedAt) >= time.Minute) {
			probed = probeMCPConnector(ctx, rc)
			probed.checkedAt = time.Now()
			m.cacheMu.Lock()
			if probed.status == "ready" || probed.status == "authentication_required" {
				m.connectorCache[cacheKey] = probed
			} else {
				delete(m.connectorCache, cacheKey)
			}
			m.cacheMu.Unlock()
		}
		rc.challenge = probed.challenge
		rc.tools = slices.Clone(probed.tools)
		rc.diagnostic.Status = probed.status
		rc.diagnostic.Authorization = probed.authorization
		rc.diagnostic.Message = clipString(probed.message, 512)
		names := make([]string, 0, len(probed.tools))
		for _, t := range probed.tools {
			names = append(names, t.Name)
		}
		rc.diagnostic.ToolNames = names
		out = append(out, rc)
	}
	return out
}

type cachedConnectorProbe struct {
	challenge     oauthChallenge
	authorization string
	checkedAt     time.Time
	status        string
	tools         []mcpToolDef
	message       string
}

func (c resolvedConnector) httpToken() string {
	if c.spec.AuthEnv != "" {
		return strings.TrimSpace(c.env[c.spec.AuthEnv])
	}
	return c.oauth.Access
}

func probeMCPConnector(parent context.Context, rc resolvedConnector) cachedConnectorProbe {
	conn := rc.spec
	ctx, cancel := context.WithTimeout(parent, defaultConnectorTimeout)
	defer cancel()

	if conn.Transport == "http" {
		return probeHTTPMCP(ctx, conn, rc.httpToken())
	}
	session, err := startStdioMCPSession(ctx, rc.executablePath, conn.Args, rc.env)
	if errors.Is(err, errConnectorSignIn) {
		return cachedConnectorProbe{status: "authentication_required", message: fmt.Sprintf("Sign in to %s on this Computer.", conn.Name)}
	}
	if err != nil {
		slog.Warn("local_plugin.connector_probe_failed", "connector_id", conn.ID, "error", redact.Text(err.Error()))
		return cachedConnectorProbe{status: "error", message: fmt.Sprintf("%s failed to start: %s", conn.Name, clipString(redact.Text(err.Error()), 180))}
	}
	defer func() { _ = session.close() }()

	rawTools, err := session.call(ctx, "tools/list", map[string]any{})
	if errors.Is(err, errConnectorSignIn) {
		return cachedConnectorProbe{status: "authentication_required", authorization: session.authorization, message: fmt.Sprintf("Sign in to %s on this Computer.", conn.Name)}
	}
	if err != nil {
		return cachedConnectorProbe{status: "error", message: fmt.Sprintf("%s tools/list failed: %s", conn.Name, clipString(redact.Text(err.Error()), 180))}
	}
	return cachedConnectorProbe{status: "ready", authorization: session.authorization, tools: parseMCPToolList(rawTools)}
}

func newConnectorHTTPClient(rawURL string, timeout time.Duration) (*http.Client, error) {
	_, privateHost, requirePrivate, ok := classifyConnectorHTTPURL(rawURL)
	if !ok {
		return nil, netguard.ErrDisallowedIP
	}
	return netguard.NewHTTPClient(privateHost, requirePrivate, timeout), nil
}

func mcpInitializeParams() map[string]any {
	return map[string]any{
		"protocolVersion": "2025-03-26",
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]string{"name": "linger-plugin-connector", "version": "1.0.0"},
	}
}

func initializeHTTPMCP(ctx context.Context, client *http.Client, endpoint, authToken string) (string, int, error) {
	initBody := map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params":  mcpInitializeParams(),
	}
	_, sessionID, statusCode, err := sendHTTPMCPRequest(ctx, client, endpoint, authToken, "", initBody)
	if err != nil {
		return "", statusCode, err
	}
	// Best-effort notifications/initialized.
	_, _, _, _ = sendHTTPMCPRequest(ctx, client, endpoint, authToken, sessionID, map[string]any{
		"jsonrpc": "2.0",
		"method":  "notifications/initialized",
	})
	return sessionID, statusCode, nil
}

func probeHTTPMCP(ctx context.Context, conn ConnectorSpec, authToken string) cachedConnectorProbe {
	fail := func(stage string, status int, err error) cachedConnectorProbe {
		if status == http.StatusUnauthorized || status == http.StatusForbidden {
			var challenge *mcpAuthError
			if conn.AuthEnv == "" && authToken != "" && status == http.StatusForbidden {
				return cachedConnectorProbe{status: "authentication_required", authorization: "required", message: "This account lacks access to the MCP server."}
			}
			if conn.AuthEnv == "" && publicEndpoint(conn.URL) && errors.As(err, &challenge) && (status == http.StatusUnauthorized || challenge.bearer) {
				return cachedConnectorProbe{status: "authentication_required", authorization: "required", challenge: challenge.challenge, message: "Connect this account to use its tools."}
			}
			if conn.AuthEnv == "" {
				return cachedConnectorProbe{status: "error", message: "The MCP server denied access."}
			}
			return cachedConnectorProbe{status: "authentication_required", message: fmt.Sprintf("%s rejected the configured API key (HTTP %d)", conn.Name, status)}
		}
		return cachedConnectorProbe{status: "error", message: fmt.Sprintf("%s %s failed", conn.Name, stage)}
	}
	client, err := newConnectorHTTPClient(conn.URL, defaultConnectorTimeout)
	if err != nil {
		return fail("endpoint validation", 0, err)
	}
	defer client.CloseIdleConnections()
	sessionID, statusCode, err := initializeHTTPMCP(ctx, client, conn.URL, authToken)
	if err != nil {
		return fail("handshake", statusCode, err)
	}
	listRes, _, listStatus, err := sendHTTPMCPRequest(ctx, client, conn.URL, authToken, sessionID, map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/list",
		"params":  map[string]any{},
	})
	if err != nil {
		return fail("tools/list", listStatus, err)
	}
	result := cachedConnectorProbe{status: "ready", tools: parseMCPToolList(listRes)}
	if conn.AuthEnv == "" && authToken != "" {
		result.authorization = "ready"
	}
	return result
}

type mcpAuthError struct {
	status    int
	challenge oauthChallenge
	bearer    bool
}

func (*mcpAuthError) Error() string { return "MCP authorization required" }

func sendHTTPMCPRequest(
	ctx context.Context,
	client *http.Client,
	endpoint string,
	bearerToken string,
	sessionID string,
	payload map[string]any,
) (json.RawMessage, string, int, error) {
	encoded, err := json.Marshal(payload)
	if err != nil {
		return nil, "", 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(encoded))
	if err != nil {
		return nil, "", 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}
	if sessionID != "" {
		req.Header.Set("Mcp-Session-Id", sessionID)
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, "", 0, err
	}
	defer resp.Body.Close()

	nextSession := strings.TrimSpace(resp.Header.Get("Mcp-Session-Id"))
	if nextSession == "" {
		nextSession = sessionID
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		auth := &mcpAuthError{status: resp.StatusCode}
		for _, header := range resp.Header.Values("WWW-Authenticate") {
			if scheme, _, _ := strings.Cut(header, " "); strings.EqualFold(scheme, "Bearer") {
				auth.bearer = true
				auth.challenge = bearerChallenge(header)
				break
			}
		}
		return nil, nextSession, resp.StatusCode, auth
	}
	if _, hasID := payload["id"]; !hasID && resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return nil, nextSession, resp.StatusCode, nil
	}
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, maxMCPFrameBytes))
	if readErr != nil {
		return nil, nextSession, resp.StatusCode, readErr
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, nextSession, resp.StatusCode, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	jsonPayload := extractJSONRPCFromHTTPBody(body, resp.Header.Get("Content-Type"))
	var rpcResp struct {
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(jsonPayload, &rpcResp); err != nil {
		return nil, nextSession, resp.StatusCode, err
	}
	if rpcResp.Error != nil {
		return nil, nextSession, resp.StatusCode, rpcRefusal(rpcResp.Error.Message)
	}
	return rpcResp.Result, nextSession, resp.StatusCode, nil
}

func extractJSONRPCFromHTTPBody(body []byte, contentType string) []byte {
	trimmed := bytes.TrimSpace(body)
	if strings.Contains(strings.ToLower(contentType), "text/event-stream") || bytes.HasPrefix(trimmed, []byte("event:")) || bytes.HasPrefix(trimmed, []byte("data:")) {
		var fallback []byte
		for _, line := range strings.Split(string(trimmed), "\n") {
			line = strings.TrimSpace(line)
			if after, ok := strings.CutPrefix(line, "data:"); ok {
				candidate := strings.TrimSpace(after)
				if strings.HasPrefix(candidate, "{") {
					raw := []byte(candidate)
					if fallback == nil {
						fallback = raw
					}
					var probe struct {
						ID     json.RawMessage `json:"id"`
						Result json.RawMessage `json:"result"`
						Error  json.RawMessage `json:"error"`
					}
					if json.Unmarshal(raw, &probe) == nil && (len(probe.ID) > 0 || len(probe.Result) > 0 || len(probe.Error) > 0) {
						return raw
					}
				}
			}
		}
		if fallback != nil {
			return fallback
		}
	}
	return trimmed
}

func parseMCPToolList(raw json.RawMessage) []mcpToolDef {
	var parsed struct {
		Tools []mcpToolDef `json:"tools"`
	}
	if json.Unmarshal(raw, &parsed) != nil {
		return nil
	}
	out := make([]mcpToolDef, 0, min(len(parsed.Tools), maxConnectorTools))
	seen := map[string]bool{}
	for _, item := range parsed.Tools {
		if len(out) >= maxConnectorTools {
			break
		}
		name := strings.TrimSpace(item.Name)
		if name == "" || len(name) > 128 || seen[name] {
			continue
		}
		seen[name] = true
		schema := item.InputSchema
		if len(bytes.TrimSpace(schema)) == 0 {
			schema = json.RawMessage(`{"type":"object","properties":{}}`)
		}
		out = append(out, mcpToolDef{
			Name:        name,
			Description: clipString(strings.TrimSpace(item.Description), 512),
			InputSchema: schema,
		})
	}
	return out
}
