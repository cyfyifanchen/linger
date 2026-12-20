package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

// providerPrepareBackend records provider executions. A SessionOnly execution
// may block until release, so tests can hold a prepare in flight.
type providerPrepareBackend struct {
	mu       sync.Mutex
	options  []native.RunSpec
	started  chan struct{}
	once     sync.Once
	release  chan struct{}
	exitGate chan struct{}
	failWith error
}

func (b *providerPrepareBackend) Start(ctx context.Context, _ string, options native.RunSpec) (*native.Run, error) {
	b.mu.Lock()
	b.options = append(b.options, options)
	b.mu.Unlock()
	if options.PrepareOnly && b.started != nil {
		b.once.Do(func() { close(b.started) })
	}
	if options.PrepareOnly && b.release != nil {
		select {
		case <-b.release:
		case <-ctx.Done():
			if b.exitGate != nil {
				<-b.exitGate
			}
			return nil, ctx.Err()
		}
	}
	if options.PrepareOnly && b.failWith != nil {
		return nil, b.failWith
	}
	messages := make(chan native.Event)
	close(messages)
	results := make(chan native.Outcome, 1)
	results <- native.Outcome{Status: "completed", SessionID: "thread-1"}
	close(results)
	return &native.Run{Events: messages, Outcome: results}, nil
}

func (b *providerPrepareBackend) executions() []native.RunSpec {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]native.RunSpec(nil), b.options...)
}

// blankRoomResolver resolves the spec of a Context that has no retained session yet.
type blankRoomResolver struct {
	provider   string
	executable string
}

func (r blankRoomResolver) Resolve(context.Context, protocol.Command, json.RawMessage) (provider.OperationSpec, error) {
	return provider.OperationSpec{
		OperationKind: "run.start", Provider: r.provider, ExecutablePath: r.executable,
		WorkingDirectory: "/tmp", CodexVersion: "0.155.1",
	}, nil
}

