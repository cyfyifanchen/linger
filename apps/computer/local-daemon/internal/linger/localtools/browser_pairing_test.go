package localtools

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/control"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

type stubControlController struct{}

func (stubControlController) Status(context.Context) (map[string]any, error) {
	return map[string]any{"state": "running"}, nil
}
func (stubControlController) Runtimes(context.Context) (any, error) { return nil, nil }
func (stubControlController) Runners(context.Context) (any, error)  { return nil, nil }
func (stubControlController) Runner(context.Context, string) (any, bool, error) {
	return nil, false, nil
}
func (stubControlController) StopRunner(context.Context, string) (any, bool, error) {
	return nil, false, nil
}
func (stubControlController) Services(context.Context) (any, error) { return nil, nil }
func (stubControlController) StartService(context.Context, control.ServiceStart) (any, bool, error) {
	return nil, false, nil
}
func (stubControlController) StopService(context.Context, string) (any, bool, error) {
	return nil, false, nil
}
func (stubControlController) Shutdown()           {}
func (stubControlController) ShutdownIfIdle() int { return 0 }

func writeNativeTestFrame(t *testing.T, w io.Writer, payload any) {
	t.Helper()
	encoded, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	var header [4]byte
	binary.LittleEndian.PutUint32(header[:], uint32(len(encoded)))
	if _, err := w.Write(header[:]); err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write(encoded); err != nil {
		t.Fatal(err)
	}
}

