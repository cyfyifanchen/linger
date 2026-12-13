package plugins

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/netguard"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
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
	ID          string   `json:"id" yaml:"id"`
	Name        string   `json:"name" yaml:"name"`
	Description string   `json:"description,omitempty" yaml:"description,omitempty"`
	Transport   string   `json:"transport" yaml:"transport"`
	Command     string   `json:"command,omitempty" yaml:"command,omitempty"`
	Args        []string `json:"args,omitempty" yaml:"args,omitempty"`
	NPMPackage  string   `json:"npm_package,omitempty" yaml:"npm_package,omitempty"`
	URL         string   `json:"url,omitempty" yaml:"url,omitempty"`
	AuthEnv     string   `json:"auth_env,omitempty" yaml:"auth_env,omitempty"`
}

type connectorProbeKey struct {
	pluginID    string
	connectorID string
	target      string
	modUnixNs   int64
	envDigest   string
}

type mcpToolDef struct {
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	InputSchema json.RawMessage `json:"inputSchema,omitempty"`
}

type resolvedConnector struct {
	authorized     func() bool
	pluginID       string
	spec           ConnectorSpec
	status         string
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
	envDigest string,
	forceLive bool,
) []resolvedConnector {
	if len(pluginSpec.Connectors) == 0 {
		return nil
	}
	credEnv := mergedEnv
	if pluginSpec.Source == "local" {
		credEnv = filteredEnv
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
			rc.status = "not_installed"
			rc.diagnostic.Status = "not_installed"
			rc.diagnostic.Message = fmt.Sprintf("%s is disabled on this Computer", conn.Name)
			out = append(out, rc)
			continue
		}
		if conn.Transport == "stdio" && pluginSpec.Source == "local" && !allowUnverified {
			rc.status = "error"
			rc.diagnostic.Status = "error"
			rc.diagnostic.Message = "Enable 'Allow unverified local plugins' in Settings > Plugins to run this connector."
			out = append(out, rc)
			continue
		}
		var execPath string
		var modUnixNs int64
		targetKey := conn.URL
		if conn.Transport == "stdio" {
			_, execPath, modUnixNs = findCommandExecutable(conn.Command, pluginSpec.ID, m.pluginsDir, mergedEnv, pluginSpec.Source != "builtin")
			if execPath == "" {
				rc.status = "not_installed"
				rc.diagnostic.Status = "not_installed"
				rc.diagnostic.Message = fmt.Sprintf("%s CLI (%s) is not installed on this Computer", conn.Name, conn.Command)
				out = append(out, rc)
				continue
			}
			if isMemoryServer(conn) {
				path, err := m.memoryPath(pluginSpec, conn)
				if err != nil {
					rc.status = "error"
					rc.diagnostic.Status = "error"
					rc.diagnostic.Message = "Cannot prepare the local memory graph."
					out = append(out, rc)
					continue
				}
				rc.env["MEMORY_FILE_PATH"] = path
			}
			rc.executablePath = execPath
			targetKey = execPath
		}
		if conn.AuthEnv != "" && strings.TrimSpace(credEnv[conn.AuthEnv]) == "" {
			rc.status = "authentication_required"
			rc.diagnostic.Status = "authentication_required"
			rc.diagnostic.Message = fmt.Sprintf("Configure %s in Settings > Plugins", conn.AuthEnv)
			out = append(out, rc)
			continue
		}
		if !specHasConfiguredCredential(pluginSpec, credEnv) {
			rc.status = "authentication_required"
			rc.diagnostic.Status = "authentication_required"
			rc.diagnostic.Message = fmt.Sprintf("Configure credentials for %s in Settings > Plugins", pluginSpec.Name)
			out = append(out, rc)
			continue
		}

		cacheKey := connectorProbeKey{
			pluginID:    pluginSpec.ID,
			connectorID: conn.ID,
			target:      targetKey,
			modUnixNs:   modUnixNs,
			envDigest:   envDigest,
		}
		var probed cachedConnectorProbe
		cachedOK := false
		if !forceLive {
			m.cacheMu.Lock()
			probed, cachedOK = m.connectorCache[cacheKey]
			m.cacheMu.Unlock()
		}
		if !cachedOK {
			probed = probeMCPConnector(ctx, conn, execPath, rc.env)
			if probed.status == "ready" || probed.status == "authentication_required" {
				m.cacheMu.Lock()
				m.connectorCache[cacheKey] = probed
				m.cacheMu.Unlock()
			}
		}
		rc.status = probed.status
		rc.tools = slices.Clone(probed.tools)
		rc.diagnostic.Status = probed.status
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
	status  string
	tools   []mcpToolDef
	message string
}

