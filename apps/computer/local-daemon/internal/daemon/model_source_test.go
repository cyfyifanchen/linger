package daemon

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type fakeModelSourceManager struct {
	deadline    time.Time
	lastApply   localmodels.ModelSourceApply
	status      *wire.ModelSourceStatus
	applyStatus *wire.ModelSourceStatus
	applyErr    error
	calls       int
	gatewayMode string
}

func (f *fakeModelSourceManager) Status(ctx context.Context) (wire.ModelSourceStatus, error) {
	f.deadline, _ = ctx.Deadline()
	if f.status != nil {
		return *f.status, nil
	}
	return wire.ModelSourceStatus{
		Mode:         "subscription",
		Runtime:      "claude",
		RuntimeModel: "",
		Byok:         wire.ByokSummary{Configured: false, KeySaved: false},
	}, nil
}

func (f *fakeModelSourceManager) TestByok(ctx context.Context, input wire.ByokConfigInput) (wire.ByokTestResult, error) {
	f.calls++
	f.deadline, _ = ctx.Deadline()
	return wire.ByokTestResult{
		Ok:            true,
		Protocol:      "openai-chat",
		URL:           input.BaseURL + input.Path + input.Endpoint,
		ModelID:       input.ModelID,
		ContextWindow: 128000,
	}, nil
}

func (f *fakeModelSourceManager) ListByokModels(ctx context.Context, input wire.ByokConfigInput) (wire.ByokModelList, error) {
	f.calls++
	f.deadline, _ = ctx.Deadline()
	return wire.ByokModelList{URL: input.BaseURL + input.Path + "/models", Models: []wire.ByokModelListModelsItem{{ID: "vendor/model"}}}, nil
}

func (f *fakeModelSourceManager) Apply(ctx context.Context, apply localmodels.ModelSourceApply) (wire.ModelSourceStatus, error) {
	f.calls++
	f.deadline, _ = ctx.Deadline()
	f.lastApply = apply
	if f.applyErr != nil {
		return wire.ModelSourceStatus{}, f.applyErr
	}
	if f.applyStatus != nil {
		return *f.applyStatus, nil
	}
	return wire.ModelSourceStatus{
		Mode:         apply.Mode,
		Runtime:      apply.Runtime,
		RuntimeModel: "localmodels-byok",
		GatewayURL:   "http://127.0.0.1:43120",
		Byok: wire.ByokSummary{
			Configured: true, KeySaved: true, Protocol: "openai-chat", SupportsVision: new(false),
			BaseURL: "https://api.example.com", Path: "/api/paas/v4", Endpoint: "/chat/completions", ModelID: "gpt-5.4",
		},
	}, nil
}

func (f *fakeModelSourceManager) EnsureGateway(context.Context, string) error { return nil }

func (f *fakeModelSourceManager) GatewayMode(string) string { return f.gatewayMode }

func TestHandleModelSourceCommandValidatesOwnerExpiryAndActions(t *testing.T) {
	manager := &fakeModelSourceManager{}
	d := &Daemon{
		computerID:      "comp-1",
		protocolVersion: protocol.Version,
		modelSource:     manager,
		owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
	}
	expires := time.Now().Add(time.Minute).UTC().Truncate(time.Millisecond)
	stream := &browserEventStream{}

	// 1. Status succeeds for the Computer's owner.
	statusCmd, _ := json.Marshal(wire.CapabilityModelSource{
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-status",
		RunnerID:        "comp-1",
		TenantID:        "tenant-1",
		OwnerActorID:    "owner-1",
		ConnectionEpoch: 1,
		ExpiresAt:       expires.Format(time.RFC3339Nano),
		Type:            wire.TypeExecute,
		Kind:            wire.KindModelSource,
		Action:          "status",
	})
	if err := d.handleModelSourceCommand(t.Context(), stream, protocol.Command{
		Type: protocol.CommandCapabilityModelSource, CommandID: "cmd-status", RunnerID: "comp-1", ConnectionEpoch: 1, Payload: statusCmd,
	}); err != nil {
		t.Fatal(err)
	}
	if len(stream.events) != 1 || stream.events[0].Type != protocol.EventCapabilityModelSourceSucceeded {
		t.Fatalf("expected succeeded event, got %+v", stream.events)
	}
	if !manager.deadline.Equal(expires) {
		t.Fatalf("expected command deadline %v, got %v", expires, manager.deadline)
	}

	// 2. Apply succeeds and returns updated ModelSourceStatus.
	applyCmd, _ := json.Marshal(wire.CapabilityModelSource{
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-apply",
		RunnerID:        "comp-1",
		TenantID:        "tenant-1",
		OwnerActorID:    "owner-1",
		ConnectionEpoch: 1,
		ExpiresAt:       expires.Format(time.RFC3339Nano),
		Type:            wire.TypeExecute,
		Kind:            wire.KindModelSource,
		Action:          "apply",
		Mode:            "byok",
		Runtime:         "claude",
		Byok: &wire.ByokConfigInput{
			BaseURL:  "https://api.example.com",
			Path:     "/api/paas/v4",
			Endpoint: "/chat/completions",
			Protocol: "openai-chat",
			APIKey:   "sk-secret",
			ModelID:  "gpt-5.4",
		},
	})
	if err := d.handleModelSourceCommand(t.Context(), stream, protocol.Command{
		Type: protocol.CommandCapabilityModelSource, CommandID: "cmd-apply", RunnerID: "comp-1", ConnectionEpoch: 1, Payload: applyCmd,
	}); err != nil {
		t.Fatal(err)
	}
	if len(stream.events) != 2 || stream.events[1].Type != protocol.EventCapabilityModelSourceSucceeded {
		t.Fatalf("expected apply succeeded event, got %+v", stream.events)
	}
	var succeeded wire.CapabilityModelSourceSucceeded
	if err := json.Unmarshal(stream.events[1].Payload, &succeeded); err != nil {
		t.Fatal(err)
	}
	if succeeded.Status == nil || succeeded.Status.Mode != "byok" || succeeded.Status.RuntimeModel != "localmodels-byok" {
		t.Fatalf("unexpected apply status payload: %+v", succeeded.Status)
	}
	// An Agent Service that did not declare byok_endpoint rejects the
	// summary's path and endpoint, so they are left out until it does.
	if succeeded.Status.Byok.SupportsVision != nil || succeeded.Status.Byok.Path != "" || succeeded.Status.Byok.Endpoint != "" ||
		succeeded.Status.Byok.BaseURL != "https://api.example.com" {
		t.Fatalf("summary for an Agent Service without byok_endpoint = %+v", succeeded.Status.Byok)
	}
	d.byokEndpoint.Store(true)
	d.modelVision.Store(true)
	if err := d.handleModelSourceCommand(t.Context(), stream, protocol.Command{
		Type: protocol.CommandCapabilityModelSource, CommandID: "cmd-apply", RunnerID: "comp-1", ConnectionEpoch: 1, Payload: applyCmd,
	}); err != nil {
		t.Fatal(err)
	}
	succeeded = wire.CapabilityModelSourceSucceeded{}
	if err := json.Unmarshal(stream.events[len(stream.events)-1].Payload, &succeeded); err != nil {
		t.Fatal(err)
	}
	if succeeded.Status == nil || succeeded.Status.Byok.Path != "/api/paas/v4" || succeeded.Status.Byok.Endpoint != "/chat/completions" {
		t.Fatalf("summary for an Agent Service with byok_endpoint = %+v", succeeded.Status)
	}
	if succeeded.Status.Byok.SupportsVision == nil || *succeeded.Status.Byok.SupportsVision ||
		bytes.Contains(stream.events[len(stream.events)-1].Payload, []byte("sk-secret")) {
		t.Fatal("expected a redacted, explicitly text-only summary")
	}
	stream.events = stream.events[:2]

	// 3. Another actor is rejected with MODEL_SOURCE_FORBIDDEN.
	intruderCmd, _ := json.Marshal(wire.CapabilityModelSource{
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-intruder",
		RunnerID:        "comp-1",
		TenantID:        "tenant-1",
		OwnerActorID:    "other-actor",
		ConnectionEpoch: 1,
		ExpiresAt:       expires.Format(time.RFC3339Nano),
		Type:            wire.TypeExecute,
		Kind:            wire.KindModelSource,
		Action:          "status",
	})
	if err := d.handleModelSourceCommand(t.Context(), stream, protocol.Command{
		Type: protocol.CommandCapabilityModelSource, CommandID: "cmd-intruder", RunnerID: "comp-1", ConnectionEpoch: 1, Payload: intruderCmd,
	}); err != nil {
		t.Fatal(err)
	}
	if len(stream.events) != 3 || stream.events[2].Type != protocol.EventCapabilityModelSourceFailed {
		t.Fatalf("expected failed event for intruder, got %+v", stream.events)
	}
}

