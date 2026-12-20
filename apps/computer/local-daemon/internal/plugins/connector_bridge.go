package plugins

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

// Keep the server name stable across installs and leave room for the tool
// suffix. The runtime reserves "__" as a separator. AddLocal rejects collisions.
func connectorNamespace(plugin, connector string) string {
	digest := sha256.Sum256([]byte(plugin + "\x00" + connector))
	return fmt.Sprintf("%.12s-%x", strings.ReplaceAll(connector, "_", "-"), digest[:6])
}

// HasActiveConnectors reports whether at least one enabled plugin on this
// Computer can expose tools or an owner connection action.
func (m *Manager) HasActiveConnectors() bool {
	if m == nil {
		return false
	}
	m.cacheMu.Lock()
	defer m.cacheMu.Unlock()
	for _, item := range m.active {
		if !item.diagnostic.Enabled {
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
		if !item.diagnostic.Enabled {
			continue
		}
		for _, conn := range item.connectors {
			if conn.bindable() {
				conn.binding = &connectorBinding{manager: m, grant: item.grant, stdioGeneration: m.stdioGeneration, session: conn.oauth.ID}
				conn.binding.link = fmt.Sprintf(`[Connect](/mcp/%s/%s/%s/%s "linger:connect")`, m.computerID, id, conn.spec.ID, item.spec.fingerprint)
				if conn.needsLogin() {
					conn.binding.loginOnly = true
					conn.binding.session = ""
					conn.tools = connectionTools()
				} else if conn.offersLogin() {
					conn.offerGrantAction()
				}
				activeConns = append(activeConns, conn)
			}
		}
	}
	m.cacheMu.Unlock()

	if len(activeConns) == 0 {
		return nil
	}

	var opened []*connectorBridgeServer
	for _, conn := range activeConns {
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
			Name:      connectorNamespace(conn.pluginID, conn.spec.ID),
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

	mu           sync.Mutex
	stdioSession *stdioMCPSession
	httpClient   *http.Client
	httpSession  *httpMCPSession
	closeOnce    sync.Once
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
		BaseContext:       func(net.Listener) context.Context { return ctx },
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
		result = map[string]any{"tools": b.connector.visibleTools()}
	case "tools/call":
		callCtx, cancel := context.WithTimeout(r.Context(), connectorCallTimeout)
		defer cancel()
		if callErr = b.checkDispatch(callCtx, ""); callErr != nil {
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
		if !b.connector.offers(name) {
			callErr = errors.New("Tool not advertised by this connector")
			break
		}
		if name == b.connector.binding.grantTool {
			if c, ok := b.connector.current(); !ok || !c.offersLogin() {
				callErr = errRevoked
				break
			}
			result = loginText("Send this exact Markdown privately to the owner with teamhub message direct. Do not replay this request.\n" + b.connector.binding.link)
		} else if b.connector.binding.loginOnly {
			result, callErr = b.connectAndCall(callCtx, name, params)
		} else {
			result, callErr = b.forwardToolCall(callCtx, params)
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
		detail := map[string]string{"outcome": outcome, "error": message}
		var action ownerAction
		if errors.As(callErr, &action) {
			detail["authorization"] = action.state
			detail["connection"] = b.connector.binding.link
			message += " Send this exact Markdown privately to the owner with teamhub message direct. Do not replay this request.\n" + b.connector.binding.link
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0",
			"id":      request.ID,
			"result": map[string]any{
				"isError":           true,
				"structuredContent": detail,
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
func (b *connectorBridgeServer) checkDispatch(ctx context.Context, tool string) error {
	if b.identity.BeforeRequest != nil {
		if err := b.identity.BeforeRequest(ctx); err != nil {
			return err
		}
	}
	current, ok := b.connector.current()
	if !ok || (tool != "" && !current.offers(tool)) {
		return errRevoked
	}
	return ctx.Err()
}

func (b *connectorBridgeServer) forwardToolCall(ctx context.Context, params map[string]any) (json.RawMessage, error) {
	name, _ := params["name"].(string)
	current, ok := b.connector.current()
	if !ok || !current.offers(name) {
		return nil, errRevoked
	}
	if current.spec.Transport == "http" {
		if current.oauth.expiring() {
			renewed, err := b.connector.binding.manager.renewBinding(ctx, current)
			if errors.Is(err, errLoginRequired) {
				return nil, ownerAction{errLoginRequired, "expired"}
			}
			if err != nil {
				return nil, err
			}
			current.oauth = renewed
		}
		authToken := current.httpToken()
		session, requestID, err := b.nextHTTPRequest(ctx, authToken)
		if err != nil {
			return nil, b.handleHTTPRefusal(ctx, current, name, err)
		}
		if err := b.checkDispatch(ctx, name); err != nil {
			return nil, err
		}
		res, _, err := sendHTTPMCPRequest(ctx, b.httpClient, b.connector.spec.URL, authToken, session.id, mcpRequest{ID: requestID, Method: "tools/call", Params: params})
		var rejected *mcpAuthError
		if errors.Is(err, errHTTPSessionExpired) || (errors.As(err, &rejected) && rejected.status == http.StatusUnauthorized) {
			// A late refusal cannot retire the replacement, even if the server reused its ID.
			b.mu.Lock()
			if b.httpSession == session {
				b.httpSession = nil
			}
			b.mu.Unlock()
		}
		if rejected != nil {
			return nil, b.handleHTTPRefusal(ctx, current, name, err)
		}
		if err == nil {
			current.confirmTool(ctx, name, res)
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
			return nil, b.handleStdioRefusal(ctx, current, name, err)
		}
		session = started
		b.stdioSession = session
	}
	b.mu.Unlock()
	if err := b.checkDispatch(ctx, name); err != nil {
		return nil, err
	}
	result, err := session.call(ctx, "tools/call", params)
	if errors.Is(err, errConnectorSignIn) {
		b.mu.Lock()
		if b.stdioSession == session {
			b.stdioSession = nil
		}
		b.mu.Unlock()
		_ = session.close()
		return nil, b.handleStdioRefusal(ctx, current, name, err)
	}
	if err == nil {
		current.confirmTool(ctx, name, result)
	}
	return toolResult(result, err)
}

type httpMCPSession struct {
	id        string
	bearer    [32]byte
	requestID int64
}

// Concurrent first calls share one handshake per bearer. Never replay a dispatched call.
func (b *connectorBridgeServer) nextHTTPRequest(ctx context.Context, token string) (*httpMCPSession, int64, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	bearer := sha256.Sum256([]byte(token))
	if b.httpSession == nil || b.httpSession.bearer != bearer {
		id, err := initializeHTTPMCP(ctx, b.httpClient, b.connector.spec.URL, token)
		if err != nil {
			return nil, 0, err
		}
		b.httpSession = &httpMCPSession{id: id, bearer: bearer, requestID: 1}
	}
	b.httpSession.requestID++
	return b.httpSession, b.httpSession.requestID, nil
}
