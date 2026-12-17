package localtools

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	browserExtensionPlaywright = "playwright"
	browserExtensionLinger     = "linger"

	browserPairingTTL    = 5 * time.Minute
	browserTicketTTL     = 30 * time.Second
	browserVerifyTimeout = 45 * time.Second
	installReportMaxAge  = 10 * time.Minute
	revokedRecordMaxAge  = 24 * time.Hour
	maxPairingResults    = 32
)

// BrowserPairingStatus mirrors BrowserPairingState on the Runner Gateway and
// OpenAPI contracts.
type BrowserPairingStatus struct {
	State     string     `json:"state"`
	RequestID string     `json:"request_id,omitempty"`
	Code      string     `json:"code,omitempty"`
	ExpiresAt *time.Time `json:"expires_at,omitempty"`
	ErrorCode string     `json:"error_code,omitempty"`
	Message   string     `json:"message,omitempty"`
}

type pendingBrowserPairing struct {
	RequestID      string
	Code           string
	TenantID       string
	OwnerActorID   string
	Profile        string
	State          string // pending | verifying | failed | expired | cancelled
	ExpiresAt      time.Time
	ErrorCode      string
	Message        string
	GrantID        string
	InstallationID string
	cancelVerify   context.CancelFunc
}

type pairingTerminalResult struct {
	State     string // completed | failed | cancelled | expired
	ErrorCode string
	Message   string
	UpdatedAt time.Time
}

type browserLaunchTicket struct {
	Ticket         string
	GrantID        string
	InstallationID string
	RelayURL       string
	ClientName     string
	Background     bool
	TabGroupTitle  string
	TabGroupColor  string
	ExpiresAt      time.Time
	Consumed       bool
	Rejected       chan string
	RelayClosed    chan struct{}
}

type extensionSubscriber struct {
	id                string
	installationID    string
	browserExecutable string
	fileAccess        bool
	grantIDs          []string
	events            chan map[string]any
	done              chan struct{}
}

type installationReport struct {
	browserExecutable string
	fileAccess        bool
	lastSeen          time.Time
}

type extensionGrantRef struct {
	GrantID    string `json:"grant_id"`
	ComputerID string `json:"computer_id"`
}

type browserPairingState struct {
	mu          sync.Mutex
	pairings    map[string]*pendingBrowserPairing // keyed by browserOwner(tenantID, ownerActorID)
	results     map[string]pairingTerminalResult  // keyed by request_id
	tickets     map[string]*browserLaunchTicket   // keyed by ticket string
	subscribers map[string]*extensionSubscriber   // keyed by subscriber id
	installs    map[string]installationReport     // keyed by installation_id
	revoked     map[string]time.Time              // grant_ids revoked on daemon side
	stopCh      chan struct{}
	stopped     bool
}

func (m *Manager) initPairingStateLocked() {
	if m.pairing.pairings == nil {
		m.pairing.pairings = map[string]*pendingBrowserPairing{}
	}
	if m.pairing.results == nil {
		m.pairing.results = map[string]pairingTerminalResult{}
	}
	if m.pairing.tickets == nil {
		m.pairing.tickets = map[string]*browserLaunchTicket{}
	}
	if m.pairing.subscribers == nil {
		m.pairing.subscribers = map[string]*extensionSubscriber{}
	}
	if m.pairing.installs == nil {
		m.pairing.installs = map[string]installationReport{}
	}
	if m.pairing.revoked == nil {
		m.pairing.revoked = map[string]time.Time{}
	}
	if m.pairing.stopCh == nil {
		m.pairing.stopCh = make(chan struct{})
	}
}

func (m *Manager) closePairingStreams() {
	m.pairing.mu.Lock()
	m.initPairingStateLocked()
	if !m.pairing.stopped {
		m.pairing.stopped = true
		close(m.pairing.stopCh)
	}
	for _, p := range m.pairing.pairings {
		if p.cancelVerify != nil {
			p.cancelVerify()
		}
	}
	m.pairing.mu.Unlock()
}

func (m *Manager) prunePairingMapsLocked(now time.Time) {
	for id, report := range m.pairing.installs {
		if now.Sub(report.lastSeen) > time.Hour {
			delete(m.pairing.installs, id)
		}
	}
	for grantID, revokedAt := range m.pairing.revoked {
		if now.Sub(revokedAt) > revokedRecordMaxAge {
			delete(m.pairing.revoked, grantID)
		}
	}
	if len(m.pairing.results) > maxPairingResults {
		for reqID, res := range m.pairing.results {
			if now.Sub(res.UpdatedAt) > browserPairingTTL {
				delete(m.pairing.results, reqID)
			}
		}
	}
}

func (m *Manager) recordPairingResultLocked(requestID, state, errorCode, message string) {
	if requestID == "" {
		return
	}
	m.pairing.results[requestID] = pairingTerminalResult{
		State:     state,
		ErrorCode: errorCode,
		Message:   message,
		UpdatedAt: time.Now().UTC(),
	}
}

func generatePairingCode() (string, error) {
	n, err := rand.Int(rand.Reader, big.NewInt(10000))
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%04d", n.Int64()), nil
}

func (m *Manager) computerDisplayName() string {
	if strings.TrimSpace(m.options.DisplayName) != "" {
		return m.options.DisplayName
	}
	if host, err := os.Hostname(); err == nil && strings.TrimSpace(host) != "" {
		return host
	}
	return "This Computer"
}

// RegisterBrowserNativeHost installs Chrome's user-level Native Messaging host
// manifest and registers this running Daemon in the user-private discovery
// directory so the Linger Chrome extension can reach it across Desktop and dev
// instances.
func (m *Manager) RegisterBrowserNativeHost() (func(), error) {
	if !m.userChromeSupported() {
		return func() {}, nil
	}
	home := NativeHostHomeDir(m.env)
	if home == "" {
		return func() {}, nil
	}
	if m.options.NativeHostExecutable != "" {
		if err := InstallNativeMessagingHost(home, m.options.NativeHostExecutable, m.env); err != nil {
			slog.Warn("browser.native_messaging_install_failed", "error", err)
		}
	}
	return RegisterNativeHostDaemon(home, m.options.StateDirectory, m.options.ComputerID, m.computerDisplayName(), m.options.NativeHostExecutable, m.env)
}

func (m *Manager) isGrantRevokedLocked(grantID string) bool {
	if grantID == "" {
		return false
	}
	_, revoked := m.pairing.revoked[grantID]
	return revoked
}

