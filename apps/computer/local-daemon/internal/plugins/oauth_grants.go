package plugins

import (
	"context"
	"errors"
	"maps"
	"net/url"
	"slices"
	"time"
)

func (g oauthGrant) expiring() bool {
	return !g.Expires.IsZero() && time.Until(g.Expires) < 30*time.Second
}

type tokenRefresh struct {
	done  chan struct{}
	grant oauthGrant
	err   error
}

// Called with writeMu held. Only one caller can spend a rotating token.
// Never hold the inventory writer while waiting on the issuer or another caller.
func (m *Manager) renew(ctx context.Context, state storedState, key connectorKey, c ConnectorSpec) (oauthGrant, error) {
	entry := state.Plugins[key.plugin]
	current := entry.OAuth[key.connector]
	if job := m.refreshing[key]; job != nil {
		m.writeMu.Unlock()
		defer m.writeMu.Lock()
		select {
		case <-ctx.Done():
			return oauthGrant{}, ctx.Err()
		case <-job.done:
			if job.grant.ID != current.ID {
				return oauthGrant{}, errRevoked
			}
			return job.grant, job.err
		}
	}
	job := &tokenRefresh{done: make(chan struct{}), grant: current, err: errLoginRequired}
	m.refreshing[key] = job
	defer func() { delete(m.refreshing, key); close(job.done) }()
	if current.Refresh != "" {
		m.writeMu.Unlock()
		next, err := current.exchange(ctx, m.oauthClient, c.URL, url.Values{"grant_type": {"refresh_token"}, "refresh_token": {current.Refresh}})
		m.writeMu.Lock()
		job.grant, job.err = next, err
		if err != nil && !errors.Is(err, errLoginRequired) {
			return current, err
		}
		// A disconnect or new account wins. Preserve unrelated changes, including
		// disable: its rotated credential must still work if the owner enables it again.
		fresh, readErr := m.loadGrants()
		if readErr != nil {
			job.err = readErr
			return current, readErr
		}
		saved := fresh.Plugins[key.plugin]
		if saved.Fingerprint != entry.Fingerprint || saved.OAuth[key.connector] != current {
			job.err = errRevoked
			return current, job.err
		}
		state, entry = fresh, saved
	}
	if job.err == nil {
		entry.OAuth[key.connector] = job.grant
	} else {
		delete(entry.OAuth, key.connector)
		issue := entry.AccessIssues[key.connector]
		issue.State = "expired"
		entry.setAccessIssue(key.connector, issue)
		state.Plugins[key.plugin] = entry
	}
	if err := m.writeStore(state); err != nil {
		job.err = err
		return current, err
	}
	m.mutationSeq++
	m.lastScan = time.Time{}
	m.probes.forget(key.plugin)
	m.updateConnector(key, current.ID, state.AllowUnverified, func(c *resolvedConnector) {
		c.oauth = entry.OAuth[key.connector]
		c.diagnostic.HasSavedGrant = new(c.oauth.ID != "")
		if job.err != nil {
			c.applyAccessIssue(entry.AccessIssues[key.connector])
		}
	})
	return job.grant, job.err
}

// Token rotation keeps the session. Removing it stops existing bridges at
// their dispatch check, without revoking other connectors in the package.
func (m *Manager) updateConnector(key connectorKey, session string, allow bool, update func(*resolvedConnector)) {
	active := m.active[key.plugin]
	for i, conn := range active.connectors {
		if conn.spec.ID != key.connector || conn.oauth.ID != session {
			continue
		}
		active.connectors = slices.Clone(active.connectors)
		update(&active.connectors[i])
		active.diagnostic.Connectors = slices.Clone(active.diagnostic.Connectors)
		active.diagnostic.Connectors[i] = active.connectors[i].diagnostic
		if active.spec.Command == "" {
			active = active.evaluateToolsAndSkills(allow)
		}
		next := maps.Clone(m.active)
		next[key.plugin] = active
		m.publish(next, allow)
		return
	}
}

// Any attempted exchange releases the writer. Callers then re-read the store.
func (m *Manager) refreshExpired(ctx context.Context, state storedState, spec Spec) bool {
	entry := state.Plugins[spec.ID]
	if entry.Fingerprint != spec.fingerprint {
		return false
	}
	attempted := false
	for _, c := range spec.Connectors {
		if !entry.OAuth[c.ID].expiring() {
			continue
		}
		if attempted {
			latest, err := m.loadGrants()
			if err != nil {
				return true
			}
			state = latest
			entry = state.Plugins[spec.ID]
			if entry.Fingerprint != spec.fingerprint || !entry.enabled() {
				return true
			}
			if !entry.OAuth[c.ID].expiring() {
				continue
			}
		}
		_, _ = m.renew(ctx, state, connectorKey{spec.ID, c.ID}, c)
		attempted = true
	}
	return attempted
}

// Check a long-running binding against the same saved login, including a
// refresh a different Runtime already performed. Never adopt another account.
func (m *Manager) renewBinding(ctx context.Context, c resolvedConnector) (oauthGrant, error) {
	m.writeMu.Lock()
	defer m.unlockAndNotify(ctx, m.mutationSeq)
	if !c.authorized() {
		return oauthGrant{}, errRevoked
	}
	state, err := m.loadGrants()
	if err != nil {
		return oauthGrant{}, err
	}
	entry := state.Plugins[c.pluginID]
	current := entry.OAuth[c.spec.ID]
	if current.ID == "" || current.ID != c.oauth.ID || entry.Fingerprint != m.active[c.pluginID].spec.fingerprint || !entry.enabled() {
		return oauthGrant{}, errRevoked
	}
	// A later expiry alone cannot repair a 401 for the same bearer.
	if !current.expiring() && (c.oauth.expiring() || current.Access != c.oauth.Access) {
		return current, nil
	}
	renewed, err := m.renew(ctx, state, connectorKey{c.pluginID, c.spec.ID}, c.spec)
	if err == nil && !c.authorized() {
		return oauthGrant{}, errRevoked
	}
	return renewed, err
}

// A browser callback can arrive after disable, replacement or uninstall.
// Recheck the reviewed bytes and grant while the caller holds writeMu.
func (m *Manager) saveOAuth(key connectorKey, job *browserAuthorization, g oauthGrant) bool {
	active := m.active[key.plugin]
	spec := m.lookupSpecForConfigure(key.plugin)
	if !active.diagnostic.Enabled || active.grant != job.grant || spec == nil || spec.fingerprint != active.spec.fingerprint {
		return false
	}
	state, err := m.loadGrants()
	if err != nil {
		return false
	}
	entry := state.Plugins[key.plugin]
	if entry.Fingerprint != spec.fingerprint || !entry.enabled() {
		return false
	}
	if entry.OAuth == nil {
		entry.OAuth = make(map[string]oauthGrant)
	}
	// Retire the previous session before the new login becomes durable.
	// Only rediscovery can expose tools for the replacement account.
	previous := m.active
	old := entry.OAuth[key.connector]
	if old.ID != "" {
		m.updateConnector(key, old.ID, state.AllowUnverified, func(c *resolvedConnector) {
			c.oauth = oauthGrant{}
			c.diagnostic.Status = "authentication_required"
		})
	}
	entry.OAuth[key.connector] = g
	issue := entry.AccessIssues[key.connector]
	issue.afterLogin(old, g)
	entry.setAccessIssue(key.connector, issue)
	state.Plugins[key.plugin] = entry
	if err := m.writeStore(state); err != nil {
		if old.ID != "" {
			m.publish(maps.Clone(previous), state.AllowUnverified)
		}
		return false
	}
	return true
}
