package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type fakePolyStrataLibrary struct {
	engine        string
	standby       bool
	piSpec        localmodels.DirectPiModelSpec
	hasPiSpec     bool
	contextWindow int
	managedPiDir  string
	onAcquireUse  func(model string) func()
}

func (f fakePolyStrataLibrary) Act(context.Context, localmodels.Action, time.Time) (*wire.LocalModelActionRefusal, bool) {
	return nil, true
}
func (f fakePolyStrataLibrary) Refresh(context.Context) wire.LocalModelsSnapshot {
	return wire.LocalModelsSnapshot{}
}
func (f fakePolyStrataLibrary) EnsureLoaded(context.Context, string) error   { return nil }
func (f fakePolyStrataLibrary) WillLoad(string) bool                         { return false }
func (f fakePolyStrataLibrary) IsStandbyModel(string) bool                   { return f.standby }
func (f fakePolyStrataLibrary) IsLoadedHealthy(context.Context, string) bool { return !f.standby }
func (f fakePolyStrataLibrary) AcquireUse(model string) func() {
	if f.onAcquireUse != nil {
		return f.onAcquireUse(model)
	}
	return func() {}
}
func (f fakePolyStrataLibrary) PiModelContextWindow(string) int {
	if f.contextWindow > 0 {
		return f.contextWindow
	}
	return 65536
}
func (f fakePolyStrataLibrary) PiModelEffectiveContextWindow(string) int {
	if f.contextWindow > 0 {
		return f.contextWindow
	}
	return 65536
}
func (f fakePolyStrataLibrary) EngineForModel(string) string { return f.engine }
func (f fakePolyStrataLibrary) PiSpecForModel(string) (localmodels.DirectPiModelSpec, bool) {
	return f.piSpec, f.hasPiSpec
}
func (f fakePolyStrataLibrary) ManagedPiDirFor(string) string { return f.managedPiDir }

type piRoomWarmupResolver struct {
	spec provider.OperationSpec
}

func (r piRoomWarmupResolver) Resolve(context.Context, protocol.Command, json.RawMessage) (provider.OperationSpec, error) {
	return r.spec, nil
}

type roomWarmupResolverFunc func(context.Context, protocol.Command, json.RawMessage) (provider.OperationSpec, error)

func (f roomWarmupResolverFunc) Resolve(ctx context.Context, cmd protocol.Command, payload json.RawMessage) (provider.OperationSpec, error) {
	return f(ctx, cmd, payload)
}

type blockingRoomWarmupResolver struct {
	spec     provider.OperationSpec
	started  chan struct{}
	canceled chan struct{}
	release  chan struct{}
	once     sync.Once
}

func (r *blockingRoomWarmupResolver) Resolve(ctx context.Context, _ protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
	r.once.Do(func() {
		if r.started != nil {
			close(r.started)
		}
	})
	select {
	case <-r.release:
		return r.spec, nil
	case <-ctx.Done():
		if r.canceled != nil {
			select {
			case <-r.canceled:
			default:
				close(r.canceled)
			}
		}
		return provider.OperationSpec{}, ctx.Err()
	}
}

type nonCooperativeComposeResolver struct {
	spec           provider.OperationSpec
	composeCtx     chan context.Context
	releaseCompose chan struct{}
}

func (r *nonCooperativeComposeResolver) Resolve(ctx context.Context, cmd protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
	if cmd.Type == protocol.CommandProviderPrepare {
		r.composeCtx <- ctx
		// Deliberately ignore ctx.Done() until releaseCompose closes to simulate
		// a slow or non-cooperative resolver.
		<-r.releaseCompose
		return r.spec, nil
	}
	return r.spec, nil
}

type blockingRoomModelInvoker struct {
	started chan struct{}
	release chan struct{}
}

func (b *blockingRoomModelInvoker) Invoke(ctx context.Context, _ provider.ModelInvokeRequest) provider.ModelInvokeResult {
	select {
	case <-b.started:
	default:
		close(b.started)
	}
	select {
	case <-b.release:
		return provider.ModelInvokeResult{Outcome: provider.ModelInvokeCompleted, Text: "ok"}
	case <-ctx.Done():
		return provider.ModelInvokeResult{Outcome: provider.ModelInvokeCanceled, Reason: "canceled"}
	}
}

func (b *blockingRoomModelInvoker) Close() {}

type piRoomWarmupFixture struct {
	daemon      *Daemon
	stream      *fakeStream
	backend     *providerPrepareBackend
	workDir     string
	runtimeRoot string
	spec        provider.OperationSpec
}

func newPiRoomWarmupFixture(t *testing.T, optsFn func(*Options)) *piRoomWarmupFixture {
	t.Helper()
	workDir := t.TempDir()
	runtimeRoot := t.TempDir()
	piAgentDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(piAgentDir, "models.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	spec := provider.OperationSpec{
		OperationKind:           "run.start",
		Provider:                "pi",
		ExecutablePath:          "pi",
		WorkingDirectory:        workDir,
		Model:                   "localmodels/qwen3-32b",
		LocalEngine:             "polystrata",
		ThinkingLevel:           "low",
		SystemPrompt:            "You are a helpful Room Agent.\n\nRoom instructions.",
		CreateProviderSessionID: "sess-cold-1",
		Environment:             map[string]string{"PI_CODING_AGENT_DIR": piAgentDir},
		TenantID:                "tenant-1",
		OwnerActorID:            "owner-1",
		AgentID:                 "agent-1",
		ScopeID:                 "scope-1",
		ContextWindow:           65536,
	}
	backend := &providerPrepareBackend{}
	stream := &fakeStream{}
	boolFalse := false
	options := Options{
		ComputerID:        "computer-1",
		ControlPlane:      fakeControlPlane{stream: stream},
		IdentityStore:     fakeStore{},
		EnabledRuntimes:   []string{"pi"},
		Runtimes:          []string{"pi"},
		RuntimeHomeRoot:   runtimeRoot,
		LocalModels:       fakePolyStrataLibrary{engine: "polystrata"},
		OperationResolver: piRoomWarmupResolver{spec: spec},
		Executor: provider.Executor{
			RuntimeHomeRoot: runtimeRoot,
			NewBackend: func(string, native.Profile) (native.Runtime, error) {
				return backend, nil
			},
		},
		ProbeRoomWarmupCapabilities: func(context.Context, string) localmodels.PolyStrataWarmupCapabilities {
			return localmodels.PolyStrataWarmupCapabilities{
				Probed:                 true,
				AllCached:              &boolFalse,
				EphemeralTransactional: true,
				PromptPerSecond:        220,
				RAMTotalGiB:            16,
			}
		},
		HostRAMBytes: func() uint64 { return 16 * 1024 * 1024 * 1024 },
	}
	if optsFn != nil {
		optsFn(&options)
	}
	d, err := newTestDaemon(t, options)
	if err != nil {
		t.Fatal(err)
	}
	d.roomWarmupDebounce = 15 * time.Millisecond
	d.roomWarmupTimeout = 5 * time.Second
	t.Cleanup(func() {
		d.Drain()
		d.WaitForOperations()
	})
	return &piRoomWarmupFixture{
		daemon:      d,
		stream:      stream,
		backend:     backend,
		workDir:     workDir,
		runtimeRoot: runtimeRoot,
		spec:        spec,
	}
}

func piProviderPrepareCmdWithModel(prepareID, agentID, roomID, model string, warmPrefix bool) protocol.Command {
	contextKey := string(mustJSON([]string{"meta", agentID, "room", roomID}))
	payload := map[string]any{
		"prepare_id": prepareID,
		"runtime":    map[string]any{"type": "pi", "model": model},
		"session":    map[string]any{"provider": "pi", "sessionId": "sess-cold-1"},
	}
	if warmPrefix {
		payload["warm_prefix"] = true
	}
	return protocol.Command{
		Type:                protocol.CommandProviderPrepare,
		ProtocolVersion:     protocol.Version,
		CommandID:           "cmd-" + prepareID,
		RunnerID:            "computer-1",
		TenantID:            "tenant-1",
		AgentID:             agentID,
		RuntimeType:         "pi",
		ExecutionContextKey: contextKey,
		RuntimeInstanceID:   "inst-1",
		Payload:             mustJSON(payload),
	}
}

func piProviderPrepareCmd(prepareID, agentID, roomID string, warmPrefix bool) protocol.Command {
	return piProviderPrepareCmdWithModel(prepareID, agentID, roomID, "localmodels/qwen3-32b", warmPrefix)
}

func TestRoomPrefixWarmupRequiresWarmPrefixFlag(t *testing.T) {
	var calls atomic.Int32
	f := newPiRoomWarmupFixture(t, func(opts *Options) {
		opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
			calls.Add(1)
			return 512, nil
		}
	})

	cmd := piProviderPrepareCmd("prep-browse", "agent-1", "room-1", false)
	if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
		t.Fatal(err)
	}
	receipt := waitForProviderPrepared(t, f.stream, "prep-browse")
	if receipt["outcome"] != "ready" && receipt["outcome"] != "already_ready" {
		t.Fatalf("outcome = %v", receipt)
	}
	f.daemon.preparationWG.Wait()
	f.daemon.roomWarmupWG.Wait()
	if calls.Load() != 0 {
		t.Fatalf("browse prepare scheduled %d Layer-2 warmups, want 0", calls.Load())
	}
}

func TestRoomPrefixWarmupSchedulesOnAllThreeComposePaths(t *testing.T) {
	t.Run("cold prepare ready schedules warmup", func(t *testing.T) {
		got := make(chan RoomPrefixWarmupRequest, 2)
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.WarmupRoomPrefix = func(_ context.Context, req RoomPrefixWarmupRequest) (int, error) {
				got <- req
				return 400, nil
			}
		})
		cmd := piProviderPrepareCmd("prep-cold", "agent-1", "room-cold", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		waitForProviderPrepared(t, f.stream, "prep-cold")
		select {
		case req := <-got:
			if req.Model != "localmodels/qwen3-32b" || req.WorkingDir != f.workDir {
				t.Fatalf("req = %+v", req)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for cold compose warmup")
		}
	})

	t.Run("compose upgrades in-flight browse prepare", func(t *testing.T) {
		got := make(chan RoomPrefixWarmupRequest, 2)
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.WarmupRoomPrefix = func(_ context.Context, req RoomPrefixWarmupRequest) (int, error) {
				got <- req
				return 450, nil
			}
		})
		f.backend.started = make(chan struct{})
		f.backend.release = make(chan struct{})

		browseCmd := piProviderPrepareCmd("prep-browse-inflight", "agent-1", "room-inflight", false)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, browseCmd); err != nil {
			t.Fatal(err)
		}
		select {
		case <-f.backend.started:
		case <-time.After(2 * time.Second):
			t.Fatal("in-flight prepare did not start")
		}

		composeCmd := piProviderPrepareCmd("prep-compose-upgrade", "agent-1", "room-inflight", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, composeCmd); err != nil {
			t.Fatal(err)
		}
		receipt := waitForProviderPrepared(t, f.stream, "prep-compose-upgrade")
		if receipt["outcome"] != "already_ready" {
			t.Fatalf("upgrade receipt = %+v, want already_ready", receipt)
		}
		close(f.backend.release)
		waitForProviderPrepared(t, f.stream, "prep-browse-inflight")

		select {
		case req := <-got:
			if req.Model != "localmodels/qwen3-32b" {
				t.Fatalf("req = %+v", req)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("upgraded in-flight prepare did not schedule Layer-2 warmup")
		}
	})

	t.Run("compose schedules when resident is already parked", func(t *testing.T) {
		got := make(chan RoomPrefixWarmupRequest, 2)
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.WarmupRoomPrefix = func(_ context.Context, req RoomPrefixWarmupRequest) (int, error) {
				got <- req
				return 420, nil
			}
		})
		f.daemon.touchParkedResident = func(string, string) bool { return true }

		cmd := piProviderPrepareCmd("prep-parked-compose", "agent-1", "room-parked", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		receipt := waitForProviderPrepared(t, f.stream, "prep-parked-compose")
		if receipt["outcome"] != "already_ready" {
			t.Fatalf("parked receipt = %+v, want already_ready", receipt)
		}
		select {
		case req := <-got:
			if req.Model != "localmodels/qwen3-32b" {
				t.Fatalf("req = %+v", req)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("already-parked compose prepare did not schedule Layer-2 warmup")
		}
	})
}

func TestRoomPrefixWarmupSkipsExistingPiSessionHistory(t *testing.T) {
	var calls atomic.Int32
	f := newPiRoomWarmupFixture(t, func(opts *Options) {
		opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
			calls.Add(1)
			return 500, nil
		}
	})
	cmd := piProviderPrepareCmd("prep-warm-room", "agent-1", "room-warm", true)
	homePath, err := localworkspace.RuntimeHomePath(f.runtimeRoot, localworkspace.RuntimeHomeIdentity{
		TenantID: f.spec.TenantID, OwnerActorID: f.spec.OwnerActorID, AgentID: f.spec.AgentID,
		ScopeID: cmd.ExecutionContextKey, ProviderType: "pi",
	})
	if err != nil {
		t.Fatal(err)
	}
	sessDir := filepath.Join(homePath, "sessions", "sess-cold-1")
	if err := os.MkdirAll(sessDir, 0o700); err != nil {
		t.Fatal(err)
	}
	header := string(mustJSON(map[string]string{
		"type": "session",
		"id":   "sess-cold-1",
		"cwd":  f.workDir,
	}))
	transcript := header + "\n" + `{"type":"message","id":"m1","message":{"role":"user","content":"previous turn"}}` + "\n"
	if err := os.WriteFile(filepath.Join(sessDir, "2026-01-01T00-00-00Z_sess-cold-1.jsonl"), []byte(transcript), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
		t.Fatal(err)
	}
	waitForProviderPrepared(t, f.stream, "prep-warm-room")
	f.daemon.preparationWG.Wait()
	f.daemon.roomWarmupWG.Wait()
	if calls.Load() != 0 {
		t.Fatalf("warm room with session history triggered %d warmups, want 0", calls.Load())
	}
}

func TestRoomPrefixWarmupHardwareGateAndCacheInvalidation(t *testing.T) {
	boolPtr := func(v bool) *bool { return &v }
	const gib = uint64(1024 * 1024 * 1024)

	cases := []struct {
		name    string
		caps    localmodels.PolyStrataWarmupCapabilities
		hostRAM uint64
		wantRun bool
	}{
		{
			name:    "skips when all_cached is true",
			caps:    localmodels.PolyStrataWarmupCapabilities{Probed: true, AllCached: boolPtr(true), EphemeralTransactional: true},
			hostRAM: 16 * gib,
			wantRun: false,
		},
		{
			name:    "skips when prompt_per_second >= 600",
			caps:    localmodels.PolyStrataWarmupCapabilities{Probed: true, AllCached: boolPtr(false), PromptPerSecond: 650, EphemeralTransactional: true},
			hostRAM: 16 * gib,
			wantRun: false,
		},
		{
			name:    "runs when all_cached is false",
			caps:    localmodels.PolyStrataWarmupCapabilities{Probed: true, AllCached: boolPtr(false), PromptPerSecond: 200, EphemeralTransactional: true},
			hostRAM: 32 * gib,
			wantRun: true,
		},
		{
			name:    "runs on slow prefill < 500",
			caps:    localmodels.PolyStrataWarmupCapabilities{Probed: true, PromptPerSecond: 320, EphemeralTransactional: true},
			hostRAM: 64 * gib,
			wantRun: true,
		},
		{
			name:    "skips when ephemeral_transactional is false",
			caps:    localmodels.PolyStrataWarmupCapabilities{Probed: true, AllCached: boolPtr(false), PromptPerSecond: 200, EphemeralTransactional: false},
			hostRAM: 16 * gib,
			wantRun: false,
		},
		{
			name:    "skips when unprobed even on 16 GiB host",
			caps:    localmodels.PolyStrataWarmupCapabilities{Probed: false},
			hostRAM: 16 * gib,
			wantRun: false,
		},
		{
			name:    "runs on <= 24 GiB fallback when ephemeral_transactional is true",
			caps:    localmodels.PolyStrataWarmupCapabilities{Probed: true, EphemeralTransactional: true},
			hostRAM: 16 * gib,
			wantRun: true,
		},
		{
			name:    "skips on > 24 GiB fallback when ephemeral_transactional is true",
			caps:    localmodels.PolyStrataWarmupCapabilities{Probed: true, EphemeralTransactional: true},
			hostRAM: 64 * gib,
			wantRun: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			done := make(chan struct{}, 1)
			var calls atomic.Int32
			f := newPiRoomWarmupFixture(t, func(opts *Options) {
				opts.ProbeRoomWarmupCapabilities = func(context.Context, string) localmodels.PolyStrataWarmupCapabilities {
					return tc.caps
				}
				opts.HostRAMBytes = func() uint64 { return tc.hostRAM }
				opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
					calls.Add(1)
					select {
					case done <- struct{}{}:
					default:
					}
					return 300, nil
				}
			})
			cmd := piProviderPrepareCmd("prep-gate", "agent-1", "room-gate", true)
			if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
				t.Fatal(err)
			}
			waitForProviderPrepared(t, f.stream, "prep-gate")
			if tc.wantRun {
				select {
				case <-done:
				case <-time.After(2 * time.Second):
					t.Fatal("expected Layer-2 warmup to run")
				}
			} else {
				f.daemon.preparationWG.Wait()
				f.daemon.roomWarmupWG.Wait()
				if calls.Load() != 0 {
					t.Fatalf("calls = %d, want 0", calls.Load())
				}
			}
		})
	}

	t.Run("probe cache skips affirmative decisions and caches negative decisions for 30s until invalidation", func(t *testing.T) {
		var probes atomic.Int32
		var returnNegative atomic.Bool
		now := time.Unix(1_700_000_000, 0)
		var nowMu sync.Mutex
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.ProbeRoomWarmupCapabilities = func(context.Context, string) localmodels.PolyStrataWarmupCapabilities {
				probes.Add(1)
				if returnNegative.Load() {
					return localmodels.PolyStrataWarmupCapabilities{Probed: true, AllCached: boolPtr(false), EphemeralTransactional: false}
				}
				return localmodels.PolyStrataWarmupCapabilities{Probed: true, AllCached: boolPtr(false), EphemeralTransactional: true}
			}
		})
		f.daemon.now = func() time.Time {
			nowMu.Lock()
			defer nowMu.Unlock()
			return now
		}

		// Affirmative capability decisions are never cached.
		_ = f.daemon.probeRoomWarmupCapabilities(t.Context(), "localmodels/qwen3-32b")
		_ = f.daemon.probeRoomWarmupCapabilities(t.Context(), "localmodels/qwen3-32b")
		if probes.Load() != 2 {
			t.Fatalf("probes for affirmative results = %d, want 2 (uncached)", probes.Load())
		}

		// Negative/skip capability decisions are cached for 30s.
		returnNegative.Store(true)
		_ = f.daemon.probeRoomWarmupCapabilities(t.Context(), "localmodels/qwen3-32b")
		_ = f.daemon.probeRoomWarmupCapabilities(t.Context(), "localmodels/qwen3-32b")
		if probes.Load() != 3 {
			t.Fatalf("probes for negative results = %d, want 3 (cached)", probes.Load())
		}

		// InvalidateRoomPrefixWarmups clears the negative cache immediately.
		f.daemon.InvalidateRoomPrefixWarmups()
		_ = f.daemon.probeRoomWarmupCapabilities(t.Context(), "localmodels/qwen3-32b")
		if probes.Load() != 4 {
			t.Fatalf("probes after invalidate = %d, want 4", probes.Load())
		}

		// Negative cache expires after roomWarmupCapCacheTTL.
		nowMu.Lock()
		now = now.Add(roomWarmupCapCacheTTL + time.Second)
		nowMu.Unlock()
		_ = f.daemon.probeRoomWarmupCapabilities(t.Context(), "localmodels/qwen3-32b")
		if probes.Load() != 5 {
			t.Fatalf("probes after TTL = %d, want 5", probes.Load())
		}
	})
}

func TestRoomPrefixWarmupRequiresEphemeralTransactional(t *testing.T) {
	t.Run("skips poly.16-style /v1/status advertising only ephemeral_non_evicting without calling warmupRoomPrefix", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/v1/status" {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"service": "strata",
				"loaded": true,
				"all_cached": false,
				"ephemeral_non_evicting": true,
				"last_timings": {"prompt_per_second": 200.0},
				"machine": {"ram": {"used_gib": 9.2, "total_gib": 16.0}}
			}`))
		}))
		defer srv.Close()

		var calls atomic.Int32
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.ProbeRoomWarmupCapabilities = func(probeCtx context.Context, _ string) localmodels.PolyStrataWarmupCapabilities {
				return localmodels.ProbePolyStrataWarmupCapabilities(probeCtx, srv.Client(), srv.URL+"/v1", "")
			}
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				calls.Add(1)
				return 300, nil
			}
		})

		cmd := piProviderPrepareCmd("prep-poly16", "agent-1", "room-poly16", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		waitForProviderPrepared(t, f.stream, "prep-poly16")
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if calls.Load() != 0 {
			t.Fatalf("poly.16 server without ephemeral_transactional ran %d warmups, want 0", calls.Load())
		}
	})

	t.Run("warms once when /v1/status advertises ephemeral_transactional=true", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/v1/status" {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"service": "strata",
				"loaded": true,
				"all_cached": false,
				"ephemeral_non_evicting": true,
				"ephemeral_transactional": true,
				"last_timings": {"prompt_per_second": 200.0},
				"machine": {"ram": {"used_gib": 9.2, "total_gib": 16.0}}
			}`))
		}))
		defer srv.Close()

		var calls atomic.Int32
		done := make(chan struct{}, 1)
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.ProbeRoomWarmupCapabilities = func(probeCtx context.Context, _ string) localmodels.PolyStrataWarmupCapabilities {
				return localmodels.ProbePolyStrataWarmupCapabilities(probeCtx, srv.Client(), srv.URL+"/v1", "")
			}
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				calls.Add(1)
				select {
				case done <- struct{}{}:
				default:
				}
				return 300, nil
			}
		})

		cmd := piProviderPrepareCmd("prep-poly17", "agent-1", "room-poly17", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		waitForProviderPrepared(t, f.stream, "prep-poly17")
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("poly.17 server with ephemeral_transactional=true did not run Layer-2 warmup")
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if calls.Load() != 1 {
			t.Fatalf("poly.17 server ran %d warmups, want 1", calls.Load())
		}
	})
}