func providerPrepareFixture(t *testing.T, backend *providerPrepareBackend) (*Daemon, *fakeStream) {
	t.Helper()
	stream := &fakeStream{}
	d, err := newTestDaemon(t, Options{
		ComputerID: "computer-1", ControlPlane: fakeControlPlane{stream: stream}, IdentityStore: fakeStore{},
		OperationResolver: prepareOperationResolver{workingDirectory: t.TempDir()},
		Executor: provider.Executor{NewBackend: func(string, native.Profile) (native.Runtime, error) {
			return backend, nil
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return d, stream
}

func providerPrepareCommand(prepareID string) protocol.Command {
	command := prepareCommand("provider-prepare")
	command.Type = protocol.CommandProviderPrepare
	command.CommandID = "command-" + prepareID
	command.OperationID, command.OperationKind = "", ""
	command.ExecutionLeaseID, command.Generation = "", 0
	command.Payload = mustJSON(map[string]any{
		"prepare_id": prepareID,
		"runtime":    map[string]any{"type": "codex"},
		"session":    map[string]any{"threadId": "thread-1"},
	})
	return command
}

func providerPreparedEvents(stream *fakeStream) []map[string]any {
	stream.mu.Lock()
	defer stream.mu.Unlock()
	var result []map[string]any
	for _, event := range stream.events {
		if event.Type != protocol.EventProviderPrepared {
			continue
		}
		var payload map[string]any
		_ = json.Unmarshal(event.Payload, &payload)
		result = append(result, payload)
	}
	return result
}

func waitForProviderPrepared(t *testing.T, stream *fakeStream, prepareID string) map[string]any {
	t.Helper()
	watchdog := time.After(5 * time.Second)
	for {
		for _, payload := range providerPreparedEvents(stream) {
			if payload["prepare_id"] == prepareID {
				return payload
			}
		}
		select {
		case <-watchdog:
			t.Fatalf("no provider.prepared for %s", prepareID)
		case <-time.After(5 * time.Millisecond):
		}
	}
}

func TestProviderPrepareUnsupportedRuntimeIsNotEligibleWithoutSpawn(t *testing.T) {
	backend := &providerPrepareBackend{}
	d, stream := providerPrepareFixture(t, backend)
	command := providerPrepareCommand("prepare-unknown")
	command.RuntimeType = "unknown"
	if err := d.handleProviderPrepare(context.Background(), stream, command); err != nil {
		t.Fatal(err)
	}
	payload := waitForProviderPrepared(t, stream, "prepare-unknown")
	if payload["outcome"] != "not_eligible" || payload["reason"] == nil {
		t.Fatalf("payload=%v, want not_eligible with a reason", payload)
	}
	if got := len(backend.executions()); got != 0 {
		t.Fatalf("provider executions=%d, want none", got)
	}
}

func TestProviderPrepareAntigravityBlankRoomAndNotEligible(t *testing.T) {
	t.Run("blank_room_succeeds", func(t *testing.T) {
		backend := &providerPrepareBackend{}
		d, stream := providerPrepareFixture(t, backend)
		d.operationResolver = blankRoomResolver{provider: "antigravity", executable: "/bin/agy"}
		command := providerPrepareCommand("prepare-agy-blank")
		command.RuntimeType = "antigravity"
		command.Payload = mustJSON(map[string]any{
			"prepare_id": "prepare-agy-blank",
			"runtime":    map[string]any{"type": "antigravity"},
			"session":    map[string]any{"threadId": ""},
		})
		if err := d.handleProviderPrepare(context.Background(), stream, command); err != nil {
			t.Fatal(err)
		}
		if payload := waitForProviderPrepared(t, stream, "prepare-agy-blank"); payload["outcome"] == "not_eligible" || payload["outcome"] == "failed" {
			t.Fatalf("payload=%v, want ready or already_ready", payload)
		}
		executions := backend.executions()
		if len(executions) != 1 || !executions[0].PrepareOnly || executions[0].ResumeID != "" {
			t.Fatalf("provider executions=%+v, want one blank-room Antigravity prepare", executions)
		}
	})

	t.Run("legacy_not_eligible", func(t *testing.T) {
		backend := &providerPrepareBackend{failWith: native.ErrProviderPrepareNotEligible}
		d, stream := providerPrepareFixture(t, backend)
		d.operationResolver = blankRoomResolver{provider: "antigravity", executable: "/bin/agy"}
		command := providerPrepareCommand("prepare-agy-legacy")
		command.RuntimeType = "antigravity"
		command.Payload = mustJSON(map[string]any{
			"prepare_id": "prepare-agy-legacy",
			"runtime":    map[string]any{"type": "antigravity"},
			"session":    map[string]any{"threadId": ""},
		})
		if err := d.handleProviderPrepare(context.Background(), stream, command); err != nil {
			t.Fatal(err)
		}
		if payload := waitForProviderPrepared(t, stream, "prepare-agy-legacy"); payload["outcome"] != "not_eligible" {
			t.Fatalf("payload=%v, want not_eligible", payload)
		}
	})
}

func TestProviderPrepareTimeoutGivesPiStartupRoom(t *testing.T) {
	if got := providerPrepareTimeoutFor("pi"); got != piProviderPrepareTimeout || got <= providerPrepareTimeout {
		t.Fatalf("pi timeout = %s, want %s > %s", got, piProviderPrepareTimeout, providerPrepareTimeout)
	}
	for _, runtimeType := range []string{"codex", "claude", "antigravity"} {
		if got := providerPrepareTimeoutFor(runtimeType); got != providerPrepareTimeout {
			t.Fatalf("%s timeout = %s, want %s", runtimeType, got, providerPrepareTimeout)
		}
	}
}

func TestProviderPrepareWithoutThreadStartsTheCodexContextsFirstThread(t *testing.T) {
	backend := &providerPrepareBackend{}
	d, stream := providerPrepareFixture(t, backend)
	d.operationResolver = blankRoomResolver{provider: "codex", executable: "/bin/codex"}
	if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-first-run")); err != nil {
		t.Fatal(err)
	}
	if payload := waitForProviderPrepared(t, stream, "prepare-first-run"); payload["outcome"] == "not_eligible" {
		t.Fatalf("payload=%v, want a prepare", payload)
	}
	executions := backend.executions()
	if len(executions) != 1 || !executions[0].PrepareOnly || executions[0].ResumeID != "" {
		t.Fatalf("provider executions=%+v, want one prepare without a thread", executions)
	}
}

func TestProviderPrepareDrainingOrStoppedAgentIsNotEligibleWithoutSpawn(t *testing.T) {
	for name, setup := range map[string]func(*Daemon){
		"draining":        func(d *Daemon) { d.draining = true },
		"locally stopped": func(d *Daemon) { d.locallyStopped["agent-1"] = true },
	} {
		t.Run(name, func(t *testing.T) {
			backend := &providerPrepareBackend{}
			d, stream := providerPrepareFixture(t, backend)
			setup(d)
			if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-"+name)); err != nil {
				t.Fatal(err)
			}
			if payload := waitForProviderPrepared(t, stream, "prepare-"+name); payload["outcome"] != "not_eligible" {
				t.Fatalf("payload=%v, want not_eligible", payload)
			}
			if got := len(backend.executions()); got != 0 {
				t.Fatalf("provider executions=%d, want none", got)
			}
		})
	}
}

func TestProviderPrepareSingleFlightAnswersSecondPrepareAlreadyReady(t *testing.T) {
	backend := &providerPrepareBackend{started: make(chan struct{}), release: make(chan struct{})}
	d, stream := providerPrepareFixture(t, backend)
	if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-a")); err != nil {
		t.Fatal(err)
	}
	<-backend.started
	if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-b")); err != nil {
		t.Fatal(err)
	}
	if payload := waitForProviderPrepared(t, stream, "prepare-b"); payload["outcome"] != "already_ready" {
		t.Fatalf("second concurrent prepare payload=%v, want already_ready", payload)
	}
	// The same id while it is still in flight gets no second receipt; its own
	// prepare answers it.
	if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-a")); err != nil {
		t.Fatal(err)
	}
	close(backend.release)
	d.WaitForOperations()
	if got := len(backend.executions()); got != 1 {
		t.Fatalf("provider executions=%d, want one for the Context", got)
	}
	if got := len(providerPreparedEvents(stream)); got != 2 {
		t.Fatalf("receipts=%v, want one per distinct prepare id", providerPreparedEvents(stream))
	}
}

