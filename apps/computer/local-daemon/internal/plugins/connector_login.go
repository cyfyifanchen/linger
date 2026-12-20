package plugins

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"time"
)

// A binding is pinned to one reviewed package grant and one account. A
// connection started in this turn binds its first approved account once.
type connectorBinding struct {
	manager                *Manager
	grant, stdioGeneration uint64
	session                string // protected by the manager's cacheMu
	link                   string
	loginOnly              bool
	grantTool              string
}

func (c resolvedConnector) needsLogin() bool {
	switch c.diagnostic.Authorization {
	case "required", "expired", "partial":
		return !c.hasTools()
	}
	return false
}

func (c resolvedConnector) offersLogin() bool {
	return c.diagnostic.Authorization == "partial" || c.diagnostic.Authorization == "required"
}

func (c resolvedConnector) hasTools() bool {
	// A static stdio listing can be used to verify a login performed outside Linger.
	if c.spec.Transport == "stdio" && len(c.denied) > 0 {
		return len(c.tools) > 0
	}
	return (c.diagnostic.Status == "ready" || c.diagnostic.Status == "discovered") && len(c.tools) > 0
}

func (c resolvedConnector) bindable() bool {
	return c.needsLogin() || c.hasTools()
}

func (c resolvedConnector) offers(name string) bool {
	return slices.ContainsFunc(c.tools, func(tool mcpToolDef) bool { return tool.Name == name })
}

// A partial grant can still expose native tools, including one named connect.
func (c *resolvedConnector) offerGrantAction() {
	name := "connect"
	for i := 1; c.offers(name); i++ {
		name = "linger_connect_" + strconv.Itoa(i)
	}
	c.binding.grantTool = name
	c.tools = append(slices.Clone(c.tools), mcpToolDef{
		Name:        name,
		Description: "Request missing permissions from the owner. Send the returned Markdown privately. Do not replay a refused operation.",
		InputSchema: json.RawMessage(`{"type":"object","additionalProperties":false}`),
	})
}

// A turn can lose tools, but cannot gain a new entry point until the next binding.
func (c resolvedConnector) visibleTools() []mcpToolDef {
	current, ok := c.current()
	if !ok {
		return []mcpToolDef{}
	}
	if c.binding.loginOnly {
		return c.tools
	}
	tools := slices.DeleteFunc(slices.Clone(current.tools), func(t mcpToolDef) bool {
		return t.Name == c.binding.grantTool || !c.offers(t.Name)
	})
	if c.binding.grantTool != "" && current.offersLogin() {
		tools = append(tools, c.tools[len(c.tools)-1])
	}
	return tools
}

func (c resolvedConnector) current() (resolvedConnector, bool) {
	b := c.binding
	m := b.manager
	m.cacheMu.Lock()
	defer m.cacheMu.Unlock()
	plugin := m.active[c.pluginID]
	if !plugin.diagnostic.Enabled || plugin.grant != b.grant || (c.spec.Transport == "stdio" && m.stdioGeneration != b.stdioGeneration) {
		return resolvedConnector{}, false
	}
	for i, next := range plugin.connectors {
		if next.spec.ID != c.spec.ID || next.executablePath != c.executablePath || !next.bindable() {
			continue
		}
		if b.loginOnly && b.session == "" && next.hasTools() && next.oauth.ID != "" {
			b.session = next.oauth.ID
		}
		if (!b.loginOnly || b.session != "") && (next.oauth.ID != b.session || !next.hasTools()) {
			break
		}
		next.binding = b
		next.diagnostic.AuthorizationAttempt = plugin.diagnostic.Connectors[i].AuthorizationAttempt
		return next, true
	}
	return resolvedConnector{}, false
}

func (c resolvedConnector) authorized() bool { _, ok := c.current(); return ok }

// Runtimes may snapshot tools/list for an entire turn. After approval expose
// the freshly verified schemas to this turn, then use native tools next turn.
func connectionTools() []mcpToolDef {
	return []mcpToolDef{
		{Name: "connect", Description: "Connect this MCP server for a user request. First call without arguments. Send the returned Markdown unchanged with teamhub message direct to the owner, then call with wait=true. Do not open a URL yourself. After approval continue the original request with call_tool.", InputSchema: json.RawMessage(`{"type":"object","properties":{"wait":{"type":"boolean"}},"additionalProperties":false}`)},
		{Name: "call_tool", Description: "After connect succeeds, call one tool listed by connect using its exact name and arguments.", InputSchema: json.RawMessage(`{"type":"object","properties":{"name":{"type":"string"},"arguments":{"type":"object"}},"required":["name","arguments"],"additionalProperties":false}`)},
	}
}