func probeMCPConnector(parent context.Context, conn ConnectorSpec, execPath string, env map[string]string) cachedConnectorProbe {
	ctx, cancel := context.WithTimeout(parent, defaultConnectorTimeout)
	defer cancel()

	if conn.Transport == "http" {
		tools, status, msg := probeHTTPMCP(ctx, conn, env)
		return cachedConnectorProbe{status: status, tools: tools, message: msg}
	}
	tools, status, msg := probeStdioMCP(ctx, conn, execPath, env)
	return cachedConnectorProbe{status: status, tools: tools, message: msg}
}

func probeStdioMCP(ctx context.Context, conn ConnectorSpec, execPath string, env map[string]string) ([]mcpToolDef, string, string) {
	session, err := startStdioMCPSession(ctx, execPath, conn.Args, env)
	if err != nil {
		slog.Warn("local_plugin.connector_probe_failed", "connector_id", conn.ID, "error", redact.Text(err.Error()))
		return nil, "error", fmt.Sprintf("%s failed to start: %s", conn.Name, clipString(redact.Text(err.Error()), 180))
	}
	defer func() { _ = session.close() }()

	rawTools, err := session.call(ctx, "tools/list", map[string]any{})
	if err != nil {
		return nil, "error", fmt.Sprintf("%s tools/list failed: %s", conn.Name, clipString(redact.Text(err.Error()), 180))
	}
	tools := parseMCPToolList(rawTools)
	return tools, "ready", ""
}

func newConnectorHTTPClient(rawURL string, timeout time.Duration) (*http.Client, error) {
	_, privateHost, requirePrivate, ok := classifyConnectorHTTPURL(rawURL)
	if !ok {
		return nil, netguard.ErrDisallowedIP
	}
	return netguard.NewHTTPClient(privateHost, requirePrivate, timeout), nil
}

func probeHTTPMCP(ctx context.Context, conn ConnectorSpec, env map[string]string) ([]mcpToolDef, string, string) {
	authToken := ""
	if conn.AuthEnv != "" {
		authToken = strings.TrimSpace(env[conn.AuthEnv])
	}
	client, err := newConnectorHTTPClient(conn.URL, defaultConnectorTimeout)
	if err != nil {
		return nil, "error", fmt.Sprintf("%s endpoint rejected: %s", conn.Name, clipString(redact.Text(err.Error()), 180))
	}
	defer client.CloseIdleConnections()
	initBody := map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params": map[string]any{
			"protocolVersion": "2025-03-26",
			"capabilities":    map[string]any{},
			"clientInfo":      map[string]string{"name": "linger-plugin-connector", "version": "1.0.0"},
		},
	}
	_, sessionID, statusCode, err := sendHTTPMCPRequest(ctx, client, conn.URL, authToken, "", initBody)
	if statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden {
		return nil, "authentication_required", fmt.Sprintf("%s rejected the configured API key (HTTP %d)", conn.Name, statusCode)
	}
	if err != nil {
		return nil, "error", fmt.Sprintf("%s handshake failed: %s", conn.Name, clipString(redact.Text(err.Error()), 180))
	}
	// Best-effort notifications/initialized.
	_, _, _, _ = sendHTTPMCPRequest(ctx, client, conn.URL, authToken, sessionID, map[string]any{
		"jsonrpc": "2.0",
		"method":  "notifications/initialized",
	})
	listRes, _, listStatus, err := sendHTTPMCPRequest(ctx, client, conn.URL, authToken, sessionID, map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/list",
		"params":  map[string]any{},
	})
	if listStatus == http.StatusUnauthorized || listStatus == http.StatusForbidden {
		return nil, "authentication_required", fmt.Sprintf("%s rejected the configured API key (HTTP %d)", conn.Name, listStatus)
	}
	if err != nil {
		return nil, "error", fmt.Sprintf("%s tools/list failed: %s", conn.Name, clipString(redact.Text(err.Error()), 180))
	}
	return parseMCPToolList(listRes), "ready", ""
}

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

