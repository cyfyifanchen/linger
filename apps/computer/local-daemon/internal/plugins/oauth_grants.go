package plugins

import (
	"context"
	"errors"
	"net/url"
	"time"
)

func (g oauthGrant) expiring() bool {
	return !g.Expires.IsZero() && time.Until(g.Expires) < 30*time.Second
}

// The caller holds writeMu. Refresh tokens may rotate on first use. Serialize
// exchange and persistence so concurrent Runtimes cannot spend one twice.
func (m *Manager) renew(ctx context.Context, state storedState, key connectorKey, c ConnectorSpec) (oauthGrant, error) {
	entry := state.Plugins[key.plugin]
	current := entry.OAuth[key.connector]
	next, err := current, errLoginRequired
	if current.Refresh != "" {
		next, err = current.exchange(ctx, m.oauthClient, c.URL, url.Values{"grant_type": {"refresh_token"}, "refresh_token": {current.Refresh}})
	}
	if err != nil && !errors.Is(err, errLoginRequired) {
		return current, err
	}
	if err == nil {
		entry.OAuth[key.connector] = next
	} else {
		delete(entry.OAuth, key.connector)
	}
	if writeErr := m.writeStore(state); writeErr != nil {
		entry.OAuth[key.connector] = current
		return current, writeErr
	}
	m.mutationSeq++
	m.invalidateCacheForPlugin(key.plugin)
	return next, err
}

func (m *Manager) refreshExpired(ctx context.Context, state storedState, spec Spec) {
	entry := state.Plugins[spec.ID]
	if entry.Fingerprint != spec.fingerprint {
		return
	}
	for _, c := range spec.Connectors {
		if g := entry.OAuth[c.ID]; g.expiring() {
			_, _ = m.renew(ctx, state, connectorKey{spec.ID, c.ID}, c)
		}
	}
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
	if current.ID == "" || current.ID != c.oauth.ID || entry.Fingerprint != m.active[c.pluginID].spec.fingerprint || entry.Enabled == nil || !*entry.Enabled {
		return oauthGrant{}, errRevoked
	}
	// A later expiry alone cannot repair a 401 for the same bearer.
	if !current.expiring() && (c.oauth.expiring() || current.Access != c.oauth.Access) {
		return current, nil
	}
	return m.renew(ctx, state, connectorKey{c.pluginID, c.spec.ID}, c.spec)
}

// A browser callback can arrive after disable, replacement or uninstall.
// Recheck the reviewed bytes and grant while the caller holds writeMu.
func (m *Manager) saveOAuth(key connectorKey, job *browserAuthorization, g oauthGrant) bool {
	active := m.active[key.plugin]
	spec := m.lookupSpecForConfigure(key.plugin)
	if !active.enabled || active.grant != job.grant || spec == nil || spec.fingerprint != active.spec.fingerprint {
		return false
	}
	state, err := m.loadGrants()
	if err != nil {
		return false
	}
	entry := state.Plugins[key.plugin]
	if entry.Fingerprint != spec.fingerprint || entry.Enabled == nil || !*entry.Enabled {
		return false
	}
	if entry.OAuth == nil {
		entry.OAuth = make(map[string]oauthGrant)
	}
	entry.OAuth[key.connector] = g
	state.Plugins[key.plugin] = entry
	return m.writeStore(state) == nil
}