func TestProviderPrepareStopsForAgentStopAndDrain(t *testing.T) {
	for name, stop := range map[string]func(*Daemon){
		"agent stop": func(d *Daemon) {
			d.cancelProviderPrepares(providerPrepareForAgent("agent-1"), "agent_runner_stop")
		},
		"drain":           func(d *Daemon) { d.Drain() },
		"connection loss": func(d *Daemon) { d.cancelProviderPrepares(providerPrepareAll, "connection_lost") },
	} {
		t.Run(name, func(t *testing.T) {
			backend := &providerPrepareBackend{started: make(chan struct{}), release: make(chan struct{})}
			d, stream := providerPrepareFixture(t, backend)
			if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-"+name)); err != nil {
				t.Fatal(err)
			}
			<-backend.started
			stop(d)
			if payload := waitForProviderPrepared(t, stream, "prepare-"+name); payload["outcome"] != "canceled" {
				t.Fatalf("payload=%v, want canceled", payload)
			}
			d.WaitForOperations()
			d.providerPrepareMu.Lock()
			remaining := len(d.providerPrepares)
			d.providerPrepareMu.Unlock()
			if remaining != 0 {
				t.Fatalf("%s left %d prepare entries", name, remaining)
			}
		})
	}
}

func TestProviderPrepareStartJoinWaitsForInFlightPrepare(t *testing.T) {
	backend := &providerPrepareBackend{started: make(chan struct{}), release: make(chan struct{})}
	d, stream := providerPrepareFixture(t, backend)
	if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-join")); err != nil {
		t.Fatal(err)
	}
	<-backend.started
	joined := make(chan struct{})
	go func() {
		d.joinProviderPrepare(context.Background(), protocol.Command{ExecutionContextKey: "context-1", OperationID: "operation-1"})
		close(joined)
	}()
	select {
	case <-joined:
		t.Fatal("start joined before the in-flight prepare finished")
	case <-time.After(50 * time.Millisecond):
	}
	close(backend.release)
	select {
	case <-joined:
	case <-time.After(5 * time.Second):
		t.Fatal("start did not resume after the prepare finished")
	}
}

func TestProviderPrepareFailureNeverFailsJoinedStart(t *testing.T) {
	backend := &providerPrepareBackend{started: make(chan struct{}), release: make(chan struct{}), failWith: errors.New("resume failed")}
	d, stream := providerPrepareFixture(t, backend)
	if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-fail")); err != nil {
		t.Fatal(err)
	}
	<-backend.started
	close(backend.release)
	d.joinProviderPrepare(context.Background(), protocol.Command{ExecutionContextKey: "context-1", OperationID: "operation-1"})
	if payload := waitForProviderPrepared(t, stream, "prepare-fail"); payload["outcome"] != "failed" {
		t.Fatalf("payload=%v, want failed", payload)
	}
	d.providerPrepareMu.Lock()
	remaining := len(d.providerPrepares)
	d.providerPrepareMu.Unlock()
	if remaining != 0 {
		t.Fatalf("failed prepare left %d entries", remaining)
	}
}