// HasActiveConnectors reports whether at least one enabled plugin on this
// Computer currently exposes a ready MCP connector.
func (m *Manager) HasActiveConnectors() bool {
	if m == nil {
		return false
	}
	m.cacheMu.Lock()
	defer m.cacheMu.Unlock()
	for _, item := range m.active {
		if !item.enabled {
			continue
		}
		for _, conn := range item.connectors {
			if conn.status == "ready" && len(conn.tools) > 0 {
				return true
			}
		}
	}
	return false
}

// BindMCPConnectors mounts all ready plugin MCP connectors into an Agent
// Operation's mcpproxy.Set over isolated loopback HTTP bridges.
func (m *Manager) BindMCPConnectors(
	ctx context.Context,
	identity mcpproxy.OperationIdentity,
	set *mcpproxy.Set,
) error {
	if m == nil || set == nil {
		return nil
	}
	m.cacheMu.Lock()
	ids := make([]string, 0, len(m.active))
	for id := range m.active {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	var activeConns []resolvedConnector
	for _, id := range ids {
		item := m.active[id]
		if !item.enabled {
			continue
		}
		for _, conn := range item.connectors {
			if conn.status == "ready" && len(conn.tools) > 0 {
				grant := item.grant
				stdioGeneration := m.stdioGeneration
				connectorID := conn.spec.ID
				conn.authorized = func() bool {
					m.cacheMu.Lock()
					defer m.cacheMu.Unlock()
					if conn.spec.Transport == "stdio" && m.stdioGeneration != stdioGeneration {
						return false
					}
					current := m.active[id]
					if !current.enabled || current.grant != grant {
						return false
					}
					return slices.ContainsFunc(current.connectors, func(c resolvedConnector) bool {
						return c.spec.ID == connectorID && c.status == "ready" && c.executablePath == conn.executablePath
					})
				}
				activeConns = append(activeConns, conn)
			}
		}
	}
	m.cacheMu.Unlock()

	if len(activeConns) == 0 {
		return nil
	}

	usedNames := map[string]bool{"computer": true, "browser": true, "teamhub": true}
	var opened []*connectorBridgeServer
	for _, conn := range activeConns {
		namespace := conn.spec.ID
		if usedNames[namespace] {
			namespace = conn.pluginID + "_" + conn.spec.ID
		}
		if usedNames[namespace] {
			continue
		}
		usedNames[namespace] = true

		bridge, err := openConnectorBridgeServer(ctx, identity, conn)
		if err != nil {
			for _, prev := range opened {
				_ = prev.close()
			}
			return err
		}
		opened = append(opened, bridge)
		names := make([]string, 0, len(conn.tools))
		for _, t := range conn.tools {
			names = append(names, t.Name)
		}
		if addErr := set.AddLocal(mcpproxy.LocalBinding{
			Name:      namespace,
			URL:       bridge.url,
			ToolNames: names,
			WaitReady: bridge.waitReady,
			Close:     bridge.close,
		}); addErr != nil {
			for _, prev := range opened {
				_ = prev.close()
			}
			return addErr
		}
	}
	return nil
}

type connectorBridgeServer struct {
	server    *http.Server
	url       string
	path      string
	ctx       context.Context
	cancel    context.CancelFunc
	identity  mcpproxy.OperationIdentity
	connector resolvedConnector
	ready     chan struct{}
	readyOnce sync.Once

	mu              sync.Mutex
	stdioSession    *stdioMCPSession
	httpClient      *http.Client
	httpSession     string
	httpInitialized bool
	closeOnce       sync.Once
}

func openConnectorBridgeServer(
	parent context.Context,
	identity mcpproxy.OperationIdentity,
	conn resolvedConnector,
) (*connectorBridgeServer, error) {
	var httpClient *http.Client
	if conn.spec.Transport == "http" {
		var clientErr error
		httpClient, clientErr = newConnectorHTTPClient(conn.spec.URL, connectorCallTimeout)
		if clientErr != nil {
			return nil, clientErr
		}
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		if httpClient != nil {
			httpClient.CloseIdleConnections()
		}
		return nil, err
	}
	ctx, cancel := context.WithCancel(parent)
	b := &connectorBridgeServer{
		path:       "/mcp/" + rand.Text(),
		ctx:        ctx,
		cancel:     cancel,
		identity:   identity,
		connector:  conn,
		ready:      make(chan struct{}),
		httpClient: httpClient,
	}
	b.url = "http://" + listener.Addr().String() + b.path
	b.server = &http.Server{
		Handler:           http.HandlerFunc(b.handle),
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() { _ = b.server.Serve(listener) }()
	return b, nil
}

func (b *connectorBridgeServer) waitReady(ctx context.Context) error {
	select {
	case <-b.ready:
		return nil
	case <-ctx.Done():
		return context.Cause(ctx)
	case <-b.ctx.Done():
		return context.Cause(b.ctx)
	}
}

func (b *connectorBridgeServer) close() error {
	var closeErr error
	b.closeOnce.Do(func() {
		b.cancel()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = b.server.Shutdown(shutdownCtx)
		if b.httpClient != nil {
			b.httpClient.CloseIdleConnections()
		}
		b.mu.Lock()
		session := b.stdioSession
		b.stdioSession = nil
		b.mu.Unlock()
		if session != nil {
			closeErr = session.close()
		}
	})
	return closeErr
}

func (b *connectorBridgeServer) handle(w http.ResponseWriter, r *http.Request) {
	if r.URL.EscapedPath() != b.path || r.Header.Get("Origin") != "" {
		http.Error(w, "Invalid local connector authority", http.StatusForbidden)
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if b.ctx.Err() != nil {
		http.Error(w, "Operation is no longer active", http.StatusGone)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxMCPFrameBytes+1))
	if err != nil || len(body) > maxMCPFrameBytes {
		http.Error(w, "Invalid connector request", http.StatusBadRequest)
		return
	}
	var request struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Method  string          `json:"method"`
		Params  json.RawMessage `json:"params"`
	}
	if json.Unmarshal(body, &request) != nil || request.JSONRPC != "2.0" {
		http.Error(w, "Invalid MCP envelope", http.StatusBadRequest)
		return
	}
	if len(request.ID) == 0 {
		w.WriteHeader(http.StatusAccepted)
		return
	}

	var result any
	var callErr error
	switch request.Method {
	case "initialize":
		result = map[string]any{
			"protocolVersion": "2025-03-26",
			"capabilities":    map[string]any{"tools": map[string]any{"listChanged": false}},
			"serverInfo":      map[string]string{"name": b.connector.spec.Name, "version": "1.0.0"},
		}
	case "ping":
		result = map[string]any{}
	case "tools/list":
		result = map[string]any{"tools": b.connector.tools}
	case "tools/call":
		callCtx, cancel := context.WithTimeout(r.Context(), connectorCallTimeout)
		defer cancel()
		if callErr = b.checkDispatch(callCtx); callErr != nil {
			break
		}
		if b.identity.BeforeToolCall != nil {
			if gateErr := b.identity.BeforeToolCall(); gateErr != nil {
				callErr = gateErr
				break
			}
		}
		var params map[string]any
		if json.Unmarshal(request.Params, &params) != nil {
			callErr = errors.New("Invalid tool call parameters")
			break
		}
		name, _ := params["name"].(string)
		if !slices.ContainsFunc(b.connector.tools, func(tool mcpToolDef) bool { return tool.Name == name }) {
			callErr = errors.New("Tool not advertised by this connector")
			break
		}
		rawResult, forwardErr := b.forwardToolCall(callCtx, params)
		cancel()
		if forwardErr != nil {
			callErr = forwardErr
		} else {
			result = rawResult
		}
	default:
		b.writeRPCError(w, request.ID, -32601, "Method not found")
		return
	}

	w.Header().Set("Content-Type", "application/json")
	if callErr != nil {
		message := redact.Text(callErr.Error())
		outcome := "not_dispatched"
		var refusal rpcRefusal
		switch {
		case errors.Is(callErr, errOutcomeUnknown):
			outcome = "unknown"
		case errors.As(callErr, &refusal):
			outcome = "failed"
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0",
			"id":      request.ID,
			"result": map[string]any{
				"isError":           true,
				"structuredContent": map[string]string{"outcome": outcome, "error": message},
				"content":           []map[string]string{{"type": "text", "text": message}},
			},
		})
	} else {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0",
			"id":      request.ID,
			"result":  result,
		})
	}
	if request.Method == "tools/list" {
		b.readyOnce.Do(func() { close(b.ready) })
	}
}