// activeLingerGrantIDsLocked returns every grant ID currently active on this
// Daemon (persisted on disk or undergoing verification). Caller must hold
// m.browserMu and m.pairing.mu.
func (m *Manager) activeLingerGrantIDsLocked() map[string]bool {
	active := map[string]bool{}
	for _, pairing := range m.pairing.pairings {
		if pairing.GrantID != "" && pairing.State == "verifying" {
			active[pairing.GrantID] = true
		}
	}
	dir := filepath.Join(m.options.StateDirectory, "computer-tools", "browser-connections")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return active
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		data, readErr := os.ReadFile(filepath.Join(dir, entry.Name()))
		if readErr != nil {
			continue
		}
		var stored browserConnection
		if json.Unmarshal(data, &stored) == nil && stored.ExtensionKind == browserExtensionLinger && stored.GrantID != "" {
			active[stored.GrantID] = true
		}
	}
	return active
}

// revokedGrantsForExtensionLocked determines which locally held grants the
// extension should drop: any explicitly recorded as revoked plus any grant
// scoped to this Computer that no longer exists on disk or in verification.
// Caller must hold m.browserMu and m.pairing.mu.
func (m *Manager) revokedGrantsForExtensionLocked(grantIDs []string, grants []extensionGrantRef) []string {
	var revoked []string
	addRevoked := func(id string) {
		if id != "" && !slices.Contains(revoked, id) {
			revoked = append(revoked, id)
		}
	}
	for _, grantID := range grantIDs {
		if _, wasRevoked := m.pairing.revoked[grantID]; wasRevoked {
			addRevoked(grantID)
		}
	}
	if m.options.ComputerID != "" && len(grants) > 0 {
		active := m.activeLingerGrantIDsLocked()
		for _, ref := range grants {
			if ref.GrantID == "" || ref.ComputerID != m.options.ComputerID {
				continue
			}
			if !active[ref.GrantID] {
				addRevoked(ref.GrantID)
			}
		}
	}
	return revoked
}

func (m *Manager) lingerFileAccessOff(chrome *browserConnection) bool {
	if chrome == nil {
		return false
	}
	if allowed, ok := m.reportedFileAccess(chrome.InstallationID); ok {
		return !allowed
	}
	if chrome.FileAccessAllowed != nil {
		return !*chrome.FileAccessAllowed
	}
	if data := chromeUserDataDirectory(m.env); data != "" && chrome.Profile != "" {
		return extensionFileAccessOffFor(filepath.Join(data, chrome.Profile), chrome.effectiveLingerExtensionID(m.env))
	}
	return false
}

func (m *Manager) startBrowserPairing(tenantID, ownerActorID, requestedProfile string) (BrowserStatus, error) {
	if requestedProfile != "" && !chromeProfilePattern.MatchString(requestedProfile) {
		return BrowserStatus{}, &BrowserCommandError{"INVALID_REQUEST", "browser profile is invalid", false}
	}
	if home := NativeHostHomeDir(m.env); home != "" && m.options.NativeHostExecutable != "" {
		if err := InstallNativeMessagingHost(home, m.options.NativeHostExecutable, m.env); err != nil {
			slog.Warn("browser.native_messaging_install_failed", "error", err)
		}
	}
	code, err := generatePairingCode()
	if err != nil {
		return BrowserStatus{}, err
	}
	now := time.Now().UTC()
	pairing := &pendingBrowserPairing{
		RequestID:    "pair-" + rand.Text(),
		Code:         code,
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		Profile:      requestedProfile,
		State:        "pending",
		ExpiresAt:    now.Add(browserPairingTTL),
	}
	owner := browserOwner(tenantID, ownerActorID)
	m.pairing.mu.Lock()
	m.initPairingStateLocked()
	m.prunePairingMapsLocked(now)
	if prev := m.pairing.pairings[owner]; prev != nil {
		if prev.cancelVerify != nil {
			prev.cancelVerify()
		}
		if prev.GrantID != "" {
			m.pushDisconnectGrantLocked(prev.GrantID)
		}
		m.recordPairingResultLocked(prev.RequestID, "cancelled", "PAIRING_CANCELLED", "Superseded by a newer pairing request.")
	}
	m.pairing.pairings[owner] = pairing
	pushed := m.pushOpenPairingLocked(pairing)
	m.pairing.mu.Unlock()

	if !pushed {
		// Fallback when no extension service worker is currently subscribed:
		// open pair.html in Chrome if the Linger extension is already installed.
		if chrome, extID, findErr := findUserChromeForLinger(m.env, requestedProfile); findErr == nil {
			pairURL := fmt.Sprintf("chrome-extension://%s/pair.html?request=%s", extID, url.QueryEscape(pairing.RequestID))
			go launchChromeURL(chrome.executable, chrome.profile, pairURL)
		}
	}

	m.browserMu.Lock()
	connection, loadErr := m.loadBrowserConnection(tenantID, ownerActorID)
	if loadErr != nil {
		// Remove a corrupted saved connection when starting a fresh pairing so
		// status polling during pairing does not fail with BROWSER_CONNECTION_INVALID.
		_ = os.Remove(m.browserConnectionPath(tenantID, ownerActorID))
		connection = nil
	}
	m.browserMu.Unlock()
	return m.browserStatusForOwner(tenantID, ownerActorID, connection), nil
}

func (m *Manager) cancelOwnerPairingLocked(owner, reason string) string {
	m.initPairingStateLocked()
	current := m.pairing.pairings[owner]
	if current == nil {
		return ""
	}
	current.State = "cancelled"
	if current.cancelVerify != nil {
		current.cancelVerify()
	}
	grantID := current.GrantID
	m.recordPairingResultLocked(current.RequestID, "cancelled", "PAIRING_CANCELLED", reason)
	delete(m.pairing.pairings, owner)
	return grantID
}

func (m *Manager) cancelBrowserPairing(tenantID, ownerActorID string) (BrowserStatus, error) {
	owner := browserOwner(tenantID, ownerActorID)
	m.pairing.mu.Lock()
	grantID := m.cancelOwnerPairingLocked(owner, "Pairing was cancelled in Linger.")
	m.pairing.mu.Unlock()
	if grantID != "" {
		m.pushDisconnectGrant(grantID)
	}

	m.browserMu.Lock()
	connection, _ := m.loadBrowserConnection(tenantID, ownerActorID)
	m.browserMu.Unlock()
	return m.browserStatusForOwner(tenantID, ownerActorID, connection), nil
}

