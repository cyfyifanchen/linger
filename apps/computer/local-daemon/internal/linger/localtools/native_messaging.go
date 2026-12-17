package localtools

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/control"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// NativeMessagingHostName is the Chrome Native Messaging host identifier
// shared by the Linger Chrome extension and the local Computer Daemon.
const NativeMessagingHostName = "com.heylinger.computer"

// LingerDevExtensionID is the deterministic Chrome extension ID derived from
// the development public key pinned in apps/chrome-extension/static/manifest.json.
const LingerDevExtensionID = "dlcekmdooeiimphejbclfcgfcgdamaee"

// LingerStoreExtensionID is the Chrome Web Store production extension ID.
// PrimaryLingerExtensionID prefers it, and LingerExtensionIDs allows both the
// Chrome Web Store build and LingerDevExtensionID for unpacked development.
const LingerStoreExtensionID = "iimfdanpgnpccnaobfpiiofkegjeckjh"

// LingerExtensionIDs returns every Linger Chrome extension ID permitted to use
// Native Messaging with this Daemon.
func LingerExtensionIDs() []string {
	if LingerStoreExtensionID != "" && LingerStoreExtensionID != LingerDevExtensionID {
		return []string{LingerStoreExtensionID, LingerDevExtensionID}
	}
	return []string{LingerDevExtensionID}
}

// PrimaryLingerExtensionID returns the Linger Chrome extension ID used when
// opening local pairing or fallback connect pages.
func PrimaryLingerExtensionID() string {
	if LingerStoreExtensionID != "" {
		return LingerStoreExtensionID
	}
	return LingerDevExtensionID
}

// NativeHostHomeDir resolves the user home directory consistently for both
// Daemon registration and Chrome-launched Native Messaging hosts across OSes.
func NativeHostHomeDir(env []string) string {
	if runtime.GOOS == "windows" {
		if profile := environmentValue(env, "USERPROFILE"); profile != "" {
			return profile
		}
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			return home
		}
		return environmentValue(env, "HOME")
	}
	if home := environmentValue(env, "HOME"); home != "" {
		return home
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return home
	}
	return environmentValue(env, "USERPROFILE")
}

// IsNativeMessagingInvocation reports whether argv came from Chrome launching
// a Native Messaging host (chrome-extension://<id>/...) or an explicit
// native-messaging subcommand.
func IsNativeMessagingInvocation(args []string) bool {
	if len(args) == 0 {
		return false
	}
	if args[0] == "native-messaging" {
		return true
	}
	for _, arg := range args {
		if strings.HasPrefix(arg, "chrome-extension://") {
			return true
		}
	}
	return false
}

// NativeHostDaemonRecord identifies one running Local Computer Daemon in the
// user-private multi-daemon discovery directory so Desktop and development
// Daemons coexist cleanly behind a single Native Messaging host manifest.
type NativeHostDaemonRecord struct {
	StateDirectory string    `json:"state_directory"`
	ComputerID     string    `json:"computer_id"`
	DisplayName    string    `json:"display_name"`
	Executable     string    `json:"executable,omitempty"`
	PID            int       `json:"pid"`
	UpdatedAt      time.Time `json:"updated_at"`
}

func nativeHostRegistryDir(homeDir string) string {
	return filepath.Join(homeDir, ".linger", "browser-native-hosts")
}

// RegisterNativeHostDaemon records this running Daemon's control socket state
// directory so Chrome Native Messaging invocations can route to it without
// colliding with another Daemon on the same machine. When unregistered, it
// hands the Native Messaging manifest over to any surviving registered Daemon.
func RegisterNativeHostDaemon(homeDir, stateDirectory, computerID, displayName, executable string, env []string) (func(), error) {
	if homeDir == "" || stateDirectory == "" {
		return func() {}, nil
	}
	dir := nativeHostRegistryDir(homeDir)
	if err := privatefs.EnsureDir(dir); err != nil {
		return nil, err
	}
	sum := sha256.Sum256([]byte(stateDirectory))
	recordPath := filepath.Join(dir, hex.EncodeToString(sum[:12])+".json")
	record := NativeHostDaemonRecord{
		StateDirectory: stateDirectory,
		ComputerID:     computerID,
		DisplayName:    displayName,
		Executable:     executable,
		PID:            os.Getpid(),
		UpdatedAt:      time.Now().UTC(),
	}
	encoded, err := json.Marshal(record)
	if err != nil {
		return nil, err
	}
	if err := privatefs.WriteFile(recordPath, encoded, false); err != nil {
		return nil, err
	}
	envCopy := append([]string(nil), env...)
	return func() {
		_ = os.Remove(recordPath)
		for _, other := range DiscoverNativeHostDaemons(homeDir) {
			if other.Executable == "" || other.Executable == executable {
				continue
			}
			if info, statErr := os.Stat(other.Executable); statErr == nil && info.Mode().IsRegular() {
				_ = InstallNativeMessagingHost(homeDir, other.Executable, envCopy)
				return
			}
		}
	}, nil
}

