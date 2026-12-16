package plugins

import (
	"bufio"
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
	denied    map[string]toolDenial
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
	entry storedPluginEntry,
	envDigest string,
	probes probeCache,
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
		if conn.Transport == "http" && conn.AuthEnv == "" {
			rc.diagnostic.HasSavedGrant = new(entry.OAuth[conn.ID].ID != "")
		}
		if !enabled {
			rc.diagnostic.Status = "disabled"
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
			rc.oauth = entry.OAuth[conn.ID]
		}
		cacheKey := connectorProbeKey{
			pluginID:     pluginSpec.ID,
			connectorID:  conn.ID,
			target:       targetKey,
			modUnixNs:    modUnixNs,
			envDigest:    envDigest,
			accessDigest: sha256.Sum256([]byte(rc.oauth.Access)),
		}
		probed, ok := probes.connectors[cacheKey]
		if !ok {
			probed = probeMCPConnector(ctx, rc)
			if probed.status == "ready" || probed.status == "discovered" || probed.status == "authentication_required" {
				probed.checkedAt = time.Now()
				probes.connectors[cacheKey] = probed
			}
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
		rc.applyAccessIssue(entry.AccessIssues[conn.ID])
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
	if conn.Transport == "http" {
		return probeHTTPMCP(parent, conn, rc.httpToken())
	}
	ctx, cancel := context.WithTimeout(parent, defaultConnectorTimeout)
	defer cancel()
	session, err := startStdioMCPSession(ctx, rc.executablePath, conn.Args, rc.env)
	if errors.Is(err, errConnectorSignIn) {
		return cachedConnectorProbe{status: "authentication_required", message: fmt.Sprintf("Sign in to %s on this Computer.", conn.Name)}
	}
	if err != nil {
		slog.Warn("local_plugin.connector_probe_failed", "connector_id", conn.ID, "error", redact.Text(err.Error()))
		return cachedConnectorProbe{status: "error", message: fmt.Sprintf("%s failed to start: %s", conn.Name, clipString(redact.Text(err.Error()), 180))}
	}
	defer func() { _ = session.close() }()

	tools, err := listMCPTools(func(params map[string]string) (json.RawMessage, error) {
		return session.call(ctx, "tools/list", params)
	})
	if errors.Is(err, errConnectorSignIn) {
		return cachedConnectorProbe{status: "authentication_required", authorization: session.authorization, message: fmt.Sprintf("Sign in to %s on this Computer.", conn.Name)}
	}
	if err != nil {
		return cachedConnectorProbe{status: "error", message: fmt.Sprintf("%s tools/list failed: %s", conn.Name, clipString(redact.Text(err.Error()), 180))}
	}
	if len(tools) == 0 {
		return cachedConnectorProbe{status: "error", authorization: session.authorization, message: "No tools available."}
	}
	return cachedConnectorProbe{status: "ready", authorization: session.authorization, tools: tools}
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

func initializeHTTPMCP(ctx context.Context, client *http.Client, endpoint, authToken string) (string, error) {
	_, sessionID, err := sendHTTPMCPRequest(ctx, client, endpoint, authToken, "", mcpRequest{ID: 1, Method: "initialize", Params: mcpInitializeParams()})
	if err != nil {
		return "", err
	}
	// Do not dispatch a tool if the server already refused this session.
	_, _, err = sendHTTPMCPRequest(ctx, client, endpoint, authToken, sessionID, mcpRequest{Method: "notifications/initialized"})
	return sessionID, err
}

func probeHTTPMCP(parent context.Context, conn ConnectorSpec, authToken string) cachedConnectorProbe {
	ctx, cancel := context.WithTimeout(parent, defaultConnectorTimeout)
	defer cancel()
	fail := func(stage string, err error) cachedConnectorProbe {
		var challenge *mcpAuthError
		if errors.As(err, &challenge) {
			status := challenge.status
			if conn.AuthEnv == "" && authToken != "" && status == http.StatusForbidden {
				return cachedConnectorProbe{status: "authentication_required", authorization: "partial", challenge: challenge.challenge, message: "This account lacks access to the MCP server."}
			}
			if conn.AuthEnv == "" && publicEndpoint(conn.URL) && (status == http.StatusUnauthorized || challenge.bearer) {
				authorization := "required"
				if authToken != "" {
					authorization = "expired"
				}
				return cachedConnectorProbe{status: "authentication_required", authorization: authorization, challenge: challenge.challenge, message: "Connect this account to use its tools."}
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
		return fail("endpoint validation", err)
	}
	defer client.CloseIdleConnections()
	sessionID, err := initializeHTTPMCP(ctx, client, conn.URL, authToken)
	if err != nil {
		return fail("handshake", err)
	}
	id := int64(1)
	tools, err := listMCPTools(func(params map[string]string) (json.RawMessage, error) {
		id++
		raw, _, err := sendHTTPMCPRequest(ctx, client, conn.URL, authToken, sessionID, mcpRequest{ID: id, Method: "tools/list", Params: params})
		return raw, err
	})
	if err != nil {
		return fail("tools/list", err)
	}
	if len(tools) == 0 {
		return cachedConnectorProbe{status: "error", message: "No tools available."}
	}
	if authToken == "" {
		return cachedConnectorProbe{status: "discovered", tools: tools}
	}
	result := cachedConnectorProbe{status: "ready", tools: tools}
	if conn.AuthEnv == "" {
		result.authorization = "ready"
	}
	return result
}

var errHTTPSessionExpired = errors.New("MCP session expired")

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
	payload mcpRequest,
) (json.RawMessage, string, error) {
	encoded, err := payload.encode()
	if err != nil {
		return nil, "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(encoded))
	if err != nil {
		return nil, "", err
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
		return nil, "", err
	}
	defer resp.Body.Close()

	nextSession := strings.TrimSpace(resp.Header.Get("Mcp-Session-Id"))
	if nextSession == "" {
		nextSession = sessionID
	}
	if sessionID != "" && resp.StatusCode == http.StatusNotFound {
		return nil, "", errHTTPSessionExpired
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
		return nil, nextSession, auth
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, nextSession, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	if payload.ID == 0 {
		return nil, nextSession, nil
	}
	result, err := readMCPResponse(resp.Body, resp.Header.Get("Content-Type"), payload.ID)
	return result, nextSession, err
}

// A Streamable HTTP server can keep the stream open after the matching response.
func readMCPResponse(body io.Reader, contentType string, id int64) (json.RawMessage, error) {
	limit := &io.LimitedReader{R: body, N: maxMCPFrameBytes + 1}
	reader := bufio.NewReader(limit)
	first, _ := reader.Peek(1)
	stream := strings.Contains(strings.ToLower(contentType), "text/event-stream") ||
		len(first) > 0 && (first[0] == 'd' || first[0] == 'e' || first[0] == ':')
	if !stream {
		raw, err := io.ReadAll(reader)
		if err != nil {
			return nil, err
		}
		if limit.N == 0 {
			return nil, errors.New("MCP response too large")
		}
		if frame, ok := decodeMCPResponse(raw); ok && frame.ID == id {
			return frame.result()
		}
		return nil, errors.New("invalid or mismatched MCP response")
	}
	scanner := bufio.NewScanner(reader)
	scanner.Buffer(make([]byte, 4096), maxMCPFrameBytes)
	var data bytes.Buffer
	for scanner.Scan() {
		line := scanner.Bytes()
		if value, ok := bytes.CutPrefix(line, []byte("data:")); ok {
			data.Write(value)
			data.WriteByte('\n')
		} else if len(line) == 0 && data.Len() > 0 {
			if frame, ok := decodeMCPResponse(data.Bytes()); ok && frame.ID == id {
				return frame.result()
			}
			data.Reset()
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	if limit.N == 0 {
		return nil, errors.New("MCP response too large")
	}
	if frame, ok := decodeMCPResponse(data.Bytes()); ok && frame.ID == id {
		return frame.result()
	}
	return nil, errors.New("MCP stream ended without a matching response")
}