func TestHandleModelSourceCommandRejectsMissingOrUnknownByokProtocol(t *testing.T) {
	manager := &fakeModelSourceManager{}
	d := &Daemon{
		computerID:      "comp-1",
		protocolVersion: protocol.Version,
		modelSource:     manager,
		owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
	}
	expires := time.Now().Add(time.Minute).UTC().Truncate(time.Millisecond)

	cases := []struct {
		name     string
		action   string
		mode     string
		protocol string
	}{
		{name: "test empty protocol", action: "test", protocol: ""},
		{name: "test unknown protocol", action: "test", protocol: "gemini"},
		{name: "models empty protocol", action: "models", protocol: ""},
		{name: "models unknown protocol", action: "models", protocol: "gemini"},
		{name: "apply empty protocol", action: "apply", mode: "byok", protocol: ""},
		{name: "apply unknown protocol", action: "apply", mode: "byok", protocol: "gemini"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			stream := &browserEventStream{}
			payload, _ := json.Marshal(wire.CapabilityModelSource{
				ProtocolVersion: protocol.Version,
				CommandID:       "cmd-" + tc.action,
				RunnerID:        "comp-1",
				TenantID:        "tenant-1",
				OwnerActorID:    "owner-1",
				ConnectionEpoch: 1,
				ExpiresAt:       expires.Format(time.RFC3339Nano),
				Type:            wire.TypeExecute,
				Kind:            wire.KindModelSource,
				Action:          tc.action,
				Mode:            tc.mode,
				Byok: &wire.ByokConfigInput{
					BaseURL:  "https://api.example.com",
					ModelID:  "gpt-5.4",
					Protocol: tc.protocol,
				},
			})
			if err := d.handleModelSourceCommand(t.Context(), stream, protocol.Command{
				Type: protocol.CommandCapabilityModelSource, CommandID: "cmd-" + tc.action, RunnerID: "comp-1", ConnectionEpoch: 1, Payload: payload,
			}); err != nil {
				t.Fatal(err)
			}
			if len(stream.events) != 1 || stream.events[0].Type != protocol.EventCapabilityModelSourceFailed {
				t.Fatalf("expected failed event, got %+v", stream.events)
			}
			var failed wire.CapabilityModelSourceFailed
			if err := json.Unmarshal(stream.events[0].Payload, &failed); err != nil {
				t.Fatal(err)
			}
			if failed.Error.Code != "BYOK_INVALID_CONFIG" {
				t.Fatalf("expected BYOK_INVALID_CONFIG, got %q", failed.Error.Code)
			}
		})
	}
	if manager.calls != 0 {
		t.Fatalf("expected invalid protocol commands not to reach localmodels, got %d calls", manager.calls)
	}

	// Switching back to the saved BYOK config omits request.Byok and still succeeds.
	stream := &browserEventStream{}
	reuseCmd, _ := json.Marshal(wire.CapabilityModelSource{
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-apply-saved",
		RunnerID:        "comp-1",
		TenantID:        "tenant-1",
		OwnerActorID:    "owner-1",
		ConnectionEpoch: 1,
		ExpiresAt:       expires.Format(time.RFC3339Nano),
		Type:            wire.TypeExecute,
		Kind:            wire.KindModelSource,
		Action:          "apply",
		Mode:            "byok",
	})
	if err := d.handleModelSourceCommand(t.Context(), stream, protocol.Command{
		Type: protocol.CommandCapabilityModelSource, CommandID: "cmd-apply-saved", RunnerID: "comp-1", ConnectionEpoch: 1, Payload: reuseCmd,
	}); err != nil {
		t.Fatal(err)
	}
	if len(stream.events) != 1 || stream.events[0].Type != protocol.EventCapabilityModelSourceSucceeded || manager.calls != 1 {
		t.Fatalf("expected saved-BYOK apply to succeed once, events=%+v calls=%d", stream.events, manager.calls)
	}
}

func TestHandleModelSourceCommandForwardsByokGatewayFailure(t *testing.T) {
	const gatewayDetail = "cannot record Bifrost process identity ([Errno 1] Operation not permitted: '/bin/ps'); stopped it"
	manager := &fakeModelSourceManager{
		applyErr: &localmodels.ModelSourceError{
			Code:    "BYOK_GATEWAY_FAILED",
			Message: gatewayDetail,
		},
	}
	d := &Daemon{
		computerID:      "comp-1",
		protocolVersion: protocol.Version,
		modelSource:     manager,
		owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
	}
	stream := &browserEventStream{}
	expires := time.Now().Add(time.Minute).UTC().Truncate(time.Millisecond)
	applyCmd, _ := json.Marshal(wire.CapabilityModelSource{
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-apply-gateway-failed",
		RunnerID:        "comp-1",
		TenantID:        "tenant-1",
		OwnerActorID:    "owner-1",
		ConnectionEpoch: 1,
		ExpiresAt:       expires.Format(time.RFC3339Nano),
		Type:            wire.TypeExecute,
		Kind:            wire.KindModelSource,
		Action:          "apply",
		Mode:            "byok",
		Runtime:         "pi",
	})
	if err := d.handleModelSourceCommand(t.Context(), stream, protocol.Command{
		Type: protocol.CommandCapabilityModelSource, CommandID: "cmd-apply-gateway-failed", RunnerID: "comp-1", ConnectionEpoch: 1, Payload: applyCmd,
	}); err != nil {
		t.Fatal(err)
	}
	if len(stream.events) != 1 || stream.events[0].Type != protocol.EventCapabilityModelSourceFailed {
		t.Fatalf("expected failed event, got %+v", stream.events)
	}
	var failed wire.CapabilityModelSourceFailed
	if err := json.Unmarshal(stream.events[0].Payload, &failed); err != nil {
		t.Fatal(err)
	}
	if failed.Error.Code != "BYOK_GATEWAY_FAILED" || failed.Error.Message != gatewayDetail || failed.Error.Retryable {
		t.Fatalf("unexpected failed payload: %+v", failed.Error)
	}
}

