package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func piByokConcurrency(t *testing.T, raw json.RawMessage) int {
	t.Helper()
	var diags []provider.RuntimeDiagnostic
	if err := json.Unmarshal(raw, &diags); err != nil {
		t.Fatalf("unmarshal runtime diagnostics: %v", err)
	}
	for _, diag := range diags {
		if diag.Type != "pi" {
			continue
		}
		for _, m := range diag.Models {
			if m.ID == "localmodels-byok/demo" {
				return m.Concurrency
			}
		}
	}
	return 0
}

func TestByokConcurrencyWelcomeGatingAndDisconnectReset(t *testing.T) {
	diagWithConcurrency4 := json.RawMessage(`[{"type":"pi","status":"ready","protocol":"rpc","checked_at":"2026-11-25T00:00:00Z","models":[{"id":"localmodels-byok/demo","label":"demo","link":"api","is_default":true,"concurrency":4}]}]`)
	diagWithConcurrency6 := json.RawMessage(`[{"type":"pi","status":"ready","protocol":"rpc","checked_at":"2026-11-25T00:00:00Z","models":[{"id":"localmodels-byok/demo","label":"demo","link":"api","is_default":true,"concurrency":6}]}]`)

	t.Run("welcome with byok_concurrency strips hello, publishes post-welcome, updates, and resets on disconnect", func(t *testing.T) {
		device, err := transport.GenerateIdentity()
		if err != nil {
			t.Fatal(err)
		}
		release := make(chan struct{})
		stream := &fakeStream{
			commands: []protocol.Command{
				{
					Type:            protocol.CommandRunnerWelcome,
					ConnectionEpoch: 1,
					ServiceFeatures: []string{serviceFeatureByokConcurrency},
				},
				{
					Type:            protocol.CommandRunnerReconciled,
					RunnerID:        "computer-1",
					ConnectionEpoch: 1,
				},
			},
			wait: release,
		}
		cp := &recordingControlPlane{stream: stream}
		d, err := newTestDaemon(t, Options{
			ComputerID:         "computer-1",
			OperationResolver:  fakeOperationResolver{},
			ControlPlane:       cp,
			IdentityStore:      fakeStore{value: device},
			Runtimes:           []string{"pi"},
			RuntimeDiagnostics: diagWithConcurrency4,
		})
		if err != nil {
			t.Fatal(err)
		}
		d.daemonID = device.DaemonID

		done := make(chan error, 1)
		go func() { done <- d.runConnection(context.Background(), device) }()

		// Wait for the post-welcome runtime_diagnostics event that restores concurrency=4.
		waitForEvents(t, stream, 1)

		if len(cp.hellos) != 1 {
			t.Fatalf("hello count = %d, want 1", len(cp.hellos))
		}
		if got := piByokConcurrency(t, cp.hellos[0].RuntimeDiagnostics); got != 0 {
			t.Fatalf("runner.hello must strip concurrency before welcome, got %d", got)
		}

		var sawPostWelcome bool
		for _, ev := range stream.snapshotEvents() {
			if ev.Type == protocol.EventRuntimeDiagnostics && piByokConcurrency(t, ev.Payload) == 4 {
				sawPostWelcome = true
				break
			}
		}
		if !sawPostWelcome {
			t.Fatalf("expected post-welcome runtime_diagnostics with concurrency=4, got %+v", stream.snapshotEvents())
		}

		if err := d.UpdateRuntimeInventory(context.Background(), []string{"pi"}, diagWithConcurrency6, nil); err != nil {
			t.Fatalf("UpdateRuntimeInventory: %v", err)
		}
		waitForEvents(t, stream, 2)
		var sawUpdated bool
		for _, ev := range stream.snapshotEvents() {
			if ev.Type == protocol.EventRuntimeDiagnostics && piByokConcurrency(t, ev.Payload) == 6 {
				sawUpdated = true
				break
			}
		}
		if !sawUpdated {
			t.Fatalf("expected updated runtime_diagnostics with concurrency=6, got %+v", stream.snapshotEvents())
		}

		close(release)
		if err := <-done; !errors.Is(err, io.EOF) {
			t.Fatalf("runConnection() = %v, want EOF", err)
		}
		if d.byokConcurrency.Load() {
			t.Fatal("byokConcurrency feature flag must reset on disconnect")
		}
	})

	t.Run("welcome without byok_concurrency strips hello and subsequent updates", func(t *testing.T) {
		device, err := transport.GenerateIdentity()
		if err != nil {
			t.Fatal(err)
		}
		release := make(chan struct{})
		stream := &fakeStream{
			commands: []protocol.Command{
				{
					Type:            protocol.CommandRunnerWelcome,
					ConnectionEpoch: 2,
				},
				{
					Type:            protocol.CommandRunnerReconciled,
					RunnerID:        "computer-1",
					ConnectionEpoch: 2,
				},
			},
			wait: release,
		}
		cp := &recordingControlPlane{stream: stream}
		d, err := newTestDaemon(t, Options{
			ComputerID:         "computer-1",
			OperationResolver:  fakeOperationResolver{},
			ControlPlane:       cp,
			IdentityStore:      fakeStore{value: device},
			Runtimes:           []string{"pi"},
			RuntimeDiagnostics: diagWithConcurrency4,
		})
		if err != nil {
			t.Fatal(err)
		}
		d.daemonID = device.DaemonID

		done := make(chan error, 1)
		go func() { done <- d.runConnection(context.Background(), device) }()

		// Wait until reconciliation finishes (runner.hello was sent and welcome processed).
		waitForEvents(t, stream, 1)
		if err := d.UpdateRuntimeInventory(context.Background(), []string{"pi"}, diagWithConcurrency6, nil); err != nil {
			t.Fatalf("UpdateRuntimeInventory: %v", err)
		}
		waitForEvents(t, stream, 2)

		if got := piByokConcurrency(t, cp.hellos[0].RuntimeDiagnostics); got != 0 {
			t.Fatalf("runner.hello leaked concurrency=%d", got)
		}
		var diagCount int
		for _, ev := range stream.snapshotEvents() {
			if ev.Type == protocol.EventRuntimeDiagnostics {
				diagCount++
				if got := piByokConcurrency(t, ev.Payload); got != 0 {
					t.Fatalf("legacy service received runtime_diagnostics concurrency=%d, want 0", got)
				}
			}
		}
		if diagCount != 1 {
			t.Fatalf("runtime_diagnostics count = %d, want 1 (update only)", diagCount)
		}

		close(release)
		if err := <-done; !errors.Is(err, io.EOF) {
			t.Fatalf("runConnection() = %v, want EOF", err)
		}
	})
}

