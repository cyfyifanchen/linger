package daemon

import (
	"context"
	"encoding/json"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type fakeBenchLocalModels struct {
	fakeLocalModels
	supported      bool
	startResult    localmodels.BenchStartResult
	cancelResult   localmodels.BenchCancelResult
	statusResult   wire.LocalModelBenchStatus
	historyResult  wire.LocalModelBenchHistory
	cancelledAll   bool
	lastStartReq   localmodels.BenchStartRequest
	lastAfterSeq   uint64
	lastCancelRun  string
	lastCancelMod  string
	lastHistoryMod string
}

func (f *fakeBenchLocalModels) SupportsBenchmark() bool { return f.supported }
func (f *fakeBenchLocalModels) StartBenchmark(_ context.Context, req localmodels.BenchStartRequest) localmodels.BenchStartResult {
	f.lastStartReq = req
	return f.startResult
}
func (f *fakeBenchLocalModels) CancelBenchmark(modelID, runID string) localmodels.BenchCancelResult {
	f.lastCancelMod = modelID
	f.lastCancelRun = runID
	return f.cancelResult
}
func (f *fakeBenchLocalModels) CancelAllBenchmarks() { f.cancelledAll = true }
func (f *fakeBenchLocalModels) BenchmarkStatus(_ string, afterSeq uint64) (wire.LocalModelBenchStatus, error) {
	f.lastAfterSeq = afterSeq
	return f.statusResult, nil
}
func (f *fakeBenchLocalModels) BenchmarkHistory(modelID string) (wire.LocalModelBenchHistory, error) {
	f.lastHistoryMod = modelID
	return f.historyResult, nil
}

func TestPublishLocalModelsGatesBenchmarkSupportedAndEvents(t *testing.T) {
	supported := true
	snap := wire.LocalModelsSnapshot{
		Available:          true,
		ObservedAt:         time.Now().UTC().Format(time.RFC3339Nano),
		Pools:              []wire.LocalModelPool{},
		Models:             []wire.LocalModel{},
		BenchmarkSupported: &supported,
	}
	record := wire.LocalModelBenchEventRecord{
		Seq:        1,
		RunID:      "run-1",
		ModelID:    "qwen3:4b",
		EventType:  "start",
		ObservedAt: time.Now().UTC().Format(time.RFC3339Nano),
		Event:      json.RawMessage(`{"schema":"localmodels.bench-event/v1","type":"start"}`),
	}

	t.Run("strips benchmark_supported and suppresses events when service feature absent", func(t *testing.T) {
		stream := &browserEventStream{}
		d := &Daemon{computerID: "comp-1", protocolVersion: protocol.Version, localModelsStream: stream}
		d.setLocalModelsBenchStream(stream, 4, false)

		d.PublishLocalModels(snap)
		d.PublishLocalModelsBenchEvent(record)

		events := stream.events
		if len(events) != 1 {
			t.Fatalf("expected 1 sent event (snapshot only), got %d", len(events))
		}
		var frame wire.RunnerLocalModels
		if err := json.Unmarshal(events[0].Payload, &frame); err != nil {
			t.Fatal(err)
		}
		if frame.LocalModels.BenchmarkSupported != nil {
			t.Fatal("expected benchmark_supported stripped when service feature absent")
		}
	})

	t.Run("preserves benchmark_supported and emits events when service feature advertised", func(t *testing.T) {
		stream := &browserEventStream{}
		d := &Daemon{computerID: "comp-1", protocolVersion: protocol.Version, localModelsStream: stream}
		d.setLocalModelsBenchStream(stream, 4, true)

		d.PublishLocalModels(snap)
		d.PublishLocalModelsBenchEvent(record)

		events := stream.events
		if len(events) != 2 {
			t.Fatalf("expected 2 sent events (snapshot + bench event), got %d", len(events))
		}
		var snapFrame wire.RunnerLocalModels
		if err := json.Unmarshal(events[0].Payload, &snapFrame); err != nil {
			t.Fatal(err)
		}
		if snapFrame.LocalModels.BenchmarkSupported == nil || !*snapFrame.LocalModels.BenchmarkSupported {
			t.Fatal("expected benchmark_supported=true preserved when feature advertised")
		}
		var benchFrame wire.RunnerLocalModelsBenchEvent
		if err := json.Unmarshal(events[1].Payload, &benchFrame); err != nil {
			t.Fatal(err)
		}
		if benchFrame.Type != wire.TypeRunnerLocalModelsBenchEvent || benchFrame.RunID != "run-1" || benchFrame.Seq != 1 || benchFrame.ConnectionEpoch != 4 {
			t.Fatalf("unexpected bench event frame: %+v", benchFrame)
		}
	})
}

func TestHandleLocalModelsBenchCommands(t *testing.T) {
	decodeTok := 55.2
	fake := &fakeBenchLocalModels{
		supported:   true,
		startResult: localmodels.BenchStartResult{RunID: "run-99"},
		cancelResult: localmodels.BenchCancelResult{
			Cancelled: true,
			RunID:     "run-99",
		},
		statusResult: wire.LocalModelBenchStatus{
			Active:  true,
			ModelID: "qwen3:4b",
			RunID:   "run-99",
			LastSeq: 3,
			Events:  []wire.LocalModelBenchEventRecord{},
		},
		historyResult: wire.LocalModelBenchHistory{
			ModelID: "qwen3:4b",
			Entries: []wire.LocalModelBenchHistoryEntry{
				{
					DecodeTokS:            &decodeTok,
					DeployedContextTokens: 16384,
					Engine:                "polystrata",
					EngineVersion:         "0.5.0",
					Timestamp:             "2026-12-19T00:00:00Z",
					Validity:              "valid",
					Confidence:            "high",
				},
			},
		},
	}
	d := &Daemon{
		computerID:      "comp-1",
		protocolVersion: protocol.Version,
		owners:          []ComputerOwner{{TenantID: "t1", OwnerActorID: "u1"}},
		localModels:     fake,
	}
	stream := &browserEventStream{}
	d.setLocalModelsBenchStream(stream, 2, true)
	expires := time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano)

	sendCmd := func(req wire.CapabilityLocalModelsBenchExecute) wire.CapabilityLocalModelsBenchExecuted {
		t.Helper()
		payload, err := json.Marshal(req)
		if err != nil {
			t.Fatal(err)
		}
		before := len(stream.events)
		if err := d.handleLocalModelsBenchCommand(t.Context(), stream, protocol.Command{
			Type:            protocol.CommandCapabilityLocalModelsBench,
			ProtocolVersion: protocol.Version,
			CommandID:       req.CommandID,
			RunnerID:        "comp-1",
			ConnectionEpoch: req.ConnectionEpoch,
			Payload:         payload,
		}); err != nil {
			t.Fatal(err)
		}
		events := stream.events
		if len(events) != before+1 {
			t.Fatalf("expected reply event, got %d total", len(events))
		}
		var reply wire.CapabilityLocalModelsBenchExecuted
		if err := json.Unmarshal(events[len(events)-1].Payload, &reply); err != nil {
			t.Fatal(err)
		}
		return reply
	}

	// Start
	startReply := sendCmd(wire.CapabilityLocalModelsBenchExecute{
		ProtocolVersion: "2", CommandID: "cmd-start", RunnerID: "comp-1",
		TenantID: "t1", OwnerActorID: "u1", ConnectionEpoch: 2, ExpiresAt: expires,
		Type: "execute", Kind: "local_models_bench", Action: "start",
		ModelID: "qwen3:4b", Tests: []string{"throughput", "accuracy"}, Preset: "quick",
	})
	if startReply.Outcome != "accepted" || startReply.RunID != "run-99" {
		t.Fatalf("unexpected start reply: %+v", startReply)
	}

	// Status with after_seq
	after := uint64(2)
	statusReply := sendCmd(wire.CapabilityLocalModelsBenchExecute{
		ProtocolVersion: "2", CommandID: "cmd-status", RunnerID: "comp-1",
		TenantID: "t1", OwnerActorID: "u1", ConnectionEpoch: 2, ExpiresAt: expires,
		Type: "execute", Kind: "local_models_bench", Action: "status",
		ModelID: "qwen3:4b", AfterSeq: &after,
	})
	if statusReply.Outcome != "succeeded" || statusReply.Status == nil || !statusReply.Status.Active || fake.lastAfterSeq != 2 {
		t.Fatalf("unexpected status reply: %+v (lastAfterSeq=%d)", statusReply, fake.lastAfterSeq)
	}

	// History
	histReply := sendCmd(wire.CapabilityLocalModelsBenchExecute{
		ProtocolVersion: "2", CommandID: "cmd-hist", RunnerID: "comp-1",
		TenantID: "t1", OwnerActorID: "u1", ConnectionEpoch: 2, ExpiresAt: expires,
		Type: "execute", Kind: "local_models_bench", Action: "history",
		ModelID: "qwen3:4b",
	})
	if histReply.Outcome != "succeeded" || histReply.History == nil || len(histReply.History.Entries) != 1 {
		t.Fatalf("unexpected history reply: %+v", histReply)
	}

	// Cancel
	cancelReply := sendCmd(wire.CapabilityLocalModelsBenchExecute{
		ProtocolVersion: "2", CommandID: "cmd-cancel", RunnerID: "comp-1",
		TenantID: "t1", OwnerActorID: "u1", ConnectionEpoch: 2, ExpiresAt: expires,
		Type: "execute", Kind: "local_models_bench", Action: "cancel",
		ModelID: "qwen3:4b", RunID: "run-99",
	})
	if cancelReply.Outcome != "succeeded" || cancelReply.Cancelled == nil || !*cancelReply.Cancelled {
		t.Fatalf("unexpected cancel reply: %+v", cancelReply)
	}

	// Drain cancels active benchmarks.
	d.Drain()
	if !fake.cancelledAll {
		t.Fatal("expected Drain to invoke CancelAllBenchmarks")
	}
}

