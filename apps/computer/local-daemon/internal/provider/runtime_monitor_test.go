package provider

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestRuntimeMonitorBoundsTransientAuthenticationProbeFailures(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses a POSIX script")
	}
	// Every scenario runs one shared executable: macOS scans each new
	// executable on its first launch.
	fixtures := t.TempDir()
	codex := filepath.Join(fixtures, "codex")
	script := `#!/bin/sh
attempt=0
if [ -f "$ATTEMPT_FILE" ]; then read attempt < "$ATTEMPT_FILE"; fi
attempt=$((attempt + 1))
echo "$attempt" > "$ATTEMPT_FILE"
if [ "$attempt" -le "$FAILURES" ] && [ "$PROBE_EXIT" != "1" ]; then echo "$PROBE_OUTPUT"; exit "$PROBE_EXIT"; fi
read initialize
echo '{"id":1,"result":{"userAgent":"test"}}'
read initialized
read account
if [ "$attempt" -le "$FAILURES" ]; then
  echo '{"id":2,"result":{"account":null,"requiresOpenaiAuth":true}}'
else
  echo '{"id":2,"result":{"account":{"type":"chatgpt"},"requiresOpenaiAuth":true}}'
fi
`
	if err := os.WriteFile(codex, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	primeTestExecutable(t, codex, "ATTEMPT_FILE="+filepath.Join(fixtures, "prime-attempt"))
	for _, scenario := range []struct {
		name     string
		failures string
		exitCode string
		output   string
		busy     bool
		want     []string
	}{
		{name: "one transient failure", failures: "1", exitCode: "2", output: "probe unavailable", want: nil},
		{name: "two transient failures", failures: "2", exitCode: "2", output: "probe unavailable", want: nil},
		{name: "sustained probe failure", failures: "9", exitCode: "2", output: "probe unavailable", want: []string{"error", "ready"}},
		{name: "actual logout", failures: "9", exitCode: "1", output: "Not logged in", want: []string{"authentication_required", "ready"}},
		{name: "sustained probe failure while busy", failures: "9", exitCode: "2", output: "probe unavailable", busy: true, want: nil},
		{name: "actual logout while busy", failures: "9", exitCode: "1", output: "Not logged in", busy: true, want: []string{"authentication_required", "ready"}},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			root := t.TempDir()
			initial := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{
				Type: "codex", Status: "ready", Protocol: "app-server", ExecutablePath: codex,
			}}}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			var states []string
			err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
				Initial: initial, RefreshInterval: 10 * time.Millisecond, FullRefreshEveryTicks: 4,
				Discovery: DiscoveryOptions{Timeout: 10 * time.Second, Environment: map[string]string{
					"HOME": root, "ATTEMPT_FILE": filepath.Join(root, "attempt"), "FAILURES": scenario.failures,
					"PROBE_EXIT": scenario.exitCode, "PROBE_OUTPUT": scenario.output,
				}},
				Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
					cancel()
					return initial, nil
				},
				RuntimeBusy: func() bool { return scenario.busy },
				OnChanged: func(result DiscoveryResult) error {
					states = append(states, result.Diagnostics[0].Status)
					return nil
				},
			})
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("monitor did not complete the refresh cycle: %v", err)
			}
			if !reflect.DeepEqual(states, scenario.want) {
				t.Fatalf("published states = %v, want %v", states, scenario.want)
			}
		})
	}
}

func TestRuntimeMonitorRecoversCodexAuthenticationWithoutRestart(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses a POSIX script")
	}
	root := t.TempDir()
	codex := filepath.Join(root, "codex")
	loginMarker := filepath.Join(root, "logged-in")
	protocolCount := filepath.Join(root, "protocol-count")
	script := `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.171.0"; exit 0; fi
echo called >> "$PROTOCOL_COUNT"
read line
echo '{"jsonrpc":"2.0","id":1,"result":{"userAgent":"codex-test"}}'
if read initialized && read account; then
  case "$account" in
    *'"method":"model/list"'*)
      echo '{"id":2,"result":{"data":[{"id":"fixture-model","model":"fixture-model","displayName":"Fixture model","isDefault":true,"supportedReasoningEfforts":[]}]}}'
      exit 0 ;;
  esac
  if [ -f "$LOGIN_MARKER" ]; then
    echo '{"id":2,"result":{"account":{"type":"chatgpt"},"requiresOpenaiAuth":true}}'
  else
    echo '{"id":2,"result":{"account":null,"requiresOpenaiAuth":true}}'
  fi
fi
`
	if err := os.WriteFile(codex, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	discovery := DiscoveryOptions{
		ConfiguredPaths: map[string]string{"codex": codex},
		Environment: map[string]string{
			"PATH": root, "HOME": root, "LOGIN_MARKER": loginMarker, "PROTOCOL_COUNT": protocolCount,
		},
		Timeout: 10 * time.Second,
	}
	initial, err := Discover(context.Background(), discovery)
	if err != nil || initial.Diagnostics[0].Status != "authentication_required" {
		t.Fatalf("initial discovery = %+v err=%v", initial, err)
	}
	if err := os.WriteFile(loginMarker, []byte("ready"), 0o600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	changed := make(chan DiscoveryResult, 1)
	err = MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial: initial, Discovery: discovery, RefreshInterval: 10 * time.Millisecond,
		FullRefreshEveryTicks: 100,
		OnChanged: func(result DiscoveryResult) error {
			changed <- result
			cancel()
			return nil
		},
	})
	if err != nil && !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	select {
	case result := <-changed:
		if result.Diagnostics[0].Status != "ready" {
			t.Fatalf("refreshed discovery = %+v", result)
		}
	case <-time.After(time.Second):
		t.Fatal("Runtime authentication recovery was not published")
	}
	data, err := os.ReadFile(protocolCount)
	if err != nil || string(data) != "called\ncalled\ncalled\ncalled\n" {
		t.Fatalf("protocol probes = %q err=%v, want initial handshake, account, catalog, and refreshed account", data, err)
	}
}

func TestRuntimeMonitorPublishesCatalogFailureImmediately(t *testing.T) {
	initial := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{Type: "codex", Status: "ready", Models: []RuntimeModel{{ID: "deepseek-v4.1-flash"}}}}}
	invalid := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{Type: "codex", Status: "error", Models: []RuntimeModel{}, ModelCatalogError: "Configured Codex model catalog is missing or unreadable", Error: &DiagnosticError{Code: "RUNTIME_DIAGNOSTIC_FAILED"}}}}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	calls := 0
	var published DiscoveryResult
	err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial: initial, RefreshInterval: time.Millisecond, FullRefreshEveryTicks: 1,
		Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
			calls++
			return invalid, nil
		},
		OnChanged: func(result DiscoveryResult) error {
			published = result
			cancel()
			return nil
		},
	})
	if !errors.Is(err, context.Canceled) || calls != 1 || len(published.Diagnostics) != 1 || published.Diagnostics[0].Status != "error" || len(published.Diagnostics[0].Models) != 0 {
		t.Fatalf("catalog failure retained stale ready models: calls=%d result=%+v err=%v", calls, published, err)
	}
}

func TestRuntimeMonitorSkipsFullRefreshWhileOperationsAreActive(t *testing.T) {
	initial := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{
		Type: "codex", Status: "ready", Protocol: "app-server", Version: "codex-test",
	}}}
	fullRefreshes := 0
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial: initial, RefreshInterval: 5 * time.Millisecond, FullRefreshEveryTicks: 1,
		FullRefreshAllowed: func() bool { return false },
		Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
			fullRefreshes++
			return initial, nil
		},
		OnChanged: func(DiscoveryResult) error { return nil },
	})
	if err != nil && !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	if fullRefreshes != 0 {
		t.Fatalf("full refreshes = %d, want none while operations are active", fullRefreshes)
	}
}

func TestChangedInstallationsNoticesAnInstallOrUpgrade(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	directory := t.TempDir()
	agy := filepath.Join(directory, "agy")
	options := DiscoveryOptions{Environment: map[string]string{"HOME": t.TempDir()}}
	missing := RuntimeDiagnostic{Type: "antigravity", Status: "not_installed", searchPath: directory}
	if changed := changedInstallations(t.Context(), []RuntimeDiagnostic{missing}, options, nil); len(changed) != 0 {
		t.Fatalf("changed = %v before any install", changed)
	}
	writeExecutable := func(content string) {
		t.Helper()
		staged := filepath.Join(directory, "staged")
		if err := os.WriteFile(staged, []byte(content), 0o700); err != nil {
			t.Fatal(err)
		}
		// npm and the installers replace the file rather than rewrite it.
		if err := os.Rename(staged, agy); err != nil {
			t.Fatal(err)
		}
	}
	writeExecutable("#!/bin/sh\necho 1.5.0\n")
	if changed := changedInstallations(t.Context(), []RuntimeDiagnostic{missing}, options, nil); !reflect.DeepEqual(changed, []string{"antigravity"}) {
		t.Fatalf("changed = %v after install, want antigravity", changed)
	}
	canonical, err := canonicalExecutable(agy)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(canonical)
	if err != nil {
		t.Fatal(err)
	}
	old := RuntimeDiagnostic{Type: "antigravity", Status: "incompatible", searchPath: directory, ExecutablePath: canonical, executable: info}
	if changed := changedInstallations(t.Context(), []RuntimeDiagnostic{old}, options, nil); len(changed) != 0 {
		t.Fatalf("changed = %v for an untouched old install", changed)
	}
	writeExecutable("#!/bin/sh\necho 1.5.16\n")
	if changed := changedInstallations(t.Context(), []RuntimeDiagnostic{old}, options, nil); !reflect.DeepEqual(changed, []string{"antigravity"}) {
		t.Fatalf("changed = %v after an upgrade in place, want antigravity", changed)
	}
}

func TestRuntimeMonitorRediscoversANewInstallWhileOperationsAreActive(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	directory := t.TempDir()
	if err := os.WriteFile(filepath.Join(directory, "agy"), []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	initial := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{
		{Type: "codex", Status: "ready", Protocol: "app-server", Version: "codex-test"},
		{Type: "antigravity", Status: "not_installed", Protocol: "acp", searchPath: directory},
	}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var scopes [][]string
	var published []RuntimeDiagnostic
	err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial: initial, RefreshInterval: 5 * time.Millisecond, FullRefreshEveryTicks: 1_000_000,
		FullRefreshAllowed: func() bool { return false },
		Discover: func(_ context.Context, options DiscoveryOptions) (DiscoveryResult, error) {
			scopes = append(scopes, options.Runtimes)
			return DiscoveryResult{Diagnostics: []RuntimeDiagnostic{
				{Type: "codex", Status: "error", Protocol: "app-server"},
				{Type: "antigravity", Status: "ready", Protocol: "acp", Version: "1.5.16"},
			}}, nil
		},
		OnChanged: func(result DiscoveryResult) error {
			published = result.Diagnostics
			cancel()
			return nil
		},
	})
	if err != nil && !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(scopes, [][]string{{"antigravity"}}) {
		t.Fatalf("discovery scopes = %v, want one for antigravity", scopes)
	}
	if len(published) != 2 || published[0].Status != "ready" || published[1].Status != "ready" {
		t.Fatalf("published = %+v, want codex kept and antigravity ready", published)
	}
}

// A long-running provider blocks full discovery; an authentication transport
// failure must still recover from its cached, previously verified executable.
func TestRuntimeMonitorRecoversFailedAuthenticationWhileOperationIsActive(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses a POSIX script")
	}
	root := t.TempDir()
	codex := filepath.Join(root, "codex")
	attemptFile := filepath.Join(root, "attempt")
	script := `#!/bin/sh
attempt=0
if [ -f "$ATTEMPT_FILE" ]; then read attempt < "$ATTEMPT_FILE"; fi
attempt=$((attempt + 1))
echo "$attempt" > "$ATTEMPT_FILE"
if [ "$attempt" -le 3 ]; then exit 2; fi
read initialize
echo '{"id":1,"result":{"userAgent":"test"}}'
read initialized
read account
echo '{"id":2,"result":{"account":{"type":"chatgpt"},"requiresOpenaiAuth":true}}'
`
	if err := os.WriteFile(codex, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	primeTestExecutable(t, codex, "ATTEMPT_FILE="+filepath.Join(root, "prime-attempt"))
	initial := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{
		Type: "codex", Status: "ready", Protocol: "app-server", Version: "0.100.0", ExecutablePath: codex,
		Models: []RuntimeModel{{ID: "gpt-5", Label: "GPT-5", AllowedReasoningEffort: []string{}}},
	}}}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	fullRefreshes := 0
	var states []string
	var modelCounts []int
	err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial: initial, RefreshInterval: 10 * time.Millisecond, FullRefreshEveryTicks: 4,
		FullRefreshAllowed: func() bool { return false },
		Discovery:          DiscoveryOptions{Timeout: 10 * time.Second, Environment: map[string]string{"HOME": root, "ATTEMPT_FILE": attemptFile}},
		Discover:           func(context.Context, DiscoveryOptions) (DiscoveryResult, error) { fullRefreshes++; return initial, nil },
		OnChanged: func(result DiscoveryResult) error {
			states = append(states, result.Diagnostics[0].Status)
			modelCounts = append(modelCounts, len(result.Diagnostics[0].Models))
			if result.Diagnostics[0].Status == "ready" {
				cancel()
			}
			return nil
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("monitor: %v", err)
	}
	if !reflect.DeepEqual(states, []string{"error", "ready"}) {
		t.Fatalf("states=%v", states)
	}
	if !reflect.DeepEqual(modelCounts, []int{1, 1}) {
		t.Fatalf("modelCounts=%v, want [1 1] (cached models kept across error and recovery)", modelCounts)
	}
	if fullRefreshes != 0 {
		t.Fatalf("full refresh during operation: %d", fullRefreshes)
	}
	data, err := os.ReadFile(attemptFile)
	if err != nil || string(data) != "4\n" {
		t.Fatalf("attempts=%q err=%v", data, err)
	}
}

