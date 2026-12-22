package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	lingercontrol "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/control"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

type stubLocalModelsKitUpdateController struct {
	stubLocalModelsStopController
	mu       sync.Mutex
	status   localmodels.KitUpdateStatus
	action   lingercontrol.LocalModelsKitUpdateRequest
	actionFn func(lingercontrol.LocalModelsKitUpdateRequest) (any, error)
	getCalls atomic.Int32
	actCalls atomic.Int32
}

func (c *stubLocalModelsKitUpdateController) LocalModelsKitUpdateStatus(context.Context) (any, error) {
	c.getCalls.Add(1)
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.status, nil
}

func (c *stubLocalModelsKitUpdateController) LocalModelsKitUpdateAction(_ context.Context, req lingercontrol.LocalModelsKitUpdateRequest) (any, error) {
	c.actCalls.Add(1)
	c.mu.Lock()
	c.action = req
	fn := c.actionFn
	st := c.status
	c.mu.Unlock()
	if fn != nil {
		return fn(req)
	}
	return st, nil
}

func TestRunLocalModelsUpdateCLIDelegatesToLiveDaemon(t *testing.T) {
	daemonState := t.TempDir()
	if runtime.GOOS == "windows" {
		lease, err := lingercontrol.AcquireLease(context.Background(), daemonState)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = lease.Release(context.Background()) })
	}

	ctrl := &stubLocalModelsKitUpdateController{
		status: localmodels.KitUpdateStatus{
			State:            localmodels.KitUpdateStateAvailable,
			Channel:          localmodels.KitChannelNext,
			CurrentVersion:   "0.1.0.dev111",
			CurrentOrigin:    localmodels.KitOriginBundled,
			AvailableVersion: "0.1.0.dev120",
		},
		actionFn: func(req lingercontrol.LocalModelsKitUpdateRequest) (any, error) {
			switch req.Action {
			case "check":
				return localmodels.KitUpdateStatus{
					State:            localmodels.KitUpdateStateAvailable,
					Channel:          localmodels.KitChannelNext,
					CurrentVersion:   "0.1.0.dev111",
					AvailableVersion: "0.1.0.dev120",
				}, nil
			case "apply":
				return localmodels.KitUpdateStatus{
					State:          localmodels.KitUpdateStateUpToDate,
					CurrentVersion: "0.1.0.dev120",
					CurrentOrigin:  localmodels.KitOriginActive,
				}, nil
			case "rollback":
				return localmodels.KitUpdateStatus{
					State:          localmodels.KitUpdateStateRolledBack,
					RolledBackFrom: "0.1.0.dev120",
					RolledBackTo:   "0.1.0.dev111",
				}, nil
			default:
				return nil, lingercontrol.ErrLocalModelsKitUpdateBusy
			}
		},
	}
	srv, err := lingercontrol.New(daemonState, ctrl)
	if err != nil {
		t.Fatal(err)
	}
	if err := srv.Start(); err != nil {
		t.Fatal(err)
	}
	defer srv.Close(context.Background())

	// 1. --status delegates via GET /localmodels/kit-update.
	var out bytes.Buffer
	code := runLocalModelsCLI(context.Background(), []string{
		"update", "--status", "--daemon-state-dir", daemonState, "--json",
	}, map[string]string{}, &out)
	if code != 0 {
		t.Fatalf("--status exit=%d out=%s", code, out.String())
	}
	var statusResp localModelsUpdateCLIResponse
	if err := json.Unmarshal(out.Bytes(), &statusResp); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if !statusResp.OK || !statusResp.Delegated || statusResp.Status.AvailableVersion != "0.1.0.dev120" || ctrl.getCalls.Load() != 1 {
		t.Fatalf("unexpected --status resp=%+v getCalls=%d", statusResp, ctrl.getCalls.Load())
	}

	// 2. --apply with --channel and --force-retry delegates via POST /localmodels/kit-update.
	out.Reset()
	code = runLocalModelsCLI(context.Background(), []string{
		"update", "--apply", "--channel", "next", "--force-retry", "--daemon-state-dir", daemonState, "--json",
	}, map[string]string{}, &out)
	if code != 0 {
		t.Fatalf("--apply exit=%d out=%s", code, out.String())
	}
	var applyResp localModelsUpdateCLIResponse
	if err := json.Unmarshal(out.Bytes(), &applyResp); err != nil {
		t.Fatalf("unmarshal apply: %v", err)
	}
	if !applyResp.OK || !applyResp.Delegated || applyResp.Status.CurrentVersion != "0.1.0.dev120" {
		t.Fatalf("unexpected --apply resp=%+v", applyResp)
	}
	ctrl.mu.Lock()
	gotReq := ctrl.action
	ctrl.mu.Unlock()
	if gotReq.Action != "apply" || gotReq.Channel != "next" || !gotReq.ForceRetry {
		t.Fatalf("unexpected forwarded request: %+v", gotReq)
	}

	// 3. --rollback delegates cleanly and returns exit 0 on rolled_back.
	out.Reset()
	code = runLocalModelsCLI(context.Background(), []string{
		"update", "--rollback", "--daemon-state-dir", daemonState, "--json",
	}, map[string]string{}, &out)
	if code != 0 {
		t.Fatalf("--rollback exit=%d out=%s", code, out.String())
	}
	var rbResp localModelsUpdateCLIResponse
	if err := json.Unmarshal(out.Bytes(), &rbResp); err != nil {
		t.Fatalf("unmarshal rollback: %v", err)
	}
	if !rbResp.OK || !rbResp.Delegated || rbResp.Status.State != localmodels.KitUpdateStateRolledBack {
		t.Fatalf("unexpected --rollback resp=%+v", rbResp)
	}

	// 4. Mutually exclusive mode flags return exit code 2.
	out.Reset()
	code = runLocalModelsCLI(context.Background(), []string{"update", "--check", "--apply"}, map[string]string{}, &out)
	if code != 2 {
		t.Fatalf("expected exit 2 for conflicting flags, got %d (%s)", code, out.String())
	}
}

