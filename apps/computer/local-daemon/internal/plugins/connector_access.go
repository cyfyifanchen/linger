package plugins

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"maps"
	"net/http"
	"slices"
	"strings"
)

// Refusal of one tool says nothing about the other tools returned by the same server.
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

// Retry only the unresolved challenges for this account. Some issuers
// replace the entire grant with the set requested at reconsent.
func (issue accessIssue) requestedScope(granted string) string {
	scopes := strings.Fields(granted)
	if issue.State == "required" || len(issue.Tools) == 0 {
		scopes = append(scopes, strings.Fields(issue.Scope)...)
	}
	for _, gap := range issue.Tools {
		scopes = append(scopes, strings.Fields(gap.Scope)...)
	}
	slices.Sort(scopes)
	return strings.Join(slices.Compact(scopes), " ")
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
	issue.Scope = ""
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

// A write failure must not erase the owner's recovery action on the next
// scan. Carry only denials, scoped to the live grant until a successful save.
type pendingAccess struct {
	grant   uint64
	session string
	issue   accessIssue
}

func (m *Manager) restorePendingAccess(state storedState) {
	for key, pending := range m.pendingAccess {
		entry := state.Plugins[key.plugin]
		live := m.active[key.plugin]
		if !entry.enabled() || live.grant != pending.grant || live.spec.fingerprint != entry.Fingerprint || entry.OAuth[key.connector].ID != pending.session {
			delete(m.pendingAccess, key)
			continue
		}
		issue := pending.issue
		issue.Tools = maps.Clone(issue.Tools)
		entry.setAccessIssue(key.connector, issue)
		state.Plugins[key.plugin] = entry
	}
}

// Only a response from the current grant can change its diagnostics.
// A nil refusal represents a successful call of a previously denied tool.
func (m *Manager) recordToolAccess(ctx context.Context, c resolvedConnector, name string, refusal error) error {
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
	if refusal == nil {
		if _, ok := issue.Tools[name]; !ok {
			return nil
		}
		delete(issue.Tools, name)
		issue.projectTools()
	} else {
		var auth *mcpAuthError
		if errors.As(refusal, &auth) {
			issue.Metadata, issue.Scope = "", ""
			if len(auth.challenge.metadata)+len(auth.challenge.scope) <= 4096 {
				issue.Metadata, issue.Scope = auth.challenge.metadata, auth.challenge.scope
			}
		}
		if auth == nil || auth.status == http.StatusForbidden {
			if issue.Tools == nil {
				issue.Tools = make(map[string]toolDenial)
			}
			if _, exists := issue.Tools[name]; !exists && len(issue.Tools) >= maxConnectorTools {
				return nil
			}
			issue.Tools[name] = toolDenial{Scope: issue.Scope}
			issue.projectTools()
		} else {
			issue.State = "required"
		}
	}
	if c.spec.Transport == "stdio" && len(issue.Tools) > 0 {
		issue.State = "required"
	}
	entry.setAccessIssue(id, issue)
	state.Plugins[c.pluginID] = entry
	key := connectorKey{c.pluginID, id}
	if err = m.writeStore(state); err != nil {
		if refusal == nil {
			return err
		}
		if m.pendingAccess == nil {
			m.pendingAccess = make(map[connectorKey]pendingAccess)
		}
		m.pendingAccess[key] = pendingAccess{grant: c.binding.grant, session: c.oauth.ID, issue: issue}
		slog.Warn("local_plugin.access_save_failed", "plugin_id", c.pluginID, "connector_id", id)
	}
	if c.spec.Transport == "stdio" {
		m.probes.forget(c.pluginID)
	}
	m.updateConnector(key, c.oauth.ID, state.AllowUnverified, func(next *resolvedConnector) {
		next.applyAccessIssue(issue)
		// Fence the refused session. Only a fresh listing may offer a retry.
		if c.spec.Transport == "stdio" && refusal != nil && c.diagnostic.Authorization != "" {
			next.requireLogin()
		}
	})
	return nil
}

func (c *resolvedConnector) applyAccessIssue(issue accessIssue) {
	c.denied = issue.Tools
	if c.spec.Transport == "stdio" {
		if len(issue.Tools) > 0 && len(c.tools) > 0 {
			if c.diagnostic.Authorization == "required" {
				c.requireLogin()
				return
			}
			c.diagnostic.Status = "authentication_required"
			if c.diagnostic.Authorization != "" {
				c.diagnostic.Authorization = "required"
			}
		} else if len(issue.Tools) == 0 && len(c.tools) > 0 && c.diagnostic.Status == "authentication_required" {
			c.diagnostic.Status = "ready"
			if c.diagnostic.Authorization != "" {
				c.diagnostic.Authorization = "ready"
			}
		}
		return
	}
	if issue.State != "" {
		if issue.Metadata != "" {
			c.challenge.metadata = issue.Metadata
		}
		c.challenge.scope = issue.requestedScope(c.oauth.Scope)
	}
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