func TestHandleLocalModelsBenchCommandRejectsUnauthorizedOrUnwelcomed(t *testing.T) {
	expires := time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano)
	cases := []struct {
		name            string
		featureWelcomed bool
		req             wire.CapabilityLocalModelsBenchExecute
		wantCode        string
	}{
		{
			name:            "wrong runner_id",
			featureWelcomed: true,
			req: wire.CapabilityLocalModelsBenchExecute{
				ProtocolVersion: "2", CommandID: "cmd-wrong-runner", RunnerID: "other-comp",
				TenantID: "t1", OwnerActorID: "u1", ConnectionEpoch: 2, ExpiresAt: expires,
				Type: "execute", Kind: "local_models_bench", Action: "start",
				ModelID: "qwen3:4b", Tests: []string{"throughput"}, Preset: "quick",
			},
			wantCode: "INVALID_ARGUMENT",
		},
		{
			name:            "wrong tenant_id",
			featureWelcomed: true,
			req: wire.CapabilityLocalModelsBenchExecute{
				ProtocolVersion: "2", CommandID: "cmd-wrong-tenant", RunnerID: "comp-1",
				TenantID: "other-tenant", OwnerActorID: "u1", ConnectionEpoch: 2, ExpiresAt: expires,
				Type: "execute", Kind: "local_models_bench", Action: "status",
				ModelID: "qwen3:4b",
			},
			wantCode: "INVALID_ARGUMENT",
		},
		{
			name:            "wrong owner_actor_id",
			featureWelcomed: true,
			req: wire.CapabilityLocalModelsBenchExecute{
				ProtocolVersion: "2", CommandID: "cmd-wrong-owner", RunnerID: "comp-1",
				TenantID: "t1", OwnerActorID: "other-user", ConnectionEpoch: 2, ExpiresAt: expires,
				Type: "execute", Kind: "local_models_bench", Action: "history",
				ModelID: "qwen3:4b",
			},
			wantCode: "INVALID_ARGUMENT",
		},
		{
			name:            "service feature not welcomed",
			featureWelcomed: false,
			req: wire.CapabilityLocalModelsBenchExecute{
				ProtocolVersion: "2", CommandID: "cmd-unwelcomed", RunnerID: "comp-1",
				TenantID: "t1", OwnerActorID: "u1", ConnectionEpoch: 2, ExpiresAt: expires,
				Type: "execute", Kind: "local_models_bench", Action: "start",
				ModelID: "qwen3:4b", Tests: []string{"throughput"}, Preset: "quick",
			},
			wantCode: localmodels.CodeBenchUnsupported,
		},
		{
			name:            "command arrived on non-welcomed stream",
			featureWelcomed: true,
			req: wire.CapabilityLocalModelsBenchExecute{
				ProtocolVersion: "2", CommandID: "cmd-stale-stream", RunnerID: "comp-1",
				TenantID: "t1", OwnerActorID: "u1", ConnectionEpoch: 2, ExpiresAt: expires,
				Type: "execute", Kind: "local_models_bench", Action: "start",
				ModelID: "qwen3:4b", Tests: []string{"throughput"}, Preset: "quick",
			},
			wantCode: localmodels.CodeBenchUnsupported,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeBenchLocalModels{
				supported:   true,
				startResult: localmodels.BenchStartResult{RunID: "should-not-run"},
			}
			d := &Daemon{
				computerID:      "comp-1",
				protocolVersion: protocol.Version,
				owners:          []ComputerOwner{{TenantID: "t1", OwnerActorID: "u1"}},
				localModels:     fake,
			}
			stream := &browserEventStream{}
			if tc.name == "command arrived on non-welcomed stream" {
				d.setLocalModelsBenchStream(&browserEventStream{}, 2, true)
			} else {
				d.setLocalModelsBenchStream(stream, 2, tc.featureWelcomed)
			}

			payload, err := json.Marshal(tc.req)
			if err != nil {
				t.Fatal(err)
			}
			if err := d.handleLocalModelsBenchCommand(t.Context(), stream, protocol.Command{
				Type:            protocol.CommandCapabilityLocalModelsBench,
				ProtocolVersion: protocol.Version,
				CommandID:       tc.req.CommandID,
				RunnerID:        tc.req.RunnerID,
				ConnectionEpoch: tc.req.ConnectionEpoch,
				Payload:         payload,
			}); err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if len(stream.events) != 1 {
				t.Fatalf("expected 1 refusal reply event, got %d", len(stream.events))
			}
			var reply wire.CapabilityLocalModelsBenchExecuted
			if err := json.Unmarshal(stream.events[0].Payload, &reply); err != nil {
				t.Fatal(err)
			}
			if reply.Outcome != "refused" || reply.Refusal == nil || reply.Refusal.Code != tc.wantCode {
				t.Fatalf("unexpected reply = %+v, want refused with code %s", reply, tc.wantCode)
			}
			if fake.lastStartReq.ModelID != "" || fake.lastHistoryMod != "" || fake.lastCancelMod != "" {
				t.Fatalf("benchLib must not be invoked on rejected command: %+v", fake)
			}
		})
	}
}