func TestRoomPrefixWarmupImmediateCancellationAndDedup(t *testing.T) {
	t.Run("cancels immediately on operation.start, model_invoke, agent stop, multi-agent fan-out, and invalidation", func(t *testing.T) {
		triggers := []struct {
			name    string
			trigger func(t *testing.T, f *piRoomWarmupFixture)
		}{
			{
				name: "operation.start",
				trigger: func(t *testing.T, f *piRoomWarmupFixture) {
					cmd := startFromPrepare(prepareCommand("op-start-1"))
					cmd.RuntimeType = "pi"
					cmd.ExecutionContextKey = string(mustJSON([]string{"meta", "agent-1", "room", "room-cancel"}))
					if err := f.daemon.handleOperationStart(t.Context(), f.stream, cmd); err != nil {
						t.Fatal(err)
					}
				},
			},
			{
				name: "model_invoke",
				trigger: func(t *testing.T, f *piRoomWarmupFixture) {
					invoker := &blockingRoomModelInvoker{started: make(chan struct{}), release: make(chan struct{})}
					f.daemon.modelInvoker = invoker
					cmd := protocol.Command{
						Type:            protocol.CommandModelInvoke,
						ProtocolVersion: protocol.Version,
						CommandID:       "cmd-mi-1",
						RunnerID:        "computer-1",
						TenantID:        "tenant-1",
						AgentID:         "agent-1",
						RuntimeType:     "pi",
						Payload: mustJSON(map[string]any{
							"invoke_id":        "mi-1",
							"mode":             provider.ModelInvokeText,
							"reasoning_effort": "low",
							"input":            "hello",
							"timeout_ms":       5000,
						}),
					}
					if err := f.daemon.handleModelInvoke(t.Context(), f.stream, cmd); err != nil {
						t.Fatal(err)
					}
					close(invoker.release)
				},
			},
			{
				name: "session_compact",
				trigger: func(t *testing.T, f *piRoomWarmupFixture) {
					compactStarted := make(chan struct{})
					compactRelease := make(chan struct{})
					f.daemon.takeParkedSession = func(string, string) parkedSession {
						return blockingCompactSession{started: compactStarted, release: compactRelease}
					}
					cmd := protocol.Command{
						Type:                protocol.CommandSessionCompact,
						ProtocolVersion:     protocol.Version,
						CommandID:           "cmd-compact-1",
						RunnerID:            "computer-1",
						TenantID:            "tenant-1",
						AgentID:             "agent-1",
						RuntimeType:         "pi",
						ExecutionContextKey: string(mustJSON([]string{"meta", "agent-1", "room", "room-other-compact"})),
						Payload:             mustJSON(map[string]any{"compact_id": "compact-1"}),
					}
					if err := f.daemon.handleSessionCompact(t.Context(), f.stream, cmd); err != nil {
						t.Fatal(err)
					}
					close(compactRelease)
				},
			},
			{
				name: "agent_stop",
				trigger: func(t *testing.T, f *piRoomWarmupFixture) {
					if err := f.daemon.StopAgentRunner(t.Context(), "agent-1"); err != nil {
						t.Fatal(err)
					}
				},
			},
			{
				name: "multi_agent_fanout",
				trigger: func(_ *testing.T, f *piRoomWarmupFixture) {
					f.daemon.recordRoomPresencePrepare(string(mustJSON([]string{"meta", "agent-2", "room", "room-cancel"})), "pi", "localmodels/qwen3-32b", false, 0)
				},
			},
			{
				name: "invalidate",
				trigger: func(_ *testing.T, f *piRoomWarmupFixture) {
					f.daemon.InvalidateRoomPrefixWarmups()
				},
			},
		}

		for _, tc := range triggers {
			t.Run(tc.name, func(t *testing.T) {
				started := make(chan struct{}, 1)
				canceled := make(chan struct{}, 1)
				f := newPiRoomWarmupFixture(t, func(opts *Options) {
					opts.WarmupRoomPrefix = func(ctx context.Context, _ RoomPrefixWarmupRequest) (int, error) {
						started <- struct{}{}
						<-ctx.Done()
						canceled <- struct{}{}
						return 0, ctx.Err()
					}
				})
				cmd := piProviderPrepareCmd("prep-cancel-"+tc.name, "agent-1", "room-cancel", true)
				if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
					t.Fatal(err)
				}
				select {
				case <-started:
				case <-time.After(2 * time.Second):
					t.Fatal("warmup did not start")
				}
				tc.trigger(t, f)
				select {
				case <-canceled:
				case <-time.After(2 * time.Second):
					t.Fatalf("warmup was not canceled by %s", tc.name)
				}
			})
		}
	})

	t.Run("dedups identical fingerprint within 5m TTL and clears on InvalidateRoomPrefixWarmups", func(t *testing.T) {
		var calls atomic.Int32
		done := make(chan struct{}, 4)
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				calls.Add(1)
				done <- struct{}{}
				return 512, nil
			}
		})
		f.daemon.touchParkedResident = func(string, string) bool { return true }

		cmd1 := piProviderPrepareCmd("prep-dedup-1", "agent-1", "room-dedup", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd1); err != nil {
			t.Fatal(err)
		}
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("first warmup did not run")
		}
		// Wait for preparation and fingerprint recording to complete after warmupFn returns.
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		// Second call with identical fingerprint within 5m TTL skips.
		cmd2 := piProviderPrepareCmd("prep-dedup-2", "agent-1", "room-dedup", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd2); err != nil {
			t.Fatal(err)
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if calls.Load() != 1 {
			t.Fatalf("calls = %d after dedup, want 1", calls.Load())
		}

		// After InvalidateRoomPrefixWarmups, same fingerprint runs again.
		f.daemon.InvalidateRoomPrefixWarmups()
		cmd3 := piProviderPrepareCmd("prep-dedup-3", "agent-1", "room-dedup", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd3); err != nil {
			t.Fatal(err)
		}
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("warmup did not re-run after invalidation")
		}
		if calls.Load() != 2 {
			t.Fatalf("calls = %d after invalidation, want 2", calls.Load())
		}
	})

	t.Run("tracks latest warmed fingerprint per model across cache hits, pre-admission skips, and admission retirement", func(t *testing.T) {
		const model = "localmodels/qwen3-32b"
		roomAKey := string(mustJSON([]string{"meta", "agent-1", "room", "room-aba-a"}))
		roomBKey := string(mustJSON([]string{"meta", "agent-1", "room", "room-aba-b"}))

		type abaHarness struct {
			fixture           *piRoomWarmupFixture
			fpA               string
			fpB               string
			nowMu             sync.Mutex
			now               time.Time
			orderMu           sync.Mutex
			order             []string
			probeCalls        atomic.Int32
			skipProbe         atomic.Bool
			blockNextProbe    atomic.Bool
			probeEntered      chan context.Context
			releaseProbe      chan struct{}
			closeReleaseProbe func()
			bTokens           int
			bErr              error
			blockBInWarmup    atomic.Bool
			bWarmupEntered    chan context.Context
			bCanceled         atomic.Bool
		}

		newABAHarness := func(t *testing.T) *abaHarness {
			t.Helper()
			h := &abaHarness{
				bTokens:        420,
				now:            time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC),
				probeEntered:   make(chan context.Context, 4),
				releaseProbe:   make(chan struct{}),
				bWarmupEntered: make(chan context.Context, 4),
			}
			var releaseProbeOnce sync.Once
			h.closeReleaseProbe = func() { releaseProbeOnce.Do(func() { close(h.releaseProbe) }) }

			var baseSpec provider.OperationSpec
			specFor := func(contextKey string) provider.OperationSpec {
				spec := baseSpec
				spec.SystemPrompt = baseSpec.SystemPrompt + "\nContext: " + contextKey
				return spec
			}
			fingerprintFor := func(d *Daemon, contextKey string) string {
				spec := specFor(contextKey)
				effectivePrompt := native.EffectivePiSystemPrompt(native.RunSpec{
					Dir:                spec.WorkingDirectory,
					Model:              spec.Model,
					DefaultModel:       spec.DefaultModel,
					ContextWindow:      spec.ContextWindow,
					DisableMicroPrefix: d.executor.DisableMicroPrefix,
					SystemPrompt:       spec.SystemPrompt,
				})
				return roomPrefixWarmupFingerprint(spec.Model, spec.ThinkingLevel, spec.WorkingDirectory, "", spec.ContextSkillDigest, effectivePrompt)
			}

			boolFalse := false
			h.fixture = newPiRoomWarmupFixture(t, func(opts *Options) {
				opts.OperationResolver = roomWarmupResolverFunc(func(_ context.Context, cmd protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
					return specFor(cmd.ExecutionContextKey), nil
				})
				opts.ProbeRoomWarmupCapabilities = func(probeCtx context.Context, _ string) localmodels.PolyStrataWarmupCapabilities {
					h.probeCalls.Add(1)
					if h.blockNextProbe.CompareAndSwap(true, false) {
						h.probeEntered <- probeCtx
						<-h.releaseProbe
					}
					if h.skipProbe.Load() {
						return localmodels.PolyStrataWarmupCapabilities{
							Probed:                 true,
							AllCached:              &boolFalse,
							EphemeralTransactional: false,
							PromptPerSecond:        220,
							RAMTotalGiB:            16,
						}
					}
					return localmodels.PolyStrataWarmupCapabilities{
						Probed:                 true,
						AllCached:              &boolFalse,
						EphemeralTransactional: true,
						PromptPerSecond:        220,
						RAMTotalGiB:            16,
					}
				}
				opts.WarmupRoomPrefix = func(ctx context.Context, req RoomPrefixWarmupRequest) (int, error) {
					if strings.Contains(req.SystemPrompt, roomAKey) {
						h.orderMu.Lock()
						h.order = append(h.order, "A")
						h.orderMu.Unlock()
						return 410, nil
					}
					if strings.Contains(req.SystemPrompt, roomBKey) {
						h.orderMu.Lock()
						h.order = append(h.order, "B")
						h.orderMu.Unlock()
						if h.blockBInWarmup.Load() {
							h.bWarmupEntered <- ctx
							<-ctx.Done()
							h.bCanceled.Store(true)
							return 0, ctx.Err()
						}
						return h.bTokens, h.bErr
					}
					return 0, errors.New("unexpected warmup room")
				}
			})
			t.Cleanup(h.closeReleaseProbe)
			baseSpec = h.fixture.spec
			h.fixture.daemon.touchParkedResident = func(string, string) bool { return true }
			h.fixture.daemon.now = func() time.Time {
				h.nowMu.Lock()
				defer h.nowMu.Unlock()
				return h.now
			}
			h.fpA = fingerprintFor(h.fixture.daemon, roomAKey)
			h.fpB = fingerprintFor(h.fixture.daemon, roomBKey)
			return h
		}

		advance := func(h *abaHarness, delta time.Duration) {
			h.nowMu.Lock()
			h.now = h.now.Add(delta)
			h.nowMu.Unlock()
		}
		getOrder := func(h *abaHarness) []string {
			h.orderMu.Lock()
			defer h.orderMu.Unlock()
			return append([]string(nil), h.order...)
		}
		assertOrder := func(t *testing.T, h *abaHarness, want ...string) {
			t.Helper()
			got := getOrder(h)
			if len(got) != len(want) {
				t.Fatalf("warmup order = %v, want %v", got, want)
			}
			for i := range want {
				if got[i] != want[i] {
					t.Fatalf("warmup order = %v, want %v", got, want)
				}
			}
		}
		assertLatestFP := func(t *testing.T, d *Daemon, wantFP string) {
			t.Helper()
			d.roomWarmupMu.Lock()
			entry, ok := d.roomWarmupWarmed[model]
			count := len(d.roomWarmupWarmed)
			d.roomWarmupMu.Unlock()
			if count != 1 || !ok || entry.fingerprint != wantFP {
				t.Fatalf("roomWarmupWarmed count=%d ok=%v fp=%q, want 1 true %q", count, ok, entry.fingerprint, wantFP)
			}
		}
		assertNoWarmedFP := func(t *testing.T, d *Daemon) {
			t.Helper()
			d.roomWarmupMu.Lock()
			count := len(d.roomWarmupWarmed)
			d.roomWarmupMu.Unlock()
			if count != 0 {
				t.Fatalf("roomWarmupWarmed count=%d, want 0", count)
			}
		}
		waitForLatestSeq := func(t *testing.T, d *Daemon, wantSeq uint64) uint64 {
			t.Helper()
			deadline := time.Now().Add(2 * time.Second)
			for {
				d.roomWarmupMu.Lock()
				got := d.roomWarmupLatestSeq
				d.roomWarmupMu.Unlock()
				if got >= wantSeq {
					return got
				}
				if time.Now().After(deadline) {
					t.Fatalf("roomWarmupLatestSeq = %d, want >= %d", got, wantSeq)
				}
				time.Sleep(2 * time.Millisecond)
			}
		}
		runCompose := func(t *testing.T, h *abaHarness, cmd protocol.Command) {
			t.Helper()
			if err := h.fixture.daemon.handleProviderPrepare(t.Context(), h.fixture.stream, cmd); err != nil {
				t.Fatal(err)
			}
			h.fixture.daemon.preparationWG.Wait()
			h.fixture.daemon.roomWarmupWG.Wait()
		}

		t.Run("A -> A warms once and A -> B -> A sequential re-warms A", func(t *testing.T) {
			h := newABAHarness(t)
			runCompose(t, h, piProviderPrepareCmdWithModel("prep-aba-a1", "agent-1", "room-aba-a", model, true))
			assertOrder(t, h, "A")
			assertLatestFP(t, h.fixture.daemon, h.fpA)

			advance(h, 20*time.Second)
			runCompose(t, h, piProviderPrepareCmdWithModel("prep-aba-a2", "agent-1", "room-aba-a", model, true))
			assertOrder(t, h, "A")
			assertLatestFP(t, h.fixture.daemon, h.fpA)

			advance(h, 20*time.Second)
			runCompose(t, h, piProviderPrepareCmdWithModel("prep-aba-b1", "agent-1", "room-aba-b", model, true))
			assertOrder(t, h, "A", "B")
			assertLatestFP(t, h.fixture.daemon, h.fpB)

			advance(h, 20*time.Second)
			runCompose(t, h, piProviderPrepareCmdWithModel("prep-aba-a3", "agent-1", "room-aba-a", model, true))
			assertOrder(t, h, "A", "B", "A")
			assertLatestFP(t, h.fixture.daemon, h.fpA)
		})

		t.Run("A -> B pre-admission probe skip -> A keeps A cached", func(t *testing.T) {
			h := newABAHarness(t)
			runCompose(t, h, piProviderPrepareCmdWithModel("prep-skip-a1", "agent-1", "room-aba-a", model, true))
			assertOrder(t, h, "A")
			assertLatestFP(t, h.fixture.daemon, h.fpA)
			if h.probeCalls.Load() != 1 {
				t.Fatalf("probeCalls after A1 = %d, want 1", h.probeCalls.Load())
			}

			// B skips in capability probe before warmupFn admission, so A stays cached.
			h.skipProbe.Store(true)
			advance(h, 10*time.Second)
			runCompose(t, h, piProviderPrepareCmdWithModel("prep-skip-b1", "agent-1", "room-aba-b", model, true))
			assertOrder(t, h, "A")
			assertLatestFP(t, h.fixture.daemon, h.fpA)
			if h.probeCalls.Load() != 2 {
				t.Fatalf("probeCalls after B probe skip = %d, want 2", h.probeCalls.Load())
			}

			// Expire the 30s negative probe cache while staying inside the 5m warmed TTL;
			// returning to A hits the warmed cache directly with 0 probes and 0 prefill.
			h.skipProbe.Store(false)
			advance(h, roomWarmupCapCacheTTL+time.Second)
			runCompose(t, h, piProviderPrepareCmdWithModel("prep-skip-a2", "agent-1", "room-aba-a", model, true))
			assertOrder(t, h, "A")
			assertLatestFP(t, h.fixture.daemon, h.fpA)
			if h.probeCalls.Load() != 2 {
				t.Fatalf("probeCalls after A cache hit = %d, want 2", h.probeCalls.Load())
			}
		})

		t.Run("A -> B canceled in probe before warmupFn -> A keeps A cached", func(t *testing.T) {
			h := newABAHarness(t)
			runCompose(t, h, piProviderPrepareCmdWithModel("prep-precancel-a1", "agent-1", "room-aba-a", model, true))
			assertOrder(t, h, "A")
			assertLatestFP(t, h.fixture.daemon, h.fpA)

			h.blockNextProbe.Store(true)
			advance(h, 10*time.Second)
			if err := h.fixture.daemon.handleProviderPrepare(t.Context(), h.fixture.stream, piProviderPrepareCmdWithModel("prep-precancel-b1", "agent-1", "room-aba-b", model, true)); err != nil {
				t.Fatal(err)
			}
			var probeCtx context.Context
			select {
			case probeCtx = <-h.probeEntered:
			case <-time.After(2 * time.Second):
				t.Fatal("B did not enter probe")
			}
			h.fixture.daemon.cancelRoomPrefixWarmup()
			select {
			case <-probeCtx.Done():
			case <-time.After(2 * time.Second):
				t.Fatal("B probeCtx was not canceled")
			}
			h.closeReleaseProbe()
			h.fixture.daemon.preparationWG.Wait()
			h.fixture.daemon.roomWarmupWG.Wait()

			assertOrder(t, h, "A")
			assertLatestFP(t, h.fixture.daemon, h.fpA)

			advance(h, 10*time.Second)
			runCompose(t, h, piProviderPrepareCmdWithModel("prep-precancel-a2", "agent-1", "room-aba-a", model, true))
			assertOrder(t, h, "A")
			assertLatestFP(t, h.fixture.daemon, h.fpA)
		})

		t.Run("A -> B held sending receipt -> return to A -> release B rejects B", func(t *testing.T) {
			h := newABAHarness(t)
			runCompose(t, h, piProviderPrepareCmdWithModel("prep-receipt-a1", "agent-1", "room-aba-a", model, true))
			assertOrder(t, h, "A")
			assertLatestFP(t, h.fixture.daemon, h.fpA)

			receiptBlocked := make(chan struct{})
			releaseReceipt := make(chan struct{})
			var releaseOnce sync.Once
			closeReleaseReceipt := func() { releaseOnce.Do(func() { close(releaseReceipt) }) }
			t.Cleanup(closeReleaseReceipt)

			wrappedStream := &interceptProviderPreparedStream{
				fakeStream:      h.fixture.stream,
				targetPrepareID: "prep-receipt-b1",
				blocked:         receiptBlocked,
				release:         releaseReceipt,
			}

			advance(h, 10*time.Second)
			if err := h.fixture.daemon.handleProviderPrepare(t.Context(), wrappedStream, piProviderPrepareCmdWithModel("prep-receipt-b1", "agent-1", "room-aba-b", model, true)); err != nil {
				t.Fatal(err)
			}
			select {
			case <-receiptBlocked:
			case <-time.After(2 * time.Second):
				t.Fatal("B did not block in sendProviderPrepared")
			}

			// Return to A while B is blocked sending its receipt; A's cache hit must advance roomWarmupLatestSeq.
			advance(h, 10*time.Second)
			if err := h.fixture.daemon.handleProviderPrepare(t.Context(), wrappedStream, piProviderPrepareCmdWithModel("prep-receipt-a2", "agent-1", "room-aba-a", model, true)); err != nil {
				t.Fatal(err)
			}
			waitForProviderPrepared(t, h.fixture.stream, "prep-receipt-a2")
			if seq := waitForLatestSeq(t, h.fixture.daemon, 3); seq != 3 {
				t.Fatalf("roomWarmupLatestSeq after A cache hit = %d, want 3", seq)
			}

			// Releasing B must be rejected as stale (composeSeq 2 < latestSeq 3).
			closeReleaseReceipt()
			waitForProviderPrepared(t, h.fixture.stream, "prep-receipt-b1")
			h.fixture.daemon.preparationWG.Wait()
			h.fixture.daemon.roomWarmupWG.Wait()

			assertOrder(t, h, "A")
			assertLatestFP(t, h.fixture.daemon, h.fpA)
		})

		t.Run("A -> B held in debounce -> return to A cancels B and advances seq", func(t *testing.T) {
			h := newABAHarness(t)
			runCompose(t, h, piProviderPrepareCmdWithModel("prep-debounce-a1", "agent-1", "room-aba-a", model, true))
			assertOrder(t, h, "A")
			assertLatestFP(t, h.fixture.daemon, h.fpA)
			if h.probeCalls.Load() != 1 {
				t.Fatalf("probeCalls after A1 = %d, want 1", h.probeCalls.Load())
			}

			// Hold B inside a long debounce so A's cache hit cancels it before probing.
			h.fixture.daemon.roomWarmupDebounce = 5 * time.Second
			advance(h, 10*time.Second)
			if err := h.fixture.daemon.handleProviderPrepare(t.Context(), h.fixture.stream, piProviderPrepareCmdWithModel("prep-debounce-b1", "agent-1", "room-aba-b", model, true)); err != nil {
				t.Fatal(err)
			}
			waitForProviderPrepared(t, h.fixture.stream, "prep-debounce-b1")
			h.fixture.daemon.preparationWG.Wait()
			if seq := waitForLatestSeq(t, h.fixture.daemon, 2); seq != 2 {
				t.Fatalf("roomWarmupLatestSeq while B debounces = %d, want 2", seq)
			}

			advance(h, 10*time.Second)
			if err := h.fixture.daemon.handleProviderPrepare(t.Context(), h.fixture.stream, piProviderPrepareCmdWithModel("prep-debounce-a2", "agent-1", "room-aba-a", model, true)); err != nil {
				t.Fatal(err)
			}
			waitForProviderPrepared(t, h.fixture.stream, "prep-debounce-a2")
			h.fixture.daemon.preparationWG.Wait()

			warmupsSettled := make(chan struct{})
			go func() {
				h.fixture.daemon.roomWarmupWG.Wait()
				close(warmupsSettled)
			}()
			select {
			case <-warmupsSettled:
			case <-time.After(2 * time.Second):
				t.Fatal("A cache hit did not cancel B waiting in debounce")
			}

			if seq := waitForLatestSeq(t, h.fixture.daemon, 3); seq != 3 {
				t.Fatalf("roomWarmupLatestSeq after A cache hit = %d, want 3", seq)
			}
			if h.probeCalls.Load() != 1 {
				t.Fatalf("probeCalls = %d, want 1 (B canceled before probe)", h.probeCalls.Load())
			}
			assertOrder(t, h, "A")
			assertLatestFP(t, h.fixture.daemon, h.fpA)
		})

		t.Run("A -> B held in probe -> return to A cancels B and advances seq", func(t *testing.T) {
			h := newABAHarness(t)
			runCompose(t, h, piProviderPrepareCmdWithModel("prep-probe-a1", "agent-1", "room-aba-a", model, true))
			assertOrder(t, h, "A")
			assertLatestFP(t, h.fixture.daemon, h.fpA)

			h.blockNextProbe.Store(true)
			advance(h, 10*time.Second)
			if err := h.fixture.daemon.handleProviderPrepare(t.Context(), h.fixture.stream, piProviderPrepareCmdWithModel("prep-probe-b1", "agent-1", "room-aba-b", model, true)); err != nil {
				t.Fatal(err)
			}
			var bProbeCtx context.Context
			select {
			case bProbeCtx = <-h.probeEntered:
			case <-time.After(2 * time.Second):
				t.Fatal("B did not enter probe")
			}

			// Return to A while B is blocked in probe; A's cache hit cancels B and advances seq.
			advance(h, 10*time.Second)
			if err := h.fixture.daemon.handleProviderPrepare(t.Context(), h.fixture.stream, piProviderPrepareCmdWithModel("prep-probe-a2", "agent-1", "room-aba-a", model, true)); err != nil {
				t.Fatal(err)
			}
			select {
			case <-bProbeCtx.Done():
			case <-time.After(2 * time.Second):
				t.Fatal("A cache hit did not cancel B blocked in probe")
			}

			h.closeReleaseProbe()
			h.fixture.daemon.preparationWG.Wait()
			h.fixture.daemon.roomWarmupWG.Wait()

			if seq := waitForLatestSeq(t, h.fixture.daemon, 3); seq != 3 {
				t.Fatalf("roomWarmupLatestSeq after A cache hit = %d, want 3", seq)
			}
			assertOrder(t, h, "A")
			assertLatestFP(t, h.fixture.daemon, h.fpA)
		})

		t.Run("A -> B admitted into warmupFn and held -> return to A cancels B and re-warms A", func(t *testing.T) {
			h := newABAHarness(t)
			runCompose(t, h, piProviderPrepareCmdWithModel("prep-held-a1", "agent-1", "room-aba-a", model, true))
			assertOrder(t, h, "A")
			assertLatestFP(t, h.fixture.daemon, h.fpA)

			h.blockBInWarmup.Store(true)
			advance(h, 10*time.Second)
			if err := h.fixture.daemon.handleProviderPrepare(t.Context(), h.fixture.stream, piProviderPrepareCmdWithModel("prep-held-b1", "agent-1", "room-aba-b", model, true)); err != nil {
				t.Fatal(err)
			}
			var bWarmupCtx context.Context
			select {
			case bWarmupCtx = <-h.bWarmupEntered:
			case <-time.After(2 * time.Second):
				t.Fatal("B did not enter warmupFn")
			}
			// A's cached fingerprint must already be retired on B's admission to warmupFn.
			assertNoWarmedFP(t, h.fixture.daemon)

			advance(h, 10*time.Second)
			if err := h.fixture.daemon.handleProviderPrepare(t.Context(), h.fixture.stream, piProviderPrepareCmdWithModel("prep-held-a2", "agent-1", "room-aba-a", model, true)); err != nil {
				t.Fatal(err)
			}
			select {
			case <-bWarmupCtx.Done():
			case <-time.After(2 * time.Second):
				t.Fatal("returning to A did not cancel held B in warmupFn")
			}
			h.fixture.daemon.preparationWG.Wait()
			h.fixture.daemon.roomWarmupWG.Wait()

			if !h.bCanceled.Load() {
				t.Fatal("held B in warmupFn did not observe cancellation")
			}
			assertOrder(t, h, "A", "B", "A")
			assertLatestFP(t, h.fixture.daemon, h.fpA)
		})

		for _, tc := range []struct {
			name string
			err  error
		}{
			{"failure", errors.New("transient warmup error")},
			{"zero tokens", nil},
		} {
			t.Run("A -> B prefill with "+tc.name+" -> A re-warms", func(t *testing.T) {
				h := newABAHarness(t)
				h.bTokens, h.bErr = 0, tc.err
				runCompose(t, h, piProviderPrepareCmd("prep-a1", "agent-1", "room-aba-a", true))
				assertOrder(t, h, "A")
				assertLatestFP(t, h.fixture.daemon, h.fpA)

				advance(h, 20*time.Second)
				runCompose(t, h, piProviderPrepareCmd("prep-b1", "agent-1", "room-aba-b", true))
				assertOrder(t, h, "A", "B")
				assertNoWarmedFP(t, h.fixture.daemon)

				advance(h, 20*time.Second)
				runCompose(t, h, piProviderPrepareCmd("prep-a2", "agent-1", "room-aba-a", true))
				assertOrder(t, h, "A", "B", "A")
				assertLatestFP(t, h.fixture.daemon, h.fpA)
			})
		}

		t.Run("A -> B admitted into warmupFn and canceled -> return to A re-warms A", func(t *testing.T) {
			h := newABAHarness(t)
			runCompose(t, h, piProviderPrepareCmdWithModel("prep-cancel-a1", "agent-1", "room-aba-a", model, true))
			assertOrder(t, h, "A")
			assertLatestFP(t, h.fixture.daemon, h.fpA)

			h.blockBInWarmup.Store(true)
			advance(h, 20*time.Second)
			if err := h.fixture.daemon.handleProviderPrepare(t.Context(), h.fixture.stream, piProviderPrepareCmdWithModel("prep-cancel-b1", "agent-1", "room-aba-b", model, true)); err != nil {
				t.Fatal(err)
			}
			var bWarmupCtx context.Context
			select {
			case bWarmupCtx = <-h.bWarmupEntered:
			case <-time.After(2 * time.Second):
				t.Fatal("B did not enter warmupFn")
			}
			assertNoWarmedFP(t, h.fixture.daemon)

			h.fixture.daemon.cancelRoomPrefixWarmup()
			select {
			case <-bWarmupCtx.Done():
			case <-time.After(2 * time.Second):
				t.Fatal("B warmupCtx was not canceled")
			}
			h.fixture.daemon.preparationWG.Wait()
			h.fixture.daemon.roomWarmupWG.Wait()
			h.blockBInWarmup.Store(false)
			if !h.bCanceled.Load() {
				t.Fatal("B did not observe cancellation in warmupFn")
			}
			assertNoWarmedFP(t, h.fixture.daemon)

			advance(h, 20*time.Second)
			runCompose(t, h, piProviderPrepareCmdWithModel("prep-cancel-a2", "agent-1", "room-aba-a", model, true))
			assertOrder(t, h, "A", "B", "A")
			assertLatestFP(t, h.fixture.daemon, h.fpA)
		})
	})
}