// DiscoverNativeHostDaemons lists registered Local Computer Daemons sorted
// newest first, ignoring unreadable entries.
func DiscoverNativeHostDaemons(homeDir string) []NativeHostDaemonRecord {
	if homeDir == "" {
		return nil
	}
	entries, err := os.ReadDir(nativeHostRegistryDir(homeDir))
	if err != nil {
		return nil
	}
	var records []NativeHostDaemonRecord
	seen := map[string]bool{}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		path := filepath.Join(nativeHostRegistryDir(homeDir), entry.Name())
		data, err := privatefs.ReadFile(path, 16*1024)
		if err != nil {
			continue
		}
		var record NativeHostDaemonRecord
		if json.Unmarshal(data, &record) != nil || record.StateDirectory == "" || seen[record.StateDirectory] {
			continue
		}
		seen[record.StateDirectory] = true
		records = append(records, record)
	}
	sort.Slice(records, func(i, j int) bool {
		return records[i].UpdatedAt.After(records[j].UpdatedAt)
	})
	return records
}

type nativeMessagingManifest struct {
	Name           string   `json:"name"`
	Description    string   `json:"description"`
	Path           string   `json:"path"`
	Type           string   `json:"type"`
	AllowedOrigins []string `json:"allowed_origins"`
}

func buildNativeMessagingManifest(executable string) ([]byte, error) {
	ids := LingerExtensionIDs()
	origins := make([]string, 0, len(ids))
	for _, id := range ids {
		origins = append(origins, "chrome-extension://"+id+"/")
	}
	manifest := nativeMessagingManifest{
		Name:           NativeMessagingHostName,
		Description:    "Linger Local Computer Chrome Bridge",
		Path:           executable,
		Type:           "stdio",
		AllowedOrigins: origins,
	}
	return json.MarshalIndent(manifest, "", "  ")
}

// ResolveNativeHostExecutable chooses a stable executable path for Chrome's
// Native Messaging host manifest: preferring a sibling linger-computer CLI
// when present and falling back to the running daemon executable.
func ResolveNativeHostExecutable(daemonExecutable string) string {
	if daemonExecutable == "" {
		return ""
	}
	dir := filepath.Dir(daemonExecutable)
	cliName := "linger-computer"
	if strings.HasSuffix(strings.ToLower(daemonExecutable), ".exe") {
		cliName = "linger-computer.exe"
	}
	for _, candidate := range []string{
		filepath.Join(dir, cliName),
		filepath.Join(filepath.Dir(dir), "cli", cliName),
	} {
		if info, err := os.Stat(candidate); err == nil && info.Mode().IsRegular() {
			return candidate
		}
	}
	return daemonExecutable
}

const maxNativeMessageBytes = 1024 * 1024

func readNativeFrame(r io.Reader) ([]byte, error) {
	var header [4]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return nil, err
	}
	length := binary.LittleEndian.Uint32(header[:])
	if length == 0 || length > maxNativeMessageBytes {
		return nil, fmt.Errorf("invalid native message size %d", length)
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(r, payload); err != nil {
		return nil, err
	}
	return payload, nil
}

func writeNativeFrame(w io.Writer, mu *sync.Mutex, value any) error {
	encoded, err := json.Marshal(value)
	if err != nil {
		return err
	}
	if len(encoded) > maxNativeMessageBytes {
		return fmt.Errorf("native message reply too large (%d bytes)", len(encoded))
	}
	var header [4]byte
	binary.LittleEndian.PutUint32(header[:], uint32(len(encoded)))
	mu.Lock()
	defer mu.Unlock()
	if _, err := w.Write(header[:]); err != nil {
		return err
	}
	_, err = w.Write(encoded)
	return err
}

type activeSubStream struct {
	token  uint64
	cancel context.CancelFunc
	done   chan struct{}
}

type daemonStreamSlot struct {
	connectMu   sync.Mutex
	latestToken atomic.Uint64
	inFlight    atomic.Bool
}

var detectParentBrowserExecutable = nativeMessagingParentExecutable

