package plugins

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"time"
)

// A binding is pinned to one reviewed package grant and one account. A
// connection started in this turn binds its first approved account once.
type connectorBinding struct {
	manager                *Manager
	grant, stdioGeneration uint64
	session                string // protected by the manager's cacheMu
	link                   string
}

func (c resolvedConnector) needsLogin() bool {
	return c.spec.Transport == "http" && c.diagnostic.Authorization == "required"
}

func (c resolvedConnector) bindable() bool {
	return c.needsLogin() || c.diagnostic.Status == "ready" && len(c.tools) > 0
}

func (c resolvedConnector) offers(name string) bool {
	return slices.ContainsFunc(c.tools, func(tool mcpToolDef) bool { return tool.Name == name })
}

// A turn can lose tools, but cannot gain a new entry point until the next binding.
func (c resolvedConnector) visibleTools() []mcpToolDef {
	current, ok := c.current()
	if !ok {
		return []mcpToolDef{}
	}
	if c.needsLogin() {
		return c.tools
	}
	return slices.DeleteFunc(slices.Clone(current.tools), func(t mcpToolDef) bool { return !c.offers(t.Name) })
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
		if b.link != "" && b.session == "" && next.diagnostic.Status == "ready" && next.oauth.ID != "" {
			b.session = next.oauth.ID
		}
		if (b.link == "" || b.session != "") && (next.oauth.ID != b.session || next.diagnostic.Status != "ready") {
			break
		}
		next.binding = b
		next.diagnostic.Authorization = plugin.diagnostic.Connectors[i].Authorization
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
			if !valid || c.diagnostic.Status != "ready" || c.oauth.ID == "" || !c.offers(requested) {
				return nil, errors.New("Connect first and select an authorized tool")
			}
			return b.forwardToolCall(ctx, map[string]any{"name": requested, "arguments": arguments})
		}
		if c.diagnostic.Status == "ready" && c.oauth.ID != "" {
			tools, _ := json.Marshal(c.tools)
			return loginText("Connected. Continue with call_tool using these available tools: " + string(tools)), nil
		}
		if !wait {
			return loginText("Send this exact Markdown once with teamhub message direct to the owner, then immediately call connect with wait=true to continue. Only the owner can approve in Linger.\n" + b.connector.binding.link), nil
		}
		if c.diagnostic.Authorization == "failed" {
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

// Do not automatically replay a tool call. Renew on an explicit refusal so
// that the next dispatch can use the new token or request a new login.
func (b *connectorBridgeServer) handleHTTPRefusal(ctx context.Context, c resolvedConnector, err error) error {
	var auth *mcpAuthError
	if !errors.As(err, &auth) || c.oauth.ID == "" {
		return err
	}
	if auth.status == http.StatusForbidden {
		return rpcRefusal("The connected account lacks permission for this request.")
	}
	if _, err := c.binding.manager.renewBinding(ctx, c); err != nil {
		return err
	}
	return errors.New("MCP session renewed. Retry the request")
}