func readNativeTestFrame(t *testing.T, r io.Reader) map[string]any {
	t.Helper()
	raw, err := readNativeFrame(r)
	if err != nil {
		t.Fatalf("readNativeFrame: %v", err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("json.Unmarshal(%s): %v", raw, err)
	}
	return parsed
}

func newPairingTestManager(t *testing.T, stateDir, homeDir, computerID, displayName string) *Manager {
	t.Helper()
	m, err := New(Options{
		StateDirectory: stateDir,
		ComputerID:     computerID,
		DisplayName:    displayName,
		Environment: map[string]string{
			"HOME":         homeDir,
			"USERPROFILE":  homeDir,
			"LOCALAPPDATA": filepath.Join(homeDir, "AppData", "Local"),
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	m.noEverydayChrome = false
	t.Cleanup(func() { _ = m.Close() })
	return m
}

func TestExtensionInstalledInProfileDetectsUnpackedPreferences(t *testing.T) {
	data := t.TempDir()
	profileDir := filepath.Join(data, "Default")
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if ExtensionInstalledInProfile(data, "Default", LingerDevExtensionID) {
		t.Fatal("expected uninstalled extension to report false")
	}
	disabled := `{"extensions":{"settings":{"` + LingerDevExtensionID + `":{"location":4,"state":0,"path":"/tmp/ext"}}}}`
	if err := os.WriteFile(filepath.Join(profileDir, "Preferences"), []byte(disabled), 0o600); err != nil {
		t.Fatal(err)
	}
	if ExtensionInstalledInProfile(data, "Default", LingerDevExtensionID) {
		t.Fatal("disabled unpacked extension should report false")
	}
	enabled := `{"extensions":{"settings":{"` + LingerDevExtensionID + `":{"location":4,"state":1,"path":"/tmp/ext"}}}}`
	if err := os.WriteFile(filepath.Join(profileDir, "Preferences"), []byte(enabled), 0o600); err != nil {
		t.Fatal(err)
	}
	if !ExtensionInstalledInProfile(data, "Default", LingerDevExtensionID) {
		t.Fatal("enabled unpacked extension should report true")
	}

	if got := PrimaryLingerExtensionID(); got != LingerStoreExtensionID {
		t.Fatalf("PrimaryLingerExtensionID() = %q, want %q", got, LingerStoreExtensionID)
	}
	ids := LingerExtensionIDs()
	if len(ids) != 2 || ids[0] != LingerStoreExtensionID || ids[1] != LingerDevExtensionID {
		t.Fatalf("LingerExtensionIDs() = %v, want [%s %s]", ids, LingerStoreExtensionID, LingerDevExtensionID)
	}

	lingerConn := &browserConnection{ExtensionKind: browserExtensionLinger, Profile: "Default", GrantID: "g1", InstallationID: "i1"}
	if seat := userChromeSeatForConnection(nil, lingerConn, "agent-a"); seat != "Default\x00agent-a" {
		t.Fatalf("Linger extension should always use per-agent seat, got %q", seat)
	}
}

func TestBrowserPairingTicketLifecycleAndSingleUse(t *testing.T) {
	stateDir := t.TempDir()
	homeDir := t.TempDir()
	m := newPairingTestManager(t, stateDir, homeDir, "comp-1", "Test Mac")
	bridge := m.BrowserBridgeHandler()

	// Start pairing and inspect through the bridge handler.
	status, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "start_pairing", "Default", "")
	if err != nil {
		t.Fatalf("start_pairing failed: %v", err)
	}
	if status.PairingSupported == nil || !*status.PairingSupported {
		t.Fatalf("expected pairing_supported=true, got %+v", status)
	}
	if status.Pairing == nil || status.Pairing.State != "pending" || len(status.Pairing.Code) != 4 || status.Pairing.RequestID == "" {
		t.Fatalf("unexpected pairing status: %+v", status.Pairing)
	}
	requestID := status.Pairing.RequestID

	// Inspect pairing returns matching code.
	inspectBody, _ := json.Marshal(map[string]any{"request_id": requestID})
	rec := httptest.NewRecorder()
	bridge.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/browser/pairing/inspect", bytes.NewReader(inspectBody)))
	var inspected map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &inspected); err != nil || inspected["ok"] != true {
		t.Fatalf("inspect failed: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Cancel pairing removes the pending request.
	cancelled, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "cancel_pairing", "", "")
	if err != nil || cancelled.Pairing != nil {
		t.Fatalf("cancel_pairing failed: status=%+v err=%v", cancelled, err)
	}

	// Register a single-use launch ticket and verify profile/relay binding + replay rejection.
	conn := &browserConnection{
		TenantID:       "tenant-1",
		OwnerActorID:   "owner-1",
		ExtensionKind:  browserExtensionLinger,
		Profile:        "Default",
		GrantID:        "grant-abc",
		InstallationID: "install-1",
		State:          browserConnected,
		ConfiguredAt:   time.Now().UTC(),
	}
	ticket, cleanup := m.registerLaunchTicket(conn, "Linger Agent")
	defer cleanup()
	ticket.RelayURL = "ws://127.0.0.1:43210/extension"

	// Wrong installation_id -> PROFILE_MISMATCH.
	wrongProfile, _ := json.Marshal(map[string]any{
		"ticket":          ticket.Ticket,
		"installation_id": "install-other",
		"relay_url":       ticket.RelayURL,
	})
	rec = httptest.NewRecorder()
	bridge.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/browser/ticket/verify", bytes.NewReader(wrongProfile)))
	if !strings.Contains(rec.Body.String(), `"PROFILE_MISMATCH"`) {
		t.Fatalf("expected PROFILE_MISMATCH, got %s", rec.Body.String())
	}

	// Wrong or omitted relay_url -> RELAY_MISMATCH.
	for _, badRelay := range []string{"ws://127.0.0.1:9999/extension", ""} {
		wrongRelay, _ := json.Marshal(map[string]any{
			"ticket":          ticket.Ticket,
			"installation_id": "install-1",
			"relay_url":       badRelay,
		})
		rec = httptest.NewRecorder()
		bridge.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/browser/ticket/verify", bytes.NewReader(wrongRelay)))
		if !strings.Contains(rec.Body.String(), `"RELAY_MISMATCH"`) {
			t.Fatalf("relay_url=%q: expected RELAY_MISMATCH, got %s", badRelay, rec.Body.String())
		}
	}

	// Correct verify succeeds once.
	validVerify, _ := json.Marshal(map[string]any{
		"ticket":          ticket.Ticket,
		"installation_id": "install-1",
		"relay_url":       ticket.RelayURL,
		"file_access":     true,
	})
	rec = httptest.NewRecorder()
	bridge.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/browser/ticket/verify", bytes.NewReader(validVerify)))
	if !strings.Contains(rec.Body.String(), `"ok":true`) || !strings.Contains(rec.Body.String(), `"grant-abc"`) || !strings.Contains(rec.Body.String(), `"tab_group_color":"purple"`) {
		t.Fatalf("expected valid ticket verify with purple tab_group_color, got %s", rec.Body.String())
	}

	// Replay fails because the ticket was consumed; post-verify reject_ticket
	// still signals ticket.Rejected so verification does not wait for timeout.
	rec = httptest.NewRecorder()
	bridge.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/browser/ticket/verify", bytes.NewReader(validVerify)))
	if !strings.Contains(rec.Body.String(), `"ok":false`) {
		t.Fatalf("expected replay rejection, got %s", rec.Body.String())
	}
	rejectBody, _ := json.Marshal(map[string]any{
		"ticket":          ticket.Ticket,
		"installation_id": "install-1",
		"reason":          "relay_connect_failed",
	})
	rec = httptest.NewRecorder()
	bridge.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/browser/ticket/reject", bytes.NewReader(rejectBody)))
	select {
	case reason := <-ticket.Rejected:
		if reason != "relay_connect_failed" {
			t.Fatalf("unexpected rejection reason: %q", reason)
		}
	default:
		t.Fatal("expected post-verify reject_ticket to signal ticket.Rejected")
	}

	// Linger timeout classification must return BROWSER_CONNECTION_TIMEOUT and
	// never reference Playwright token errors (unlike legacy Playwright mode).
	lingerErr := classifyUserChromeError(errors.New("Extension did not connect within 20s"), browserExtensionLinger)
	if lingerErr == nil || lingerErr.Code != "BROWSER_CONNECTION_TIMEOUT" || !lingerErr.Retryable || strings.Contains(strings.ToLower(lingerErr.Message), "token") {
		t.Fatalf("unexpected Linger timeout classification: %+v", lingerErr)
	}
	pwErr := classifyUserChromeError(errors.New("Extension did not connect within 20s"), browserExtensionPlaywright)
	if pwErr == nil || pwErr.Code != "BROWSER_TOKEN_REJECTED" {
		t.Fatalf("unexpected Playwright timeout classification: %+v", pwErr)
	}
}

func TestNativeMessagingHostRoutesAcrossMultipleDaemonsAndStreamsEvents(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix control socket test")
	}
	homeDir := t.TempDir()
	stateA, err := os.MkdirTemp("/tmp", "linger-nm-a-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(stateA) })
	stateB, err := os.MkdirTemp("/tmp", "linger-nm-b-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(stateB) })

	managerA := newPairingTestManager(t, stateA, homeDir, "comp-a", "Desktop Mac")
	managerB := newPairingTestManager(t, stateB, homeDir, "comp-b", "Dev Mac")

	srvA, err := control.New(stateA, stubControlController{})
	if err != nil {
		t.Fatal(err)
	}
	srvA.SetBrowserBridge(managerA.BrowserBridgeHandler())
	if err := srvA.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srvA.Close(context.Background()) })

	srvB, err := control.New(stateB, stubControlController{})
	if err != nil {
		t.Fatal(err)
	}
	srvB.SetBrowserBridge(managerB.BrowserBridgeHandler())
	if err := srvB.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srvB.Close(context.Background()) })

	unregA, err := RegisterNativeHostDaemon(homeDir, stateA, "comp-a", "Desktop Mac", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(unregA)
	unregB, err := RegisterNativeHostDaemon(homeDir, stateB, "comp-b", "Dev Mac", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(unregB)

	// Start a pairing on Daemon B (not Daemon A).
	statusB, err := managerB.BrowserConnection(t.Context(), "tenant-b", "owner-b", "start_pairing", "Default", "")
	if err != nil || statusB.Pairing == nil {
		t.Fatalf("start_pairing on B failed: %+v %v", statusB, err)
	}
	requestID := statusB.Pairing.RequestID

	// Connect stdio pipes to RunNativeMessagingHost.
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	hostCtx, cancelHost := context.WithCancel(t.Context())
	hostDone := make(chan error, 1)
	go func() {
		hostDone <- RunNativeMessagingHost(hostCtx, inR, outW, homeDir)
	}()
	t.Cleanup(func() {
		cancelHost()
		_ = inW.Close()
		_ = outR.Close()
		<-hostDone
	})

	// 1. ping
	writeNativeTestFrame(t, inW, map[string]any{"type": "ping"})
	if reply := readNativeTestFrame(t, outR); reply["ok"] != true {
		t.Fatalf("ping reply = %+v", reply)
	}

	// 2. hello fans out across both Daemons and discovers Daemon B's pending pairing.
	writeNativeTestFrame(t, inW, map[string]any{
		"type":            "hello",
		"installation_id": "inst-1",
		"grant_ids":       []string{},
		"file_access":     true,
	})
	helloReply := readNativeTestFrame(t, outR)
	if helloReply["ok"] != true || helloReply["pending_pairing"] == nil {
		t.Fatalf("hello reply = %+v", helloReply)
	}

	// 3. get_pairing routes to Daemon B even though Daemon A does not own requestID.
	writeNativeTestFrame(t, inW, map[string]any{
		"type":       "get_pairing",
		"request_id": requestID,
	})
	getReply := readNativeTestFrame(t, outR)
	pairingObj, _ := getReply["pairing"].(map[string]any)
	if getReply["ok"] != true || pairingObj["code"] != statusB.Pairing.Code {
		t.Fatalf("get_pairing reply = %+v", getReply)
	}

	// 4. subscribe opens persistent push streams to both Daemons; pushing attach_relay on Daemon A delivers over stdout.
	writeNativeTestFrame(t, inW, map[string]any{
		"type":            "subscribe",
		"installation_id": "inst-1",
		"grant_ids":       []string{"grant-live"},
		"file_access":     true,
	})

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		managerA.pairing.mu.Lock()
		n := len(managerA.pairing.subscribers)
		managerA.pairing.mu.Unlock()
		if n > 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	connA := &browserConnection{GrantID: "grant-live", InstallationID: "inst-1", ExtensionKind: browserExtensionLinger}
	ticketA, cleanupA := managerA.registerLaunchTicket(connA, "Agent Alpha")
	defer cleanupA()
	managerA.pairing.mu.Lock()
	pushedOK := managerA.pushAttachRelayLocked("inst-1", ticketA, "ws://127.0.0.1:54321/extension")
	managerA.pairing.mu.Unlock()
	if !pushedOK {
		t.Fatal("expected pushAttachRelayLocked on subscribed extension to return true")
	}
	pushed := readNativeTestFrame(t, outR)
	if pushed["event"] != "attach_relay" || pushed["relay_url"] != "ws://127.0.0.1:54321/extension" || pushed["tab_group_color"] != "purple" || pushed["computer_id"] != "comp-a" {
		t.Fatalf("pushed event = %+v", pushed)
	}

	// 5. cancel_pairing over Native Messaging cancels Daemon B's pending pairing
	// and get_pairing_status reflects the cancelled terminal state.
	writeNativeTestFrame(t, inW, map[string]any{
		"type":       "cancel_pairing",
		"request_id": requestID,
	})
	cancelReply := readNativeTestFrame(t, outR)
	if cancelReply["ok"] != true {
		t.Fatalf("cancel_pairing reply = %+v", cancelReply)
	}
	writeNativeTestFrame(t, inW, map[string]any{
		"type":       "get_pairing_status",
		"request_id": requestID,
	})
	statusReply := readNativeTestFrame(t, outR)
	if statusReply["ok"] != true || statusReply["state"] != "cancelled" {
		t.Fatalf("get_pairing_status reply = %+v", statusReply)
	}
}

func TestActiveDisconnectStopsInUseSessionAndSettlesActionJournal(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell mock process test")
	}
	stateDir := t.TempDir()
	homeDir := t.TempDir()
	workDir := t.TempDir()
	m := newPairingTestManager(t, stateDir, homeDir, "comp-1", "Test Mac")

	// Store a Linger browser connection so disconnect/revoke finds it.
	conn := &browserConnection{
		TenantID:       "tenant-1",
		OwnerActorID:   "owner-1",
		ExtensionKind:  browserExtensionLinger,
		Profile:        "Default",
		GrantID:        "grant-active",
		InstallationID: "inst-active",
		State:          browserConnected,
		ConfiguredAt:   time.Now().UTC(),
	}
	if err := m.storeBrowserConnection(conn); err != nil {
		t.Fatal(err)
	}

	// Start a mock MCP server that answers initialize and then hangs on tools/call until killed.
	calledMarker := filepath.Join(t.TempDir(), "tools-call-started")
	script := filepath.Join(t.TempDir(), "hang-mcp.sh")
	body := `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2025-03-26","capabilities":{}}}\n' "$id"
      ;;
    *'"method":"tools/call"'*)
      : > "$HANG_MCP_CALLED"
      sleep 30
      ;;
  esac
done
`
	if err := os.WriteFile(script, []byte(body), 0o700); err != nil {
		t.Fatal(err)
	}
	client, err := startClient(t.Context(), "/bin/sh", []string{script}, workDir, append(os.Environ(), "HANG_MCP_CALLED="+calledMarker))
	if err != nil {
		t.Fatalf("startClient: %v", err)
	}
	t.Cleanup(func() { _ = client.close() })

	op := &operation{
		manager: m,
		spec: provider.OperationSpec{
			TenantID:         "tenant-1",
			OwnerActorID:     "owner-1",
			AgentID:          "agent-1",
			WorkingDirectory: workDir,
		},
		directory:  t.TempDir(),
		label:      "test-op",
		userChrome: conn,
		browser:    client,
	}
	seat := userChromeSeatForConnection(m.env, conn, op.spec.AgentID)
	session := &userChromeSession{
		key:        userChromeKey(op, conn),
		owner:      browserOwner(conn.TenantID, conn.OwnerActorID),
		profile:    conn.Profile,
		seat:       seat,
		client:     client,
		directory:  t.TempDir(),
		socketsDir: t.TempDir(),
		output:     t.TempDir(),
		inUse:      true,
	}
	op.userChromeSession = session
	m.mu.Lock()
	m.userChromeSessions = map[string]*userChromeSession{session.key: session}
	m.mu.Unlock()

	var wg sync.WaitGroup
	var callErr error
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, callErr = op.nativeBrowserCall(t.Context(), "browser_navigate", json.RawMessage(`{"url":"https://example.com"}`))
	}()

	// Wait until the mock MCP server has received tools/call before revoking from the extension side.
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(calledMarker); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for mock MCP server to receive tools/call")
		}
		time.Sleep(10 * time.Millisecond)
	}
	revoked, mismatch, err := m.revokeGrantByID("grant-active", "inst-active")
	if err != nil || mismatch || !revoked {
		t.Fatalf("expected revokeGrantByID to match stored grant, revoked=%v mismatch=%v err=%v", revoked, mismatch, err)
	}

	wg.Wait()
	if !errors.Is(callErr, errUserChromeDisconnected) {
		t.Fatalf("expected errUserChromeDisconnected, got %v", callErr)
	}
	if !errors.Is(callErr, errOutcomeUnknown) {
		t.Fatalf("expected in-flight disconnect to preserve errOutcomeUnknown, got %v", callErr)
	}
	// Action journal must be settled so subsequent browser/desktop tasks are not blocked.
	if unknown := m.browserActionUnknown(); unknown != "" {
		t.Fatalf("action journal left unsettled after forced disconnect: %q", unknown)
	}
}