func TestHandleModelSourceCommandLogsApplySuccessAndForwardsTargetMismatch(t *testing.T) {
	var logs bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	manager := &fakeModelSourceManager{
		applyStatus: &wire.ModelSourceStatus{
			Mode:         "local",
			Runtime:      "pi",
			RuntimeModel: "localmodels-library/zeta-27b",
		},
	}
	d := &Daemon{
		computerID:      "comp-1",
		protocolVersion: protocol.Version,
		modelSource:     manager,
		owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
	}
	stream := &browserEventStream{}
	expires := time.Now().Add(time.Minute).UTC().Truncate(time.Millisecond)
	applyCmd, _ := json.Marshal(wire.CapabilityModelSource{
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-apply-local",
		RunnerID:        "comp-1",
		TenantID:        "tenant-1",
		OwnerActorID:    "owner-1",
		ConnectionEpoch: 1,
		ExpiresAt:       expires.Format(time.RFC3339Nano),
		Type:            wire.TypeExecute,
		Kind:            wire.KindModelSource,
		Action:          "apply",
		Mode:            "local",
		LocalModelID:    "zeta-27b:IQ3_S",
	})
	if err := d.handleModelSourceCommand(t.Context(), stream, protocol.Command{
		Type: protocol.CommandCapabilityModelSource, CommandID: "cmd-apply-local", RunnerID: "comp-1", ConnectionEpoch: 1, Payload: applyCmd,
	}); err != nil {
		t.Fatal(err)
	}
	if len(stream.events) != 1 || stream.events[0].Type != protocol.EventCapabilityModelSourceSucceeded {
		t.Fatalf("expected succeeded event, got %+v", stream.events)
	}
	logText := logs.String()
	for _, want := range []string{
		`"msg":"model_source.command_succeeded"`,
		`"action":"apply"`,
		`"mode":"local"`,
		`"runtime":"pi"`,
		`"requested_model":"zeta-27b:IQ3_S"`,
		`"resolved_model":"localmodels-library/zeta-27b"`,
	} {
		if !strings.Contains(logText, want) {
			t.Fatalf("apply log missing %s:\n%s", want, logText)
		}
	}

	manager.applyErr = &localmodels.ModelSourceError{
		Code:      "MODEL_SOURCE_FAILED",
		Message:   "The Computer could not switch to the requested local model.",
		Retryable: true,
	}
	if err := d.handleModelSourceCommand(t.Context(), stream, protocol.Command{
		Type: protocol.CommandCapabilityModelSource, CommandID: "cmd-apply-mismatch", RunnerID: "comp-1", ConnectionEpoch: 1, Payload: applyCmd,
	}); err != nil {
		t.Fatal(err)
	}
	if len(stream.events) != 2 || stream.events[1].Type != protocol.EventCapabilityModelSourceFailed {
		t.Fatalf("expected failed event on mismatch, got %+v", stream.events)
	}
	var failed wire.CapabilityModelSourceFailed
	if err := json.Unmarshal(stream.events[1].Payload, &failed); err != nil {
		t.Fatal(err)
	}
	if failed.Error.Code != "MODEL_SOURCE_FAILED" || !failed.Error.Retryable {
		t.Fatalf("unexpected mismatch failed payload: %+v", failed.Error)
	}
}

func TestHandleModelSourceCommandGatesAntigravityRuntimeOnServiceFeature(t *testing.T) {
	manager := &fakeModelSourceManager{
		status: &wire.ModelSourceStatus{
			Mode:         "subscription",
			Runtime:      "antigravity",
			RuntimeModel: "",
			Byok:         wire.ByokSummary{Configured: false, KeySaved: false},
		},
		applyStatus: &wire.ModelSourceStatus{
			Mode:         "subscription",
			Runtime:      "antigravity",
			RuntimeModel: "",
			Byok:         wire.ByokSummary{Configured: false, KeySaved: false},
		},
	}
	d := &Daemon{
		computerID:      "comp-1",
		protocolVersion: protocol.Version,
		modelSource:     manager,
		owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
	}
	expires := time.Now().Add(time.Minute).UTC().Truncate(time.Millisecond)
	statusPayload, _ := json.Marshal(wire.CapabilityModelSource{
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-status-agy",
		RunnerID:        "comp-1",
		TenantID:        "tenant-1",
		OwnerActorID:    "owner-1",
		ConnectionEpoch: 1,
		ExpiresAt:       expires.Format(time.RFC3339Nano),
		Type:            wire.TypeExecute,
		Kind:            wire.KindModelSource,
		Action:          "status",
	})
	applyPayload, _ := json.Marshal(wire.CapabilityModelSource{
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-apply-agy",
		RunnerID:        "comp-1",
		TenantID:        "tenant-1",
		OwnerActorID:    "owner-1",
		ConnectionEpoch: 1,
		ExpiresAt:       expires.Format(time.RFC3339Nano),
		Type:            wire.TypeExecute,
		Kind:            wire.KindModelSource,
		Action:          "apply",
		Mode:            "subscription",
		Runtime:         "antigravity",
	})

	// Without antigravity_model_source, neither status nor apply emits
	// status.runtime "antigravity" (which would make older Agent Services
	// close the connection with 1002); both return MODEL_SOURCE_UNSUPPORTED.
	stream := &browserEventStream{}
	if err := d.handleModelSourceCommand(t.Context(), stream, protocol.Command{
		Type: protocol.CommandCapabilityModelSource, CommandID: "cmd-status-agy", RunnerID: "comp-1", ConnectionEpoch: 1, Payload: statusPayload,
	}); err != nil {
		t.Fatal(err)
	}
	if len(stream.events) != 1 || stream.events[0].Type != protocol.EventCapabilityModelSourceFailed {
		t.Fatalf("status without feature events = %+v, want failed", stream.events)
	}
	var failed wire.CapabilityModelSourceFailed
	if err := json.Unmarshal(stream.events[0].Payload, &failed); err != nil {
		t.Fatal(err)
	}
	if failed.Error.Code != "MODEL_SOURCE_UNSUPPORTED" || failed.Error.Retryable {
		t.Fatalf("status failed error = %+v, want non-retryable MODEL_SOURCE_UNSUPPORTED", failed.Error)
	}

	if err := d.handleModelSourceCommand(t.Context(), stream, protocol.Command{
		Type: protocol.CommandCapabilityModelSource, CommandID: "cmd-apply-agy", RunnerID: "comp-1", ConnectionEpoch: 1, Payload: applyPayload,
	}); err != nil {
		t.Fatal(err)
	}
	if len(stream.events) != 2 || stream.events[1].Type != protocol.EventCapabilityModelSourceFailed || manager.calls != 0 {
		t.Fatalf("apply without feature events = %+v calls=%d, want failed without calling Apply", stream.events, manager.calls)
	}

	// Once welcomed with antigravity_model_source, both status and apply succeed.
	d.antigravityModelSource.Store(true)
	if err := d.handleModelSourceCommand(t.Context(), stream, protocol.Command{
		Type: protocol.CommandCapabilityModelSource, CommandID: "cmd-status-agy", RunnerID: "comp-1", ConnectionEpoch: 1, Payload: statusPayload,
	}); err != nil {
		t.Fatal(err)
	}
	if len(stream.events) != 3 || stream.events[2].Type != protocol.EventCapabilityModelSourceSucceeded {
		t.Fatalf("status with feature events = %+v, want succeeded", stream.events)
	}
	var succeeded wire.CapabilityModelSourceSucceeded
	if err := json.Unmarshal(stream.events[2].Payload, &succeeded); err != nil {
		t.Fatal(err)
	}
	if succeeded.Status == nil || succeeded.Status.Runtime != "antigravity" {
		t.Fatalf("status with feature = %+v, want runtime antigravity", succeeded.Status)
	}

	if err := d.handleModelSourceCommand(t.Context(), stream, protocol.Command{
		Type: protocol.CommandCapabilityModelSource, CommandID: "cmd-apply-agy", RunnerID: "comp-1", ConnectionEpoch: 1, Payload: applyPayload,
	}); err != nil {
		t.Fatal(err)
	}
	if len(stream.events) != 4 || stream.events[3].Type != protocol.EventCapabilityModelSourceSucceeded || manager.calls != 1 {
		t.Fatalf("apply with feature events = %+v calls=%d, want succeeded", stream.events, manager.calls)
	}

	// Disconnect clears the feature flag so a later older Agent Service does
	// not inherit antigravity_model_source from the prior connection.
	d.diagnosticsStream = stream
	d.clearDiagnosticsStream(stream)
	if d.antigravityModelSource.Load() {
		t.Fatal("expected clearDiagnosticsStream to reset antigravityModelSource")
	}
}

