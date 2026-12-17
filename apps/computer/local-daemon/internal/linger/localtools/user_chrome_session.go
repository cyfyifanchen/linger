package localtools

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// userChromeIdle is how long a connection to the owner's everyday Chrome
// outlives the task that used it. Each new connection makes the extension
// take over a fresh connect page, so without reuse every task of an Agent
// opened another tab and left the previous one behind.
var userChromeIdle = 10 * time.Minute

// userChromeSession is one Playwright child connected through the extension.
// Tasks of the same Agent, owner, Chrome profile, token and workspace take
// turns on it, so the next task continues in the same tab. The seat's slot
// already admits one task at a time, so at most one task holds it.
type userChromeSession struct {
	key string
	// owner, profile and seat name the extension connection the session
	// holds. A seat keeps one relay, so a session of the same seat under
	// another key, or of an owner who disconnects, stops while idle; when the
	// extension keeps one client the seat is the whole profile.
	owner               string
	profile             string
	seat                string
	client              *mcpClient
	directory           string
	socketsDir          string
	output              string
	inUse               bool
	idle                *time.Timer
	idleGen             uint64
	disconnectedByOwner atomic.Bool
}

func userChromeKey(op *operation, chrome *browserConnection) string {
	sum := sha256.Sum256([]byte(op.spec.TenantID + "\x00" + op.spec.OwnerActorID + "\x00" + op.spec.AgentID + "\x00" + chrome.Profile + "\x00" + chrome.identityKey() + "\x00" + op.spec.WorkingDirectory))
	return hex.EncodeToString(sum[:16])
}

// checkoutUserChrome returns this task's connection to the owner's Chrome,
// reusing an idle one from an earlier task when it is still running.
func (m *Manager) checkoutUserChrome(ctx context.Context, op *operation, chrome *browserConnection) (*userChromeSession, error) {
	key := userChromeKey(op, chrome)
	owner := browserOwner(op.spec.TenantID, op.spec.OwnerActorID)
	expectedDisconnectGen := op.userChromeDisconnectGen
	m.mu.Lock()
	if m.closingUserChrome || m.ownerDisconnectGen[owner] != expectedDisconnectGen {
		m.mu.Unlock()
		return nil, errUserChromeDisconnected
	}
	if m.userChromeSessions == nil {
		m.userChromeSessions = map[string]*userChromeSession{}
	}
	existing := m.userChromeSessions[key]
	if existing != nil && !existing.inUse && !existing.client.closed() && !existing.client.isRelayClosed() {
		existing.inUse = true
		existing.idleGen++
		if existing.idle != nil {
			existing.idle.Stop()
		}
		m.mu.Unlock()
		return existing, nil
	}
	if existing != nil && !existing.inUse {
		delete(m.userChromeSessions, key)
	} else {
		existing = nil
	}
	m.mu.Unlock()
	if existing != nil {
		if existing.idle != nil {
			existing.idle.Stop()
		}
		m.closeStrayUserChrome(existing)
	}
	op.profileMu.Lock()
	seat := op.chromeSeat
	op.profileMu.Unlock()
	m.closeIdleUserChrome(func(s *userChromeSession) bool { return s.seat == seat })
	session := &userChromeSession{key: key, inUse: true, owner: owner, profile: chrome.Profile, seat: seat,
		directory: filepath.Join(m.options.StateDirectory, "computer-tools", "user-chrome", key),
		output:    filepath.Join(op.spec.WorkingDirectory, ".linger", "browser-output", key)}
	if err := privatefs.EnsureDir(session.directory); err != nil {
		return nil, err
	}
	var err error
	if session.socketsDir, err = playwrightSocketsDir(); err != nil {
		return nil, err
	}
	session.client, err = m.startUserChromeBrowser(ctx, chrome, playwrightLaunch{configPath: filepath.Join(session.directory, "browser-user-chrome.json"),
		socketsDir: session.socketsDir, output: session.output, cwd: op.spec.WorkingDirectory})
	if err != nil {
		if !errors.Is(err, mcpproxy.ErrCleanupUnconfirmed) {
			_ = os.RemoveAll(session.socketsDir)
		}
		// A start whose cleanup is unconfirmed returns the original child:
		// this task keeps that session, never shared, until its close
		// confirms the cleanup.
		if session.client != nil {
			return session, err
		}
		return nil, err
	}
	m.mu.Lock()
	if m.closingUserChrome || m.ownerDisconnectGen[owner] != expectedDisconnectGen {
		m.mu.Unlock()
		_ = session.close()
		return nil, errUserChromeDisconnected
	}
	if m.userChromeSessions[key] == nil {
		m.userChromeSessions[key] = session
	}
	m.mu.Unlock()
	return session, nil
}