func TestRunLocalModelsUpdateCLIStandaloneEndToEnd(t *testing.T) {
	home := t.TempDir()
	toolsRoot := filepath.Join(home, "tools", "localmodels")
	lmState := filepath.Join(home, "runtime", "localmodels", "state")
	lmBase := filepath.Join(home, "runtime", "localmodels", "models")
	daemonState := filepath.Join(home, "daemon-state")
	for _, dir := range []string{toolsRoot, lmState, lmBase, daemonState} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	// Create bundled v111 kit on disk.
	v111Sha := strings.Repeat("1", 64)
	_, bundledPy, bundledMod := createRunnableCLIKitDir(t, toolsRoot, v111Sha, "0.1.0-dev.111", strings.Repeat("1", 40))

	// Write a valid computer.json pointing at bundled v111.
	configPath := writeTestComputerConfig(t, daemonState, bundledPy, bundledMod, lmState, lmBase)

	// Build a signed v120 tarball + manifest served over loopback TLS.
	seed := make([]byte, ed25519.SeedSize)
	for i := range seed {
		seed[i] = 0x55
	}
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	keyID := "cli-test-key"
	keys := map[string]ed25519.PublicKey{keyID: pub}

	v120Commit := strings.Repeat("2", 40)
	v120Bytes, v120SHA, v120ManifestSHA := buildRunnableCLIKitTarball(t, "0.1.0.dev120", "0.1.0-dev.120", v120Commit)
	target := localmodels.CurrentKitTarget()
	manifestDoc := map[string]any{
		"schema":       2,
		"keyId":        keyID,
		"channel":      localmodels.KitChannelNext,
		"sequence":     120,
		"publishedAt":  "2026-12-06T00:00:00Z",
		"version":      "0.1.0.dev120",
		"npmVersion":   "0.1.0-dev.120",
		"sourceCommit": v120Commit,
		"compatibility": map[string]any{
			"cliContract":      "3.1",
			"archiveLayout":    "npm-package-v1",
			"minLingerVersion": "0.2.2",
			"maxLingerVersion": nil,
			"minDaemonVersion": "0.2.2",
			"kitPythonMinor":   "3.12",
			"maxCatalogModels": 256,
			"diskSchemas": map[string]string{
				"runtimeIndex":  "localmodels.runtime-index/v1",
				"libraryStatus": "localmodels.library-status/v1",
				"libraryJob":    "localmodels.library-job/v1",
				"speechStatus":  "localmodels.speech-status/v1",
				"ttsStatus":     "localmodels.tts-status/v1",
			},
			"httpContracts": map[string]int{
				"speechSidecar": 1,
				"ttsSidecar":    1,
			},
		},
		"rollout": map[string]any{"percent": 100, "salt": "0.1.0.dev120"},
		"runtimeVersions": map[string]string{
			"claude": "2.1.290",
			"codex":  "0.170.0",
			"pi":     "1.3.0",
		},
		"runtimeBaselines": map[string]string{
			"claude": "2.1.282",
			"codex":  "0.166.0",
			"pi":     "1.2.0",
		},
		"kits": map[string]any{
			target: map[string]any{
				"url":            "https://releases.heylinger.com/cli/localmodels/0.1.0.dev120/" + target + ".tgz",
				"sha256":         v120SHA,
				"bytes":          len(v120Bytes),
				"sourceCommit":   v120Commit,
				"manifestSha256": v120ManifestSHA,
			},
		},
	}
	rawManifest, err := json.Marshal(manifestDoc)
	if err != nil {
		t.Fatal(err)
	}
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, rawManifest))

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/next/manifest.json":
			_, _ = w.Write(rawManifest)
		case "/cli/localmodels/channels/next/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		case "/cli/localmodels/0.1.0.dev120/" + target + ".tgz":
			_, _ = w.Write(v120Bytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	routedClient := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, network, ts.Listener.Addr().String())
			},
		},
	}
	hooks := localModelsUpdateCLIHooks{
		publicKeys:         keys,
		httpClient:         routedClient,
		disableNpmFallback: true,
	}
	env := map[string]string{
		"LINGER_APP_VERSION": "0.2.5",
		"TEST_GATEWAY_TOKEN": makeTestGatewayToken("runner-cli-1"),
	}

	// 1. Standalone --check with explicit --channel next (Daemon is not running).
	var out bytes.Buffer
	code := runLocalModelsUpdateCLIWithHooks(context.Background(), []string{
		"--check", "--channel", "next", "--config", configPath, "--json",
	}, env, &out, hooks)
	if code != 0 {
		t.Fatalf("standalone --check exit=%d out=%s", code, out.String())
	}
	var checkResp localModelsUpdateCLIResponse
	if err := json.Unmarshal(out.Bytes(), &checkResp); err != nil {
		t.Fatal(err)
	}
	if !checkResp.OK || checkResp.Delegated || checkResp.Status.State != localmodels.KitUpdateStateAvailable || checkResp.Status.AvailableVersion != "0.1.0.dev120" {
		t.Fatalf("unexpected standalone --check resp: %+v", checkResp)
	}

	// 2. Standalone --apply with explicit --channel next updates active.json and computer.json.
	out.Reset()
	code = runLocalModelsUpdateCLIWithHooks(context.Background(), []string{
		"--apply", "--channel", "next", "--config", configPath, "--json",
	}, env, &out, hooks)
	if code != 0 {
		t.Fatalf("standalone --apply exit=%d out=%s", code, out.String())
	}
	var applyResp localModelsUpdateCLIResponse
	if err := json.Unmarshal(out.Bytes(), &applyResp); err != nil {
		t.Fatal(err)
	}
	if !applyResp.OK || applyResp.Delegated || applyResp.Status.State != localmodels.KitUpdateStateUpToDate || applyResp.Status.CurrentVersion != "0.1.0.dev120" {
		t.Fatalf("unexpected standalone --apply resp: %+v", applyResp)
	}

	reloaded, err := computerconfig.Load(configPath, env)
	if err != nil {
		t.Fatalf("reload updated computer.json: %v", err)
	}
	if !strings.Contains(reloaded.LocalModels.Python, v120SHA) {
		t.Fatalf("computer.json python was not updated to v120 kit: %q", reloaded.LocalModels.Python)
	}
	verifiedActive, err := localmodels.ReadVerifiedActiveKit(toolsRoot, localmodels.VerifyKitManifestOptions{
		PublicKeys:    keys,
		LingerVersion: "0.2.5",
	})
	if err != nil {
		t.Fatalf("active.json failed verification: %v", err)
	}
	if verifiedActive.Record.RequestedChannel != localmodels.KitChannelNext {
		t.Fatalf("expected active.json requestedChannel=%q, got %q", localmodels.KitChannelNext, verifiedActive.Record.RequestedChannel)
	}

	// 3. Standalone --rollback using ONLY --config computer.json (without
	// --python/--module-dir) recovers the bundled baseline from bundled.json
	// and reverts computer.json cleanly.
	out.Reset()
	code = runLocalModelsUpdateCLIWithHooks(context.Background(), []string{
		"--rollback", "--offline",
		"--config", configPath,
		"--json",
	}, env, &out, hooks)
	if code != 0 {
		t.Fatalf("standalone --rollback exit=%d out=%s", code, out.String())
	}
	var rbResp localModelsUpdateCLIResponse
	if err := json.Unmarshal(out.Bytes(), &rbResp); err != nil {
		t.Fatal(err)
	}
	if !rbResp.OK || rbResp.Delegated || rbResp.Status.State != localmodels.KitUpdateStateRolledBack || rbResp.Status.RolledBackFrom != "0.1.0.dev120" || rbResp.Status.RolledBackTo != "0.1.0.dev111" {
		t.Fatalf("unexpected standalone --rollback resp: %+v", rbResp)
	}
	reloadedAfterRB, err := computerconfig.Load(configPath, env)
	if err != nil {
		t.Fatalf("reload config after rollback: %v", err)
	}
	if reloadedAfterRB.LocalModels.Python != bundledPy {
		t.Fatalf("computer.json python after rollback = %q, want %q", reloadedAfterRB.LocalModels.Python, bundledPy)
	}
}

