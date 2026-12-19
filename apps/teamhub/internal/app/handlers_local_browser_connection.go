package app

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type localBrowserConnectionSkipper struct {
	app *App
}

func (s localBrowserConnectionSkipper) SkipLocalBrowserConnection(ctx context.Context, tenantID, ownerActorID, computerID string) error {
	command := roomagent.LocalBrowserConnectionCommand{
		Action: roomagent.LocalBrowserConnectionSkip, TenantID: tenantID, OwnerActorID: ownerActorID, ComputerID: computerID,
	}
	status, err := s.app.localComputers.ConnectLocalBrowser(ctx, command)
	if err != nil {
		return err
	}
	s.app.stopBrowserPairingWatch(tenantID, ownerActorID, computerID)
	if strings.EqualFold(strings.TrimSpace(status.State), "connected") {
		// Pairing or token configure already succeeded before the skip click;
		// settle waiting cards as connected and reject the stale skip decision.
		status.State = "connected"
		s.app.settleBrowserConnectionCards(ctx, command, status)
		return typedcard.ErrConflict
	}
	return nil
}

func isLocalBrowserConnectionError(err error) bool {
	return errors.Is(err, roomagent.ErrLocalComputerNotFound) ||
		errors.Is(err, roomagent.ErrLocalComputerOffline) ||
		errors.Is(err, roomagent.ErrLocalBrowserUnsupported) ||
		errors.Is(err, roomagent.ErrLocalBrowserConnectionTimeout) ||
		errors.Is(err, roomagent.ErrLocalBrowserConnectionFailed)
}

const browserExtensionTokenPrefix = "PLAYWRIGHT_MCP_EXTENSION_TOKEN=" //nolint:gosec // G101: the variable name prefix, not a credential