func TestExtensionEventsEvictsStaleSubscriberAndDeliversDeterministically(t *testing.T) {
	stateDir := t.TempDir()
	homeDir := t.TempDir()
	m := newPairingTestManager(t, stateDir, homeDir, "comp-1", "Test Mac")
	srv := httptest.NewServer(m.BrowserBridgeHandler())
	t.Cleanup(srv.Close)

	openStream := func(ctx context.Context) *http.Response {
		t.Helper()
		body, _ := json.Marshal(map[string]any{
			"installation_id": "inst-replace",
			"grant_ids":       []string{"grant-live"},
			"file_access":     true,
		})
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/browser/extension-events", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != http.StatusOK {
			_ = resp.Body.Close()
			t.Fatalf("unexpected status: %d", resp.StatusCode)
		}
		return resp
	}

	ctx1, cancel1 := context.WithCancel(t.Context())
	defer cancel1()
	resp1 := openStream(ctx1)
	defer resp1.Body.Close()

	oldClosed := make(chan error, 1)
	go func() {
		_, err := io.ReadAll(resp1.Body)
		oldClosed <- err
	}()

	// Open a replacement stream for the same installation_id before stream 1 cancels.
	ctx2, cancel2 := context.WithCancel(t.Context())
	defer cancel2()
	resp2 := openStream(ctx2)
	defer resp2.Body.Close()

	// Eviction must close the stale stream promptly.
	select {
	case err := <-oldClosed:
		if err != nil {
			t.Fatalf("expected stale stream EOF without error, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("stale /browser/extension-events subscriber stream was not closed on replacement")
	}

	m.pairing.mu.Lock()
	subCount := len(m.pairing.subscribers)
	m.pairing.mu.Unlock()
	if subCount != 1 {
		t.Fatalf("expected exactly 1 active subscriber after replacement, got %d", subCount)
	}

	// Deliver multiple attach_relay tickets and confirm every one arrives on stream 2.
	reader2 := bufio.NewReader(resp2.Body)
	conn := &browserConnection{
		GrantID:        "grant-live",
		InstallationID: "inst-replace",
		ExtensionKind:  browserExtensionLinger,
	}
	for i := range 5 {
		ticket, cleanup := m.registerLaunchTicket(conn, "Agent")
		relayURL := "ws://127.0.0.1:45000/extension/" + ticket.Ticket
		m.pairing.mu.Lock()
		pushed := m.pushAttachRelayLocked("inst-replace", ticket, relayURL)
		m.pairing.mu.Unlock()
		cleanup()
		if !pushed {
			t.Fatalf("iteration %d: expected pushAttachRelayLocked to succeed", i)
		}
		line, err := reader2.ReadBytes('\n')
		if err != nil {
			t.Fatalf("iteration %d: reading replacement stream failed: %v", i, err)
		}
		var evt map[string]any
		if err := json.Unmarshal(line, &evt); err != nil {
			t.Fatalf("iteration %d: invalid NDJSON %q: %v", i, string(line), err)
		}
		if evt["event"] != "attach_relay" || evt["relay_url"] != relayURL {
			t.Fatalf("iteration %d: unexpected event %+v", i, evt)
		}
	}
}

func TestBrowserPairingRejectTicketAndRevokeGrantEnforceInstallationOwnership(t *testing.T) {
	stateDir := t.TempDir()
	homeDir := t.TempDir()
	m := newPairingTestManager(t, stateDir, homeDir, "comp-1", "Test Mac")
	bridge := m.BrowserBridgeHandler()

	conn := &browserConnection{
		TenantID:       "tenant-1",
		OwnerActorID:   "owner-1",
		ExtensionKind:  browserExtensionLinger,
		Profile:        "Default",
		GrantID:        "grant-owned",
		InstallationID: "inst-owner",
		State:          browserConnected,
		ConfiguredAt:   time.Now().UTC(),
	}
	if err := m.storeBrowserConnection(conn); err != nil {
		t.Fatal(err)
	}

	ticket, cleanup := m.registerLaunchTicket(conn, "Agent")
	defer cleanup()

	// Cross-installation and missing-installation reject_ticket must fail with PROFILE_MISMATCH
	// without deleting the ticket, signaling ticket.Rejected, or revoking the grant.
	for _, badInstall := range []string{"inst-other", ""} {
		body, _ := json.Marshal(map[string]any{
			"ticket":          ticket.Ticket,
			"installation_id": badInstall,
			"reason":          "grant_revoked",
		})
		rec := httptest.NewRecorder()
		bridge.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/browser/ticket/reject", bytes.NewReader(body)))
		var reply map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &reply); err != nil {
			t.Fatalf("bad JSON: %v", err)
		}
		if reply["ok"] != false || reply["matched"] != true || reply["error_code"] != "PROFILE_MISMATCH" {
			t.Fatalf("reject_ticket(%q) expected PROFILE_MISMATCH, got %s", badInstall, rec.Body.String())
		}
		select {
		case reason := <-ticket.Rejected:
			t.Fatalf("cross-installation reject_ticket unexpectedly signaled %q", reason)
		default:
		}
		stored, err := m.loadBrowserConnection("tenant-1", "owner-1")
		if err != nil || stored == nil || stored.GrantID != "grant-owned" {
			t.Fatalf("cross-installation reject_ticket unexpectedly deleted grant: stored=%+v err=%v", stored, err)
		}
	}

	// Cross-installation and missing-installation revoke_grant must fail with PROFILE_MISMATCH
	// and leave the stored grant intact.
	for _, badInstall := range []string{"inst-other", ""} {
		body, _ := json.Marshal(map[string]any{
			"grant_id":        "grant-owned",
			"installation_id": badInstall,
		})
		rec := httptest.NewRecorder()
		bridge.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/browser/grant/revoke", bytes.NewReader(body)))
		var reply map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &reply); err != nil {
			t.Fatalf("bad JSON: %v", err)
		}
		if reply["ok"] != false || reply["matched"] != true || reply["error_code"] != "PROFILE_MISMATCH" {
			t.Fatalf("revoke_grant(%q) expected PROFILE_MISMATCH, got %s", badInstall, rec.Body.String())
		}
		stored, err := m.loadBrowserConnection("tenant-1", "owner-1")
		if err != nil || stored == nil || stored.GrantID != "grant-owned" {
			t.Fatalf("cross-installation revoke_grant unexpectedly deleted grant: stored=%+v err=%v", stored, err)
		}
	}

	// Matching installation_id succeeds for both reject_ticket and revoke_grant.
	validReject, _ := json.Marshal(map[string]any{
		"ticket":          ticket.Ticket,
		"installation_id": "inst-owner",
		"reason":          "relay_connect_failed",
	})
	rec := httptest.NewRecorder()
	bridge.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/browser/ticket/reject", bytes.NewReader(validReject)))
	if !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("expected matching reject_ticket to succeed, got %s", rec.Body.String())
	}
	select {
	case reason := <-ticket.Rejected:
		if reason != "relay_connect_failed" {
			t.Fatalf("unexpected rejection reason: %q", reason)
		}
	default:
		t.Fatal("expected matching reject_ticket to signal ticket.Rejected")
	}

	validRevoke, _ := json.Marshal(map[string]any{
		"grant_id":        "grant-owned",
		"installation_id": "inst-owner",
	})
	rec = httptest.NewRecorder()
	bridge.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/browser/grant/revoke", bytes.NewReader(validRevoke)))
	if !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("expected matching revoke_grant to succeed, got %s", rec.Body.String())
	}
	stored, err := m.loadBrowserConnection("tenant-1", "owner-1")
	if err != nil || stored != nil {
		t.Fatalf("expected matching revoke_grant to remove stored connection, got stored=%+v err=%v", stored, err)
	}
}