func TestRunLocalModelsUpdateCLIExplicitNextChannelOverFormal020PersistsAcrossRestart(t *testing.T) {
	home := t.TempDir()
	toolsRoot := filepath.Join(home, "tools", "localmodels")
	lmState := filepath.Join(home, "runtime", "localmodels", "state")
	lmBase := filepath.Join(home, "runtime", "localmodels", "models")
	daemonState := filepath.Join(home, "daemon-state")
	for _, dir := range []string{toolsRoot, lmState, lmBase, daemonState} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	// Formal 0.2.0 bundled baseline (no LINGER_LOCALMODELS_UPDATE_CHANNEL override).
	v020SHA := strings.Repeat("3", 64)
	_, bundledPy, bundledMod := createRunnableCLIKitDir(t, toolsRoot, v020SHA, "0.2.0", strings.Repeat("3", 40))
	configPath := writeTestComputerConfig(t, daemonState, bundledPy, bundledMod, lmState, lmBase)

	seed := bytes.Repeat([]byte{0x59}, ed25519.SeedSize)
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	keyID := "cli-020-next-key"
	keys := map[string]ed25519.PublicKey{keyID: pub}

	rcCommit := strings.Repeat("4", 40)
	rcBytes, rcSHA, rcManifestSHA := buildRunnableCLIKitTarball(t, "0.2.1rc1", "0.2.1-rc.1", rcCommit)
	target := localmodels.CurrentKitTarget()
	manifestDoc := map[string]any{
		"schema":       2,
		"keyId":        keyID,
		"channel":      localmodels.KitChannelNext,
		"sequence":     210,
		"publishedAt":  "2026-12-12T00:00:00Z",
		"version":      "0.2.1rc1",
		"npmVersion":   "0.2.1-rc.1",
		"sourceCommit": rcCommit,
		"compatibility": map[string]any{
			"cliContract":      "3.1",
			"archiveLayout":    "npm-package-v1",
			"minLingerVersion": "0.2.2",
			"maxLingerVersion": nil,
			"minDaemonVersion": "0.2.2",
			"kitPythonMinor":   "3.12",
			"maxCatalogModels": 256,
			"diskSchemas": map[string]string{
				"runtimeIndex":  "localmodels.runtime-index/v1",
				"libraryStatus": "localmodels.library-status/v1",
				"libraryJob":    "localmodels.library-job/v1",
				"speechStatus":  "localmodels.speech-status/v1",
				"ttsStatus":     "localmodels.tts-status/v1",
			},
			"httpContracts": map[string]int{"speechSidecar": 1, "ttsSidecar": 1},
		},
		"rollout": map[string]any{"percent": 100, "salt": "0.2.1rc1"},
		"runtimeVersions": map[string]string{
			"claude": "2.1.290",
			"codex":  "0.170.0",
			"pi":     "1.3.0",
		},
		"runtimeBaselines": map[string]string{
			"claude": "2.1.282",
			"codex":  "0.166.0",
			"pi":     "1.2.0",
		},
		"kits": map[string]any{
			target: map[string]any{
				"url":            "https://releases.heylinger.com/cli/localmodels/0.2.1rc1/" + target + ".tgz",
				"sha256":         rcSHA,
				"bytes":          len(rcBytes),
				"sourceCommit":   rcCommit,
				"manifestSha256": rcManifestSHA,
			},
		},
	}
	rawManifest, err := json.Marshal(manifestDoc)
	if err != nil {
		t.Fatal(err)
	}
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, rawManifest))

	var nextFeedHits atomic.Int32
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/next/manifest.json":
			nextFeedHits.Add(1)
			_, _ = w.Write(rawManifest)
		case "/cli/localmodels/channels/v4/next/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		case "/cli/localmodels/0.2.1rc1/" + target + ".tgz":
			_, _ = w.Write(rcBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	routedClient := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, network, ts.Listener.Addr().String())
			},
		},
	}
	hooks := localModelsUpdateCLIHooks{
		publicKeys:         keys,
		httpClient:         routedClient,
		disableNpmFallback: false,
	}
	env := map[string]string{
		"LINGER_APP_VERSION": "0.2.5",
		"TEST_GATEWAY_TOKEN": makeTestGatewayToken("runner-cli-1"),
	}

	// Default --check without --channel must NOT touch /next/.
	var out bytes.Buffer
	_ = runLocalModelsUpdateCLIWithHooks(context.Background(), []string{
		"--check", "--config", configPath, "--json",
	}, env, &out, hooks)
	if nextFeedHits.Load() != 0 {
		t.Fatalf("default --check queried next channel %d times; expected 0", nextFeedHits.Load())
	}

	// Explicit --check --channel next discovers 0.2.1rc1 on formal 0.2.0 baseline.
	out.Reset()
	code := runLocalModelsUpdateCLIWithHooks(context.Background(), []string{
		"--check", "--channel", "next", "--config", configPath, "--json",
	}, env, &out, hooks)
	if code != 0 {
		t.Fatalf("--check --channel next exit=%d out=%s", code, out.String())
	}
	var checkResp localModelsUpdateCLIResponse
	if err := json.Unmarshal(out.Bytes(), &checkResp); err != nil {
		t.Fatal(err)
	}
	if !checkResp.OK || checkResp.Status.State != localmodels.KitUpdateStateAvailable || checkResp.Status.AvailableVersion != "0.2.1rc1" {
		t.Fatalf("unexpected --check --channel next resp: %+v", checkResp)
	}

	// Explicit --apply --channel next installs 0.2.1rc1 and persists requestedChannel="next".
	out.Reset()
	code = runLocalModelsUpdateCLIWithHooks(context.Background(), []string{
		"--apply", "--channel", "next", "--config", configPath, "--json",
	}, env, &out, hooks)
	if code != 0 {
		t.Fatalf("--apply --channel next exit=%d out=%s", code, out.String())
	}
	var applyResp localModelsUpdateCLIResponse
	if err := json.Unmarshal(out.Bytes(), &applyResp); err != nil {
		t.Fatal(err)
	}
	if !applyResp.OK || applyResp.Status.State != localmodels.KitUpdateStateUpToDate || applyResp.Status.CurrentVersion != "0.2.1rc1" {
		t.Fatalf("unexpected --apply --channel next resp: %+v", applyResp)
	}

	// Simulated daemon restart under default stable env retains the explicitly applied next kit!
	reloaded, err := computerconfig.Load(configPath, env)
	if err != nil {
		t.Fatalf("reload config after --apply --channel next: %v", err)
	}
	restartedTool := &localmodels.Tool{
		Python:          reloaded.LocalModels.Python,
		ModuleDirectory: reloaded.LocalModels.ModuleDirectory,
		StateDirectory:  reloaded.LocalModels.StateDirectory,
		BaseDirectory:   reloaded.LocalModels.BaseDirectory,
	}
	handle, restartRes := resolveStartupLocalModelsToolWithChannel(restartedTool, reloaded.LocalModelsUpdateChannel, env, true, keys)
	if restartRes.Origin != localmodels.KitOriginActive || restartRes.RetiredStale || !strings.Contains(handle.Current().Python, rcSHA) {
		t.Fatalf("explicit --channel next kit did not survive restart: res=%+v tool=%+v", restartRes, handle.Current())
	}
}