var (
	browserExtensionTokenPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{20,256}$`)
	browserProfilePattern        = regexp.MustCompile(`^(Default|Profile [1-9][0-9]{0,3}|Guest Profile)$`)
)

// The browser connection handlers persist nothing and never log the request
// body: the configure body carries the Playwright Extension token.
func (a *App) getLocalComputerBrowserConnection(c *gin.Context) {
	a.forwardLocalBrowserConnection(c, roomagent.LocalBrowserConnectionCommand{Action: roomagent.LocalBrowserConnectionStatusAction})
}

func (a *App) putLocalComputerBrowserConnection(c *gin.Context) {
	var request httpapi.BrowserConnectionConfigureRequest
	if err := decodeJSON(c, &request); err != nil || request.ExtensionToken == nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Browser connection request is invalid")
		return
	}
	token, ok := normalizeBrowserExtensionToken(*request.ExtensionToken)
	if !ok {
		a.writeError(c, http.StatusBadRequest, "INVALID_BROWSER_TOKEN", "Paste the token shown by the Playwright Extension")
		return
	}
	command := roomagent.LocalBrowserConnectionCommand{Action: roomagent.LocalBrowserConnectionConfigure, ExtensionToken: token}
	if request.Profile != nil {
		if !browserProfilePattern.MatchString(*request.Profile) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Browser profile is invalid")
			return
		}
		command.Profile = *request.Profile
	}
	a.forwardLocalBrowserConnection(c, command)
}

func (a *App) deleteLocalComputerBrowserConnection(c *gin.Context) {
	a.forwardLocalBrowserConnection(c, roomagent.LocalBrowserConnectionCommand{Action: roomagent.LocalBrowserConnectionDisconnect})
}

func (a *App) postLocalComputerBrowserPairing(c *gin.Context) {
	command := roomagent.LocalBrowserConnectionCommand{Action: roomagent.LocalBrowserConnectionStartPairing}
	if c.Request.Body != nil {
		// Read with a bounded limit so chunked HTTP requests (ContentLength == -1)
		// decode their optional profile instead of silently skipping the body.
		raw, readErr := io.ReadAll(io.LimitReader(c.Request.Body, 16*1024+1))
		if readErr != nil || len(raw) > 16*1024 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Browser pairing request is invalid")
			return
		}
		if len(bytes.TrimSpace(raw)) > 0 {
			var request httpapi.BrowserPairingStartRequest
			if err := decodeStrictJSONBytes(raw, &request); err != nil {
				a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Browser pairing request is invalid")
				return
			}
			if request.Profile != nil {
				if !browserProfilePattern.MatchString(*request.Profile) {
					a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Browser profile is invalid")
					return
				}
				command.Profile = *request.Profile
			}
		}
	}
	a.forwardLocalBrowserConnection(c, command)
}

func (a *App) deleteLocalComputerBrowserPairing(c *gin.Context) {
	a.forwardLocalBrowserConnection(c, roomagent.LocalBrowserConnectionCommand{Action: roomagent.LocalBrowserConnectionCancelPairing})
}

func (a *App) forwardLocalBrowserConnection(c *gin.Context, command roomagent.LocalBrowserConnectionCommand) {
	tenantID := c.Param("tenantId")
	ownerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	if a.localComputers == nil {
		a.writeError(c, http.StatusServiceUnavailable, "BROWSER_CONNECTION_UNAVAILABLE", "Browser connection is unavailable")
		return
	}
	command.TenantID, command.OwnerActorID, command.ComputerID = tenantID, ownerID, c.Param("computerId")
	status, err := a.localComputers.ConnectLocalBrowser(c.Request.Context(), command)
	if err != nil {
		a.writeLocalBrowserConnectionError(c, command.Action, err)
		return
	}
	a.settleBrowserConnectionCards(c.Request.Context(), command, status)
	switch {
	case command.Action == roomagent.LocalBrowserConnectionStartPairing &&
		status.Pairing != nil &&
		(status.Pairing.State == "pending" || status.Pairing.State == "verifying"):
		a.watchPendingBrowserPairing(command, status.Pairing)
	case command.Action == roomagent.LocalBrowserConnectionCancelPairing,
		command.Action == roomagent.LocalBrowserConnectionDisconnect,
		command.Action == roomagent.LocalBrowserConnectionSkip,
		command.Action == roomagent.LocalBrowserConnectionConfigure,
		status.State == "connected":
		a.stopBrowserPairingWatch(command.TenantID, command.OwnerActorID, command.ComputerID)
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, browserConnectionStatusModel(status))
}

type browserPairingWatchEntry struct {
	id     uint64
	cancel context.CancelFunc
}

var browserPairingWatchInterval = 3 * time.Second

const (
	browserPairingWatchMaxDuration = 6 * time.Minute
	browserPairingWatchGrace       = 30 * time.Second
)

func browserPairingWatchKey(tenantID, ownerActorID, computerID string) string {
	return tenantID + "\x00" + ownerActorID + "\x00" + computerID
}

func (a *App) stopBrowserPairingWatch(tenantID, ownerActorID, computerID string) {
	key := browserPairingWatchKey(tenantID, ownerActorID, computerID)
	a.browserPairingWatchMu.Lock()
	entry, ok := a.browserPairingWatchCancel[key]
	if ok {
		delete(a.browserPairingWatchCancel, key)
	}
	a.browserPairingWatchMu.Unlock()
	if ok && entry.cancel != nil {
		entry.cancel()
	}
}

// watchPendingBrowserPairing polls a pending async Chrome pairing briefly in
// the background so waiting browser-connection cards settle and wake their
// Agent even if the user closes the Web dialog before clicking Allow in Chrome.
func (a *App) watchPendingBrowserPairing(command roomagent.LocalBrowserConnectionCommand, pairing *roomagent.LocalBrowserPairingState) {
	if (a.typedCards == nil && a.settleBrowserConnections == nil) || a.localComputers == nil || a.workerContext == nil {
		return
	}
	duration := browserPairingWatchMaxDuration
	if pairing.ExpiresAt != nil {
		if remaining := time.Until(*pairing.ExpiresAt) + browserPairingWatchGrace; remaining > 0 && remaining < duration {
			duration = remaining
		}
	}
	key := browserPairingWatchKey(command.TenantID, command.OwnerActorID, command.ComputerID)
	watchCtx, cancel := context.WithTimeout(a.workerContext, duration)

	a.browserPairingWatchMu.Lock()
	if a.browserPairingWatchCancel == nil {
		a.browserPairingWatchCancel = map[string]browserPairingWatchEntry{}
	}
	a.browserPairingWatchSeq++
	watchID := a.browserPairingWatchSeq
	prev := a.browserPairingWatchCancel[key]
	a.browserPairingWatchCancel[key] = browserPairingWatchEntry{id: watchID, cancel: cancel}
	a.browserPairingWatchMu.Unlock()
	if prev.cancel != nil {
		prev.cancel()
	}

	statusCommand := roomagent.LocalBrowserConnectionCommand{
		Action:       roomagent.LocalBrowserConnectionStatusAction,
		TenantID:     command.TenantID,
		OwnerActorID: command.OwnerActorID,
		ComputerID:   command.ComputerID,
	}
	requestID := pairing.RequestID
	a.workerWG.Add(1)
	go func() {
		defer a.workerWG.Done()
		defer func() {
			cancel()
			a.browserPairingWatchMu.Lock()
			if cur, ok := a.browserPairingWatchCancel[key]; ok && cur.id == watchID {
				delete(a.browserPairingWatchCancel, key)
			}
			a.browserPairingWatchMu.Unlock()
		}()
		ticker := time.NewTicker(browserPairingWatchInterval)
		defer ticker.Stop()
		for {
			select {
			case <-watchCtx.Done():
				return
			case <-ticker.C:
			}
			pollCtx, cancelPoll := context.WithTimeout(watchCtx, 10*time.Second)
			status, err := a.localComputers.ConnectLocalBrowser(pollCtx, statusCommand)
			cancelPoll()
			if err != nil {
				if errors.Is(err, roomagent.ErrLocalComputerNotFound) || errors.Is(err, roomagent.ErrLocalBrowserUnsupported) {
					return
				}
				continue
			}
			if status.Pairing == nil {
				if status.State == "connected" {
					a.settleBrowserConnectionCards(watchCtx, statusCommand, status)
				}
				return
			}
			if requestID != "" && status.Pairing.RequestID != "" && status.Pairing.RequestID != requestID {
				return
			}
			if status.Pairing.State != "pending" && status.Pairing.State != "verifying" {
				return
			}
		}
	}()
}

func (a *App) writeLocalBrowserConnectionError(c *gin.Context, action roomagent.LocalBrowserConnectionAction, err error) {
	switch {
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
	case errors.Is(err, roomagent.ErrLocalComputerOffline):
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", "Local Computer is offline")
	case errors.Is(err, roomagent.ErrLocalBrowserUnsupported):
		a.writeError(c, http.StatusConflict, "BROWSER_CONNECTION_UNSUPPORTED", "Upgrade the Local Computer before connecting your browser")
	case errors.Is(err, roomagent.ErrLocalBrowserConnectionTimeout):
		a.writeError(c, http.StatusServiceUnavailable, "BROWSER_CONNECTION_TIMEOUT", "Local Computer did not finish connecting your browser")
	case errors.Is(err, roomagent.ErrLocalBrowserConnectionFailed):
		// Forward only the Computer's known codes; each needs its own guidance.
		var typed *roomagent.LocalBrowserConnectionError
		if errors.As(err, &typed) {
			if message, ok := browserConnectionFailures[typed.Code]; ok {
				a.writeError(c, http.StatusBadGateway, typed.Code, message)
				return
			}
		}
		if action == roomagent.LocalBrowserConnectionSkip {
			a.writeError(c, http.StatusBadGateway, "BROWSER_CONNECTION_FAILED", "Local Computer could not save your browser preference")
			return
		}
		a.writeError(c, http.StatusBadGateway, "BROWSER_CONNECTION_FAILED", "Local Computer could not connect your browser")
	default:
		// The error never contains the request body or token.
		a.logger.Error("browser connection failed", "action", string(action), "error", err)
		a.writeError(c, http.StatusServiceUnavailable, "BROWSER_CONNECTION_UNAVAILABLE", "Browser connection is unavailable")
	}
}

// browserConnectionFailures are the Computer failure codes a Human can act on.
var browserConnectionFailures = map[string]string{
	"BROWSER_CONNECTION_UNSUPPORTED": "This Local Computer cannot connect an everyday browser",
	"BROWSER_TOKEN_REJECTED":         "The browser extension did not accept this authorization",
	"BROWSER_EXTENSION_UNAVAILABLE":  "The browser extension is not installed in Chrome",
	"BROWSER_UNAVAILABLE":            "Google Chrome is not installed on the Local Computer",
	"BROWSER_BUSY":                   "An Agent task is using this Chrome",
	"BROWSER_CONNECTION_INVALID":     "The saved browser connection is invalid; connect the browser again",
	"INVALID_BROWSER_TOKEN":          "Paste the token shown by the Playwright Extension",
	"BROWSER_PAIRING_EXPIRED":        "The Chrome pairing request expired; start pairing again",
	"BROWSER_PAIRING_UNSUPPORTED":    "Upgrade the Local Computer before pairing the Linger browser extension",
	"BROWSER_DISCONNECTED":           "Chrome was disconnected; reconnect to continue",
	"BROWSER_PROFILE_MISMATCH":       "The Chrome profile did not match the authorized extension",
}

// normalizeBrowserExtensionToken treats pasted text strictly as data. It
// accepts the bare token or the extension's whole PLAYWRIGHT_MCP_EXTENSION_TOKEN=
// line, optionally quoted, and rejects anything else without echoing it.
func normalizeBrowserExtensionToken(raw string) (string, bool) {
	value := unquoteBrowserToken(strings.TrimSpace(raw))
	value = unquoteBrowserToken(strings.TrimSpace(strings.TrimPrefix(value, browserExtensionTokenPrefix)))
	if !browserExtensionTokenPattern.MatchString(value) {
		return "", false
	}
	return value, true
}

func unquoteBrowserToken(value string) string {
	if len(value) >= 2 && (value[0] == '"' || value[0] == '\'') && value[len(value)-1] == value[0] {
		return value[1 : len(value)-1]
	}
	return value
}

func browserConnectionStatusModel(status roomagent.LocalBrowserConnectionStatus) httpapi.BrowserConnectionStatus {
	model := httpapi.BrowserConnectionStatus{
		Mode:               httpapi.BrowserConnectionStatusMode(status.Mode),
		State:              httpapi.BrowserConnectionStatusState(status.State),
		Platform:           httpapi.BrowserConnectionStatusPlatform(status.Platform),
		ConfiguredAt:       status.ConfiguredAt,
		VerifiedAt:         status.VerifiedAt,
		PairingSupported:   status.PairingSupported,
		ExtensionInstalled: status.ExtensionInstalled,
		FileAccessAllowed:  status.FileAccessAllowed,
	}
	if status.Browser != "" {
		browser := httpapi.BrowserConnectionStatusBrowser(status.Browser)
		model.Browser = &browser
	}
	if status.Extension != "" {
		ext := httpapi.BrowserConnectionExtension(status.Extension)
		model.Extension = &ext
	}
	if status.Profile != "" {
		model.Profile = &status.Profile
	}
	if status.Message != "" {
		model.Message = &status.Message
	}
	if status.Pairing != nil {
		pairing := &httpapi.BrowserPairingState{
			State:     httpapi.BrowserPairingStateState(status.Pairing.State),
			ExpiresAt: status.Pairing.ExpiresAt,
		}
		if status.Pairing.RequestID != "" {
			pairing.RequestId = &status.Pairing.RequestID
		}
		if status.Pairing.Code != "" {
			pairing.Code = &status.Pairing.Code
		}
		if status.Pairing.ErrorCode != "" {
			pairing.ErrorCode = &status.Pairing.ErrorCode
		}
		if status.Pairing.Message != "" {
			pairing.Message = &status.Pairing.Message
		}
		model.Pairing = pairing
	}
	return model
}