func TestBrowserAuditFixesDisconnectGenRevokeAndRelayClosed(t *testing.T) {
	stateDir := t.TempDir()
	homeDir := t.TempDir()
	m := newPairingTestManager(t, stateDir, homeDir, "comp-audit", "Audit Mac")
	bridge := m.BrowserBridgeHandler()

	// 1. P0-1: An Operation that cached a saved connection before the owner
	// disconnected must observe the disconnect on its very first browser call.
	saved := &browserConnection{
		TenantID:       "tenant-1",
		OwnerActorID:   "owner-1",
		ExtensionKind:  browserExtensionLinger,
		ExtensionID:    LingerDevExtensionID,
		Profile:        "Default",
		GrantID:        "grant-pre-disconnect",
		InstallationID: "inst-audit",
		State:          browserConnected,
		ConfiguredAt:   time.Now().UTC(),
	}
	if err := m.storeBrowserConnection(saved); err != nil {
		t.Fatal(err)
	}
	if got := saved.effectiveLingerExtensionID(m.env); got != LingerDevExtensionID {
		t.Fatalf("P1-3: effectiveLingerExtensionID() = %q, want %q", got, LingerDevExtensionID)
	}
	owner := browserOwner("tenant-1", "owner-1")
	op := &operation{
		manager: m,
		spec: provider.OperationSpec{
			TenantID:         "tenant-1",
			OwnerActorID:     "owner-1",
			AgentID:          "agent-1",
			WorkingDirectory: t.TempDir(),
		},
		userChrome:              saved,
		userChromeDisconnectGen: m.ownerDisconnectGeneration(owner),
	}
	if _, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "disconnect", "", ""); err != nil {
		t.Fatalf("disconnect failed: %v", err)
	}
	if _, err := op.resolveUserChrome(t.Context()); !errors.Is(err, errUserChromeDisconnected) {
		t.Fatalf("P0-1: expected errUserChromeDisconnected for pre-bound op after disconnect, got %v", err)
	}

	// 2. P2-1 & P2-2: Idempotent revoke_grant with matching computer_id succeeds
	// when the grant is already gone, and hello reconciles stale grants scoped
	// to this computer even without an in-memory revoked entry (after restart).
	freshDaemon := newPairingTestManager(t, stateDir, homeDir, "comp-audit", "Audit Mac")
	freshBridge := freshDaemon.BrowserBridgeHandler()
	idempotentBody, _ := json.Marshal(map[string]any{
		"grant_id":        "grant-already-deleted",
		"installation_id": "inst-audit",
		"computer_id":     "comp-audit",
	})
	rec := httptest.NewRecorder()
	freshBridge.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/browser/grant/revoke", bytes.NewReader(idempotentBody)))
	if !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("P2-1: expected idempotent revoke for owning computer_id, got %s", rec.Body.String())
	}

	helloBody, _ := json.Marshal(map[string]any{
		"installation_id": "inst-audit",
		"grant_ids":       []string{"grant-stale-local", "grant-other-comp"},
		"grants": []map[string]string{
			{"grant_id": "grant-stale-local", "computer_id": "comp-audit"},
			{"grant_id": "grant-other-comp", "computer_id": "comp-other"},
		},
		"file_access": true,
	})
	rec = httptest.NewRecorder()
	freshBridge.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/browser/extension-hello", bytes.NewReader(helloBody)))
	var helloReply struct {
		OK              bool     `json:"ok"`
		RevokedGrantIDs []string `json:"revoked_grant_ids"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &helloReply); err != nil {
		t.Fatalf("bad hello JSON: %v", err)
	}
	if !helloReply.OK || len(helloReply.RevokedGrantIDs) != 1 || helloReply.RevokedGrantIDs[0] != "grant-stale-local" {
		t.Fatalf("P2-2: expected only grant-stale-local revoked after restart, got %+v", helloReply)
	}

	// 3. P2-3: Revoking a grant while pairing is in verifying state cancels it
	// and prevents verifyPairedConnection from persisting it.
	verifyingCtx, cancelVerifying := context.WithCancel(t.Context())
	defer cancelVerifying()
	m.pairing.mu.Lock()
	m.initPairingStateLocked()
	m.pairing.pairings[owner] = &pendingBrowserPairing{
		RequestID:      "pair-verifying",
		Code:           "9090",
		TenantID:       "tenant-1",
		OwnerActorID:   "owner-1",
		State:          "verifying",
		ExpiresAt:      time.Now().UTC().Add(time.Minute),
		GrantID:        "grant-verifying",
		InstallationID: "inst-audit",
		cancelVerify:   cancelVerifying,
	}
	m.pairing.mu.Unlock()
	revoked, mismatch, err := m.revokeGrantByID("grant-verifying", "inst-audit")
	if err != nil || mismatch || !revoked {
		t.Fatalf("P2-3: expected verifying grant revoke to succeed, revoked=%v mismatch=%v err=%v", revoked, mismatch, err)
	}
	if verifyingCtx.Err() == nil {
		t.Fatal("P2-3: expected verifying context to be cancelled on revoke")
	}

	// 4. P1-4 & P1-5: Callback server flushes response cleanly and /closed
	// signals ticket.RelayClosed to evict stale Playwright children.
	ticket, cleanupTicket := m.registerLaunchTicket(saved, "Audit Agent")
	defer cleanupTicket()
	callbackURL, closeCallback, err := m.startRelayCallbackServer(ticket)
	if err != nil {
		t.Fatal(err)
	}
	defer closeCallback()
	closedPayload, _ := json.Marshal(map[string]any{"token": ticket.Ticket, "reason": "User clicked Stop"})
	resp, err := http.Post(callbackURL+"/closed", "application/json", bytes.NewReader(closedPayload))
	if err != nil {
		t.Fatalf("P1-4: POST /closed failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("P1-4: POST /closed status = %d, want 200", resp.StatusCode)
	}
	select {
	case <-ticket.RelayClosed:
	case <-time.After(time.Second):
		t.Fatal("P1-4: expected /closed to signal ticket.RelayClosed")
	}
	_ = bridge
}

func registerTestSubscriber(m *Manager, installationID string, grantIDs ...string) chan map[string]any {
	events := make(chan map[string]any, 16)
	m.pairing.mu.Lock()
	m.initPairingStateLocked()
	id := "sub-" + installationID + "-" + time.Now().Format("150405.000000000")
	m.pairing.subscribers[id] = &extensionSubscriber{
		id:             id,
		installationID: installationID,
		fileAccess:     true,
		grantIDs:       append([]string(nil), grantIDs...),
		events:         events,
		done:           make(chan struct{}),
	}
	m.pairing.mu.Unlock()
	return events
}

func approvePairingViaBridge(t *testing.T, bridge http.Handler, requestID, installationID, extensionID string) string {
	t.Helper()
	body, err := json.Marshal(map[string]any{
		"request_id":      requestID,
		"installation_id": installationID,
		"extension_id":    extensionID,
		"file_access":     true,
	})
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	bridge.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/browser/pairing/approve", bytes.NewReader(body)))
	var reply struct {
		OK      bool   `json:"ok"`
		Matched bool   `json:"matched"`
		GrantID string `json:"grant_id"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &reply); err != nil {
		t.Fatalf("bad approve JSON: %v (%s)", err, rec.Body.String())
	}
	if rec.Code != http.StatusOK || !reply.OK || !reply.Matched || reply.GrantID == "" {
		t.Fatalf("approve failed: status=%d body=%s", rec.Code, rec.Body.String())
	}
	return reply.GrantID
}

func waitForPairingStatusState(t *testing.T, bridge http.Handler, requestID, wantState string) map[string]any {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		body, _ := json.Marshal(map[string]any{"request_id": requestID})
		rec := httptest.NewRecorder()
		bridge.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/browser/pairing/status", bytes.NewReader(body)))
		var reply map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &reply); err == nil && reply["state"] == wantState {
			return reply
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("pairing %q did not reach state %q in time", requestID, wantState)
	return nil
}

func waitForDisconnectGrantEvent(t *testing.T, events <-chan map[string]any, grantID string) {
	t.Helper()
	deadline := time.After(3 * time.Second)
	for {
		select {
		case evt := <-events:
			if evt["event"] == "disconnect_grant" && evt["grant_id"] == grantID {
				return
			}
		case <-deadline:
			t.Fatalf("timed out waiting for disconnect_grant for %q", grantID)
		}
	}
}

func TestBrowserPairingApproveAndVerifyLifecycle(t *testing.T) {
	t.Run("approves_and_persists_verified_connection", func(t *testing.T) {
		m := newPairingTestManager(t, t.TempDir(), t.TempDir(), "comp-verify", "Verify Mac")
		bridge := m.BrowserBridgeHandler()

		verified := make(chan *browserConnection, 1)
		m.verifyUserChromeFn = func(_ context.Context, candidate *browserConnection) error {
			copyConn := *candidate
			verified <- &copyConn
			return nil
		}

		started, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "start_pairing", "Default", "")
		if err != nil || started.Pairing == nil {
			t.Fatalf("start_pairing failed: status=%+v err=%v", started, err)
		}
		grantID := approvePairingViaBridge(t, bridge, started.Pairing.RequestID, "inst-1", LingerStoreExtensionID)
		_ = registerTestSubscriber(m, "inst-1", grantID)

		select {
		case candidate := <-verified:
			if candidate.GrantID != grantID || candidate.InstallationID != "inst-1" || candidate.ExtensionID != LingerStoreExtensionID {
				t.Fatalf("unexpected verification candidate: %+v", candidate)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("verifyUserChromeFn was not called")
		}

		waitForPairingStatusState(t, bridge, started.Pairing.RequestID, "completed")
		stored, err := m.loadBrowserConnection("tenant-1", "owner-1")
		if err != nil || stored == nil {
			t.Fatalf("expected stored connection, got stored=%+v err=%v", stored, err)
		}
		if stored.GrantID != grantID || stored.InstallationID != "inst-1" || stored.ExtensionID != LingerStoreExtensionID || stored.VerifiedAt.IsZero() {
			t.Fatalf("unexpected stored connection: %+v", stored)
		}
		status, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "status", "", "")
		if err != nil || status.State != browserConnected || status.Pairing != nil {
			t.Fatalf("unexpected connected status: status=%+v err=%v", status, err)
		}
	})

	t.Run("revoke_during_verification_does_not_persist_grant", func(t *testing.T) {
		m := newPairingTestManager(t, t.TempDir(), t.TempDir(), "comp-verify", "Verify Mac")
		bridge := m.BrowserBridgeHandler()

		entered := make(chan context.Context, 1)
		release := make(chan struct{})
		m.verifyUserChromeFn = func(ctx context.Context, _ *browserConnection) error {
			entered <- ctx
			<-release
			// Return nil even after cancellation to exercise the commit-boundary
			// stillActive check under browserMu -> pairing.mu.
			return nil
		}

		started, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "start_pairing", "Default", "")
		if err != nil || started.Pairing == nil {
			t.Fatalf("start_pairing failed: status=%+v err=%v", started, err)
		}
		grantID := approvePairingViaBridge(t, bridge, started.Pairing.RequestID, "inst-1", LingerStoreExtensionID)
		events := registerTestSubscriber(m, "inst-1", grantID)

		var verifyCtx context.Context
		select {
		case verifyCtx = <-entered:
		case <-time.After(3 * time.Second):
			t.Fatal("verifyUserChromeFn did not start")
		}

		revokeBody, _ := json.Marshal(map[string]any{
			"grant_id":        grantID,
			"installation_id": "inst-1",
		})
		rec := httptest.NewRecorder()
		bridge.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/browser/grant/revoke", bytes.NewReader(revokeBody)))
		if !strings.Contains(rec.Body.String(), `"ok":true`) {
			t.Fatalf("revoke during verify failed: %s", rec.Body.String())
		}
		if verifyCtx.Err() == nil {
			t.Fatal("expected revoke during verify to cancel verifyCtx")
		}
		waitForDisconnectGrantEvent(t, events, grantID)

		close(release)
		waitForDisconnectGrantEvent(t, events, grantID)

		m.browserMu.Lock()
		stored, err := m.loadBrowserConnection("tenant-1", "owner-1")
		m.browserMu.Unlock()
		if err != nil || stored != nil {
			t.Fatalf("revoked grant must not be persisted: stored=%+v err=%v", stored, err)
		}
	})

	t.Run("superseding_start_pairing_discards_earlier_candidate", func(t *testing.T) {
		m := newPairingTestManager(t, t.TempDir(), t.TempDir(), "comp-verify", "Verify Mac")
		bridge := m.BrowserBridgeHandler()

		entered := make(chan struct{}, 1)
		release := make(chan struct{})
		m.verifyUserChromeFn = func(_ context.Context, _ *browserConnection) error {
			entered <- struct{}{}
			<-release
			return nil
		}

		first, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "start_pairing", "Default", "")
		if err != nil || first.Pairing == nil {
			t.Fatalf("first start_pairing failed: status=%+v err=%v", first, err)
		}
		firstGrant := approvePairingViaBridge(t, bridge, first.Pairing.RequestID, "inst-1", LingerStoreExtensionID)
		events := registerTestSubscriber(m, "inst-1", firstGrant)

		select {
		case <-entered:
		case <-time.After(3 * time.Second):
			t.Fatal("first verification did not start")
		}

		// Superseding start_pairing cancels the earlier verifying pairing and
		// pushes an immediate disconnect_grant for its candidate grant.
		second, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "start_pairing", "Default", "")
		if err != nil || second.Pairing == nil || second.Pairing.RequestID == first.Pairing.RequestID {
			t.Fatalf("superseding start_pairing failed: status=%+v err=%v", second, err)
		}
		waitForDisconnectGrantEvent(t, events, firstGrant)

		// Even when the superseded verification later returns nil, it must
		// discard candidate A, push disconnect_grant, and keep pairing B pending.
		close(release)
		waitForDisconnectGrantEvent(t, events, firstGrant)

		m.browserMu.Lock()
		stored, err := m.loadBrowserConnection("tenant-1", "owner-1")
		m.browserMu.Unlock()
		if err != nil || stored != nil {
			t.Fatalf("superseded candidate must not be persisted: stored=%+v err=%v", stored, err)
		}
		status, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "status", "", "")
		if err != nil || status.Pairing == nil || status.Pairing.RequestID != second.Pairing.RequestID || status.Pairing.State != "pending" {
			t.Fatalf("expected superseding pairing to remain pending, got status=%+v err=%v", status, err)
		}
	})

	t.Run("failed_verify_records_failure_and_pushes_disconnect_grant", func(t *testing.T) {
		m := newPairingTestManager(t, t.TempDir(), t.TempDir(), "comp-verify", "Verify Mac")
		bridge := m.BrowserBridgeHandler()

		m.verifyUserChromeFn = func(_ context.Context, _ *browserConnection) error {
			return &BrowserCommandError{
				Code:      "BROWSER_PROFILE_MISMATCH",
				Message:   "profile mismatch during verify",
				Retryable: false,
			}
		}

		started, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "start_pairing", "Default", "")
		if err != nil || started.Pairing == nil {
			t.Fatalf("start_pairing failed: status=%+v err=%v", started, err)
		}
		grantID := approvePairingViaBridge(t, bridge, started.Pairing.RequestID, "inst-1", LingerStoreExtensionID)
		events := registerTestSubscriber(m, "inst-1", grantID)

		reply := waitForPairingStatusState(t, bridge, started.Pairing.RequestID, "failed")
		if reply["error_code"] != "BROWSER_PROFILE_MISMATCH" {
			t.Fatalf("unexpected failed pairing status: %+v", reply)
		}
		waitForDisconnectGrantEvent(t, events, grantID)

		stored, err := m.loadBrowserConnection("tenant-1", "owner-1")
		if err != nil || stored != nil {
			t.Fatalf("failed verification must not persist connection: stored=%+v err=%v", stored, err)
		}
	})

	t.Run("replacing_connection_revokes_previous_grant_and_stops_owner_sessions", func(t *testing.T) {
		m := newPairingTestManager(t, t.TempDir(), t.TempDir(), "comp-verify", "Verify Mac")
		bridge := m.BrowserBridgeHandler()

		previous := &browserConnection{
			TenantID:       "tenant-1",
			OwnerActorID:   "owner-1",
			ExtensionKind:  browserExtensionLinger,
			ExtensionID:    LingerDevExtensionID,
			Profile:        "Default",
			GrantID:        "grant-previous",
			InstallationID: "inst-old",
			State:          browserConnected,
			ConfiguredAt:   time.Now().UTC(),
		}
		if err := m.storeBrowserConnection(previous); err != nil {
			t.Fatal(err)
		}
		owner := browserOwner("tenant-1", "owner-1")
		genBefore := m.ownerDisconnectGeneration(owner)
		preboundOp := &operation{
			manager: m,
			spec: provider.OperationSpec{
				TenantID:         "tenant-1",
				OwnerActorID:     "owner-1",
				AgentID:          "agent-1",
				WorkingDirectory: t.TempDir(),
			},
			userChrome:              previous,
			userChromeDisconnectGen: genBefore,
		}
		oldEvents := registerTestSubscriber(m, "inst-old", "grant-previous")

		m.verifyUserChromeFn = func(_ context.Context, _ *browserConnection) error { return nil }

		started, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "start_pairing", "Default", "")
		if err != nil || started.Pairing == nil {
			t.Fatalf("start_pairing failed: status=%+v err=%v", started, err)
		}
		newGrant := approvePairingViaBridge(t, bridge, started.Pairing.RequestID, "inst-new", LingerStoreExtensionID)
		_ = registerTestSubscriber(m, "inst-new", newGrant)

		waitForPairingStatusState(t, bridge, started.Pairing.RequestID, "completed")
		waitForDisconnectGrantEvent(t, oldEvents, "grant-previous")

		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) && m.ownerDisconnectGeneration(owner) == genBefore {
			time.Sleep(10 * time.Millisecond)
		}
		if got := m.ownerDisconnectGeneration(owner); got != genBefore+1 {
			t.Fatalf("expected detachOwnerUserChrome to increment disconnect gen from %d to %d, got %d", genBefore, genBefore+1, got)
		}
		resolved, err := preboundOp.resolveUserChrome(t.Context())
		if err != nil || resolved == nil || resolved.GrantID != newGrant {
			t.Fatalf("expected pre-bound op to switch to replaced connection %q, got resolved=%+v err=%v", newGrant, resolved, err)
		}

		stored, err := m.loadBrowserConnection("tenant-1", "owner-1")
		if err != nil || stored == nil || stored.GrantID != newGrant || stored.InstallationID != "inst-new" {
			t.Fatalf("expected new connection to replace previous, got stored=%+v err=%v", stored, err)
		}
	})
}