func TestAuthenticationRecoveryDoesNotReprobeIncompatibleRuntime(t *testing.T) {
	initial := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{Type: "codex", Status: "incompatible", ExecutablePath: "/absent", Error: &DiagnosticError{Code: "RUNTIME_INCOMPATIBLE"}}}}
	result, err := refreshRuntimeAuthentication(context.Background(), initial, DiscoveryOptions{}, true)
	if err != nil || result.Diagnostics[0].Status != "incompatible" {
		t.Fatalf("result=%+v err=%v", result, err)
	}
}

func TestAuthenticationRecoveryDoesNotSkipFailedVersionProbe(t *testing.T) {
	initial := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{Type: "codex", Status: "error", Version: "0.100.0", ExecutablePath: "/absent", Error: &DiagnosticError{Code: "RUNTIME_DIAGNOSTIC_FAILED"}}}}
	result, err := refreshRuntimeAuthentication(context.Background(), initial, DiscoveryOptions{}, true)
	if err != nil || result.Diagnostics[0].Status != "error" {
		t.Fatalf("result=%+v err=%v", result, err)
	}
}

// macOS assesses a newly written executable on its first exec, which can take
// seconds under load. Pay that once outside the budget under test; the env
// keeps the fixture's side effects away from the files it asserts on.
func primeTestExecutable(t *testing.T, path string, env ...string) {
	t.Helper()
	command := exec.Command(path)
	command.Env = env
	_ = command.Run()
}

func TestRuntimeMonitorReshapesWithoutRediscoveringRuntimes(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	changes := make(chan struct{}, 1)
	changes <- struct{}{}
	initial := DiscoveryResult{}
	var publications int
	err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		InitialPublished: &initial, RefreshInterval: time.Hour, FullRefreshEveryTicks: 1, Reshape: changes,
		Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
			t.Fatal("plugin changes must not trigger full discovery")
			return DiscoveryResult{}, nil
		},
		Shape: func(result DiscoveryResult) DiscoveryResult {
			result.Diagnostics = []RuntimeDiagnostic{{Type: "acp", Status: "ready"}}
			return result
		},
		OnChanged: func(next DiscoveryResult) error {
			publications++
			if len(next.Diagnostics) != 1 || next.Diagnostics[0].Type != "acp" {
				t.Fatalf("unexpected overlay: %+v", next)
			}
			cancel()
			return nil
		},
	})
	if !errors.Is(err, context.Canceled) || publications != 1 {
		t.Fatalf("publications = %d, err = %v", publications, err)
	}
}

func TestRuntimeMonitorRunsARequestedFullRefreshBeforeItsSchedule(t *testing.T) {
	initial := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{
		Type: "pi", Status: "ready", Protocol: "rpc", Version: "pi-test", Models: []RuntimeModel{},
	}}}
	loaded := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{
		Type: "pi", Status: "ready", Protocol: "rpc", Version: "pi-test", Models: []RuntimeModel{{ID: "local/qwen3-4b"}},
	}}}
	refresh := make(chan struct{}, 1)
	refresh <- struct{}{}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var published []DiscoveryResult
	err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial: initial, RefreshInterval: time.Hour, FullRefreshEveryTicks: 4, Refresh: refresh,
		Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) { return loaded, nil },
		OnChanged: func(next DiscoveryResult) error {
			published = append(published, next)
			cancel()
			return nil
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("monitor ended with %v before the requested refresh", err)
	}
	if len(published) != 1 || len(published[0].Diagnostics[0].Models) != 1 {
		t.Fatalf("published = %+v, want the refreshed Pi model list", published)
	}
}

func TestRuntimeMonitorAppliesShapeOnAuthAndFullRefreshes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses a POSIX shell")
	}
	root := t.TempDir()
	piAgentDir := filepath.Join(root, ".pi", "agent")
	if err := os.MkdirAll(piAgentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	var gatewayRequests atomic.Int32
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/models" {
			http.NotFound(w, r)
			return
		}
		gatewayRequests.Add(1)
		_, _ = w.Write([]byte(`{"data":[{"id":"gw","context_window":1048576}]}`))
	}))
	defer gateway.Close()
	if err := os.WriteFile(filepath.Join(piAgentDir, "models.json"), []byte(fmt.Sprintf(`{"providers":{"localmodels":{"baseUrl":"%s/v1","apiKey":"test-key"}}}`, gateway.URL)), 0o600); err != nil {
		t.Fatal(err)
	}
	piExecutable := filepath.Join(root, "pi")
	script := `#!/bin/sh
if [ "$1" = "--version" ]; then echo '1.2.0'; exit 0; fi
if [ "$1" = "auth" ]; then echo '{"status":"ready"}'; exit 0; fi
while IFS= read -r line; do
  case "$line" in
  *linger-probe*) echo '{"type":"response","id":"linger-probe","command":"get_state","success":true,"data":{"isStreaming":false}}' ;;
  *linger-state*) echo '{"type":"response","id":"linger-state","command":"get_state","success":true,"data":{"model":{"provider":"localmodels","id":"gw"},"thinkingLevel":"off"}}' ;;
  *linger-models*) echo '{"type":"response","id":"linger-models","command":"get_available_models","success":true,"data":{"models":[{"provider":"localmodels-byok","id":"other"},{"provider":"localmodels","id":"gw"}]}}' ;;
  esac
done
`
	if err := os.WriteFile(piExecutable, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	primeTestExecutable(t, piExecutable)
	options := DiscoveryOptions{
		ConfiguredPaths: map[string]string{"pi": piExecutable},
		Runtimes:        []string{"pi"},
		Environment:     map[string]string{"HOME": root, "PATH": root, "PI_CODING_AGENT_DIR": piAgentDir},
		Timeout:         10 * time.Second,
	}
	shape := func(result DiscoveryResult) DiscoveryResult {
		diagnostics := append([]RuntimeDiagnostic(nil), result.Diagnostics...)
		for i := range diagnostics {
			for _, model := range diagnostics[i].Models {
				if model.ID == "localmodels/gw" {
					model.Label = "custom/gw"
					model.IsDefault = true
					diagnostics[i].Models = []RuntimeModel{model}
					break
				}
			}
		}
		return DiscoveryResult{Diagnostics: diagnostics, Installations: InstallationsFromDiagnostics(diagnostics)}
	}
	initial, err := Discover(t.Context(), options)
	if err != nil {
		t.Fatal(err)
	}
	initial = shape(initial)
	if len(initial.Diagnostics[0].Models) != 1 || initial.Diagnostics[0].Models[0].Link != linkAPI || initial.Diagnostics[0].Models[0].ContextWindow != 1_048_576 {
		t.Fatalf("initial = %+v", initial.Diagnostics[0])
	}
	if got := gatewayRequests.Load(); got != 1 {
		t.Fatalf("initial discovery gateway requests = %d, want 1", got)
	}
	// Steady-state auth refresh carries Link and ContextWindow forward without
	// querying the gateway's /models endpoint again.
	refreshed, err := RefreshRuntimeAuthentication(t.Context(), initial, options)
	if err != nil {
		t.Fatal(err)
	}
	if len(refreshed.Diagnostics[0].Models) != 2 ||
		refreshed.Diagnostics[0].Models[0].ID != "localmodels/gw" ||
		refreshed.Diagnostics[0].Models[0].Link != linkAPI ||
		refreshed.Diagnostics[0].Models[0].ContextWindow != 1_048_576 ||
		refreshed.Diagnostics[0].Models[1].Link != linkSubscription {
		t.Fatalf("auth refresh models = %+v", refreshed.Diagnostics[0].Models)
	}
	if got := gatewayRequests.Load(); got != 1 {
		t.Fatalf("steady auth refresh hit gateway /models: requests = %d, want 1", got)
	}
	// When the previous diagnostic had no models (for example, Pi logged in
	// after starting signed out), auth refresh resolves Link and ContextWindow
	// for the newly observed gateway model.
	emptyPrev := initial
	emptyPrev.Diagnostics = []RuntimeDiagnostic{initial.Diagnostics[0]}
	emptyPrev.Diagnostics[0].Models = []RuntimeModel{}
	recovered, err := RefreshRuntimeAuthentication(t.Context(), emptyPrev, options)
	if err != nil {
		t.Fatal(err)
	}
	if len(recovered.Diagnostics[0].Models) != 2 ||
		recovered.Diagnostics[0].Models[0].Link != linkAPI ||
		recovered.Diagnostics[0].Models[0].ContextWindow != 1_048_576 {
		t.Fatalf("newly observed model on auth refresh = %+v", recovered.Diagnostics[0].Models)
	}
	if got := gatewayRequests.Load(); got != 2 {
		t.Fatalf("auth refresh for newly observed gateway model requests = %d, want 2", got)
	}
	gatewayRequests.Store(1)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	shapeCalls := 0
	fullRefreshes := 0
	err = MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial:               initial,
		Discovery:             options,
		RefreshInterval:       5 * time.Millisecond,
		FullRefreshEveryTicks: 2,
		Discover: func(ctx context.Context, opts DiscoveryOptions) (DiscoveryResult, error) {
			fullRefreshes++
			result, discoverErr := Discover(ctx, opts)
			if fullRefreshes >= 2 {
				cancel()
			}
			return result, discoverErr
		},
		Shape: func(result DiscoveryResult) DiscoveryResult {
			shapeCalls++
			return shape(result)
		},
		OnChanged: func(next DiscoveryResult) error {
			t.Fatalf("unexpected OnChanged when shaped diagnostics did not change: %+v", next.Diagnostics)
			return nil
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("monitor exited with %v, want context.Canceled", err)
	}
	if shapeCalls < 3 {
		t.Fatalf("shapeCalls = %d, want at least 3 across auth and full refresh ticks", shapeCalls)
	}
	// Only initial discovery plus the full refreshes should query /v1/models;
	// auth-only ticks carry the gateway link and window forward.
	if got := int(gatewayRequests.Load()); got != 1+fullRefreshes {
		t.Fatalf("gateway /v1/models requests = %d, want %d (1 initial + %d full refreshes)", got, 1+fullRefreshes, fullRefreshes)
	}
}

func TestRuntimeMonitorSkipsAllRefreshesWhenRefreshDisallowed(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses a POSIX script")
	}
	root := t.TempDir()
	claude := filepath.Join(root, "claude")
	authTrace := filepath.Join(root, "auth-trace")
	script := `#!/bin/sh
echo called >> "$AUTH_TRACE"
echo '{"loggedIn":true}'
`
	if err := os.WriteFile(claude, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	primeTestExecutable(t, claude, "AUTH_TRACE="+os.DevNull)
	initial := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{
		Type: "claude", Status: "ready", Protocol: "stream-json", Version: "2.1.284", ExecutablePath: claude,
	}}}
	var allowed atomic.Bool
	var fullRefreshes atomic.Int32
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	defer cancel()
	err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial: initial, RefreshInterval: 5 * time.Millisecond, FullRefreshEveryTicks: 2,
		RefreshAllowed: func() bool { return allowed.Load() },
		Discovery: DiscoveryOptions{
			Timeout: 5 * time.Second,
			Environment: map[string]string{
				"HOME": root, "CLAUDE_CONFIG_DIR": root, "ANTHROPIC_API_KEY": "fixture", "AUTH_TRACE": authTrace,
			},
		},
		Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
			fullRefreshes.Add(1)
			return initial, nil
		},
		OnChanged: func(DiscoveryResult) error { return nil },
	})
	if err != nil && !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	if fullRefreshes.Load() != 0 {
		t.Fatalf("full refreshes = %d, want 0 while refresh is disallowed", fullRefreshes.Load())
	}
	if data, readErr := os.ReadFile(authTrace); !errors.Is(readErr, os.ErrNotExist) {
		t.Fatalf("auth probe ran while refresh was disallowed: err=%v data=%q", readErr, data)
	}
}