func TestModelSourceCapabilityOnlyAtomicValidationAndKeyRotation(t *testing.T) {
	var upstreamCalls int
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls++
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"output":[{"type":"message"}]}`)
	}))
	t.Cleanup(upstream.Close)

	stateDir := t.TempDir()
	ms := localmodels.NewModelSource(localmodels.ModelSourceOptions{
		StateDirectory: stateDir,
		HTTPClient:     upstream.Client(),
	})
	t.Cleanup(ms.Close)

	d := &Daemon{
		computerID:      "comp-1",
		protocolVersion: protocol.Version,
		modelSource:     ms,
		owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
	}
	d.byokEndpoint.Store(true)
	d.directPiModelSource.Store(true)
	d.modelVision.Store(true)

	send := func(t *testing.T, cmd wire.CapabilityModelSource) protocol.Event {
		t.Helper()
		cmd.ProtocolVersion = protocol.Version
		cmd.RunnerID = "comp-1"
		cmd.TenantID = "tenant-1"
		cmd.OwnerActorID = "owner-1"
		cmd.ConnectionEpoch = 1
		cmd.ExpiresAt = time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano)
		cmd.Type = wire.TypeExecute
		cmd.Kind = wire.KindModelSource
		payload, err := json.Marshal(cmd)
		if err != nil {
			t.Fatal(err)
		}
		stream := &browserEventStream{}
		if err := d.handleModelSourceCommand(t.Context(), stream, protocol.Command{
			Type: protocol.CommandCapabilityModelSource, CommandID: cmd.CommandID, RunnerID: "comp-1", ConnectionEpoch: 1, Payload: payload,
		}); err != nil {
			t.Fatal(err)
		}
		if len(stream.events) != 1 {
			t.Fatalf("expected 1 event, got %d", len(stream.events))
		}
		return stream.events[0]
	}

	const keyA = "synthetic-byok-key-alpha-001"
	const keyB = "synthetic-byok-key-bravo-002"
	applyKey := func(cmdID, modelID, key string, vision *bool) wire.CapabilityModelSourceSucceeded {
		ev := send(t, wire.CapabilityModelSource{
			CommandID: cmdID, Action: "apply", Mode: "byok", Runtime: "pi",
			Byok: &wire.ByokConfigInput{
				BaseURL: upstream.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
				ModelID: modelID, APIKey: key, SupportsVision: vision,
			},
		})
		if ev.Type != protocol.EventCapabilityModelSourceSucceeded {
			t.Fatalf("apply %s failed: %s", cmdID, string(ev.Payload))
		}
		var ok wire.CapabilityModelSourceSucceeded
		if err := json.Unmarshal(ev.Payload, &ok); err != nil {
			t.Fatal(err)
		}
		return ok
	}

	// 1. Save BYOK with key A (text-only) and read opaque config_revision.
	appliedA := applyKey("apply-a", "demo-model", keyA, new(false))
	revA := appliedA.Status.Byok.ConfigRevision
	if revA == "" {
		t.Fatalf("expected non-empty config_revision on BYOK apply, got %+v", appliedA.Status.Byok)
	}
	if strings.Contains(revA, keyA) || strings.Contains(string(appliedA.Status.Byok.ConfigRevision), "alpha") {
		t.Fatalf("config_revision leaked key material: %q", revA)
	}

	// 2. Same-revision capability_only toggle succeeds idempotently twice and preserves config_revision.
	capOnlyReq := func(cmdID, modelID, rev string, vision bool) protocol.Event {
		return send(t, wire.CapabilityModelSource{
			CommandID: cmdID, Action: "apply", Mode: "byok", Runtime: "pi",
			CapabilityOnly:         new(true),
			ExpectedConfigRevision: rev,
			Byok: &wire.ByokConfigInput{
				BaseURL: upstream.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
				ModelID: modelID, ReuseSavedKey: new(true), SupportsVision: new(vision),
			},
		})
	}
	for _, id := range []string{"cap-1", "cap-2"} {
		ev := capOnlyReq(id, "demo-model", revA, true)
		if ev.Type != protocol.EventCapabilityModelSourceSucceeded {
			t.Fatalf("%s failed: %s", id, string(ev.Payload))
		}
		var ok wire.CapabilityModelSourceSucceeded
		if err := json.Unmarshal(ev.Payload, &ok); err != nil {
			t.Fatal(err)
		}
		if ok.Status == nil || ok.Status.Byok.SupportsVision == nil || !*ok.Status.Byok.SupportsVision {
			t.Fatalf("%s supports_vision = %+v, want true", id, ok.Status)
		}
		if ok.Status.Byok.ConfigRevision != revA {
			t.Fatalf("%s config_revision changed from %q to %q", id, revA, ok.Status.Byok.ConfigRevision)
		}
	}

	// 3. Rotate API key to key B on identical URL/protocol/model -> config_revision must change,
	//    and stale Tab A capability_only save with revA must be rejected with MODEL_SOURCE_STALE.
	appliedB := applyKey("apply-b", "demo-model", keyB, new(false))
	revB := appliedB.Status.Byok.ConfigRevision
	if revB == "" || revB == revA {
		t.Fatalf("expected new config_revision after key rotation: revA=%q revB=%q", revA, revB)
	}
	staleEv := capOnlyReq("cap-stale-key", "demo-model", revA, true)
	if staleEv.Type != protocol.EventCapabilityModelSourceFailed {
		t.Fatalf("stale key rotation capability_only succeeded: %s", string(staleEv.Payload))
	}
	var staleFailed wire.CapabilityModelSourceFailed
	if err := json.Unmarshal(staleEv.Payload, &staleFailed); err != nil {
		t.Fatal(err)
	}
	if staleFailed.Error.Code != "MODEL_SOURCE_STALE" {
		t.Fatalf("stale key rotation error = %+v, want MODEL_SOURCE_STALE", staleFailed.Error)
	}
	if strings.Contains(string(staleEv.Payload), keyA) || strings.Contains(string(staleEv.Payload), keyB) {
		t.Fatalf("stale error payload leaked key material: %s", string(staleEv.Payload))
	}
	// Key B must remain text-only (supports_vision=false).
	statusEv := send(t, wire.CapabilityModelSource{CommandID: "status-after-stale", Action: "status"})
	var statusOK wire.CapabilityModelSourceSucceeded
	if err := json.Unmarshal(statusEv.Payload, &statusOK); err != nil {
		t.Fatal(err)
	}
	if statusOK.Status.Byok.SupportsVision == nil || *statusOK.Status.Byok.SupportsVision {
		t.Fatalf("key B vision mutated by stale save: %+v", statusOK.Status.Byok)
	}

	// 4. Partial failed BYOK save: byok.json holds model-b while model-source.json overlay still
	//    names localmodels-byok/demo-model -> capability_only for model-b must fail MODEL_SOURCE_STALE.
	credsB, err := localmodels.LoadByokCredentials(stateDir)
	if err != nil || credsB == nil {
		t.Fatalf("load creds: %v", err)
	}
	credsB.ModelID = "model-b"
	if err := localmodels.SaveByokCredentials(stateDir, *credsB); err != nil {
		t.Fatal(err)
	}
	partialRev := localmodels.ByokSummaryFrom(credsB).ConfigRevision
	partialEv := capOnlyReq("cap-partial", "model-b", partialRev, true)
	if partialEv.Type != protocol.EventCapabilityModelSourceFailed {
		t.Fatalf("partial failed save capability_only succeeded: %s", string(partialEv.Payload))
	}
	var partialFailed wire.CapabilityModelSourceFailed
	if err := json.Unmarshal(partialEv.Payload, &partialFailed); err != nil {
		t.Fatal(err)
	}
	if partialFailed.Error.Code != "MODEL_SOURCE_STALE" {
		t.Fatalf("partial failed save error = %+v, want MODEL_SOURCE_STALE", partialFailed.Error)
	}
	if overlay := localmodels.ReadOverlay(stateDir); overlay == nil || overlay.RuntimeModel != "localmodels-byok/demo-model" {
		t.Fatalf("partial mismatch capability_only mutated overlay: %+v", overlay)
	}

	// 5. Concurrent local switch: overlay is now local -> capability_only must fail MODEL_SOURCE_STALE.
	credsB.ModelID = "demo-model"
	if err := localmodels.SaveByokCredentials(stateDir, *credsB); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stateDir, "model-source.json"), []byte(`{"schema":"localmodels.model-source/v1","mode":"local","runtime":"pi","runtime_model":"localmodels-lib-iris/iris","gateway_url":null,"environment":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	localEv := capOnlyReq("cap-concurrent-local", "demo-model", revB, true)
	if localEv.Type != protocol.EventCapabilityModelSourceFailed {
		t.Fatalf("concurrent local switch capability_only succeeded: %s", string(localEv.Payload))
	}
	var localFailed wire.CapabilityModelSourceFailed
	if err := json.Unmarshal(localEv.Payload, &localFailed); err != nil {
		t.Fatal(err)
	}
	if localFailed.Error.Code != "MODEL_SOURCE_STALE" {
		t.Fatalf("concurrent local switch error = %+v, want MODEL_SOURCE_STALE", localFailed.Error)
	}
	if overlay := localmodels.ReadOverlay(stateDir); overlay == nil || overlay.Mode != "local" {
		t.Fatalf("concurrent local overlay was overwritten: %+v", overlay)
	}

	// 5b. Full switch-back (capability_only=false) with reuse_saved_key and stale
	//     expected_config_revision (revA after key rotated to revB) must fail MODEL_SOURCE_STALE
	//     without switching back to BYOK or mutating key B's vision declaration.
	staleSwitchBackEv := send(t, wire.CapabilityModelSource{
		CommandID: "switch-back-stale-rev", Action: "apply", Mode: "byok", Runtime: "pi",
		CapabilityOnly:         new(false),
		ExpectedConfigRevision: revA,
		Byok: &wire.ByokConfigInput{
			BaseURL: upstream.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
			ModelID: "demo-model", ReuseSavedKey: new(true), SupportsVision: new(true),
		},
	})
	if staleSwitchBackEv.Type != protocol.EventCapabilityModelSourceFailed {
		t.Fatalf("stale switch-back succeeded: %s", string(staleSwitchBackEv.Payload))
	}
	var staleSwitchBackFailed wire.CapabilityModelSourceFailed
	if err := json.Unmarshal(staleSwitchBackEv.Payload, &staleSwitchBackFailed); err != nil {
		t.Fatal(err)
	}
	if staleSwitchBackFailed.Error.Code != "MODEL_SOURCE_STALE" {
		t.Fatalf("stale switch-back error = %+v, want MODEL_SOURCE_STALE", staleSwitchBackFailed.Error)
	}
	if overlay := localmodels.ReadOverlay(stateDir); overlay == nil || overlay.Mode != "local" {
		t.Fatalf("stale switch-back mutated overlay: %+v", overlay)
	}
	if credsAfter, err := localmodels.LoadByokCredentials(stateDir); err != nil || credsAfter == nil || localmodels.ByokSummaryFrom(credsAfter).SupportsVision == nil || *localmodels.ByokSummaryFrom(credsAfter).SupportsVision {
		t.Fatalf("stale switch-back mutated saved vision: creds=%+v err=%v", credsAfter, err)
	}

	// 5c. Two-tab keyless-to-keyed switch-back: Tab 1 saved keyless private endpoint,
	//     Tab 2 saves a key on the same origin (text-only), Tab 1 submits stale keyless
	//     vision-enabled switch with reuse_saved_key=false + revKeyless -> rejected
	//     with MODEL_SOURCE_STALE, leaving Tab 2's key and text-only setting intact.
	keylessEv := send(t, wire.CapabilityModelSource{
		CommandID: "apply-keyless", Action: "apply", Mode: "byok", Runtime: "pi",
		Byok: &wire.ByokConfigInput{
			BaseURL: upstream.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
			ModelID: "demo-model", ReuseSavedKey: new(false), SupportsVision: new(false),
		},
	})
	if keylessEv.Type != protocol.EventCapabilityModelSourceSucceeded {
		t.Fatalf("apply-keyless failed: %s", string(keylessEv.Payload))
	}
	var appliedKeyless wire.CapabilityModelSourceSucceeded
	if err := json.Unmarshal(keylessEv.Payload, &appliedKeyless); err != nil {
		t.Fatal(err)
	}
	revKeyless := appliedKeyless.Status.Byok.ConfigRevision
	if revKeyless == "" || appliedKeyless.Status.Byok.KeySaved {
		t.Fatalf("expected keyless config_revision with key_saved=false, got %+v", appliedKeyless.Status.Byok)
	}
	appliedKeyed := applyKey("apply-keyed-after-keyless", "demo-model", keyB, new(false))
	if appliedKeyed.Status.Byok.ConfigRevision == revKeyless || !appliedKeyed.Status.Byok.KeySaved {
		t.Fatalf("expected new revision with key_saved=true after saving key, got %+v", appliedKeyed.Status.Byok)
	}
	staleKeylessEv := send(t, wire.CapabilityModelSource{
		CommandID: "switch-keyless-stale", Action: "apply", Mode: "byok", Runtime: "pi",
		CapabilityOnly:         new(false),
		ExpectedConfigRevision: revKeyless,
		Byok: &wire.ByokConfigInput{
			BaseURL: upstream.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
			ModelID: "demo-model", ReuseSavedKey: new(false), SupportsVision: new(true),
		},
	})
	if staleKeylessEv.Type != protocol.EventCapabilityModelSourceFailed {
		t.Fatalf("stale keyless-to-keyed switch succeeded: %s", string(staleKeylessEv.Payload))
	}
	var staleKeylessFailed wire.CapabilityModelSourceFailed
	if err := json.Unmarshal(staleKeylessEv.Payload, &staleKeylessFailed); err != nil {
		t.Fatal(err)
	}
	if staleKeylessFailed.Error.Code != "MODEL_SOURCE_STALE" {
		t.Fatalf("stale keyless-to-keyed error = %+v, want MODEL_SOURCE_STALE", staleKeylessFailed.Error)
	}
	if credsAfter, err := localmodels.LoadByokCredentials(stateDir); err != nil || credsAfter == nil || !credsAfter.KeySaved || credsAfter.APIKey != keyB || *localmodels.ByokSummaryFrom(credsAfter).SupportsVision {
		t.Fatalf("stale keyless switch mutated keyed credentials: creds=%+v err=%v", credsAfter, err)
	}

	// 5d. Same two-tab keyless-to-keyed switch-back with default text-only
	//     (supports_vision=false, reuse_saved_key=false, expected_config_revision=revKeyless)
	//     must also reject with MODEL_SOURCE_STALE so Tab 2's saved key is never erased.
	staleKeylessTextOnlyEv := send(t, wire.CapabilityModelSource{
		CommandID: "switch-keyless-text-only-stale", Action: "apply", Mode: "byok", Runtime: "pi",
		CapabilityOnly:         new(false),
		ExpectedConfigRevision: revKeyless,
		Byok: &wire.ByokConfigInput{
			BaseURL: upstream.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
			ModelID: "demo-model", ReuseSavedKey: new(false), SupportsVision: new(false),
		},
	})
	if staleKeylessTextOnlyEv.Type != protocol.EventCapabilityModelSourceFailed {
		t.Fatalf("stale keyless text-only switch succeeded: %s", string(staleKeylessTextOnlyEv.Payload))
	}
	var staleTextFailed wire.CapabilityModelSourceFailed
	if err := json.Unmarshal(staleKeylessTextOnlyEv.Payload, &staleTextFailed); err != nil {
		t.Fatal(err)
	}
	if staleTextFailed.Error.Code != "MODEL_SOURCE_STALE" {
		t.Fatalf("stale keyless text-only error = %+v, want MODEL_SOURCE_STALE", staleTextFailed.Error)
	}
	if credsAfter, err := localmodels.LoadByokCredentials(stateDir); err != nil || credsAfter == nil || !credsAfter.KeySaved || credsAfter.APIKey != keyB {
		t.Fatalf("stale keyless text-only switch erased Tab 2 key: creds=%+v err=%v", credsAfter, err)
	}

	// 5e. Explicit reuse_saved_key=false on Test and ListModels must NOT
	//     implicitly reuse Tab 2's saved key against the same private origin.
	var observedAuth []string
	authCheckUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		observedAuth = append(observedAuth, r.Header.Get("Authorization"))
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/v1/models" {
			_, _ = w.Write([]byte(`{"data":[{"id":"demo-model"}]}`))
			return
		}
		_, _ = w.Write([]byte(`{"id":"resp_ok","output":[{"type":"message","content":[{"type":"output_text","text":"ok"}]}]}`))
	}))
	t.Cleanup(authCheckUpstream.Close)
	keyedAuth := send(t, wire.CapabilityModelSource{
		CommandID: "apply-authcheck-keyed", Action: "apply", Mode: "byok", Runtime: "pi",
		Byok: &wire.ByokConfigInput{
			BaseURL: authCheckUpstream.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
			ModelID: "demo-model", APIKey: keyB, SupportsVision: new(false),
		},
	})
	if keyedAuth.Type != protocol.EventCapabilityModelSourceSucceeded {
		t.Fatalf("apply-authcheck-keyed failed: %s", string(keyedAuth.Payload))
	}
	observedAuth = nil
	testNoReuse := send(t, wire.CapabilityModelSource{
		CommandID: "test-no-reuse", Action: "test",
		Byok: &wire.ByokConfigInput{
			BaseURL: authCheckUpstream.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
			ModelID: "demo-model", ReuseSavedKey: new(false),
		},
	})
	if testNoReuse.Type != protocol.EventCapabilityModelSourceSucceeded {
		t.Fatalf("test with reuse_saved_key=false failed: %s", string(testNoReuse.Payload))
	}
	modelsNoReuse := send(t, wire.CapabilityModelSource{
		CommandID: "models-no-reuse", Action: "models",
		Byok: &wire.ByokConfigInput{
			BaseURL: authCheckUpstream.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
			ReuseSavedKey: new(false),
		},
	})
	if modelsNoReuse.Type != protocol.EventCapabilityModelSourceSucceeded {
		t.Fatalf("models with reuse_saved_key=false failed: %s", string(modelsNoReuse.Payload))
	}
	if len(observedAuth) < 2 {
		t.Fatalf("expected at least 2 anonymous probes, got %d", len(observedAuth))
	}
	for i, hdr := range observedAuth {
		if hdr != "" {
			t.Fatalf("probe[%d] with reuse_saved_key=false leaked saved Authorization header: %q", i, hdr)
		}
	}

	// 5f. Removing byok.json between Status and Apply while expected_config_revision
	//     is set must reject with MODEL_SOURCE_STALE without recreating byok.json;
	//     omitting expected_config_revision when byok.json is absent still succeeds.
	if err := os.Remove(filepath.Join(stateDir, "byok.json")); err != nil {
		t.Fatalf("remove byok.json: %v", err)
	}
	missingRevEv := send(t, wire.CapabilityModelSource{
		CommandID: "apply-missing-byok-with-rev", Action: "apply", Mode: "byok", Runtime: "pi",
		CapabilityOnly:         new(false),
		ExpectedConfigRevision: revKeyless,
		Byok: &wire.ByokConfigInput{
			BaseURL: authCheckUpstream.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
			ModelID: "demo-model", ReuseSavedKey: new(false), SupportsVision: new(false),
		},
	})
	if missingRevEv.Type != protocol.EventCapabilityModelSourceFailed {
		t.Fatalf("apply with stale expected_config_revision after byok.json removal succeeded: %s", string(missingRevEv.Payload))
	}
	var missingRevFailed wire.CapabilityModelSourceFailed
	if err := json.Unmarshal(missingRevEv.Payload, &missingRevFailed); err != nil {
		t.Fatal(err)
	}
	if missingRevFailed.Error.Code != "MODEL_SOURCE_STALE" {
		t.Fatalf("missing byok.json expected_config_revision error = %+v, want MODEL_SOURCE_STALE", missingRevFailed.Error)
	}
	if _, statErr := os.Stat(filepath.Join(stateDir, "byok.json")); !os.IsNotExist(statErr) {
		t.Fatalf("stale apply recreated removed byok.json: statErr=%v", statErr)
	}
	freshWithoutRevEv := send(t, wire.CapabilityModelSource{
		CommandID: "apply-missing-byok-no-rev", Action: "apply", Mode: "byok", Runtime: "pi",
		Byok: &wire.ByokConfigInput{
			BaseURL: authCheckUpstream.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
			ModelID: "demo-model", ReuseSavedKey: new(false), SupportsVision: new(false),
		},
	})
	if freshWithoutRevEv.Type != protocol.EventCapabilityModelSourceSucceeded {
		t.Fatalf("fresh keyless apply omitting expected_config_revision failed: %s", string(freshWithoutRevEv.Payload))
	}

	// 6. 2x2 compat: without model_vision, status strips config_revision and apply rejects capability_only.
	d.modelVision.Store(false)
	legacyStatusEv := send(t, wire.CapabilityModelSource{CommandID: "status-no-vision", Action: "status"})
	if strings.Contains(string(legacyStatusEv.Payload), "config_revision") || strings.Contains(string(legacyStatusEv.Payload), "supports_vision") {
		t.Fatalf("legacy status leaked model_vision fields: %s", string(legacyStatusEv.Payload))
	}
	legacyCapEv := capOnlyReq("cap-no-vision", "demo-model", revB, true)
	if legacyCapEv.Type != protocol.EventCapabilityModelSourceFailed {
		t.Fatalf("legacy apply accepted capability_only: %s", string(legacyCapEv.Payload))
	}
}