func (b *connectorBridgeServer) writeRPCError(w http.ResponseWriter, id json.RawMessage, code int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"error":   map[string]any{"code": code, "message": msg},
	})
}

var errRevoked = errors.New("connector authorization changed")
var errOutcomeUnknown = errors.New("tool outcome is unknown. Check the external result before retrying")

type rpcRefusal string

func (e rpcRefusal) Error() string { return string(e) }

func toolResult(raw json.RawMessage, err error) (json.RawMessage, error) {
	if err == nil && len(raw) > 0 {
		return raw, nil
	}
	var refusal rpcRefusal
	if errors.As(err, &refusal) {
		return nil, refusal
	}
	return nil, errOutcomeUnknown
}

// A lazy handshake can outlive reconciliation or a grant. Check again at dispatch.
func (b *connectorBridgeServer) checkDispatch(ctx context.Context) error {
	if b.identity.BeforeRequest != nil {
		if err := b.identity.BeforeRequest(ctx); err != nil {
			return err
		}
	}
	if !b.connector.authorized() {
		return errRevoked
	}
	return ctx.Err()
}

func (b *connectorBridgeServer) forwardToolCall(ctx context.Context, params map[string]any) (json.RawMessage, error) {
	if b.connector.spec.Transport == "http" {
		b.mu.Lock()
		sessionID := b.httpSession
		initialized := b.httpInitialized
		b.mu.Unlock()
		authToken := ""
		if b.connector.spec.AuthEnv != "" {
			authToken = strings.TrimSpace(b.connector.env[b.connector.spec.AuthEnv])
		}
		if !initialized {
			_, nextSession, _, initErr := sendHTTPMCPRequest(ctx, b.httpClient, b.connector.spec.URL, authToken, "", map[string]any{
				"jsonrpc": "2.0",
				"id":      1,
				"method":  "initialize",
				"params": map[string]any{
					"protocolVersion": "2025-03-26",
					"capabilities":    map[string]any{},
					"clientInfo":      map[string]string{"name": "linger-plugin-connector", "version": "1.0.0"},
				},
			})
			if initErr != nil {
				return nil, initErr
			}
			_, _, _, _ = sendHTTPMCPRequest(ctx, b.httpClient, b.connector.spec.URL, authToken, nextSession, map[string]any{
				"jsonrpc": "2.0",
				"method":  "notifications/initialized",
			})
			b.mu.Lock()
			if !b.httpInitialized {
				b.httpSession = nextSession
				b.httpInitialized = true
			}
			sessionID = b.httpSession
			b.mu.Unlock()
		}
		if err := b.checkDispatch(ctx); err != nil {
			return nil, err
		}
		res, _, _, err := sendHTTPMCPRequest(ctx, b.httpClient, b.connector.spec.URL, authToken, sessionID, map[string]any{
			"jsonrpc": "2.0",
			"id":      2,
			"method":  "tools/call",
			"params":  params,
		})
		return toolResult(res, err)
	}

	b.mu.Lock()
	session := b.stdioSession
	if session != nil {
		select {
		case <-session.closed:
			session = nil
			b.stdioSession = nil
		default:
		}
	}
	if session == nil {
		if !b.connector.authorized() {
			b.mu.Unlock()
			return nil, errRevoked
		}
		started, err := startStdioMCPSession(b.ctx, b.connector.executablePath, b.connector.spec.Args, b.connector.env)
		if err != nil {
			b.mu.Unlock()
			return nil, err
		}
		session = started
		b.stdioSession = session
	}
	b.mu.Unlock()
	if err := b.checkDispatch(ctx); err != nil {
		return nil, err
	}
	return toolResult(session.call(ctx, "tools/call", params))
}