// A Shape that fills a signed-out Pi's empty catalog with models no probe
// reports, as the Daemon does with local models, must not feed back into the
// authentication refreshes: Pi stays ready while the Shape adds a model, and
// returns to signed out on the next refresh once it stops.
func TestRuntimeMonitorProbesFromTheUnshapedResult(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses a POSIX shell")
	}
	root := t.TempDir()
	piAgentDir := filepath.Join(root, ".pi", "agent")
	if err := os.MkdirAll(piAgentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	piExecutable := filepath.Join(root, "pi")
	script := `#!/bin/sh
if [ "$1" = "--version" ]; then echo '1.2.0'; exit 0; fi
while IFS= read -r line; do
  case "$line" in
  *linger-probe*) echo '{"type":"response","id":"linger-probe","command":"get_state","success":true,"data":{"isStreaming":false}}' ;;
  *linger-state*) echo '{"type":"response","id":"linger-state","command":"get_state","success":true,"data":{"thinkingLevel":"off"}}' ;;
  *linger-models*) echo '{"type":"response","id":"linger-models","command":"get_available_models","success":true,"data":{"models":[]}}' ;;
  esac
done
`
	if err := os.WriteFile(piExecutable, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	primeTestExecutable(t, piExecutable)
	options := DiscoveryOptions{
		ConfiguredPaths: map[string]string{"pi": piExecutable},
		Runtimes:        []string{"pi"},
		Environment:     map[string]string{"HOME": root, "PATH": root, "PI_CODING_AGENT_DIR": piAgentDir},
		Timeout:         10 * time.Second,
	}
	initial, err := Discover(t.Context(), options)
	if err != nil {
		t.Fatal(err)
	}
	if initial.Diagnostics[0].Status != "authentication_required" || len(initial.Diagnostics[0].Models) != 0 {
		t.Fatalf("initial = %+v", initial.Diagnostics[0])
	}
	var library atomic.Bool
	library.Store(true)
	shapeCalls := 0
	shape := func(result DiscoveryResult) DiscoveryResult {
		shapeCalls++
		diagnostics := append([]RuntimeDiagnostic(nil), result.Diagnostics...)
		pi := &diagnostics[0]
		if library.Load() && pi.Status == "authentication_required" && len(pi.Models) == 0 {
			pi.Models = []RuntimeModel{{ID: "localmodels-library/m", AllowedReasoningEffort: []string{}}}
			pi.Status, pi.Error = "ready", nil
		}
		if shapeCalls == 6 {
			// The model left the library.
			library.Store(false)
		}
		return DiscoveryResult{Diagnostics: diagnostics, Installations: InstallationsFromDiagnostics(diagnostics)}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	var published []RuntimeDiagnostic
	err = MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial:               initial,
		Discovery:             options,
		RefreshInterval:       5 * time.Millisecond,
		FullRefreshEveryTicks: 1_000_000,
		Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
			t.Fatal("only authentication refreshes run")
			return DiscoveryResult{}, nil
		},
		Shape: shape,
		OnChanged: func(next DiscoveryResult) error {
			published = append(published, next.Diagnostics[0])
			cancel()
			return nil
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("monitor exited with %v", err)
	}
	if shapeCalls <= 6 {
		t.Fatalf("published before the model left the library: %+v", published)
	}
	if len(published) != 1 || published[0].Status != "authentication_required" || len(published[0].Models) != 0 {
		t.Fatalf("published = %+v", published)
	}
}

// Pi made ready only by a Shape (local models filling its empty catalog) is
// retained across a failed probe just like a natively ready Pi: the retain
// rules decide on what was published and restore the unshaped diagnostic.
func TestRetainRulesFollowThePublishedStatus(t *testing.T) {
	signedOut := RuntimeDiagnostic{Type: "pi", Status: "authentication_required", ExecutablePath: "/pi", Models: []RuntimeModel{},
		Error: &DiagnosticError{Code: "RUNTIME_AUTHENTICATION_REQUIRED"}}
	ready := RuntimeDiagnostic{Type: "pi", Status: "ready", ExecutablePath: "/pi", Models: []RuntimeModel{{ID: "lib/m", AllowedReasoningEffort: []string{}}}}
	failed := RuntimeDiagnostic{Type: "pi", Status: "error", ExecutablePath: "/pi", Models: []RuntimeModel{}, authProbeFailed: true,
		Error: &DiagnosticError{Code: "RUNTIME_DIAGNOSTIC_FAILED"}}
	result := func(diagnostic RuntimeDiagnostic) DiscoveryResult {
		return DiscoveryResult{Diagnostics: []RuntimeDiagnostic{diagnostic}}
	}
	for _, tc := range []struct {
		name               string
		current, published RuntimeDiagnostic
		want               string
	}{
		{"ready only through the Shape", signedOut, ready, "authentication_required"},
		{"natively ready", ready, ready, "ready"},
		{"signed out and published so", signedOut, signedOut, "error"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			busy := retainReadyRuntimesDuringInconclusiveProbes(result(tc.current), result(tc.published), result(failed))
			if got := busy.Diagnostics[0].Status; got != tc.want {
				t.Fatalf("inconclusive probe: status %s, want %s", got, tc.want)
			}
			transient := retainReadyRuntimesDuringTransientFailures(result(tc.current), result(tc.published), result(failed), map[string]int{}, false, nil)
			if got := transient.Diagnostics[0].Status; got != tc.want {
				t.Fatalf("first transient failure: status %s, want %s", got, tc.want)
			}
		})
	}

	t.Run("antigravity_in_place_version_change_bypasses_retention", func(t *testing.T) {
		agyReady := RuntimeDiagnostic{
			Type: "antigravity", Status: "ready", Version: "1.5.16", ExecutablePath: "/agy",
			Models: []RuntimeModel{{ID: "gemini-pro", AllowedReasoningEffort: []string{}}},
		}
		agyErrorNewVer := RuntimeDiagnostic{
			Type: "antigravity", Status: "error", Version: "1.5.17", ExecutablePath: "/agy",
			Models: []RuntimeModel{}, Error: &DiagnosticError{Code: "RUNTIME_DIAGNOSTIC_FAILED"},
		}
		agyIncompatNewVer := RuntimeDiagnostic{
			Type: "antigravity", Status: "incompatible", Version: "1.5.17", ExecutablePath: "/agy",
			Models: []RuntimeModel{}, Error: &DiagnosticError{Code: "RUNTIME_INCOMPATIBLE"},
		}
		agyErrorSameVer := RuntimeDiagnostic{
			Type: "antigravity", Status: "error", Version: "1.5.16", ExecutablePath: "/agy",
			Models: []RuntimeModel{}, Error: &DiagnosticError{Code: "RUNTIME_DIAGNOSTIC_FAILED"},
		}
		agyErrorEmptyVer := RuntimeDiagnostic{
			Type: "antigravity", Status: "error", Version: "", ExecutablePath: "/agy",
			Models: []RuntimeModel{}, Error: &DiagnosticError{Code: "RUNTIME_DIAGNOSTIC_FAILED"},
		}

		// ready (1.5.16) -> error (1.5.17) bypasses retention and clears old models and failure count.
		failures := map[string]int{"antigravity": 1}
		got := retainReadyRuntimesDuringTransientFailures(result(agyReady), result(agyReady), result(agyErrorNewVer), failures, false, nil)
		if got.Diagnostics[0].Status != "error" || got.Diagnostics[0].Version != "1.5.17" || len(got.Diagnostics[0].Models) != 0 || failures["antigravity"] != 0 {
			t.Fatalf("ready -> error (new version): diag=%+v failures=%v", got.Diagnostics[0], failures)
		}

		// ready (1.5.16) -> incompatible (1.5.17) also bypasses retention immediately.
		failures = map[string]int{"antigravity": 1}
		got = retainReadyRuntimesDuringTransientFailures(result(agyReady), result(agyReady), result(agyIncompatNewVer), failures, false, nil)
		if got.Diagnostics[0].Status != "incompatible" || got.Diagnostics[0].Version != "1.5.17" || failures["antigravity"] != 0 {
			t.Fatalf("ready -> incompatible (new version): diag=%+v failures=%v", got.Diagnostics[0], failures)
		}

		// Same-version error retains ready, then a subsequent new-version error bypasses retention immediately.
		failures = map[string]int{}
		retained := retainReadyRuntimesDuringTransientFailures(result(agyReady), result(agyReady), result(agyErrorSameVer), failures, false, nil)
		if retained.Diagnostics[0].Status != "ready" || failures["antigravity"] != 1 {
			t.Fatalf("same-version first error: diag=%+v failures=%v", retained.Diagnostics[0], failures)
		}
		upgraded := retainReadyRuntimesDuringTransientFailures(retained, retained, result(agyErrorNewVer), failures, false, nil)
		if upgraded.Diagnostics[0].Status != "error" || upgraded.Diagnostics[0].Version != "1.5.17" || failures["antigravity"] != 0 {
			t.Fatalf("subsequent new-version error: diag=%+v failures=%v", upgraded.Diagnostics[0], failures)
		}

		// Empty-version error keeps transient retention.
		failures = map[string]int{}
		got = retainReadyRuntimesDuringTransientFailures(result(agyReady), result(agyReady), result(agyErrorEmptyVer), failures, false, nil)
		if got.Diagnostics[0].Status != "ready" || failures["antigravity"] != 1 {
			t.Fatalf("empty-version error: diag=%+v failures=%v", got.Diagnostics[0], failures)
		}

		// Non-Antigravity runtimes keep existing transient retention behavior.
		codexReady := RuntimeDiagnostic{Type: "codex", Status: "ready", Version: "0.171.0", ExecutablePath: "/codex"}
		codexErrNewVer := RuntimeDiagnostic{Type: "codex", Status: "error", Version: "0.172.0", ExecutablePath: "/codex"}
		failures = map[string]int{}
		got = retainReadyRuntimesDuringTransientFailures(result(codexReady), result(codexReady), result(codexErrNewVer), failures, false, nil)
		if got.Diagnostics[0].Status != "ready" || failures["codex"] != 1 {
			t.Fatalf("codex new-version error: diag=%+v failures=%v", got.Diagnostics[0], failures)
		}
	})
}

// The monitor's first comparison is against what the caller published, such
// as the hello, not a fresh Shape of the initial result.
func TestRuntimeMonitorComparesAgainstTheInitialPublishedResult(t *testing.T) {
	initial := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{Type: "codex", Status: "not_installed", Models: []RuntimeModel{}}}}
	hello := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{Type: "codex", Status: "not_installed", Models: []RuntimeModel{{ID: "hello", AllowedReasoningEffort: []string{}}}}}}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	var published []DiscoveryResult
	err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial:               initial,
		InitialPublished:      &hello,
		RefreshInterval:       5 * time.Millisecond,
		FullRefreshEveryTicks: 1,
		Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
			return initial, nil
		},
		OnChanged: func(next DiscoveryResult) error {
			published = append(published, next)
			cancel()
			return nil
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("monitor exited with %v", err)
	}
	// What discovery finds differs from the hello, so it is published.
	if len(published) != 1 || len(published[0].Diagnostics[0].Models) != 0 {
		t.Fatalf("published = %+v", published)
	}
}