func (m *Manager) pushOpenPairingLocked(pairing *pendingBrowserPairing) bool {
	if len(m.pairing.subscribers) == 0 {
		return false
	}
	event := map[string]any{
		"event": "open_pairing",
		"pairing": map[string]any{
			"request_id":    pairing.RequestID,
			"code":          pairing.Code,
			"computer_id":   m.options.ComputerID,
			"computer_name": m.computerDisplayName(),
			"expires_at":    pairing.ExpiresAt.Format(time.RFC3339),
		},
	}
	pushed := false
	seenInstalls := map[string]bool{}
	for _, sub := range m.pairing.subscribers {
		if sub.installationID != "" && seenInstalls[sub.installationID] {
			continue
		}
		select {
		case sub.events <- event:
			pushed = true
			if sub.installationID != "" {
				seenInstalls[sub.installationID] = true
			}
		default:
		}
	}
	return pushed
}

func (m *Manager) pushDisconnectGrant(grantID string) {
	if grantID == "" {
		return
	}
	m.pairing.mu.Lock()
	m.initPairingStateLocked()
	m.pushDisconnectGrantLocked(grantID)
	m.pairing.mu.Unlock()
}

func (m *Manager) pushDisconnectGrantLocked(grantID string) {
	if grantID == "" {
		return
	}
	m.pairing.revoked[grantID] = time.Now().UTC()
	event := map[string]any{
		"event":       "disconnect_grant",
		"grant_id":    grantID,
		"computer_id": m.options.ComputerID,
	}
	for _, sub := range m.pairing.subscribers {
		select {
		case sub.events <- event:
		default:
		}
	}
}

func (m *Manager) pushAttachRelayLocked(installationID string, ticket *browserLaunchTicket, relayURL string) bool {
	event := map[string]any{
		"event":           "attach_relay",
		"computer_id":     m.options.ComputerID,
		"grant_id":        ticket.GrantID,
		"ticket":          ticket.Ticket,
		"relay_url":       relayURL,
		"client_name":     ticket.ClientName,
		"background":      ticket.Background,
		"tab_group_title": ticket.TabGroupTitle,
		"tab_group_color": ticket.TabGroupColor,
	}
	for _, sub := range m.pairing.subscribers {
		if sub.installationID != installationID {
			continue
		}
		select {
		case sub.events <- event:
			ticket.Consumed = true
			return true
		default:
		}
	}
	return false
}

func (m *Manager) hasOnlineLingerExtension() bool {
	now := time.Now().UTC()
	m.pairing.mu.Lock()
	defer m.pairing.mu.Unlock()
	if len(m.pairing.subscribers) > 0 {
		return true
	}
	for _, report := range m.pairing.installs {
		if now.Sub(report.lastSeen) <= installReportMaxAge {
			return true
		}
	}
	return false
}

func (m *Manager) hasLingerExtensionInstalled(profile string) bool {
	if m.hasOnlineLingerExtension() {
		return true
	}
	_, _, err := findUserChromeForLinger(m.env, profile)
	return err == nil
}

func (m *Manager) reportedBrowserExecutableLocked(installationID string) string {
	if installationID == "" {
		return ""
	}
	for _, sub := range m.pairing.subscribers {
		if sub.installationID == installationID {
			if execPath := validatedBrowserExecutable(sub.browserExecutable); execPath != "" {
				return execPath
			}
		}
	}
	if report, ok := m.pairing.installs[installationID]; ok {
		if execPath := validatedBrowserExecutable(report.browserExecutable); execPath != "" {
			return execPath
		}
	}
	return ""
}

func (m *Manager) reportedBrowserExecutable(installationID string) string {
	if installationID == "" {
		return ""
	}
	m.pairing.mu.Lock()
	defer m.pairing.mu.Unlock()
	return m.reportedBrowserExecutableLocked(installationID)
}

func (m *Manager) reportedFileAccess(installationID string) (bool, bool) {
	if installationID == "" {
		return false, false
	}
	now := time.Now().UTC()
	m.pairing.mu.Lock()
	defer m.pairing.mu.Unlock()
	for _, sub := range m.pairing.subscribers {
		if sub.installationID == installationID {
			return sub.fileAccess, true
		}
	}
	if report, ok := m.pairing.installs[installationID]; ok && now.Sub(report.lastSeen) <= installReportMaxAge {
		return report.fileAccess, true
	}
	return false, false
}

func (m *Manager) pairingStatusForOwner(tenantID, ownerActorID string) *BrowserPairingStatus {
	owner := browserOwner(tenantID, ownerActorID)
	m.pairing.mu.Lock()
	defer m.pairing.mu.Unlock()
	current := m.pairing.pairings[owner]
	if current == nil {
		return nil
	}
	now := time.Now().UTC()
	if current.State == "pending" && !now.Before(current.ExpiresAt) {
		current.State = "expired"
		current.ErrorCode = "BROWSER_PAIRING_EXPIRED"
		current.Message = "The pairing request expired. Start again to get a new code."
		m.recordPairingResultLocked(current.RequestID, "expired", current.ErrorCode, current.Message)
	}
	expiresAt := current.ExpiresAt
	status := &BrowserPairingStatus{
		State:     current.State,
		RequestID: current.RequestID,
		ErrorCode: current.ErrorCode,
		Message:   current.Message,
		ExpiresAt: &expiresAt,
	}
	if current.State == "pending" || current.State == "verifying" {
		status.Code = current.Code
	}
	return status
}

func (m *Manager) browserStatusForOwner(tenantID, ownerActorID string, connection *browserConnection) BrowserStatus {
	status := m.browserStatus(tenantID, ownerActorID, connection)
	if m.userChromeSupported() {
		supported := true
		installed := m.hasLingerExtensionInstalled("")
		status.PairingSupported = &supported
		status.ExtensionInstalled = &installed
	}
	if connection != nil {
		kind := connection.effectiveExtensionKind()
		status.Extension = kind
		if kind == browserExtensionLinger {
			if allowed, ok := m.reportedFileAccess(connection.InstallationID); ok {
				status.FileAccessAllowed = &allowed
			} else if connection.FileAccessAllowed != nil {
				allowed := *connection.FileAccessAllowed
				status.FileAccessAllowed = &allowed
			}
		} else if data := chromeUserDataDirectory(m.env); data != "" && connection.Profile != "" {
			allowed := !extensionFileAccessOffFor(filepath.Join(data, connection.Profile), playwrightExtensionID)
			status.FileAccessAllowed = &allowed
		}
	}
	if pairing := m.pairingStatusForOwner(tenantID, ownerActorID); pairing != nil {
		status.Pairing = pairing
	}
	return status
}