func TestPrefixWarmupRunnerWarmupRoomPrefix(t *testing.T) {
	workDir := t.TempDir()
	skillsDir := filepath.Join(workDir, ".agents", "skills")
	if err := os.MkdirAll(skillsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	var (
		gotOpts         native.PiPrefixWarmupOptions
		gotPin          native.StrataPinSpec
		gotInstructions string
		gotModel        string
		gotEffort       string
		mcpClosed       bool
	)
	runner := &PrefixWarmupRunner{
		ManagedMCPExtension: "/fake/pi-mcp.mjs",
		TempBase:            t.TempDir(),
		PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
			return lingercontext.ProviderInstallation{ExecutablePath: "/fake/pi"}, true
		},
		WarmupMCPServers: func(context.Context) (json.RawMessage, func(), error) {
			return json.RawMessage(`{"mcpServers":{"computer":{"type":"http","url":"http://127.0.0.1:4321"}}}`), func() {
				mcpClosed = true
			}, nil
		},
		RunRoomWarmup: func(_ context.Context, _ native.Profile, opts native.PiPrefixWarmupOptions, instructionsFile, model, effort string, pin native.StrataPinSpec, _ json.RawMessage) (int, error) {
			gotOpts = opts
			gotPin = pin
			gotModel = model
			gotEffort = effort
			raw, err := os.ReadFile(instructionsFile)
			if err != nil {
				return 0, err
			}
			gotInstructions = string(raw)
			return 640, nil
		},
	}

	tokens, err := runner.WarmupRoomPrefix(t.Context(), RoomPrefixWarmupRequest{
		Model:        "localmodels/qwen3-32b",
		Effort:       "low",
		Engine:       "polystrata",
		WorkingDir:   workDir,
		SkillsDir:    skillsDir,
		SystemPrompt: "Room instructions body",
	})
	if err != nil {
		t.Fatalf("WarmupRoomPrefix: %v", err)
	}
	if tokens != 640 {
		t.Fatalf("tokens = %d, want 640", tokens)
	}
	if !mcpClosed {
		t.Fatal("WarmupMCPServers close callback was not invoked")
	}
	if gotPin != (native.StrataPinSpec{Name: "linger-room-ephemeral", PrefillOnly: true, Resident: "cache", RequireTransactional: true}) {
		t.Fatalf("pin = %+v", gotPin)
	}
	if gotOpts.WorkDir != workDir || gotOpts.SkillsDir != skillsDir || gotOpts.ScratchDir == "" || gotOpts.ScratchDir == workDir {
		t.Fatalf("opts = %+v", gotOpts)
	}
	if gotInstructions != "Room instructions body" || gotModel != "localmodels/qwen3-32b" || gotEffort != "low" {
		t.Fatalf("got=(%q, %q, %q)", gotInstructions, gotModel, gotEffort)
	}
	// Scratch directory should be cleaned up on return.
	if _, statErr := os.Stat(gotOpts.ScratchDir); !os.IsNotExist(statErr) {
		t.Fatalf("scratchDir %q was not removed", gotOpts.ScratchDir)
	}
}

func TestRoomPrefixWarmupParkedResidentIsTrackedAndReadOnly(t *testing.T) {
	t.Run("skips ensureContextView and PrepareProvider and schedules PolyStrata warmup", func(t *testing.T) {
		var viewFetches atomic.Int32
		contentServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			viewFetches.Add(1)
			http.Error(w, "must not fetch view", http.StatusInternalServerError)
		}))
		defer contentServer.Close()

		got := make(chan RoomPrefixWarmupRequest, 1)
		views := openTestViews(t)
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.ContextViews = views
			opts.WarmupRoomPrefix = func(_ context.Context, req RoomPrefixWarmupRequest) (int, error) {
				got <- req
				return 420, nil
			}
		})
		contentURL := contentServer.URL
		f.daemon.contentURL.Store(&contentURL)
		f.daemon.touchParkedResident = func(string, string) bool { return true }

		cmd := piProviderPrepareCmd("prep-parked-ro", "agent-1", "room-parked-ro", true)
		cmd.ContextViewRef = mustJSON(lingercontext.ViewRef{ViewDigest: strings.Repeat("b", 64)})
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		receipt := waitForProviderPrepared(t, f.stream, "prep-parked-ro")
		if receipt["outcome"] != "already_ready" {
			t.Fatalf("receipt = %+v, want already_ready", receipt)
		}
		select {
		case req := <-got:
			if req.Model != "localmodels/qwen3-32b" || req.WorkingDir != f.workDir {
				t.Fatalf("req = %+v", req)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("parked-resident compose did not schedule Layer-2 warmup")
		}
		if viewFetches.Load() != 0 {
			t.Fatalf("ensureContextView fetched %d times on parked resident, want 0", viewFetches.Load())
		}
		if execs := f.backend.executions(); len(execs) != 0 {
			t.Fatalf("PrepareProvider ran %d times on parked resident, want 0", len(execs))
		}
	})

	t.Run("skips ensureModelGateway and warmup for BYOK Pi models", func(t *testing.T) {
		source := &gatewayModelSource{}
		var warmupCalls atomic.Int32
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.ModelSource = source
			opts.LocalModels = fakePolyStrataLibrary{engine: ""}
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 400, nil
			}
		})
		byokSpec := f.spec
		byokSpec.Model = "localmodels-byok/gpt-4o-mini"
		byokSpec.LocalEngine = ""
		f.daemon.operationResolver = piRoomWarmupResolver{spec: byokSpec}
		f.daemon.touchParkedResident = func(string, string) bool { return true }

		cmd := piProviderPrepareCmd("prep-parked-byok", "agent-1", "room-parked-byok", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		receipt := waitForProviderPrepared(t, f.stream, "prep-parked-byok")
		if receipt["outcome"] != "already_ready" {
			t.Fatalf("receipt = %+v, want already_ready", receipt)
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if len(source.runtime) != 0 {
			t.Fatalf("ensureModelGateway called %v on parked BYOK compose, want none", source.runtime)
		}
		if warmupCalls.Load() != 0 {
			t.Fatalf("BYOK parked compose scheduled %d warmups, want 0", warmupCalls.Load())
		}
		if execs := f.backend.executions(); len(execs) != 0 {
			t.Fatalf("PrepareProvider ran %d times on parked resident, want 0", len(execs))
		}
	})

	for _, tc := range []struct {
		name   string
		cancel func(t *testing.T, d *Daemon)
	}{
		{
			name: "StopAgentRunner",
			cancel: func(t *testing.T, d *Daemon) {
				if err := d.StopAgentRunner(t.Context(), "agent-1"); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "Drain",
			cancel: func(_ *testing.T, d *Daemon) {
				d.Drain()
			},
		},
	} {
		t.Run("tracked in d.providerPrepares and canceled on "+tc.name, func(t *testing.T) {
			var warmupCalls atomic.Int32
			resolver := &blockingRoomWarmupResolver{
				started:  make(chan struct{}),
				canceled: make(chan struct{}),
				release:  make(chan struct{}),
			}
			f := newPiRoomWarmupFixture(t, func(opts *Options) {
				opts.OperationResolver = resolver
				opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
					warmupCalls.Add(1)
					return 400, nil
				}
			})
			resolver.spec = f.spec
			f.daemon.touchParkedResident = func(string, string) bool { return true }

			cmd := piProviderPrepareCmd("prep-parked-cancel-"+tc.name, "agent-1", "room-parked-cancel", true)
			if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
				t.Fatal(err)
			}
			select {
			case <-resolver.started:
			case <-time.After(2 * time.Second):
				t.Fatal("parked-only resolve did not start")
			}
			if f.daemon.providerPrepareInFlight(cmd.ExecutionContextKey) {
				t.Fatal("parked-resident compose prepare reported providerPrepareInFlight=true, want false")
			}
			f.daemon.providerPrepareMu.Lock()
			tracked := f.daemon.providerPrepares[cmd.ExecutionContextKey]
			f.daemon.providerPrepareMu.Unlock()
			if tracked == nil || !tracked.parkedOnly {
				t.Fatalf("tracked prepare entry = %+v, want non-nil parkedOnly entry", tracked)
			}

			tc.cancel(t, f.daemon)

			f.daemon.providerPrepareMu.Lock()
			afterCancel := f.daemon.providerPrepares[cmd.ExecutionContextKey]
			f.daemon.providerPrepareMu.Unlock()
			if afterCancel != nil {
				t.Fatal("canceled parked-resident prepare still present in d.providerPrepares")
			}

			select {
			case <-resolver.canceled:
			case <-time.After(2 * time.Second):
				t.Fatalf("parked-resident compose resolve was not canceled by %s", tc.name)
			}
			receipt := waitForProviderPrepared(t, f.stream, "prep-parked-cancel-"+tc.name)
			if receipt["outcome"] != "canceled" {
				t.Fatalf("receipt = %+v, want canceled", receipt)
			}
			if f.daemon.providerPrepareInFlight(cmd.ExecutionContextKey) {
				t.Fatal("canceled parked-resident prepare reported providerPrepareInFlight=true")
			}
			f.daemon.preparationWG.Wait()
			f.daemon.roomWarmupWG.Wait()
			if warmupCalls.Load() != 0 {
				t.Fatalf("canceled parked-resident prepare scheduled %d warmups, want 0", warmupCalls.Load())
			}
		})
	}
}

func TestRoomPrefixWarmupDefaultModelFallback(t *testing.T) {
	for _, tc := range []struct {
		name      string
		specModel string
	}{
		{name: "empty model", specModel: ""},
		{name: "pi-default model", specModel: "pi-default"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := make(chan RoomPrefixWarmupRequest, 1)
			f := newPiRoomWarmupFixture(t, func(opts *Options) {
				opts.LocalModels = fakePolyStrataLibrary{
					engine:        "polystrata",
					contextWindow: 65536,
					hasPiSpec:     true,
					piSpec: localmodels.DirectPiModelSpec{
						Efforts:       []string{"low", "high"},
						DefaultEffort: "low",
					},
				}
				opts.WarmupRoomPrefix = func(_ context.Context, req RoomPrefixWarmupRequest) (int, error) {
					got <- req
					return 410, nil
				}
			})
			defaultSpec := f.spec
			defaultSpec.Model = tc.specModel
			defaultSpec.DefaultModel = "localmodels/qwen3-32b"
			defaultSpec.LocalEngine = ""
			defaultSpec.ThinkingLevel = ""
			defaultSpec.ContextWindow = 0
			f.daemon.operationResolver = piRoomWarmupResolver{spec: defaultSpec}

			cmd := piProviderPrepareCmd("prep-default-"+tc.name, "agent-1", "room-default", true)
			if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
				t.Fatal(err)
			}
			waitForProviderPrepared(t, f.stream, "prep-default-"+tc.name)
			select {
			case req := <-got:
				if req.Model != "localmodels/qwen3-32b" || req.Engine != "polystrata" || req.Effort != "low" {
					t.Fatalf("req = %+v, want model=localmodels/qwen3-32b engine=polystrata effort=low", req)
				}
			case <-time.After(2 * time.Second):
				t.Fatalf("default-model (%q) Pi Agent did not schedule Layer-2 warmup", tc.specModel)
			}
		})
	}
}

func TestPrefixWarmupRunnerWarmupRoomPrefixCanceledContextBailsEarly(t *testing.T) {
	t.Run("already canceled context skips scratch files, WarmupMCPServers, and RunRoomWarmup", func(t *testing.T) {
		tempBase := filepath.Join(t.TempDir(), "should-not-be-created")
		var mcpCalled, runCalled atomic.Int32
		runner := &PrefixWarmupRunner{
			ManagedMCPExtension: "/fake/pi-mcp.mjs",
			TempBase:            tempBase,
			PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
				return lingercontext.ProviderInstallation{ExecutablePath: "/fake/pi"}, true
			},
			WarmupMCPServers: func(context.Context) (json.RawMessage, func(), error) {
				mcpCalled.Add(1)
				return nil, nil, nil
			},
			RunRoomWarmup: func(context.Context, native.Profile, native.PiPrefixWarmupOptions, string, string, string, native.StrataPinSpec, json.RawMessage) (int, error) {
				runCalled.Add(1)
				return 100, nil
			},
		}
		canceledCtx, cancel := context.WithCancel(t.Context())
		cancel()

		tokens, err := runner.WarmupRoomPrefix(canceledCtx, RoomPrefixWarmupRequest{
			Model:        "localmodels/qwen3-32b",
			Effort:       "low",
			Engine:       "polystrata",
			WorkingDir:   t.TempDir(),
			SystemPrompt: "Room instructions body",
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
		if tokens != 0 {
			t.Fatalf("tokens = %d, want 0", tokens)
		}
		if mcpCalled.Load() != 0 || runCalled.Load() != 0 {
			t.Fatalf("mcpCalled=%d runCalled=%d, want 0/0", mcpCalled.Load(), runCalled.Load())
		}
		if _, statErr := os.Stat(tempBase); !os.IsNotExist(statErr) {
			t.Fatalf("tempBase %q was created despite canceled context", tempBase)
		}
	})

	t.Run("context canceled during WarmupMCPServers closes MCP and skips RunRoomWarmup", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		var mcpClosed, runCalled atomic.Int32
		runner := &PrefixWarmupRunner{
			ManagedMCPExtension: "/fake/pi-mcp.mjs",
			TempBase:            t.TempDir(),
			PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
				return lingercontext.ProviderInstallation{ExecutablePath: "/fake/pi"}, true
			},
			WarmupMCPServers: func(context.Context) (json.RawMessage, func(), error) {
				cancel()
				return json.RawMessage(`{"mcpServers":{}}`), func() {
					mcpClosed.Add(1)
				}, nil
			},
			RunRoomWarmup: func(context.Context, native.Profile, native.PiPrefixWarmupOptions, string, string, string, native.StrataPinSpec, json.RawMessage) (int, error) {
				runCalled.Add(1)
				return 100, nil
			},
		}

		tokens, err := runner.WarmupRoomPrefix(ctx, RoomPrefixWarmupRequest{
			Model:        "localmodels/qwen3-32b",
			Effort:       "low",
			Engine:       "polystrata",
			WorkingDir:   t.TempDir(),
			SystemPrompt: "Room instructions body",
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
		if tokens != 0 {
			t.Fatalf("tokens = %d, want 0", tokens)
		}
		if mcpClosed.Load() != 1 {
			t.Fatalf("mcpClosed = %d, want 1", mcpClosed.Load())
		}
		if runCalled.Load() != 0 {
			t.Fatalf("runCalled = %d, want 0", runCalled.Load())
		}
	})
}

type blockingCompactSession struct {
	started chan struct{}
	release chan struct{}
}

func (b blockingCompactSession) CompactWithPrepare(ctx context.Context, _ string, _ func(context.Context, string) error) native.CompactResult {
	if b.started != nil {
		select {
		case <-b.started:
		default:
			close(b.started)
		}
	}
	select {
	case <-b.release:
		return native.CompactResult{Outcome: "compacted"}
	case <-ctx.Done():
		return native.CompactResult{Outcome: "canceled"}
	}
}

func TestRoomPrefixWarmupSessionCompactBlocksWarmup(t *testing.T) {
	var calls atomic.Int32
	f := newPiRoomWarmupFixture(t, func(opts *Options) {
		opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
			calls.Add(1)
			return 400, nil
		}
	})
	compactStarted := make(chan struct{})
	compactRelease := make(chan struct{})
	f.daemon.takeParkedSession = func(string, string) parkedSession {
		return blockingCompactSession{started: compactStarted, release: compactRelease}
	}
	var closeOnce sync.Once
	releaseCompact := func() { closeOnce.Do(func() { close(compactRelease) }) }
	t.Cleanup(releaseCompact)

	compactCmd := protocol.Command{
		Type:                protocol.CommandSessionCompact,
		ProtocolVersion:     protocol.Version,
		CommandID:           "cmd-compact-block",
		RunnerID:            "computer-1",
		TenantID:            "tenant-1",
		AgentID:             "agent-1",
		RuntimeType:         "pi",
		ExecutionContextKey: string(mustJSON([]string{"meta", "agent-1", "room", "room-compacting"})),
		Payload:             mustJSON(map[string]any{"compact_id": "compact-block"}),
	}
	if err := f.daemon.handleSessionCompact(t.Context(), f.stream, compactCmd); err != nil {
		t.Fatal(err)
	}
	select {
	case <-compactStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("session compaction did not start")
	}

	if !f.daemon.hasActiveRoomWarmupBlocker("agent-1") {
		t.Fatal("active session compaction did not block Layer-2 warm-up")
	}
	cmd := piProviderPrepareCmd("prep-during-compact", "agent-1", "room-cold-compact", true)
	f.daemon.maybeScheduleRoomPrefixWarmup(cmd, f.spec, 0, 0)
	releaseCompact()
	f.daemon.preparationWG.Wait()
	f.daemon.roomWarmupWG.Wait()
	if calls.Load() != 0 {
		t.Fatalf("Layer-2 warmup ran %d times while session_compact was active, want 0", calls.Load())
	}
}

func TestRoomPrefixWarmupConnectionLostCancelsWarmup(t *testing.T) {
	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	streamRelease := make(chan struct{})
	stream := &fakeStream{wait: streamRelease}
	started := make(chan struct{}, 1)
	canceled := make(chan struct{}, 1)
	f := newPiRoomWarmupFixture(t, func(opts *Options) {
		opts.ControlPlane = fakeControlPlane{stream: stream}
		opts.IdentityStore = fakeStore{value: device}
		opts.WarmupRoomPrefix = func(ctx context.Context, _ RoomPrefixWarmupRequest) (int, error) {
			started <- struct{}{}
			<-ctx.Done()
			canceled <- struct{}{}
			return 0, ctx.Err()
		}
	})
	f.daemon.daemonID = device.DaemonID

	connErr := make(chan error, 1)
	go func() {
		connErr <- f.daemon.runConnection(t.Context(), device)
	}()
	waitForEvents(t, stream, 1)

	cmd := piProviderPrepareCmd("prep-conn-loss", "agent-1", "room-conn-loss", true)
	if err := f.daemon.handleProviderPrepare(t.Context(), stream, cmd); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("warmup did not start before connection loss")
	}

	close(streamRelease)
	select {
	case err := <-connErr:
		if !errors.Is(err, io.EOF) {
			t.Fatalf("runConnection err = %v, want io.EOF", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("runConnection did not return on stream EOF")
	}
	select {
	case <-canceled:
	case <-time.After(2 * time.Second):
		t.Fatal("in-flight Layer-2 warmup was not canceled on connection loss")
	}
}

func TestRoomPrefixWarmupStandbyDefaultModelAndUseLease(t *testing.T) {
	t.Run("skips when DefaultModel fallback resolves to standby local model", func(t *testing.T) {
		var calls atomic.Int32
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.LocalModels = fakePolyStrataLibrary{engine: "polystrata", standby: true}
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				calls.Add(1)
				return 400, nil
			}
		})
		defaultSpec := f.spec
		defaultSpec.Model = "pi-default"
		defaultSpec.DefaultModel = "localmodels/qwen3-32b"
		defaultSpec.LocalEngine = ""
		f.daemon.operationResolver = piRoomWarmupResolver{spec: defaultSpec}

		cmd := piProviderPrepareCmd("prep-standby-default", "agent-1", "room-standby-default", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		waitForProviderPrepared(t, f.stream, "prep-standby-default")
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if calls.Load() != 0 {
			t.Fatalf("standby DefaultModel scheduled %d warmups, want 0", calls.Load())
		}
	})

	t.Run("holds local model use lease around warmupFn and releases after", func(t *testing.T) {
		var (
			activeLeases   atomic.Int32
			acquireCalls   atomic.Int32
			releaseCalls   atomic.Int32
			heldDuringRun  atomic.Bool
			acquiredModels sync.Map
		)
		done := make(chan struct{}, 1)
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.LocalModels = fakePolyStrataLibrary{
				engine: "polystrata",
				onAcquireUse: func(model string) func() {
					acquireCalls.Add(1)
					activeLeases.Add(1)
					acquiredModels.Store(model, true)
					return func() {
						activeLeases.Add(-1)
						releaseCalls.Add(1)
					}
				},
			}
			opts.WarmupRoomPrefix = func(_ context.Context, req RoomPrefixWarmupRequest) (int, error) {
				if activeLeases.Load() == 1 {
					heldDuringRun.Store(true)
				}
				done <- struct{}{}
				return 512, nil
			}
		})

		cmd := piProviderPrepareCmd("prep-lease", "agent-1", "room-lease", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("warmup did not run")
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if !heldDuringRun.Load() {
			t.Fatal("local model use lease was not held during warmupFn")
		}
		if acquireCalls.Load() != 1 || releaseCalls.Load() != 1 || activeLeases.Load() != 0 {
			t.Fatalf("leases acquire=%d release=%d active=%d, want 1/1/0",
				acquireCalls.Load(), releaseCalls.Load(), activeLeases.Load())
		}
		if _, ok := acquiredModels.Load("localmodels/qwen3-32b"); !ok {
			t.Fatal("AcquireUse was not called with resolved model localmodels/qwen3-32b")
		}
	})
}

