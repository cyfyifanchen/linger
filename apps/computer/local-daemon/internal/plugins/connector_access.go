package plugins

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
)

// Keep challenges with the sealed account. Refusal of one tool says
// nothing about the other tools returned by the same server.
type accessIssue struct {
	State    string                `json:"state"`
	Metadata string                `json:"metadata,omitempty"`
	Scope    string                `json:"scope,omitempty"`
	Tools    map[string]toolDenial `json:"tools,omitempty"`
}

type toolDenial struct {
	Scope      string `json:"scope,omitempty"`
	Unverified bool   `json:"unverified,omitempty"`
}

func (g oauthGrant) covers(scope string) bool {
	granted := strings.Fields(g.Scope)
	required := strings.Fields(scope)
	return len(required) > 0 && !slices.ContainsFunc(required, func(s string) bool { return !slices.Contains(granted, s) })
}

// A successful listing alone cannot prove a previously denied operation.
// Only new scope evidence or a successful user-requested call can do so.
func (issue *accessIssue) afterLogin(old, next oauthGrant) {
	for name, gap := range issue.Tools {
		switch {
		case next.covers(gap.Scope) && !old.covers(gap.Scope):
			delete(issue.Tools, name)
		default:
			gap.Unverified = gap.Scope == "" || next.Scope == "" || next.covers(gap.Scope)
			issue.Tools[name] = gap
		}
	}
	issue.projectTools()
}

func (issue *accessIssue) projectTools() {
	issue.State = ""
	for _, gap := range issue.Tools {
		if !gap.Unverified {
			issue.State = "partial"
			return
		}
		issue.State = "unverified"
	}
}

func (entry *storedPluginEntry) setAccessIssue(id string, issue accessIssue) {
	if issue.State == "" {
		delete(entry.AccessIssues, id)
		return
	}
	if entry.AccessIssues == nil {
		entry.AccessIssues = make(map[string]accessIssue)
	}
	entry.AccessIssues[id] = issue
}

// Only a response from the current grant can change its diagnostics.
// A nil refusal represents a successful call of a previously denied tool.
func (m *Manager) recordToolAccess(ctx context.Context, c resolvedConnector, name string, auth *mcpAuthError) error {
	m.writeMu.Lock()
	defer m.unlockAndNotify(ctx, m.mutationSeq)
	if !c.authorized() {
		return errRevoked
	}
	state, err := m.loadGrants()
	if err != nil {
		return err
	}
	entry := state.Plugins[c.pluginID]
	id := c.spec.ID
	current := entry.OAuth[id]
	if !entry.enabled() || entry.Fingerprint != m.active[c.pluginID].spec.fingerprint || current.ID != c.oauth.ID || current.Access != c.oauth.Access {
		return errRevoked
	}
	issue := entry.AccessIssues[id]
	if auth == nil {
		if _, ok := issue.Tools[name]; !ok {
			return nil
		}
		delete(issue.Tools, name)
		issue.projectTools()
	} else {
		if len(auth.challenge.metadata)+len(auth.challenge.scope) <= 4096 {
			issue.Metadata, issue.Scope = auth.challenge.metadata, auth.challenge.scope
		} else {
			issue.Metadata, issue.Scope = "", ""
		}
		if auth.status == http.StatusForbidden {
			if issue.Tools == nil {
				issue.Tools = make(map[string]toolDenial)
			}
			if _, exists := issue.Tools[name]; !exists && len(issue.Tools) >= maxConnectorTools {
				return nil
			}
			issue.Tools[name] = toolDenial{Scope: issue.Scope}
			issue.State = "partial"
		} else {
			issue.State = "required"
		}
	}
	entry.setAccessIssue(id, issue)
	state.Plugins[c.pluginID] = entry
	err = m.writeStore(state)
	if err != nil && auth == nil {
		return err
	}
	m.updateConnector(connectorKey{c.pluginID, id}, c.oauth.ID, state.AllowUnverified, func(next *resolvedConnector) {
		next.applyAccessIssue(issue)
	})
	return err
}

func (c *resolvedConnector) applyAccessIssue(issue accessIssue) {
	if c.spec.Transport != "http" {
		return
	}
	if issue.Metadata != "" || issue.Scope != "" {
		c.challenge = oauthChallenge{metadata: issue.Metadata, scope: issue.Scope}
	}
	c.denied = issue.Tools
	switch issue.State {
	case "partial", "unverified":
		// Older anonymous refusals were connector-wide with no way to recover.
		if c.hasTools() && (c.oauth.ID != "" || len(issue.Tools) > 0) {
			c.diagnostic.Authorization = issue.State
		}
	case "required", "expired":
		if c.diagnostic.Status == "error" {
			return
		}
		c.requireLogin()
		if c.spec.AuthEnv == "" && publicEndpoint(c.spec.URL) {
			c.diagnostic.Authorization = issue.State
		}
	case "":
		if c.hasTools() && len(c.denied) == 0 && (c.diagnostic.Authorization == "partial" || c.diagnostic.Authorization == "unverified") {
			c.diagnostic.Authorization = ""
			if c.oauth.ID != "" {
				c.diagnostic.Authorization = "ready"
			}
		}
	}
}

func (c *resolvedConnector) requireLogin() {
	c.diagnostic.Status = "authentication_required"
	c.diagnostic.ToolNames = []string{}
	c.tools = nil
}

// Stdio owns its credentials. Discard the cached listing on a structured
// sign-in error, letting the next probe observe a login made outside Linger.
func (m *Manager) stdioSignInRequired(ctx context.Context, c resolvedConnector) error {
	m.writeMu.Lock()
	defer m.unlockAndNotify(ctx, m.mutationSeq)
	if !c.authorized() {
		return errRevoked
	}
	m.probes.forget(c.pluginID)
	m.updateConnector(connectorKey{c.pluginID, c.spec.ID}, "", m.inventory.AllowUnverified, func(next *resolvedConnector) {
		next.requireLogin()
		if next.diagnostic.Authorization != "" {
			next.diagnostic.Authorization = "required"
		}
	})
	return nil
}

func (c resolvedConnector) confirmTool(ctx context.Context, name string, raw json.RawMessage) {
	if _, ok := c.denied[name]; !ok {
		return
	}
	var result struct {
		IsError bool              `json:"isError"`
		Content []json.RawMessage `json:"content"`
	}
	if json.Unmarshal(raw, &result) == nil && result.Content != nil && !result.IsError {
		// Never turn a completed business operation into a retryable failure.
		_ = c.binding.manager.recordToolAccess(ctx, c, name, nil)
	}
}