// BrowserBridgeHandler returns the HTTP handler mounted under /browser/ on the
// Daemon's owner-only control server for Chrome Native Messaging requests and
// persistent NDJSON push subscriptions.
func (m *Manager) BrowserBridgeHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/browser/extension-hello", m.handleBridgeHello)
	mux.HandleFunc("/browser/pairing/inspect", m.handleBridgeInspectPairing)
	mux.HandleFunc("/browser/pairing/status", m.handleBridgePairingStatus)
	mux.HandleFunc("/browser/pairing/cancel", m.handleBridgeCancelPairing)
	mux.HandleFunc("/browser/pairing/approve", m.handleBridgeApprovePairing)
	mux.HandleFunc("/browser/ticket/verify", m.handleBridgeVerifyTicket)
	mux.HandleFunc("/browser/ticket/reject", m.handleBridgeRejectTicket)
	mux.HandleFunc("/browser/grant/revoke", m.handleBridgeRevokeGrant)
	mux.HandleFunc("/browser/extension-events", m.handleBridgeEvents)
	return mux
}

func writeBridgeJSON(w http.ResponseWriter, status int, payload any) {
	encoded, err := json.Marshal(payload)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(encoded)
}

func decodeBridgeJSON(r *http.Request, target any) error {
	defer r.Body.Close()
	data, err := io.ReadAll(io.LimitReader(r.Body, 64*1024))
	if err != nil {
		return err
	}
	return json.Unmarshal(data, target)
}

func (m *Manager) handleBridgeHello(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		InstallationID    string              `json:"installation_id"`
		BrowserExecutable string              `json:"browser_executable"`
		GrantIDs          []string            `json:"grant_ids"`
		Grants            []extensionGrantRef `json:"grants"`
		FileAccess        bool                `json:"file_access"`
	}
	if decodeBridgeJSON(r, &req) != nil {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error_code": "INVALID_REQUEST"})
		return
	}
	now := time.Now().UTC()
	var pendingPayload map[string]any
	var revoked []string
	browserExecutable := validatedBrowserExecutable(req.BrowserExecutable)

	m.browserMu.Lock()
	m.pairing.mu.Lock()
	m.initPairingStateLocked()
	m.prunePairingMapsLocked(now)
	if req.InstallationID != "" {
		prevExec := m.pairing.installs[req.InstallationID].browserExecutable
		if browserExecutable == "" {
			browserExecutable = prevExec
		}
		m.pairing.installs[req.InstallationID] = installationReport{
			browserExecutable: browserExecutable,
			fileAccess:        req.FileAccess,
			lastSeen:          now,
		}
		for _, sub := range m.pairing.subscribers {
			if sub.installationID == req.InstallationID {
				sub.fileAccess = req.FileAccess
				sub.grantIDs = append([]string(nil), req.GrantIDs...)
				if browserExecutable != "" {
					sub.browserExecutable = browserExecutable
				}
			}
		}
	}
	revoked = m.revokedGrantsForExtensionLocked(req.GrantIDs, req.Grants)
	var latest *pendingBrowserPairing
	for _, p := range m.pairing.pairings {
		if p.State == "pending" && now.Before(p.ExpiresAt) {
			if latest == nil || p.ExpiresAt.After(latest.ExpiresAt) {
				latest = p
			}
		}
	}
	if latest != nil {
		pendingPayload = map[string]any{
			"request_id":    latest.RequestID,
			"code":          latest.Code,
			"computer_id":   m.options.ComputerID,
			"computer_name": m.computerDisplayName(),
			"expires_at":    latest.ExpiresAt.Format(time.RFC3339),
		}
	}
	m.pairing.mu.Unlock()
	m.browserMu.Unlock()

	reply := map[string]any{"ok": true}
	if pendingPayload != nil {
		reply["pending_pairing"] = pendingPayload
	}
	if len(revoked) > 0 {
		reply["revoked_grant_ids"] = revoked
	}
	writeBridgeJSON(w, http.StatusOK, reply)
}

func (m *Manager) handleBridgeInspectPairing(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		RequestID string `json:"request_id"`
	}
	if decodeBridgeJSON(r, &req) != nil || req.RequestID == "" {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error_code": "INVALID_REQUEST"})
		return
	}
	now := time.Now().UTC()
	m.pairing.mu.Lock()
	defer m.pairing.mu.Unlock()
	for _, p := range m.pairing.pairings {
		if p.RequestID != req.RequestID {
			continue
		}
		if p.State != "pending" || !now.Before(p.ExpiresAt) {
			if p.State == "pending" {
				p.State = "expired"
				m.recordPairingResultLocked(p.RequestID, "expired", "PAIRING_EXPIRED", "This pairing request has expired.")
			}
			writeBridgeJSON(w, http.StatusOK, map[string]any{
				"ok": false, "matched": true, "state": p.State, "error_code": "PAIRING_EXPIRED",
				"error": "This pairing request has expired or was already used.",
			})
			return
		}
		writeBridgeJSON(w, http.StatusOK, map[string]any{
			"ok": true, "matched": true, "state": p.State,
			"pairing": map[string]any{
				"request_id":    p.RequestID,
				"code":          p.Code,
				"computer_id":   m.options.ComputerID,
				"computer_name": m.computerDisplayName(),
				"expires_at":    p.ExpiresAt.Format(time.RFC3339),
			},
		})
		return
	}
	writeBridgeJSON(w, http.StatusOK, map[string]any{
		"ok": false, "matched": false, "error_code": "PAIRING_NOT_FOUND",
		"error": "Pairing request was not found.",
	})
}

func (m *Manager) handleBridgePairingStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		RequestID string `json:"request_id"`
	}
	if decodeBridgeJSON(r, &req) != nil || req.RequestID == "" {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error_code": "INVALID_REQUEST"})
		return
	}
	now := time.Now().UTC()
	m.pairing.mu.Lock()
	defer m.pairing.mu.Unlock()
	for _, p := range m.pairing.pairings {
		if p.RequestID != req.RequestID {
			continue
		}
		if p.State == "pending" && !now.Before(p.ExpiresAt) {
			p.State = "expired"
			p.ErrorCode = "BROWSER_PAIRING_EXPIRED"
			p.Message = "The pairing request expired."
			m.recordPairingResultLocked(p.RequestID, "expired", p.ErrorCode, p.Message)
		}
		writeBridgeJSON(w, http.StatusOK, map[string]any{
			"ok":         true,
			"matched":    true,
			"state":      p.State,
			"error_code": p.ErrorCode,
			"error":      p.Message,
		})
		return
	}
	if res, ok := m.pairing.results[req.RequestID]; ok {
		writeBridgeJSON(w, http.StatusOK, map[string]any{
			"ok":         true,
			"matched":    true,
			"state":      res.State,
			"error_code": res.ErrorCode,
			"error":      res.Message,
		})
		return
	}
	writeBridgeJSON(w, http.StatusOK, map[string]any{
		"ok": false, "matched": false, "state": "unknown", "error_code": "PAIRING_NOT_FOUND",
	})
}