func stampNativeBrowserExecutable(raw []byte, browserExecutable string) []byte {
	var body map[string]any
	if json.Unmarshal(raw, &body) != nil || body == nil {
		return raw
	}
	if browserExecutable != "" {
		body["browser_executable"] = browserExecutable
	} else {
		delete(body, "browser_executable")
	}
	encoded, err := json.Marshal(body)
	if err != nil {
		return raw
	}
	return encoded
}

// RunNativeMessagingHost serves Chrome Native Messaging stdio requests and
// persistent push subscriptions by forwarding them over each live Daemon's
// owner-only control socket.
func RunNativeMessagingHost(ctx context.Context, stdin io.Reader, stdout io.Writer, homeDir string) error {
	return runNativeMessagingHost(ctx, stdin, stdout, homeDir, nil)
}

func runNativeMessagingHost(ctx context.Context, stdin io.Reader, stdout io.Writer, homeDir string, onAttemptSettled func(stateDir string, token uint64, connected bool)) error {
	browserExecutable := validatedBrowserExecutable(detectParentBrowserExecutable())
	var writeMu sync.Mutex
	subCtx, cancelSubs := context.WithCancel(ctx)
	defer cancelSubs()
	var (
		subMu          sync.Mutex
		subPayload     []byte
		subActive      bool
		subStreams     = map[string]activeSubStream{}
		streamSlots    = map[string]*daemonStreamSlot{}
		nextStreamID   atomic.Uint64
		subWatcherOnce sync.Once
	)

	retireStream := func(old activeSubStream, grace time.Duration) {
		if old.cancel == nil {
			return
		}
		if grace <= 0 {
			old.cancel()
			return
		}
		go func() {
			timer := time.NewTimer(grace)
			defer timer.Stop()
			select {
			case <-old.done:
			case <-timer.C:
				old.cancel()
			case <-subCtx.Done():
				old.cancel()
			}
		}()
	}

	type streamAttempt struct {
		record  NativeHostDaemonRecord
		slot    *daemonStreamSlot
		token   uint64
		payload []byte
	}

	startStreams := func(forceRestart bool) {
		subMu.Lock()
		if !subActive || len(subPayload) == 0 {
			subMu.Unlock()
			return
		}
		payload := append([]byte(nil), subPayload...)
		daemons := DiscoverNativeHostDaemons(homeDir)
		live := map[string]bool{}
		var toStart []streamAttempt
		for _, rec := range daemons {
			live[rec.StateDirectory] = true
			slot := streamSlots[rec.StateDirectory]
			if slot == nil {
				slot = &daemonStreamSlot{}
				streamSlots[rec.StateDirectory] = slot
			}
			_, exists := subStreams[rec.StateDirectory]
			if !forceRestart && (exists || slot.inFlight.Load()) {
				continue
			}
			token := nextStreamID.Add(1)
			slot.latestToken.Store(token)
			toStart = append(toStart, streamAttempt{
				record:  rec,
				slot:    slot,
				token:   token,
				payload: payload,
			})
		}
		for stateDir, entry := range subStreams {
			if !live[stateDir] {
				if slot := streamSlots[stateDir]; slot != nil {
					slot.latestToken.Store(nextStreamID.Add(1))
				}
				entry.cancel()
				delete(subStreams, stateDir)
			}
		}
		subMu.Unlock()

		for _, attempt := range toStart {
			go func(att streamAttempt) {
				// Serialize handoffs per daemon so rapid subscribe bursts never
				// connect out of order and a failed replacement dial leaves the
				// existing healthy stream untouched.
				att.slot.connectMu.Lock()
				if subCtx.Err() != nil || att.slot.latestToken.Load() != att.token {
					att.slot.connectMu.Unlock()
					if onAttemptSettled != nil {
						onAttemptSettled(att.record.StateDirectory, att.token, false)
					}
					return
				}
				streamCtx, cancelStream := context.WithCancel(subCtx)
				streamDone := make(chan struct{})
				att.slot.inFlight.Store(true)

				var (
					unlockOnce sync.Once
					connected  bool
				)
				unlockConnect := func() {
					unlockOnce.Do(func() {
						att.slot.inFlight.Store(false)
						att.slot.connectMu.Unlock()
					})
				}

				onReady := func() {
					connected = true
					subMu.Lock()
					prev, hadPrev := subStreams[att.record.StateDirectory]
					subStreams[att.record.StateDirectory] = activeSubStream{
						token:  att.token,
						cancel: cancelStream,
						done:   streamDone,
					}
					subMu.Unlock()
					if hadPrev {
						// Give the daemon-evicted old stream a brief window to flush any
						// event already dequeued before forcing cancellation.
						retireStream(prev, 250*time.Millisecond)
					}
					unlockConnect()
					if onAttemptSettled != nil {
						onAttemptSettled(att.record.StateDirectory, att.token, true)
					}
				}

				defer func() {
					cancelStream()
					unlockConnect()
					close(streamDone)
					subMu.Lock()
					if cur, ok := subStreams[att.record.StateDirectory]; ok && cur.token == att.token {
						delete(subStreams, att.record.StateDirectory)
					}
					subMu.Unlock()
					if !connected && onAttemptSettled != nil {
						onAttemptSettled(att.record.StateDirectory, att.token, false)
					}
				}()

				streamDaemonEvents(streamCtx, att.record, att.payload, stdout, &writeMu, onReady)
			}(attempt)
		}
	}

	for {
		raw, err := readNativeFrame(stdin)
		if err != nil {
			if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
				return nil
			}
			return err
		}
		var envelope struct {
			Type string `json:"type"`
		}
		if json.Unmarshal(raw, &envelope) != nil {
			_ = writeNativeFrame(stdout, &writeMu, map[string]any{
				"ok": false, "error_code": "INVALID_REQUEST", "error": "malformed native messaging JSON",
			})
			continue
		}
		switch envelope.Type {
		case "ping":
			if err := writeNativeFrame(stdout, &writeMu, map[string]any{"ok": true}); err != nil {
				return err
			}
		case "subscribe":
			stamped := stampNativeBrowserExecutable(raw, browserExecutable)
			subMu.Lock()
			subPayload = append([]byte(nil), stamped...)
			subActive = true
			subMu.Unlock()
			startStreams(true)
			subWatcherOnce.Do(func() {
				go func() {
					ticker := time.NewTicker(2 * time.Second)
					defer ticker.Stop()
					for {
						select {
						case <-subCtx.Done():
							return
						case <-ticker.C:
							startStreams(false)
						}
					}
				}()
			})
		case "hello":
			reply := fanoutExtensionHello(ctx, homeDir, stampNativeBrowserExecutable(raw, browserExecutable))
			if err := writeNativeFrame(stdout, &writeMu, reply); err != nil {
				return err
			}
		case "get_pairing":
			reply := routeNativeCommand(ctx, homeDir, "/browser/pairing/inspect", raw, "PAIRING_NOT_FOUND")
			if err := writeNativeFrame(stdout, &writeMu, reply); err != nil {
				return err
			}
		case "get_pairing_status":
			reply := routeNativeCommand(ctx, homeDir, "/browser/pairing/status", raw, "PAIRING_NOT_FOUND")
			if err := writeNativeFrame(stdout, &writeMu, reply); err != nil {
				return err
			}
		case "cancel_pairing":
			reply := routeNativeCommand(ctx, homeDir, "/browser/pairing/cancel", raw, "PAIRING_NOT_FOUND")
			if err := writeNativeFrame(stdout, &writeMu, reply); err != nil {
				return err
			}
		case "approve_pairing":
			reply := routeNativeCommand(ctx, homeDir, "/browser/pairing/approve", stampNativeBrowserExecutable(raw, browserExecutable), "PAIRING_EXPIRED")
			if err := writeNativeFrame(stdout, &writeMu, reply); err != nil {
				return err
			}
		case "verify_ticket":
			reply := routeNativeCommand(ctx, homeDir, "/browser/ticket/verify", raw, "TICKET_INVALID")
			if err := writeNativeFrame(stdout, &writeMu, reply); err != nil {
				return err
			}
		case "reject_ticket":
			reply := routeNativeCommand(ctx, homeDir, "/browser/ticket/reject", raw, "TICKET_INVALID")
			if err := writeNativeFrame(stdout, &writeMu, reply); err != nil {
				return err
			}
		case "revoke_grant":
			reply := routeNativeCommand(ctx, homeDir, "/browser/grant/revoke", raw, "GRANT_NOT_FOUND")
			if err := writeNativeFrame(stdout, &writeMu, reply); err != nil {
				return err
			}
		default:
			if err := writeNativeFrame(stdout, &writeMu, map[string]any{
				"ok": false, "error_code": "UNKNOWN_MESSAGE", "error": "unsupported native messaging request type",
			}); err != nil {
				return err
			}
		}
	}
}