// releaseUserChrome ends one task's turn. A healthy connection waits idle for
// the next task; one with an unknown outcome or a rejected token stops now,
// and its cleanup receipt is the task's.
func (m *Manager) releaseUserChrome(session *userChromeSession, healthy bool) error {
	m.mu.Lock()
	session.inUse = false
	shared := m.userChromeSessions[session.key] == session
	if healthy && shared && !m.closingUserChrome {
		session.idleGen++
		gen := session.idleGen
		session.idle = time.AfterFunc(userChromeIdle, func() { m.expireUserChromeGen(session, gen) })
		m.mu.Unlock()
		return nil
	}
	if shared {
		delete(m.userChromeSessions, session.key)
	}
	m.mu.Unlock()
	return session.close()
}

func (m *Manager) expireUserChromeGen(session *userChromeSession, gen uint64) {
	m.mu.Lock()
	if session.inUse || session.idleGen != gen || m.userChromeSessions[session.key] != session {
		m.mu.Unlock()
		return
	}
	delete(m.userChromeSessions, session.key)
	m.mu.Unlock()
	m.closeStrayUserChrome(session)
}

// closeIdleUserChrome stops the idle sessions that match, such as those of a
// profile another relay is about to use.
func (m *Manager) closeIdleUserChrome(match func(*userChromeSession) bool) {
	m.mu.Lock()
	var idle []*userChromeSession
	for key, session := range m.userChromeSessions {
		if !session.inUse && match(session) {
			if session.idle != nil {
				session.idle.Stop()
			}
			delete(m.userChromeSessions, key)
			idle = append(idle, session)
		}
	}
	m.mu.Unlock()
	for _, session := range idle {
		m.closeStrayUserChrome(session)
	}
}

type detachedUserChromeSessions struct {
	idle   []*userChromeSession
	active []*userChromeSession
}

// detachOwnerUserChrome increments owner's disconnect generation and removes
// every idle and active everyday-Chrome session for owner from the shared map
// under m.mu without blocking on child process teardown. Callers holding
// m.browserMu call this before releasing m.browserMu so concurrent Bind and
// resolveUserChrome calls never pair a newly persisted connection with an old
// disconnect generation, then call closeDetachedOwnerUserChrome after unlocking.
func (m *Manager) detachOwnerUserChrome(owner string) detachedUserChromeSessions {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.ownerDisconnectGen == nil {
		m.ownerDisconnectGen = map[string]uint64{}
	}
	m.ownerDisconnectGen[owner]++
	var detached detachedUserChromeSessions
	for key, session := range m.userChromeSessions {
		if session.owner != owner {
			continue
		}
		if session.idle != nil {
			session.idle.Stop()
		}
		session.disconnectedByOwner.Store(true)
		delete(m.userChromeSessions, key)
		if session.inUse {
			detached.active = append(detached.active, session)
		} else {
			detached.idle = append(detached.idle, session)
		}
	}
	return detached
}

func (m *Manager) closeDetachedOwnerUserChrome(detached detachedUserChromeSessions) {
	for _, session := range detached.idle {
		m.closeStrayUserChrome(session)
	}
	for _, session := range detached.active {
		// Closing the Playwright child immediately aborts the in-flight tool
		// call; the owning Operation still cleans up its directories and
		// settles the action journal via dropBrowserSession.
		_ = session.client.close()
	}
}