func TestRuntimeMonitorWithDefaultDiscoverReusesTerminalEnvironmentCache(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX terminal fixture")
	}
	root := t.TempDir()
	binV1 := filepath.Join(root, "bin-v1")
	binV2 := filepath.Join(root, "bin-v2")
	for _, dir := range []string{binV1, binV2} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	codexScript := `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.171.0"; exit 0; fi
read initialize
echo '{"id":1,"result":{"userAgent":"test"}}'
read initialized
read request
case "$request" in
  *'"method":"model/list"'*) echo '{"id":2,"result":{"data":[{"id":"m1","isDefault":true}],"nextCursor":null}}' ;;
  *) echo '{"id":2,"result":{"account":{"type":"chatgpt"},"requiresOpenaiAuth":true}}' ;;
esac
`
	for _, dir := range []string{binV1, binV2} {
		codex := filepath.Join(dir, "codex")
		if err := os.WriteFile(codex, []byte(codexScript), 0o700); err != nil {
			t.Fatal(err)
		}
		primeTestExecutable(t, codex)
	}

	zshrc := filepath.Join(root, ".zshrc")
	if err := os.WriteFile(zshrc, []byte("# initial\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	shellCount := filepath.Join(root, "shell-count")
	terminalPathFile := filepath.Join(root, "terminal-path")
	if err := os.WriteFile(terminalPathFile, []byte(binV1+":/usr/bin:/bin\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	shell := filepath.Join(root, "shell")
	shellScript := `#!/bin/sh
echo x >> "$SHELL_COUNT"
IFS= read -r tp < "$TERMINAL_PATH_FILE"
export PATH="$tp"
exec /bin/sh -c "$2"
`
	if err := os.WriteFile(shell, []byte(shellScript), 0o700); err != nil {
		t.Fatal(err)
	}
	probeCount := func() int {
		data, err := os.ReadFile(shellCount)
		if err != nil {
			return 0
		}
		return strings.Count(string(data), "x")
	}

	var envMu sync.Mutex
	currentEnv := map[string]string{
		"HOME":               root,
		"SHELL":              shell,
		"PATH":               "/usr/bin:/bin",
		"SHELL_COUNT":        shellCount,
		"TERMINAL_PATH_FILE": terminalPathFile,
	}
	resolveOptions := func() DiscoveryOptions {
		envMu.Lock()
		defer envMu.Unlock()
		return DiscoveryOptions{
			Runtimes:    []string{"codex"},
			Environment: maps.Clone(currentEnv),
			Timeout:     10 * time.Second,
		}
	}

	cache := NewTerminalEnvironmentCache()
	initial, err := cache.Discover(t.Context(), resolveOptions())
	if err != nil || initial.Diagnostics[0].Status != "ready" {
		t.Fatalf("initial Discover: %+v err=%v", initial, err)
	}
	if probeCount() != 1 {
		t.Fatalf("initial probeCount = %d, want 1", probeCount())
	}

	// Update overlay env and fire Refresh channel while monitor runs multiple full ticks.
	// Neither steady ticks, Refresh requests, nor non-PATH overlay env changes may re-run $SHELL.
	overlayCodexHome := filepath.Join(root, "overlay-codex-home")
	if err := os.MkdirAll(overlayCodexHome, 0o700); err != nil {
		t.Fatal(err)
	}
	refresh := make(chan struct{}, 1)
	var resolveCalls atomic.Int32
	resolveLive := func() DiscoveryOptions {
		opts := resolveOptions()
		if resolveCalls.Add(1) >= 2 {
			opts.Environment["CODEX_HOME"] = overlayCodexHome
		}
		return opts
	}

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	var onChangedCount atomic.Int32
	var phase atomic.Int32
	var changedPaths []string

	err = MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial:               initial,
		Discovery:             resolveOptions(),
		ResolveDiscovery:      resolveLive,
		TerminalEnvironment:   cache,
		RefreshInterval:       10 * time.Millisecond,
		FullRefreshEveryTicks: 1,
		Refresh:               refresh,
		FullRefreshAllowed: func() bool {
			switch phase.Load() {
			case 1:
				if count := probeCount(); count != 1 {
					t.Errorf("Refresh wakeup re-ran shell probe: count=%d", count)
					cancel()
					return false
				}
				phase.Store(2)
			case 2:
				if count := probeCount(); count != 1 {
					t.Errorf("steady full tick re-ran shell probe: count=%d", count)
					cancel()
					return false
				}
				phase.Store(3)
				if writeErr := os.WriteFile(terminalPathFile, []byte(binV2+":/usr/bin:/bin\n"), 0o600); writeErr != nil {
					t.Errorf("write terminalPathFile: %v", writeErr)
					cancel()
					return false
				}
				if writeErr := os.WriteFile(zshrc, []byte("# updated\n"), 0o600); writeErr != nil {
					t.Errorf("write zshrc: %v", writeErr)
					cancel()
					return false
				}
				future := time.Now().Add(2 * time.Second)
				if chErr := os.Chtimes(zshrc, future, future); chErr != nil {
					t.Errorf("chtimes zshrc: %v", chErr)
					cancel()
					return false
				}
			}
			return true
		},
		OnChanged: func(next DiscoveryResult) error {
			n := onChangedCount.Add(1)
			changedPaths = append(changedPaths, next.Diagnostics[0].EntryPath)
			if strings.HasPrefix(next.Diagnostics[0].EntryPath, binV2) {
				cancel()
				return nil
			}
			// First OnChanged happens once for the overlay envChanged; probeCount must still be 1.
			if n == 1 {
				if count := probeCount(); count != 1 {
					return fmt.Errorf("overlay change re-ran shell probe: count=%d", count)
				}
				select {
				case refresh <- struct{}{}:
				default:
				}
				phase.Store(1)
				return nil
			}
			return fmt.Errorf("unexpected OnChanged #%d with path %q", n, next.Diagnostics[0].EntryPath)
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("monitor exited with %v", err)
	}
	if probeCount() != 2 {
		t.Fatalf("total shell probes = %d, want 2 (1 initial + 1 .zshrc change)", probeCount())
	}
	if len(changedPaths) == 0 || changedPaths[len(changedPaths)-1] != filepath.Join(binV2, "codex") {
		t.Fatalf("changedPaths = %v, want last entry under %s", changedPaths, binV2)
	}
}

func TestRuntimeMonitorCreatesInternalTerminalCacheWhenNil(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX terminal fixture")
	}
	root := t.TempDir()
	prevSystemRoot := macApplicationSystemRoot
	macApplicationSystemRoot = root
	t.Cleanup(func() { macApplicationSystemRoot = prevSystemRoot })
	binDir := filepath.Join(root, "term-bin")
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatal(err)
	}
	codex := filepath.Join(binDir, "codex")
	codexScript := `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.171.0"; exit 0; fi
read initialize
echo '{"id":1,"result":{"userAgent":"test"}}'
read initialized
read request
case "$request" in
  *'"method":"model/list"'*) echo '{"id":2,"result":{"data":[{"id":"m1","isDefault":true}],"nextCursor":null}}' ;;
  *) echo '{"id":2,"result":{"account":{"type":"chatgpt"},"requiresOpenaiAuth":true}}' ;;
esac
`
	if err := os.WriteFile(codex, []byte(codexScript), 0o700); err != nil {
		t.Fatal(err)
	}
	primeTestExecutable(t, codex)

	shellCount := filepath.Join(root, "shell-count")
	shell := filepath.Join(root, "shell")
	shellScript := `#!/bin/sh
echo x >> "$SHELL_COUNT"
export PATH="$TERM_BIN:/usr/bin:/bin"
exec /bin/sh -c "$2"
`
	if err := os.WriteFile(shell, []byte(shellScript), 0o700); err != nil {
		t.Fatal(err)
	}
	primeTestExecutable(t, shell, "SHELL_COUNT="+os.DevNull)
	options := DiscoveryOptions{
		Runtimes: []string{"codex"},
		Environment: map[string]string{
			"HOME":        root,
			"SHELL":       shell,
			"PATH":        "/usr/bin:/bin",
			"TERM_BIN":    binDir,
			"SHELL_COUNT": shellCount,
		},
		Timeout: 10 * time.Second,
	}
	initial := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{
		Type: "codex", Status: "not_installed", Protocol: "app-server", Models: []RuntimeModel{},
	}}}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	var changes atomic.Int32
	var ticks atomic.Int32
	err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial:   initial,
		Discovery: options,
		RefreshAllowed: func() bool {
			if changes.Load() >= 1 && ticks.Add(1) >= 4 {
				cancel()
				return false
			}
			return true
		},
		RefreshInterval:       5 * time.Millisecond,
		FullRefreshEveryTicks: 1,
		OnChanged: func(next DiscoveryResult) error {
			changes.Add(1)
			return nil
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("monitor exited with %v, want context.Canceled", err)
	}
	data, err := os.ReadFile(shellCount)
	if err != nil {
		t.Fatal(err)
	}
	if count := strings.Count(string(data), "x"); count != 1 {
		t.Fatalf("internal TerminalEnvironmentCache probed shell %d times, want 1", count)
	}
	if changes.Load() != 1 {
		t.Fatalf("OnChanged called %d times, want 1", changes.Load())
	}
}

func TestRuntimeMonitorForceRecapturesTerminalEnvOnExecutableReplacement(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX terminal fixture")
	}
	root := t.TempDir()
	prevSystemRoot := macApplicationSystemRoot
	macApplicationSystemRoot = root
	t.Cleanup(func() { macApplicationSystemRoot = prevSystemRoot })
	binDir := filepath.Join(root, "term-bin")
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatal(err)
	}
	makeCodex := func(path, version string) {
		script := fmt.Sprintf(`#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli %s"; exit 0; fi
read initialize
echo '{"id":1,"result":{"userAgent":"test"}}'
read initialized
read request
case "$request" in
  *'"method":"model/list"'*) echo '{"id":2,"result":{"data":[{"id":"m1","isDefault":true}],"nextCursor":null}}' ;;
  *) echo '{"id":2,"result":{"account":{"type":"chatgpt"},"requiresOpenaiAuth":true}}' ;;
esac
`, version)
		if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		primeTestExecutable(t, path)
	}
	codexV1 := filepath.Join(root, "codex-0.171.0")
	codexV2 := filepath.Join(root, "codex-0.172.0")
	makeCodex(codexV1, "0.171.0")
	makeCodex(codexV2, "0.172.0")

	entry := filepath.Join(binDir, "codex")
	if err := os.Symlink(codexV1, entry); err != nil {
		t.Fatal(err)
	}

	shellCount := filepath.Join(root, "shell-count")
	shell := filepath.Join(root, "shell")
	shellScript := `#!/bin/sh
echo x >> "$SHELL_COUNT"
export PATH="$TERM_BIN:/usr/bin:/bin"
exec /bin/sh -c "$2"
`
	if err := os.WriteFile(shell, []byte(shellScript), 0o700); err != nil {
		t.Fatal(err)
	}
	primeTestExecutable(t, shell, "SHELL_COUNT="+os.DevNull)

	options := DiscoveryOptions{
		Runtimes: []string{"codex"},
		Environment: map[string]string{
			"HOME":        root,
			"SHELL":       shell,
			"PATH":        "/usr/bin:/bin",
			"TERM_BIN":    binDir,
			"SHELL_COUNT": shellCount,
		},
		Timeout: 10 * time.Second,
	}
	probeCount := func() int {
		data, err := os.ReadFile(shellCount)
		if err != nil {
			return 0
		}
		return strings.Count(string(data), "x")
	}

	cache := NewTerminalEnvironmentCache()
	initial, err := cache.Discover(t.Context(), options)
	if err != nil || initial.Diagnostics[0].Version != "codex-cli 0.171.0" {
		t.Fatalf("initial Discover: %+v err=%v", initial, err)
	}
	if probeCount() != 1 {
		t.Fatalf("initial probeCount = %d, want 1", probeCount())
	}

	// Replace the entry symlink target without editing any watched shell startup file.
	if err := os.Remove(entry); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(codexV2, entry); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	var updated DiscoveryResult
	err = MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial:               initial,
		Discovery:             options,
		TerminalEnvironment:   cache,
		RefreshInterval:       5 * time.Millisecond,
		FullRefreshEveryTicks: 100,
		OnChanged: func(next DiscoveryResult) error {
			updated = next
			cancel()
			return nil
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("monitor exited with %v, want context.Canceled", err)
	}
	if probeCount() != 2 {
		t.Fatalf("probeCount = %d, want 2 (forceCapture on executable change)", probeCount())
	}
	if updated.Diagnostics[0].Version != "codex-cli 0.172.0" {
		t.Fatalf("updated diagnostic = %+v, want codex-cli 0.172.0", updated.Diagnostics[0])
	}
}