func TestModelSourceAppliedRevisionAndUnconfiguredTokenAtomicity(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/responses" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"output":[{"type":"message"}]}`)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(upstream.Close)

	stateDir := t.TempDir()
	ms := localmodels.NewModelSource(localmodels.ModelSourceOptions{
		StateDirectory: stateDir,
		HTTPClient:     upstream.Client(),
	})
	t.Cleanup(ms.Close)

	d := &Daemon{
		computerID:      "comp-1",
		protocolVersion: protocol.Version,
		modelSource:     ms,
		owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
	}
	d.byokEndpoint.Store(true)
	d.directPiModelSource.Store(true)
	d.modelVision.Store(true)

	send := func(t *testing.T, cmd wire.CapabilityModelSource) protocol.Event {
		t.Helper()
		cmd.ProtocolVersion = protocol.Version
		cmd.RunnerID = "comp-1"
		cmd.TenantID = "tenant-1"
		cmd.OwnerActorID = "owner-1"
		cmd.ConnectionEpoch = 1
		cmd.ExpiresAt = time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano)
		cmd.Type = wire.TypeExecute
		cmd.Kind = wire.KindModelSource
		payload, err := json.Marshal(cmd)
		if err != nil {
			t.Fatal(err)
		}
		stream := &browserEventStream{}
		if err := d.handleModelSourceCommand(t.Context(), stream, protocol.Command{
			Type: protocol.CommandCapabilityModelSource, CommandID: cmd.CommandID, RunnerID: "comp-1", ConnectionEpoch: 1, Payload: payload,
		}); err != nil {
			t.Fatal(err)
		}
		if len(stream.events) != 1 {
			t.Fatalf("%s emitted %d events, want 1", cmd.CommandID, len(stream.events))
		}
		return stream.events[0]
	}

	// 1. Cleanly absent byok.json reports config_revision="unconfigured".
	initEv := send(t, wire.CapabilityModelSource{CommandID: "status-unconfigured", Action: "status"})
	if initEv.Type != protocol.EventCapabilityModelSourceSucceeded {
		t.Fatalf("initial status failed: %s", string(initEv.Payload))
	}
	var initRes wire.CapabilityModelSourceSucceeded
	if err := json.Unmarshal(initEv.Payload, &initRes); err != nil {
		t.Fatal(err)
	}
	if initRes.Status.Byok.ConfigRevision != "unconfigured" {
		t.Fatalf("cleanly absent byok.json config_revision = %q, want %q", initRes.Status.Byok.ConfigRevision, "unconfigured")
	}

	// 2. Corrupt byok.json reports empty config_revision and rejects "unconfigured" apply.
	byokPath := filepath.Join(stateDir, "byok.json")
	if err := os.WriteFile(byokPath, []byte("{corrupt"), 0o600); err != nil {
		t.Fatal(err)
	}
	corruptEv := send(t, wire.CapabilityModelSource{CommandID: "status-corrupt", Action: "status"})
	var corruptRes wire.CapabilityModelSourceSucceeded
	if err := json.Unmarshal(corruptEv.Payload, &corruptRes); err != nil {
		t.Fatal(err)
	}
	if corruptRes.Status.Byok.ConfigRevision != "" {
		t.Fatalf("corrupt byok.json config_revision = %q, want empty", corruptRes.Status.Byok.ConfigRevision)
	}
	corruptApplyEv := send(t, wire.CapabilityModelSource{
		CommandID: "apply-corrupt-unconfigured", Action: "apply", Mode: "byok", Runtime: "pi",
		CapabilityOnly:         new(false),
		ExpectedConfigRevision: "unconfigured",
		Byok: &wire.ByokConfigInput{
			BaseURL: upstream.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
			ModelID: "demo-model", ReuseSavedKey: new(false), SupportsVision: new(false),
		},
	})
	if corruptApplyEv.Type != protocol.EventCapabilityModelSourceFailed || !strings.Contains(string(corruptApplyEv.Payload), "MODEL_SOURCE_STALE") {
		t.Fatalf("corrupt byok.json accepted unconfigured expected_config_revision: %s", string(corruptApplyEv.Payload))
	}
	if err := os.Remove(byokPath); err != nil {
		t.Fatal(err)
	}

	// 3. First-time keyless apply with expected_config_revision="unconfigured" succeeds
	//    when byok.json is absent, then Tab B saves keyB, and Tab A's stale "unconfigured"
	//    keyless apply is atomically rejected without erasing keyB.
	firstKeylessEv := send(t, wire.CapabilityModelSource{
		CommandID: "apply-first-unconfigured", Action: "apply", Mode: "byok", Runtime: "pi",
		CapabilityOnly:         new(false),
		ExpectedConfigRevision: "unconfigured",
		Byok: &wire.ByokConfigInput{
			BaseURL: upstream.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
			ModelID: "demo-model", ReuseSavedKey: new(false), SupportsVision: new(false),
		},
	})
	if firstKeylessEv.Type != protocol.EventCapabilityModelSourceSucceeded {
		t.Fatalf("first-time unconfigured keyless apply failed: %s", string(firstKeylessEv.Payload))
	}
	const keyB = "sk-tab-b-saved-key"
	tabBEv := send(t, wire.CapabilityModelSource{
		CommandID: "apply-tab-b-keyed", Action: "apply", Mode: "byok", Runtime: "pi",
		Byok: &wire.ByokConfigInput{
			BaseURL: upstream.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
			APIKey: keyB, ModelID: "demo-model", SupportsVision: new(true),
		},
	})
	if tabBEv.Type != protocol.EventCapabilityModelSourceSucceeded {
		t.Fatalf("tab B keyed apply failed: %s", string(tabBEv.Payload))
	}
	var tabBRes wire.CapabilityModelSourceSucceeded
	if err := json.Unmarshal(tabBEv.Payload, &tabBRes); err != nil {
		t.Fatal(err)
	}
	revB := tabBRes.Status.Byok.ConfigRevision

	tabAStaleEv := send(t, wire.CapabilityModelSource{
		CommandID: "apply-tab-a-stale-unconfigured", Action: "apply", Mode: "byok", Runtime: "pi",
		CapabilityOnly:         new(false),
		ExpectedConfigRevision: "unconfigured",
		Byok: &wire.ByokConfigInput{
			BaseURL: upstream.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
			ModelID: "demo-model", ReuseSavedKey: new(false), SupportsVision: new(false),
		},
	})
	if tabAStaleEv.Type != protocol.EventCapabilityModelSourceFailed || !strings.Contains(string(tabAStaleEv.Payload), "MODEL_SOURCE_STALE") {
		t.Fatalf("stale unconfigured keyless apply after Tab B saved succeeded: %s", string(tabAStaleEv.Payload))
	}
	if credsAfter, err := localmodels.LoadByokCredentials(stateDir); err != nil || credsAfter == nil || !credsAfter.KeySaved || credsAfter.APIKey != keyB {
		t.Fatalf("stale unconfigured apply corrupted Tab B credentials: creds=%+v err=%v", credsAfter, err)
	}

	// 4. Atomic "applied:" revision check under m.mu.Lock():
	//    matching appliedRevTrue succeeds while live vision is true; after a
	//    concurrent capability-only opt-out (vision -> false), replaying
	//    appliedRevTrue fails MODEL_SOURCE_STALE and preserves vision=false.
	appliedSum := sha256.Sum256([]byte(revB + "\x00vision=true"))
	appliedRevTrue := "applied:" + hex.EncodeToString(appliedSum[:])
	confirmMatchEv := send(t, wire.CapabilityModelSource{
		CommandID: "apply-applied-rev-match", Action: "apply", Mode: "byok", Runtime: "pi",
		CapabilityOnly:         new(false),
		ExpectedConfigRevision: appliedRevTrue,
		Byok: &wire.ByokConfigInput{
			BaseURL: upstream.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
			ReuseSavedKey: new(true), ModelID: "demo-model", SupportsVision: new(true),
		},
	})
	if confirmMatchEv.Type != protocol.EventCapabilityModelSourceSucceeded {
		t.Fatalf("matching applied: expected_config_revision failed: %s", string(confirmMatchEv.Payload))
	}
	optOutEv := send(t, wire.CapabilityModelSource{
		CommandID: "cap-opt-out-vision", Action: "apply", Mode: "byok", Runtime: "pi",
		CapabilityOnly:         new(true),
		ExpectedConfigRevision: revB,
		Byok: &wire.ByokConfigInput{
			BaseURL: upstream.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
			ReuseSavedKey: new(true), ModelID: "demo-model", SupportsVision: new(false),
		},
	})
	if optOutEv.Type != protocol.EventCapabilityModelSourceSucceeded {
		t.Fatalf("capability-only vision opt-out failed: %s", string(optOutEv.Payload))
	}
	confirmStaleEv := send(t, wire.CapabilityModelSource{
		CommandID: "apply-applied-rev-stale-after-optout", Action: "apply", Mode: "byok", Runtime: "pi",
		CapabilityOnly:         new(false),
		ExpectedConfigRevision: appliedRevTrue,
		Byok: &wire.ByokConfigInput{
			BaseURL: upstream.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
			ReuseSavedKey: new(true), ModelID: "demo-model", SupportsVision: new(true),
		},
	})
	if confirmStaleEv.Type != protocol.EventCapabilityModelSourceFailed || !strings.Contains(string(confirmStaleEv.Payload), "MODEL_SOURCE_STALE") {
		t.Fatalf("stale applied: retry after concurrent vision opt-out succeeded: %s", string(confirmStaleEv.Payload))
	}
	if credsAfter, err := localmodels.LoadByokCredentials(stateDir); err != nil || credsAfter == nil || *localmodels.ByokSummaryFrom(credsAfter).SupportsVision {
		t.Fatalf("stale applied: retry flipped vision back on: creds=%+v err=%v", credsAfter, err)
	}
}