type stdioMCPSession struct {
	cmd     *exec.Cmd
	stdin   io.WriteCloser
	nextID  atomic.Int64
	writeMu sync.Mutex
	pendMu  sync.Mutex
	pending map[int64]chan stdioRPCResult
	closed  chan struct{}
	once    sync.Once
}

type stdioRPCResult struct {
	result json.RawMessage
	err    error
}

func startStdioMCPSession(ctx context.Context, execPath string, args []string, env map[string]string) (*stdioMCPSession, error) {
	inv := native.NewInvocation(execPath, nil).WithEnvironment(env)
	cmd := exec.CommandContext(ctx, inv.Program, inv.Args(args...)...)
	cmd.Env = inv.Env
	cmd.Cancel = func() error { return process.Signal(cmd, syscall.SIGKILL) }
	process.Prepare(cmd)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		return nil, err
	}
	s := &stdioMCPSession{
		cmd:     cmd,
		stdin:   stdin,
		pending: map[int64]chan stdioRPCResult{},
		closed:  make(chan struct{}),
	}
	go s.readLoop(stdout)

	initCtx, cancel := context.WithTimeout(ctx, defaultConnectorTimeout)
	defer cancel()
	_, err = s.call(initCtx, "initialize", map[string]any{
		"protocolVersion": "2025-03-26",
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]string{"name": "linger-plugin-connector", "version": "1.0.0"},
	})
	if err != nil {
		_ = s.close()
		return nil, err
	}
	_ = s.notify("notifications/initialized", map[string]any{})
	return s, nil
}