// A joined start must not hold the connection receive loop: while its prepare
// is still in flight, the loop has to keep handling frames for other work.
func TestProviderPrepareJoinedStartDoesNotBlockReceiveLoop(t *testing.T) {
	backend := &providerPrepareBackend{started: make(chan struct{}), release: make(chan struct{})}
	d, stream := providerPrepareFixture(t, backend)
	if _, err := d.assignments.Apply(t.Context(), assignment.Command{
		Type: protocol.CommandAgentRunnerEnsure, CommandID: "fixture-assignment", RunnerID: "computer-1",
		TenantID: "tenant-1", AgentID: "agent-1", RegistrationID: "registration-1", AssignmentRevision: 1,
		RunnerRevision: 3, WorkspaceGrantID: "grant-1", Runtime: json.RawMessage(`{"type":"codex"}`),
	}, 1); err != nil {
		t.Fatal(err)
	}
	d.openMCPProxies = func(context.Context, json.RawMessage, mcpproxy.OperationIdentity) (*mcpproxy.Set, error) {
		return &mcpproxy.Set{}, nil
	}
	if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-loop")); err != nil {
		t.Fatal(err)
	}
	<-backend.started

	start := startFromPrepare(prepareCommand("operation-loop"))
	start.ExecutionContextKey = "context-1"
	startReturned := make(chan error, 1)
	go func() { startReturned <- d.handleOperationStart(context.Background(), stream, start) }()
	select {
	case err := <-startReturned:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("operation.start blocked the receive loop while its prepare was in flight")
	}

	// Another Operation's cancel is still handled on the same loop.
	other := prepareCommand("operation-other")
	cancelled := make(chan error, 1)
	go func() { cancelled <- d.handleOperationCancel(other) }()
	select {
	case err := <-cancelled:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("operation.cancel was blocked behind the joined start")
	}

	close(backend.release)
	d.WaitForOperations()
	if got := backend.executions(); len(got) != 2 || !got[0].PrepareOnly || got[1].PrepareOnly {
		t.Fatalf("executions=%d, want one prepare then one start", len(got))
	}
}

type piPrepareResolver struct {
	model string
}

func (r piPrepareResolver) Resolve(_ context.Context, command protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
	return provider.OperationSpec{
		OperationKind:           "run.start",
		Provider:                "pi",
		ExecutablePath:          "/bin/pi",
		Model:                   r.model,
		TenantID:                command.TenantID,
		OwnerActorID:            "owner-1",
		AgentID:                 command.AgentID,
		ScopeID:                 command.ExecutionContextKey,
		CreateProviderSessionID: "pi-session-1",
		WorkingDirectory:        "/tmp",
	}, nil
}

func TestProviderPrepareSkipsStandbyLocalPiModelWithoutSpawning(t *testing.T) {
	backend := &providerPrepareBackend{}
	d, stream := providerPrepareFixture(t, backend)
	d.operationResolver = piPrepareResolver{model: localRunModel}
	d.localModels = &fakeLocalModels{standby: map[string]bool{localRunModel: true}}

	command := providerPrepareCommand("prepare-standby-pi")
	command.RuntimeType = "pi"
	command.Payload = mustJSON(map[string]any{
		"prepare_id": "prepare-standby-pi",
		"runtime":    map[string]any{"type": "pi", "model": localRunModel},
	})
	if err := d.handleProviderPrepare(context.Background(), stream, command); err != nil {
		t.Fatal(err)
	}
	payload := waitForProviderPrepared(t, stream, "prepare-standby-pi")
	if payload["outcome"] != "not_eligible" || payload["reason"] != "Local model is on standby" {
		t.Fatalf("payload=%v, want not_eligible with standby reason", payload)
	}
	if got := len(backend.executions()); got != 0 {
		t.Fatalf("provider executions=%d, want none", got)
	}
}