func (m *Manager) handleBridgeCancelPairing(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		RequestID string `json:"request_id"`
	}
	if decodeBridgeJSON(r, &req) != nil || req.RequestID == "" {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error_code": "INVALID_REQUEST"})
		return
	}
	var grantID string
	matched := false
	m.pairing.mu.Lock()
	m.initPairingStateLocked()
	for owner, p := range m.pairing.pairings {
		if p.RequestID == req.RequestID {
			grantID = m.cancelOwnerPairingLocked(owner, "Pairing was cancelled in Chrome.")
			matched = true
			break
		}
	}
	m.pairing.mu.Unlock()
	if grantID != "" {
		m.pushDisconnectGrant(grantID)
	}
	writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": matched, "matched": matched})
}

func (m *Manager) handleBridgeApprovePairing(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		RequestID         string `json:"request_id"`
		InstallationID    string `json:"installation_id"`
		ExtensionID       string `json:"extension_id"`
		BrowserExecutable string `json:"browser_executable"`
		FileAccess        bool   `json:"file_access"`
	}
	if decodeBridgeJSON(r, &req) != nil || req.RequestID == "" || req.InstallationID == "" {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error_code": "INVALID_REQUEST"})
		return
	}
	approvedExtensionID := ""
	if req.ExtensionID != "" && slices.Contains(LingerExtensionIDs(), req.ExtensionID) {
		approvedExtensionID = req.ExtensionID
	}
	now := time.Now().UTC()
	m.pairing.mu.Lock()
	m.initPairingStateLocked()
	var pairing *pendingBrowserPairing
	for _, candidate := range m.pairing.pairings {
		if candidate.RequestID == req.RequestID {
			pairing = candidate
			break
		}
	}
	if pairing == nil {
		m.pairing.mu.Unlock()
		writeBridgeJSON(w, http.StatusOK, map[string]any{
			"ok": false, "matched": false, "error_code": "PAIRING_NOT_FOUND",
			"error": "Pairing request was not found.",
		})
		return
	}
	if pairing.State != "pending" || !now.Before(pairing.ExpiresAt) {
		if pairing.State == "pending" {
			pairing.State = "expired"
			m.recordPairingResultLocked(pairing.RequestID, "expired", "PAIRING_EXPIRED", "This pairing request has expired.")
		}
		m.pairing.mu.Unlock()
		writeBridgeJSON(w, http.StatusOK, map[string]any{
			"ok": false, "matched": true, "error_code": "PAIRING_EXPIRED",
			"error": "This pairing request has expired or was cancelled. Start again from Linger.",
		})
		return
	}
	verifyCtx, cancelVerify := context.WithTimeout(context.Background(), browserVerifyTimeout)
	grantID := "grant-" + rand.Text()
	pairing.State = "verifying"
	pairing.GrantID = grantID
	pairing.InstallationID = req.InstallationID
	pairing.cancelVerify = cancelVerify
	fileAccess := req.FileAccess
	browserExecutable := validatedBrowserExecutable(req.BrowserExecutable)
	if browserExecutable == "" {
		browserExecutable = m.reportedBrowserExecutableLocked(req.InstallationID)
	}
	m.pairing.installs[req.InstallationID] = installationReport{
		browserExecutable: browserExecutable,
		fileAccess:        fileAccess,
		lastSeen:          now,
	}
	profile := pairing.Profile
	if profile == "" {
		if approvedExtensionID != "" {
			if found, err := findUserChromeForExtension(m.env, "", approvedExtensionID); err == nil {
				profile = found.profile
			}
		}
		if profile == "" {
			if found, detectedID, err := findUserChromeForLinger(m.env, ""); err == nil {
				profile = found.profile
				if approvedExtensionID == "" {
					approvedExtensionID = detectedID
				}
			} else {
				profile = "Default"
			}
		}
	}
	candidate := &browserConnection{
		TenantID:          pairing.TenantID,
		OwnerActorID:      pairing.OwnerActorID,
		ExtensionKind:     browserExtensionLinger,
		ExtensionID:       approvedExtensionID,
		BrowserExecutable: browserExecutable,
		Profile:           profile,
		GrantID:           grantID,
		InstallationID:    req.InstallationID,
		FileAccessAllowed: &fileAccess,
		State:             browserConnected,
		ConfiguredAt:      now,
	}
	requestID := pairing.RequestID
	owner := browserOwner(pairing.TenantID, pairing.OwnerActorID)
	m.pairing.mu.Unlock()

	go m.verifyPairedConnection(verifyCtx, cancelVerify, owner, requestID, candidate)

	writeBridgeJSON(w, http.StatusOK, map[string]any{
		"ok":            true,
		"matched":       true,
		"grant_id":      grantID,
		"computer_id":   m.options.ComputerID,
		"computer_name": m.computerDisplayName(),
	})
}