func TestBrowserPairingSkipInteraction(t *testing.T) {
	if runtime.GOOS == "linux" {
		t.Skip("everyday Chrome pairing is not enabled on Linux")
	}

	t.Run("completing_pairing_clears_skip_marker_and_routes_to_extension", func(t *testing.T) {
		m := newPairingTestManager(t, t.TempDir(), t.TempDir(), "comp-skip", "Skip Mac")
		m.env = []string{fakeEverydayChrome(t)}
		bridge := m.BrowserBridgeHandler()
		m.verifyUserChromeFn = func(_ context.Context, _ *browserConnection) error { return nil }

		initialStatus, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "status", "", "")
		if err != nil || initialStatus.State != browserNotConnected {
			t.Fatalf("expected installed Chrome to start not_connected, got status=%+v err=%v", initialStatus, err)
		}

		skippedStatus, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "skip", "", "")
		if err != nil || skippedStatus.State != browserIsolated || !m.isBrowserConnectionSkipped("tenant-1", "owner-1") {
			t.Fatalf("expected skip to persist isolated state, got status=%+v err=%v", skippedStatus, err)
		}

		// While skipped, an Operation routes to the built-in local CDP browser.
		op := &operation{
			manager: m,
			spec: provider.OperationSpec{
				TenantID:         "tenant-1",
				OwnerActorID:     "owner-1",
				AgentID:          "agent-1",
				WorkingDirectory: t.TempDir(),
			},
			chromeRequired: false,
		}
		if resolved, err := op.resolveUserChrome(t.Context()); err != nil || resolved != nil {
			t.Fatalf("expected skipped owner to route to local CDP, got resolved=%+v err=%v", resolved, err)
		}

		started, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "start_pairing", "Default", "")
		if err != nil || started.Pairing == nil {
			t.Fatalf("start_pairing after skip failed: status=%+v err=%v", started, err)
		}
		grantID := approvePairingViaBridge(t, bridge, started.Pairing.RequestID, "inst-skip", LingerStoreExtensionID)
		_ = registerTestSubscriber(m, "inst-skip", grantID)

		waitForPairingStatusState(t, bridge, started.Pairing.RequestID, "completed")

		if m.isBrowserConnectionSkipped("tenant-1", "owner-1") {
			t.Fatal("expected completing Chrome extension pairing to clear pre-existing .skip marker")
		}
		connectedStatus, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "status", "", "")
		if err != nil || connectedStatus.Mode != "user_chrome" || connectedStatus.State != browserConnected || connectedStatus.Extension != browserExtensionLinger {
			t.Fatalf("expected connected linger status after pairing, got status=%+v err=%v", connectedStatus, err)
		}
		resolved, err := op.resolveUserChrome(t.Context())
		if err != nil || resolved == nil || resolved.ExtensionKind != browserExtensionLinger || resolved.GrantID != grantID {
			t.Fatalf("expected browser calls to route to paired Linger extension %q, got resolved=%+v err=%v", grantID, resolved, err)
		}

		// Calling skip while already connected must never wipe the verified extension connection.
		stillConnected, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "skip", "", "")
		if err != nil || stillConnected.State != browserConnected || stillConnected.Extension != browserExtensionLinger {
			t.Fatalf("skip must not overwrite connected extension: status=%+v err=%v", stillConnected, err)
		}
		if m.isBrowserConnectionSkipped("tenant-1", "owner-1") {
			t.Fatal("skip must not write .skip marker while connected")
		}

		// After disconnecting later, the cleared .skip marker stays absent.
		disconnected, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "disconnect", "", "")
		if err != nil || disconnected.State != browserNotConnected {
			t.Fatalf("expected disconnect after cleared skip to return not_connected, got status=%+v err=%v", disconnected, err)
		}
	})

	t.Run("skip_cancels_pending_pairing_and_writes_skip_marker", func(t *testing.T) {
		m := newPairingTestManager(t, t.TempDir(), t.TempDir(), "comp-skip-pending", "Skip Pending Mac")
		bridge := m.BrowserBridgeHandler()
		started, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "start_pairing", "Default", "")
		if err != nil || started.Pairing == nil || started.Pairing.State != "pending" {
			t.Fatalf("start_pairing failed: status=%+v err=%v", started, err)
		}
		skipped, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "skip", "", "")
		if err != nil || skipped.State != browserIsolated {
			t.Fatalf("expected skip to return isolated status, got status=%+v err=%v", skipped, err)
		}
		if skipped.Pairing != nil {
			t.Fatalf("expected skip to clear active pairing from status, got pairing=%+v", skipped.Pairing)
		}
		waitForPairingStatusState(t, bridge, started.Pairing.RequestID, "cancelled")
		if !m.isBrowserConnectionSkipped("tenant-1", "owner-1") {
			t.Fatal("expected skip marker to be persisted")
		}
	})
}

