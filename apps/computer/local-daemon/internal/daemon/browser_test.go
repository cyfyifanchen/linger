package daemon

import (
	"context"
	"encoding/json"
	"runtime"
	"slices"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type browserEventStream struct{ events []protocol.Event }

func (s *browserEventStream) Receive(context.Context) (protocol.Command, error) {
	return protocol.Command{}, context.Canceled
}
func (s *browserEventStream) Send(_ context.Context, event protocol.Event) error {
	s.events = append(s.events, event)
	return nil
}
func (s *browserEventStream) Close() error { return nil }

func TestBrowserStatusOnComputerWithoutEverydayChrome(t *testing.T) {
	d := &Daemon{computerID: "computer", owners: []ComputerOwner{{TenantID: "tenant", OwnerActorID: "owner"}}}
	payload, err := json.Marshal(map[string]any{
		"runner_id": "computer", "tenant_id": "tenant", "owner_actor_id": "owner",
		"expires_at": time.Now().Add(time.Minute), "action": "status",
	})
	if err != nil {
		t.Fatal(err)
	}
	stream := &browserEventStream{}
	if err := d.handleBrowserCommand(t.Context(), stream, protocol.Command{
		Type: protocol.CommandCapabilityBrowserConnect, RunnerID: "computer", Payload: payload,
	}); err != nil {
		t.Fatal(err)
	}
	if len(stream.events) != 1 || stream.events[0].Type != protocol.EventCapabilityBrowserConnected {
		t.Fatalf("expected successful browser status, got %+v", stream.events)
	}
	var envelope struct {
		Status localtools.BrowserStatus `json:"status"`
	}
	if err := json.Unmarshal(stream.events[0].Payload, &envelope); err != nil {
		t.Fatal(err)
	}
	if status := envelope.Status; status.Mode != "isolated" || status.State != "unsupported" || status.Platform != runtime.GOOS {
		t.Fatalf("unexpected status: %+v", status)
	}
	if !slices.Contains(d.capabilities(), wire.CapabilityBrowserConnection) {
		t.Fatal("Gateway cannot request the browser status")
	}
}

type deadlineBrowserConnections struct{ deadline time.Time }

func (b *deadlineBrowserConnections) BrowserConnection(ctx context.Context, _, _, _, _, _ string) (localtools.BrowserStatus, error) {
	b.deadline, _ = ctx.Deadline()
	return localtools.BrowserStatus{Mode: "isolated", State: "isolated", Platform: "darwin"}, nil
}

func TestBrowserCommandStopsAtItsExpiry(t *testing.T) {
	connections := &deadlineBrowserConnections{}
	d := &Daemon{computerID: "computer", browserConnections: connections, owners: []ComputerOwner{{TenantID: "tenant", OwnerActorID: "owner"}}}
	expires := time.Now().Add(time.Minute).UTC().Truncate(time.Second)
	payload, _ := json.Marshal(map[string]any{"runner_id": "computer", "tenant_id": "tenant", "owner_actor_id": "owner", "expires_at": expires, "action": "status"})
	stream := &browserEventStream{}
	if err := d.handleBrowserCommand(t.Context(), stream, protocol.Command{Type: protocol.CommandCapabilityBrowserConnect, RunnerID: "computer", Payload: payload}); err != nil {
		t.Fatal(err)
	}
	if !connections.deadline.Equal(expires) {
		t.Fatalf("browser work may outlive the Gateway wait: deadline=%v", connections.deadline)
	}
	if len(stream.events) != 1 || stream.events[0].Type != protocol.EventCapabilityBrowserConnected {
		t.Fatalf("events=%+v", stream.events)
	}

	payload, _ = json.Marshal(map[string]any{"runner_id": "computer", "tenant_id": "tenant", "owner_actor_id": "intruder", "expires_at": expires, "action": "status"})
	if err := d.handleBrowserCommand(t.Context(), stream, protocol.Command{Type: protocol.CommandCapabilityBrowserConnect, RunnerID: "computer", Payload: payload}); err != nil {
		t.Fatal(err)
	}
	if len(stream.events) != 2 || stream.events[1].Type != protocol.EventCapabilityBrowserFailed {
		t.Fatalf("another owner reached the browser records: %+v", stream.events)
	}
}

type pairingBrowserConnections struct {
	status localtools.BrowserStatus
}

func (p *pairingBrowserConnections) BrowserConnection(_ context.Context, _, _, _, _, _ string) (localtools.BrowserStatus, error) {
	return p.status, nil
}

func TestBrowserCommandStripsPairingFieldsForLegacyAgentService(t *testing.T) {
	supported := true
	installed := true
	fileAccess := false
	rich := localtools.BrowserStatus{
		Mode:               "isolated",
		State:              "not_connected",
		Platform:           "darwin",
		Extension:          "linger",
		PairingSupported:   &supported,
		ExtensionInstalled: &installed,
		FileAccessAllowed:  &fileAccess,
		Pairing: &localtools.BrowserPairingStatus{
			State:     "pending",
			RequestID: "pair-1",
			Code:      "4821",
		},
	}
	expires := time.Now().Add(time.Minute).UTC().Truncate(time.Second)
	payload, _ := json.Marshal(map[string]any{
		"runner_id": "computer", "tenant_id": "tenant", "owner_actor_id": "owner",
		"expires_at": expires, "action": "status",
	})

	legacy := &Daemon{
		computerID:         "computer",
		browserConnections: &pairingBrowserConnections{status: rich},
		owners:             []ComputerOwner{{TenantID: "tenant", OwnerActorID: "owner"}},
	}
	legacyStream := &browserEventStream{}
	if err := legacy.handleBrowserCommand(t.Context(), legacyStream, protocol.Command{
		Type: protocol.CommandCapabilityBrowserConnect, RunnerID: "computer", Payload: payload,
	}); err != nil {
		t.Fatal(err)
	}
	var legacyEnvelope struct {
		Status map[string]any `json:"status"`
	}
	if err := json.Unmarshal(legacyStream.events[0].Payload, &legacyEnvelope); err != nil {
		t.Fatal(err)
	}
	for _, stripped := range []string{"extension", "pairing_supported", "extension_installed", "file_access_allowed", "pairing"} {
		if _, present := legacyEnvelope.Status[stripped]; present {
			t.Fatalf("legacy Agent Service received unsupported status field %q: %+v", stripped, legacyEnvelope.Status)
		}
	}

	modern := &Daemon{
		computerID:         "computer",
		browserConnections: &pairingBrowserConnections{status: rich},
		owners:             []ComputerOwner{{TenantID: "tenant", OwnerActorID: "owner"}},
	}
	modern.browserPairing.Store(true)
	modernStream := &browserEventStream{}
	if err := modern.handleBrowserCommand(t.Context(), modernStream, protocol.Command{
		Type: protocol.CommandCapabilityBrowserConnect, RunnerID: "computer", Payload: payload,
	}); err != nil {
		t.Fatal(err)
	}
	var modernEnvelope struct {
		Status map[string]any `json:"status"`
	}
	if err := json.Unmarshal(modernStream.events[0].Payload, &modernEnvelope); err != nil {
		t.Fatal(err)
	}
	for _, expected := range []string{"extension", "pairing_supported", "extension_installed", "file_access_allowed", "pairing"} {
		if _, present := modernEnvelope.Status[expected]; !present {
			t.Fatalf("modern Agent Service missing status field %q: %+v", expected, modernEnvelope.Status)
		}
	}
}