func TestRuntimeMonitorChangedInstallationsReusesTerminalEnvironmentCache(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX terminal fixture")
	}
	root := t.TempDir()
	prevSystemRoot := macApplicationSystemRoot
	macApplicationSystemRoot = root
	t.Cleanup(func() { macApplicationSystemRoot = prevSystemRoot })
	binDir := filepath.Join(root, "term-bin")
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatal(err)
	}
	codexScript := `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.171.0"; exit 0; fi
read initialize
echo '{"id":1,"result":{"userAgent":"test"}}'
read initialized
read request
case "$request" in
  *'"method":"model/list"'*) echo '{"id":2,"result":{"data":[{"id":"m1","isDefault":true}],"nextCursor":null}}' ;;
  *) echo '{"id":2,"result":{"account":{"type":"chatgpt"},"requiresOpenaiAuth":true}}' ;;
esac
`
	stagedCodex := filepath.Join(root, "codex-staged")
	if err := os.WriteFile(stagedCodex, []byte(codexScript), 0o700); err != nil {
		t.Fatal(err)
	}
	primeTestExecutable(t, stagedCodex)
	codex := filepath.Join(binDir, "codex")

	shellCount := filepath.Join(root, "shell-count")
	shell := filepath.Join(root, "shell")
	shellScript := `#!/bin/sh
echo x >> "$SHELL_COUNT"
export PATH="$TERM_BIN:/usr/bin:/bin"
exec /bin/sh -c "$2"
`
	if err := os.WriteFile(shell, []byte(shellScript), 0o700); err != nil {
		t.Fatal(err)
	}
	primeTestExecutable(t, shell, "SHELL_COUNT="+os.DevNull)
	probeCount := func() int {
		data, err := os.ReadFile(shellCount)
		if err != nil {
			return 0
		}
		return strings.Count(string(data), "x")
	}

	options := DiscoveryOptions{
		Runtimes: []string{"codex"},
		Environment: map[string]string{
			"HOME":        root,
			"SHELL":       shell,
			"PATH":        "/usr/bin:/bin",
			"TERM_BIN":    binDir,
			"SHELL_COUNT": shellCount,
		},
		Timeout: 10 * time.Second,
	}
	cache := NewTerminalEnvironmentCache()
	resolvedEnv := cache.Resolve(t.Context(), options.Environment, false)
	if !strings.HasPrefix(resolvedEnv["PATH"], binDir+":") {
		t.Fatalf("resolved PATH = %q, want %s prefix", resolvedEnv["PATH"], binDir)
	}
	if probeCount() != 1 {
		t.Fatalf("initial probeCount = %d, want 1", probeCount())
	}

	initial := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{
		Type:       "codex",
		Status:     "not_installed",
		Protocol:   "app-server",
		Models:     []RuntimeModel{},
		searchPath: binDir,
	}}}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	var ticks atomic.Int32
	var published DiscoveryResult
	err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial:               initial,
		Discovery:             options,
		TerminalEnvironment:   cache,
		RefreshInterval:       5 * time.Millisecond,
		FullRefreshEveryTicks: 100,
		FullRefreshAllowed:    func() bool { return false },
		RefreshAllowed: func() bool {
			if ticks.Add(1) == 2 {
				if renameErr := os.Rename(stagedCodex, codex); renameErr != nil {
					t.Errorf("install codex: %v", renameErr)
					cancel()
					return false
				}
			}
			return true
		},
		OnChanged: func(next DiscoveryResult) error {
			published = next
			cancel()
			return nil
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("monitor exited with %v, want context.Canceled", err)
	}
	if probeCount() != 1 {
		t.Fatalf("probeCount = %d, want 1 (targeted rediscovery reused TerminalEnvironmentCache)", probeCount())
	}
	if len(published.Diagnostics) != 1 || published.Diagnostics[0].Status != "ready" ||
		published.Diagnostics[0].EntryPath != codex ||
		published.Diagnostics[0].ExecutionPath != resolvedEnv["PATH"] {
		t.Fatalf("published diagnostics = %+v, want ready codex at %s with PATH %q", published.Diagnostics, codex, resolvedEnv["PATH"])
	}
}

func TestChangedInstallationsRespectsBundledPaths(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	root := t.TempDir()
	emptyPath := filepath.Join(root, "empty")
	bundledBin := filepath.Join(root, "bundled")
	for _, dir := range []string{emptyPath, bundledBin} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	bundledPi := filepath.Join(bundledBin, "pi")
	missing := RuntimeDiagnostic{Type: "pi", Status: "not_installed", searchPath: emptyPath}
	options := DiscoveryOptions{
		BundledPaths: map[string]string{"pi": bundledPi},
		Environment:  map[string]string{"HOME": filepath.Join(root, "home")},
	}
	if changed := changedInstallations(t.Context(), []RuntimeDiagnostic{missing}, options, nil); len(changed) != 0 {
		t.Fatalf("changed = %v before bundled pi exists", changed)
	}
	if err := os.WriteFile(bundledPi, []byte("#!/bin/sh\necho 1.5.2\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if changed := changedInstallations(t.Context(), []RuntimeDiagnostic{missing}, options, nil); !reflect.DeepEqual(changed, []string{"pi"}) {
		t.Fatalf("changed = %v after bundled pi appears, want [pi]", changed)
	}
}

func TestChangedInstallationsRespectsManagedPaths(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	root := t.TempDir()
	emptyPath := filepath.Join(root, "empty")
	managedBin := filepath.Join(root, "managed")
	for _, dir := range []string{emptyPath, managedBin} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	managedPi := filepath.Join(managedBin, "pi")
	missing := RuntimeDiagnostic{Type: "pi", Status: "not_installed", searchPath: emptyPath}
	options := DiscoveryOptions{
		ManagedPaths: map[string]string{"pi": managedPi},
		Environment:  map[string]string{"HOME": filepath.Join(root, "home")},
	}
	if changed := changedInstallations(t.Context(), []RuntimeDiagnostic{missing}, options, nil); len(changed) != 0 {
		t.Fatalf("changed = %v before managed pi exists", changed)
	}
	if err := os.WriteFile(managedPi, []byte("#!/bin/sh\necho 1.7.0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if changed := changedInstallations(t.Context(), []RuntimeDiagnostic{missing}, options, nil); !reflect.DeepEqual(changed, []string{"pi"}) {
		t.Fatalf("changed = %v after managed pi appears, want [pi]", changed)
	}
}

func TestChangedInstallationsDetectsFallbackAppearingBehindIncompatibleShim(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts and symlinks")
	}
	root := t.TempDir()
	home := filepath.Join(root, "home")
	shimDir := filepath.Join(root, "shims")
	fallbackDir := filepath.Join(root, "fallback")
	for _, dir := range []string{home, fallbackDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	managedShim := filepath.Join(shimDir, "pi")
	fallbackPi := filepath.Join(fallbackDir, "pi")
	writeMiseShimPi(t, managedShim, filepath.Join(root, "mise", "bin", "mise"))

	options := DiscoveryOptions{
		Runtimes:     []string{"pi"},
		ManagedPaths: map[string]string{"pi": managedShim},
		BundledPaths: map[string]string{"pi": fallbackPi},
		Environment:  map[string]string{"PATH": "/usr/bin:/bin", "HOME": home},
		Timeout:      5 * time.Second,
	}
	initial, err := Discover(t.Context(), options)
	if err != nil {
		t.Fatal(err)
	}
	if len(initial.Diagnostics) != 1 || initial.Diagnostics[0].Status != "incompatible" {
		t.Fatalf("initial diagnostic = %+v, want incompatible", initial.Diagnostics)
	}
	if changed := changedInstallations(t.Context(), initial.Diagnostics, options, nil); len(changed) != 0 {
		t.Fatalf("changed = %v before fallback candidate exists", changed)
	}

	writeFakePiScript(t, fallbackPi, "1.5.2")
	if changed := changedInstallations(t.Context(), initial.Diagnostics, options, nil); !reflect.DeepEqual(changed, []string{"pi"}) {
		t.Fatalf("changed = %v after fallback pi appears behind shim, want [pi]", changed)
	}
}

// A usable selection is watched only through its own executable; changes to
// candidates behind it never start a rediscovery. Without one, any candidate
// may become the first usable one.
func TestRuntimeWatchIgnoresCandidatesBehindTheSelectedOne(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses POSIX scripts and symlinks")
	}
	rewrite := func(t *testing.T, target string) {
		t.Helper()
		writeFakePiScript(t, target, "1.5.20")
	}
	changed := func(t *testing.T, diagnostics []RuntimeDiagnostic, options DiscoveryOptions) []string {
		t.Helper()
		return changedInstallations(t.Context(), diagnostics, options, nil)
	}
	unchanged := func(t *testing.T, diagnostics []RuntimeDiagnostic, options DiscoveryOptions, after string) {
		t.Helper()
		if got := changed(t, diagnostics, options); len(got) != 0 {
			t.Fatalf("changed = %v after %s", got, after)
		}
		if runtimeExecutablesChanged(diagnostics) {
			t.Fatalf("selected executable reported changed after %s", after)
		}
	}

	t.Run("first candidate selected", func(t *testing.T) {
		root := t.TempDir()
		home := filepath.Join(root, "home")
		if err := os.MkdirAll(home, 0o700); err != nil {
			t.Fatal(err)
		}
		configuredPi := filepath.Join(root, "configured", "pi")
		writeFakePiScript(t, configuredPi, "1.5.2")
		managedPi := filepath.Join(root, "managed", "pi")
		bundledPi := filepath.Join(root, "bundled", "pi")
		writeFakePiScript(t, bundledPi, "1.5.2")
		options := DiscoveryOptions{
			Runtimes:        []string{"pi"},
			ConfiguredPaths: map[string]string{"pi": configuredPi},
			ManagedPaths:    map[string]string{"pi": managedPi},
			BundledPaths:    map[string]string{"pi": bundledPi},
			Environment:     map[string]string{"PATH": "/usr/bin:/bin", "HOME": home},
			Timeout:         5 * time.Second,
		}
		initial, err := Discover(t.Context(), options)
		if err != nil {
			t.Fatal(err)
		}
		if d := initial.Diagnostics[0]; d.Status != "ready" || d.EntryPath != configuredPi || len(d.candidatePaths) != 2 {
			t.Fatalf("initial diagnostic = %+v, want ready configured pi with two candidates", d)
		}
		rewrite(t, bundledPi)
		unchanged(t, initial.Diagnostics, options, "a lower-priority candidate changed")
		writeFakePiScript(t, managedPi, "1.6.0")
		unchanged(t, initial.Diagnostics, options, "a lower-priority candidate appeared")
		if err := os.Remove(configuredPi); err != nil {
			t.Fatal(err)
		}
		if !runtimeExecutablesChanged(initial.Diagnostics) {
			t.Fatal("removing the selected executable was not noticed")
		}
	})

	t.Run("fallback behind an incompatible shim selected", func(t *testing.T) {
		root := t.TempDir()
		home := filepath.Join(root, "home")
		if err := os.MkdirAll(home, 0o700); err != nil {
			t.Fatal(err)
		}
		shimPi := filepath.Join(root, "shims", "pi")
		writeMiseShimPi(t, shimPi, filepath.Join(root, "mise", "bin", "mise"))
		fallbackPi := filepath.Join(root, "fallback", "pi")
		writeFakePiScript(t, fallbackPi, "1.5.2")
		bundledPi := filepath.Join(root, "bundled", "pi")
		writeFakePiScript(t, bundledPi, "1.5.2")
		options := DiscoveryOptions{
			Runtimes:        []string{"pi"},
			ConfiguredPaths: map[string]string{"pi": shimPi},
			ManagedPaths:    map[string]string{"pi": fallbackPi},
			BundledPaths:    map[string]string{"pi": bundledPi},
			Environment:     map[string]string{"PATH": "/usr/bin:/bin", "HOME": home},
			Timeout:         5 * time.Second,
		}
		initial, err := Discover(t.Context(), options)
		if err != nil {
			t.Fatal(err)
		}
		if d := initial.Diagnostics[0]; d.Status != "ready" || d.EntryPath != fallbackPi || len(d.candidatePaths) != 3 {
			t.Fatalf("initial diagnostic = %+v, want ready fallback pi with three candidates", d)
		}
		rewrite(t, bundledPi)
		unchanged(t, initial.Diagnostics, options, "a candidate behind the fallback changed")
		if err := os.Remove(fallbackPi); err != nil {
			t.Fatal(err)
		}
		if !runtimeExecutablesChanged(initial.Diagnostics) {
			t.Fatal("removing the selected fallback was not noticed")
		}
	})

	t.Run("no usable candidate", func(t *testing.T) {
		root := t.TempDir()
		home := filepath.Join(root, "home")
		if err := os.MkdirAll(home, 0o700); err != nil {
			t.Fatal(err)
		}
		shimPi := filepath.Join(root, "shims", "pi")
		writeMiseShimPi(t, shimPi, filepath.Join(root, "mise", "bin", "mise"))
		oldBundled := filepath.Join(root, "bundled", "pi")
		writeFakePiScript(t, oldBundled, "0.5.0")
		options := DiscoveryOptions{
			Runtimes:     []string{"pi"},
			ManagedPaths: map[string]string{"pi": shimPi},
			BundledPaths: map[string]string{"pi": oldBundled},
			Environment:  map[string]string{"PATH": "/usr/bin:/bin", "HOME": home},
			Timeout:      5 * time.Second,
		}
		initial, err := Discover(t.Context(), options)
		if err != nil {
			t.Fatal(err)
		}
		if d := initial.Diagnostics[0]; d.Status != "incompatible" {
			t.Fatalf("initial diagnostic = %+v, want incompatible", d)
		}
		// Any candidate, however low its priority, may become the usable one.
		writeFakePiScript(t, oldBundled, "1.5.2")
		if got := changed(t, initial.Diagnostics, options); !reflect.DeepEqual(got, []string{"pi"}) {
			t.Fatalf("changed = %v after the last candidate changed, want [pi]", got)
		}
	})
}

func TestRuntimeMonitorBackfillsDeferredRuntimesImmediately(t *testing.T) {
	if got, want := AllRuntimeTypes(), []string{"codex", "claude", "pi", "antigravity"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("AllRuntimeTypes() = %v, want %v", got, want)
	}
	initialPi := RuntimeDiagnostic{
		Type:           "pi",
		Status:         "ready",
		Protocol:       "rpc",
		Preferred:      true,
		ExecutablePath: "/bin/pi",
		Models:         []RuntimeModel{{ID: "fixture/pi", Label: "Pi", AllowedReasoningEffort: []string{}}},
	}
	initial := DiscoveryResult{
		Diagnostics:   []RuntimeDiagnostic{initialPi},
		Installations: InstallationsFromDiagnostics([]RuntimeDiagnostic{initialPi}),
	}

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()

	started := time.Now()
	var discoverCalls atomic.Int32
	var seenRuntimes []string
	var published DiscoveryResult

	err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial:               initial,
		BackfillRuntimes:      []string{"codex", "claude", "antigravity"},
		Discovery:             DiscoveryOptions{PreferredRuntime: "pi"},
		RefreshInterval:       10 * time.Second,
		FullRefreshEveryTicks: 4,
		Discover: func(_ context.Context, opts DiscoveryOptions) (DiscoveryResult, error) {
			discoverCalls.Add(1)
			seenRuntimes = append([]string(nil), opts.Runtimes...)
			// Return deferred runtimes out of canonical order to verify MergeRuntimeDiagnostics sorts them.
			found := []RuntimeDiagnostic{
				{Type: "antigravity", Status: "not_installed", Protocol: "acp", Models: []RuntimeModel{}},
				{Type: "claude", Status: "authentication_required", Protocol: "stream-json", ExecutablePath: "/bin/claude", Models: []RuntimeModel{}},
				{Type: "codex", Status: "ready", Protocol: "app-server", ExecutablePath: "/bin/codex", Models: []RuntimeModel{}},
			}
			return DiscoveryResult{Diagnostics: found, Installations: InstallationsFromDiagnostics(found)}, nil
		},
		OnChanged: func(next DiscoveryResult) error {
			published = next
			cancel()
			return nil
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics exited with %v, want context.Canceled", err)
	}
	if elapsed := time.Since(started); elapsed >= 2*time.Second {
		t.Fatalf("backfill waited %v instead of running immediately before RefreshInterval", elapsed)
	}
	if discoverCalls.Load() != 1 {
		t.Fatalf("discoverCalls = %d, want 1", discoverCalls.Load())
	}
	if want := []string{"codex", "claude", "antigravity"}; !reflect.DeepEqual(seenRuntimes, want) {
		t.Fatalf("backfill discover runtimes = %v, want %v", seenRuntimes, want)
	}
	gotTypes := make([]string, len(published.Diagnostics))
	for i, d := range published.Diagnostics {
		gotTypes[i] = d.Type
	}
	if want := []string{"codex", "claude", "pi", "antigravity"}; !reflect.DeepEqual(gotTypes, want) {
		t.Fatalf("merged diagnostic order = %v, want %v", gotTypes, want)
	}
	if !published.Diagnostics[2].Preferred || published.Diagnostics[2].ExecutablePath != "/bin/pi" {
		t.Fatalf("initial preferred pi diagnostic was lost: %+v", published.Diagnostics[2])
	}
	for _, kind := range []string{"codex", "claude", "pi"} {
		if _, ok := published.Installations[kind]; !ok {
			t.Fatalf("merged installations missing %q: %+v", kind, published.Installations)
		}
	}
	if _, ok := published.Installations["antigravity"]; ok {
		t.Fatalf("not_installed antigravity unexpectedly in installations: %+v", published.Installations)
	}
}

func TestRuntimeMonitorRecoversFromBackfillErrorOnNextTick(t *testing.T) {
	initialPi := RuntimeDiagnostic{
		Type:           "pi",
		Status:         "ready",
		Protocol:       "rpc",
		Preferred:      true,
		ExecutablePath: "/bin/pi",
		Models:         []RuntimeModel{},
	}
	initial := DiscoveryResult{
		Diagnostics:   []RuntimeDiagnostic{initialPi},
		Installations: InstallationsFromDiagnostics([]RuntimeDiagnostic{initialPi}),
	}

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()

	backfillErr := errors.New("backfill discovery failed")
	var recordedErrors []error
	var discoverRuntimes [][]string
	var published DiscoveryResult

	err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial:               initial,
		BackfillRuntimes:      []string{"codex", "claude", "antigravity"},
		Discovery:             DiscoveryOptions{PreferredRuntime: "pi"},
		RefreshInterval:       10 * time.Millisecond,
		FullRefreshEveryTicks: 100,
		Discover: func(_ context.Context, opts DiscoveryOptions) (DiscoveryResult, error) {
			discoverRuntimes = append(discoverRuntimes, append([]string(nil), opts.Runtimes...))
			if len(discoverRuntimes) == 1 {
				return DiscoveryResult{}, backfillErr
			}
			full := []RuntimeDiagnostic{
				{Type: "codex", Status: "ready", Protocol: "app-server", ExecutablePath: "/bin/codex", Models: []RuntimeModel{}},
				{Type: "claude", Status: "not_installed", Protocol: "stream-json", Models: []RuntimeModel{}},
				initialPi,
				{Type: "antigravity", Status: "not_installed", Protocol: "acp", Models: []RuntimeModel{}},
			}
			return DiscoveryResult{Diagnostics: full, Installations: InstallationsFromDiagnostics(full)}, nil
		},
		OnError: func(err error) {
			recordedErrors = append(recordedErrors, err)
		},
		OnChanged: func(next DiscoveryResult) error {
			published = next
			cancel()
			return nil
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics exited with %v, want context.Canceled", err)
	}
	if len(recordedErrors) != 1 || !errors.Is(recordedErrors[0], backfillErr) {
		t.Fatalf("recordedErrors = %v, want [%v]", recordedErrors, backfillErr)
	}
	if len(discoverRuntimes) != 2 {
		t.Fatalf("discover calls = %v, want 2 (backfill then full recovery)", discoverRuntimes)
	}
	if want := []string{"codex", "claude", "antigravity"}; !reflect.DeepEqual(discoverRuntimes[0], want) {
		t.Fatalf("first discover runtimes = %v, want %v", discoverRuntimes[0], want)
	}
	if len(discoverRuntimes[1]) != 0 {
		t.Fatalf("recovery discover runtimes = %v, want empty (full discovery)", discoverRuntimes[1])
	}
	if len(published.Diagnostics) != 4 || published.Diagnostics[0].Type != "codex" || published.Diagnostics[2].Type != "pi" {
		t.Fatalf("recovered diagnostics = %+v", published.Diagnostics)
	}
}

func TestRuntimeMonitorDebouncesTransientNotInstalledForReadyRuntime(t *testing.T) {
	// Simulate a CLI executable that existed when initial ready state was probed,
	// then briefly disappears (e.g. during self-update) and comes back, vs staying
	// gone across two consecutive probes.
	missingPath := filepath.Join(t.TempDir(), "codex")
	ready := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{
		Type: "codex", Status: "ready", Protocol: "app-server",
		EntryPath: missingPath, ExecutablePath: missingPath,
		Models: []RuntimeModel{{ID: "gpt-5", Label: "GPT-5", AllowedReasoningEffort: []string{}}},
	}}}
	notInstalled := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{
		Type: "codex", Status: "not_installed", Protocol: "app-server",
		Models: []RuntimeModel{},
		Error:  &DiagnosticError{Code: "RUNTIME_NOT_INSTALLED", Message: "Runtime executable not found"},
	}}}

	t.Run("single or double transient not_installed retains ready", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		calls := 0
		var statuses []string
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial: ready, RefreshInterval: 5 * time.Millisecond, FullRefreshEveryTicks: 1,
			Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
				calls++
				if calls == 1 || calls == 2 {
					return notInstalled, nil
				}
				if calls == 3 {
					return ready, nil
				}
				// A second burst of misses below threshold after recovery must also be debounced.
				if calls == 4 || calls == 5 {
					return notInstalled, nil
				}
				cancel()
				return ready, nil
			},
			OnChanged: func(result DiscoveryResult) error {
				statuses = append(statuses, result.Diagnostics[0].Status)
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
		if len(statuses) != 0 {
			t.Fatalf("published statuses = %v, want none below transient failure threshold", statuses)
		}
	})

	t.Run("consecutive not_installed probes at threshold publish not_installed", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		calls := 0
		var statuses []string
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial: ready, RefreshInterval: 5 * time.Millisecond, FullRefreshEveryTicks: 1,
			Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
				calls++
				return notInstalled, nil
			},
			OnChanged: func(result DiscoveryResult) error {
				statuses = append(statuses, result.Diagnostics[0].Status)
				cancel()
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
		if calls != transientRuntimeFailureThreshold {
			t.Fatalf("discover calls = %d, want %d", calls, transientRuntimeFailureThreshold)
		}
		if !reflect.DeepEqual(statuses, []string{"not_installed"}) {
			t.Fatalf("published statuses = %v, want [not_installed]", statuses)
		}
	})
}