func TestCallLiveBrowserCapturesDisconnectGenerationAfterReconnect(t *testing.T) {
	if runtime.GOOS == "linux" {
		t.Skip("everyday Chrome is not enabled on Linux")
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	m, err := New(Options{
		StateDirectory:  t.TempDir(),
		NodePath:        executable,
		PlaywrightEntry: fixtureEntry(t),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = m.Close() })
	m.noEverydayChrome = false
	m.env = append(chromeHome(t, "0.6.0_0"), "LINGER_LOCAL_TOOL_FIXTURE=image")

	token1 := strings.Repeat("A", 43)
	token2 := strings.Repeat("B", 43)
	if _, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "configure", "Default", token1); err != nil {
		t.Fatalf("initial configure failed: %v", err)
	}
	if _, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "disconnect", "", ""); err != nil {
		t.Fatalf("disconnect failed: %v", err)
	}
	if _, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "configure", "Default", token2); err != nil {
		t.Fatalf("reconnect configure failed: %v", err)
	}
	if gen := m.ownerDisconnectGeneration(browserOwner("tenant-1", "owner-1")); gen == 0 {
		t.Fatalf("expected non-zero ownerDisconnectGeneration after disconnect+reconnect, got %d", gen)
	}

	reply, err := m.CallLiveBrowser(t.Context(), "tenant-1", "owner-1", "agent-1", "live-session-1", "browser_snapshot", json.RawMessage(`{}`))
	if err != nil {
		t.Fatalf("CallLiveBrowser after reconnect failed: %v", err)
	}
	if len(reply) == 0 {
		t.Fatal("expected non-empty CallLiveBrowser reply")
	}
}

func TestCallLiveBrowserReportsDisconnectedAfterLingerExtensionDisconnect(t *testing.T) {
	if runtime.GOOS == "linux" {
		t.Skip("everyday Chrome is not enabled on Linux")
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	m, err := New(Options{
		StateDirectory:  t.TempDir(),
		NodePath:        executable,
		PlaywrightEntry: fixtureEntry(t),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = m.Close() })
	m.noEverydayChrome = false
	m.env = append(chromeHome(t, "0.6.0_0"), "LINGER_LOCAL_TOOL_FIXTURE=image")

	if err := m.storeBrowserConnection(&browserConnection{
		TenantID:       "tenant-1",
		OwnerActorID:   "owner-1",
		ExtensionKind:  browserExtensionLinger,
		ExtensionID:    PrimaryLingerExtensionID(),
		Profile:        "Default",
		GrantID:        "grant-live-1",
		InstallationID: "install-live-1",
		State:          browserConnected,
		ConfiguredAt:   time.Now().UTC(),
	}); err != nil {
		t.Fatalf("store Linger connection failed: %v", err)
	}
	if _, err := m.CallLiveBrowser(t.Context(), "tenant-1", "owner-1", "agent-1", "live-session-linger", "browser_snapshot", json.RawMessage(`{}`)); err != nil {
		t.Fatalf("initial CallLiveBrowser failed: %v", err)
	}
	if _, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "disconnect", "", ""); err != nil {
		t.Fatalf("disconnect failed: %v", err)
	}
	_, err = m.CallLiveBrowser(t.Context(), "tenant-1", "owner-1", "agent-1", "live-session-linger", "browser_snapshot", json.RawMessage(`{}`))
	if !errors.Is(err, errUserChromeDisconnected) {
		t.Fatalf("CallLiveBrowser after disconnect err = %v, want errUserChromeDisconnected", err)
	}
	if got := BrowserCallNotRun(err); got != "browser_disconnected" {
		t.Fatalf("BrowserCallNotRun(%v) = %q, want browser_disconnected", err, got)
	}
}

func TestNativeBrowserCallDropsRelayClosedSessionBeforeNextCall(t *testing.T) {
	if runtime.GOOS == "linux" {
		t.Skip("everyday Chrome is not enabled on Linux")
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	m, err := New(Options{
		StateDirectory:  t.TempDir(),
		NodePath:        executable,
		PlaywrightEntry: fixtureEntry(t),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = m.Close() })
	m.noEverydayChrome = false
	m.env = append(chromeHome(t, "0.6.0_0"), "LINGER_LOCAL_TOOL_FIXTURE=image")

	token := strings.Repeat("R", 43)
	if _, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "configure", "Default", token); err != nil {
		t.Fatalf("configure failed: %v", err)
	}
	owner := browserOwner("tenant-1", "owner-1")
	m.browserMu.Lock()
	gen := m.ownerDisconnectGeneration(owner)
	conn, err := m.loadBrowserConnection("tenant-1", "owner-1")
	m.browserMu.Unlock()
	if err != nil || conn == nil {
		t.Fatalf("loadBrowserConnection failed: conn=%+v err=%v", conn, err)
	}

	opDir := t.TempDir()
	opCtx, cancel := context.WithCancel(t.Context())
	defer cancel()
	op := &operation{
		manager:                 m,
		ctx:                     opCtx,
		cancel:                  cancel,
		directory:               opDir,
		label:                   "linger-relay-evict",
		spec:                    provider.OperationSpec{TenantID: "tenant-1", OwnerActorID: "owner-1", AgentID: "agent-1", WorkingDirectory: opDir},
		userChrome:              conn,
		userChromeDisconnectGen: gen,
	}
	t.Cleanup(func() { _ = op.close() })

	if _, err := op.nativeBrowserCall(t.Context(), "browser_snapshot", json.RawMessage(`{}`)); err != nil {
		t.Fatalf("first nativeBrowserCall failed: %v", err)
	}
	firstClient := op.browser
	if firstClient == nil || op.userChromeSession == nil {
		t.Fatalf("expected active browser client and session after call 1, got browser=%v session=%v", firstClient, op.userChromeSession)
	}

	// Simulate the extension closing its relay between Call #1 and Call #2 while
	// this Operation still holds the checked-out session (session.inUse == true).
	m.evictUserChromeClient(firstClient)
	if !firstClient.isRelayClosed() {
		t.Fatal("expected evictUserChromeClient to mark relayClosed")
	}

	if _, err := op.nativeBrowserCall(t.Context(), "browser_snapshot", json.RawMessage(`{}`)); err != nil {
		t.Fatalf("second nativeBrowserCall after relay close failed: %v", err)
	}
	if op.browser == nil || op.browser == firstClient {
		t.Fatalf("expected second call to replace relay-closed client %p, got %p", firstClient, op.browser)
	}
	if !firstClient.closed() {
		t.Fatal("expected evicted relay-closed client to be closed")
	}
}

func TestVerifyPairedConnectionReplacementAtomicallyBumpsDisconnectGen(t *testing.T) {
	if runtime.GOOS == "linux" {
		t.Skip("everyday Chrome pairing is not enabled on Linux")
	}
	m := newPairingTestManager(t, t.TempDir(), t.TempDir(), "comp-atomic", "Atomic Mac")
	bridge := m.BrowserBridgeHandler()
	m.verifyUserChromeFn = func(_ context.Context, _ *browserConnection) error { return nil }

	owner := browserOwner("tenant-1", "owner-1")
	initial := &browserConnection{
		TenantID:       "tenant-1",
		OwnerActorID:   "owner-1",
		ExtensionKind:  browserExtensionLinger,
		ExtensionID:    LingerStoreExtensionID,
		Profile:        "Default",
		GrantID:        "grant-initial",
		InstallationID: "inst-0",
		State:          browserConnected,
		ConfiguredAt:   time.Now().UTC(),
	}
	if err := m.storeBrowserConnection(initial); err != nil {
		t.Fatal(err)
	}

	for iter := range 5 {
		genBefore := m.ownerDisconnectGeneration(owner)
		started, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "start_pairing", "Default", "")
		if err != nil || started.Pairing == nil {
			t.Fatalf("iter %d start_pairing failed: status=%+v err=%v", iter, started, err)
		}
		instID := "inst-iter-" + string(rune('a'+iter))
		newGrant := approvePairingViaBridge(t, bridge, started.Pairing.RequestID, instID, LingerStoreExtensionID)
		_ = registerTestSubscriber(m, instID, newGrant)

		stopObservers := make(chan struct{})
		errCh := make(chan error, 8)
		var wg sync.WaitGroup
		for range 4 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for {
					select {
					case <-stopObservers:
						return
					default:
					}
					m.browserMu.Lock()
					gen := m.ownerDisconnectGeneration(owner)
					conn, loadErr := m.loadBrowserConnection("tenant-1", "owner-1")
					m.browserMu.Unlock()
					if loadErr != nil {
						errCh <- loadErr
						return
					}
					if conn != nil && conn.GrantID == newGrant {
						if gen <= genBefore {
							errCh <- errors.New("observed replacement connection with stale ownerDisconnectGen")
							return
						}
						freshOp := &operation{
							manager:                 m,
							spec:                    provider.OperationSpec{TenantID: "tenant-1", OwnerActorID: "owner-1", AgentID: "agent-1"},
							userChrome:              conn,
							userChromeDisconnectGen: gen,
						}
						resolved, resolveErr := freshOp.resolveUserChrome(t.Context())
						if resolveErr != nil || resolved == nil || resolved.GrantID != newGrant {
							errCh <- errors.New("fresh op with new connection rejected on first resolveUserChrome")
							return
						}
					}
				}
			}()
		}

		waitForPairingStatusState(t, bridge, started.Pairing.RequestID, "completed")
		close(stopObservers)
		wg.Wait()
		close(errCh)
		for obsErr := range errCh {
			t.Fatalf("iter %d concurrent observer failed: %v", iter, obsErr)
		}
		if got := m.ownerDisconnectGeneration(owner); got != genBefore+1 {
			t.Fatalf("iter %d expected ownerDisconnectGen=%d, got %d", iter, genBefore+1, got)
		}
	}
}