func TestPublishLocalModelsBenchEventReconnectRaceAndDowngrade(t *testing.T) {
	d, err := newTestDaemon(t, Options{
		ComputerID:        "comp-1",
		ControlPlane:      fakeControlPlane{stream: &fakeStream{}},
		IdentityStore:     fakeStore{},
		OperationResolver: prepareOperationResolver{workingDirectory: t.TempDir()},
	})
	if err != nil {
		t.Fatal(err)
	}

	var stop atomic.Bool
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		var seq uint64
		for !stop.Load() {
			seq++
			d.PublishLocalModelsBenchEvent(wire.LocalModelBenchEventRecord{
				Seq:        seq,
				RunID:      "run-reconnect",
				ModelID:    "qwen3:4b",
				EventType:  "progress",
				ObservedAt: time.Now().UTC().Format(time.RFC3339Nano),
				Event:      json.RawMessage(`{"schema":"localmodels.bench-event/v1","type":"progress"}`),
			})
		}
	}()

	type connRecord struct {
		epoch   uint64
		enabled bool
		stream  *kitRecordingStream
	}
	var conns []connRecord
	for i := range 24 {
		epoch := uint64(i + 1)
		enabled := i%2 == 0
		stream := &kitRecordingStream{}
		conns = append(conns, connRecord{epoch: epoch, enabled: enabled, stream: stream})

		connCtx, cancel := context.WithCancel(t.Context())
		features := []string{serviceFeatureLocalModels}
		if enabled {
			features = append(features, serviceFeatureLocalModelsBenchmark)
		}
		if err := d.acceptRunnerWelcome(t.Context(), connCtx, stream, protocol.Command{
			Type:                protocol.CommandRunnerWelcome,
			ConnectionEpoch:     epoch,
			HeartbeatIntervalMs: 60_000,
			ServiceFeatures:     features,
		}, 0); err != nil {
			cancel()
			stop.Store(true)
			wg.Wait()
			t.Fatalf("acceptRunnerWelcome epoch %d failed: %v", epoch, err)
		}
		time.Sleep(time.Millisecond)
		cancel()
		d.clearDiagnosticsStream(stream)
		// Reset connectionEpoch the same way Daemon.Run does between connections.
		d.connectionEpoch = 0
	}

	stop.Store(true)
	wg.Wait()

	var totalBenchEvents int
	for _, rec := range conns {
		for _, ev := range rec.stream.eventsSnapshot() {
			if ev.Type != protocol.EventLocalModelsBenchEvent {
				continue
			}
			totalBenchEvents++
			if !rec.enabled {
				t.Fatalf("unadvertised runner.local_models_bench.event emitted on downgraded epoch %d", rec.epoch)
			}
			var frame wire.RunnerLocalModelsBenchEvent
			if err := json.Unmarshal(ev.Payload, &frame); err != nil {
				t.Fatalf("unmarshal bench frame: %v", err)
			}
			if frame.ConnectionEpoch != rec.epoch || ev.ConnectionEpoch != rec.epoch {
				t.Fatalf("bench frame epoch mismatch on conn %d: wire=%d env=%d", rec.epoch, frame.ConnectionEpoch, ev.ConnectionEpoch)
			}
		}
	}
	if totalBenchEvents == 0 {
		t.Fatal("expected at least one benchmark event published during reconnect test")
	}
}