func TestModelVisionNegotiatesAgainOnReconnect(t *testing.T) {
	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	diagnostics := json.RawMessage(`[{"type":"pi","status":"ready","protocol":"rpc","checked_at":"2026-11-25T00:00:00Z","models":[{"id":"localmodels-byok/demo","label":"demo","allowed_reasoning_effort":[],"supports_vision":false}]}]`)
	cp := &recordingControlPlane{}
	d, err := newTestDaemon(t, Options{
		ComputerID: "computer-1", OperationResolver: fakeOperationResolver{},
		ControlPlane: cp, IdentityStore: fakeStore{value: device},
		Runtimes: []string{"pi"}, RuntimeDiagnostics: diagnostics,
		RuntimeObservations: []transport.RegistrationObservation{{
			ProviderType: "pi", TenantID: "tenant", OwnerActorID: "owner", Revision: 11,
			RuntimeDiagnostics: diagnostics[1 : len(diagnostics)-1],
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	d.daemonID = device.DaemonID
	previous := uint64(11)
	for i, features := range [][]string{{serviceFeatureModelVision}, {serviceFeatureByokConcurrency}, nil, {serviceFeatureModelVision}} {
		epoch := uint64(i + 1)
		stream := &fakeStream{commands: []protocol.Command{
			{Type: protocol.CommandRunnerWelcome, ConnectionEpoch: epoch, ServiceFeatures: features},
			{Type: protocol.CommandRunnerReconciled, RunnerID: "computer-1", ConnectionEpoch: epoch},
		}}
		stream.beforeCommand = func(command protocol.Command) error {
			if command.Type == protocol.CommandRunnerReconciled {
				return d.UpdateRuntimeInventory(t.Context(), []string{"pi"}, diagnostics, nil)
			}
			return nil
		}
		cp.stream = stream
		if err := d.runConnection(t.Context(), device); !errors.Is(err, io.EOF) {
			t.Fatal(err)
		}
		if d.modelVision.Load() || bytes.Contains(cp.hellos[i].RuntimeDiagnostics, []byte("supports_vision")) ||
			bytes.Contains(cp.hellos[i].Registrations[0].RuntimeDiagnostics, []byte("supports_vision")) {
			t.Fatalf("vision escaped the negotiated connection %d", i)
		}
		allowed := i == 0 || i == 3
		count := 0
		for _, event := range stream.snapshotEvents() {
			if event.Type != protocol.EventRuntimeDiagnostics {
				continue
			}
			count++
			if event.Revision <= previous || bytes.Contains(event.Payload, []byte(`"supports_vision":false`)) != allowed {
				t.Fatalf("connection %d revision %d after %d: %s", i, event.Revision, previous, event.Payload)
			}
			previous = event.Revision
		}
		if allowed && count != 2 || !allowed && count != 1 {
			t.Fatalf("connection %d sent %d diagnostics", i, count)
		}
	}
}