func TestRoomPrefixWarmupParkedComposeNeverBlocksStartOrCompact(t *testing.T) {
	t.Run("parkedOnly compose prepare never blocks real operation.start", func(t *testing.T) {
		var warmupCalls atomic.Int32
		resolver := &nonCooperativeComposeResolver{
			composeCtx:     make(chan context.Context, 1),
			releaseCompose: make(chan struct{}),
		}
		var releaseOnce sync.Once
		releaseCompose := func() { releaseOnce.Do(func() { close(resolver.releaseCompose) }) }

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.OperationResolver = resolver
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 400, nil
			}
		})
		t.Cleanup(releaseCompose)
		resolver.spec = f.spec
		f.daemon.operationStream = f.stream
		f.daemon.touchParkedResident = func(string, string) bool { return true }

		prepareCmd := piProviderPrepareCmd("prep-parked-slow-resolve", "agent-1", "room-no-block", true)
		key := prepareCmd.ExecutionContextKey
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, prepareCmd); err != nil {
			t.Fatal(err)
		}

		var composeCtx context.Context
		select {
		case composeCtx = <-resolver.composeCtx:
		case <-time.After(2 * time.Second):
			t.Fatal("parkedOnly compose resolver did not enter")
		}

		if f.daemon.providerPrepareInFlight(key) {
			t.Fatal("providerPrepareInFlight(key) = true for parkedOnly prepare, want false")
		}

		// Start a real Operation for the same Context while releaseCompose is still open.
		opCmd := startFromPrepare(prepareCommand("op-real-no-block"))
		opCmd.RuntimeType = "pi"
		opCmd.ExecutionContextKey = key
		if err := f.daemon.handleOperationStart(t.Context(), f.stream, opCmd); err != nil {
			t.Fatal(err)
		}

		opDone := make(chan struct{})
		go func() {
			f.daemon.operationWG.Wait()
			close(opDone)
		}()
		select {
		case <-opDone:
		case <-time.After(2 * time.Second):
			t.Fatal("real operation.start blocked on parkedOnly compose prepare")
		}

		// Confirm the real Operation reached terminal completion before releaseCompose closes.
		var completed bool
		f.stream.mu.Lock()
		for _, ev := range f.stream.events {
			if ev.OperationID == opCmd.OperationID && ev.Type == protocol.EventOperationCompleted {
				completed = true
				break
			}
		}
		f.stream.mu.Unlock()
		if !completed {
			t.Fatalf("real operation %q did not emit operation.completed before releaseCompose closed", opCmd.OperationID)
		}
		if execs := f.backend.executions(); len(execs) != 1 || execs[0].PrepareOnly {
			t.Fatalf("backend executions = %+v, want one real start execution", execs)
		}

		// Compose resolver's context must already be canceled.
		select {
		case <-composeCtx.Done():
		default:
			t.Fatal("parkedOnly compose resolver ctx was not canceled by operation.start")
		}

		releaseCompose()
		receipt := waitForProviderPrepared(t, f.stream, "prep-parked-slow-resolve")
		if receipt["outcome"] != "canceled" {
			t.Fatalf("prepare receipt = %+v, want outcome=canceled", receipt)
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if warmupCalls.Load() != 0 {
			t.Fatalf("canceled parkedOnly compose prepare ran %d warmups, want 0", warmupCalls.Load())
		}
	})

	t.Run("joinProviderPrepare cancels and skips parkedOnly entry without waiting", func(t *testing.T) {
		var warmupCalls atomic.Int32
		resolver := &nonCooperativeComposeResolver{
			composeCtx:     make(chan context.Context, 1),
			releaseCompose: make(chan struct{}),
		}
		var releaseOnce sync.Once
		releaseCompose := func() { releaseOnce.Do(func() { close(resolver.releaseCompose) }) }

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.OperationResolver = resolver
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 400, nil
			}
		})
		t.Cleanup(releaseCompose)
		resolver.spec = f.spec
		f.daemon.touchParkedResident = func(string, string) bool { return true }

		prepareCmd := piProviderPrepareCmd("prep-parked-join-skip", "agent-1", "room-join-skip", true)
		key := prepareCmd.ExecutionContextKey
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, prepareCmd); err != nil {
			t.Fatal(err)
		}

		var composeCtx context.Context
		select {
		case composeCtx = <-resolver.composeCtx:
		case <-time.After(2 * time.Second):
			t.Fatal("parkedOnly compose resolver did not enter")
		}

		joined := make(chan struct{})
		go func() {
			f.daemon.joinProviderPrepare(t.Context(), protocol.Command{
				ExecutionContextKey: key,
				OperationID:         "op-join-skip",
			})
			close(joined)
		}()
		select {
		case <-joined:
		case <-time.After(2 * time.Second):
			t.Fatal("joinProviderPrepare blocked on parkedOnly compose prepare")
		}

		select {
		case <-composeCtx.Done():
		default:
			t.Fatal("joinProviderPrepare did not cancel parkedOnly compose ctx")
		}
		f.daemon.providerPrepareMu.Lock()
		remaining := f.daemon.providerPrepares[key]
		f.daemon.providerPrepareMu.Unlock()
		if remaining != nil {
			t.Fatal("joinProviderPrepare did not remove parkedOnly entry from d.providerPrepares")
		}

		releaseCompose()
		receipt := waitForProviderPrepared(t, f.stream, "prep-parked-join-skip")
		if receipt["outcome"] != "canceled" {
			t.Fatalf("prepare receipt = %+v, want outcome=canceled", receipt)
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if warmupCalls.Load() != 0 {
			t.Fatalf("skipped parkedOnly compose prepare ran %d warmups, want 0", warmupCalls.Load())
		}
	})

	t.Run("parkedOnly compose prepare never blocks session.compact and is canceled", func(t *testing.T) {
		var warmupCalls atomic.Int32
		resolver := &nonCooperativeComposeResolver{
			composeCtx:     make(chan context.Context, 1),
			releaseCompose: make(chan struct{}),
		}
		var releaseOnce sync.Once
		releaseCompose := func() { releaseOnce.Do(func() { close(resolver.releaseCompose) }) }

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.OperationResolver = resolver
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 400, nil
			}
		})
		t.Cleanup(releaseCompose)
		resolver.spec = f.spec
		f.daemon.touchParkedResident = func(string, string) bool { return true }
		compactRelease := make(chan struct{})
		close(compactRelease)
		f.daemon.takeParkedSession = func(string, string) parkedSession {
			return blockingCompactSession{release: compactRelease}
		}

		prepareCmd := piProviderPrepareCmd("prep-parked-compact", "agent-1", "room-compact-no-block", true)
		key := prepareCmd.ExecutionContextKey
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, prepareCmd); err != nil {
			t.Fatal(err)
		}

		var composeCtx context.Context
		select {
		case composeCtx = <-resolver.composeCtx:
		case <-time.After(2 * time.Second):
			t.Fatal("parkedOnly compose resolver did not enter")
		}

		compactCmd := protocol.Command{
			Type:                protocol.CommandSessionCompact,
			ProtocolVersion:     protocol.Version,
			CommandID:           "cmd-compact-no-block",
			RunnerID:            "computer-1",
			TenantID:            "tenant-1",
			AgentID:             "agent-1",
			RuntimeType:         "pi",
			ExecutionContextKey: key,
			Payload:             mustJSON(map[string]any{"compact_id": "compact-no-block"}),
		}
		if err := f.daemon.handleSessionCompact(t.Context(), f.stream, compactCmd); err != nil {
			t.Fatal(err)
		}
		compactReceipt := waitForSessionCompacted(t, f.stream, "compact-no-block")
		if compactReceipt["outcome"] != "compacted" {
			t.Fatalf("session.compact receipt = %+v, want outcome=compacted", compactReceipt)
		}

		select {
		case <-composeCtx.Done():
		default:
			t.Fatal("session.compact did not cancel parkedOnly compose resolver ctx")
		}
		f.daemon.providerPrepareMu.Lock()
		remaining := f.daemon.providerPrepares[key]
		f.daemon.providerPrepareMu.Unlock()
		if remaining != nil {
			t.Fatal("session.compact did not remove parkedOnly entry from d.providerPrepares")
		}

		releaseCompose()
		receipt := waitForProviderPrepared(t, f.stream, "prep-parked-compact")
		if receipt["outcome"] != "canceled" {
			t.Fatalf("prepare receipt = %+v, want outcome=canceled", receipt)
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if warmupCalls.Load() != 0 {
			t.Fatalf("canceled parkedOnly compose prepare ran %d warmups after compact, want 0", warmupCalls.Load())
		}
	})

	t.Run("cold prepare still reports providerPrepareInFlight and blocks joinProviderPrepare", func(t *testing.T) {
		f := newPiRoomWarmupFixture(t, nil)
		f.daemon.touchParkedResident = func(string, string) bool { return false }
		f.backend.started = make(chan struct{})
		f.backend.release = make(chan struct{})
		var releaseOnce sync.Once
		releaseBackend := func() { releaseOnce.Do(func() { close(f.backend.release) }) }
		t.Cleanup(releaseBackend)

		prepareCmd := piProviderPrepareCmd("prep-cold-still-joins", "agent-1", "room-cold-join", true)
		key := prepareCmd.ExecutionContextKey
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, prepareCmd); err != nil {
			t.Fatal(err)
		}
		select {
		case <-f.backend.started:
		case <-time.After(2 * time.Second):
			t.Fatal("cold prepare did not start")
		}

		if !f.daemon.providerPrepareInFlight(key) {
			t.Fatal("providerPrepareInFlight(key) = false for cold prepare, want true")
		}

		joined := make(chan struct{})
		go func() {
			f.daemon.joinProviderPrepare(t.Context(), protocol.Command{
				ExecutionContextKey: key,
				OperationID:         "op-cold-join",
			})
			close(joined)
		}()
		select {
		case <-joined:
			t.Fatal("joinProviderPrepare returned before in-flight cold prepare finished")
		case <-time.After(50 * time.Millisecond):
		}

		releaseBackend()
		select {
		case <-joined:
		case <-time.After(2 * time.Second):
			t.Fatal("joinProviderPrepare did not return after cold prepare finished")
		}
		if f.daemon.providerPrepareInFlight(key) {
			t.Fatal("providerPrepareInFlight(key) = true after cold prepare finished, want false")
		}
		receipt := waitForProviderPrepared(t, f.stream, "prep-cold-still-joins")
		if receipt["outcome"] != "ready" && receipt["outcome"] != "already_ready" {
			t.Fatalf("cold prepare receipt = %+v, want ready or already_ready", receipt)
		}
	})

	t.Run("operation.start in Room A immediately cancels parkedOnly compose prepare in Room B", func(t *testing.T) {
		var warmupCalls atomic.Int32
		resolver := &nonCooperativeComposeResolver{
			composeCtx:     make(chan context.Context, 1),
			releaseCompose: make(chan struct{}),
		}
		var releaseOnce sync.Once
		releaseCompose := func() { releaseOnce.Do(func() { close(resolver.releaseCompose) }) }

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.OperationResolver = resolver
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 400, nil
			}
		})
		t.Cleanup(releaseCompose)
		resolver.spec = f.spec
		f.daemon.operationStream = f.stream
		f.daemon.touchParkedResident = func(string, string) bool { return true }

		prepareRoomB := piProviderPrepareCmd("prep-room-b-cross", "agent-1", "room-b-cross", true)
		roomBKey := prepareRoomB.ExecutionContextKey
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, prepareRoomB); err != nil {
			t.Fatal(err)
		}

		var composeCtx context.Context
		select {
		case composeCtx = <-resolver.composeCtx:
		case <-time.After(2 * time.Second):
			t.Fatal("Room B parkedOnly compose resolver did not enter")
		}

		// Start a real Operation in Room A while Room B's compose resolver stays blocked.
		opRoomA := startFromPrepare(prepareCommand("op-room-a-cross"))
		opRoomA.RuntimeType = "pi"
		opRoomA.ExecutionContextKey = string(mustJSON([]string{"meta", "agent-1", "room", "room-a-cross"}))
		if err := f.daemon.handleOperationStart(t.Context(), f.stream, opRoomA); err != nil {
			t.Fatal(err)
		}

		opDone := make(chan struct{})
		go func() {
			f.daemon.operationWG.Wait()
			close(opDone)
		}()
		select {
		case <-opDone:
		case <-time.After(2 * time.Second):
			t.Fatal("Room A operation.start blocked on Room B parkedOnly compose prepare")
		}

		select {
		case <-composeCtx.Done():
		default:
			t.Fatal("Room A operation.start did not cancel Room B parkedOnly compose resolver ctx")
		}
		f.daemon.providerPrepareMu.Lock()
		remainingRoomB := f.daemon.providerPrepares[roomBKey]
		f.daemon.providerPrepareMu.Unlock()
		if remainingRoomB != nil {
			t.Fatal("Room A operation.start did not remove Room B parkedOnly entry from d.providerPrepares")
		}

		releaseCompose()
		receipt := waitForProviderPrepared(t, f.stream, "prep-room-b-cross")
		if receipt["outcome"] != "canceled" {
			t.Fatalf("Room B prepare receipt = %+v, want outcome=canceled", receipt)
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if warmupCalls.Load() != 0 {
			t.Fatalf("canceled Room B compose prepare ran %d warmups, want 0", warmupCalls.Load())
		}
	})

	t.Run("exiting canceled parkedOnly goroutine does not delete newer prepare entry", func(t *testing.T) {
		releaseOld := make(chan struct{})
		oldEntered := make(chan context.Context, 1)
		var releaseOldOnce sync.Once
		closeReleaseOld := func() { releaseOldOnce.Do(func() { close(releaseOld) }) }

		var useFastResolve atomic.Bool
		var baseSpec provider.OperationSpec
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				return 400, nil
			}
			opts.OperationResolver = roomWarmupResolverFunc(func(ctx context.Context, cmd protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
				if cmd.Type == protocol.CommandProviderPrepare && !useFastResolve.Load() {
					oldEntered <- ctx
					<-releaseOld
					return baseSpec, nil
				}
				return baseSpec, nil
			})
		})
		baseSpec = f.spec
		f.backend.started = make(chan struct{})
		f.backend.release = make(chan struct{})
		var releaseBackendOnce sync.Once
		closeReleaseBackend := func() { releaseBackendOnce.Do(func() { close(f.backend.release) }) }
		t.Cleanup(closeReleaseOld)
		t.Cleanup(closeReleaseBackend)

		var parked atomic.Bool
		parked.Store(true)
		f.daemon.touchParkedResident = func(string, string) bool { return parked.Load() }

		oldCmd := piProviderPrepareCmd("prep-old-parked", "agent-1", "room-map-identity", true)
		key := oldCmd.ExecutionContextKey
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, oldCmd); err != nil {
			t.Fatal(err)
		}
		var oldCtx context.Context
		select {
		case oldCtx = <-oldEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("old parkedOnly compose resolver did not enter")
		}

		// Cancel and remove prep-old-parked while its goroutine is still blocked on releaseOld.
		f.daemon.cancelProviderPrepares(providerPrepareParkedOnly, "operation_start")
		select {
		case <-oldCtx.Done():
		default:
			t.Fatal("old parkedOnly compose ctx was not canceled")
		}

		// Register a newer cold prepare for the exact same Context.
		parked.Store(false)
		useFastResolve.Store(true)
		newCmd := piProviderPrepareCmd("prep-new-cold", "agent-1", "room-map-identity", false)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, newCmd); err != nil {
			t.Fatal(err)
		}
		select {
		case <-f.backend.started:
		case <-time.After(2 * time.Second):
			t.Fatal("newer cold prepare did not start")
		}

		f.daemon.providerPrepareMu.Lock()
		newEntry := f.daemon.providerPrepares[key]
		f.daemon.providerPrepareMu.Unlock()
		if newEntry == nil || newEntry.id != "prep-new-cold" {
			t.Fatalf("new prepare entry = %+v, want id=prep-new-cold", newEntry)
		}

		// Now let the old goroutine exit; it must NOT delete newEntry from d.providerPrepares.
		closeReleaseOld()
		oldReceipt := waitForProviderPrepared(t, f.stream, "prep-old-parked")
		if oldReceipt["outcome"] != "canceled" {
			t.Fatalf("old prepare receipt = %+v, want outcome=canceled", oldReceipt)
		}

		f.daemon.providerPrepareMu.Lock()
		currentEntry := f.daemon.providerPrepares[key]
		f.daemon.providerPrepareMu.Unlock()
		if currentEntry != newEntry {
			t.Fatalf("current prepare entry = %+v, want preserved newer entry %+v", currentEntry, newEntry)
		}
		if !f.daemon.providerPrepareInFlight(key) {
			t.Fatal("providerPrepareInFlight(key) = false while newer cold prepare is still running")
		}

		closeReleaseBackend()
		newReceipt := waitForProviderPrepared(t, f.stream, "prep-new-cold")
		if newReceipt["outcome"] != "ready" && newReceipt["outcome"] != "already_ready" {
			t.Fatalf("new prepare receipt = %+v, want ready or already_ready", newReceipt)
		}
		f.daemon.preparationWG.Wait()
	})

	t.Run("cold BYOK provider.prepare does not schedule or cancel an active local-model warmup", func(t *testing.T) {
		warmupStarted := make(chan struct{}, 1)
		releaseWarmup := make(chan struct{})
		var releaseWarmupOnce sync.Once
		closeReleaseWarmup := func() { releaseWarmupOnce.Do(func() { close(releaseWarmup) }) }

		var warmupCalls atomic.Int32
		var warmupCanceled atomic.Bool
		var resolveByok atomic.Bool
		var localSpec, byokSpec provider.OperationSpec

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.ModelSource = &gatewayModelSource{}
			opts.OperationResolver = roomWarmupResolverFunc(func(context.Context, protocol.Command, json.RawMessage) (provider.OperationSpec, error) {
				if resolveByok.Load() {
					return byokSpec, nil
				}
				return localSpec, nil
			})
			opts.WarmupRoomPrefix = func(ctx context.Context, _ RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				select {
				case warmupStarted <- struct{}{}:
				default:
				}
				select {
				case <-releaseWarmup:
					return 420, nil
				case <-ctx.Done():
					warmupCanceled.Store(true)
					return 0, ctx.Err()
				}
			}
		})
		t.Cleanup(closeReleaseWarmup)
		localSpec = f.spec
		byokSpec = f.spec
		byokSpec.Model = "localmodels-byok/gpt-4o-mini"
		byokSpec.LocalEngine = "polystrata"

		// Start and hold an active local-model Layer-2 warm-up for Room A.
		localCmd := piProviderPrepareCmd("prep-local-active", "agent-1", "room-local-active", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, localCmd); err != nil {
			t.Fatal(err)
		}
		select {
		case <-warmupStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("active local-model Layer-2 warmup did not start")
		}

		// Run a cold BYOK compose prepare for Room B; it must not cancel Room A's warmup or schedule a second one.
		resolveByok.Store(true)
		byokCmd := piProviderPrepareCmd("prep-byok-cold", "agent-2", "room-byok-cold", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, byokCmd); err != nil {
			t.Fatal(err)
		}
		byokReceipt := waitForProviderPrepared(t, f.stream, "prep-byok-cold")
		if byokReceipt["outcome"] != "ready" && byokReceipt["outcome"] != "already_ready" {
			t.Fatalf("cold BYOK prepare receipt = %+v, want ready or already_ready", byokReceipt)
		}
		f.daemon.preparationWG.Wait()

		if warmupCanceled.Load() {
			t.Fatal("cold BYOK provider.prepare canceled active local-model Layer-2 warmup")
		}
		if warmupCalls.Load() != 1 {
			t.Fatalf("WarmupRoomPrefix calls = %d, want 1 (local Room A only)", warmupCalls.Load())
		}

		closeReleaseWarmup()
		f.daemon.roomWarmupWG.Wait()
		if warmupCanceled.Load() {
			t.Fatal("active local-model Layer-2 warmup was unexpectedly canceled")
		}
		if warmupCalls.Load() != 1 {
			t.Fatalf("WarmupRoomPrefix calls after settle = %d, want 1", warmupCalls.Load())
		}
	})

	t.Run("canceled parent connection context skips scheduling warmup after prepare finishes", func(t *testing.T) {
		connCtx, cancelConn := context.WithCancel(t.Context())
		defer cancelConn()

		var warmupCalls atomic.Int32
		var baseSpec provider.OperationSpec
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.OperationResolver = roomWarmupResolverFunc(func(context.Context, protocol.Command, json.RawMessage) (provider.OperationSpec, error) {
				// Simulate the parent connection dropping right as resolve returns,
				// without cancelProviderPrepares flipping entry.canceled.
				cancelConn()
				return baseSpec, nil
			})
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 400, nil
			}
		})
		baseSpec = f.spec
		f.daemon.touchParkedResident = func(string, string) bool { return true }

		cmd := piProviderPrepareCmd("prep-conn-canceled", "agent-1", "room-conn-canceled", true)
		if err := f.daemon.handleProviderPrepare(connCtx, f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		waitForProviderPrepared(t, f.stream, "prep-conn-canceled")
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if warmupCalls.Load() != 0 {
			t.Fatalf("prepare on canceled connection scheduled %d warmups, want 0", warmupCalls.Load())
		}
	})
}