func TestBridgeEventsReplacementDrainsBufferedEvents(t *testing.T) {
	stateDir := t.TempDir()
	homeDir := t.TempDir()
	m := newPairingTestManager(t, stateDir, homeDir, "comp-drain", "Drain Mac")
	bridge := m.BrowserBridgeHandler()

	// Register an existing subscriber with a buffered attach_relay event that has
	// not been read yet (simulating a subscribe refresh racing with verify).
	oldEvents := registerTestSubscriber(m, "inst-drain", "grant-1")
	oldEvents <- map[string]any{
		"event":       "attach_relay",
		"grant_id":    "grant-1",
		"ticket":      "tkt-buffered",
		"relay_url":   "ws://127.0.0.1:41234/extension",
		"computer_id": "comp-drain",
	}

	srv := httptest.NewServer(bridge)
	defer srv.Close()

	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	body, _ := json.Marshal(map[string]any{
		"installation_id": "inst-drain",
		"grant_ids":       []string{"grant-1"},
		"file_access":     true,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/browser/extension-events", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("subscribe replacement request failed: %v", err)
	}
	defer resp.Body.Close()

	lineCh := make(chan string, 1)
	go func() {
		buf := make([]byte, 4096)
		n, _ := resp.Body.Read(buf)
		lineCh <- string(buf[:n])
	}()
	select {
	case line := <-lineCh:
		if !strings.Contains(line, `"attach_relay"`) || !strings.Contains(line, `"tkt-buffered"`) {
			t.Fatalf("expected drained attach_relay event on replacement stream, got %q", line)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for drained attach_relay event on replacement stream")
	}
}

func TestUserChromeIdleGenIgnoresStaleTimer(t *testing.T) {
	m, err := New(Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = m.Close() })
	client, _ := newFakePooledClient(t)
	t.Cleanup(func() { _ = client.close() })

	session := &userChromeSession{
		key:     "seat-key",
		owner:   "tenant-1\x00owner-1",
		profile: "Default",
		seat:    "Default\x00agent-1",
		client:  client,
		inUse:   true,
	}
	m.mu.Lock()
	m.userChromeSessions = map[string]*userChromeSession{session.key: session}
	m.mu.Unlock()

	if err := m.releaseUserChrome(session, true); err != nil {
		t.Fatalf("first release: %v", err)
	}
	m.mu.Lock()
	staleGen := session.idleGen
	session.inUse = true
	session.idleGen++
	if session.idle != nil {
		session.idle.Stop()
	}
	m.mu.Unlock()

	if err := m.releaseUserChrome(session, true); err != nil {
		t.Fatalf("second release: %v", err)
	}
	// A stale timer firing from the first release must not evict the session.
	m.expireUserChromeGen(session, staleGen)

	m.mu.Lock()
	kept := m.userChromeSessions[session.key]
	if session.idle != nil {
		session.idle.Stop()
	}
	delete(m.userChromeSessions, session.key)
	m.mu.Unlock()
	if kept != session {
		t.Fatal("stale idle timer evicted a re-released userChromeSession")
	}
	if client.closed() {
		t.Fatal("stale idle timer closed client of a re-released userChromeSession")
	}
}

func TestNativeMessagingHostSubscribeHandoffPreservesHealthyStreamAndOrdering(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix control socket test")
	}
	homeDir := t.TempDir()
	stateDir, err := os.MkdirTemp("/tmp", "linger-nm-ho-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(stateDir) })

	m := newPairingTestManager(t, stateDir, homeDir, "comp-ho", "Handoff Mac")
	baseBridge := m.BrowserBridgeHandler()

	var (
		failNextSubscribe atomic.Bool
		reqMu             sync.Mutex
		requestedGrants   []string
		grant1ArrivedOnce sync.Once
		grant1Arrived     = make(chan struct{})
		releaseGrant1Once sync.Once
		releaseGrant1     = make(chan struct{})
	)
	snapshotRequestedGrants := func() []string {
		reqMu.Lock()
		defer reqMu.Unlock()
		return append([]string(nil), requestedGrants...)
	}
	wrappedBridge := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/browser/extension-events" {
			body, readErr := io.ReadAll(r.Body)
			if readErr != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			r.Body = io.NopCloser(bytes.NewReader(body))

			var req struct {
				GrantIDs []string `json:"grant_ids"`
			}
			_ = json.Unmarshal(body, &req)
			firstGrant := ""
			if len(req.GrantIDs) > 0 {
				firstGrant = req.GrantIDs[0]
			}
			reqMu.Lock()
			requestedGrants = append(requestedGrants, firstGrant)
			reqMu.Unlock()

			if failNextSubscribe.CompareAndSwap(true, false) {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			if firstGrant == "grant-1" {
				grant1ArrivedOnce.Do(func() { close(grant1Arrived) })
				select {
				case <-releaseGrant1:
				case <-r.Context().Done():
					return
				}
			}
		}
		baseBridge.ServeHTTP(w, r)
	})

	srv, err := control.New(stateDir, stubControlController{})
	if err != nil {
		t.Fatal(err)
	}
	srv.SetBrowserBridge(wrappedBridge)
	if err := srv.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.Close(context.Background()) })

	unreg, err := RegisterNativeHostDaemon(homeDir, stateDir, "comp-ho", "Handoff Mac", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(unreg)

	type attemptOutcome struct {
		token     uint64
		connected bool
	}
	settledCh := make(chan attemptOutcome, 16)
	waitSettled := func() attemptOutcome {
		t.Helper()
		select {
		case res := <-settledCh:
			return res
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for native messaging subscribe attempt to settle")
			return attemptOutcome{}
		}
	}

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	hostCtx, cancelHost := context.WithCancel(t.Context())
	hostDone := make(chan error, 1)
	go func() {
		hostDone <- runNativeMessagingHost(hostCtx, inR, outW, homeDir, func(_ string, token uint64, connected bool) {
			settledCh <- attemptOutcome{token: token, connected: connected}
		})
	}()
	t.Cleanup(func() {
		releaseGrant1Once.Do(func() { close(releaseGrant1) })
		cancelHost()
		_ = inW.Close()
		_ = outR.Close()
		<-hostDone
	})

	waitForSubscriber := func(wantGrant string) {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			m.pairing.mu.Lock()
			matched := false
			if len(m.pairing.subscribers) == 1 {
				for _, sub := range m.pairing.subscribers {
					if slices.Equal(sub.grantIDs, []string{wantGrant}) {
						matched = true
					}
				}
			}
			m.pairing.mu.Unlock()
			if matched {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		m.pairing.mu.Lock()
		defer m.pairing.mu.Unlock()
		t.Fatalf("timed out waiting for single subscriber with grant %q (count=%d)", wantGrant, len(m.pairing.subscribers))
	}

	// 1. Establish initial healthy subscribe stream.
	writeNativeTestFrame(t, inW, map[string]any{
		"type":            "subscribe",
		"installation_id": "inst-ho",
		"grant_ids":       []string{"grant-0"},
		"file_access":     true,
	})
	if res := waitSettled(); !res.connected {
		t.Fatalf("expected initial subscribe to connect, got %+v", res)
	}
	waitForSubscriber("grant-0")

	// 2. A failing replacement subscribe (503) must settle cleanly and NOT kill
	// the healthy stream.
	failNextSubscribe.Store(true)
	writeNativeTestFrame(t, inW, map[string]any{
		"type":            "subscribe",
		"installation_id": "inst-ho",
		"grant_ids":       []string{"grant-fail"},
		"file_access":     true,
	})
	if res := waitSettled(); res.connected {
		t.Fatalf("expected 503 replacement subscribe not to connect, got %+v", res)
	}
	waitForSubscriber("grant-0")

	conn0 := &browserConnection{GrantID: "grant-0", InstallationID: "inst-ho", ExtensionKind: browserExtensionLinger}
	ticket0, cleanup0 := m.registerLaunchTicket(conn0, "Agent Zero")
	defer cleanup0()
	m.pairing.mu.Lock()
	pushed0 := m.pushAttachRelayLocked("inst-ho", ticket0, "ws://127.0.0.1:41000/extension")
	m.pairing.mu.Unlock()
	if !pushed0 {
		t.Fatal("healthy stream was dropped after failed replacement subscribe")
	}
	evt0 := readNativeTestFrame(t, outR)
	if evt0["event"] != "attach_relay" || evt0["relay_url"] != "ws://127.0.0.1:41000/extension" {
		t.Fatalf("unexpected event on preserved stream: %+v", evt0)
	}

	// 3. Rapid overlapping subscribe burst must serialize/coalesce while an
	// earlier handoff is in flight: intermediate subscribes must be skipped
	// without dialing, only grant-final may supersede grant-1, and push delivery
	// must stay live once every attempt in the burst has settled.
	writeNativeTestFrame(t, inW, map[string]any{
		"type":            "subscribe",
		"installation_id": "inst-ho",
		"grant_ids":       []string{"grant-1"},
		"file_access":     true,
	})
	select {
	case <-grant1Arrived:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for grant-1 subscribe to reach daemon")
	}
	for _, gid := range []string{"grant-2", "grant-3", "grant-4", "grant-final"} {
		writeNativeTestFrame(t, inW, map[string]any{
			"type":            "subscribe",
			"installation_id": "inst-ho",
			"grant_ids":       []string{gid},
			"file_access":     true,
		})
	}
	// A synchronous ping guarantees the host stdin loop has processed all four
	// queued subscribes and updated latestToken to grant-final before grant-1
	// completes its HTTP response.
	writeNativeTestFrame(t, inW, map[string]any{"type": "ping"})
	if reply := readNativeTestFrame(t, outR); reply["ok"] != true {
		t.Fatalf("unexpected ping reply while burst queued: %+v", reply)
	}

	releaseGrant1Once.Do(func() { close(releaseGrant1) })

	// Wait deterministically for all 5 burst attempts (grant-1..grant-final) to
	// settle so no goroutine from the burst can execute later.
	var (
		burstResults   [5]attemptOutcome
		connectedCount int
		minToken       uint64
		maxToken       uint64
	)
	for i := range burstResults {
		res := waitSettled()
		burstResults[i] = res
		if res.connected {
			connectedCount++
		}
		if i == 0 || res.token < minToken {
			minToken = res.token
		}
		if res.token > maxToken {
			maxToken = res.token
		}
	}
	if connectedCount != 2 {
		t.Fatalf("expected exactly grant-1 and grant-final to connect, got %+v", burstResults)
	}
	for _, res := range burstResults {
		wantConnected := res.token == minToken || res.token == maxToken
		if res.connected != wantConnected {
			t.Fatalf("unexpected burst outcome %+v (minToken=%d maxToken=%d all=%+v)", res, minToken, maxToken, burstResults)
		}
	}
	if got, want := snapshotRequestedGrants(), []string{"grant-0", "grant-fail", "grant-1", "grant-final"}; !slices.Equal(got, want) {
		t.Fatalf("unexpected subscribe request sequence: got %v want %v", got, want)
	}
	waitForSubscriber("grant-final")

	connFinal := &browserConnection{GrantID: "grant-final", InstallationID: "inst-ho", ExtensionKind: browserExtensionLinger}
	ticketFinal, cleanupFinal := m.registerLaunchTicket(connFinal, "Agent Final")
	defer cleanupFinal()
	m.pairing.mu.Lock()
	pushedFinal := m.pushAttachRelayLocked("inst-ho", ticketFinal, "ws://127.0.0.1:41099/extension")
	m.pairing.mu.Unlock()
	if !pushedFinal {
		t.Fatal("expected active subscriber after subscribe burst")
	}
	evtFinal := readNativeTestFrame(t, outR)
	if evtFinal["event"] != "attach_relay" || evtFinal["relay_url"] != "ws://127.0.0.1:41099/extension" || evtFinal["grant_id"] != "grant-final" {
		t.Fatalf("unexpected event after subscribe burst: %+v", evtFinal)
	}
}

func TestStartBrowserPairingClearsCorruptConnectionFile(t *testing.T) {
	stateDir := t.TempDir()
	homeDir := t.TempDir()
	m := newPairingTestManager(t, stateDir, homeDir, "comp-corrupt", "Corrupt Test Mac")

	path := m.browserConnectionPath("tenant-1", "owner-1")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("{not valid json"), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "status", "", ""); err == nil {
		t.Fatal("expected corrupt saved browser connection to fail status before pairing")
	}

	started, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "start_pairing", "", "")
	if err != nil {
		t.Fatalf("start_pairing failed over corrupt saved file: %v", err)
	}
	if started.Pairing == nil || started.Pairing.State != "pending" || started.Pairing.Code == "" {
		t.Fatalf("expected pending pairing state after start_pairing, got %+v", started)
	}

	polled, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "status", "", "")
	if err != nil {
		t.Fatalf("status poll during pairing failed after corrupt file removal: %v", err)
	}
	if polled.Pairing == nil || polled.Pairing.State != "pending" || polled.Pairing.Code != started.Pairing.Code {
		t.Fatalf("expected status poll to preserve pending pairing, got %+v", polled)
	}
}