func (m *Manager) verifyPairedConnection(verifyCtx context.Context, cancel context.CancelFunc, owner, requestID string, candidate *browserConnection) {
	defer cancel()
	// Wait briefly for the extension to persist its newly approved grant and
	// establish its Native Messaging push subscription before verifying.
	deadline := time.Now().Add(1500 * time.Millisecond)
	for time.Now().Before(deadline) {
		if verifyCtx.Err() != nil {
			return
		}
		m.pairing.mu.Lock()
		subscribed := false
		for _, sub := range m.pairing.subscribers {
			if sub.installationID == candidate.InstallationID && slices.Contains(sub.grantIDs, candidate.GrantID) {
				subscribed = true
				break
			}
		}
		m.pairing.mu.Unlock()
		if subscribed {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}

	verify := m.verifyUserChromeFn
	if verify == nil {
		verify = m.verifyUserChrome
	}
	err := verify(verifyCtx, candidate)

	// Acquire browserMu BEFORE pairing.mu consistently so disconnect/configure
	// and verification commit strictly serialize without ever writing back a
	// revoked connection.
	m.browserMu.Lock()
	m.pairing.mu.Lock()
	current := m.pairing.pairings[owner]
	stillActive := current != nil && current.RequestID == requestID && current.State == "verifying" && !m.isGrantRevokedLocked(candidate.GrantID)
	if !stillActive {
		m.pushDisconnectGrantLocked(candidate.GrantID)
		m.pairing.mu.Unlock()
		m.browserMu.Unlock()
		return
	}
	if err != nil {
		classified := classifyUserChromeError(err, browserExtensionLinger)
		current.State = "failed"
		current.ErrorCode = classified.Code
		current.Message = classified.Message
		current.cancelVerify = nil
		m.recordPairingResultLocked(requestID, "failed", classified.Code, classified.Message)
		m.pushDisconnectGrantLocked(candidate.GrantID)
		m.pairing.mu.Unlock()
		m.browserMu.Unlock()
		return
	}

	candidate.VerifiedAt = time.Now().UTC()
	previous, _ := m.loadBrowserConnection(candidate.TenantID, candidate.OwnerActorID)
	storeErr := m.storeBrowserConnection(candidate)
	if storeErr != nil {
		slog.Warn("browser.pairing_store_failed", "error", storeErr)
		current.State = "failed"
		current.ErrorCode = "BROWSER_CONNECTION_FAILED"
		current.Message = "Could not save the verified browser connection."
		current.cancelVerify = nil
		m.recordPairingResultLocked(requestID, "failed", current.ErrorCode, current.Message)
		m.pushDisconnectGrantLocked(candidate.GrantID)
		m.pairing.mu.Unlock()
		m.browserMu.Unlock()
		return
	}
	// Clear any earlier "Skip and remember" marker once the verified extension
	// connection is stored so the owner transitions cleanly to connected Chrome.
	if clearErr := m.setBrowserConnectionSkippedLocked(candidate.TenantID, candidate.OwnerActorID, false); clearErr != nil {
		slog.Warn("browser.pairing_clear_skip_failed", "error", clearErr)
		if previous != nil {
			_ = m.storeBrowserConnection(previous)
		} else {
			_ = os.Remove(m.browserConnectionPath(candidate.TenantID, candidate.OwnerActorID))
		}
		current.State = "failed"
		current.ErrorCode = "BROWSER_CONNECTION_FAILED"
		current.Message = "Could not save the verified browser connection."
		current.cancelVerify = nil
		m.recordPairingResultLocked(requestID, "failed", current.ErrorCode, current.Message)
		m.pushDisconnectGrantLocked(candidate.GrantID)
		m.pairing.mu.Unlock()
		m.browserMu.Unlock()
		return
	}
	delete(m.pairing.pairings, owner)
	m.recordPairingResultLocked(requestID, "completed", "", "")
	if previous != nil && previous.GrantID != "" && previous.GrantID != candidate.GrantID {
		m.pushDisconnectGrantLocked(previous.GrantID)
	}
	replaced := previous != nil && previous.identityKey() != candidate.identityKey()
	m.pairing.mu.Unlock()
	var detached detachedUserChromeSessions
	if replaced {
		// Bump ownerDisconnectGen and detach old sessions before releasing
		// browserMu so concurrent Bind/resolveUserChrome callers cannot pair
		// the new candidate with the pre-replacement generation.
		detached = m.detachOwnerUserChrome(owner)
	}
	m.browserMu.Unlock()
	if replaced {
		m.closeDetachedOwnerUserChrome(detached)
	}
}

func (m *Manager) handleBridgeVerifyTicket(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		Ticket         string `json:"ticket"`
		InstallationID string `json:"installation_id"`
		RelayURL       string `json:"relay_url"`
		FileAccess     bool   `json:"file_access"`
	}
	if decodeBridgeJSON(r, &req) != nil || req.Ticket == "" {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error_code": "INVALID_REQUEST"})
		return
	}
	now := time.Now().UTC()
	m.pairing.mu.Lock()
	defer m.pairing.mu.Unlock()
	m.initPairingStateLocked()
	ticket := m.pairing.tickets[req.Ticket]
	if ticket == nil {
		writeBridgeJSON(w, http.StatusOK, map[string]any{
			"ok": false, "matched": false, "error_code": "TICKET_INVALID",
			"error": "Session ticket was not recognized.",
		})
		return
	}
	if ticket.Consumed || !now.Before(ticket.ExpiresAt) {
		if !now.Before(ticket.ExpiresAt) {
			delete(m.pairing.tickets, req.Ticket)
		}
		writeBridgeJSON(w, http.StatusOK, map[string]any{
			"ok": false, "matched": true, "error_code": "TICKET_EXPIRED",
			"error": "Session ticket expired or was already used.",
		})
		return
	}
	if ticket.InstallationID != "" && req.InstallationID != ticket.InstallationID {
		writeBridgeJSON(w, http.StatusOK, map[string]any{
			"ok": false, "matched": true, "error_code": "PROFILE_MISMATCH",
			"error": "This Chrome profile does not match the authorized Linger profile.",
		})
		return
	}
	if ticket.RelayURL != "" && ticket.RelayURL != req.RelayURL {
		writeBridgeJSON(w, http.StatusOK, map[string]any{
			"ok": false, "matched": true, "error_code": "RELAY_MISMATCH",
			"error": "Relay endpoint did not match the session ticket.",
		})
		return
	}
	// Mark consumed to prevent replay, while keeping the entry registered until
	// launch cleanup so a subsequent reject_ticket (e.g. local grant_revoked)
	// still delivers its rejection reason to the waiting Playwright child.
	ticket.Consumed = true
	if req.InstallationID != "" {
		existing := m.pairing.installs[req.InstallationID]
		existing.fileAccess = req.FileAccess
		existing.lastSeen = now
		m.pairing.installs[req.InstallationID] = existing
	}
	writeBridgeJSON(w, http.StatusOK, map[string]any{
		"ok":              true,
		"matched":         true,
		"computer_id":     m.options.ComputerID,
		"grant_id":        ticket.GrantID,
		"client_name":     ticket.ClientName,
		"background":      ticket.Background,
		"tab_group_title": ticket.TabGroupTitle,
		"tab_group_color": ticket.TabGroupColor,
	})
}

func (m *Manager) handleBridgeRejectTicket(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		Ticket         string `json:"ticket"`
		InstallationID string `json:"installation_id"`
		Reason         string `json:"reason"`
	}
	if decodeBridgeJSON(r, &req) != nil || req.Ticket == "" {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error_code": "INVALID_REQUEST"})
		return
	}
	m.pairing.mu.Lock()
	ticket := m.pairing.tickets[req.Ticket]
	if ticket != nil && ticket.InstallationID != "" && req.InstallationID != ticket.InstallationID {
		m.pairing.mu.Unlock()
		writeBridgeJSON(w, http.StatusOK, map[string]any{
			"ok": false, "matched": true, "error_code": "PROFILE_MISMATCH",
			"error": "This Chrome profile does not match the authorized Linger profile.",
		})
		return
	}
	var grantID string
	var installationID string
	if ticket != nil {
		grantID = ticket.GrantID
		installationID = ticket.InstallationID
		delete(m.pairing.tickets, req.Ticket)
		reason := req.Reason
		if reason == "" {
			reason = "rejected"
		}
		select {
		case ticket.Rejected <- reason:
		default:
		}
	}
	m.pairing.mu.Unlock()

	if req.Reason == "grant_revoked" && grantID != "" {
		_, _, _ = m.revokeGrantByID(grantID, installationID)
	}
	writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": ticket != nil, "matched": ticket != nil})
}