func (m *Manager) ownerDisconnectGeneration(owner string) uint64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.ownerDisconnectGen[owner]
}

// evictUserChromeClient retires an idle Playwright child whose Chrome extension
// WebSocket closed so the next call spawns a fresh single-use-ticket relay
// instead of trying to reuse a closed relay.
func (m *Manager) evictUserChromeClient(client *mcpClient) {
	if client == nil {
		return
	}
	client.setRelayClosed()
	m.mu.Lock()
	var evicted *userChromeSession
	for key, session := range m.userChromeSessions {
		if session.client != client {
			continue
		}
		if session.inUse {
			// Active calls drop the session once the in-flight RPC settles so
			// outcomeUnknown classification is never corrupted.
			break
		}
		if session.idle != nil {
			session.idle.Stop()
		}
		delete(m.userChromeSessions, key)
		evicted = session
		break
	}
	m.mu.Unlock()
	if evicted != nil {
		m.closeStrayUserChrome(evicted)
	}
}

func browserOwner(tenantID, ownerActorID string) string {
	return tenantID + "\x00" + ownerActorID
}

// closeStrayUserChrome stops an idle session that no task holds. One whose
// stop is unconfirmed stays with the Manager, so cleanup retries reach it.
func (m *Manager) closeStrayUserChrome(session *userChromeSession) {
	if session.close() != nil {
		m.mu.Lock()
		m.userChromeStray = append(m.userChromeStray, session)
		m.mu.Unlock()
	}
}

// retryStrayUserChrome closes the idle sessions whose stop was unconfirmed
// and keeps those that still do not confirm it.
func (m *Manager) retryStrayUserChrome() error {
	m.mu.Lock()
	stray := m.userChromeStray
	m.userChromeStray = nil
	m.mu.Unlock()
	var errs []error
	for _, session := range stray {
		if err := session.close(); err != nil {
			errs = append(errs, err)
			m.mu.Lock()
			m.userChromeStray = append(m.userChromeStray, session)
			m.mu.Unlock()
		}
	}
	return errors.Join(errs...)
}

// closeUserChrome stops every idle connection when the daemon stops. Tasks
// are closed first, so none is still in use.
func (m *Manager) closeUserChrome() error {
	m.mu.Lock()
	m.closingUserChrome = true
	sessions := make([]*userChromeSession, 0, len(m.userChromeSessions))
	for key, session := range m.userChromeSessions {
		if session.idle != nil {
			session.idle.Stop()
		}
		sessions = append(sessions, session)
		delete(m.userChromeSessions, key)
	}
	m.mu.Unlock()
	var errs []error
	for _, session := range sessions {
		errs = append(errs, session.close())
	}
	return errors.Join(append(errs, m.retryStrayUserChrome())...)
}

// close keeps the sockets directory when the child's exit is unconfirmed.
func (s *userChromeSession) close() error {
	if err := s.client.close(); err != nil {
		return err
	}
	_ = os.RemoveAll(s.socketsDir)
	_ = os.RemoveAll(s.directory)
	return nil
}

// resolveUserChromeExecutable returns the browser executable Playwright should
// target for chrome. Linger extension connections prefer the browser binary
// observed over Native Messaging (supporting custom Chrome locations and
// Chromium-family browsers like Arc, Brave, Edge, and Chrome Beta/Canary),
// then fall back to installed Chrome and other Chromium-family browsers.
func (m *Manager) resolveUserChromeExecutable(chrome *browserConnection) string {
	if chrome != nil && chrome.effectiveExtensionKind() == browserExtensionLinger {
		if execPath := validatedBrowserExecutable(chrome.BrowserExecutable); execPath != "" {
			return execPath
		}
		if execPath := validatedBrowserExecutable(m.reportedBrowserExecutable(chrome.InstallationID)); execPath != "" {
			return execPath
		}
		if execPath := chromeExecutable(m.env); execPath != "" {
			return execPath
		}
		return lingerChromiumExecutable(m.env)
	}
	return chromeExecutable(m.env)
}