func TestRuntimeMonitorAntigravityEmptyCatalogFlappingAndHysteresis(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	home := filepath.Join(root, "home")
	tempBase := filepath.Join(root, "state", "operation-tmp")
	modeFile := filepath.Join(root, "agy-mode")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	setMode := func(mode string) {
		t.Helper()
		if err := os.WriteFile(modeFile, []byte(mode+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	env := map[string]string{
		"HOME":                     home,
		"PATH":                     filepath.Dir(executable),
		testAgyProtocolHelperEnv:   filepath.Join(root, "meta.json"),
		testAgyProtocolModeFileEnv: modeFile,
	}
	options := DiscoveryOptions{
		ConfiguredPaths: map[string]string{"antigravity": executable},
		Runtimes:        []string{"antigravity"},
		TempBase:        tempBase,
		Environment:     env,
		Timeout:         5 * time.Second,
	}

	setMode("ready")
	initial, err := Discover(t.Context(), options)
	if err != nil || len(initial.Diagnostics) != 1 || initial.Diagnostics[0].Status != "ready" || len(initial.Diagnostics[0].Models) != 1 {
		t.Fatalf("initial discovery = %+v err=%v", initial, err)
	}

	t.Run("transient empty catalog flapping retains ready and cached models", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		var ticks atomic.Int32
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial: initial, Discovery: options, RefreshInterval: 10 * time.Millisecond, FullRefreshEveryTicks: 4,
			RefreshAllowed: func() bool {
				switch ticks.Add(1) {
				case 1, 2:
					setMode("empty-catalog")
				case 3:
					setMode("ready")
				case 4:
					// Full discovery tick also sees a transient empty catalog.
					setMode("empty-catalog")
				case 5:
					setMode("ready")
				default:
					cancel()
					return false
				}
				return true
			},
			OnChanged: func(next DiscoveryResult) error {
				t.Fatalf("unexpected OnChanged during transient empty-catalog flapping: %+v", next.Diagnostics)
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
	})

	t.Run("sustained empty catalog while busy retains ready", func(t *testing.T) {
		setMode("empty-catalog")
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		var ticks atomic.Int32
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial: initial, Discovery: options, RefreshInterval: 10 * time.Millisecond, FullRefreshEveryTicks: 100,
			FullRefreshAllowed: func() bool { return false },
			RuntimeBusy:        func() bool { return true },
			RefreshAllowed: func() bool {
				if ticks.Add(1) > 4 {
					cancel()
					return false
				}
				return true
			},
			OnChanged: func(next DiscoveryResult) error {
				t.Fatalf("unexpected OnChanged while runtime busy: %+v", next.Diagnostics)
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
	})

	t.Run("sustained empty catalog downgrades to error with cached models and recovers", func(t *testing.T) {
		setMode("empty-catalog")
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		var ticks atomic.Int32
		type snapshot struct {
			status string
			models int
		}
		var published []snapshot
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial: initial, Discovery: options, RefreshInterval: 10 * time.Millisecond, FullRefreshEveryTicks: 4,
			FullRefreshAllowed: func() bool { return false },
			RefreshAllowed: func() bool {
				if ticks.Add(1) >= 4 {
					setMode("ready")
				}
				return true
			},
			OnChanged: func(next DiscoveryResult) error {
				d := next.Diagnostics[0]
				if d.Status == "ready" && len(d.Models) == 0 {
					t.Fatalf("published ready with 0 models: %+v", d)
				}
				published = append(published, snapshot{status: d.Status, models: len(d.Models)})
				if len(published) == 2 {
					cancel()
				}
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
		want := []snapshot{{status: "error", models: 1}, {status: "ready", models: 1}}
		if !reflect.DeepEqual(published, want) {
			t.Fatalf("published transitions = %+v, want %+v", published, want)
		}
	})
}

func TestRuntimeMonitorUnifiedFailureCounterAndCachedModelsAcrossRefreshes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses a POSIX script")
	}
	root := t.TempDir()
	codex := filepath.Join(root, "codex")
	modeFile := filepath.Join(root, "codex-mode")
	script := `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.172.0"; exit 0; fi
mode="ready"
if [ -f "$MODE_FILE" ]; then read mode < "$MODE_FILE"; fi
read initialize
echo '{"id":1,"result":{"userAgent":"test"}}'
if read initialized && read request; then
  case "$request" in
    *'"method":"model/list"'*)
      echo '{"id":2,"result":{"data":[{"id":"gpt-5","isDefault":true},{"id":"gpt-5-mini"}],"nextCursor":null}}'
      exit 0 ;;
  esac
  if [ "$mode" = "error" ]; then exit 2; fi
  echo '{"id":2,"result":{"account":{"type":"chatgpt"},"requiresOpenaiAuth":true}}'
fi
`
	if err := os.WriteFile(codex, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	primeTestExecutable(t, codex, "MODE_FILE="+modeFile)
	setMode := func(mode string) {
		t.Helper()
		if err := os.WriteFile(modeFile, []byte(mode+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	setMode("ready")
	options := DiscoveryOptions{
		ConfiguredPaths: map[string]string{"codex": codex},
		Runtimes:        []string{"codex"},
		Environment:     map[string]string{"HOME": root, "PATH": root, "MODE_FILE": modeFile},
		Timeout:         5 * time.Second,
	}
	initial, err := Discover(t.Context(), options)
	if err != nil || initial.Diagnostics[0].Status != "ready" || len(initial.Diagnostics[0].Models) != 2 {
		t.Fatalf("initial discovery = %+v err=%v", initial, err)
	}

	t.Run("healthy auth refresh clears full-refresh failure count", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		var ticks atomic.Int32
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial: initial, Discovery: options, RefreshInterval: 10 * time.Millisecond, FullRefreshEveryTicks: 2,
			RefreshAllowed: func() bool {
				switch ticks.Add(1) {
				case 1: // auth tick: healthy
					setMode("ready")
				case 2: // full tick: failure #1 (retained)
					setMode("error")
				case 3: // auth tick: healthy -> must reset unified counter
					setMode("ready")
				case 4: // full tick: failure #1 again (would be #2 if counters were separate)
					setMode("error")
				case 5: // auth tick: healthy -> must reset unified counter
					setMode("ready")
				case 6: // full tick: failure #1 again (would hit threshold 3 and trigger OnChanged if counters were separate)
					setMode("error")
				case 7: // auth tick: healthy
					setMode("ready")
				default:
					cancel()
					return false
				}
				return true
			},
			OnChanged: func(next DiscoveryResult) error {
				t.Fatalf("unexpected OnChanged after healthy auth refresh reset failure counter: %+v", next.Diagnostics)
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
	})

	t.Run("full refresh timeout preserves cached models and auth recovery restores them", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		var ticks atomic.Int32
		var fullAllowed atomic.Bool
		fullAllowed.Store(true)
		type snapshot struct {
			status string
			models int
		}
		var published []snapshot
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial: initial, Discovery: options, RefreshInterval: 10 * time.Millisecond, FullRefreshEveryTicks: 2,
			FullRefreshAllowed: func() bool { return fullAllowed.Load() },
			RefreshAllowed: func() bool {
				switch ticks.Add(1) {
				case 1: // auth failure #1 -> retained
					setMode("error")
				case 2: // full failure #2 -> retained
					setMode("error")
				case 3: // auth failure #3 -> publishes error with models=2
					setMode("error")
				case 4: // full failure while already in error -> must keep models=2 (no models=0 churn)
					setMode("error")
				case 5: // auth tick while in error (skipped since tick%2!=0)
					fullAllowed.Store(false)
					setMode("ready")
				case 6: // auth retryFailed tick -> recovers to ready with models=2 intact
					fullAllowed.Store(false)
					setMode("ready")
				default:
					cancel()
					return false
				}
				return true
			},
			OnChanged: func(next DiscoveryResult) error {
				d := next.Diagnostics[0]
				published = append(published, snapshot{status: d.Status, models: len(d.Models)})
				if len(published) == 2 {
					cancel()
				}
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
		want := []snapshot{{status: "error", models: 2}, {status: "ready", models: 2}}
		if !reflect.DeepEqual(published, want) {
			t.Fatalf("published transitions = %+v, want %+v", published, want)
		}
	})
}

func TestRuntimeMonitorDebouncesTransientEmptyReadyCatalog(t *testing.T) {
	ready := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{
		Type: "antigravity", Status: "ready", Protocol: "acp", ExecutablePath: "/bin/agy",
		Models: []RuntimeModel{{ID: "gemini-pro", Label: "Gemini Pro", AllowedReasoningEffort: []string{}}},
	}}}
	emptyReady := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{
		Type: "antigravity", Status: "ready", Protocol: "acp", ExecutablePath: "/bin/agy",
		Models: []RuntimeModel{},
	}}}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	calls := 0
	err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial: ready, RefreshInterval: 5 * time.Millisecond, FullRefreshEveryTicks: 1,
		Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
			calls++
			if calls <= 2 {
				return emptyReady, nil
			}
			cancel()
			return ready, nil
		},
		OnChanged: func(next DiscoveryResult) error {
			t.Fatalf("unexpected OnChanged on transient empty ready catalog: %+v", next.Diagnostics)
			return nil
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("monitor exited with %v", err)
	}
}

func TestRuntimeMonitorAntigravitySteadyAuthCadence(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	canonical, err := canonicalExecutable(executable)
	if err != nil {
		t.Fatal(err)
	}

	probeCount := func(traceFile string) int {
		data, readErr := os.ReadFile(traceFile)
		if errors.Is(readErr, os.ErrNotExist) {
			return 0
		}
		if readErr != nil {
			t.Fatal(readErr)
		}
		trimmed := strings.TrimSpace(string(data))
		if trimmed == "" {
			return 0
		}
		return len(strings.Split(trimmed, "\n"))
	}

	setup := func(t *testing.T, status, mode string) (home, tokenPath, traceFile, modeFile string, initial DiscoveryResult, discovery DiscoveryOptions) {
		t.Helper()
		root := t.TempDir()
		home = filepath.Join(root, "home")
		appData := filepath.Join(home, ".gemini", "antigravity-cli")
		if err := os.MkdirAll(appData, 0o700); err != nil {
			t.Fatal(err)
		}
		tokenPath = filepath.Join(appData, "antigravity-oauth-token")
		if err := os.WriteFile(tokenPath, []byte("initial-token"), 0o600); err != nil {
			t.Fatal(err)
		}
		traceFile = filepath.Join(root, "trace.jsonl")
		modeFile = filepath.Join(root, "mode.txt")
		if err := os.WriteFile(modeFile, []byte(mode), 0o600); err != nil {
			t.Fatal(err)
		}
		initial = DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{
			Type:           "antigravity",
			Status:         status,
			Protocol:       "acp",
			Version:        "1.5.16",
			ExecutablePath: canonical,
			EntryPath:      executable,
			Models: []RuntimeModel{{
				ID:                     "gemini-pro",
				Label:                  "Gemini Pro",
				AllowedReasoningEffort: []string{},
				Link:                   linkSubscription,
			}},
		}}}
		discovery = DiscoveryOptions{
			TempBase: filepath.Join(root, "operation-tmp"),
			Timeout:  5 * time.Second,
			Environment: map[string]string{
				"HOME":                     home,
				"USERPROFILE":              home,
				testAgyProtocolHelperEnv:   filepath.Join(root, "meta.json"),
				testAgyProtocolTraceEnv:    traceFile,
				testAgyProtocolModeFileEnv: modeFile,
			},
		}
		return home, tokenPath, traceFile, modeFile, initial, discovery
	}

	t.Run("skips_ticks_1_to_3_and_probes_on_tick_4_while_ready_and_unchanged", func(t *testing.T) {
		_, _, traceFile, _, initial, discovery := setup(t, "ready", "")
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		var ticks atomic.Int32
		var countsAtTickStart []int
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:                     initial,
			Discovery:                   discovery,
			RefreshInterval:             5 * time.Millisecond,
			FullRefreshEveryTicks:       100,
			SteadyAuthRefreshEveryTicks: map[string]int{"antigravity": 4},
			RefreshAllowed: func() bool {
				n := ticks.Add(1)
				if n <= 5 {
					countsAtTickStart = append(countsAtTickStart, probeCount(traceFile))
				}
				if n > 4 {
					cancel()
					return false
				}
				return true
			},
			OnChanged: func(DiscoveryResult) error { return nil },
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
		// Before ticks 1, 2, 3, and 4 no probe ran (0, 0, 0, 0); after tick 4 exactly 1 probe ran.
		wantBefore := []int{0, 0, 0, 0, 1}
		if !reflect.DeepEqual(countsAtTickStart, wantBefore) {
			t.Fatalf("probe counts at tick starts = %v, want %v", countsAtTickStart, wantBefore)
		}
		if got := probeCount(traceFile); got != 1 {
			t.Fatalf("total probes after 4 ticks = %d, want 1", got)
		}
	})

	t.Run("probes_immediately_when_oauth_token_file_changes", func(t *testing.T) {
		_, tokenPath, traceFile, modeFile, initial, discovery := setup(t, "ready", "")
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		var ticks atomic.Int32
		var observedStatus string
		var probedOnTick int32
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:                     initial,
			Discovery:                   discovery,
			RefreshInterval:             5 * time.Millisecond,
			FullRefreshEveryTicks:       100,
			SteadyAuthRefreshEveryTicks: map[string]int{"antigravity": 4},
			RefreshAllowed: func() bool {
				n := ticks.Add(1)
				if n == 2 {
					// Simulate local logout between tick 1 and tick 2.
					if err := os.WriteFile(modeFile, []byte("auth-required"), 0o600); err != nil {
						t.Error(err)
					}
					if err := os.WriteFile(tokenPath, []byte("changed-token"), 0o600); err != nil {
						t.Error(err)
					}
				}
				if n > 3 {
					cancel()
					return false
				}
				return true
			},
			OnChanged: func(next DiscoveryResult) error {
				observedStatus = next.Diagnostics[0].Status
				probedOnTick = ticks.Load()
				cancel()
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
		if observedStatus != "authentication_required" || probedOnTick != 2 {
			t.Fatalf("status=%q on tick %d, want authentication_required on tick 2", observedStatus, probedOnTick)
		}
		if got := probeCount(traceFile); got != 1 {
			t.Fatalf("total probes = %d, want 1 (skipped tick 1, probed tick 2)", got)
		}
	})

	t.Run("probes_every_tick_while_authentication_required", func(t *testing.T) {
		_, _, traceFile, _, initial, discovery := setup(t, "authentication_required", "auth-required")
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		var ticks atomic.Int32
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:                     initial,
			Discovery:                   discovery,
			RefreshInterval:             5 * time.Millisecond,
			FullRefreshEveryTicks:       100,
			SteadyAuthRefreshEveryTicks: map[string]int{"antigravity": 4},
			RefreshAllowed: func() bool {
				if ticks.Add(1) > 3 {
					cancel()
					return false
				}
				return true
			},
			OnChanged: func(DiscoveryResult) error { return nil },
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
		if got := probeCount(traceFile); got != 3 {
			t.Fatalf("total probes over 3 ticks while authentication_required = %d, want 3", got)
		}
	})

	t.Run("retries_immediately_on_next_tick_after_transient_probe_error_following_fingerprint_change", func(t *testing.T) {
		_, tokenPath, traceFile, modeFile, initial, discovery := setup(t, "ready", "")
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		var ticks atomic.Int32
		var observedStatus string
		var detectedOnTick int32
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:                     initial,
			Discovery:                   discovery,
			RefreshInterval:             5 * time.Millisecond,
			FullRefreshEveryTicks:       100,
			SteadyAuthRefreshEveryTicks: map[string]int{"antigravity": 4},
			RefreshAllowed: func() bool {
				n := ticks.Add(1)
				switch n {
				case 2:
					// Logout occurs before tick 2, and tick 2's probe hits a transient error (retained as ready).
					if err := os.WriteFile(modeFile, []byte("auth-error"), 0o600); err != nil {
						t.Error(err)
					}
					if err := os.WriteFile(tokenPath, []byte("changed-token"), 0o600); err != nil {
						t.Error(err)
					}
				case 3:
					// On tick 3, probe recovers to report authentication_required.
					if err := os.WriteFile(modeFile, []byte("auth-required"), 0o600); err != nil {
						t.Error(err)
					}
				default:
					if n >= 4 {
						cancel()
						return false
					}
				}
				return true
			},
			OnChanged: func(next DiscoveryResult) error {
				observedStatus = next.Diagnostics[0].Status
				detectedOnTick = ticks.Load()
				cancel()
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
		if observedStatus != "authentication_required" || detectedOnTick != 3 {
			t.Fatalf("status=%q on tick %d, want authentication_required on tick 3", observedStatus, detectedOnTick)
		}
		if got := probeCount(traceFile); got != 2 {
			t.Fatalf("total probes = %d, want 2 (skipped tick 1, transient error tick 2, retried tick 3)", got)
		}
	})

	t.Run("detects_credential_change_during_full_discovery_on_next_tick", func(t *testing.T) {
		_, tokenPath, traceFile, modeFile, initial, discovery := setup(t, "ready", "")
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		var ticks atomic.Int32
		var observedStatus string
		var detectedOnTick int32
		refreshCh := make(chan struct{}, 1)
		refreshCh <- struct{}{}
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:                     initial,
			Discovery:                   discovery,
			RefreshInterval:             5 * time.Millisecond,
			FullRefreshEveryTicks:       100,
			SteadyAuthRefreshEveryTicks: map[string]int{"antigravity": 4},
			Refresh:                     refreshCh,
			Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
				// Simulate credentials changing mid-discover while discover still returns ready.
				if err := os.WriteFile(modeFile, []byte("auth-required"), 0o600); err != nil {
					t.Error(err)
				}
				if err := os.WriteFile(tokenPath, []byte("mid-discover-token"), 0o600); err != nil {
					t.Error(err)
				}
				return initial, nil
			},
			RefreshAllowed: func() bool {
				n := ticks.Add(1)
				if n > 3 {
					cancel()
					return false
				}
				return true
			},
			OnChanged: func(next DiscoveryResult) error {
				observedStatus = next.Diagnostics[0].Status
				detectedOnTick = ticks.Load()
				cancel()
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
		// RefreshAllowed runs once for the requested full discovery (n=1, tick=0),
		// then tick=1 (n=2) immediately probes and detects authentication_required.
		if observedStatus != "authentication_required" || detectedOnTick != 2 {
			t.Fatalf("status=%q on RefreshAllowed call %d, want authentication_required on immediate next tick (call 2)", observedStatus, detectedOnTick)
		}
		if got := probeCount(traceFile); got != 1 {
			t.Fatalf("total auth probes = %d, want 1", got)
		}
	})

	t.Run("does_not_skip_when_fingerprint_is_empty", func(t *testing.T) {
		_, _, _, _, initial, discovery := setup(t, "ready", "")
		delete(discovery.Environment, "HOME")
		delete(discovery.Environment, "USERPROFILE")
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		var ticks atomic.Int32
		var observedStatus string
		var observedOnTick int32
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:                     initial,
			Discovery:                   discovery,
			RefreshInterval:             5 * time.Millisecond,
			FullRefreshEveryTicks:       100,
			SteadyAuthRefreshEveryTicks: map[string]int{"antigravity": 4},
			RefreshAllowed: func() bool {
				if ticks.Add(1) > 3 {
					cancel()
					return false
				}
				return true
			},
			OnChanged: func(next DiscoveryResult) error {
				observedStatus = next.Diagnostics[0].Status
				observedOnTick = ticks.Load()
				cancel()
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
		// Without HOME/USERPROFILE, AntigravityAuthFingerprint is "" so probes
		// run on ticks 1, 2, and 3 (never skipped), hitting transientRuntimeFailureThreshold
		// on tick 3 and publishing status=error.
		if observedStatus != "error" || observedOnTick != 3 {
			t.Fatalf("status=%q on tick %d, want error on tick 3 (probes must not skip on empty fingerprint)", observedStatus, observedOnTick)
		}
	})

	setupDiscovered := func(t *testing.T) (tokenPath, traceFile, modeFile, versionFile string, initial DiscoveryResult, discovery DiscoveryOptions) {
		t.Helper()
		root := t.TempDir()
		home := filepath.Join(root, "home")
		appData := filepath.Join(home, ".gemini", "antigravity-cli")
		if err := os.MkdirAll(appData, 0o700); err != nil {
			t.Fatal(err)
		}
		tokenPath = filepath.Join(appData, "antigravity-oauth-token")
		if err := os.WriteFile(tokenPath, []byte("initial-token"), 0o600); err != nil {
			t.Fatal(err)
		}
		traceFile = filepath.Join(root, "trace.jsonl")
		modeFile = filepath.Join(root, "mode.txt")
		if err := os.WriteFile(modeFile, []byte(""), 0o600); err != nil {
			t.Fatal(err)
		}
		versionFile = filepath.Join(root, "version.txt")
		if err := os.WriteFile(versionFile, []byte("1.5.16"), 0o600); err != nil {
			t.Fatal(err)
		}
		discovery = DiscoveryOptions{
			ConfiguredPaths: map[string]string{"antigravity": executable},
			Runtimes:        []string{"antigravity"},
			TempBase:        filepath.Join(root, "operation-tmp"),
			Timeout:         5 * time.Second,
			Environment: map[string]string{
				"HOME":                        home,
				"USERPROFILE":                 home,
				"PATH":                        filepath.Dir(executable),
				"SHELL":                       filepath.Join(root, "no-shell"),
				testAgyProtocolHelperEnv:      filepath.Join(root, "meta.json"),
				testAgyProtocolTraceEnv:       traceFile,
				testAgyProtocolModeFileEnv:    modeFile,
				testAgyProtocolVersionFileEnv: versionFile,
			},
		}
		var discoverErr error
		initial, discoverErr = Discover(t.Context(), discovery)
		if discoverErr != nil || len(initial.Diagnostics) != 1 || initial.Diagnostics[0].Status != "ready" || len(initial.Diagnostics[0].Models) != 1 {
			t.Fatalf("initial discovery = %+v err=%v", initial, discoverErr)
		}
		if err := os.Remove(traceFile); err != nil && !errors.Is(err, os.ErrNotExist) {
			t.Fatal(err)
		}
		return tokenPath, traceFile, modeFile, versionFile, initial, discovery
	}

	t.Run("preserves_transient_failure_count_across_skipped_ticks_until_threshold", func(t *testing.T) {
		_, _, modeFile, _, initial, discovery := setupDiscovered(t)
		if err := os.WriteFile(modeFile, []byte("auth-error"), 0o600); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		var ticks atomic.Int32
		var observedStatus string
		var observedOnTick int32
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:                     initial,
			Discovery:                   discovery,
			RefreshInterval:             5 * time.Millisecond,
			FullRefreshEveryTicks:       4,
			SteadyAuthRefreshEveryTicks: map[string]int{"antigravity": 4},
			RefreshAllowed: func() bool {
				if ticks.Add(1) > 16 {
					cancel()
					return false
				}
				return true
			},
			OnChanged: func(next DiscoveryResult) error {
				observedStatus = next.Diagnostics[0].Status
				observedOnTick = ticks.Load()
				cancel()
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
		if observedStatus != "error" || observedOnTick != 12 {
			t.Fatalf("status=%q on tick %d, want error on tick 12 (3rd failed probe across skipped ticks)", observedStatus, observedOnTick)
		}
	})

	t.Run("resets_transient_failure_count_when_fresh_probe_succeeds", func(t *testing.T) {
		_, _, modeFile, _, initial, discovery := setupDiscovered(t)
		if err := os.WriteFile(modeFile, []byte("auth-error"), 0o600); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
		defer cancel()
		var ticks atomic.Int32
		var observedStatus string
		var observedOnTick int32
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:                     initial,
			Discovery:                   discovery,
			RefreshInterval:             5 * time.Millisecond,
			FullRefreshEveryTicks:       4,
			SteadyAuthRefreshEveryTicks: map[string]int{"antigravity": 4},
			RefreshAllowed: func() bool {
				n := ticks.Add(1)
				switch n {
				case 12:
					// Succeed on the 3rd probed tick after two failures (ticks 4 and 8).
					if err := os.WriteFile(modeFile, []byte(""), 0o600); err != nil {
						t.Error(err)
					}
				case 16:
					// Resume failures; must need 3 fresh consecutive failures (ticks 16, 20, 24).
					if err := os.WriteFile(modeFile, []byte("auth-error"), 0o600); err != nil {
						t.Error(err)
					}
				default:
					if n > 26 {
						cancel()
						return false
					}
				}
				return true
			},
			OnChanged: func(next DiscoveryResult) error {
				observedStatus = next.Diagnostics[0].Status
				observedOnTick = ticks.Load()
				cancel()
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
		if observedStatus != "error" || observedOnTick != 24 {
			t.Fatalf("status=%q on tick %d, want error on tick 24 after tick 12 reset", observedStatus, observedOnTick)
		}
	})

	t.Run("signals_credential_rotation_once_without_on_changed_when_ready_stays_identical", func(t *testing.T) {
		tokenPath, traceFile, modeFile, _, initial, discovery := setupDiscovered(t)
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		var ticks atomic.Int32
		var onChangedCalls atomic.Int32
		var credChangeTicks []int32
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:                     initial,
			Discovery:                   discovery,
			RefreshInterval:             5 * time.Millisecond,
			FullRefreshEveryTicks:       4,
			SteadyAuthRefreshEveryTicks: map[string]int{"antigravity": 4},
			RefreshAllowed: func() bool {
				n := ticks.Add(1)
				switch n {
				case 2:
					// Rotate OAuth token while hitting a transient probe failure so
					// tick 3 must retry the probe without re-firing credential change.
					if err := os.WriteFile(modeFile, []byte("auth-error"), 0o600); err != nil {
						t.Error(err)
					}
					if err := os.WriteFile(tokenPath, []byte("rotated-token"), 0o600); err != nil {
						t.Error(err)
					}
				case 3:
					// Probe recovers with identical ready version and catalog.
					if err := os.WriteFile(modeFile, []byte(""), 0o600); err != nil {
						t.Error(err)
					}
				default:
					if n > 6 {
						cancel()
						return false
					}
				}
				return true
			},
			OnAntigravityCredentialsChanged: func() {
				credChangeTicks = append(credChangeTicks, ticks.Load())
			},
			OnChanged: func(DiscoveryResult) error {
				onChangedCalls.Add(1)
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
		if got := onChangedCalls.Load(); got != 0 {
			t.Fatalf("OnChanged calls = %d, want 0 when ready diagnostic stays identical", got)
		}
		if !reflect.DeepEqual(credChangeTicks, []int32{2}) {
			t.Fatalf("OnAntigravityCredentialsChanged ticks = %v, want [2] (exactly once on rotation)", credChangeTicks)
		}
		if got := probeCount(traceFile); got < 2 {
			t.Fatalf("probe count after rotation and retry = %d, want at least 2", got)
		}
	})

	t.Run("bypasses_transient_retention_when_in_place_upgrade_changes_version", func(t *testing.T) {
		_, _, modeFile, versionFile, initial, discovery := setupDiscovered(t)
		if initial.Diagnostics[0].Version != "1.5.16" {
			t.Fatalf("initial version = %q, want 1.5.16", initial.Diagnostics[0].Version)
		}
		if err := os.WriteFile(versionFile, []byte("1.5.17"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(modeFile, []byte("auth-error"), 0o600); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		var ticks atomic.Int32
		var observed RuntimeDiagnostic
		var observedOnTick int32
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:                     initial,
			Discovery:                   discovery,
			RefreshInterval:             5 * time.Millisecond,
			FullRefreshEveryTicks:       4,
			SteadyAuthRefreshEveryTicks: map[string]int{"antigravity": 4},
			RefreshAllowed: func() bool {
				if ticks.Add(1) > 12 {
					cancel()
					return false
				}
				return true
			},
			OnChanged: func(next DiscoveryResult) error {
				observed = next.Diagnostics[0]
				observedOnTick = ticks.Load()
				cancel()
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
		if observedOnTick != 4 || observed.Status != "error" || observed.Version != "1.5.17" {
			t.Fatalf("published = %+v on tick %d, want error (1.5.17) immediately on tick 4", observed, observedOnTick)
		}
		if len(observed.Models) != 0 {
			t.Fatalf("models = %+v, want empty (must not carry over 1.5.16 models across upgrade)", observed.Models)
		}
	})

	t.Run("retains_ready_on_empty_version_error_at_same_path", func(t *testing.T) {
		_, _, _, versionFile, initial, discovery := setupDiscovered(t)
		if err := os.WriteFile(versionFile, []byte("error"), 0o600); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		var ticks atomic.Int32
		var onChangedCalls atomic.Int32
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:                     initial,
			Discovery:                   discovery,
			RefreshInterval:             5 * time.Millisecond,
			FullRefreshEveryTicks:       4,
			SteadyAuthRefreshEveryTicks: map[string]int{"antigravity": 4},
			RefreshAllowed: func() bool {
				if ticks.Add(1) > 9 {
					cancel()
					return false
				}
				return true
			},
			OnChanged: func(next DiscoveryResult) error {
				onChangedCalls.Add(1)
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
		if got := onChangedCalls.Load(); got != 0 {
			t.Fatalf("OnChanged calls = %d, want 0 during transient empty-version errors before threshold", got)
		}
	})
}