func TestBuildDaemonKitUpdaterEnforcesRawLingerAppVersion(t *testing.T) {
	home := t.TempDir()
	toolsRoot := filepath.Join(home, "tools", "localmodels")
	lmState := filepath.Join(home, "runtime", "localmodels", "state")
	lmBase := filepath.Join(home, "runtime", "localmodels", "models")
	for _, dir := range []string{toolsRoot, lmState, lmBase} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	bundledSHA := strings.Repeat("a", 64)
	_, bundledPy, bundledMod := createRunnableCLIKitDir(t, toolsRoot, bundledSHA, "0.1.0-dev.111", strings.Repeat("1", 40))
	bundledTool := &localmodels.Tool{
		Python:          bundledPy,
		ModuleDirectory: bundledMod,
		StateDirectory:  lmState,
		BaseDirectory:   lmBase,
	}

	rawEnv := map[string]string{
		"LINGER_APP_VERSION":                "0.2.2",
		"LINGER_LOCALMODELS_KIT_FEED_URL":   "https://releases.heylinger.com/cli/localmodels/0.2.0rc1/manifest.json",
		"LINGER_LOCALMODELS_UPDATE_CHANNEL": "next",
		"LINGER_UPDATE_CHANNEL":             "beta",
		"HTTPS_PROXY":                       "",
	}
	providerEnv := computerconfig.RuntimeEnvironment(rawEnv, "")
	if providerEnv["LINGER_APP_VERSION"] != "" {
		t.Fatalf("expected RuntimeEnvironment to strip LINGER_APP_VERSION, got %q", providerEnv["LINGER_APP_VERSION"])
	}
	if providerEnv["LINGER_LOCALMODELS_KIT_FEED_URL"] != "" {
		t.Fatalf("expected RuntimeEnvironment to strip LINGER_LOCALMODELS_KIT_FEED_URL, got %q", providerEnv["LINGER_LOCALMODELS_KIT_FEED_URL"])
	}
	if providerEnv["LINGER_LOCALMODELS_UPDATE_CHANNEL"] != "" || providerEnv["LINGER_UPDATE_CHANNEL"] != "" {
		t.Fatalf("expected RuntimeEnvironment to strip channel env vars, got %+v", providerEnv)
	}

	handle, _ := resolveStartupLocalModelsTool(bundledTool, rawEnv, false)
	opts := buildDaemonKitUpdaterOptions(
		computerconfig.Config{
			ComputerID:               "comp-test",
			LocalModelsUpdateChannel: localmodels.ResolveConfiguredKitChannel("", rawEnv),
		},
		"",
		handle,
		bundledTool,
		lmState,
		resolveLingerAppVersion(rawEnv),
		resolveKitFeedURL(rawEnv),
		resolveKitAutoUpdateOverride(rawEnv),
		providerEnv,
		nil,
		nil,
		nil,
	)
	if opts.LingerVersion != "0.2.2" {
		t.Fatalf("expected LingerVersion=0.2.2 from raw env, got %q", opts.LingerVersion)
	}
	if opts.FeedBaseURL != "https://releases.heylinger.com/cli/localmodels/0.2.0rc1/manifest.json" {
		t.Fatalf("expected FeedBaseURL from raw env, got %q", opts.FeedBaseURL)
	}
	if opts.UpdateChannel != localmodels.KitChannelNext {
		t.Fatalf("expected UpdateChannel=next from computer config, got %q", opts.UpdateChannel)
	}

	// Verify the built updater rejects a kit requiring minLingerVersion 0.3.0.
	seed := bytes.Repeat([]byte{0x61}, ed25519.SeedSize)
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	keys := map[string]ed25519.PublicKey{"cli-linger-ver-key": pub}

	target := localmodels.CurrentKitTarget()
	v120Commit := strings.Repeat("2", 40)
	v120Bytes, v120SHA, v120ManifestSHA := buildRunnableCLIKitTarball(t, "0.1.0.dev120", "0.1.0-dev.120", v120Commit)
	manifestDoc := map[string]any{
		"schema":       2,
		"keyId":        "cli-linger-ver-key",
		"channel":      localmodels.KitChannelNext,
		"sequence":     120,
		"publishedAt":  "2026-12-06T00:00:00Z",
		"version":      "0.1.0.dev120",
		"npmVersion":   "0.1.0-dev.120",
		"sourceCommit": v120Commit,
		"compatibility": map[string]any{
			"cliContract":      "3.1",
			"archiveLayout":    "npm-package-v1",
			"minLingerVersion": "0.3.0",
			"maxLingerVersion": nil,
			"minDaemonVersion": "0.2.2",
			"kitPythonMinor":   "3.12",
			"maxCatalogModels": 256,
			"diskSchemas": map[string]string{
				"runtimeIndex":  "localmodels.runtime-index/v1",
				"libraryStatus": "localmodels.library-status/v1",
				"libraryJob":    "localmodels.library-job/v1",
				"speechStatus":  "localmodels.speech-status/v1",
				"ttsStatus":     "localmodels.tts-status/v1",
			},
			"httpContracts": map[string]int{
				"speechSidecar": 1,
				"ttsSidecar":    1,
			},
		},
		"rollout": map[string]any{"percent": 100, "salt": "0.1.0.dev120"},
		"runtimeVersions": map[string]string{
			"claude": "2.1.290",
			"codex":  "0.170.0",
			"pi":     "1.3.0",
		},
		"runtimeBaselines": map[string]string{
			"claude": "2.1.282",
			"codex":  "0.166.0",
			"pi":     "1.2.0",
		},
		"kits": map[string]any{
			target: map[string]any{
				"url":            "https://releases.heylinger.com/cli/localmodels/0.1.0.dev120/" + target + ".tgz",
				"sha256":         v120SHA,
				"bytes":          len(v120Bytes),
				"sourceCommit":   v120Commit,
				"manifestSha256": v120ManifestSHA,
			},
		},
	}
	rawManifest, err := json.Marshal(manifestDoc)
	if err != nil {
		t.Fatal(err)
	}
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, rawManifest))
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/0.2.0rc1/manifest.json":
			_, _ = w.Write(rawManifest)
		case "/cli/localmodels/0.2.0rc1/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	opts.PublicKeys = keys
	opts.DisableNpmFallback = true
	opts.DisableAutoCheck = true
	opts.HTTPClient = &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, network, ts.Listener.Addr().String())
			},
		},
	}
	updater := localmodels.NewKitUpdater(opts)
	defer updater.Close()

	st, err := updater.Check(context.Background(), localmodels.KitCheckOptions{})
	if err != nil {
		t.Fatalf("Check failed: %v", err)
	}
	if st.State != localmodels.KitUpdateStateIncompatible || st.MinLingerVersion != "0.3.0" {
		t.Fatalf("expected incompatible state with min_linger_version=0.3.0, got %+v", st)
	}
}

func TestReconcileStartupLocalModelsConfigRevertsComputerJSONOnRetirement(t *testing.T) {
	home := t.TempDir()
	toolsRoot := filepath.Join(home, "tools", "localmodels")
	daemonState := filepath.Join(home, "daemon-state")
	lmState := filepath.Join(home, "runtime", "localmodels", "state")
	lmBase := filepath.Join(home, "runtime", "localmodels", "models")
	for _, dir := range []string{toolsRoot, daemonState, lmState, lmBase} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	v1SHA := strings.Repeat("1", 64)
	v2SHA := strings.Repeat("2", 64)
	_, v1Py, v1Mod := createRunnableCLIKitDir(t, toolsRoot, v1SHA, "0.1.0-dev.111", strings.Repeat("a", 40))
	v2Dir, v2Py, v2Mod := createRunnableCLIKitDir(t, toolsRoot, v2SHA, "0.1.0-dev.120", strings.Repeat("b", 40))

	v1Tool := &localmodels.Tool{Python: v1Py, ModuleDirectory: v1Mod, StateDirectory: lmState, BaseDirectory: lmBase}
	v2Tool := &localmodels.Tool{Python: v2Py, ModuleDirectory: v2Mod, StateDirectory: lmState, BaseDirectory: lmBase}
	if err := localmodels.WriteBundledKitRecord(toolsRoot, v1Tool); err != nil {
		t.Fatalf("WriteBundledKitRecord: %v", err)
	}

	// Write computer.json pointing at upgraded v2, and active.json requiring Linger 0.9.0.
	configPath := writeTestComputerConfig(t, daemonState, v2Py, v2Mod, lmState, lmBase)
	toolJSONBytes, err := os.ReadFile(filepath.Join(v2Dir, "tool.json"))
	if err != nil {
		t.Fatal(err)
	}
	v2ManifestSum := sha256.Sum256(toolJSONBytes)
	seed := bytes.Repeat([]byte{0x62}, ed25519.SeedSize)
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	keys := map[string]ed25519.PublicKey{"cli-retire-key": pub}
	target := localmodels.CurrentKitTarget()
	manifestDoc := map[string]any{
		"schema":       2,
		"keyId":        "cli-retire-key",
		"channel":      localmodels.KitChannelNext,
		"sequence":     120,
		"publishedAt":  "2026-12-06T00:00:00Z",
		"version":      "0.1.0.dev120",
		"npmVersion":   "0.1.0-dev.120",
		"sourceCommit": strings.Repeat("b", 40),
		"compatibility": map[string]any{
			"cliContract":      "3.1",
			"archiveLayout":    "npm-package-v1",
			"minLingerVersion": "0.9.0",
			"maxLingerVersion": nil,
			"minDaemonVersion": "0.2.2",
			"kitPythonMinor":   "3.12",
			"maxCatalogModels": 256,
			"diskSchemas": map[string]string{
				"runtimeIndex":  "localmodels.runtime-index/v1",
				"libraryStatus": "localmodels.library-status/v1",
				"libraryJob":    "localmodels.library-job/v1",
				"speechStatus":  "localmodels.speech-status/v1",
				"ttsStatus":     "localmodels.tts-status/v1",
			},
			"httpContracts": map[string]int{"speechSidecar": 1, "ttsSidecar": 1},
		},
		"rollout": map[string]any{"percent": 100, "salt": "0.1.0.dev120"},
		"runtimeVersions": map[string]string{
			"claude": "2.1.290",
			"codex":  "0.170.0",
			"pi":     "1.3.0",
		},
		"runtimeBaselines": map[string]string{
			"claude": "2.1.282",
			"codex":  "0.166.0",
			"pi":     "1.2.0",
		},
		"kits": map[string]any{
			target: map[string]any{
				"url":            "https://releases.heylinger.com/cli/localmodels/0.1.0.dev120/" + target + ".tgz",
				"sha256":         v2SHA,
				"bytes":          1024,
				"sourceCommit":   strings.Repeat("b", 40),
				"manifestSha256": hex.EncodeToString(v2ManifestSum[:]),
			},
		},
	}
	rawManifest, err := json.Marshal(manifestDoc)
	if err != nil {
		t.Fatal(err)
	}
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, rawManifest))
	if err := localmodels.WriteActiveKitRecord(toolsRoot, localmodels.ActiveKitRecord{
		Schema:      localmodels.ActiveKitRecordSchema,
		ManifestRaw: string(rawManifest),
		Signature:   sig,
		Target:      target,
		KitDir:      v2Dir,
		UpdatedAt:   "2026-12-06T00:00:00Z",
	}); err != nil {
		t.Fatalf("WriteActiveKitRecord: %v", err)
	}

	env := map[string]string{
		"LINGER_APP_VERSION":                "0.2.5",
		"LINGER_LOCALMODELS_UPDATE_CHANNEL": localmodels.KitChannelNext,
		"TEST_GATEWAY_TOKEN":                makeTestGatewayToken("runner-cli-1"),
	}
	handle, res := resolveStartupLocalModelsToolWithKeys(v2Tool, env, true, keys)
	if !res.RetiredStale || res.Reason != "active_incompatible" || res.Origin != localmodels.KitOriginBundled || handle.Current().Python != v1Py {
		t.Fatalf("expected incompatible active kit retired and fallen back to v1 %q, got handle=%q res=%+v", v1Py, handle.Current().Python, res)
	}
	reconcileStartupLocalModelsConfig(configPath, v2Tool, res)

	reloaded, err := computerconfig.Load(configPath, env)
	if err != nil {
		t.Fatalf("reload computer.json after retirement: %v", err)
	}
	if reloaded.LocalModels.Python != v1Py || reloaded.LocalModels.ModuleDirectory != v1Mod {
		t.Fatalf("expected computer.json reverted to v1 (%q, %q), got (%q, %q)", v1Py, v1Mod, reloaded.LocalModels.Python, reloaded.LocalModels.ModuleDirectory)
	}
}