func (s *stdioMCPSession) readLoop(stdout io.Reader) {
	defer func() {
		s.once.Do(func() { close(s.closed) })
		s.pendMu.Lock()
		for id, ch := range s.pending {
			ch <- stdioRPCResult{err: errors.New("MCP stdio server closed")}
			delete(s.pending, id)
		}
		s.pendMu.Unlock()
	}()
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 64*1024), maxMCPFrameBytes)
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 || line[0] != '{' {
			continue
		}
		var frame struct {
			ID     *int64          `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  *struct {
				Code    int    `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal(line, &frame) != nil || frame.ID == nil {
			continue
		}
		s.pendMu.Lock()
		ch, ok := s.pending[*frame.ID]
		if ok {
			delete(s.pending, *frame.ID)
		}
		s.pendMu.Unlock()
		if !ok {
			continue
		}
		if frame.Error != nil {
			ch <- stdioRPCResult{err: rpcRefusal(frame.Error.Message)}
		} else {
			ch <- stdioRPCResult{result: append(json.RawMessage(nil), frame.Result...)}
		}
	}
}

func (s *stdioMCPSession) notify(method string, params any) error {
	payload, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"method":  method,
		"params":  params,
	})
	if err != nil {
		return err
	}
	payload = append(payload, '\n')
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err = s.stdin.Write(payload)
	return err
}

func (s *stdioMCPSession) call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	id := s.nextID.Add(1)
	ch := make(chan stdioRPCResult, 1)
	s.pendMu.Lock()
	select {
	case <-s.closed:
		s.pendMu.Unlock()
		return nil, errors.New("MCP stdio server is closed")
	default:
	}
	s.pending[id] = ch
	s.pendMu.Unlock()

	payload, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
		"params":  params,
	})
	if err != nil {
		s.pendMu.Lock()
		delete(s.pending, id)
		s.pendMu.Unlock()
		return nil, err
	}
	payload = append(payload, '\n')
	s.writeMu.Lock()
	_, writeErr := s.stdin.Write(payload)
	s.writeMu.Unlock()
	if writeErr != nil {
		s.pendMu.Lock()
		delete(s.pending, id)
		s.pendMu.Unlock()
		return nil, writeErr
	}

	select {
	case res := <-ch:
		return res.result, res.err
	case <-ctx.Done():
		s.pendMu.Lock()
		delete(s.pending, id)
		s.pendMu.Unlock()
		return nil, ctx.Err()
	}
}

func (s *stdioMCPSession) close() error {
	s.once.Do(func() { close(s.closed) })
	_ = s.stdin.Close()
	_ = process.Signal(s.cmd, syscall.SIGKILL)
	done := make(chan error, 1)
	go func() { done <- s.cmd.Wait() }()
	select {
	case <-done:
		return nil
	case <-time.After(2 * time.Second):
		return mcpproxy.ErrCleanupUnconfirmed
	}
}