func fanoutExtensionHello(ctx context.Context, homeDir string, raw []byte) map[string]any {
	daemons := DiscoverNativeHostDaemons(homeDir)
	if len(daemons) == 0 {
		return map[string]any{
			"ok": false, "error_code": "DAEMON_UNAVAILABLE", "error": "no running Linger Computer Daemon was found",
		}
	}
	reachable := 0
	var firstPending any
	var revoked []string
	for _, rec := range daemons {
		callCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		resp, err := control.Call(callCtx, rec.StateDirectory, http.MethodPost, "/browser/extension-hello", raw)
		cancel()
		if err != nil {
			continue
		}
		reachable++
		var parsed map[string]any
		if json.Unmarshal(resp.Body, &parsed) != nil {
			continue
		}
		if firstPending == nil && parsed["pending_pairing"] != nil {
			firstPending = parsed["pending_pairing"]
		}
		if rawRevoked, ok := parsed["revoked_grant_ids"].([]any); ok {
			for _, item := range rawRevoked {
				if id, ok := item.(string); ok && id != "" && !slices.Contains(revoked, id) {
					revoked = append(revoked, id)
				}
			}
		}
	}
	if reachable == 0 {
		return map[string]any{
			"ok": false, "error_code": "DAEMON_UNAVAILABLE", "error": "Linger Computer Daemon is not reachable",
		}
	}
	result := map[string]any{"ok": true}
	if firstPending != nil {
		result["pending_pairing"] = firstPending
	}
	if len(revoked) > 0 {
		result["revoked_grant_ids"] = revoked
	}
	return result
}

