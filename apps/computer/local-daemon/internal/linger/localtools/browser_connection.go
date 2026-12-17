package localtools

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

// playwrightExtensionID is the official Playwright Extension in the Chrome
// Web Store. Computer installs no extension of its own.
const playwrightExtensionID = "mmlmfjhmonkocbjadbfplnigmagldckm"

var (
	extensionTokenPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{20,256}$`)
	chromeProfilePattern  = regexp.MustCompile(`^(Default|Profile [1-9][0-9]{0,3}|Guest Profile)$`)
)

// Browser connection states this Daemon reports, from BrowserConnectionStatus
// in the Runner Gateway contract.
const (
	browserIsolated     = "isolated"
	browserNotConnected = "not_connected"
	browserConnected    = "connected"
	browserTokenInvalid = "token_invalid"
	browserUnsupported  = "unsupported"
)

// browserConnection is one owner's everyday Chrome on this Computer. For
// legacy Playwright Extension connections, Token is a credential passed only
// through the controlled child's environment. For Linger extension
// connections, GrantID and InstallationID identify the local Native Messaging
// authorization and no long-lived token exists.
type browserConnection struct {
	TenantID          string    `json:"tenant_id"`
	OwnerActorID      string    `json:"owner_actor_id"`
	ExtensionKind     string    `json:"extension_kind,omitempty"`
	ExtensionID       string    `json:"extension_id,omitempty"`
	BrowserExecutable string    `json:"browser_executable,omitempty"`
	Profile           string    `json:"profile"`
	Token             string    `json:"extension_token,omitempty"`
	GrantID           string    `json:"grant_id,omitempty"`
	InstallationID    string    `json:"installation_id,omitempty"`
	FileAccessAllowed *bool     `json:"file_access_allowed,omitempty"`
	State             string    `json:"state"`
	Message           string    `json:"message,omitempty"`
	ConfiguredAt      time.Time `json:"configured_at"`
	VerifiedAt        time.Time `json:"verified_at,omitzero"`
}

func (c *browserConnection) effectiveExtensionKind() string {
	if c.ExtensionKind == browserExtensionLinger {
		return browserExtensionLinger
	}
	return browserExtensionPlaywright
}

func (c *browserConnection) effectiveLingerExtensionID(env []string) string {
	if c != nil && c.ExtensionID != "" && slices.Contains(LingerExtensionIDs(), c.ExtensionID) {
		return c.ExtensionID
	}
	if c != nil {
		return installedLingerExtensionID(env, c.Profile)
	}
	return PrimaryLingerExtensionID()
}

func (c *browserConnection) identityKey() string {
	if c.effectiveExtensionKind() == browserExtensionLinger {
		return browserExtensionLinger + "\x00" + c.GrantID + "\x00" + c.InstallationID
	}
	return browserExtensionPlaywright + "\x00" + c.Token
}

// BrowserStatus is the token-free BrowserConnectionStatus wire object.
type BrowserStatus struct {
	Mode               string                `json:"mode"`
	State              string                `json:"state"`
	Platform           string                `json:"platform"`
	Browser            string                `json:"browser,omitempty"`
	Extension          string                `json:"extension,omitempty"`
	Profile            string                `json:"profile,omitempty"`
	ConfiguredAt       *time.Time            `json:"configured_at,omitempty"`
	VerifiedAt         *time.Time            `json:"verified_at,omitempty"`
	Message            string                `json:"message,omitempty"`
	PairingSupported   *bool                 `json:"pairing_supported,omitempty"`
	ExtensionInstalled *bool                 `json:"extension_installed,omitempty"`
	FileAccessAllowed  *bool                 `json:"file_access_allowed,omitempty"`
	Pairing            *BrowserPairingStatus `json:"pairing,omitempty"`
}

// BrowserCommandError is a user-facing, retry-classified failure.
type BrowserCommandError struct {
	Code, Message string
	Retryable     bool
}

func (e *BrowserCommandError) Error() string     { return e.Code + ": " + e.Message }
func (e *BrowserCommandError) ErrorCode() string { return e.Code }

// ConnectsEverydayBrowser reports whether this Computer can attach the
// user's everyday Chrome. Linux cannot, so it does not declare the capability.
func (m *Manager) ConnectsEverydayBrowser() bool { return m.userChromeSupported() }

func (m *Manager) userChromeSupported() bool {
	return m.journal != nil && !m.noEverydayChrome
}

// everydayChrome reports whether Google Chrome is installed on this native
// desktop (or a Linger browser extension is already online over Native
// Messaging) and can be connected through the Linger or Playwright Extension.
func (m *Manager) everydayChrome() bool {
	return m.userChromeSupported() && (chromeExecutable(m.env) != "" || m.hasOnlineLingerExtension())
}

// everydayChromeForOwner reports whether browser calls for this owner should
// ask to connect their installed Chrome instead of falling back immediately
// to the built-in local CDP browser.
func (m *Manager) everydayChromeForOwner(tenantID, ownerActorID string) bool {
	return tenantID != "" && ownerActorID != "" && m.everydayChrome() && !m.isBrowserConnectionSkipped(tenantID, ownerActorID)
}

func (m *Manager) browserConnectionPath(tenantID, ownerActorID string) string {
	sum := sha256.Sum256([]byte(tenantID + "\x00" + ownerActorID))
	return filepath.Join(m.options.StateDirectory, "computer-tools", "browser-connections", hex.EncodeToString(sum[:])+".json")
}

func (m *Manager) browserSkipPath(tenantID, ownerActorID string) string {
	sum := sha256.Sum256([]byte(tenantID + "\x00" + ownerActorID))
	return filepath.Join(m.options.StateDirectory, "computer-tools", "browser-connections", hex.EncodeToString(sum[:])+".skip")
}

// isBrowserConnectionSkipped reports whether this owner chose to skip
// connecting everyday Chrome and use the built-in local CDP browser.
func (m *Manager) isBrowserConnectionSkipped(tenantID, ownerActorID string) bool {
	if tenantID == "" || ownerActorID == "" || m.options.StateDirectory == "" {
		return false
	}
	_, err := os.Stat(m.browserSkipPath(tenantID, ownerActorID))
	return err == nil
}

func (m *Manager) setBrowserConnectionSkippedLocked(tenantID, ownerActorID string, skipped bool) error {
	if m.options.StateDirectory == "" {
		return nil
	}
	path := m.browserSkipPath(tenantID, ownerActorID)
	if skipped {
		return privatefs.WriteFile(path, []byte("skipped\n"), false)
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func (m *Manager) loadBrowserConnection(tenantID, ownerActorID string) (*browserConnection, error) {
	if tenantID == "" || ownerActorID == "" || !m.userChromeSupported() {
		return nil, nil
	}
	data, err := privatefs.ReadFile(m.browserConnectionPath(tenantID, ownerActorID), 64*1024)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var stored browserConnection
	if json.Unmarshal(data, &stored) != nil || stored.TenantID != tenantID || stored.OwnerActorID != ownerActorID ||
		!chromeProfilePattern.MatchString(stored.Profile) {
		return nil, errors.New("the saved browser connection is invalid; reconnect the browser")
	}
	switch stored.ExtensionKind {
	case browserExtensionLinger:
		if stored.GrantID == "" || stored.InstallationID == "" {
			return nil, errors.New("the saved browser connection is invalid; reconnect the browser")
		}
		if stored.ExtensionID != "" && !slices.Contains(LingerExtensionIDs(), stored.ExtensionID) {
			return nil, errors.New("the saved browser connection is invalid; reconnect the browser")
		}
	case "", browserExtensionPlaywright:
		if !extensionTokenPattern.MatchString(stored.Token) {
			return nil, errors.New("the saved browser connection is invalid; reconnect the browser")
		}
		if stored.ExtensionKind == "" {
			stored.ExtensionKind = browserExtensionPlaywright
		}
	default:
		return nil, errors.New("the saved browser connection is invalid; reconnect the browser")
	}
	return &stored, nil
}

func (m *Manager) storeBrowserConnection(connection *browserConnection) error {
	data, err := json.Marshal(connection)
	if err != nil {
		return err
	}
	return privatefs.WriteFile(m.browserConnectionPath(connection.TenantID, connection.OwnerActorID), data, false)
}

// markBrowserConnection records a task-time verdict on the saved token, so
// status shows reconnect guidance without exposing the token itself.
func (m *Manager) markBrowserConnection(connection *browserConnection, state, message string) {
	m.browserMu.Lock()
	defer m.browserMu.Unlock()
	current, err := m.loadBrowserConnection(connection.TenantID, connection.OwnerActorID)
	// A newer token or grant replaced this one; its own verification decides its state.
	if err != nil || current == nil || current.identityKey() != connection.identityKey() {
		return
	}
	current.State, current.Message = state, message
	if state == browserConnected {
		current.VerifiedAt = time.Now().UTC()
	}
	_ = m.storeBrowserConnection(current)
}

func (m *Manager) browserStatus(tenantID, ownerActorID string, connection *browserConnection) BrowserStatus {
	status := BrowserStatus{Mode: "isolated", State: browserIsolated, Platform: runtime.GOOS}
	if !m.userChromeSupported() {
		status.State = browserUnsupported
		status.Message = "This Computer has no everyday browser to connect; Agents use the built-in local CDP browser without the user's sign-ins."
		return status
	}
	if connection == nil {
		switch {
		case m.everydayChromeForOwner(tenantID, ownerActorID):
			status.State = browserNotConnected
			status.Message = "Google Chrome is installed. Agents wait for the user to connect it, or to skip and use the built-in local CDP browser."
		case m.isBrowserConnectionSkipped(tenantID, ownerActorID):
			status.Message = "Chrome connection was skipped. Agents use the built-in local CDP browser without the user's sign-ins."
		default:
			status.Message = "Google Chrome is not installed; Agents use the built-in local CDP browser without the user's sign-ins."
		}
		return status
	}
	configured := connection.ConfiguredAt
	status.Mode, status.State, status.Browser, status.Profile = "user_chrome", connection.State, "chrome", connection.Profile
	status.ConfiguredAt, status.Message = &configured, connection.Message
	if !connection.VerifiedAt.IsZero() {
		verified := connection.VerifiedAt
		status.VerifiedAt = &verified
	}
	return status
}

// BrowserConnection answers execute browser_connect for one owner. Only
// this dedicated command accepts a credential; Operation requests cannot.
func (m *Manager) BrowserConnection(ctx context.Context, tenantID, ownerActorID, action, profile, token string) (BrowserStatus, error) {
	if tenantID == "" || ownerActorID == "" {
		return BrowserStatus{}, &BrowserCommandError{"INVALID_REQUEST", "browser connection owner is incomplete", false}
	}
	if action != "status" && !m.userChromeSupported() {
		return m.browserStatus(tenantID, ownerActorID, nil), &BrowserCommandError{"BROWSER_CONNECTION_UNSUPPORTED", "this Computer cannot connect an everyday browser", false}
	}
	switch action {
	case "status":
		m.browserMu.Lock()
		connection, err := m.loadBrowserConnection(tenantID, ownerActorID)
		m.browserMu.Unlock()
		if err != nil {
			return BrowserStatus{}, &BrowserCommandError{"BROWSER_CONNECTION_INVALID", err.Error(), false}
		}
		return m.browserStatusForOwner(tenantID, ownerActorID, connection), nil
	case "start_pairing":
		return m.startBrowserPairing(tenantID, ownerActorID, profile)
	case "cancel_pairing":
		return m.cancelBrowserPairing(tenantID, ownerActorID)
	case "disconnect":
		owner := browserOwner(tenantID, ownerActorID)
		// Lock browserMu before pairing.mu to match verifyPairedConnection and
		// prevent an in-flight verification from writing back a revoked grant.
		m.browserMu.Lock()
		m.pairing.mu.Lock()
		pendingGrantID := m.cancelOwnerPairingLocked(owner, "Browser was disconnected in Linger.")
		m.pairing.mu.Unlock()
		existing, _ := m.loadBrowserConnection(tenantID, ownerActorID)
		err := os.Remove(m.browserConnectionPath(tenantID, ownerActorID))
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			m.browserMu.Unlock()
			return BrowserStatus{}, err
		}
		// Terminate both idle and active browser sessions (and invalidate
		// in-flight startups) atomically with the disk removal before unlocking.
		detached := m.detachOwnerUserChrome(owner)
		m.browserMu.Unlock()
		if pendingGrantID != "" {
			m.pushDisconnectGrant(pendingGrantID)
		}
		if existing != nil && existing.GrantID != "" && existing.GrantID != pendingGrantID {
			m.pushDisconnectGrant(existing.GrantID)
		}
		m.closeDetachedOwnerUserChrome(detached)
		return m.browserStatusForOwner(tenantID, ownerActorID, nil), nil
	case "skip":
		owner := browserOwner(tenantID, ownerActorID)
		// Lock browserMu before pairing.mu to match disconnect and
		// verifyPairedConnection.
		m.browserMu.Lock()
		existing, err := m.loadBrowserConnection(tenantID, ownerActorID)
		if err == nil && existing != nil && existing.State == browserConnected {
			// A concurrent configure or completed pairing already connected
			// everyday Chrome; never wipe its verified credential or write a
			// skip marker over it.
			m.browserMu.Unlock()
			return m.browserStatusForOwner(tenantID, ownerActorID, existing), nil
		}
		m.pairing.mu.Lock()
		pendingGrantID := m.cancelOwnerPairingLocked(owner, "Browser connection was skipped in Linger.")
		m.pairing.mu.Unlock()
		if err := os.Remove(m.browserConnectionPath(tenantID, ownerActorID)); err != nil && !errors.Is(err, os.ErrNotExist) {
			m.browserMu.Unlock()
			return BrowserStatus{}, err
		}
		if err := m.setBrowserConnectionSkippedLocked(tenantID, ownerActorID, true); err != nil {
			m.browserMu.Unlock()
			return BrowserStatus{}, err
		}
		detached := m.detachOwnerUserChrome(owner)
		m.browserMu.Unlock()
		if pendingGrantID != "" {
			m.pushDisconnectGrant(pendingGrantID)
		}
		if existing != nil && existing.GrantID != "" && existing.GrantID != pendingGrantID {
			m.pushDisconnectGrant(existing.GrantID)
		}
		m.closeDetachedOwnerUserChrome(detached)
		return m.browserStatusForOwner(tenantID, ownerActorID, nil), nil
	case "configure":
	default:
		return BrowserStatus{}, &BrowserCommandError{"INVALID_REQUEST", "unknown browser connection action", false}
	}
	m.browserMu.Lock()
	// Another owner's configure may have held the records past this deadline.
	if ctx.Err() != nil {
		m.browserMu.Unlock()
		return BrowserStatus{}, &BrowserCommandError{"BROWSER_CONNECTION_TIMEOUT", "the Computer was busy with another browser connection; try again", true}
	}
	if !extensionTokenPattern.MatchString(token) || (profile != "" && !chromeProfilePattern.MatchString(profile)) {
		m.browserMu.Unlock()
		return BrowserStatus{}, &BrowserCommandError{"INVALID_BROWSER_TOKEN", "paste the token shown by the Playwright Extension", false}
	}
	chrome, err := findUserChrome(m.env, profile)
	if err != nil {
		m.browserMu.Unlock()
		return BrowserStatus{}, err
	}
	// An extension that keeps one client lets verifying take it from a task.
	// A running task then owns it, so ask the owner to retry instead, and
	// stop an idle relay of an earlier task before verifying opens another.
	if !extensionTakesManyClients(m.env, chrome.profile) {
		release, admitted := m.tryChromeProfile(chrome.profile)
		if !admitted {
			m.browserMu.Unlock()
			return BrowserStatus{}, &BrowserCommandError{"BROWSER_BUSY", "an Agent task is using this Chrome; try again after it finishes", true}
		}
		defer release()
		m.closeIdleUserChrome(func(s *userChromeSession) bool { return s.profile == chrome.profile })
	}
	connection := &browserConnection{TenantID: tenantID, OwnerActorID: ownerActorID, ExtensionKind: browserExtensionPlaywright, Profile: chrome.profile, Token: token, State: browserConnected, ConfiguredAt: time.Now().UTC()}
	// The token is accepted only after the extension really connects; a
	// rejected one is never stored, so nothing switches silently.
	if err := m.verifyUserChrome(ctx, connection); err != nil {
		m.browserMu.Unlock()
		return BrowserStatus{}, err
	}
	if ctx.Err() != nil {
		m.browserMu.Unlock()
		return BrowserStatus{}, &BrowserCommandError{"BROWSER_CONNECTION_TIMEOUT", "Chrome did not answer in time; keep Chrome open and try again", true}
	}
	connection.VerifiedAt = time.Now().UTC()
	owner := browserOwner(tenantID, ownerActorID)
	previous, _ := m.loadBrowserConnection(tenantID, ownerActorID)
	m.pairing.mu.Lock()
	pendingGrantID := m.cancelOwnerPairingLocked(owner, "Replaced by Playwright Extension token.")
	m.pairing.mu.Unlock()
	if err := m.storeBrowserConnection(connection); err != nil {
		m.browserMu.Unlock()
		return BrowserStatus{}, err
	}
	if err := m.setBrowserConnectionSkippedLocked(tenantID, ownerActorID, false); err != nil {
		m.browserMu.Unlock()
		return BrowserStatus{}, err
	}
	var detached detachedUserChromeSessions
	if previous != nil && previous.identityKey() != connection.identityKey() {
		// Invalidate any Operation that cached the replaced credential so it
		// switches to the new authorization instead of reusing the old one.
		detached = m.detachOwnerUserChrome(owner)
	}
	m.browserMu.Unlock()
	if pendingGrantID != "" {
		m.pushDisconnectGrant(pendingGrantID)
	}
	if previous != nil && previous.GrantID != "" && previous.GrantID != pendingGrantID {
		m.pushDisconnectGrant(previous.GrantID)
	}
	m.closeDetachedOwnerUserChrome(detached)
	return m.browserStatusForOwner(tenantID, ownerActorID, connection), nil
}

// verifyUserChrome lists tabs through a short-lived Playwright child. That
// child owns only its relay; the user's Chrome stays open afterwards.
func (m *Manager) verifyUserChrome(ctx context.Context, connection *browserConnection) error {
	directory, err := os.MkdirTemp(filepath.Join(m.options.StateDirectory, "computer-tools"), "browser-verify-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(directory)
	op := &operation{manager: m, directory: directory, spec: provider.OperationSpec{WorkingDirectory: directory}}
	defer op.releaseSocketsDir()
	verifyCtx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	client, err := op.startUserChromeBrowser(verifyCtx, connection)
	if err == nil {
		var result json.RawMessage
		result, err = client.request(verifyCtx, "tools/call", map[string]any{"name": "browser_tabs", "arguments": map[string]string{"action": "list"}})
		if err == nil {
			err = toolResultError(result)
		}
		if reason := client.rejectionReason(); reason != "" {
			if reason == "profile_mismatch" {
				err = &BrowserCommandError{"BROWSER_PROFILE_MISMATCH", "the Chrome profile did not match the authorized Linger profile; approve pairing in the active profile", false}
			} else {
				err = &BrowserCommandError{"BROWSER_TOKEN_REJECTED", "the Linger Chrome extension rejected the connection; reconnect Chrome and try again", false}
			}
		}
		err = errors.Join(err, client.close())
	}
	if err != nil {
		return classifyUserChromeError(err, connection.effectiveExtensionKind())
	}
	return nil
}

// classifyUserChromeError maps Playwright's extension relay failures. The
// relay reports a wrong token only as an unanswered connect page, so a token
// is judged invalid after its installed extension stays silent.
func classifyUserChromeError(err error, extensionKind string) *BrowserCommandError {
	var classified *BrowserCommandError
	if errors.As(err, &classified) {
		return classified
	}
	text := err.Error()
	switch {
	case strings.Contains(text, "did not connect within"):
		if extensionKind == browserExtensionLinger {
			return &BrowserCommandError{"BROWSER_CONNECTION_TIMEOUT", "the Linger Chrome extension did not connect in time; keep Chrome open and try again", true}
		}
		return &BrowserCommandError{"BROWSER_TOKEN_REJECTED", "the Playwright Extension did not accept this token; copy the current token from the extension and try again", false}
	case errors.Is(err, context.DeadlineExceeded):
		return &BrowserCommandError{"BROWSER_CONNECTION_TIMEOUT", "Chrome did not answer in time; keep Chrome open and try again", true}
	}
	return &BrowserCommandError{"BROWSER_CONNECTION_FAILED", "the everyday Chrome could not be connected", true}
}

func toolResultError(result json.RawMessage) error {
	var reply struct {
		IsError bool `json:"isError"`
		Content []struct {
			Text string `json:"text"`
		} `json:"content"`
	}
	if json.Unmarshal(result, &reply) != nil || !reply.IsError {
		return nil //nolint:nilerr // only a well-formed tool error result is reported
	}
	var text []string
	for _, item := range reply.Content {
		text = append(text, item.Text)
	}
	return errors.New(strings.Join(text, "\n"))
}