func TestRoomPrefixWarmupReplacingParkedOnlyComposeNeverBlocksOperationStart(t *testing.T) {
	const (
		localModel = "localmodels/qwen3-32b"
		byokModel  = "localmodels-byok/gpt-4o-mini"
	)

	assertOperationCompleted := func(t *testing.T, stream *fakeStream, operationID string) {
		t.Helper()
		var completed bool
		stream.mu.Lock()
		for _, ev := range stream.events {
			if ev.OperationID == operationID && ev.Type == protocol.EventOperationCompleted {
				completed = true
				break
			}
		}
		stream.mu.Unlock()
		if !completed {
			t.Fatalf("real operation %q did not emit operation.completed", operationID)
		}
	}

	for _, tc := range []struct {
		name              string
		roomID            string
		firstPrepareID    string
		firstModel        string
		invalidateBetween bool
		secondPrepareID   string
		operationID       string
	}{
		{
			name:              "invalidated parkedOnly local compose replaced by fresh local compose while Pi stays parked",
			roomID:            "room-replace-parked-inv",
			firstPrepareID:    "prep-parked-inv-1",
			firstModel:        localModel,
			invalidateBetween: true,
			secondPrepareID:   "prep-parked-inv-2",
			operationID:       "op-replace-parked-inv",
		},
		{
			name:              "parkedOnly BYOK compose replaced by fresh local compose while Pi stays parked",
			roomID:            "room-replace-parked-byok",
			firstPrepareID:    "prep-parked-byok-1",
			firstModel:        byokModel,
			invalidateBetween: false,
			secondPrepareID:   "prep-parked-local-after-byok",
			operationID:       "op-replace-parked-byok",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var warmupCalls atomic.Int32
			composeCtxs := make(chan context.Context, 4)
			releaseCompose := make(chan struct{})
			var releaseOnce sync.Once
			closeReleaseCompose := func() { releaseOnce.Do(func() { close(releaseCompose) }) }

			var baseSpec provider.OperationSpec
			f := newPiRoomWarmupFixture(t, func(opts *Options) {
				opts.OperationResolver = roomWarmupResolverFunc(func(ctx context.Context, cmd protocol.Command, payload json.RawMessage) (provider.OperationSpec, error) {
					if cmd.Type == protocol.CommandProviderPrepare {
						composeCtxs <- ctx
						<-releaseCompose
						var start struct {
							Runtime json.RawMessage `json:"runtime"`
						}
						spec := baseSpec
						if json.Unmarshal(payload, &start) == nil {
							if model := providerPrepareRequestedModel(cmd.RuntimeType, start.Runtime); model != "" {
								spec.Model = model
								if localmodels.IsByokRuntimeModel(model) {
									spec.LocalEngine = ""
								}
							}
						}
						return spec, nil
					}
					return baseSpec, nil
				})
				opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
					warmupCalls.Add(1)
					return 400, nil
				}
			})
			baseSpec = f.spec
			t.Cleanup(closeReleaseCompose)
			f.daemon.operationStream = f.stream
			f.daemon.touchParkedResident = func(string, string) bool { return true }

			firstCmd := piProviderPrepareCmdWithModel(tc.firstPrepareID, "agent-1", tc.roomID, tc.firstModel, true)
			key := firstCmd.ExecutionContextKey
			if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, firstCmd); err != nil {
				t.Fatal(err)
			}
			var firstCtx context.Context
			select {
			case firstCtx = <-composeCtxs:
			case <-time.After(2 * time.Second):
				t.Fatal("first parkedOnly compose resolver did not enter")
			}
			if f.daemon.providerPrepareInFlight(key) {
				t.Fatal("providerPrepareInFlight(key) = true for first parkedOnly prepare, want false")
			}

			if tc.invalidateBetween {
				f.daemon.InvalidateRoomPrefixWarmups()
			}

			secondCmd := piProviderPrepareCmdWithModel(tc.secondPrepareID, "agent-1", tc.roomID, localModel, true)
			if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, secondCmd); err != nil {
				t.Fatal(err)
			}
			select {
			case <-firstCtx.Done():
			case <-time.After(2 * time.Second):
				t.Fatal("first parkedOnly compose was not canceled by replacement")
			}
			var secondCtx context.Context
			select {
			case secondCtx = <-composeCtxs:
			case <-time.After(2 * time.Second):
				t.Fatal("replacement parkedOnly compose resolver did not enter")
			}
			if f.daemon.providerPrepareInFlight(key) {
				t.Fatal("providerPrepareInFlight(key) = true for replacement parkedOnly prepare, want false")
			}
			f.daemon.providerPrepareMu.Lock()
			tracked := f.daemon.providerPrepares[key]
			f.daemon.providerPrepareMu.Unlock()
			if tracked == nil || tracked.id != tc.secondPrepareID || !tracked.parkedOnly {
				t.Fatalf("tracked replacement entry = %+v, want id=%q parkedOnly=true", tracked, tc.secondPrepareID)
			}

			// Start a real Operation BEFORE releasing the resolver barrier.
			opCmd := startFromPrepare(prepareCommand(tc.operationID))
			opCmd.RuntimeType = "pi"
			opCmd.ExecutionContextKey = key
			if err := f.daemon.handleOperationStart(t.Context(), f.stream, opCmd); err != nil {
				t.Fatal(err)
			}

			opDone := make(chan struct{})
			go func() {
				f.daemon.operationWG.Wait()
				close(opDone)
			}()
			select {
			case <-opDone:
			case <-time.After(2 * time.Second):
				t.Fatal("real operation.start blocked on replacement parkedOnly compose prepare")
			}

			assertOperationCompleted(t, f.stream, opCmd.OperationID)
			if execs := f.backend.executions(); len(execs) != 1 || execs[0].PrepareOnly {
				t.Fatalf("backend executions = %+v, want single non-PrepareOnly real user run", execs)
			}
			select {
			case <-secondCtx.Done():
			default:
				t.Fatal("replacement parkedOnly compose ctx was not canceled by operation.start")
			}

			closeReleaseCompose()
			firstReceipt := waitForProviderPrepared(t, f.stream, tc.firstPrepareID)
			if firstReceipt["outcome"] != "canceled" {
				t.Fatalf("first prepare receipt = %+v, want canceled", firstReceipt)
			}
			secondReceipt := waitForProviderPrepared(t, f.stream, tc.secondPrepareID)
			if secondReceipt["outcome"] != "canceled" {
				t.Fatalf("second prepare receipt = %+v, want canceled", secondReceipt)
			}
			f.daemon.preparationWG.Wait()
			f.daemon.roomWarmupWG.Wait()
			if warmupCalls.Load() != 0 {
				t.Fatalf("canceled parkedOnly compose prepares ran %d warmups, want 0", warmupCalls.Load())
			}
		})
	}

	t.Run("early-return already_ready replacing parkedOnly Pi compose clears canceled entry", func(t *testing.T) {
		var warmupCalls atomic.Int32
		resolver := &nonCooperativeComposeResolver{
			composeCtx:     make(chan context.Context, 1),
			releaseCompose: make(chan struct{}),
		}
		var releaseOnce sync.Once
		closeRelease := func() { releaseOnce.Do(func() { close(resolver.releaseCompose) }) }

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.EnabledRuntimes = []string{"pi", "codex"}
			opts.Runtimes = []string{"pi", "codex"}
			opts.OperationResolver = resolver
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 400, nil
			}
		})
		resolver.spec = f.spec
		t.Cleanup(closeRelease)
		f.daemon.touchParkedResident = func(string, string) bool { return true }

		piCmd := piProviderPrepareCmd("prep-parked-pi-early-clean", "agent-1", "room-parked-early-clean", true)
		key := piCmd.ExecutionContextKey
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, piCmd); err != nil {
			t.Fatal(err)
		}
		var piCtx context.Context
		select {
		case piCtx = <-resolver.composeCtx:
		case <-time.After(2 * time.Second):
			t.Fatal("parkedOnly Pi compose resolver did not enter")
		}

		codexCmd := piCmd
		codexCmd.CommandID = "cmd-parked-codex-early-clean"
		codexCmd.RuntimeType = "codex"
		codexCmd.Payload = mustJSON(map[string]any{
			"prepare_id": "prep-parked-codex-early-clean",
			"runtime":    map[string]any{"type": "codex"},
			"session":    map[string]any{"threadId": "thread-1"},
		})
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, codexCmd); err != nil {
			t.Fatal(err)
		}
		codexReceipt := waitForProviderPrepared(t, f.stream, "prep-parked-codex-early-clean")
		if codexReceipt["outcome"] != "already_ready" {
			t.Fatalf("parked codex receipt = %+v, want already_ready", codexReceipt)
		}
		select {
		case <-piCtx.Done():
		default:
			t.Fatal("parkedOnly Pi compose ctx was not canceled by parked codex switch")
		}
		f.daemon.providerPrepareMu.Lock()
		remaining := f.daemon.providerPrepares[key]
		f.daemon.providerPrepareMu.Unlock()
		if remaining != nil {
			t.Fatalf("canceled parkedOnly Pi entry %+v remained in d.providerPrepares after early already_ready", remaining)
		}

		closeRelease()
		piReceipt := waitForProviderPrepared(t, f.stream, "prep-parked-pi-early-clean")
		if piReceipt["outcome"] != "canceled" {
			t.Fatalf("pi prepare receipt = %+v, want canceled", piReceipt)
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if warmupCalls.Load() != 0 {
			t.Fatalf("canceled parkedOnly Pi compose ran %d warmups, want 0", warmupCalls.Load())
		}
	})

	t.Run("replacing genuine cold prepare stays cold and operation.start still joins it", func(t *testing.T) {
		firstBackend := &parkedPrepareBackend{
			started: make(chan struct{}),
			release: make(chan struct{}),
		}
		secondBackend := &parkedPrepareBackend{
			started: make(chan struct{}),
			release: make(chan struct{}),
		}
		opBackend := &providerPrepareBackend{}
		var (
			backendCalls atomic.Int32
			parked       atomic.Bool
			baseSpec     provider.OperationSpec
		)
		var releaseFirstOnce, releaseSecondOnce sync.Once
		closeFirst := func() { releaseFirstOnce.Do(func() { close(firstBackend.release) }) }
		closeSecond := func() { releaseSecondOnce.Do(func() { close(secondBackend.release) }) }

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.ModelSource = &gatewayModelSource{}
			opts.Executor.NewBackend = func(string, native.Profile) (native.Runtime, error) {
				switch backendCalls.Add(1) {
				case 1:
					return firstBackend, nil
				case 2:
					return secondBackend, nil
				default:
					return opBackend, nil
				}
			}
			opts.OperationResolver = roomWarmupResolverFunc(func(_ context.Context, cmd protocol.Command, payload json.RawMessage) (provider.OperationSpec, error) {
				spec := baseSpec
				if cmd.Type == protocol.CommandProviderPrepare {
					var start struct {
						Runtime json.RawMessage `json:"runtime"`
					}
					if json.Unmarshal(payload, &start) == nil {
						if model := providerPrepareRequestedModel(cmd.RuntimeType, start.Runtime); model != "" {
							spec.Model = model
							if localmodels.IsByokRuntimeModel(model) {
								spec.LocalEngine = ""
							}
						}
					}
				}
				return spec, nil
			})
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				return 400, nil
			}
		})
		baseSpec = f.spec
		t.Cleanup(closeFirst)
		t.Cleanup(closeSecond)
		f.daemon.operationStream = f.stream
		f.daemon.touchParkedResident = func(string, string) bool { return parked.Load() }

		// Start a genuine cold BYOK browse prepare (!parkedOnly).
		coldByokCmd := piProviderPrepareCmdWithModel("prep-cold-byok-control", "agent-1", "room-cold-replace-control", byokModel, false)
		key := coldByokCmd.ExecutionContextKey
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, coldByokCmd); err != nil {
			t.Fatal(err)
		}
		select {
		case <-firstBackend.started:
		case <-time.After(2 * time.Second):
			t.Fatal("cold BYOK prepare did not start")
		}

		// Even if a parked resident check would now report true, superseding a genuine
		// cold prepare (supersedes != nil) must keep the replacement cold.
		parked.Store(true)
		coldLocalCmd := piProviderPrepareCmdWithModel("prep-cold-local-control", "agent-1", "room-cold-replace-control", localModel, true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, coldLocalCmd); err != nil {
			t.Fatal(err)
		}
		select {
		case <-secondBackend.started:
		case <-time.After(2 * time.Second):
			t.Fatal("replacement cold local prepare did not start after predecessor exited")
		}
		if !f.daemon.providerPrepareInFlight(key) {
			t.Fatal("providerPrepareInFlight(key) = false for cold replacement prepare, want true")
		}
		f.daemon.providerPrepareMu.Lock()
		tracked := f.daemon.providerPrepares[key]
		f.daemon.providerPrepareMu.Unlock()
		if tracked == nil || tracked.id != "prep-cold-local-control" || tracked.parkedOnly {
			t.Fatalf("tracked cold replacement = %+v, want id=prep-cold-local-control parkedOnly=false", tracked)
		}

		// Real operation.start must join the in-flight cold replacement prepare instead of skipping it.
		opCmd := startFromPrepare(prepareCommand("op-joins-cold-replacement"))
		opCmd.RuntimeType = "pi"
		opCmd.ExecutionContextKey = key
		if err := f.daemon.handleOperationStart(t.Context(), f.stream, opCmd); err != nil {
			t.Fatal(err)
		}

		opDone := make(chan struct{})
		go func() {
			f.daemon.operationWG.Wait()
			close(opDone)
		}()
		select {
		case <-opDone:
			t.Fatal("operation.start returned before in-flight cold replacement prepare finished")
		case <-time.After(50 * time.Millisecond):
		}
		if execs := opBackend.executions(); len(execs) != 0 {
			t.Fatalf("opBackend executions before cold prepare release = %d, want 0", len(execs))
		}

		closeSecond()
		select {
		case <-opDone:
		case <-time.After(2 * time.Second):
			t.Fatal("operation.start did not complete after cold replacement prepare finished")
		}
		assertOperationCompleted(t, f.stream, opCmd.OperationID)

		byokReceipt := waitForProviderPrepared(t, f.stream, "prep-cold-byok-control")
		if byokReceipt["outcome"] != "canceled" {
			t.Fatalf("superseded cold BYOK receipt = %+v, want canceled", byokReceipt)
		}
		localReceipt := waitForProviderPrepared(t, f.stream, "prep-cold-local-control")
		if localReceipt["outcome"] != "ready" && localReceipt["outcome"] != "already_ready" {
			t.Fatalf("replacement cold local receipt = %+v, want ready or already_ready", localReceipt)
		}
		if execs := secondBackend.executions(); len(execs) != 1 || !execs[0].PrepareOnly {
			t.Fatalf("secondBackend executions = %+v, want single PrepareOnly cold prepare", execs)
		}
		if execs := opBackend.executions(); len(execs) != 1 || execs[0].PrepareOnly {
			t.Fatalf("opBackend executions = %+v, want single non-PrepareOnly real user run", execs)
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
	})
}

func TestRoomPrefixWarmupRollbackWithinProbeWindow(t *testing.T) {
	var rolledBack atomic.Bool
	var probeHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/status" {
			http.NotFound(w, r)
			return
		}
		probeHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if rolledBack.Load() {
			_, _ = w.Write([]byte(`{
				"service": "strata",
				"loaded": true,
				"all_cached": false,
				"ephemeral_non_evicting": true,
				"machine": {"ram": {"total_gib": 16.0}}
			}`))
			return
		}
		_, _ = w.Write([]byte(`{
			"service": "strata",
			"loaded": true,
			"all_cached": false,
			"ephemeral_transactional": true,
			"machine": {"ram": {"total_gib": 16.0}}
		}`))
	}))
	defer srv.Close()

	var warmupCalls atomic.Int32
	var baseSpec provider.OperationSpec
	f := newPiRoomWarmupFixture(t, func(opts *Options) {
		opts.OperationResolver = roomWarmupResolverFunc(func(_ context.Context, cmd protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
			spec := baseSpec
			// Distinguish fingerprints across Rooms so every compose exercises capability probing.
			spec.SystemPrompt = baseSpec.SystemPrompt + "\nContext: " + cmd.ExecutionContextKey
			return spec, nil
		})
		opts.ProbeRoomWarmupCapabilities = func(probeCtx context.Context, _ string) localmodels.PolyStrataWarmupCapabilities {
			return localmodels.ProbePolyStrataWarmupCapabilities(probeCtx, srv.Client(), srv.URL+"/v1", "")
		}
		opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
			warmupCalls.Add(1)
			return 320, nil
		}
	})
	baseSpec = f.spec
	fixedNow := time.Unix(1_700_000_000, 0)
	f.daemon.now = func() time.Time { return fixedNow }

	runCompose := func(prepID, roomID string) {
		t.Helper()
		cmd := piProviderPrepareCmd(prepID, "agent-1", roomID, true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		waitForProviderPrepared(t, f.stream, prepID)
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
	}

	// Room A: server advertises ephemeral_transactional=true -> probes once, runs Layer-2 warm-up once.
	runCompose("prep-rollback-a", "room-rollback-a")
	if probeHits.Load() != 1 || warmupCalls.Load() != 1 {
		t.Fatalf("after Room A: probeHits=%d warmupCalls=%d, want 1 and 1", probeHits.Load(), warmupCalls.Load())
	}

	// Roll back the same endpoint to poly.16 within 30s without calling InvalidateRoomPrefixWarmups.
	rolledBack.Store(true)

	// Room B: affirmative capability was NOT cached, so it probes again immediately and skips with 0 warm-ups.
	runCompose("prep-rollback-b", "room-rollback-b")
	if probeHits.Load() != 2 || warmupCalls.Load() != 1 {
		t.Fatalf("after Room B rollback: probeHits=%d warmupCalls=%d, want 2 and 1", probeHits.Load(), warmupCalls.Load())
	}

	// Room C within the 30s negative cache window: hits negative cache without re-probing.
	runCompose("prep-rollback-c", "room-rollback-c")
	if probeHits.Load() != 2 || warmupCalls.Load() != 1 {
		t.Fatalf("after Room C negative cache hit: probeHits=%d warmupCalls=%d, want 2 and 1", probeHits.Load(), warmupCalls.Load())
	}

	// InvalidateRoomPrefixWarmups clears the negative cache; upgrading back re-probes and resumes warm-up on Room D.
	rolledBack.Store(false)
	f.daemon.InvalidateRoomPrefixWarmups()
	runCompose("prep-rollback-d", "room-rollback-d")
	if probeHits.Load() != 3 || warmupCalls.Load() != 2 {
		t.Fatalf("after Room D post-invalidation: probeHits=%d warmupCalls=%d, want 3 and 2", probeHits.Load(), warmupCalls.Load())
	}
}

func TestRoomPrefixWarmupRefusedByPostSwapIsNonFatal(t *testing.T) {
	cases := []struct {
		name      string
		warmupErr error
		tokens    int
	}{
		{
			name:      "200 skipped returning zero tokens leaves fingerprint unrecorded",
			warmupErr: nil,
			tokens:    0,
		},
		{
			name:      "400 unknown field require_transactional is non-fatal and leaves fingerprint unrecorded",
			warmupErr: errors.New("HTTP 400: unknown field 'require_transactional'"),
			tokens:    0,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var warmupCalls atomic.Int32
			f := newPiRoomWarmupFixture(t, func(opts *Options) {
				opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
					attempt := warmupCalls.Add(1)
					if attempt == 1 {
						return tc.tokens, tc.warmupErr
					}
					return 300, nil
				}
			})
			f.daemon.operationStream = f.stream
			f.daemon.touchParkedResident = func(string, string) bool { return true }

			cmd1 := piProviderPrepareCmd("prep-swap-1", "agent-1", "room-swap", true)
			if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd1); err != nil {
				t.Fatal(err)
			}
			waitForProviderPrepared(t, f.stream, "prep-swap-1")
			f.daemon.preparationWG.Wait()
			f.daemon.roomWarmupWG.Wait()
			if warmupCalls.Load() != 1 {
				t.Fatalf("first compose warmupCalls = %d, want 1", warmupCalls.Load())
			}

			// Because the swapped backend refused or skipped POST, no warmed fingerprint was recorded.
			f.daemon.roomWarmupMu.Lock()
			warmedCount := len(f.daemon.roomWarmupWarmed)
			f.daemon.roomWarmupMu.Unlock()
			if warmedCount != 0 {
				t.Fatalf("roomWarmupWarmed count = %d, want 0 after refused/skipped POST", warmedCount)
			}

			// A subsequent compose for the same Room is NOT deduped and succeeds once the backend is ready.
			cmd2 := piProviderPrepareCmd("prep-swap-2", "agent-1", "room-swap", true)
			if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd2); err != nil {
				t.Fatal(err)
			}
			waitForProviderPrepared(t, f.stream, "prep-swap-2")
			f.daemon.preparationWG.Wait()
			f.daemon.roomWarmupWG.Wait()
			if warmupCalls.Load() != 2 {
				t.Fatalf("retry compose warmupCalls = %d, want 2", warmupCalls.Load())
			}

			// Subsequent real operation.start succeeds cleanly without disturbance.
			opCmd := startFromPrepare(prepareCommand("op-after-swap"))
			opCmd.RuntimeType = "pi"
			opCmd.ExecutionContextKey = cmd1.ExecutionContextKey
			if err := f.daemon.handleOperationStart(t.Context(), f.stream, opCmd); err != nil {
				t.Fatalf("subsequent operation.start failed: %v", err)
			}
			f.daemon.operationWG.Wait()
		})
	}
}

func TestRoomPrefixWarmupBrowseInOtherRoomKeepsInFlightIntact(t *testing.T) {
	t.Run("pi browse in other room", func(t *testing.T) {
		warmupStarted := make(chan context.Context, 1)
		releaseWarmup := make(chan struct{})
		var releaseOnce sync.Once
		closeRelease := func() { releaseOnce.Do(func() { close(releaseWarmup) }) }

		var warmupCalls atomic.Int32
		var warmupCanceled atomic.Bool
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.WarmupRoomPrefix = func(ctx context.Context, _ RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				select {
				case warmupStarted <- ctx:
				default:
				}
				select {
				case <-releaseWarmup:
					return 450, nil
				case <-ctx.Done():
					warmupCanceled.Store(true)
					return 0, ctx.Err()
				}
			}
		})
		t.Cleanup(closeRelease)

		// Start compose warm-up in Room A and hold it in flight inside warmupFn.
		cmdRoomA := piProviderPrepareCmd("prep-room-a-compose", "agent-1", "room-a-compose", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdRoomA); err != nil {
			t.Fatal(err)
		}
		waitForProviderPrepared(t, f.stream, "prep-room-a-compose")

		var roomAWarmCtx context.Context
		select {
		case roomAWarmCtx = <-warmupStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("Room A compose warm-up did not enter warmupFn")
		}

		// Send a bare browse (warm_prefix: false) provider.prepare for Room B and wait for it to finish.
		cmdRoomB := piProviderPrepareCmd("prep-room-b-browse", "agent-1", "room-b-browse", false)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdRoomB); err != nil {
			t.Fatal(err)
		}
		waitForProviderPrepared(t, f.stream, "prep-room-b-browse")
		f.daemon.preparationWG.Wait()

		// Room A's warmCtx must still be active (not canceled by Room B's browse hint).
		if roomAWarmCtx.Err() != nil {
			t.Fatalf("Room A warmCtx was canceled by Room B browse: %v", roomAWarmCtx.Err())
		}
		if warmupCanceled.Load() {
			t.Fatal("Room A warm-up was canceled by Room B browse")
		}

		// Unblock Room A and verify it completes cleanly and records its warmed fingerprint.
		closeRelease()
		f.daemon.roomWarmupWG.Wait()
		if warmupCanceled.Load() {
			t.Fatal("Room A warm-up was unexpectedly canceled before completion")
		}
		if warmupCalls.Load() != 1 {
			t.Fatalf("warmupCalls = %d, want 1", warmupCalls.Load())
		}
		f.daemon.roomWarmupMu.Lock()
		warmedCount := len(f.daemon.roomWarmupWarmed)
		f.daemon.roomWarmupMu.Unlock()
		if warmedCount != 1 {
			t.Fatalf("roomWarmupWarmed count = %d, want 1 after Room A completion", warmedCount)
		}

		// A repeat compose for Room A hits the recorded fingerprint cache instead of re-warming.
		cmdRoomARepeat := piProviderPrepareCmd("prep-room-a-repeat", "agent-1", "room-a-compose", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdRoomARepeat); err != nil {
			t.Fatal(err)
		}
		waitForProviderPrepared(t, f.stream, "prep-room-a-repeat")
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if warmupCalls.Load() != 1 {
			t.Fatalf("repeat Room A compose warmupCalls = %d, want 1 (deduped by recorded fingerprint)", warmupCalls.Load())
		}
	})

	t.Run("codex browse in other room", func(t *testing.T) {
		probeStarted := make(chan context.Context, 1)
		releaseProbe := make(chan struct{})
		var releaseOnce sync.Once
		closeRelease := func() { releaseOnce.Do(func() { close(releaseProbe) }) }

		piBackend := &parkedPrepareBackend{}
		codexBackend := &parkedPrepareBackend{}
		codexHome := t.TempDir()
		var warmupCalls atomic.Int32
		var baseSpec provider.OperationSpec

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.EnabledRuntimes = []string{"pi", "codex"}
			opts.Runtimes = []string{"pi", "codex"}
			opts.OperationResolver = roomWarmupResolverFunc(func(_ context.Context, cmd protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
				spec := baseSpec
				spec.Provider = cmd.RuntimeType
				spec.ExecutablePath = cmd.RuntimeType
				if cmd.RuntimeType == "codex" {
					spec.Model = ""
					spec.LocalEngine = ""
					spec.CodexVersion = "0.155.1"
					spec.Environment = map[string]string{"CODEX_HOME": codexHome}
					spec.CreateProviderSessionID = ""
				}
				return spec, nil
			})
			opts.Executor.NewBackend = func(runtimeType string, _ native.Profile) (native.Runtime, error) {
				if runtimeType == "pi" {
					return piBackend, nil
				}
				return codexBackend, nil
			}
			opts.ProbeRoomWarmupCapabilities = func(probeCtx context.Context, _ string) localmodels.PolyStrataWarmupCapabilities {
				select {
				case probeStarted <- probeCtx:
				default:
				}
				<-releaseProbe
				boolFalse := false
				return localmodels.PolyStrataWarmupCapabilities{
					Probed:                 true,
					AllCached:              &boolFalse,
					EphemeralTransactional: true,
					PromptPerSecond:        220,
					RAMTotalGiB:            16,
				}
			}
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 450, nil
			}
		})
		baseSpec = f.spec
		t.Cleanup(closeRelease)

		// Start Pi compose warm-up in Room A and hold it in ProbeRoomWarmupCapabilities.
		cmdRoomA := piProviderPrepareCmd("prep-room-a-pi-compose", "agent-1", "room-a-pi", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdRoomA); err != nil {
			t.Fatal(err)
		}
		waitForProviderPrepared(t, f.stream, "prep-room-a-pi-compose")

		var roomAProbeCtx context.Context
		select {
		case roomAProbeCtx = <-probeStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("Room A Pi compose warm-up did not enter ProbeRoomWarmupCapabilities")
		}

		// Send a bare Codex browse (warm_prefix: false) prepare for Room B and wait for it to finish.
		cmdRoomB := protocol.Command{
			Type:                protocol.CommandProviderPrepare,
			ProtocolVersion:     protocol.Version,
			CommandID:           "cmd-room-b-codex-browse",
			RunnerID:            "computer-1",
			TenantID:            "tenant-1",
			AgentID:             "agent-1",
			RuntimeType:         "codex",
			ExecutionContextKey: string(mustJSON([]string{"meta", "agent-1", "room", "room-b-codex"})),
			RuntimeInstanceID:   "inst-1",
			Payload: mustJSON(map[string]any{
				"prepare_id": "prep-room-b-codex-browse",
				"runtime":    map[string]any{"type": "codex"},
				"session":    map[string]any{"threadId": "thread-b"},
			}),
		}
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdRoomB); err != nil {
			t.Fatal(err)
		}
		roomBReceipt := waitForProviderPrepared(t, f.stream, "prep-room-b-codex-browse")
		if roomBReceipt["outcome"] != "ready" {
			t.Fatalf("Room B codex browse outcome = %v, want ready", roomBReceipt["outcome"])
		}
		f.daemon.preparationWG.Wait()

		// Room A's warm-up must stay active across the unrelated Room B codex browse.
		if roomAProbeCtx.Err() != nil {
			t.Fatalf("Room A probeCtx was canceled by unrelated Room B codex browse: %v", roomAProbeCtx.Err())
		}

		// Unblock Room A's probe and verify Room A completes its Pi warm-up cleanly.
		closeRelease()
		f.daemon.roomWarmupWG.Wait()
		if len(codexBackend.executions()) != 1 {
			t.Fatalf("Room B codex backend executions = %d, want 1", len(codexBackend.executions()))
		}
		if warmupCalls.Load() != 1 {
			t.Fatalf("Room A Pi warmupCalls = %d, want 1", warmupCalls.Load())
		}
		f.daemon.roomWarmupMu.Lock()
		warmedCount := len(f.daemon.roomWarmupWarmed)
		f.daemon.roomWarmupMu.Unlock()
		if warmedCount != 1 {
			t.Fatalf("roomWarmupWarmed count = %d, want 1 after Room A completion", warmedCount)
		}
	})
}

type parkedPrepareBackend struct {
	mu      sync.Mutex
	options []native.RunSpec
	started chan struct{}
	once    sync.Once
	release chan struct{}
}

func (b *parkedPrepareBackend) Start(ctx context.Context, _ string, options native.RunSpec) (*native.Run, error) {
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
			return nil, ctx.Err()
		}
	}
	messages := make(chan native.Event)
	close(messages)
	results := make(chan native.Outcome, 1)
	results <- native.Outcome{Status: "completed", SessionID: "thread-1", Parked: true}
	close(results)
	return &native.Run{Events: messages, Outcome: results}, nil
}

func (b *parkedPrepareBackend) executions() []native.RunSpec {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]native.RunSpec(nil), b.options...)
}

type interceptProviderPreparedStream struct {
	*fakeStream
	targetPrepareID string
	blocked         chan struct{}
	release         chan struct{}
	once            sync.Once
}

func (s *interceptProviderPreparedStream) Send(ctx context.Context, event protocol.Event) error {
	if event.Type == protocol.EventProviderPrepared {
		var payload map[string]any
		if json.Unmarshal(event.Payload, &payload) == nil && payload["prepare_id"] == s.targetPrepareID {
			s.once.Do(func() { close(s.blocked) })
			<-s.release
		}
	}
	return s.fakeStream.Send(ctx, event)
}

type runtimeSwitchCase struct {
	runtimeType string
	session     map[string]any
}

func runtimeSwitchReplacementCases() []runtimeSwitchCase {
	return []runtimeSwitchCase{
		{runtimeType: "codex", session: map[string]any{"threadId": "thread-1"}},
		{runtimeType: "claude", session: map[string]any{"provider": "claude", "sessionId": "claude-sess-1"}},
		{runtimeType: "antigravity", session: map[string]any{"threadId": ""}},
	}
}