func routeNativeCommand(ctx context.Context, homeDir, path string, raw []byte, fallbackCode string) map[string]any {
	daemons := DiscoverNativeHostDaemons(homeDir)
	if len(daemons) == 0 {
		return map[string]any{
			"ok": false, "error_code": "DAEMON_UNAVAILABLE", "error": "no running Linger Computer Daemon was found",
		}
	}
	var targetEnvelope struct {
		ComputerID string `json:"computer_id"`
	}
	_ = json.Unmarshal(raw, &targetEnvelope)
	targetComputerID := strings.TrimSpace(targetEnvelope.ComputerID)

	reachable := 0
	var lastFailure map[string]any
	for _, rec := range daemons {
		if targetComputerID != "" && rec.ComputerID != "" && rec.ComputerID != targetComputerID {
			continue
		}
		callCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		resp, err := control.Call(callCtx, rec.StateDirectory, http.MethodPost, path, raw)
		cancel()
		if err != nil {
			continue
		}
		reachable++
		var parsed map[string]any
		if json.Unmarshal(resp.Body, &parsed) != nil {
			continue
		}
		if ok, _ := parsed["ok"].(bool); ok {
			if rec.ComputerID != "" {
				parsed["computer_id"] = rec.ComputerID
			}
			return parsed
		}
		if matched, _ := parsed["matched"].(bool); matched {
			return parsed
		}
		lastFailure = parsed
	}
	if reachable == 0 {
		return map[string]any{
			"ok": false, "error_code": "DAEMON_UNAVAILABLE", "error": "Linger Computer Daemon is not reachable",
		}
	}
	if lastFailure != nil {
		return lastFailure
	}
	return map[string]any{
		"ok": false, "error_code": fallbackCode, "error": "request was not recognized by any running Linger Computer Daemon",
	}
}

func streamDaemonEvents(ctx context.Context, rec NativeHostDaemonRecord, subscribeBody []byte, stdout io.Writer, writeMu *sync.Mutex, onReady func()) {
	transport := &http.Transport{
		DisableKeepAlives:     true,
		ResponseHeaderTimeout: 5 * time.Second,
		DialContext: func(dialCtx context.Context, _, _ string) (net.Conn, error) {
			return control.Dial(dialCtx, rec.StateDirectory)
		},
	}
	defer transport.CloseIdleConnections()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://control/browser/extension-events", bytes.NewReader(subscribeBody))
	if err != nil {
		return
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := (&http.Client{Transport: transport}).Do(request)
	if err != nil {
		return
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return
	}
	if onReady != nil {
		onReady()
	}
	scanner := bufio.NewScanner(response.Body)
	scanner.Buffer(make([]byte, 4096), maxNativeMessageBytes)
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		var event map[string]any
		if json.Unmarshal(line, &event) != nil {
			continue
		}
		// Stamp the trusted ComputerID from the local Daemon discovery record
		// so one Daemon on the machine can never trigger another Daemon's grant.
		if rec.ComputerID != "" {
			event["computer_id"] = rec.ComputerID
		}
		if writeNativeFrame(stdout, writeMu, event) != nil {
			return
		}
	}
}