func TestModelSourceCrossOriginKeylessExpectedRevision(t *testing.T) {
	newUpstream := func() *httptest.Server {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/responses" {
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"output":[{"type":"message"}]}`)
				return
			}
			w.WriteHeader(http.StatusNotFound)
		}))
		t.Cleanup(s.Close)
		return s
	}
	upstreamA := newUpstream()
	upstreamB := newUpstream()
	upstreamC := newUpstream()

	stateDir := t.TempDir()
	ms := localmodels.NewModelSource(localmodels.ModelSourceOptions{
		StateDirectory: stateDir,
		HTTPClient:     upstreamA.Client(),
	})
	t.Cleanup(ms.Close)

	d := &Daemon{
		computerID:      "comp-1",
		protocolVersion: protocol.Version,
		modelSource:     ms,
		owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
	}
	d.byokEndpoint.Store(true)
	d.directPiModelSource.Store(true)
	d.modelVision.Store(true)

	send := func(t *testing.T, cmd wire.CapabilityModelSource) protocol.Event {
		t.Helper()
		cmd.ProtocolVersion = protocol.Version
		cmd.RunnerID = "comp-1"
		cmd.TenantID = "tenant-1"
		cmd.OwnerActorID = "owner-1"
		cmd.ConnectionEpoch = 1
		cmd.ExpiresAt = time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano)
		cmd.Type = wire.TypeExecute
		cmd.Kind = wire.KindModelSource
		payload, err := json.Marshal(cmd)
		if err != nil {
			t.Fatal(err)
		}
		stream := &browserEventStream{}
		if err := d.handleModelSourceCommand(t.Context(), stream, protocol.Command{
			Type: protocol.CommandCapabilityModelSource, CommandID: cmd.CommandID, RunnerID: "comp-1", ConnectionEpoch: 1, Payload: payload,
		}); err != nil {
			t.Fatal(err)
		}
		if len(stream.events) != 1 {
			t.Fatalf("%s emitted %d events, want 1", cmd.CommandID, len(stream.events))
		}
		return stream.events[0]
	}

	// 1. Seed saved endpoint A (revA).
	saveAEv := send(t, wire.CapabilityModelSource{
		CommandID: "save-origin-a", Action: "apply", Mode: "byok", Runtime: "pi",
		Byok: &wire.ByokConfigInput{
			BaseURL: upstreamA.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
			APIKey: "sk-origin-a", ModelID: "model-a", SupportsVision: new(false),
		},
	})
	if saveAEv.Type != protocol.EventCapabilityModelSourceSucceeded {
		t.Fatalf("save origin A failed: %s", string(saveAEv.Payload))
	}
	var resA wire.CapabilityModelSourceSucceeded
	if err := json.Unmarshal(saveAEv.Payload, &resA); err != nil {
		t.Fatal(err)
	}
	revA := resA.Status.Byok.ConfigRevision

	// 2. Tab 2 concurrently saves keyed config for private origin B (keyB, revB).
	const keyB = "sk-origin-b-concurrent"
	saveBEv := send(t, wire.CapabilityModelSource{
		CommandID: "save-origin-b-keyed", Action: "apply", Mode: "byok", Runtime: "pi",
		Byok: &wire.ByokConfigInput{
			BaseURL: upstreamB.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
			APIKey: keyB, ModelID: "model-b", SupportsVision: new(false),
		},
	})
	if saveBEv.Type != protocol.EventCapabilityModelSourceSucceeded {
		t.Fatalf("save origin B failed: %s", string(saveBEv.Payload))
	}
	var resB wire.CapabilityModelSourceSucceeded
	if err := json.Unmarshal(saveBEv.Payload, &resB); err != nil {
		t.Fatal(err)
	}
	revB := resB.Status.Byok.ConfigRevision

	// 3. Stale Tab 1 switches cross-origin to private origin B keyless with revA ->
	//    must fail MODEL_SOURCE_STALE and preserve Tab 2's saved key for B.
	staleCrossEv := send(t, wire.CapabilityModelSource{
		CommandID: "stale-cross-origin-keyless", Action: "apply", Mode: "byok", Runtime: "pi",
		CapabilityOnly:         new(false),
		ExpectedConfigRevision: revA,
		Byok: &wire.ByokConfigInput{
			BaseURL: upstreamB.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
			ReuseSavedKey: new(false), ModelID: "model-b", SupportsVision: new(false),
		},
	})
	if staleCrossEv.Type != protocol.EventCapabilityModelSourceFailed || !strings.Contains(string(staleCrossEv.Payload), "MODEL_SOURCE_STALE") {
		t.Fatalf("stale cross-origin keyless apply succeeded: %s", string(staleCrossEv.Payload))
	}
	if credsAfter, err := localmodels.LoadByokCredentials(stateDir); err != nil || credsAfter == nil || !credsAfter.KeySaved || credsAfter.APIKey != keyB || credsAfter.BaseURL != upstreamB.URL {
		t.Fatalf("stale cross-origin apply corrupted origin B credentials: creds=%+v err=%v", credsAfter, err)
	}

	// 4. Control: single-tab cross-origin keyless switch to private origin C
	//    with matching revB succeeds cleanly.
	matchCrossEv := send(t, wire.CapabilityModelSource{
		CommandID: "matching-cross-origin-keyless", Action: "apply", Mode: "byok", Runtime: "pi",
		CapabilityOnly:         new(false),
		ExpectedConfigRevision: revB,
		Byok: &wire.ByokConfigInput{
			BaseURL: upstreamC.URL, Path: "/v1", Endpoint: "/responses", Protocol: "openai-responses",
			ReuseSavedKey: new(false), ModelID: "model-c", SupportsVision: new(false),
		},
	})
	if matchCrossEv.Type != protocol.EventCapabilityModelSourceSucceeded {
		t.Fatalf("matching cross-origin keyless apply failed: %s", string(matchCrossEv.Payload))
	}
	if credsAfter, err := localmodels.LoadByokCredentials(stateDir); err != nil || credsAfter == nil || credsAfter.KeySaved || credsAfter.BaseURL != upstreamC.URL {
		t.Fatalf("matching cross-origin keyless apply did not persist origin C: creds=%+v err=%v", credsAfter, err)
	}
}