func makeTestGatewayToken(runnerID string) string {
	payload, _ := json.Marshal(map[string]any{
		"runner_id": runnerID,
		"tenant_owners": []map[string]string{
			{"tenant_id": "tenant-1", "owner_actor_id": "actor-1"},
		},
	})
	return "sr1." + base64.RawURLEncoding.EncodeToString(payload) + ".sig"
}

func writeTestComputerConfig(t *testing.T, stateDir, pythonPath, moduleDir, lmState, lmBase string) string {
	t.Helper()
	cfgDir := t.TempDir()
	if err := os.Chmod(cfgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(cfgDir, "computer.json")
	doc := map[string]any{
		"runner_id":        "runner-cli-1",
		"display_name":     "CLI Test Computer",
		"gateway":          map[string]any{"url": "wss://gateway.example.com/ws", "token_env": "TEST_GATEWAY_TOKEN"},
		"state_directory":  stateDir,
		"workspace_grants": []any{},
		"local_models": map[string]any{
			"python":           pythonPath,
			"module_directory": moduleDir,
			"state_directory":  lmState,
			"base_directory":   lmBase,
		},
	}
	raw, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfgPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return cfgPath
}

var (
	cliWinPyOnce sync.Once
	cliWinPyBin  []byte
	cliWinPyErr  error
)

func cliRunnablePythonBytes(t *testing.T, version string) (rel string, body []byte) {
	t.Helper()
	if runtime.GOOS != "windows" {
		script := fmt.Sprintf(`#!/bin/sh
if [ -n "$TEST_ENV_AUDIT_FILE" ]; then
  env | grep -E '^(LINGER_|RUNNER_GATEWAY_|MIRROR_|TEAMHUB_|SERVICE_TOKEN=)' >> "$TEST_ENV_AUDIT_FILE" || true
  printf 'RAN:%%s\n' "$*" >> "$TEST_ENV_AUDIT_FILE"
fi
ARGS="$*"
case "$ARGS" in
  *" capabilities "*)
    printf '{"schema":"localmodels.capabilities/v1","compatibility":{"cliContract":"3.1"}}\n'
    exit 0
    ;;
  *" kit migrate "*)
    printf '{"migrated":[],"skipped_running":[],"errors":[]}\n'
    exit 0
    ;;
  *" library status "*)
    printf '{"schema":"localmodels.library-status/v1","tool_version":"%s","observed_at":"2026-12-06T00:00:00Z","host":{"platform":"linux","arch":"x86_64","os_label":"Linux","engine_label":"llama.cpp","ram_total_bytes":17179869184,"disk_free_bytes":10737418240,"gpus":[]},"pools":[],"models":[]}\n'
    exit 0
    ;;
  *)
    exit 2
    ;;
esac
`, version)
		return "python/bin/python3", []byte(script)
	}

	cliWinPyOnce.Do(func() {
		dir, err := os.MkdirTemp("", "linger-cli-winpy-*")
		if err != nil {
			cliWinPyErr = err
			return
		}
		defer func() { _ = os.RemoveAll(dir) }()
		src := `package main

import (
	"fmt"
	"os"
	"strings"
)

func main() {
	if auditPath := os.Getenv("TEST_ENV_AUDIT_FILE"); auditPath != "" {
		var b strings.Builder
		for _, kv := range os.Environ() {
			upper := strings.ToUpper(kv)
			if strings.HasPrefix(upper, "LINGER_") || strings.HasPrefix(upper, "RUNNER_GATEWAY_") || strings.HasPrefix(upper, "MIRROR_") || strings.HasPrefix(upper, "TEAMHUB_") || strings.HasPrefix(upper, "SERVICE_TOKEN=") {
				b.WriteString(kv)
				b.WriteByte('\n')
			}
		}
		b.WriteString("RAN:" + strings.Join(os.Args[1:], " ") + "\n")
		if f, err := os.OpenFile(auditPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); err == nil {
			_, _ = f.WriteString(b.String())
			_ = f.Close()
		}
	}
	joined := strings.Join(os.Args[1:], " ")
	switch {
	case strings.Contains(joined, "capabilities"):
		fmt.Print("{\"schema\":\"localmodels.capabilities/v1\",\"compatibility\":{\"cliContract\":\"3.1\"}}")
	case strings.Contains(joined, "kit migrate"):
		fmt.Print("{\"migrated\":[],\"skipped_running\":[],\"errors\":[]}")
	case strings.Contains(joined, "library status"):
		fmt.Print("{\"schema\":\"localmodels.library-status/v1\",\"tool_version\":\"0.1.0.dev120\",\"observed_at\":\"2026-12-06T00:00:00Z\",\"host\":{\"platform\":\"windows\",\"arch\":\"x86_64\",\"os_label\":\"Windows\",\"engine_label\":\"llama.cpp\",\"ram_total_bytes\":17179869184,\"disk_free_bytes\":10737418240,\"gpus\":[]},\"pools\":[],\"models\":[]}")
	default:
		os.Exit(2)
	}
}
`
		srcPath := filepath.Join(dir, "main.go")
		outPath := filepath.Join(dir, "python.exe")
		if err := os.WriteFile(srcPath, []byte(src), 0o600); err != nil {
			cliWinPyErr = err
			return
		}
		if out, err := exec.Command("go", "build", "-o", outPath, srcPath).CombinedOutput(); err != nil {
			cliWinPyErr = fmt.Errorf("build cli win py: %w: %s", err, string(out))
			return
		}
		cliWinPyBin, cliWinPyErr = os.ReadFile(outPath)
	})
	if cliWinPyErr != nil {
		t.Fatalf("%v", cliWinPyErr)
	}
	return "python/python.exe", cliWinPyBin
}

func createRunnableCLIKitDir(t *testing.T, toolsRoot, shaHex, npmVer, commit string) (kitDir, pyPath, modDir string) {
	t.Helper()
	kitDir = filepath.Join(toolsRoot, shaHex)
	pyRel, pyBytes := cliRunnablePythonBytes(t, npmVer)
	pyPath = filepath.Join(kitDir, filepath.FromSlash(pyRel))
	modDir = filepath.Join(kitDir, "modules")
	if err := os.MkdirAll(filepath.Dir(pyPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(modDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pyPath, pyBytes, 0o700); err != nil {
		t.Fatal(err)
	}
	pkgBytes, _ := json.Marshal(map[string]string{"name": "@simplexai/localmodels", "version": npmVer})
	if err := os.WriteFile(filepath.Join(kitDir, "package.json"), pkgBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	target := localmodels.CurrentKitTarget()
	parts := strings.SplitN(target, "-", 2)
	pySum := sha256.Sum256(pyBytes)
	toolJSON, _ := json.Marshal(map[string]any{
		"schemaVersion": 1,
		"platform":      parts[0],
		"arch":          parts[1],
		"sourceCommit":  commit,
		"python":        pyRel,
		"moduleDir":     "modules",
		"assets":        map[string]string{pyRel: hex.EncodeToString(pySum[:])},
	})
	if err := os.WriteFile(filepath.Join(kitDir, "tool.json"), toolJSON, 0o600); err != nil {
		t.Fatal(err)
	}
	return kitDir, pyPath, modDir
}

func buildRunnableCLIKitTarball(t *testing.T, version, npmVer, commit string) (archiveBytes []byte, archiveSHA, manifestSHA string) {
	t.Helper()
	pyRel, pyBytes := cliRunnablePythonBytes(t, version)
	pySum := sha256.Sum256(pyBytes)
	target := localmodels.CurrentKitTarget()
	parts := strings.SplitN(target, "-", 2)
	toolJSON, _ := json.Marshal(map[string]any{
		"schemaVersion": 1,
		"platform":      parts[0],
		"arch":          parts[1],
		"sourceCommit":  commit,
		"python":        pyRel,
		"moduleDir":     "modules",
		"assets":        map[string]string{pyRel: hex.EncodeToString(pySum[:])},
	})
	mSum := sha256.Sum256(toolJSON)
	manifestSHA = hex.EncodeToString(mSum[:])
	pkgBytes, _ := json.Marshal(map[string]string{"name": "@simplexai/localmodels", "version": npmVer})

	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	writeEntry := func(name string, typeflag byte, mode int64, body []byte) {
		hdr := &tar.Header{
			Name:     name,
			Typeflag: typeflag,
			Mode:     mode,
			Size:     int64(len(body)),
			ModTime:  time.Unix(1_700_000_000, 0),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if len(body) > 0 {
			if _, err := tw.Write(body); err != nil {
				t.Fatal(err)
			}
		}
	}
	writeEntry("package/", tar.TypeDir, 0o755, nil)
	writeEntry("package/modules/", tar.TypeDir, 0o755, nil)
	writeEntry("package/package.json", tar.TypeReg, 0o644, pkgBytes)
	writeEntry("package/tool.json", tar.TypeReg, 0o644, toolJSON)
	writeEntry("package/"+pyRel, tar.TypeReg, 0o755, pyBytes)
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	archiveBytes = buf.Bytes()
	aSum := sha256.Sum256(archiveBytes)
	return archiveBytes, hex.EncodeToString(aSum[:]), manifestSHA
}

func TestBuildDaemonKitUpdaterDisablesIndependentPeriodicPolling(t *testing.T) {
	home := t.TempDir()
	toolsRoot := filepath.Join(home, "tools", "localmodels")
	lmState := filepath.Join(home, "runtime", "localmodels", "state")
	lmBase := filepath.Join(home, "runtime", "localmodels", "models")
	for _, dir := range []string{toolsRoot, lmState, lmBase} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	v1SHA := strings.Repeat("7", 64)
	_, pyPath, modDir := createRunnableCLIKitDir(t, toolsRoot, v1SHA, "0.1.0-dev.111", strings.Repeat("1", 40))
	bundledTool := &localmodels.Tool{
		Python:          pyPath,
		ModuleDirectory: modDir,
		StateDirectory:  lmState,
		BaseDirectory:   lmBase,
	}
	handle := localmodels.NewToolHandle(bundledTool)
	desktopOpts := buildDaemonKitUpdaterOptions(
		computerconfig.Config{
			ComputerID: "comp-unified-desktop",
			Desktop:    &computerconfig.Desktop{},
		},
		"",
		handle,
		bundledTool,
		lmState,
		"0.2.8",
		"",
		nil,
		map[string]string{},
		nil,
		nil,
		nil,
	)
	if !desktopOpts.DisableAutoCheck || !desktopOpts.DisableAutoUpdate {
		t.Fatalf("expected Desktop-managed daemon to disable independent periodic polling and auto-apply, got DisableAutoCheck=%v DisableAutoUpdate=%v", desktopOpts.DisableAutoCheck, desktopOpts.DisableAutoUpdate)
	}
	desktopUpdater := localmodels.NewKitUpdater(desktopOpts)
	defer desktopUpdater.Close()
	desktopStatus := desktopUpdater.Status()
	if desktopStatus.AutoCheckEnabled || desktopStatus.AutoUpdateEnabled {
		t.Fatalf("expected AutoCheckEnabled=false and AutoUpdateEnabled=false in Desktop-managed unified mode, got %+v", desktopStatus)
	}

	// Standalone headless daemon (Desktop == nil) retains periodic polling & auto-apply.
	headlessOpts := buildDaemonKitUpdaterOptions(
		computerconfig.Config{ComputerID: "comp-headless"},
		"",
		handle,
		bundledTool,
		lmState,
		"0.2.8",
		"",
		nil,
		map[string]string{},
		nil,
		nil,
		nil,
	)
	if headlessOpts.DisableAutoCheck || headlessOpts.DisableAutoUpdate {
		t.Fatalf("expected standalone headless daemon to keep periodic polling and auto-apply enabled, got DisableAutoCheck=%v DisableAutoUpdate=%v", headlessOpts.DisableAutoCheck, headlessOpts.DisableAutoUpdate)
	}
	headlessUpdater := localmodels.NewKitUpdater(headlessOpts)
	defer headlessUpdater.Close()
	headlessStatus := headlessUpdater.Status()
	if !headlessStatus.AutoCheckEnabled || !headlessStatus.AutoUpdateEnabled {
		t.Fatalf("expected AutoCheckEnabled=true and AutoUpdateEnabled=true in standalone headless mode, got %+v", headlessStatus)
	}
}

func TestRunLocalModelsUpdateCLITestChannelFlagAndControlDelegation(t *testing.T) {
	daemonState := t.TempDir()
	if runtime.GOOS == "windows" {
		lease, err := lingercontrol.AcquireLease(context.Background(), daemonState)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = lease.Release(context.Background()) })
	}
	var gotReq lingercontrol.LocalModelsKitUpdateRequest
	ctrl := &stubLocalModelsKitUpdateController{
		actionFn: func(req lingercontrol.LocalModelsKitUpdateRequest) (any, error) {
			gotReq = req
			return localmodels.KitUpdateStatus{
				State:            localmodels.KitUpdateStateAvailable,
				Channel:          localmodels.KitChannelTest,
				CurrentVersion:   "0.2.6",
				AvailableVersion: "0.2.7-test.1",
			}, nil
		},
	}
	srv, err := lingercontrol.New(daemonState, ctrl)
	if err != nil {
		t.Fatalf("control.New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("control.Start: %v", err)
	}
	defer srv.Close(context.Background())

	var out bytes.Buffer
	code := runLocalModelsCLI(context.Background(), []string{
		"update", "--check", "--channel", "test", "--daemon-state-dir", daemonState, "--json",
	}, map[string]string{}, &out)
	if code != 0 {
		t.Fatalf("--check --channel test failed: exit=%d out=%s", code, out.String())
	}
	if gotReq.Action != "check" || gotReq.Channel != localmodels.KitChannelTest {
		t.Fatalf("unexpected delegated request: %+v", gotReq)
	}
	var resp localModelsUpdateCLIResponse
	if err := json.Unmarshal(out.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if !resp.OK || !resp.Delegated || resp.Status.Channel != localmodels.KitChannelTest || resp.Status.AvailableVersion != "0.2.7-test.1" {
		t.Fatalf("unexpected CLI response: %+v", resp)
	}
}

func TestRunLocalModelsUpdateCLIExplicitTestDelegationAndCacheIsolation(t *testing.T) {
	daemonState := t.TempDir()
	if runtime.GOOS == "windows" {
		lease, err := lingercontrol.AcquireLease(context.Background(), daemonState)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = lease.Release(context.Background()) })
	}

	// Set up a real KitUpdater configured for stable (no env override on resident daemon).
	root := t.TempDir()
	toolsRoot := filepath.Join(root, "tools", "localmodels")
	lmState := filepath.Join(root, "lm-state")
	lmBase := filepath.Join(root, "lm-base")
	for _, dir := range []string{toolsRoot, lmState, lmBase} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	_, bundledPy, bundledMod := createRunnableCLIKitDir(t, toolsRoot, strings.Repeat("1", 64), "0.2.6", strings.Repeat("1", 40))
	bundledTool := &localmodels.Tool{
		Python:          bundledPy,
		ModuleDirectory: bundledMod,
		StateDirectory:  lmState,
		BaseDirectory:   lmBase,
	}

	seed := bytes.Repeat([]byte{0x63}, ed25519.SeedSize)
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	keyID := "cli-explicit-delegation-test-key"
	keys := map[string]ed25519.PublicKey{keyID: pub}
	target := localmodels.CurrentKitTarget()
	testArchive, testSHA, testManifestSHA := buildRunnableCLIKitTarball(t, "0.2.7-test.1", "0.2.7-test.1", strings.Repeat("2", 40))

	manifestDoc := map[string]any{
		"schema":       2,
		"keyId":        keyID,
		"channel":      localmodels.KitChannelTest,
		"sequence":     800,
		"publishedAt":  "2026-12-22T00:00:00Z",
		"version":      "0.2.7-test.1",
		"npmVersion":   "0.2.7-test.1",
		"sourceCommit": strings.Repeat("2", 40),
		"compatibility": map[string]any{
			"cliContract":      "4.0",
			"archiveLayout":    localmodels.SupportedKitArchiveLayout,
			"minLingerVersion": "0.2.2",
			"maxLingerVersion": nil,
			"minDaemonVersion": "0.2.2",
			"kitPythonMinor":   "3.12",
			"maxCatalogModels": 256,
			"diskSchemas": map[string]string{
				"runtimeIndex":  "localmodels.runtime-index/v1",
				"libraryStatus": "localmodels.library-status/v1",
				"libraryJob":    "localmodels.library-job/v1",
				"speechStatus":  "localmodels.speech-status/v1",
				"ttsStatus":     "localmodels.tts-status/v1",
			},
			"httpContracts": map[string]int{"speechSidecar": 1, "ttsSidecar": 1},
		},
		"rollout": map[string]any{"percent": 100, "salt": "0.2.7-test.1"},
		"runtimeVersions": map[string]string{
			"claude": "2.1.290", "codex": "0.170.0", "pi": "1.3.0",
		},
		"runtimeBaselines": map[string]string{
			"claude": "2.1.282", "codex": "0.166.0", "pi": "1.2.0",
		},
		"kits": map[string]any{
			target: map[string]any{
				"url":            "https://releases.heylinger.com/cli/localmodels/0.2.7-test.1/" + target + ".tgz",
				"sha256":         testSHA,
				"bytes":          len(testArchive),
				"sourceCommit":   strings.Repeat("2", 40),
				"manifestSha256": testManifestSHA,
			},
		},
	}
	rawManifest, err := json.Marshal(manifestDoc)
	if err != nil {
		t.Fatal(err)
	}
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, rawManifest))

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cli/localmodels/channels/v4/test/manifest.json":
			_, _ = w.Write(rawManifest)
		case "/cli/localmodels/channels/v4/test/manifest.json.sig":
			_, _ = w.Write([]byte(sig))
		case "/cli/localmodels/0.2.7-test.1/" + target + ".tgz":
			_, _ = w.Write(testArchive)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	routedClient := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, network, ts.Listener.Addr().String())
			},
		},
	}

	handle := localmodels.NewToolHandle(bundledTool)
	updater := localmodels.NewKitUpdater(localmodels.KitUpdaterOptions{
		ToolHandle:         handle,
		BundledTool:        bundledTool,
		ToolsRoot:          toolsRoot,
		StateDirectory:     lmState,
		BaseDirectory:      lmBase,
		LingerVersion:      "0.2.8",
		DaemonVersion:      "0.90.0",
		UpdateChannel:      localmodels.KitChannelStable,
		PublicKeys:         keys,
		HTTPClient:         routedClient,
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	srv, err := lingercontrol.New(daemonState, &controlController{kitUpdater: updater})
	if err != nil {
		t.Fatal(err)
	}
	if err := srv.Start(); err != nil {
		t.Fatal(err)
	}
	defer srv.Close(context.Background())

	// 1. Explicit --check --channel test delegates to the stable daemon and caches the test candidate.
	var checkOut bytes.Buffer
	code := runLocalModelsCLI(context.Background(), []string{
		"update", "--check", "--channel", "test", "--daemon-state-dir", daemonState, "--json",
	}, map[string]string{}, &checkOut)
	if code != 0 {
		t.Fatalf("--check --channel test failed: exit=%d out=%s", code, checkOut.String())
	}
	var checkResp localModelsUpdateCLIResponse
	if err := json.Unmarshal(checkOut.Bytes(), &checkResp); err != nil {
		t.Fatal(err)
	}
	if !checkResp.OK || !checkResp.Delegated || checkResp.Status.State != localmodels.KitUpdateStateAvailable || checkResp.Status.Channel != localmodels.KitChannelTest || checkResp.Status.AvailableVersion != "0.2.7-test.1" {
		t.Fatalf("unexpected delegated check response: %+v", checkResp)
	}

	// 2. Ordinary (flag-less) --apply immediately after --check --channel test
	// must NOT reuse the cached test candidate on the stable daemon.
	var defaultApplyOut bytes.Buffer
	defaultApplyCode := runLocalModelsCLI(context.Background(), []string{
		"update", "--apply", "--daemon-state-dir", daemonState, "--json",
	}, map[string]string{}, &defaultApplyOut)
	if defaultApplyCode == 0 {
		t.Fatalf("expected default --apply on stable daemon with no stable feed to fail re-check instead of applying cached test kit; out=%s", defaultApplyOut.String())
	}
	if handle.ActiveOrigin() != localmodels.KitOriginBundled {
		t.Fatalf("ordinary --apply must not activate cached test kit; origin=%s", handle.ActiveOrigin())
	}

	// 3. Explicit --apply --channel test activates the test kit and persists requestedChannel="test".
	var applyOut bytes.Buffer
	code = runLocalModelsCLI(context.Background(), []string{
		"update", "--apply", "--channel", "test", "--daemon-state-dir", daemonState, "--json",
	}, map[string]string{}, &applyOut)
	if code != 0 {
		t.Fatalf("--apply --channel test failed: exit=%d out=%s", code, applyOut.String())
	}
	var applyResp localModelsUpdateCLIResponse
	if err := json.Unmarshal(applyOut.Bytes(), &applyResp); err != nil {
		t.Fatal(err)
	}
	if !applyResp.OK || !applyResp.Delegated || applyResp.Status.CurrentVersion != "0.2.7-test.1" || applyResp.Status.Channel != localmodels.KitChannelTest {
		t.Fatalf("unexpected delegated apply response: %+v", applyResp)
	}
	active, err := localmodels.ReadVerifiedActiveKit(toolsRoot, localmodels.VerifyKitManifestOptions{
		PublicKeys:    keys,
		LingerVersion: "0.2.8",
		DaemonVersion: "0.90.0",
	})
	if err != nil {
		t.Fatalf("ReadVerifiedActiveKit: %v", err)
	}
	if active.Record.RequestedChannel != localmodels.KitChannelTest {
		t.Fatalf("explicit --apply --channel test must persist requestedChannel=test, got %q", active.Record.RequestedChannel)
	}

	// 4. Offline CLI honors LINGER_LOCALMODELS_UPDATE_CHANNEL=test without persisting requestedChannel.
	offlineRoot := t.TempDir()
	offlineTools := filepath.Join(offlineRoot, "tools", "localmodels")
	offlineState := filepath.Join(offlineRoot, "lm-state")
	offlineBase := filepath.Join(offlineRoot, "lm-base")
	for _, dir := range []string{offlineTools, offlineState, offlineBase} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	_, offlinePy, offlineMod := createRunnableCLIKitDir(t, offlineTools, strings.Repeat("5", 64), "0.2.6", strings.Repeat("5", 40))
	offlineConfig := writeTestComputerConfig(t, filepath.Join(offlineRoot, "daemon-state"), offlinePy, offlineMod, offlineState, offlineBase)
	hooks := localModelsUpdateCLIHooks{
		publicKeys:         keys,
		httpClient:         routedClient,
		disableNpmFallback: true,
	}
	auditPath := filepath.Join(offlineRoot, "subprocess-env-audit.log")
	offlineEnv := map[string]string{
		"TEST_GATEWAY_TOKEN":                    makeTestGatewayToken("runner-cli-1"),
		"TEST_ENV_AUDIT_FILE":                   auditPath,
		"LINGER_APP_VERSION":                    "0.2.8",
		"LINGER_SECRET_SENTINEL":                "must-not-leak",
		localmodels.KitAutoUpdateEnvVar:         "0",
		localmodels.EnvLocalModelsUpdateChannel: localmodels.KitChannelTest,
	}
	var offlineApplyOut bytes.Buffer
	code = runLocalModelsUpdateCLIWithHooks(context.Background(), []string{
		"--apply", "--offline", "--config", offlineConfig, "--json",
	}, offlineEnv, &offlineApplyOut, hooks)
	if code != 0 {
		t.Fatalf("offline env test --apply failed: exit=%d out=%s", code, offlineApplyOut.String())
	}
	auditRaw, err := os.ReadFile(auditPath)
	if err != nil {
		t.Fatalf("read subprocess env audit log: %v", err)
	}
	auditText := string(auditRaw)
	if !strings.Contains(auditText, "RAN:") || !strings.Contains(auditText, "kit migrate") {
		t.Fatalf("expected smoke and kit migrate subprocesses to run, got:\n%s", auditText)
	}
	for _, forbidden := range []string{"LINGER_LOCALMODELS_UPDATE_CHANNEL", "LINGER_LOCALMODELS_KIT_AUTO_UPDATE", "LINGER_APP_VERSION", "LINGER_SECRET_SENTINEL", "must-not-leak"} {
		if strings.Contains(auditText, forbidden) {
			t.Fatalf("offline child subprocess inherited forbidden env %q:\n%s", forbidden, auditText)
		}
	}
	offlineActive, err := localmodels.ReadVerifiedActiveKit(offlineTools, localmodels.VerifyKitManifestOptions{
		PublicKeys:    keys,
		LingerVersion: "0.2.8",
		DaemonVersion: "0.90.0",
	})
	if err != nil {
		t.Fatalf("ReadVerifiedActiveKit offline: %v", err)
	}
	if offlineActive.Record.RequestedChannel != "" {
		t.Fatalf("offline env-only apply must not persist requestedChannel, got %q", offlineActive.Record.RequestedChannel)
	}
	offlineBundled := &localmodels.Tool{
		Python:          offlinePy,
		ModuleDirectory: offlineMod,
		StateDirectory:  offlineState,
		BaseDirectory:   offlineBase,
	}
	restartRes := localmodels.ResolveEffectiveKit(offlineTools, offlineBundled, localmodels.ResolveEffectiveKitOptions{
		VerifyKitManifestOptions: localmodels.VerifyKitManifestOptions{
			PublicKeys:    keys,
			LingerVersion: "0.2.8",
			DaemonVersion: "0.90.0",
		},
		UpdateChannel: localmodels.KitChannelStable,
		RetireStale:   true,
	})
	if restartRes.Origin != localmodels.KitOriginBundled || !restartRes.RetiredStale || restartRes.Reason != "active_channel_disallowed" {
		t.Fatalf("expected offline env test kit to retire on stable restart, got %+v", restartRes)
	}
}

func TestRunLocalModelsUpdateCLIOfflinePreservesControls(t *testing.T) {
	root := t.TempDir()
	toolsRoot := filepath.Join(root, "tools", "localmodels")
	lmState := filepath.Join(root, "lm-state")
	lmBase := filepath.Join(root, "lm-base")
	for _, dir := range []string{toolsRoot, lmState, lmBase} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	_, pyPath, modDir := createRunnableCLIKitDir(t, toolsRoot, strings.Repeat("6", 64), "0.2.6", strings.Repeat("6", 40))

	t.Run("auto_update_env_override_preserved_on_offline_status", func(t *testing.T) {
		var out bytes.Buffer
		code := runLocalModelsCLI(context.Background(), []string{
			"update", "--status", "--offline", "--json",
			"--python", pyPath, "--module-dir", modDir,
			"--state-dir", lmState, "--base-dir", lmBase,
		}, map[string]string{
			localmodels.KitAutoUpdateEnvVar: "0",
		}, &out)
		if code != 0 {
			t.Fatalf("offline --status --json failed: exit=%d out=%s", code, out.String())
		}
		var resp localModelsUpdateCLIResponse
		if err := json.Unmarshal(out.Bytes(), &resp); err != nil {
			t.Fatalf("unmarshal response: %v", err)
		}
		if !resp.OK || resp.Status.AutoUpdateEnabled || !resp.Status.AutoUpdateEnvForced {
			t.Fatalf("expected auto_update_enabled=false & auto_update_env_forced=true, got %+v", resp.Status)
		}
	})

	t.Run("dev_override_with_tools_root_guards_updates", func(t *testing.T) {
		var statusOut bytes.Buffer
		code := runLocalModelsCLI(context.Background(), []string{
			"update", "--status", "--offline", "--json",
			"--tools-root", toolsRoot,
		}, map[string]string{
			"LINGER_LOCALMODELS_DEV_PYTHON": pyPath,
		}, &statusOut)
		if code != 0 {
			t.Fatalf("offline --status with dev override failed: exit=%d out=%s", code, statusOut.String())
		}
		var statusResp localModelsUpdateCLIResponse
		if err := json.Unmarshal(statusOut.Bytes(), &statusResp); err != nil {
			t.Fatalf("unmarshal status response: %v", err)
		}
		if statusResp.Status.State != localmodels.KitUpdateStateDisabled || statusResp.Status.CurrentOrigin != localmodels.KitOriginDev {
			t.Fatalf("expected disabled dev status when LINGER_LOCALMODELS_DEV_PYTHON is set with --tools-root, got %+v", statusResp.Status)
		}

		var checkOut bytes.Buffer
		checkCode := runLocalModelsCLI(context.Background(), []string{
			"update", "--check", "--offline", "--json",
			"--tools-root", toolsRoot,
		}, map[string]string{
			"LINGER_LOCALMODELS_DEV_PYTHON": pyPath,
		}, &checkOut)
		if checkCode == 0 {
			t.Fatalf("expected --check with --tools-root + LINGER_LOCALMODELS_DEV_PYTHON to fail as disabled; out=%s", checkOut.String())
		}
		var checkResp localModelsUpdateCLIResponse
		if err := json.Unmarshal(checkOut.Bytes(), &checkResp); err != nil {
			t.Fatalf("unmarshal check response: %v", err)
		}
		if checkResp.OK || checkResp.Status.State != localmodels.KitUpdateStateDisabled {
			t.Fatalf("expected disabled check response under dev override, got %+v", checkResp)
		}
	})

	t.Run("configless_invalid_channel_logs_warning", func(t *testing.T) {
		var logBuf bytes.Buffer
		prevLogger := slog.Default()
		slog.SetDefault(slog.New(slog.NewJSONHandler(&logBuf, nil)))
		t.Cleanup(func() { slog.SetDefault(prevLogger) })

		var out bytes.Buffer
		code := runLocalModelsCLI(context.Background(), []string{
			"update", "--status", "--offline", "--json",
			"--tools-root", toolsRoot,
		}, map[string]string{
			localmodels.EnvLocalModelsUpdateChannel: "bogus-offline-channel",
		}, &out)
		if code != 0 {
			t.Fatalf("offline --status with invalid channel failed: exit=%d out=%s", code, out.String())
		}
		logs := logBuf.String()
		if !strings.Contains(logs, "localmodels.kit_update.invalid_channel_env") || !strings.Contains(logs, "bogus-offline-channel") {
			t.Fatalf("expected invalid_channel_env warning on config-less offline invocation, got:\n%s", logs)
		}
	})
}