func TestProviderPrepareAppliesLocalModelPiProfile(t *testing.T) {
	backend := &providerPrepareBackend{}
	stream := &fakeStream{}
	var seenProfile native.Profile
	d, err := newTestDaemon(t, Options{
		ComputerID: "computer-1", ControlPlane: fakeControlPlane{stream: stream}, IdentityStore: fakeStore{},
		OperationResolver: piPrepareResolver{model: localRunModel},
		Executor: provider.Executor{
			RuntimeHomeRoot: t.TempDir(),
			TempBase:        t.TempDir(),
			NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
				seenProfile = profile
				return backend, nil
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	managedDir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	d.localModels = &fakeLocalModels{managedPiDir: managedDir}

	command := providerPrepareCommand("prepare-local-pi")
	command.RuntimeType = "pi"
	command.Payload = mustJSON(map[string]any{
		"prepare_id": "prepare-local-pi",
		"runtime":    map[string]any{"type": "pi", "model": localRunModel},
	})
	if err := d.handleProviderPrepare(context.Background(), stream, command); err != nil {
		t.Fatal(err)
	}
	payload := waitForProviderPrepared(t, stream, "prepare-local-pi")
	if payload["outcome"] != "ready" && payload["outcome"] != "already_ready" {
		t.Fatalf("payload=%v, want ready or already_ready", payload)
	}
	execs := backend.executions()
	if len(execs) != 1 {
		t.Fatalf("provider executions=%d, want 1", len(execs))
	}
	const wantModel = "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M"
	if execs[0].Model != wantModel {
		t.Fatalf("prepare Model = %q, want normalized %q", execs[0].Model, wantModel)
	}
	if seenProfile.Env["PI_CODING_AGENT_DIR"] != managedDir {
		t.Fatalf("prepare PI_CODING_AGENT_DIR = %q, want %q", seenProfile.Env["PI_CODING_AGENT_DIR"], managedDir)
	}
	if _, ok := seenProfile.Env[native.PiPrefillProgressEnvKey]; ok {
		t.Fatalf("prepare unexpectedly set %s without PolyStrata/activityProgress", native.PiPrefillProgressEnvKey)
	}
}

func TestProviderPrepareUsesKitOptionsMatchingRunStart(t *testing.T) {
	managedDir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	const wantModel = "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M"

	const progress = `{"header":"X-Fixture-Progress","value":"1","event":"fixture_progress"}`
	cases := []struct {
		name             string
		engine           string
		activityProgress bool
		descriptor       string
		wantPrefillEnv   string
	}{
		{
			name:             "polystrata with activity_progress injects env",
			engine:           "polystrata",
			activityProgress: true,
			descriptor:       progress,
			wantPrefillEnv:   progress,
		},
		{
			name:             "descriptor without activity_progress omits env",
			descriptor:       progress,
			engine:           "polystrata",
			activityProgress: false,
			wantPrefillEnv:   "",
		},
		{
			name:             "engine family alone does not authorize progress",
			engine:           "polystrata",
			activityProgress: true,
			wantPrefillEnv:   "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			backend := &providerPrepareBackend{}
			stream := &fakeStream{}
			var seenProfile native.Profile
			d, err := newTestDaemon(t, Options{
				ComputerID: "computer-1", ControlPlane: fakeControlPlane{stream: stream}, IdentityStore: fakeStore{},
				OperationResolver: piPrepareResolver{model: localRunModel},
				Executor: provider.Executor{
					RuntimeHomeRoot: t.TempDir(),
					TempBase:        t.TempDir(),
					NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
						seenProfile = profile
						return backend, nil
					},
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			d.activityProgress.Store(tc.activityProgress)
			d.localModels = &fakeLocalModels{
				managedPiDir: managedDir,
				engines:      map[string]string{wantModel: tc.engine},
				progress:     map[string]string{wantModel: tc.descriptor},
				piSpecs:      map[string]localmodels.DirectPiModelSpec{wantModel: {PiModel: wantModel, Adapter: &kitpolicy.Adapter{UIBudgetField: "fixture_budget"}}},
			}

			command := providerPrepareCommand("prepare-local-pi-" + tc.engine)
			command.RuntimeType = "pi"
			command.Payload = mustJSON(map[string]any{
				"prepare_id": "prepare-local-pi-" + tc.engine,
				"runtime":    map[string]any{"type": "pi", "model": localRunModel},
			})
			if err := d.handleProviderPrepare(context.Background(), stream, command); err != nil {
				t.Fatal(err)
			}
			payload := waitForProviderPrepared(t, stream, "prepare-local-pi-"+tc.engine)
			if payload["outcome"] != "ready" && payload["outcome"] != "already_ready" {
				t.Fatalf("payload=%v, want ready or already_ready", payload)
			}
			var option struct{ Model, Field string }
			if err := json.Unmarshal([]byte(seenProfile.Env[native.PiUIBudgetEnvKey]), &option); err != nil || option.Model != wantModel || option.Field != "fixture_budget" {
				t.Fatalf("missing or incorrect Kit budget, got %+v, err %v", option, err)
			}
			got := seenProfile.Env[native.PiPrefillProgressEnvKey]
			if got != tc.wantPrefillEnv {
				t.Fatalf("prepare %s = %q, want %q", native.PiPrefillProgressEnvKey, got, tc.wantPrefillEnv)
			}
		})
	}
}

type multiRuntimePrepareResolver struct {
	specs map[string]provider.OperationSpec
}

func (r multiRuntimePrepareResolver) Resolve(_ context.Context, command protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
	spec, ok := r.specs[command.RuntimeType]
	if !ok {
		return provider.OperationSpec{}, errors.New("unexpected runtime " + command.RuntimeType)
	}
	return spec, nil
}

func TestProviderPrepareCrossRuntimeSwitchCancelsInFlightAndJoinCancelsStale(t *testing.T) {
	t.Run("cross_runtime_prepare_cancels_inflight_and_runs_replacement", func(t *testing.T) {
		codexBackend := &providerPrepareBackend{started: make(chan struct{}), release: make(chan struct{})}
		agyBackend := &providerPrepareBackend{}
		stream := &fakeStream{}
		d, err := newTestDaemon(t, Options{
			ComputerID: "computer-1", ControlPlane: fakeControlPlane{stream: stream}, IdentityStore: fakeStore{},
			OperationResolver: multiRuntimePrepareResolver{specs: map[string]provider.OperationSpec{
				"codex": {
					OperationKind: "run.start", Provider: "codex", ExecutablePath: "/bin/codex",
					WorkingDirectory: "/tmp", CodexVersion: "0.155.1", ResumeSessionID: "thread-1",
				},
				"antigravity": {
					OperationKind: "run.start", Provider: "antigravity", ExecutablePath: "/bin/agy",
					WorkingDirectory: "/tmp",
				},
			}},
			Executor: provider.Executor{NewBackend: func(runtimeType string, _ native.Profile) (native.Runtime, error) {
				if runtimeType == "antigravity" {
					return agyBackend, nil
				}
				return codexBackend, nil
			}},
		})
		if err != nil {
			t.Fatal(err)
		}

		if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-codex")); err != nil {
			t.Fatal(err)
		}
		<-codexBackend.started

		agyCmd := providerPrepareCommand("prepare-agy")
		agyCmd.RuntimeType = "antigravity"
		agyCmd.Payload = mustJSON(map[string]any{
			"prepare_id": "prepare-agy",
			"runtime":    map[string]any{"type": "antigravity"},
			"session":    map[string]any{"threadId": ""},
		})
		if err := d.handleProviderPrepare(context.Background(), stream, agyCmd); err != nil {
			t.Fatal(err)
		}

		if payload := waitForProviderPrepared(t, stream, "prepare-codex"); payload["outcome"] != "canceled" {
			t.Fatalf("codex prepare payload=%v, want canceled", payload)
		}
		if payload := waitForProviderPrepared(t, stream, "prepare-agy"); payload["outcome"] != "ready" && payload["outcome"] != "already_ready" {
			t.Fatalf("antigravity prepare payload=%v, want ready or already_ready", payload)
		}
		d.WaitForOperations()
		if got := len(agyBackend.executions()); got != 1 {
			t.Fatalf("antigravity executions=%d, want 1", got)
		}
	})

	t.Run("cross_runtime_join_cancels_stale_inflight_prepare", func(t *testing.T) {
		backend := &providerPrepareBackend{started: make(chan struct{}), release: make(chan struct{})}
		d, stream := providerPrepareFixture(t, backend)
		if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-stale-codex")); err != nil {
			t.Fatal(err)
		}
		<-backend.started

		joined := make(chan struct{})
		go func() {
			d.joinProviderPrepare(context.Background(), protocol.Command{
				ExecutionContextKey: "context-1",
				RuntimeType:         "antigravity",
				OperationID:         "operation-agy-1",
			})
			close(joined)
		}()
		select {
		case <-joined:
		case <-time.After(5 * time.Second):
			t.Fatal("joinProviderPrepare blocked on stale cross-runtime prepare instead of canceling it")
		}
		if payload := waitForProviderPrepared(t, stream, "prepare-stale-codex"); payload["outcome"] != "canceled" {
			t.Fatalf("stale prepare payload=%v, want canceled", payload)
		}
		d.WaitForOperations()
	})

	t.Run("canceled_replacement_waits_for_predecessor_done_before_releasing_slot", func(t *testing.T) {
		codexBackend := &providerPrepareBackend{
			started:  make(chan struct{}),
			release:  make(chan struct{}),
			exitGate: make(chan struct{}),
		}
		agyBackend := &providerPrepareBackend{}
		stream := &fakeStream{}
		d, err := newTestDaemon(t, Options{
			ComputerID: "computer-1", ControlPlane: fakeControlPlane{stream: stream}, IdentityStore: fakeStore{},
			OperationResolver: multiRuntimePrepareResolver{specs: map[string]provider.OperationSpec{
				"codex": {
					OperationKind: "run.start", Provider: "codex", ExecutablePath: "/bin/codex",
					WorkingDirectory: "/tmp", CodexVersion: "0.155.1", ResumeSessionID: "thread-1",
				},
				"antigravity": {
					OperationKind: "run.start", Provider: "antigravity", ExecutablePath: "/bin/agy",
					WorkingDirectory: "/tmp",
				},
			}},
			Executor: provider.Executor{NewBackend: func(runtimeType string, _ native.Profile) (native.Runtime, error) {
				if runtimeType == "antigravity" {
					return agyBackend, nil
				}
				return codexBackend, nil
			}},
		})
		if err != nil {
			t.Fatal(err)
		}

		if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-a")); err != nil {
			t.Fatal(err)
		}
		<-codexBackend.started

		// Prepare B supersedes A while A is still unwinding inside Start.
		agyCmd := providerPrepareCommand("prepare-b")
		agyCmd.RuntimeType = "antigravity"
		agyCmd.Payload = mustJSON(map[string]any{
			"prepare_id": "prepare-b",
			"runtime":    map[string]any{"type": "antigravity"},
			"session":    map[string]any{"threadId": ""},
		})
		if err := d.handleProviderPrepare(context.Background(), stream, agyCmd); err != nil {
			t.Fatal(err)
		}

		// A cross-runtime start cancels B and joins B.done; B must keep
		// providerPrepares["context-1"] held until A finishes unwinding.
		joined := make(chan struct{})
		go func() {
			d.joinProviderPrepare(context.Background(), protocol.Command{
				ExecutionContextKey: "context-1",
				RuntimeType:         "codex",
				OperationID:         "operation-codex-after-b",
			})
			close(joined)
		}()

		select {
		case <-joined:
			t.Fatal("joinProviderPrepare returned while predecessor prepare A was still unwinding")
		case <-time.After(60 * time.Millisecond):
		}
		if !d.providerPrepareInFlight("context-1") {
			t.Fatal("providerPrepareInFlight returned false while predecessor prepare A was still unwinding")
		}
		if got := len(agyBackend.executions()); got != 0 {
			t.Fatalf("antigravity executions=%d while waiting on predecessor, want 0", got)
		}

		// Releasing A lets A unwind, then B exits canceled without invoking
		// Antigravity Start, and finally joinProviderPrepare resumes.
		close(codexBackend.exitGate)
		select {
		case <-joined:
		case <-time.After(5 * time.Second):
			t.Fatal("joinProviderPrepare did not resume after predecessor prepare A finished")
		}
		if payload := waitForProviderPrepared(t, stream, "prepare-a"); payload["outcome"] != "canceled" {
			t.Fatalf("prepare A payload=%v, want canceled", payload)
		}
		if payload := waitForProviderPrepared(t, stream, "prepare-b"); payload["outcome"] != "canceled" {
			t.Fatalf("prepare B payload=%v, want canceled", payload)
		}
		d.WaitForOperations()
		if got := len(agyBackend.executions()); got != 0 {
			t.Fatalf("canceled replacement prepare B executed antigravity Start %d times, want 0", got)
		}
		if d.providerPrepareInFlight("context-1") {
			t.Fatal("providerPrepareInFlight stayed true after all prepares settled")
		}
	})
}