func newRuntimeSwitchFixture(
	t *testing.T,
	replacement runtimeSwitchCase,
	piBackend, replacementBackend *parkedPrepareBackend,
	extraOpts func(*Options),
) *piRoomWarmupFixture {
	t.Helper()
	codexHome := t.TempDir()
	var baseSpec provider.OperationSpec
	f := newPiRoomWarmupFixture(t, func(opts *Options) {
		opts.EnabledRuntimes = []string{"pi", replacement.runtimeType}
		opts.Runtimes = []string{"pi", replacement.runtimeType}
		opts.OperationResolver = roomWarmupResolverFunc(func(_ context.Context, cmd protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
			spec := baseSpec
			spec.Provider = cmd.RuntimeType
			spec.ExecutablePath = cmd.RuntimeType
			if cmd.RuntimeType != "pi" {
				spec.Model = ""
				spec.LocalEngine = ""
				spec.CodexVersion = "0.155.1"
				spec.Environment = map[string]string{"CODEX_HOME": codexHome}
				if cmd.RuntimeType == "claude" {
					spec.CreateProviderSessionID = "claude-sess-1"
				} else {
					spec.CreateProviderSessionID = ""
				}
			}
			return spec, nil
		})
		opts.Executor.NewBackend = func(runtimeType string, _ native.Profile) (native.Runtime, error) {
			if runtimeType == "pi" {
				return piBackend, nil
			}
			return replacementBackend, nil
		}
		if extraOpts != nil {
			extraOpts(opts)
		}
	})
	baseSpec = f.spec
	return f
}

func TestRoomPrefixWarmupRuntimeSwitchDoesNotUpgradePiPrepare(t *testing.T) {
	t.Run("compose prepare for another runtime cancels and replaces in-flight Pi browse prepare with zero Pi warmups", func(t *testing.T) {
		for _, replacement := range runtimeSwitchReplacementCases() {
			t.Run(replacement.runtimeType, func(t *testing.T) {
				piBackend := &parkedPrepareBackend{
					started: make(chan struct{}),
					release: make(chan struct{}),
				}
				replacementBackend := &parkedPrepareBackend{}
				var warmupCalls atomic.Int32
				f := newRuntimeSwitchFixture(t, replacement, piBackend, replacementBackend, func(opts *Options) {
					opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
						warmupCalls.Add(1)
						return 320, nil
					}
				})
				t.Cleanup(func() {
					select {
					case <-piBackend.release:
					default:
						close(piBackend.release)
					}
				})

				// Start and hold a Pi browse prepare in flight.
				piBrowseCmd := piProviderPrepareCmd("prep-pi-browse", "agent-1", "room-switch-"+replacement.runtimeType, false)
				if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, piBrowseCmd); err != nil {
					t.Fatal(err)
				}
				select {
				case <-piBackend.started:
				case <-time.After(2 * time.Second):
					t.Fatal("in-flight Pi browse prepare did not start")
				}

				// Send a compose prepare for the replacement runtime on the same context key.
				replaceCmd := piBrowseCmd
				replaceCmd.CommandID = "cmd-replace-" + replacement.runtimeType
				replaceCmd.RuntimeType = replacement.runtimeType
				replaceCmd.Payload = mustJSON(map[string]any{
					"prepare_id":  "prep-replace-" + replacement.runtimeType,
					"runtime":     map[string]any{"type": replacement.runtimeType},
					"session":     replacement.session,
					"warm_prefix": true,
				})
				if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, replaceCmd); err != nil {
					t.Fatal(err)
				}

				piReceipt := waitForProviderPrepared(t, f.stream, "prep-pi-browse")
				if piReceipt["outcome"] != "canceled" {
					t.Fatalf("superseded Pi browse prepare outcome = %v, want canceled", piReceipt["outcome"])
				}
				replaceReceipt := waitForProviderPrepared(t, f.stream, "prep-replace-"+replacement.runtimeType)
				if replaceReceipt["outcome"] != "ready" {
					t.Fatalf("replacement %s prepare outcome = %v, want ready (not already_ready)", replacement.runtimeType, replaceReceipt["outcome"])
				}

				f.daemon.preparationWG.Wait()
				f.daemon.roomWarmupWG.Wait()
				if len(replacementBackend.executions()) != 1 {
					t.Fatalf("replacement %s backend executions = %d, want 1", replacement.runtimeType, len(replacementBackend.executions()))
				}
				if warmupCalls.Load() != 0 {
					t.Fatalf("Pi warmupCalls after %s runtime switch = %d, want 0", replacement.runtimeType, warmupCalls.Load())
				}
			})
		}
	})

	t.Run("completed Pi compose prepare blocked sending receipt is rejected after same-context replacement becomes ready", func(t *testing.T) {
		for _, replacement := range runtimeSwitchReplacementCases() {
			t.Run(replacement.runtimeType, func(t *testing.T) {
				piBackend := &parkedPrepareBackend{}
				replacementBackend := &parkedPrepareBackend{}
				var probeCalls atomic.Int32
				var warmupCalls atomic.Int32

				f := newRuntimeSwitchFixture(t, replacement, piBackend, replacementBackend, func(opts *Options) {
					baseProbe := opts.ProbeRoomWarmupCapabilities
					opts.ProbeRoomWarmupCapabilities = func(ctx context.Context, model string) localmodels.PolyStrataWarmupCapabilities {
						probeCalls.Add(1)
						return baseProbe(ctx, model)
					}
					opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
						warmupCalls.Add(1)
						return 320, nil
					}
				})

				receiptBlocked := make(chan struct{})
				releaseReceipt := make(chan struct{})
				var releaseOnce sync.Once
				closeReleaseReceipt := func() { releaseOnce.Do(func() { close(releaseReceipt) }) }
				t.Cleanup(closeReleaseReceipt)

				wrappedStream := &interceptProviderPreparedStream{
					fakeStream:      f.stream,
					targetPrepareID: "prep-pi-compose",
					blocked:         receiptBlocked,
					release:         releaseReceipt,
				}

				// Complete a Pi compose prepare and block its goroutine inside stream.Send
				// after d.providerPrepares[key] has been removed and entry.done closed.
				piComposeCmd := piProviderPrepareCmd("prep-pi-compose", "agent-1", "room-receipt-race-"+replacement.runtimeType, true)
				if err := f.daemon.handleProviderPrepare(t.Context(), wrappedStream, piComposeCmd); err != nil {
					t.Fatal(err)
				}
				select {
				case <-receiptBlocked:
				case <-time.After(2 * time.Second):
					t.Fatal("Pi compose prepare did not reach sendProviderPrepared")
				}

				// Switch the same (agentID, roomID) to the replacement runtime and wait for it to become ready.
				replaceCmd := piComposeCmd
				replaceCmd.CommandID = "cmd-replace-receipt-" + replacement.runtimeType
				replaceCmd.RuntimeType = replacement.runtimeType
				replaceCmd.Payload = mustJSON(map[string]any{
					"prepare_id": "prep-replace-receipt-" + replacement.runtimeType,
					"runtime":    map[string]any{"type": replacement.runtimeType},
					"session":    replacement.session,
				})
				if err := f.daemon.handleProviderPrepare(t.Context(), wrappedStream, replaceCmd); err != nil {
					t.Fatal(err)
				}
				replaceReceipt := waitForProviderPrepared(t, f.stream, "prep-replace-receipt-"+replacement.runtimeType)
				if replaceReceipt["outcome"] != "ready" {
					t.Fatalf("replacement %s prepare outcome = %v, want ready", replacement.runtimeType, replaceReceipt["outcome"])
				}

				// Unblock the superseded Pi compose prepare receipt and wait for everything to settle.
				closeReleaseReceipt()
				piReceipt := waitForProviderPrepared(t, f.stream, "prep-pi-compose")
				if piReceipt["outcome"] != "ready" {
					t.Fatalf("superseded Pi compose prepare receipt outcome = %v, want ready", piReceipt["outcome"])
				}
				f.daemon.preparationWG.Wait()
				f.daemon.roomWarmupWG.Wait()

				if len(replacementBackend.executions()) != 1 {
					t.Fatalf("replacement %s backend executions = %d, want 1", replacement.runtimeType, len(replacementBackend.executions()))
				}
				if probeCalls.Load() != 0 {
					t.Fatalf("superseded Pi compose prepare probed capabilities %d times, want 0", probeCalls.Load())
				}
				if warmupCalls.Load() != 0 {
					t.Fatalf("superseded Pi compose prepare ran %d warmups after %s switch, want 0", warmupCalls.Load(), replacement.runtimeType)
				}
				f.daemon.roomWarmupMu.Lock()
				warmedCount := len(f.daemon.roomWarmupWarmed)
				f.daemon.roomWarmupMu.Unlock()
				if warmedCount != 0 {
					t.Fatalf("roomWarmupWarmed count = %d after %s switch, want 0", warmedCount, replacement.runtimeType)
				}
			})
		}
	})

	t.Run("active Pi compose warm-up blocked in status probe is canceled when same-context replacement becomes ready", func(t *testing.T) {
		for _, replacement := range runtimeSwitchReplacementCases() {
			t.Run(replacement.runtimeType, func(t *testing.T) {
				piBackend := &parkedPrepareBackend{}
				replacementBackend := &parkedPrepareBackend{}
				probeStarted := make(chan context.Context, 1)
				probeRelease := make(chan struct{})
				var releaseOnce sync.Once
				closeProbeRelease := func() { releaseOnce.Do(func() { close(probeRelease) }) }
				var warmupCalls atomic.Int32

				f := newRuntimeSwitchFixture(t, replacement, piBackend, replacementBackend, func(opts *Options) {
					opts.ProbeRoomWarmupCapabilities = func(probeCtx context.Context, _ string) localmodels.PolyStrataWarmupCapabilities {
						select {
						case probeStarted <- probeCtx:
						default:
						}
						<-probeRelease
						boolFalse := false
						return localmodels.PolyStrataWarmupCapabilities{
							Probed:                 true,
							AllCached:              &boolFalse,
							EphemeralTransactional: true,
							PromptPerSecond:        220,
							RAMTotalGiB:            16,
						}
					}
					opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
						warmupCalls.Add(1)
						return 320, nil
					}
				})
				t.Cleanup(closeProbeRelease)

				// Let Pi compose prepare complete and enter ProbeRoomWarmupCapabilities.
				piComposeCmd := piProviderPrepareCmd("prep-pi-probe", "agent-1", "room-probe-race-"+replacement.runtimeType, true)
				if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, piComposeCmd); err != nil {
					t.Fatal(err)
				}
				piReceipt := waitForProviderPrepared(t, f.stream, "prep-pi-probe")
				if piReceipt["outcome"] != "ready" {
					t.Fatalf("Pi compose prepare outcome = %v, want ready", piReceipt["outcome"])
				}
				var probeCtx context.Context
				select {
				case probeCtx = <-probeStarted:
				case <-time.After(2 * time.Second):
					t.Fatal("Pi compose warm-up did not enter ProbeRoomWarmupCapabilities")
				}

				// Switch the same (agentID, roomID) to the replacement runtime and wait for it to become ready.
				replaceCmd := piComposeCmd
				replaceCmd.CommandID = "cmd-replace-probe-" + replacement.runtimeType
				replaceCmd.RuntimeType = replacement.runtimeType
				replaceCmd.Payload = mustJSON(map[string]any{
					"prepare_id": "prep-replace-probe-" + replacement.runtimeType,
					"runtime":    map[string]any{"type": replacement.runtimeType},
					"session":    replacement.session,
				})
				if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, replaceCmd); err != nil {
					t.Fatal(err)
				}
				replaceReceipt := waitForProviderPrepared(t, f.stream, "prep-replace-probe-"+replacement.runtimeType)
				if replaceReceipt["outcome"] != "ready" {
					t.Fatalf("replacement %s prepare outcome = %v, want ready", replacement.runtimeType, replaceReceipt["outcome"])
				}

				// The active Pi warm-up slot must be canceled immediately.
				select {
				case <-probeCtx.Done():
				case <-time.After(2 * time.Second):
					t.Fatalf("active Pi warm-up probeCtx was not canceled after %s switch", replacement.runtimeType)
				}
				if probeCtx.Err() == nil {
					t.Fatalf("probeCtx.Err() = nil after %s switch, want canceled", replacement.runtimeType)
				}

				// Release the probe returning capable status and confirm zero warm-up execution or fingerprint recording.
				closeProbeRelease()
				f.daemon.preparationWG.Wait()
				f.daemon.roomWarmupWG.Wait()

				if len(replacementBackend.executions()) != 1 {
					t.Fatalf("replacement %s backend executions = %d, want 1", replacement.runtimeType, len(replacementBackend.executions()))
				}
				if warmupCalls.Load() != 0 {
					t.Fatalf("canceled Pi warm-up ran %d times after %s switch, want 0", warmupCalls.Load(), replacement.runtimeType)
				}
				f.daemon.roomWarmupMu.Lock()
				warmedCount := len(f.daemon.roomWarmupWarmed)
				f.daemon.roomWarmupMu.Unlock()
				if warmedCount != 0 {
					t.Fatalf("roomWarmupWarmed count = %d after %s switch, want 0", warmedCount, replacement.runtimeType)
				}
			})
		}
	})

	t.Run("Pi compose prepare upgrades in-flight Pi browse prepare and warms Pi once", func(t *testing.T) {
		piBackend := &parkedPrepareBackend{
			started: make(chan struct{}),
			release: make(chan struct{}),
		}
		var warmupCalls atomic.Int32
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.Executor.NewBackend = func(string, native.Profile) (native.Runtime, error) {
				return piBackend, nil
			}
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 360, nil
			}
		})
		t.Cleanup(func() {
			select {
			case <-piBackend.release:
			default:
				close(piBackend.release)
			}
		})

		piBrowseCmd := piProviderPrepareCmd("prep-pi-browse-same", "agent-1", "room-pi-upgrade", false)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, piBrowseCmd); err != nil {
			t.Fatal(err)
		}
		select {
		case <-piBackend.started:
		case <-time.After(2 * time.Second):
			t.Fatal("in-flight Pi browse prepare did not start")
		}

		piComposeCmd := piProviderPrepareCmd("prep-pi-compose-same", "agent-1", "room-pi-upgrade", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, piComposeCmd); err != nil {
			t.Fatal(err)
		}
		composeReceipt := waitForProviderPrepared(t, f.stream, "prep-pi-compose-same")
		if composeReceipt["outcome"] != "already_ready" {
			t.Fatalf("upgrading Pi compose receipt outcome = %v, want already_ready", composeReceipt["outcome"])
		}

		close(piBackend.release)
		browseReceipt := waitForProviderPrepared(t, f.stream, "prep-pi-browse-same")
		if browseReceipt["outcome"] != "ready" {
			t.Fatalf("upgraded Pi browse receipt outcome = %v, want ready", browseReceipt["outcome"])
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if len(piBackend.executions()) != 1 {
			t.Fatalf("Pi backend executions = %d, want 1", len(piBackend.executions()))
		}
		if warmupCalls.Load() != 1 {
			t.Fatalf("upgraded Pi warmupCalls = %d, want 1", warmupCalls.Load())
		}
	})
}

