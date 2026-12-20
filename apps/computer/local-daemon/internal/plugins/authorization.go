package plugins

import (
	"context"
	"encoding/json"
	"slices"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// Only local stdio servers can advertise this extension. The browser URL
// and device code never enter an Agent's tool list or the control plane.
func browserAuthorizationState(raw json.RawMessage) string {
	var init struct {
		Capabilities struct {
			Experimental struct {
				Authorization struct {
					State string `json:"state"`
				} `json:"io.linger/authorization"`
			} `json:"experimental"`
		} `json:"capabilities"`
	}
	if json.Unmarshal(raw, &init) == nil {
		state := init.Capabilities.Experimental.Authorization.State
		switch state {
		case "required", "partial", "ready":
			return state
		}
	}
	return ""
}

type connectorKey struct{ plugin, connector string }
type browserAuthorization struct {
	grant  uint64
	cancel context.CancelFunc
	failed bool
	http   bool
}

// Close stops outstanding sign-ins when this Computer exits.
func (m *Manager) Close() {
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	m.wrappingKey = nil
	m.oauthClient.CloseIdleConnections()
	for key, job := range m.authorizations {
		job.cancel()
		delete(m.authorizations, key)
	}
}

// Called under writeMu after matching the installed package fingerprint.
func (m *Manager) authorizeConnector(p resolvedPlugin, id string, allow bool) (wire.PluginDiagnostic, error) {
	if p.diagnostic.Enabled {
		for _, c := range p.connectors {
			if c.spec.ID != id || (c.spec.Transport == "stdio" && !allow) || c.diagnostic.Authorization == "" {
				continue
			}
			key := connectorKey{p.spec.ID, id}
			if job := m.authorizations[key]; job == nil || job.failed {
				// A first HTTP login will need to save a grant even when the
				// connector has no credentials yet. Stdio handles its own login.
				isHTTP := c.spec.Transport == "http"
				if isHTTP && m.vaultUnavailable {
					if _, err := m.retryVault(); err != nil {
						return wire.PluginDiagnostic{}, err
					}
					if m.vaultUnavailable {
						return wire.PluginDiagnostic{}, lockedCredentialsError()
					}
				}
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
				job = &browserAuthorization{grant: p.grant, cancel: cancel, http: isHTTP}
				m.authorizations[key] = job
				m.mutationSeq++
				go m.runAuthorization(ctx, key, job, c)
			}
			m.projectAuthorization(&p)
			return m.ownerDiagnostic(p), nil
		}
	}
	return wire.PluginDiagnostic{}, &PluginError{Code: CodeInvalidConfig, Message: "Enable a connector that supports browser authorization first."}
}

func (m *Manager) runAuthorization(ctx context.Context, key connectorKey, job *browserAuthorization, c resolvedConnector) {
	var grant oauthGrant
	ok := false
	if job.http {
		if c.diagnostic.Authorization == "ready" {
			c.challenge = probeHTTPMCP(ctx, c.spec, "").challenge
		}
		var err error
		grant, err = m.browserLogin(ctx, c.spec.URL, c.challenge)
		if err == nil {
			result := probeHTTPMCP(ctx, c.spec, grant.Access)
			ok = result.status == "ready" && len(result.tools) > 0
		}
	} else {
		session, err := startStdioMCPSession(ctx, c.executablePath, c.spec.Args, c.env)
		if err == nil {
			if session.authorization != "" && ctx.Err() == nil {
				_, err = session.call(ctx, "io.linger/authorize", struct{}{})
				ok = err == nil
			}
			_ = session.close()
		}
	}
	defer job.cancel()
	m.writeMu.Lock()
	if m.authorizations[key] != job {
		m.writeMu.Unlock()
		return
	}
	if ok && ctx.Err() == nil && !job.http && len(c.denied) > 0 {
		state, err := m.loadGrants()
		entry := state.Plugins[key.plugin]
		ok = err == nil && entry.enabled() && m.active[key.plugin].grant == job.grant && m.authorizations[key] == job
		if ok {
			delete(entry.AccessIssues, key.connector)
			ok = m.writeStore(state) == nil
		}
	}
	if ok && ctx.Err() == nil && (!job.http || m.saveOAuth(key, job, grant)) {
		delete(m.authorizations, key)
	} else {
		job.failed = true
	}
	// Only a fresh tools/list can grant tools. Discard probes racing completion.
	m.mutationSeq++
	m.probes.forget(key.plugin)
	m.lastScan = time.Time{}
	m.writeMu.Unlock()
	if m.onChanged != nil {
		refresh, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		m.onChanged(refresh)
	}
}

func (m *Manager) reconcileAuthorizations(next map[string]resolvedPlugin, allow bool) {
	for key, job := range m.authorizations {
		p := next[key.plugin]
		if (!allow && !job.http) || !p.diagnostic.Enabled || p.grant != job.grant {
			job.cancel()
			delete(m.authorizations, key)
		}
	}
	if len(m.authorizations) == 0 {
		return
	}
	for id, p := range next {
		m.projectAuthorization(&p)
		next[id] = p
	}
}

func (m *Manager) projectAuthorization(p *resolvedPlugin) {
	p.diagnostic.Connectors = slices.Clone(p.diagnostic.Connectors)
	for i := range p.diagnostic.Connectors {
		c := &p.diagnostic.Connectors[i]
		c.AuthorizationAttempt = ""
		if job := m.authorizations[connectorKey{p.spec.ID, c.ID}]; job != nil {
			c.AuthorizationAttempt = "pending"
			if job.failed {
				c.AuthorizationAttempt = "failed"
			}
		}
	}
}