// startUserChromeBrowser connects through the Linger or Playwright Extension
// in the user's Chrome. Playwright opens Chrome when it is not running; the
// Agent works in its own tab, and the extension shows that the tab is controlled.
func (m *Manager) startUserChromeBrowser(ctx context.Context, chrome *browserConnection, launch playwrightLaunch) (*mcpClient, error) {
	// Without an explicit path Playwright falls back to its own channel lookup,
	// whose failure carries only prose; resolve the installed or paired browser here.
	executable := m.resolveUserChromeExecutable(chrome)
	if executable == "" {
		if chrome != nil && chrome.effectiveExtensionKind() == browserExtensionLinger {
			return nil, &BrowserCommandError{"BROWSER_UNAVAILABLE", "No supported Chrome or Chromium browser executable was found on this computer", false}
		}
		return nil, &BrowserCommandError{"BROWSER_UNAVAILABLE", "Google Chrome was not found at its standard location", false}
	}
	launch.config = map[string]any{}
	launch.args = []string{"--extension", "--profile-dir-name", chrome.Profile, "--executable-path", executable}
	// The relay starts a stopped Chrome detached. Owning only the relay keeps
	// that Chrome open after the task, including outside the Windows job.
	launch.run = process.RunDirectChild

	if chrome.effectiveExtensionKind() == browserExtensionLinger {
		ticket, cleanupTicket := m.registerLaunchTicket(chrome, "Linger Agent")
		callbackURL, closeCallback, err := m.startRelayCallbackServer(ticket)
		if err != nil {
			cleanupTicket()
			return nil, err
		}
		var cleanupOnce sync.Once
		cleanup := func() {
			cleanupOnce.Do(func() {
				closeCallback()
				cleanupTicket()
			})
		}
		launch.secrets = []string{
			"PLAYWRIGHT_MCP_EXTENSION_TOKEN=" + ticket.Ticket,
			"PLAYWRIGHT_MCP_BACKGROUND=1",
			"PLAYWRIGHT_MCP_SESSION_NAME=Linger",
			"PLAYWRIGHT_MCP_SESSION_COLOR=purple",
			"LINGER_EXTENSION_ID=" + chrome.effectiveLingerExtensionID(m.env),
			"LINGER_EXTENSION_RELAY_CALLBACK=" + callbackURL,
		}
		client, err := m.startPlaywright(ctx, launch)
		if err != nil {
			cleanup()
			return client, err
		}
		client.setOnClose(cleanup)
		go func() {
			for {
				select {
				case reason := <-ticket.Rejected:
					client.setRejectionReason(reason)
					_ = client.close()
					cleanup()
					return
				case <-ticket.RelayClosed:
					m.evictUserChromeClient(client)
					// Stay until the child exits so a subsequent rejection or
					// close still runs cleanup deterministically.
					<-client.exited
					cleanup()
					return
				case <-client.exited:
					cleanup()
					return
				}
			}
		}()
		return client, nil
	}

	launch.secrets = []string{"PLAYWRIGHT_MCP_EXTENSION_TOKEN=" + chrome.Token}
	return m.startPlaywright(ctx, launch)
}

// startUserChromeBrowser starts a connection owned by this Operation alone,
// as the connection check does.
func (op *operation) startUserChromeBrowser(ctx context.Context, chrome *browserConnection) (*mcpClient, error) {
	if op.playwrightSocketsDir == "" {
		var err error
		if op.playwrightSocketsDir, err = playwrightSocketsDir(); err != nil {
			return nil, err
		}
	}
	return op.manager.startUserChromeBrowser(ctx, chrome, playwrightLaunch{configPath: filepath.Join(op.directory, "browser-user-chrome.json"),
		socketsDir: op.playwrightSocketsDir, output: op.browserOutput(), cwd: op.spec.WorkingDirectory})
}
