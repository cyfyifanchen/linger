package localtools

import (
	"errors"
	"runtime"
	"time"
)

// cuaClientIdle is how long an idle, cleanly drained Cua MCP client stays warm
// between Operations so the next task avoids respawning cua-driver and
// re-running MCP initialization.
var cuaClientIdle = 5 * time.Minute

type pooledCuaClient struct {
	client      *mcpClient
	servicePID  int
	permitted   bool
	permittedAt time.Time
	idle        *time.Timer
}

// checkoutIdleCua returns a warm, already-initialized Cua client if one is
// idle and still matches the current driver process/service.
func (m *Manager) checkoutIdleCua(servicePID int) (*mcpClient, bool, time.Time) {
	m.mu.Lock()
	entry := m.idleCua
	if entry == nil {
		m.mu.Unlock()
		return nil, false, time.Time{}
	}
	m.idleCua = nil
	if entry.idle != nil {
		entry.idle.Stop()
	}
	m.mu.Unlock()
	if entry.client == nil || entry.client.closed() || (runtime.GOOS == "darwin" && servicePID > 0 && entry.servicePID != servicePID) {
		if entry.client != nil {
			_ = entry.client.close()
		}
		return nil, false, time.Time{}
	}
	permitted := entry.permitted
	permittedAt := entry.permittedAt
	if runtime.GOOS == "darwin" && (permittedAt.IsZero() || time.Since(permittedAt) >= macPermissionCacheTTL) {
		permitted = false
		permittedAt = time.Time{}
	}
	return entry.client, permitted, permittedAt
}

// releaseIdleCua returns a cleanly drained Cua client to the 1-slot idle pool,
// or closes it immediately if the pool is already full, shutting down, or the
// client is closed.
func (m *Manager) releaseIdleCua(client *mcpClient, servicePID int, permitted bool, permittedAt time.Time) error {
	if client == nil {
		return nil
	}
	if client.closed() {
		return client.close()
	}
	client.setObserve(nil)
	m.mu.Lock()
	if m.closingCua || m.idleCua != nil {
		m.mu.Unlock()
		return client.close()
	}
	entry := &pooledCuaClient{client: client, servicePID: servicePID, permitted: permitted, permittedAt: permittedAt}
	entry.idle = time.AfterFunc(cuaClientIdle, func() { m.expireIdleCua(entry) })
	m.idleCua = entry
	m.mu.Unlock()
	return nil
}

func (m *Manager) expireIdleCua(entry *pooledCuaClient) {
	m.mu.Lock()
	if m.idleCua != entry {
		m.mu.Unlock()
		return
	}
	m.idleCua = nil
	m.mu.Unlock()
	_ = entry.client.close()
}

func (m *Manager) closeIdleCua(final bool) error {
	m.mu.Lock()
	if final {
		m.closingCua = true
	}
	entry := m.idleCua
	m.idleCua = nil
	m.mu.Unlock()
	if entry == nil {
		return nil
	}
	if entry.idle != nil {
		entry.idle.Stop()
	}
	return entry.client.close()
}

func (c *cuaSession) isPooled() bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.pooled
}

// closeAndPool drains the Cua session and returns its healthy client to the
// Manager's idle pool when safe; otherwise closes the client directly.
func (c *cuaSession) closeAndPool() error {
	if c == nil {
		return nil
	}
	if c.op != nil && c.op.manager != nil {
		c.op.manager.clearComputerUseOperation(c.op)
	}
	c.releaseWindowShare()
	if c.isPooled() {
		return nil
	}
	err := c.drain()
	if err != nil {
		return err
	}
	c.mu.Lock()
	if c.pooled {
		c.mu.Unlock()
		return nil
	}
	poolable := !c.lost && c.unknown == nil && c.op != nil && c.op.manager != nil && c.op.manager.openCuaSession == nil && !c.op.cuaUnconfirmed
	permitted := c.permitted
	permittedAt := c.permittedAt
	servicePID := c.servicePID
	client := c.client
	if !poolable {
		c.mu.Unlock()
		return client.close()
	}
	c.pooled = true
	c.client = nil
	c.mu.Unlock()
	if releaseErr := c.op.manager.releaseIdleCua(client, servicePID, permitted, permittedAt); releaseErr != nil {
		return errors.Join(err, releaseErr)
	}
	return nil
}
