package plugins

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

// HasActiveConnectors reports whether at least one enabled plugin on this
// Computer can expose tools or an owner connection action.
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
			if conn.bindable() {
				return true
			}
		}
	}
	return false
}

// BindMCPConnectors mounts available plugin MCP connectors into an Agent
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
			if conn.bindable() {
				conn.binding = &connectorBinding{manager: m, grant: item.grant, stdioGeneration: m.stdioGeneration, session: conn.oauth.ID}
				if conn.needsLogin() {
					conn.binding.session = ""
					conn.binding.link = fmt.Sprintf("[Connect](/mcp/%s/%s/%s/%s \"linger:connect\")", m.computerID, id, conn.spec.ID, item.spec.fingerprint)
					conn.tools = connectionTools()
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
		var rawResult json.RawMessage
		var forwardErr error
		if b.connector.needsLogin() {
			rawResult, forwardErr = b.connectAndCall(callCtx, name, params)
		} else {
			rawResult, forwardErr = b.forwardToolCall(callCtx, params)
		}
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
		current, ok := b.connector.current()
		if !ok || current.status != "ready" || !slices.ContainsFunc(current.tools, func(tool mcpToolDef) bool { return tool.Name == params["name"] }) {
			return nil, errRevoked
		}
		authToken := current.oauth.Access
		if current.spec.AuthEnv != "" {
			authToken = strings.TrimSpace(current.env[current.spec.AuthEnv])
		}
		if current.oauth.expiring() {
			renewed, err := b.connector.binding.manager.renewBinding(ctx, current)
			if err != nil {
				return nil, err
			}
			current.oauth = renewed
			authToken = renewed.Access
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
				return nil, b.handleHTTPRefusal(ctx, current, initErr)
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
		var rejected *mcpAuthError
		if errors.As(err, &rejected) {
			return nil, b.handleHTTPRefusal(ctx, current, err)
		}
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