func TestRoomPrefixWarmupPiModelSwitchAndInvalidationEpoch(t *testing.T) {
	const (
		localModel = "localmodels/qwen3-32b"
		byokModel  = "localmodels-byok/gpt-4o-mini"
	)

	t.Run("Pi BYOK compose does not upgrade in-flight Pi local browse prepare", func(t *testing.T) {
		piBackend := &parkedPrepareBackend{
			started: make(chan struct{}),
			release: make(chan struct{}),
		}
		var warmupCalls atomic.Int32
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.Executor.NewBackend = func(string, native.Profile) (native.Runtime, error) {
				return piBackend, nil
			}
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 320, nil
			}
		})
		t.Cleanup(func() {
			select {
			case <-piBackend.release:
			default:
				close(piBackend.release)
			}
		})

		localBrowseCmd := piProviderPrepareCmdWithModel("prep-pi-local-browse", "agent-1", "room-pi-model-upgrade", localModel, false)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, localBrowseCmd); err != nil {
			t.Fatal(err)
		}
		select {
		case <-piBackend.started:
		case <-time.After(2 * time.Second):
			t.Fatal("in-flight Pi local browse prepare did not start")
		}

		byokComposeCmd := piProviderPrepareCmdWithModel("prep-pi-byok-compose", "agent-1", "room-pi-model-upgrade", byokModel, true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, byokComposeCmd); err != nil {
			t.Fatal(err)
		}
		byokReceipt := waitForProviderPrepared(t, f.stream, "prep-pi-byok-compose")
		if byokReceipt["outcome"] != "already_ready" {
			t.Fatalf("BYOK compose receipt outcome = %v, want already_ready", byokReceipt["outcome"])
		}

		close(piBackend.release)
		browseReceipt := waitForProviderPrepared(t, f.stream, "prep-pi-local-browse")
		if browseReceipt["outcome"] != "ready" {
			t.Fatalf("local browse receipt outcome = %v, want ready", browseReceipt["outcome"])
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		if warmupCalls.Load() != 0 {
			t.Fatalf("warmupCalls after BYOK model switch = %d, want 0", warmupCalls.Load())
		}
		f.daemon.roomWarmupMu.Lock()
		warmedCount := len(f.daemon.roomWarmupWarmed)
		f.daemon.roomWarmupMu.Unlock()
		if warmedCount != 0 {
			t.Fatalf("roomWarmupWarmed count = %d, want 0", warmedCount)
		}
	})

	t.Run("Pi local compose blocked sending receipt is rejected after same-context Pi BYOK browse", func(t *testing.T) {
		piBackend := &parkedPrepareBackend{}
		var parked atomic.Bool
		var probeCalls atomic.Int32
		var warmupCalls atomic.Int32

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.Executor.NewBackend = func(string, native.Profile) (native.Runtime, error) {
				return piBackend, nil
			}
			baseProbe := opts.ProbeRoomWarmupCapabilities
			opts.ProbeRoomWarmupCapabilities = func(ctx context.Context, model string) localmodels.PolyStrataWarmupCapabilities {
				probeCalls.Add(1)
				return baseProbe(ctx, model)
			}
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 320, nil
			}
		})
		f.daemon.touchParkedResident = func(string, string) bool { return parked.Load() }

		receiptBlocked := make(chan struct{})
		releaseReceipt := make(chan struct{})
		var releaseOnce sync.Once
		closeReleaseReceipt := func() { releaseOnce.Do(func() { close(releaseReceipt) }) }
		t.Cleanup(closeReleaseReceipt)

		wrappedStream := &interceptProviderPreparedStream{
			fakeStream:      f.stream,
			targetPrepareID: "prep-pi-local-compose-receipt",
			blocked:         receiptBlocked,
			release:         releaseReceipt,
		}

		localComposeCmd := piProviderPrepareCmdWithModel("prep-pi-local-compose-receipt", "agent-1", "room-pi-model-receipt", localModel, true)
		if err := f.daemon.handleProviderPrepare(t.Context(), wrappedStream, localComposeCmd); err != nil {
			t.Fatal(err)
		}
		select {
		case <-receiptBlocked:
		case <-time.After(2 * time.Second):
			t.Fatal("Pi local compose prepare did not reach sendProviderPrepared")
		}

		parked.Store(true)
		byokBrowseCmd := piProviderPrepareCmdWithModel("prep-pi-byok-browse-receipt", "agent-1", "room-pi-model-receipt", byokModel, false)
		if err := f.daemon.handleProviderPrepare(t.Context(), wrappedStream, byokBrowseCmd); err != nil {
			t.Fatal(err)
		}
		byokReceipt := waitForProviderPrepared(t, f.stream, "prep-pi-byok-browse-receipt")
		if byokReceipt["outcome"] != "already_ready" {
			t.Fatalf("BYOK browse receipt outcome = %v, want already_ready", byokReceipt["outcome"])
		}

		closeReleaseReceipt()
		localReceipt := waitForProviderPrepared(t, f.stream, "prep-pi-local-compose-receipt")
		if localReceipt["outcome"] != "ready" {
			t.Fatalf("superseded Pi local compose receipt outcome = %v, want ready", localReceipt["outcome"])
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		if probeCalls.Load() != 0 {
			t.Fatalf("superseded Pi local compose probed capabilities %d times, want 0", probeCalls.Load())
		}
		if warmupCalls.Load() != 0 {
			t.Fatalf("superseded Pi local compose ran %d warmups, want 0", warmupCalls.Load())
		}
		f.daemon.roomWarmupMu.Lock()
		warmedCount := len(f.daemon.roomWarmupWarmed)
		f.daemon.roomWarmupMu.Unlock()
		if warmedCount != 0 {
			t.Fatalf("roomWarmupWarmed count = %d, want 0", warmedCount)
		}
	})

	t.Run("active Pi local compose warm-up blocked in status probe is canceled on same-context Pi BYOK browse", func(t *testing.T) {
		piBackend := &parkedPrepareBackend{}
		var parked atomic.Bool
		probeStarted := make(chan context.Context, 1)
		probeRelease := make(chan struct{})
		var releaseOnce sync.Once
		closeProbeRelease := func() { releaseOnce.Do(func() { close(probeRelease) }) }
		var warmupCalls atomic.Int32

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.Executor.NewBackend = func(string, native.Profile) (native.Runtime, error) {
				return piBackend, nil
			}
			opts.ProbeRoomWarmupCapabilities = func(probeCtx context.Context, _ string) localmodels.PolyStrataWarmupCapabilities {
				select {
				case probeStarted <- probeCtx:
				default:
				}
				<-probeRelease
				boolFalse := false
				return localmodels.PolyStrataWarmupCapabilities{
					Probed:                 true,
					AllCached:              &boolFalse,
					EphemeralTransactional: true,
					PromptPerSecond:        220,
					RAMTotalGiB:            16,
				}
			}
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 320, nil
			}
		})
		f.daemon.touchParkedResident = func(string, string) bool { return parked.Load() }
		t.Cleanup(closeProbeRelease)

		localComposeCmd := piProviderPrepareCmdWithModel("prep-pi-local-probe", "agent-1", "room-pi-model-probe", localModel, true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, localComposeCmd); err != nil {
			t.Fatal(err)
		}
		localReceipt := waitForProviderPrepared(t, f.stream, "prep-pi-local-probe")
		if localReceipt["outcome"] != "ready" {
			t.Fatalf("Pi local compose receipt outcome = %v, want ready", localReceipt["outcome"])
		}
		var probeCtx context.Context
		select {
		case probeCtx = <-probeStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("Pi local compose warm-up did not enter ProbeRoomWarmupCapabilities")
		}

		parked.Store(true)
		byokBrowseCmd := piProviderPrepareCmdWithModel("prep-pi-byok-probe-browse", "agent-1", "room-pi-model-probe", byokModel, false)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, byokBrowseCmd); err != nil {
			t.Fatal(err)
		}
		byokReceipt := waitForProviderPrepared(t, f.stream, "prep-pi-byok-probe-browse")
		if byokReceipt["outcome"] != "already_ready" {
			t.Fatalf("BYOK browse receipt outcome = %v, want already_ready", byokReceipt["outcome"])
		}

		select {
		case <-probeCtx.Done():
		case <-time.After(2 * time.Second):
			t.Fatal("active Pi local warm-up probeCtx was not canceled after same-context BYOK browse")
		}
		if probeCtx.Err() == nil {
			t.Fatal("probeCtx.Err() = nil after BYOK browse, want canceled")
		}

		closeProbeRelease()
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		if warmupCalls.Load() != 0 {
			t.Fatalf("canceled Pi local warm-up ran %d times, want 0", warmupCalls.Load())
		}
		f.daemon.roomWarmupMu.Lock()
		warmedCount := len(f.daemon.roomWarmupWarmed)
		f.daemon.roomWarmupMu.Unlock()
		if warmedCount != 0 {
			t.Fatalf("roomWarmupWarmed count = %d, want 0", warmedCount)
		}
	})

	t.Run("delayed Pi compose receipt after InvalidateRoomPrefixWarmups is fenced while subsequent compose warms", func(t *testing.T) {
		piBackend := &parkedPrepareBackend{}
		var probeCalls atomic.Int32
		var warmupCalls atomic.Int32

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.Executor.NewBackend = func(string, native.Profile) (native.Runtime, error) {
				return piBackend, nil
			}
			baseProbe := opts.ProbeRoomWarmupCapabilities
			opts.ProbeRoomWarmupCapabilities = func(ctx context.Context, model string) localmodels.PolyStrataWarmupCapabilities {
				probeCalls.Add(1)
				return baseProbe(ctx, model)
			}
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 340, nil
			}
		})

		receiptBlocked := make(chan struct{})
		releaseReceipt := make(chan struct{})
		var releaseOnce sync.Once
		closeReleaseReceipt := func() { releaseOnce.Do(func() { close(releaseReceipt) }) }
		t.Cleanup(closeReleaseReceipt)

		wrappedStream := &interceptProviderPreparedStream{
			fakeStream:      f.stream,
			targetPrepareID: "prep-pi-before-invalidate",
			blocked:         receiptBlocked,
			release:         releaseReceipt,
		}

		beforeCmd := piProviderPrepareCmdWithModel("prep-pi-before-invalidate", "agent-1", "room-invalidate-epoch", localModel, true)
		if err := f.daemon.handleProviderPrepare(t.Context(), wrappedStream, beforeCmd); err != nil {
			t.Fatal(err)
		}
		select {
		case <-receiptBlocked:
		case <-time.After(2 * time.Second):
			t.Fatal("pre-invalidation Pi compose prepare did not reach sendProviderPrepared")
		}

		// Invalidate while the endpoint remains available and before the delayed receipt resumes.
		f.daemon.InvalidateRoomPrefixWarmups()

		closeReleaseReceipt()
		beforeReceipt := waitForProviderPrepared(t, f.stream, "prep-pi-before-invalidate")
		if beforeReceipt["outcome"] != "ready" {
			t.Fatalf("pre-invalidation Pi compose receipt outcome = %v, want ready", beforeReceipt["outcome"])
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		if probeCalls.Load() != 0 {
			t.Fatalf("pre-invalidation delayed receipt probed capabilities %d times, want 0", probeCalls.Load())
		}
		if warmupCalls.Load() != 0 {
			t.Fatalf("pre-invalidation delayed receipt ran %d warmups, want 0", warmupCalls.Load())
		}
		f.daemon.roomWarmupMu.Lock()
		warmedBefore := len(f.daemon.roomWarmupWarmed)
		f.daemon.roomWarmupMu.Unlock()
		if warmedBefore != 0 {
			t.Fatalf("roomWarmupWarmed count after fenced receipt = %d, want 0", warmedBefore)
		}

		// A fresh Pi compose prepare after InvalidateRoomPrefixWarmups receives a new epoch and warms once.
		afterCmd := piProviderPrepareCmdWithModel("prep-pi-after-invalidate", "agent-1", "room-invalidate-epoch", localModel, true)
		if err := f.daemon.handleProviderPrepare(t.Context(), wrappedStream, afterCmd); err != nil {
			t.Fatal(err)
		}
		afterReceipt := waitForProviderPrepared(t, f.stream, "prep-pi-after-invalidate")
		if afterReceipt["outcome"] != "ready" {
			t.Fatalf("post-invalidation Pi compose receipt outcome = %v, want ready", afterReceipt["outcome"])
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		if probeCalls.Load() != 1 {
			t.Fatalf("post-invalidation probeCalls = %d, want 1", probeCalls.Load())
		}
		if warmupCalls.Load() != 1 {
			t.Fatalf("post-invalidation warmupCalls = %d, want 1", warmupCalls.Load())
		}
		f.daemon.roomWarmupMu.Lock()
		warmedAfter := len(f.daemon.roomWarmupWarmed)
		f.daemon.roomWarmupMu.Unlock()
		if warmedAfter != 1 {
			t.Fatalf("roomWarmupWarmed count after recovery = %d, want 1", warmedAfter)
		}
	})

	t.Run("same-model Pi compose still upgrades in-flight Pi browse and warms once", func(t *testing.T) {
		piBackend := &parkedPrepareBackend{
			started: make(chan struct{}),
			release: make(chan struct{}),
		}
		var warmupCalls atomic.Int32
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.Executor.NewBackend = func(string, native.Profile) (native.Runtime, error) {
				return piBackend, nil
			}
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 360, nil
			}
		})
		t.Cleanup(func() {
			select {
			case <-piBackend.release:
			default:
				close(piBackend.release)
			}
		})

		browseCmd := piProviderPrepareCmdWithModel("prep-pi-same-model-browse", "agent-1", "room-pi-same-model", localModel, false)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, browseCmd); err != nil {
			t.Fatal(err)
		}
		select {
		case <-piBackend.started:
		case <-time.After(2 * time.Second):
			t.Fatal("in-flight Pi browse prepare did not start")
		}

		composeCmd := piProviderPrepareCmdWithModel("prep-pi-same-model-compose", "agent-1", "room-pi-same-model", localModel, true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, composeCmd); err != nil {
			t.Fatal(err)
		}
		composeReceipt := waitForProviderPrepared(t, f.stream, "prep-pi-same-model-compose")
		if composeReceipt["outcome"] != "already_ready" {
			t.Fatalf("same-model compose receipt outcome = %v, want already_ready", composeReceipt["outcome"])
		}

		close(piBackend.release)
		browseReceipt := waitForProviderPrepared(t, f.stream, "prep-pi-same-model-browse")
		if browseReceipt["outcome"] != "ready" {
			t.Fatalf("same-model browse receipt outcome = %v, want ready", browseReceipt["outcome"])
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		if warmupCalls.Load() != 1 {
			t.Fatalf("same-model upgraded warmupCalls = %d, want 1", warmupCalls.Load())
		}
		f.daemon.roomWarmupMu.Lock()
		warmedCount := len(f.daemon.roomWarmupWarmed)
		f.daemon.roomWarmupMu.Unlock()
		if warmedCount != 1 {
			t.Fatalf("roomWarmupWarmed count = %d, want 1", warmedCount)
		}
	})

	t.Run("fresh local Pi compose replaces in-flight BYOK Pi browse and warms local model once", func(t *testing.T) {
		firstBackend := &parkedPrepareBackend{
			started: make(chan struct{}),
			release: make(chan struct{}),
		}
		secondBackend := &parkedPrepareBackend{}
		var (
			backendCalls atomic.Int32
			warmupCalls  atomic.Int32
			warmedMu     sync.Mutex
			warmedModels []string
			baseSpec     provider.OperationSpec
		)
		var releaseOnce sync.Once
		closeFirstRelease := func() { releaseOnce.Do(func() { close(firstBackend.release) }) }

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.Executor.NewBackend = func(string, native.Profile) (native.Runtime, error) {
				if backendCalls.Add(1) == 1 {
					return firstBackend, nil
				}
				return secondBackend, nil
			}
			opts.OperationResolver = roomWarmupResolverFunc(func(_ context.Context, cmd protocol.Command, payload json.RawMessage) (provider.OperationSpec, error) {
				var start struct {
					Runtime json.RawMessage `json:"runtime"`
				}
				if err := json.Unmarshal(payload, &start); err != nil {
					return provider.OperationSpec{}, err
				}
				model := providerPrepareRequestedModel(cmd.RuntimeType, start.Runtime)
				spec := baseSpec
				spec.Model = model
				if localmodels.IsByokRuntimeModel(model) {
					spec.LocalEngine = ""
				}
				return spec, nil
			})
			opts.WarmupRoomPrefix = func(_ context.Context, req RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				warmedMu.Lock()
				warmedModels = append(warmedModels, req.Model)
				warmedMu.Unlock()
				return 380, nil
			}
		})
		baseSpec = f.spec
		t.Cleanup(closeFirstRelease)

		byokBrowseCmd := piProviderPrepareCmdWithModel("prep-obsolete-byok-browse", "agent-1", "room-replace-byok", byokModel, false)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, byokBrowseCmd); err != nil {
			t.Fatal(err)
		}
		select {
		case <-firstBackend.started:
		case <-time.After(2 * time.Second):
			t.Fatal("in-flight BYOK Pi browse prepare did not start")
		}

		localComposeCmd := piProviderPrepareCmdWithModel("prep-fresh-local-compose", "agent-1", "room-replace-byok", localModel, true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, localComposeCmd); err != nil {
			t.Fatal(err)
		}

		browseReceipt := waitForProviderPrepared(t, f.stream, "prep-obsolete-byok-browse")
		if browseReceipt["outcome"] != "canceled" {
			t.Fatalf("obsolete BYOK browse receipt outcome = %v, want canceled", browseReceipt["outcome"])
		}
		composeReceipt := waitForProviderPrepared(t, f.stream, "prep-fresh-local-compose")
		if composeReceipt["outcome"] != "ready" {
			t.Fatalf("fresh local compose receipt outcome = %v, want ready", composeReceipt["outcome"])
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		if firstExecs := firstBackend.executions(); len(firstExecs) != 1 || firstExecs[0].Model != byokModel {
			t.Fatalf("first backend executions = %+v, want 1 BYOK execution", firstExecs)
		}
		if secondExecs := secondBackend.executions(); len(secondExecs) != 1 || secondExecs[0].Model != localModel {
			t.Fatalf("second backend executions = %+v, want 1 local execution", secondExecs)
		}
		if warmupCalls.Load() != 1 {
			t.Fatalf("fresh local compose warmupCalls = %d, want 1", warmupCalls.Load())
		}
		warmedMu.Lock()
		gotModels := append([]string(nil), warmedModels...)
		warmedMu.Unlock()
		if len(gotModels) != 1 || gotModels[0] != localModel {
			t.Fatalf("warmedModels = %v, want [%s]", gotModels, localModel)
		}
		effectivePrompt := native.EffectivePiSystemPrompt(native.RunSpec{
			Dir:                baseSpec.WorkingDirectory,
			Model:              localModel,
			DefaultModel:       baseSpec.DefaultModel,
			ContextWindow:      baseSpec.ContextWindow,
			DisableMicroPrefix: f.daemon.executor.DisableMicroPrefix,
			SystemPrompt:       baseSpec.SystemPrompt,
		})
		wantFP := roomPrefixWarmupFingerprint(localModel, baseSpec.ThinkingLevel, baseSpec.WorkingDirectory, "", baseSpec.ContextSkillDigest, effectivePrompt)
		f.daemon.roomWarmupMu.Lock()
		warmedCount := len(f.daemon.roomWarmupWarmed)
		entry, hasLocalModel := f.daemon.roomWarmupWarmed[localModel]
		f.daemon.roomWarmupMu.Unlock()
		if warmedCount != 1 || !hasLocalModel || entry.fingerprint != wantFP {
			t.Fatalf("roomWarmupWarmed count = %d, hasLocalModel = %v, fp = %q, want 1, true, %q", warmedCount, hasLocalModel, entry.fingerprint, wantFP)
		}
	})

	t.Run("fresh local Pi compose replaces invalidated in-flight local Pi browse and warms once", func(t *testing.T) {
		firstBackend := &parkedPrepareBackend{
			started: make(chan struct{}),
			release: make(chan struct{}),
		}
		secondBackend := &parkedPrepareBackend{}
		var (
			backendCalls atomic.Int32
			probeCalls   atomic.Int32
			warmupCalls  atomic.Int32
			baseSpec     provider.OperationSpec
		)
		var releaseOnce sync.Once
		closeFirstRelease := func() { releaseOnce.Do(func() { close(firstBackend.release) }) }

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.Executor.NewBackend = func(string, native.Profile) (native.Runtime, error) {
				if backendCalls.Add(1) == 1 {
					return firstBackend, nil
				}
				return secondBackend, nil
			}
			baseProbe := opts.ProbeRoomWarmupCapabilities
			opts.ProbeRoomWarmupCapabilities = func(ctx context.Context, model string) localmodels.PolyStrataWarmupCapabilities {
				probeCalls.Add(1)
				return baseProbe(ctx, model)
			}
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 390, nil
			}
		})
		baseSpec = f.spec
		t.Cleanup(closeFirstRelease)

		localBrowseCmd := piProviderPrepareCmdWithModel("prep-invalidated-local-browse", "agent-1", "room-replace-invalidated", localModel, false)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, localBrowseCmd); err != nil {
			t.Fatal(err)
		}
		select {
		case <-firstBackend.started:
		case <-time.After(2 * time.Second):
			t.Fatal("in-flight local Pi browse prepare did not start")
		}

		// Invalidate while the old browse prepare is still in flight.
		f.daemon.InvalidateRoomPrefixWarmups()

		localComposeCmd := piProviderPrepareCmdWithModel("prep-fresh-after-invalidate-compose", "agent-1", "room-replace-invalidated", localModel, true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, localComposeCmd); err != nil {
			t.Fatal(err)
		}

		browseReceipt := waitForProviderPrepared(t, f.stream, "prep-invalidated-local-browse")
		if browseReceipt["outcome"] != "canceled" {
			t.Fatalf("invalidated local browse receipt outcome = %v, want canceled", browseReceipt["outcome"])
		}
		composeReceipt := waitForProviderPrepared(t, f.stream, "prep-fresh-after-invalidate-compose")
		if composeReceipt["outcome"] != "ready" {
			t.Fatalf("fresh local compose receipt outcome = %v, want ready", composeReceipt["outcome"])
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		if len(firstBackend.executions()) != 1 {
			t.Fatalf("first backend executions = %d, want 1", len(firstBackend.executions()))
		}
		if len(secondBackend.executions()) != 1 {
			t.Fatalf("second backend executions = %d, want 1", len(secondBackend.executions()))
		}
		if probeCalls.Load() != 1 {
			t.Fatalf("probeCalls = %d, want 1", probeCalls.Load())
		}
		if warmupCalls.Load() != 1 {
			t.Fatalf("warmupCalls = %d, want 1", warmupCalls.Load())
		}
		effectivePrompt := native.EffectivePiSystemPrompt(native.RunSpec{
			Dir:                baseSpec.WorkingDirectory,
			Model:              localModel,
			DefaultModel:       baseSpec.DefaultModel,
			ContextWindow:      baseSpec.ContextWindow,
			DisableMicroPrefix: f.daemon.executor.DisableMicroPrefix,
			SystemPrompt:       baseSpec.SystemPrompt,
		})
		wantFP := roomPrefixWarmupFingerprint(localModel, baseSpec.ThinkingLevel, baseSpec.WorkingDirectory, "", baseSpec.ContextSkillDigest, effectivePrompt)
		f.daemon.roomWarmupMu.Lock()
		warmedCount := len(f.daemon.roomWarmupWarmed)
		entry, hasLocalModel := f.daemon.roomWarmupWarmed[localModel]
		f.daemon.roomWarmupMu.Unlock()
		if warmedCount != 1 || !hasLocalModel || entry.fingerprint != wantFP {
			t.Fatalf("roomWarmupWarmed count = %d, hasLocalModel = %v, fp = %q, want 1, true, %q", warmedCount, hasLocalModel, entry.fingerprint, wantFP)
		}
	})
}