func TestResolveUserChromeExecutableSupportsNativeHostAndChromiumBrowsers(t *testing.T) {
	dir := t.TempDir()
	customBrowser := filepath.Join(dir, "CustomBrowsers", "Arc.app", "Contents", "MacOS", "Arc")
	if err := os.MkdirAll(filepath.Dir(customBrowser), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(customBrowser, nil, 0o700); err != nil {
		t.Fatal(err)
	}
	liveBrowser := filepath.Join(dir, "LiveBrowsers", "Google Chrome Canary")
	if err := os.MkdirAll(filepath.Dir(liveBrowser), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(liveBrowser, nil, 0o700); err != nil {
		t.Fatal(err)
	}
	shellFake := filepath.Join(dir, "zsh")
	if err := os.WriteFile(shellFake, nil, 0o700); err != nil {
		t.Fatal(err)
	}

	if got := validatedBrowserExecutable(customBrowser); got != customBrowser {
		t.Fatalf("validatedBrowserExecutable(%q) = %q, want %q", customBrowser, got, customBrowser)
	}
	for _, invalid := range []string{"", "relative/chrome", dir, filepath.Join(dir, "missing"), shellFake} {
		if got := validatedBrowserExecutable(invalid); got != "" {
			t.Fatalf("validatedBrowserExecutable(%q) = %q, want empty", invalid, got)
		}
	}

	m := newPairingTestManager(t, t.TempDir(), t.TempDir(), "comp-alt", "Alt Browser Mac")
	m.pairing.mu.Lock()
	m.initPairingStateLocked()
	m.pairing.installs["inst-alt"] = installationReport{
		browserExecutable: liveBrowser,
		fileAccess:        true,
		lastSeen:          time.Now().UTC(),
	}
	m.pairing.mu.Unlock()

	// 1. Saved BrowserExecutable on the Linger connection takes precedence.
	connWithSaved := &browserConnection{
		ExtensionKind:     browserExtensionLinger,
		InstallationID:    "inst-alt",
		BrowserExecutable: customBrowser,
		Profile:           "Default",
	}
	if got := m.resolveUserChromeExecutable(connWithSaved); got != customBrowser {
		t.Fatalf("resolveUserChromeExecutable(saved) = %q, want %q", got, customBrowser)
	}

	// 2. When BrowserExecutable is unset or missing, fall back to the live
	// Native Messaging installation's reported browser executable.
	connWithMissingSaved := &browserConnection{
		ExtensionKind:     browserExtensionLinger,
		InstallationID:    "inst-alt",
		BrowserExecutable: filepath.Join(dir, "removed-browser"),
		Profile:           "Default",
	}
	if got := m.resolveUserChromeExecutable(connWithMissingSaved); got != liveBrowser {
		t.Fatalf("resolveUserChromeExecutable(reported) = %q, want %q", got, liveBrowser)
	}

	// 3. Legacy Playwright connections continue to require standard Chrome only.
	legacyConn := &browserConnection{
		ExtensionKind:     browserExtensionPlaywright,
		BrowserExecutable: customBrowser,
		Profile:           "Default",
	}
	if got, want := m.resolveUserChromeExecutable(legacyConn), chromeExecutable(m.env); got != want {
		t.Fatalf("resolveUserChromeExecutable(playwright) = %q, want %q", got, want)
	}

	// 4. ChromiumBrowserCandidates includes Chromium-family browsers on macOS/Windows/Linux.
	macHome := t.TempDir()
	macCandidates := ChromiumBrowserCandidates("darwin", []string{"HOME=" + macHome})
	for _, want := range []string{
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"/Applications/Arc.app/Contents/MacOS/Arc",
		"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
		"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
		filepath.Join(macHome, "Applications", "Google Chrome Canary.app", "Contents", "MacOS", "Google Chrome Canary"),
	} {
		if !slices.Contains(macCandidates, want) {
			t.Fatalf("macOS ChromiumBrowserCandidates missing %q", want)
		}
	}
}

func TestNativeMessagingPairingPropagatesParentBrowserExecutable(t *testing.T) {
	dir := t.TempDir()
	customBrowser := filepath.Join(dir, "CustomChrome", "Google Chrome")
	if err := os.MkdirAll(filepath.Dir(customBrowser), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(customBrowser, nil, 0o700); err != nil {
		t.Fatal(err)
	}

	// Untrusted browser_executable in stdin JSON is stripped when OS detection
	// yields empty, and overwritten with the OS-detected executable when present.
	spoofed := []byte(`{"type":"hello","installation_id":"inst-1","browser_executable":"/evil/bin"}`)
	if stripped := stampNativeBrowserExecutable(spoofed, ""); strings.Contains(string(stripped), "browser_executable") {
		t.Fatalf("expected spoofed browser_executable to be stripped, got %s", stripped)
	}
	stamped := stampNativeBrowserExecutable(spoofed, customBrowser)
	var parsed map[string]any
	if err := json.Unmarshal(stamped, &parsed); err != nil || parsed["browser_executable"] != customBrowser {
		t.Fatalf("expected OS-detected browser_executable %q, got %s (err=%v)", customBrowser, stamped, err)
	}

	// End-to-end: pairing approval through the bridge persists BrowserExecutable
	// onto the verified browserConnection and launches Playwright with it even
	// when standard Chrome is not mocked in m.env.
	stateDir := t.TempDir()
	homeDir := t.TempDir()
	m := newPairingTestManager(t, stateDir, homeDir, "comp-custom", "Custom Browser Mac")
	var verifiedConn *browserConnection
	verified := make(chan struct{})
	m.verifyUserChromeFn = func(_ context.Context, conn *browserConnection) error {
		verifiedConn = conn
		close(verified)
		return nil
	}

	started, err := m.BrowserConnection(t.Context(), "tenant-1", "owner-1", "start_pairing", "", "")
	if err != nil || started.Pairing == nil {
		t.Fatalf("start_pairing failed: status=%+v err=%v", started, err)
	}

	// Report hello with custom browser executable; everydayChrome must now be true.
	helloBody, _ := json.Marshal(map[string]any{
		"installation_id":    "inst-custom",
		"browser_executable": customBrowser,
		"file_access":        true,
	})
	recHello := httptest.NewRecorder()
	m.BrowserBridgeHandler().ServeHTTP(recHello, httptest.NewRequest(http.MethodPost, "/browser/extension-hello", bytes.NewReader(helloBody)))
	if recHello.Code != http.StatusOK {
		t.Fatalf("extension-hello failed: %d %s", recHello.Code, recHello.Body.String())
	}
	if !m.everydayChrome() {
		t.Fatal("expected everydayChrome() to be true when a Linger extension is online")
	}

	// Approve without repeating browser_executable; daemon inherits it from install report.
	approveBody, _ := json.Marshal(map[string]any{
		"request_id":      started.Pairing.RequestID,
		"installation_id": "inst-custom",
		"extension_id":    LingerDevExtensionID,
		"file_access":     true,
	})
	recApprove := httptest.NewRecorder()
	m.BrowserBridgeHandler().ServeHTTP(recApprove, httptest.NewRequest(http.MethodPost, "/browser/pairing/approve", bytes.NewReader(approveBody)))
	if recApprove.Code != http.StatusOK {
		t.Fatalf("pairing/approve failed: %d %s", recApprove.Code, recApprove.Body.String())
	}
	select {
	case <-verified:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for pairing verification")
	}
	if verifiedConn == nil || verifiedConn.BrowserExecutable != customBrowser {
		t.Fatalf("expected verified candidate BrowserExecutable=%q, got %+v", customBrowser, verifiedConn)
	}

	// Confirm the Playwright launch receives the custom browser executable.
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(t.TempDir(), "launch.json")
	launchMgr := &Manager{
		options: Options{NodePath: executable, PlaywrightEntry: "/bundle/playwright-mcp/cli.js"},
		env:     []string{"LINGER_LOCAL_TOOL_FIXTURE=record-launch", "LINGER_LOCAL_TOOL_MARKER=" + marker},
	}
	op := &operation{manager: launchMgr, spec: provider.OperationSpec{WorkingDirectory: t.TempDir()}, directory: t.TempDir(), cancel: func() {}}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	client, err := op.startUserChromeBrowser(ctx, verifiedConn)
	if err != nil {
		t.Fatalf("startUserChromeBrowser with custom browser executable failed: %v", err)
	}
	t.Cleanup(func() { _ = client.close(); op.releaseDirectories() })
	var launch struct {
		Args []string `json:"args"`
	}
	encoded, err := os.ReadFile(marker)
	if err != nil || json.Unmarshal(encoded, &launch) != nil {
		t.Fatalf("launch marker not recorded: %v", err)
	}
	if !slices.Contains(launch.Args, customBrowser) {
		t.Fatalf("expected Playwright launch args to include %q, got %q", customBrowser, launch.Args)
	}
}