func (m *Manager) handleBridgeRevokeGrant(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		GrantID        string `json:"grant_id"`
		InstallationID string `json:"installation_id"`
		ComputerID     string `json:"computer_id"`
	}
	if decodeBridgeJSON(r, &req) != nil || req.GrantID == "" {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error_code": "INVALID_REQUEST"})
		return
	}
	revoked, mismatch, err := m.revokeGrantByID(req.GrantID, req.InstallationID)
	if err != nil {
		writeBridgeJSON(w, http.StatusInternalServerError, map[string]any{
			"ok": false, "matched": true, "error_code": "REVOKE_FAILED", "error": err.Error(),
		})
		return
	}
	if mismatch {
		writeBridgeJSON(w, http.StatusOK, map[string]any{
			"ok": false, "matched": true, "error_code": "PROFILE_MISMATCH",
			"error": "This Chrome profile does not match the authorized Linger profile.",
		})
		return
	}
	if !revoked && req.ComputerID != "" && req.ComputerID == m.options.ComputerID {
		// Idempotent acknowledgement when the owning Daemon already removed this
		// grant (e.g. a prior revoke reply was lost before Chrome received it).
		writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": true, "matched": true, "already_revoked": true})
		return
	}
	writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": revoked, "matched": revoked})
}

func (m *Manager) revokeGrantByID(grantID, installationID string) (bool, bool, error) {
	if grantID == "" {
		return false, false, nil
	}
	dir := filepath.Join(m.options.StateDirectory, "computer-tools", "browser-connections")
	matched := false
	mismatch := false
	var owners []string
	var removeErrs []error

	// Acquire browserMu before pairing.mu consistently so revoking a grant
	// mid-verification cancels it before verifyPairedConnection can persist it.
	m.browserMu.Lock()
	m.pairing.mu.Lock()
	m.initPairingStateLocked()
	for owner, pairing := range m.pairing.pairings {
		if pairing.GrantID != grantID {
			continue
		}
		if pairing.InstallationID != "" && installationID != pairing.InstallationID {
			mismatch = true
			continue
		}
		if pairing.cancelVerify != nil {
			pairing.cancelVerify()
			pairing.cancelVerify = nil
		}
		pairing.State = "cancelled"
		m.recordPairingResultLocked(pairing.RequestID, "cancelled", "PAIRING_CANCELLED", "Authorization was revoked in Chrome.")
		delete(m.pairing.pairings, owner)
		owners = append(owners, owner)
		matched = true
	}

	entries, err := os.ReadDir(dir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		m.pairing.mu.Unlock()
		m.browserMu.Unlock()
		return false, false, err
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		path := filepath.Join(dir, entry.Name())
		data, readErr := os.ReadFile(path)
		if readErr != nil {
			continue
		}
		var stored browserConnection
		if json.Unmarshal(data, &stored) != nil || stored.GrantID != grantID {
			continue
		}
		if stored.InstallationID != "" && installationID != stored.InstallationID {
			mismatch = true
			continue
		}
		if rmErr := os.Remove(path); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			removeErrs = append(removeErrs, rmErr)
			continue
		}
		owners = append(owners, browserOwner(stored.TenantID, stored.OwnerActorID))
		matched = true
	}
	if matched {
		m.pushDisconnectGrantLocked(grantID)
	}
	m.pairing.mu.Unlock()
	var detachedList []detachedUserChromeSessions
	if matched && len(removeErrs) == 0 {
		for _, owner := range owners {
			detachedList = append(detachedList, m.detachOwnerUserChrome(owner))
		}
	}
	m.browserMu.Unlock()

	if len(removeErrs) > 0 {
		return false, false, errors.Join(removeErrs...)
	}
	for _, detached := range detachedList {
		m.closeDetachedOwnerUserChrome(detached)
	}
	return matched, mismatch && !matched, nil
}