func loginText(s string) json.RawMessage {
	raw, _ := json.Marshal(map[string]any{"content": []map[string]string{{"type": "text", "text": s}}})
	return raw
}

func (b *connectorBridgeServer) connectAndCall(ctx context.Context, name string, params map[string]any) (json.RawMessage, error) {
	args, _ := params["arguments"].(map[string]any)
	wait, _ := args["wait"].(bool)
	ctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	for {
		c, ok := b.connector.current()
		if !ok {
			return nil, errRevoked
		}
		if name == "call_tool" {
			requested, _ := args["name"].(string)
			arguments, valid := args["arguments"].(map[string]any)
			if !valid || !c.hasTools() || c.needsLogin() || !c.offers(requested) {
				return nil, errors.New("Connect first and select an authorized tool")
			}
			return b.forwardToolCall(ctx, map[string]any{"name": requested, "arguments": arguments})
		}
		if c.hasTools() && !c.needsLogin() {
			tools, _ := json.Marshal(c.tools)
			return loginText("Tools available. Authorization: " + c.diagnostic.Authorization + ". Continue with call_tool using these available tools: " + string(tools)), nil
		}
		if !wait {
			return loginText("Send this exact Markdown once with teamhub message direct to the owner, then immediately call connect with wait=true to continue. Only the owner can approve in Linger.\n" + b.connector.binding.link), nil
		}
		if c.diagnostic.AuthorizationAttempt == "failed" {
			return nil, errLoginRequired
		}
		select {
		case <-ctx.Done():
			return nil, errLoginRequired
		case <-b.ctx.Done():
			return nil, errRevoked
		case <-time.After(400 * time.Millisecond):
		}
	}
}

// Only the bridge can attach an owner action. The link identifies the
// reviewed package, never an authorization URL supplied by the MCP server.
type ownerAction struct {
	cause error
	state string
}

func (a ownerAction) Error() string { return a.cause.Error() }
func (a ownerAction) Unwrap() error { return a.cause }

func (b *connectorBridgeServer) handleStdioRefusal(ctx context.Context, c resolvedConnector, name string, err error) error {
	if !errors.Is(err, errConnectorSignIn) {
		return err
	}
	if changed := c.binding.manager.recordToolAccess(ctx, c, name, errConnectorSignIn); changed != nil {
		return changed
	}
	if c.diagnostic.Authorization == "" {
		return errLoginRequired
	}
	return ownerAction{errLoginRequired, "required"}
}

// Refused calls are never replayed. Return the recovery action in the
// same turn, even for Runtimes that snapshot tools/list on startup.
func (b *connectorBridgeServer) handleHTTPRefusal(ctx context.Context, c resolvedConnector, name string, err error) error {
	var auth *mcpAuthError
	if !errors.As(err, &auth) {
		return err
	}
	if auth.status == http.StatusUnauthorized && c.oauth.ID != "" {
		if _, err := c.binding.manager.renewBinding(ctx, c); err != nil {
			if errors.Is(err, errLoginRequired) {
				return ownerAction{errLoginRequired, "expired"}
			}
			return err
		}
		return errors.New("MCP session renewed. Retry the request")
	}
	browser := c.spec.AuthEnv == "" && publicEndpoint(c.spec.URL)
	const forbidden = rpcRefusal("The connected account lacks permission for this request.")
	if auth.status == http.StatusForbidden && (!browser || c.oauth.ID == "" && !auth.bearer) {
		return forbidden
	}
	if !browser && c.spec.AuthEnv == "" {
		return errLoginRequired
	}
	if err := c.binding.manager.recordToolAccess(ctx, c, name, auth); err != nil {
		if errors.Is(err, errRevoked) {
			return errRevoked
		}
		return errors.New("MCP access denied. Could not record the authorization state")
	}
	if auth.status == http.StatusForbidden {
		return ownerAction{forbidden, "partial"}
	}
	if browser {
		return ownerAction{errLoginRequired, "required"}
	}
	return errLoginRequired
}