func TestRoomPrefixWarmupOlderComposeCannotCancelNewerRoom(t *testing.T) {
	specForContext := func(base provider.OperationSpec, contextKey string) provider.OperationSpec {
		spec := base
		spec.SystemPrompt = base.SystemPrompt + "\nContext: " + contextKey
		return spec
	}
	fingerprintForContext := func(d *Daemon, base provider.OperationSpec, contextKey string) string {
		spec := specForContext(base, contextKey)
		effectivePrompt := native.EffectivePiSystemPrompt(native.RunSpec{
			Dir:                spec.WorkingDirectory,
			Model:              spec.Model,
			DefaultModel:       spec.DefaultModel,
			ContextWindow:      spec.ContextWindow,
			DisableMicroPrefix: d.executor.DisableMicroPrefix,
			SystemPrompt:       spec.SystemPrompt,
		})
		return roomPrefixWarmupFingerprint(spec.Model, spec.ThinkingLevel, spec.WorkingDirectory, "", spec.ContextSkillDigest, effectivePrompt)
	}
	assertOnlyWarmedFingerprint := func(t *testing.T, d *Daemon, wantFP, absentFP string) {
		t.Helper()
		d.roomWarmupMu.Lock()
		defer d.roomWarmupMu.Unlock()
		if len(d.roomWarmupWarmed) != 1 {
			t.Fatalf("roomWarmupWarmed count = %d, want 1", len(d.roomWarmupWarmed))
		}
		entry, ok := d.roomWarmupWarmed["localmodels/qwen3-32b"]
		if !ok || entry.fingerprint != wantFP {
			t.Fatalf("expected fingerprint %s not recorded in roomWarmupWarmed (ok=%v got=%q)", wantFP, ok, entry.fingerprint)
		}
		if entry.fingerprint == absentFP {
			t.Fatalf("unexpected fingerprint %s recorded in roomWarmupWarmed", absentFP)
		}
	}

	t.Run("delayed Room A compose held in resolver does not cancel newer Room B warmup", func(t *testing.T) {
		piBackend := &parkedPrepareBackend{}
		resolveAStarted := make(chan struct{})
		releaseResolveA := make(chan struct{})
		warmBStarted := make(chan context.Context, 1)
		releaseWarmB := make(chan struct{})
		var (
			resolveAOnce     sync.Once
			releaseAOnce     sync.Once
			releaseWarmBOnce sync.Once
			warmACalls       atomic.Int32
			warmBCalls       atomic.Int32
			baseSpec         provider.OperationSpec
		)
		closeReleaseA := func() { releaseAOnce.Do(func() { close(releaseResolveA) }) }
		closeReleaseWarmB := func() { releaseWarmBOnce.Do(func() { close(releaseWarmB) }) }

		cmdA := piProviderPrepareCmd("prep-order-a-resolve", "agent-1", "room-order-a-resolve", true)
		cmdB := piProviderPrepareCmd("prep-order-b-resolve", "agent-1", "room-order-b-resolve", true)
		roomAKey := cmdA.ExecutionContextKey
		roomBKey := cmdB.ExecutionContextKey

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.Executor.NewBackend = func(string, native.Profile) (native.Runtime, error) {
				return piBackend, nil
			}
			opts.OperationResolver = roomWarmupResolverFunc(func(_ context.Context, cmd protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
				if cmd.ExecutionContextKey == roomAKey {
					resolveAOnce.Do(func() { close(resolveAStarted) })
					<-releaseResolveA
				}
				return specForContext(baseSpec, cmd.ExecutionContextKey), nil
			})
			opts.WarmupRoomPrefix = func(ctx context.Context, req RoomPrefixWarmupRequest) (int, error) {
				if strings.Contains(req.SystemPrompt, roomAKey) {
					warmACalls.Add(1)
					return 420, nil
				}
				if strings.Contains(req.SystemPrompt, roomBKey) {
					warmBCalls.Add(1)
					select {
					case warmBStarted <- ctx:
					default:
					}
					select {
					case <-releaseWarmB:
						return 420, nil
					case <-ctx.Done():
						return 0, ctx.Err()
					}
				}
				return 0, errors.New("unexpected warmup room")
			}
		})
		baseSpec = f.spec
		t.Cleanup(closeReleaseA)
		t.Cleanup(closeReleaseWarmB)

		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdA); err != nil {
			t.Fatal(err)
		}
		select {
		case <-resolveAStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("Room A compose did not enter OperationResolver.Resolve")
		}

		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdB); err != nil {
			t.Fatal(err)
		}
		receiptB := waitForProviderPrepared(t, f.stream, "prep-order-b-resolve")
		if receiptB["outcome"] != "ready" {
			t.Fatalf("Room B receipt outcome = %v, want ready", receiptB["outcome"])
		}
		var warmBCtx context.Context
		select {
		case warmBCtx = <-warmBStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("Room B compose did not enter WarmupRoomPrefix")
		}

		closeReleaseA()
		receiptA := waitForProviderPrepared(t, f.stream, "prep-order-a-resolve")
		if receiptA["outcome"] != "ready" {
			t.Fatalf("Room A receipt outcome = %v, want ready", receiptA["outcome"])
		}
		f.daemon.preparationWG.Wait()

		if warmBCtx.Err() != nil {
			t.Fatalf("Room B warmCtx was canceled by older delayed Room A compose: %v", warmBCtx.Err())
		}

		closeReleaseWarmB()
		f.daemon.roomWarmupWG.Wait()

		if warmACalls.Load() != 0 {
			t.Fatalf("Room A warmACalls = %d, want 0", warmACalls.Load())
		}
		if warmBCalls.Load() != 1 {
			t.Fatalf("Room B warmBCalls = %d, want 1", warmBCalls.Load())
		}
		fpA := fingerprintForContext(f.daemon, baseSpec, roomAKey)
		fpB := fingerprintForContext(f.daemon, baseSpec, roomBKey)
		assertOnlyWarmedFingerprint(t, f.daemon, fpB, fpA)
	})

	t.Run("delayed Room A compose held sending receipt does not cancel newer Room B warmup", func(t *testing.T) {
		piBackend := &parkedPrepareBackend{}
		receiptBlocked := make(chan struct{})
		releaseReceipt := make(chan struct{})
		warmBStarted := make(chan context.Context, 1)
		releaseWarmB := make(chan struct{})
		var (
			releaseReceiptOnce sync.Once
			releaseWarmBOnce   sync.Once
			warmACalls         atomic.Int32
			warmBCalls         atomic.Int32
			baseSpec           provider.OperationSpec
		)
		closeReleaseReceipt := func() { releaseReceiptOnce.Do(func() { close(releaseReceipt) }) }
		closeReleaseWarmB := func() { releaseWarmBOnce.Do(func() { close(releaseWarmB) }) }

		cmdA := piProviderPrepareCmd("prep-order-a-receipt", "agent-1", "room-order-a-receipt", true)
		cmdB := piProviderPrepareCmd("prep-order-b-receipt", "agent-1", "room-order-b-receipt", true)
		roomAKey := cmdA.ExecutionContextKey
		roomBKey := cmdB.ExecutionContextKey

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.Executor.NewBackend = func(string, native.Profile) (native.Runtime, error) {
				return piBackend, nil
			}
			opts.OperationResolver = roomWarmupResolverFunc(func(_ context.Context, cmd protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
				return specForContext(baseSpec, cmd.ExecutionContextKey), nil
			})
			opts.WarmupRoomPrefix = func(ctx context.Context, req RoomPrefixWarmupRequest) (int, error) {
				if strings.Contains(req.SystemPrompt, roomAKey) {
					warmACalls.Add(1)
					return 420, nil
				}
				if strings.Contains(req.SystemPrompt, roomBKey) {
					warmBCalls.Add(1)
					select {
					case warmBStarted <- ctx:
					default:
					}
					select {
					case <-releaseWarmB:
						return 420, nil
					case <-ctx.Done():
						return 0, ctx.Err()
					}
				}
				return 0, errors.New("unexpected warmup room")
			}
		})
		baseSpec = f.spec
		t.Cleanup(closeReleaseReceipt)
		t.Cleanup(closeReleaseWarmB)

		wrappedStream := &interceptProviderPreparedStream{
			fakeStream:      f.stream,
			targetPrepareID: "prep-order-a-receipt",
			blocked:         receiptBlocked,
			release:         releaseReceipt,
		}

		if err := f.daemon.handleProviderPrepare(t.Context(), wrappedStream, cmdA); err != nil {
			t.Fatal(err)
		}
		select {
		case <-receiptBlocked:
		case <-time.After(2 * time.Second):
			t.Fatal("Room A compose did not reach sendProviderPrepared")
		}

		if err := f.daemon.handleProviderPrepare(t.Context(), wrappedStream, cmdB); err != nil {
			t.Fatal(err)
		}
		receiptB := waitForProviderPrepared(t, f.stream, "prep-order-b-receipt")
		if receiptB["outcome"] != "ready" {
			t.Fatalf("Room B receipt outcome = %v, want ready", receiptB["outcome"])
		}
		var warmBCtx context.Context
		select {
		case warmBCtx = <-warmBStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("Room B compose did not enter WarmupRoomPrefix")
		}

		closeReleaseReceipt()
		receiptA := waitForProviderPrepared(t, f.stream, "prep-order-a-receipt")
		if receiptA["outcome"] != "ready" {
			t.Fatalf("Room A receipt outcome = %v, want ready", receiptA["outcome"])
		}
		f.daemon.preparationWG.Wait()

		if warmBCtx.Err() != nil {
			t.Fatalf("Room B warmCtx was canceled by older delayed Room A receipt: %v", warmBCtx.Err())
		}

		closeReleaseWarmB()
		f.daemon.roomWarmupWG.Wait()

		if warmACalls.Load() != 0 {
			t.Fatalf("Room A warmACalls = %d, want 0", warmACalls.Load())
		}
		if warmBCalls.Load() != 1 {
			t.Fatalf("Room B warmBCalls = %d, want 1", warmBCalls.Load())
		}
		fpA := fingerprintForContext(f.daemon, baseSpec, roomAKey)
		fpB := fingerprintForContext(f.daemon, baseSpec, roomBKey)
		assertOnlyWarmedFingerprint(t, f.daemon, fpB, fpA)
	})

	t.Run("invalidation between delayed Room A and Room B plus Room A browse keep Room B running", func(t *testing.T) {
		piBackend := &parkedPrepareBackend{}
		resolveAStarted := make(chan struct{})
		releaseResolveA := make(chan struct{})
		warmBStarted := make(chan context.Context, 1)
		releaseWarmB := make(chan struct{})
		var (
			resolveAOnce     sync.Once
			releaseAOnce     sync.Once
			releaseWarmBOnce sync.Once
			warmACalls       atomic.Int32
			warmBCalls       atomic.Int32
			baseSpec         provider.OperationSpec
		)
		closeReleaseA := func() { releaseAOnce.Do(func() { close(releaseResolveA) }) }
		closeReleaseWarmB := func() { releaseWarmBOnce.Do(func() { close(releaseWarmB) }) }

		cmdA := piProviderPrepareCmd("prep-order-a-inv", "agent-1", "room-order-a-inv", true)
		cmdB := piProviderPrepareCmd("prep-order-b-inv", "agent-1", "room-order-b-inv", true)
		cmdABrowse := piProviderPrepareCmd("prep-order-a-browse", "agent-1", "room-order-a-inv", false)
		roomAKey := cmdA.ExecutionContextKey
		roomBKey := cmdB.ExecutionContextKey

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.Executor.NewBackend = func(string, native.Profile) (native.Runtime, error) {
				return piBackend, nil
			}
			opts.OperationResolver = roomWarmupResolverFunc(func(_ context.Context, cmd protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
				if cmd.CommandID == cmdA.CommandID {
					resolveAOnce.Do(func() { close(resolveAStarted) })
					<-releaseResolveA
				}
				return specForContext(baseSpec, cmd.ExecutionContextKey), nil
			})
			opts.WarmupRoomPrefix = func(ctx context.Context, req RoomPrefixWarmupRequest) (int, error) {
				if strings.Contains(req.SystemPrompt, roomAKey) {
					warmACalls.Add(1)
					return 420, nil
				}
				if strings.Contains(req.SystemPrompt, roomBKey) {
					warmBCalls.Add(1)
					select {
					case warmBStarted <- ctx:
					default:
					}
					select {
					case <-releaseWarmB:
						return 420, nil
					case <-ctx.Done():
						return 0, ctx.Err()
					}
				}
				return 0, errors.New("unexpected warmup room")
			}
		})
		baseSpec = f.spec
		t.Cleanup(closeReleaseA)
		t.Cleanup(closeReleaseWarmB)

		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdA); err != nil {
			t.Fatal(err)
		}
		select {
		case <-resolveAStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("Room A compose did not enter OperationResolver.Resolve")
		}

		f.daemon.InvalidateRoomPrefixWarmups()

		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdB); err != nil {
			t.Fatal(err)
		}
		receiptB := waitForProviderPrepared(t, f.stream, "prep-order-b-inv")
		if receiptB["outcome"] != "ready" {
			t.Fatalf("Room B receipt outcome = %v, want ready", receiptB["outcome"])
		}
		var warmBCtx context.Context
		select {
		case warmBCtx = <-warmBStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("Room B compose did not enter WarmupRoomPrefix")
		}

		closeReleaseA()
		receiptA := waitForProviderPrepared(t, f.stream, "prep-order-a-inv")
		if receiptA["outcome"] != "ready" {
			t.Fatalf("Room A receipt outcome = %v, want ready", receiptA["outcome"])
		}
		f.daemon.preparationWG.Wait()

		if warmBCtx.Err() != nil {
			t.Fatalf("Room B warmCtx was canceled after invalidation and delayed Room A release: %v", warmBCtx.Err())
		}

		// Ordinary browse in Room A while Room B is warming must leave Room B intact.
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdABrowse); err != nil {
			t.Fatal(err)
		}
		receiptABrowse := waitForProviderPrepared(t, f.stream, "prep-order-a-browse")
		if receiptABrowse["outcome"] != "ready" {
			t.Fatalf("Room A browse receipt outcome = %v, want ready", receiptABrowse["outcome"])
		}
		f.daemon.preparationWG.Wait()

		if warmBCtx.Err() != nil {
			t.Fatalf("Room B warmCtx was canceled by Room A browse: %v", warmBCtx.Err())
		}

		closeReleaseWarmB()
		f.daemon.roomWarmupWG.Wait()

		if warmACalls.Load() != 0 {
			t.Fatalf("Room A warmACalls = %d, want 0", warmACalls.Load())
		}
		if warmBCalls.Load() != 1 {
			t.Fatalf("Room B warmBCalls = %d, want 1", warmBCalls.Load())
		}
		fpA := fingerprintForContext(f.daemon, baseSpec, roomAKey)
		fpB := fingerprintForContext(f.daemon, baseSpec, roomBKey)
		assertOnlyWarmedFingerprint(t, f.daemon, fpB, fpA)
	})

	t.Run("in-flight Room A browse upgraded by newer compose after Room B replaces Room B", func(t *testing.T) {
		piBackend := &parkedPrepareBackend{}
		resolveAStarted := make(chan struct{})
		releaseResolveA := make(chan struct{})
		warmBStarted := make(chan context.Context, 1)
		releaseWarmB := make(chan struct{})
		var (
			resolveAOnce     sync.Once
			releaseAOnce     sync.Once
			releaseWarmBOnce sync.Once
			warmACalls       atomic.Int32
			warmBCalls       atomic.Int32
			baseSpec         provider.OperationSpec
		)
		closeReleaseA := func() { releaseAOnce.Do(func() { close(releaseResolveA) }) }
		closeReleaseWarmB := func() { releaseWarmBOnce.Do(func() { close(releaseWarmB) }) }

		cmdABrowse := piProviderPrepareCmd("prep-upgrade-a-browse", "agent-1", "room-upgrade-a", false)
		cmdBCompose := piProviderPrepareCmd("prep-upgrade-b-compose", "agent-1", "room-upgrade-b", true)
		cmdACompose := piProviderPrepareCmd("prep-upgrade-a-compose", "agent-1", "room-upgrade-a", true)
		roomAKey := cmdABrowse.ExecutionContextKey
		roomBKey := cmdBCompose.ExecutionContextKey

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.Executor.NewBackend = func(string, native.Profile) (native.Runtime, error) {
				return piBackend, nil
			}
			opts.OperationResolver = roomWarmupResolverFunc(func(_ context.Context, cmd protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
				if cmd.ExecutionContextKey == roomAKey {
					resolveAOnce.Do(func() { close(resolveAStarted) })
					<-releaseResolveA
				}
				return specForContext(baseSpec, cmd.ExecutionContextKey), nil
			})
			opts.WarmupRoomPrefix = func(ctx context.Context, req RoomPrefixWarmupRequest) (int, error) {
				if strings.Contains(req.SystemPrompt, roomAKey) {
					warmACalls.Add(1)
					return 450, nil
				}
				if strings.Contains(req.SystemPrompt, roomBKey) {
					warmBCalls.Add(1)
					select {
					case warmBStarted <- ctx:
					default:
					}
					select {
					case <-releaseWarmB:
						return 420, nil
					case <-ctx.Done():
						return 0, ctx.Err()
					}
				}
				return 0, errors.New("unexpected warmup room")
			}
		})
		baseSpec = f.spec
		t.Cleanup(closeReleaseA)
		t.Cleanup(closeReleaseWarmB)

		// Hold Room A's browse prepare in flight.
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdABrowse); err != nil {
			t.Fatal(err)
		}
		select {
		case <-resolveAStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("Room A browse did not enter OperationResolver.Resolve")
		}

		// Room B compose arrives and enters WarmupRoomPrefix.
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdBCompose); err != nil {
			t.Fatal(err)
		}
		receiptB := waitForProviderPrepared(t, f.stream, "prep-upgrade-b-compose")
		if receiptB["outcome"] != "ready" {
			t.Fatalf("Room B receipt outcome = %v, want ready", receiptB["outcome"])
		}
		var warmBCtx context.Context
		select {
		case warmBCtx = <-warmBStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("Room B compose did not enter WarmupRoomPrefix")
		}

		// Newer Room A compose arrives AFTER Room B, upgrading the in-flight browse entry.
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdACompose); err != nil {
			t.Fatal(err)
		}
		receiptACompose := waitForProviderPrepared(t, f.stream, "prep-upgrade-a-compose")
		if receiptACompose["outcome"] != "already_ready" {
			t.Fatalf("Room A upgrade receipt outcome = %v, want already_ready", receiptACompose["outcome"])
		}

		closeReleaseA()
		receiptABrowse := waitForProviderPrepared(t, f.stream, "prep-upgrade-a-browse")
		if receiptABrowse["outcome"] != "ready" {
			t.Fatalf("Room A upgraded browse receipt outcome = %v, want ready", receiptABrowse["outcome"])
		}
		f.daemon.preparationWG.Wait()

		select {
		case <-warmBCtx.Done():
		case <-time.After(2 * time.Second):
			t.Fatal("Room B warmCtx was not canceled by newer upgraded Room A compose")
		}
		f.daemon.roomWarmupWG.Wait()

		if warmBCalls.Load() != 1 {
			t.Fatalf("Room B warmBCalls = %d, want 1", warmBCalls.Load())
		}
		if warmACalls.Load() != 1 {
			t.Fatalf("Room A warmACalls = %d, want 1", warmACalls.Load())
		}
		fpA := fingerprintForContext(f.daemon, baseSpec, roomAKey)
		fpB := fingerprintForContext(f.daemon, baseSpec, roomBKey)
		assertOnlyWarmedFingerprint(t, f.daemon, fpA, fpB)
	})

	t.Run("duplicate retry of delayed Room A prepare_id does not jump ahead of newer Room B", func(t *testing.T) {
		piBackend := &parkedPrepareBackend{}
		resolveAStarted := make(chan struct{})
		releaseResolveA := make(chan struct{})
		warmBStarted := make(chan context.Context, 1)
		releaseWarmB := make(chan struct{})
		var (
			resolveAOnce     sync.Once
			releaseAOnce     sync.Once
			releaseWarmBOnce sync.Once
			warmACalls       atomic.Int32
			warmBCalls       atomic.Int32
			baseSpec         provider.OperationSpec
		)
		closeReleaseA := func() { releaseAOnce.Do(func() { close(releaseResolveA) }) }
		closeReleaseWarmB := func() { releaseWarmBOnce.Do(func() { close(releaseWarmB) }) }

		cmdA := piProviderPrepareCmd("prep-dup-a", "agent-1", "room-dup-a", true)
		cmdB := piProviderPrepareCmd("prep-dup-b", "agent-1", "room-dup-b", true)
		roomAKey := cmdA.ExecutionContextKey
		roomBKey := cmdB.ExecutionContextKey

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.Executor.NewBackend = func(string, native.Profile) (native.Runtime, error) {
				return piBackend, nil
			}
			opts.OperationResolver = roomWarmupResolverFunc(func(_ context.Context, cmd protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
				if cmd.ExecutionContextKey == roomAKey {
					resolveAOnce.Do(func() { close(resolveAStarted) })
					<-releaseResolveA
				}
				return specForContext(baseSpec, cmd.ExecutionContextKey), nil
			})
			opts.WarmupRoomPrefix = func(ctx context.Context, req RoomPrefixWarmupRequest) (int, error) {
				if strings.Contains(req.SystemPrompt, roomAKey) {
					warmACalls.Add(1)
					return 420, nil
				}
				if strings.Contains(req.SystemPrompt, roomBKey) {
					warmBCalls.Add(1)
					select {
					case warmBStarted <- ctx:
					default:
					}
					select {
					case <-releaseWarmB:
						return 420, nil
					case <-ctx.Done():
						return 0, ctx.Err()
					}
				}
				return 0, errors.New("unexpected warmup room")
			}
		})
		baseSpec = f.spec
		t.Cleanup(closeReleaseA)
		t.Cleanup(closeReleaseWarmB)

		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdA); err != nil {
			t.Fatal(err)
		}
		select {
		case <-resolveAStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("Room A compose did not enter OperationResolver.Resolve")
		}

		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdB); err != nil {
			t.Fatal(err)
		}
		receiptB := waitForProviderPrepared(t, f.stream, "prep-dup-b")
		if receiptB["outcome"] != "ready" {
			t.Fatalf("Room B receipt outcome = %v, want ready", receiptB["outcome"])
		}
		var warmBCtx context.Context
		select {
		case warmBCtx = <-warmBStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("Room B compose did not enter WarmupRoomPrefix")
		}

		// Late duplicate delivery of Room A's same prepare_id must not advance its composeSeq.
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdA); err != nil {
			t.Fatal(err)
		}

		closeReleaseA()
		receiptA := waitForProviderPrepared(t, f.stream, "prep-dup-a")
		if receiptA["outcome"] != "ready" {
			t.Fatalf("Room A receipt outcome = %v, want ready", receiptA["outcome"])
		}
		f.daemon.preparationWG.Wait()

		if warmBCtx.Err() != nil {
			t.Fatalf("Room B warmCtx was canceled by duplicate retry of older Room A prepare_id: %v", warmBCtx.Err())
		}

		closeReleaseWarmB()
		f.daemon.roomWarmupWG.Wait()

		if warmACalls.Load() != 0 {
			t.Fatalf("Room A warmACalls = %d, want 0", warmACalls.Load())
		}
		if warmBCalls.Load() != 1 {
			t.Fatalf("Room B warmBCalls = %d, want 1", warmBCalls.Load())
		}
		fpA := fingerprintForContext(f.daemon, baseSpec, roomAKey)
		fpB := fingerprintForContext(f.daemon, baseSpec, roomBKey)
		assertOnlyWarmedFingerprint(t, f.daemon, fpB, fpA)
	})

	t.Run("dispatcher pre-dispatch ordering keeps Room B warmup when Room A compose queues behind busy worker", func(t *testing.T) {
		piBackend := &parkedPrepareBackend{}
		browseABlocked := make(chan struct{})
		releaseBrowseA := make(chan struct{})
		warmBStarted := make(chan context.Context, 1)
		releaseWarmB := make(chan struct{})
		var (
			releaseBrowseAOnce sync.Once
			releaseWarmBOnce   sync.Once
			warmACalls         atomic.Int32
			warmBCalls         atomic.Int32
			parkedBrowseA      atomic.Bool
			baseSpec           provider.OperationSpec
		)
		parkedBrowseA.Store(true)
		closeReleaseBrowseA := func() { releaseBrowseAOnce.Do(func() { close(releaseBrowseA) }) }
		closeReleaseWarmB := func() { releaseWarmBOnce.Do(func() { close(releaseWarmB) }) }

		cmdABrowse := piProviderPrepareCmd("prep-dispatch-a-browse", "agent-1", "room-dispatch-a", false)
		cmdACompose := piProviderPrepareCmd("prep-dispatch-a-compose", "agent-1", "room-dispatch-a", true)
		cmdBCompose := piProviderPrepareCmd("prep-dispatch-b-compose", "agent-1", "room-dispatch-b", true)
		cmdABrowse.ConnectionEpoch = 1
		cmdACompose.ConnectionEpoch = 1
		cmdBCompose.ConnectionEpoch = 1
		roomAKey := cmdABrowse.ExecutionContextKey
		roomBKey := cmdBCompose.ExecutionContextKey

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.Executor.NewBackend = func(string, native.Profile) (native.Runtime, error) {
				return piBackend, nil
			}
			opts.OperationResolver = roomWarmupResolverFunc(func(_ context.Context, cmd protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
				return specForContext(baseSpec, cmd.ExecutionContextKey), nil
			})
			opts.WarmupRoomPrefix = func(ctx context.Context, req RoomPrefixWarmupRequest) (int, error) {
				if strings.Contains(req.SystemPrompt, roomAKey) {
					warmACalls.Add(1)
					return 420, nil
				}
				if strings.Contains(req.SystemPrompt, roomBKey) {
					warmBCalls.Add(1)
					select {
					case warmBStarted <- ctx:
					default:
					}
					select {
					case <-releaseWarmB:
						return 420, nil
					case <-ctx.Done():
						return 0, ctx.Err()
					}
				}
				return 0, errors.New("unexpected warmup room")
			}
		})
		baseSpec = f.spec
		f.daemon.welcomeSeen = true
		f.daemon.connectionEpoch = 1
		f.daemon.touchParkedResident = func(_ string, contextKey string) bool {
			return contextKey == roomAKey && parkedBrowseA.CompareAndSwap(true, false)
		}

		wrappedStream := &interceptProviderPreparedStream{
			fakeStream:      f.stream,
			targetPrepareID: "prep-dispatch-a-browse",
			blocked:         browseABlocked,
			release:         releaseBrowseA,
		}
		connCtx, cancelConn := context.WithCancel(t.Context())
		dispatch := newCommandDispatcher(connCtx, wrappedStream, defaultContextDispatchLimit)
		t.Cleanup(func() {
			cancelConn()
			_ = dispatch.shutdown()
		})
		t.Cleanup(closeReleaseBrowseA)
		t.Cleanup(closeReleaseWarmB)

		// Hold Room A's context worker inside an earlier browse receipt.
		if err := f.daemon.handleConnectionCommand(t.Context(), connCtx, wrappedStream, dispatch, cmdABrowse, 0); err != nil {
			t.Fatal(err)
		}
		select {
		case <-browseABlocked:
		case <-time.After(2 * time.Second):
			t.Fatal("Room A browse did not block on receipt send")
		}

		// Submit Compose A (queues on Room A's busy worker) then Compose B (runs immediately on Room B's worker).
		if err := f.daemon.handleConnectionCommand(t.Context(), connCtx, wrappedStream, dispatch, cmdACompose, 0); err != nil {
			t.Fatal(err)
		}
		if err := f.daemon.handleConnectionCommand(t.Context(), connCtx, wrappedStream, dispatch, cmdBCompose, 0); err != nil {
			t.Fatal(err)
		}

		receiptB := waitForProviderPrepared(t, f.stream, "prep-dispatch-b-compose")
		if receiptB["outcome"] != "ready" {
			t.Fatalf("Room B compose receipt outcome = %v, want ready", receiptB["outcome"])
		}
		var warmBCtx context.Context
		select {
		case warmBCtx = <-warmBStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("Room B compose did not enter WarmupRoomPrefix")
		}

		// Release Room A's browse receipt so queued Compose A dequeues and finishes after Room B started warming.
		closeReleaseBrowseA()
		receiptABrowse := waitForProviderPrepared(t, f.stream, "prep-dispatch-a-browse")
		if receiptABrowse["outcome"] != "already_ready" {
			t.Fatalf("Room A browse receipt outcome = %v, want already_ready", receiptABrowse["outcome"])
		}
		receiptACompose := waitForProviderPrepared(t, f.stream, "prep-dispatch-a-compose")
		if receiptACompose["outcome"] != "ready" {
			t.Fatalf("Room A compose receipt outcome = %v, want ready", receiptACompose["outcome"])
		}
		f.daemon.preparationWG.Wait()

		if warmBCtx.Err() != nil {
			t.Fatalf("Room B warmCtx was canceled by earlier queued Room A compose: %v", warmBCtx.Err())
		}

		closeReleaseWarmB()
		f.daemon.roomWarmupWG.Wait()

		if warmACalls.Load() != 0 {
			t.Fatalf("Room A warmACalls = %d, want 0", warmACalls.Load())
		}
		if warmBCalls.Load() != 1 {
			t.Fatalf("Room B warmBCalls = %d, want 1", warmBCalls.Load())
		}
		fpA := fingerprintForContext(f.daemon, baseSpec, roomAKey)
		fpB := fingerprintForContext(f.daemon, baseSpec, roomBKey)
		assertOnlyWarmedFingerprint(t, f.daemon, fpB, fpA)
	})

	t.Run("dispatcher ineligible BYOK compose and browse after queued Room A compose do not block Room A warmup", func(t *testing.T) {
		const (
			localModel = "localmodels/qwen3-32b"
			byokModel  = "localmodels-byok/gpt-4o-mini"
		)
		piBackend := &parkedPrepareBackend{}
		browseABlocked := make(chan struct{})
		releaseBrowseA := make(chan struct{})
		var (
			releaseBrowseAOnce sync.Once
			warmACalls         atomic.Int32
			otherWarmCalls     atomic.Int32
			parkedBrowseA      atomic.Bool
			baseSpec           provider.OperationSpec
		)
		parkedBrowseA.Store(true)
		closeReleaseBrowseA := func() { releaseBrowseAOnce.Do(func() { close(releaseBrowseA) }) }

		cmdABrowse := piProviderPrepareCmdWithModel("prep-dispatch-inelig-a-browse", "agent-1", "room-dispatch-inelig-a", localModel, false)
		cmdACompose := piProviderPrepareCmdWithModel("prep-dispatch-inelig-a-compose", "agent-1", "room-dispatch-inelig-a", localModel, true)
		cmdBByokCompose := piProviderPrepareCmdWithModel("prep-dispatch-inelig-b-byok", "agent-1", "room-dispatch-inelig-b", byokModel, true)
		cmdCBrowse := piProviderPrepareCmdWithModel("prep-dispatch-inelig-c-browse", "agent-1", "room-dispatch-inelig-c", localModel, false)
		cmdABrowse.ConnectionEpoch = 1
		cmdACompose.ConnectionEpoch = 1
		cmdBByokCompose.ConnectionEpoch = 1
		cmdCBrowse.ConnectionEpoch = 1
		roomAKey := cmdABrowse.ExecutionContextKey
		roomCKey := cmdCBrowse.ExecutionContextKey

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.Executor.NewBackend = func(string, native.Profile) (native.Runtime, error) {
				return piBackend, nil
			}
			opts.OperationResolver = roomWarmupResolverFunc(func(_ context.Context, cmd protocol.Command, payload json.RawMessage) (provider.OperationSpec, error) {
				var start struct {
					Runtime json.RawMessage `json:"runtime"`
				}
				if err := json.Unmarshal(payload, &start); err != nil {
					return provider.OperationSpec{}, err
				}
				spec := specForContext(baseSpec, cmd.ExecutionContextKey)
				model := providerPrepareRequestedModel(cmd.RuntimeType, start.Runtime)
				spec.Model = model
				if localmodels.IsByokRuntimeModel(model) {
					spec.LocalEngine = ""
				}
				return spec, nil
			})
			opts.WarmupRoomPrefix = func(_ context.Context, req RoomPrefixWarmupRequest) (int, error) {
				if strings.Contains(req.SystemPrompt, roomAKey) {
					warmACalls.Add(1)
					return 420, nil
				}
				otherWarmCalls.Add(1)
				return 420, nil
			}
		})
		baseSpec = f.spec
		f.daemon.welcomeSeen = true
		f.daemon.connectionEpoch = 1
		f.daemon.touchParkedResident = func(_ string, contextKey string) bool {
			return contextKey == roomAKey && parkedBrowseA.CompareAndSwap(true, false)
		}

		wrappedStream := &interceptProviderPreparedStream{
			fakeStream:      f.stream,
			targetPrepareID: "prep-dispatch-inelig-a-browse",
			blocked:         browseABlocked,
			release:         releaseBrowseA,
		}
		connCtx, cancelConn := context.WithCancel(t.Context())
		dispatch := newCommandDispatcher(connCtx, wrappedStream, defaultContextDispatchLimit)
		t.Cleanup(func() {
			cancelConn()
			_ = dispatch.shutdown()
		})
		t.Cleanup(closeReleaseBrowseA)

		// Hold Room A's context worker inside an earlier browse receipt.
		if err := f.daemon.handleConnectionCommand(t.Context(), connCtx, wrappedStream, dispatch, cmdABrowse, 0); err != nil {
			t.Fatal(err)
		}
		select {
		case <-browseABlocked:
		case <-time.After(2 * time.Second):
			t.Fatal("Room A browse did not block on receipt send")
		}

		// Submit eligible Compose A (queued), then ineligible BYOK Compose B and Browse C (run immediately).
		if err := f.daemon.handleConnectionCommand(t.Context(), connCtx, wrappedStream, dispatch, cmdACompose, 0); err != nil {
			t.Fatal(err)
		}
		if err := f.daemon.handleConnectionCommand(t.Context(), connCtx, wrappedStream, dispatch, cmdBByokCompose, 0); err != nil {
			t.Fatal(err)
		}
		if err := f.daemon.handleConnectionCommand(t.Context(), connCtx, wrappedStream, dispatch, cmdCBrowse, 0); err != nil {
			t.Fatal(err)
		}

		receiptB := waitForProviderPrepared(t, f.stream, "prep-dispatch-inelig-b-byok")
		if receiptB["outcome"] != "ready" {
			t.Fatalf("BYOK compose receipt outcome = %v, want ready", receiptB["outcome"])
		}
		receiptC := waitForProviderPrepared(t, f.stream, "prep-dispatch-inelig-c-browse")
		if receiptC["outcome"] != "ready" {
			t.Fatalf("Room C browse receipt outcome = %v, want ready", receiptC["outcome"])
		}
		f.daemon.preparationWG.Wait()

		// Release Room A's browse receipt so queued eligible Compose A runs and warms cleanly.
		closeReleaseBrowseA()
		receiptABrowse := waitForProviderPrepared(t, f.stream, "prep-dispatch-inelig-a-browse")
		if receiptABrowse["outcome"] != "already_ready" {
			t.Fatalf("Room A browse receipt outcome = %v, want already_ready", receiptABrowse["outcome"])
		}
		receiptACompose := waitForProviderPrepared(t, f.stream, "prep-dispatch-inelig-a-compose")
		if receiptACompose["outcome"] != "ready" {
			t.Fatalf("Room A compose receipt outcome = %v, want ready", receiptACompose["outcome"])
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		if warmACalls.Load() != 1 {
			t.Fatalf("Room A warmACalls = %d, want 1", warmACalls.Load())
		}
		if otherWarmCalls.Load() != 0 {
			t.Fatalf("otherWarmCalls = %d, want 0", otherWarmCalls.Load())
		}
		fpA := fingerprintForContext(f.daemon, baseSpec, roomAKey)
		fpC := fingerprintForContext(f.daemon, baseSpec, roomCKey)
		assertOnlyWarmedFingerprint(t, f.daemon, fpA, fpC)
	})
}