func (m *Manager) handleBridgeEvents(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		InstallationID    string              `json:"installation_id"`
		BrowserExecutable string              `json:"browser_executable"`
		GrantIDs          []string            `json:"grant_ids"`
		Grants            []extensionGrantRef `json:"grants"`
		FileAccess        bool                `json:"file_access"`
	}
	if decodeBridgeJSON(r, &req) != nil || req.InstallationID == "" {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error_code": "INVALID_REQUEST"})
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	browserExecutable := validatedBrowserExecutable(req.BrowserExecutable)
	sub := &extensionSubscriber{
		id:                "sub-" + rand.Text(),
		installationID:    req.InstallationID,
		browserExecutable: browserExecutable,
		fileAccess:        req.FileAccess,
		grantIDs:          append([]string(nil), req.GrantIDs...),
		events:            make(chan map[string]any, 32),
		done:              make(chan struct{}),
	}
	m.browserMu.Lock()
	m.pairing.mu.Lock()
	m.initPairingStateLocked()
	stopCh := m.pairing.stopCh
	if m.pairing.stopped {
		m.pairing.mu.Unlock()
		m.browserMu.Unlock()
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	// Evict any stale stream for the same Chrome profile before registering the
	// new subscriber, draining any unread buffered events into the replacement
	// so subscribe refreshes during pairing never drop attach_relay notifications.
	for id, existing := range m.pairing.subscribers {
		if existing.installationID == req.InstallationID {
			delete(m.pairing.subscribers, id)
		drainExisting:
			for {
				select {
				case ev := <-existing.events:
					select {
					case sub.events <- ev:
					default:
					}
				default:
					break drainExisting
				}
			}
			close(existing.done)
		}
	}
	if sub.browserExecutable == "" {
		sub.browserExecutable = validatedBrowserExecutable(m.pairing.installs[req.InstallationID].browserExecutable)
	}
	m.pairing.subscribers[sub.id] = sub
	m.pairing.installs[req.InstallationID] = installationReport{
		browserExecutable: sub.browserExecutable,
		fileAccess:        req.FileAccess,
		lastSeen:          time.Now().UTC(),
	}
	// Immediately notify the subscriber of any locally-held grants that were
	// revoked on this Daemon (even across Daemon restarts or >24h offline).
	for _, grantID := range m.revokedGrantsForExtensionLocked(req.GrantIDs, req.Grants) {
		select {
		case sub.events <- map[string]any{
			"event":       "disconnect_grant",
			"grant_id":    grantID,
			"computer_id": m.options.ComputerID,
		}:
		default:
		}
	}
	m.pairing.mu.Unlock()
	m.browserMu.Unlock()

	defer func() {
		m.pairing.mu.Lock()
		delete(m.pairing.subscribers, sub.id)
		m.pairing.mu.Unlock()
	}()

	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	flusher.Flush()

	ctx := r.Context()
	for {
		select {
		case <-sub.done:
			return
		default:
		}
		select {
		case <-ctx.Done():
			return
		case <-stopCh:
			return
		case <-sub.done:
			return
		case event := <-sub.events:
			encoded, err := json.Marshal(event)
			if err != nil {
				continue
			}
			if _, err := w.Write(append(encoded, '\n')); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

func (m *Manager) registerLaunchTicket(chrome *browserConnection, clientName string) (*browserLaunchTicket, func()) {
	ticket := &browserLaunchTicket{
		Ticket:         "tkt-" + rand.Text(),
		GrantID:        chrome.GrantID,
		InstallationID: chrome.InstallationID,
		ClientName:     clientName,
		Background:     true,
		TabGroupTitle:  "Linger",
		TabGroupColor:  "purple",
		ExpiresAt:      time.Now().UTC().Add(browserTicketTTL),
		Rejected:       make(chan string, 1),
		RelayClosed:    make(chan struct{}, 1),
	}
	m.pairing.mu.Lock()
	m.initPairingStateLocked()
	m.pairing.tickets[ticket.Ticket] = ticket
	m.pairing.mu.Unlock()
	cleanup := func() {
		m.pairing.mu.Lock()
		delete(m.pairing.tickets, ticket.Ticket)
		m.pairing.mu.Unlock()
	}
	return ticket, cleanup
}

// startRelayCallbackServer opens a per-child loopback HTTP endpoint that
// receives Playwright's CDPRelayServer endpoint (pushing it over Native
// Messaging without Chrome window activation) and observes extension WebSocket
// closures so stale single-use-ticket Playwright children are evicted cleanly.
func (m *Manager) startRelayCallbackServer(ticket *browserLaunchTicket) (string, func(), error) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", nil, err
	}
	secretPath := "/relay/" + rand.Text()
	closedPath := secretPath + "/closed"
	notifyRelayClosed := func() {
		select {
		case ticket.RelayClosed <- struct{}{}:
		default:
		}
	}
	server := &http.Server{
		ReadHeaderTimeout: 5 * time.Second,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			if r.URL.Path == closedPath {
				var req struct {
					Token  string `json:"token"`
					Reason string `json:"reason"`
				}
				if decodeBridgeJSON(r, &req) != nil || subtle.ConstantTimeCompare([]byte(req.Token), []byte(ticket.Ticket)) != 1 {
					writeBridgeJSON(w, http.StatusForbidden, map[string]any{"error": "invalid relay closed notification"})
					return
				}
				notifyRelayClosed()
				writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": true})
				return
			}
			if r.URL.Path != secretPath {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			var req struct {
				MCPRelayURL string `json:"mcpRelayUrl"`
				ClientName  string `json:"clientName"`
				Token       string `json:"token"`
			}
			if decodeBridgeJSON(r, &req) != nil || subtle.ConstantTimeCompare([]byte(req.Token), []byte(ticket.Ticket)) != 1 || !isLoopbackWebSocketURL(req.MCPRelayURL) {
				writeBridgeJSON(w, http.StatusForbidden, map[string]any{"error": "invalid relay callback request"})
				return
			}
			now := time.Now().UTC()
			m.pairing.mu.Lock()
			registered, exists := m.pairing.tickets[ticket.Ticket]
			if !exists || registered != ticket || ticket.Consumed || !now.Before(ticket.ExpiresAt) {
				consumed := exists && registered == ticket && ticket.Consumed
				m.pairing.mu.Unlock()
				if consumed {
					// Playwright tried to reconnect after its first extension
					// WebSocket closed; evict this single-use child immediately.
					notifyRelayClosed()
				}
				writeBridgeJSON(w, http.StatusForbidden, map[string]any{"error": "session ticket expired or already used"})
				return
			}
			if m.isGrantRevokedLocked(ticket.GrantID) {
				delete(m.pairing.tickets, ticket.Ticket)
				m.pairing.mu.Unlock()
				select {
				case ticket.Rejected <- "grant_revoked":
				default:
				}
				writeBridgeJSON(w, http.StatusForbidden, map[string]any{"error": "grant revoked"})
				return
			}
			if req.ClientName != "" {
				ticket.ClientName = req.ClientName
			}
			ticket.RelayURL = req.MCPRelayURL
			handled := m.pushAttachRelayLocked(ticket.InstallationID, ticket, req.MCPRelayURL)
			m.pairing.mu.Unlock()

			// Leave the server open until child shutdown so the response always
			// flushes cleanly and /closed notifications can arrive later.
			writeBridgeJSON(w, http.StatusOK, map[string]any{"handled": handled})
		}),
	}
	go func() { _ = server.Serve(listener) }()
	callbackURL := "http://" + listener.Addr().String() + secretPath
	closeServer := func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdownCtx)
	}
	return callbackURL, closeServer, nil
}

func isLoopbackWebSocketURL(raw string) bool {
	parsed, err := url.Parse(raw)
	if err != nil {
		return false
	}
	if parsed.Scheme != "ws" && parsed.Scheme != "wss" {
		return false
	}
	host := parsed.Hostname()
	return host == "127.0.0.1" || host == "::1"
}

func launchChromeURL(executable, profile, targetURL string) {
	if executable == "" || targetURL == "" {
		return
	}
	var args []string
	if profile != "" {
		args = append(args, "--profile-directory="+profile)
	}
	args = append(args, targetURL)
	cmd := exec.Command(executable, args...)
	// Wait for the short-lived Chrome URL handoff process so it is always reaped.
	if err := cmd.Run(); err != nil {
		slog.Debug("browser.launch_url_failed", "error", err)
	}
}

var errUserChromeDisconnected = codedError("BROWSER_DISCONNECTED", "Chrome was disconnected while this task was running. Reconnect Chrome before calling browser tools again")

var errUserChromeTransient = codedError("BROWSER_CONNECTION_FAILED", "the Linger Chrome extension did not complete the connection in time. Keep Chrome open and retry")
