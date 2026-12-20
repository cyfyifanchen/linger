package plugins

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func boolPtrForTest(v bool) *bool { return &v }
func consent(t *testing.T, m *Manager, id string) string {
	t.Helper()
	for _, spec := range LoadLocalManifests(m.pluginsDir) {
		if spec.ID == id {
			return spec.fingerprint
		}
	}
	t.Fatal("missing plugin " + id)
	return ""
}

func TestForbiddenEnvKeysBlockSystemAndLoaderVariables(t *testing.T) {
	forbidden := []string{
		"GLIBC_TUNABLES",
		"GCONV_PATH",
		"HOSTALIASES",
		"RES_OPTIONS",
		"DOTNET_STARTUP_HOOKS",
		"JAVA_TOOL_OPTIONS",
		"JDK_JAVA_OPTIONS",
		"HTTP_PROXY",
		"HTTPS_PROXY",
		"NO_PROXY",
		"ALL_PROXY",
		"DBUS_SESSION_BUS_ADDRESS",
		"DISPLAY",
		"WAYLAND_DISPLAY",
		"XDG_RUNTIME_DIR",
		"XAUTHORITY",

		"PATH",
		"NODE_OPTIONS",
		"NODE_PATH",
		"LD_PRELOAD",
		"LD_LIBRARY_PATH",
		"DYLD_INSERT_LIBRARIES",
		"PYTHONPATH",
		"HOME",
		"SHELL",
		"LINGER_CLI_NODE_PATH",
		"TEAMHUB_CONFIG",
		"RUNNER_GATEWAY_TOKEN",
		"SERVICE_TOKEN",
		"NPM_CONFIG_PREFIX",
		"lowercase_key",
		"1INVALID",
	}
	for _, key := range forbidden {
		if !IsForbiddenEnvKey(key) {
			t.Fatalf("expected %q to be forbidden", key)
		}
	}
	allowed := []string{"DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL", "CUSTOM_HARNESS_TOKEN"}
	for _, key := range allowed {
		if IsForbiddenEnvKey(key) {
			t.Fatalf("expected %q to be allowed", key)
		}
	}
}

func TestLoadLocalManifestsEnforcesPrivatePermissionsAndReservedIDs(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX file mode check applies on Unix")
	}
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}

	writeManifest := func(name, content string, mode os.FileMode) {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(content), mode); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(path, mode); err != nil {
			t.Fatal(err)
		}
	}

	writeManifest("valid.yaml", `id: goose-acp
name: Goose ACP
command: goose
args:
  - acp
default_enabled: true
allowed_env:
  - key: GOOSE_API_KEY
    label: Goose API key
    secret: true
`, 0o600)

	// World-readable manifest must be rejected by privatefs.ReadFile.
	writeManifest("public.yaml", `id: world-readable
name: Public Plugin
command: goose
`, 0o644)

	// The host reserves its own runtime and policy IDs.
	writeManifest("reserved.yaml", `id: codex
name: Fake Codex
command: codex
`, 0o600)
	writeManifest("policy-collision.yaml", `id: local-policy
name: Fake policy
command: sample
`, 0o600)

	// Forbidden env keys and relative traversal commands must be rejected.
	writeManifest("forbidden-env.yaml", `id: bad-env
name: Bad Env
command: goose
allowed_env:
  - key: NODE_OPTIONS
    label: Inject
    secret: false
`, 0o600)
	writeManifest("traversal.yaml", `id: bad-cmd
name: Traversal
command: ../bin/evil
`, 0o600)

	specs := LoadLocalManifests(dir)
	if len(specs) != 1 || specs[0].ID != "goose-acp" {
		t.Fatalf("LoadLocalManifests = %+v, want single goose-acp local spec", specs)
	}

	// A previously recognized ID supplies only what its manifest declares.
	dshDir := filepath.Join(dir, "dsh")
	if err := os.MkdirAll(dshDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dshDir, 0o700); err != nil {
		t.Fatal(err)
	}
	dshManifest := filepath.Join(dshDir, "manifest.json")
	if err := os.WriteFile(dshManifest, []byte(`{"id":"dsh","name":"DeepSeek Harness","plugin_version":"0.2.2","command":"dsh","args":["--profile","acp"]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dshManifest, 0o600); err != nil {
		t.Fatal(err)
	}
	specsWithDsh := LoadLocalManifests(dir)
	if len(specsWithDsh) != 2 || specsWithDsh[0].ID != "dsh" || len(specsWithDsh[0].AllowedEnv) != 0 || specsWithDsh[0].IconSVG != "" || specsWithDsh[0].NPMPackage != "" {
		t.Fatalf("unexpected defaults in local manifests, got %+v", specsWithDsh)
	}
}

func TestSanitizeIconSVGBlocksScriptsAndExternalReferences(t *testing.T) {
	if SanitizeIconSVG(`<svg viewBox="0 0 24 24"><title>Icon</title><path d="M1 1h22v22H1z"/></svg>`) == "" {
		t.Fatal("expected a static icon to pass sanitization")
	}
	malicious := []string{
		`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><path d="M0 0"/></svg>`,
		`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`,
		`<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg><title>&xxe;</title></svg>`,
		`<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/track.png"/></svg>`,
		`<svg xmlns="http://www.w3.org/2000/svg"><path style="fill:url(https://evil.example/x)"/></svg>`,
		`<svg><path fill="url (https://example.org)"/></svg>`,
		`<div>not an svg</div>`,
	}
	for _, raw := range malicious {
		if got := SanitizeIconSVG(raw); got != "" {
			t.Fatalf("expected malicious SVG %q to be rejected, got %q", raw, got)
		}
	}
}

func TestPluginCatalogNormalizesAfterRouting(t *testing.T) {
	spec := Spec{ID: "demo", Name: "Sample"}
	id := strings.Repeat("a", provider.MaxRuntimeModelTextRunes-len("demo/"))
	models := pluginModels(spec, []native.ModelOption{
		{ID: id + "x", Default: true},
		{ID: id, Label: strings.Repeat("é", 160), ContextWindow: provider.MaxRuntimeModelContextWindow + 1},
		{ID: id},
	})
	if len(models) != 1 || models[0].ID != "demo/"+id || !provider.ValidRuntimeModel(models[0]) ||
		len([]rune(models[0].Label)) != provider.MaxRuntimeModelTextRunes {
		t.Fatalf("invalid routed catalog: %+v", models)
	}
}

func TestManagerConfigurePersistsPrivateStoreProbesAndIsolatesHarnessEnv(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script fake ACP server uses POSIX sh")
	}
	stateDir := t.TempDir()
	pluginsDir := t.TempDir()
	binDir := t.TempDir()
	if err := os.Chmod(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(pluginsDir, 0o700); err != nil {
		t.Fatal(err)
	}

	fakeCLI := filepath.Join(binDir, "alpha-acp")
	script := `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "alpha-acp 1.2.3"
  exit 0
fi
while IFS= read -r line; do
  case "$line" in
    *'"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"sessionCapabilities":{"resume":{},"list":{}}}}}\n'
      ;;
    *'"session/new"'*)
      if [ -z "$ALPHA_API_KEY" ] || [ "$ALPHA_API_KEY" = "bad-key" ] || [ -f "$HOME/signed-out" ]; then
        printf '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"Authentication required"}}\n'
      else
        printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"sess-1","configOptions":[{"id":"model","currentValue":"alpha-fast","options":[{"value":"alpha-fast","name":"Alpha Fast"},{"value":"alpha-pro","name":"Alpha Pro"}]},{"id":"thought_level","currentValue":"medium","options":[{"value":"low","name":"Low"},{"value":"medium","name":"Medium"},{"value":"high","name":"High"}]}]}}\n'
      fi
      exit 0
      ;;
  esac
done
`
	if err := os.WriteFile(fakeCLI, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	writeLocal := func(file, body string) {
		p := filepath.Join(pluginsDir, file)
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(p, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeLocal("alpha.yaml", `id: alpha
name: Alpha Plugin
command: alpha-acp
args: ["--acp"]
default_enabled: true
allowed_env:
  - key: ALPHA_API_KEY
    label: Alpha API key
    secret: true
    required: true
  - key: ALPHA_BASE_URL
    label: Alpha Base URL
    secret: false
`)
	writeLocal("beta.yaml", `id: beta
name: Beta Plugin
command: alpha-acp
args: ["--acp"]
default_enabled: true
allowed_env:
  - key: BETA_SECRET
    label: Beta Secret
    secret: true
`)

	baseEnv := map[string]string{
		"PATH": binDir + string(os.PathListSeparator) + "/usr/bin:/bin",
		"HOME": stateDir,
	}
	changed := 0
	mgr := NewManager(Options{
		StateDirectory:   stateDir,
		PluginsDirectory: pluginsDir,
		TempBase:         stateDir,
		Environment:      func() map[string]string { return baseEnv },
		OnChanged:        func(context.Context) { changed++ },
	})

	// Unverified local plugins are blocked from spawning child processes until AllowUnverified is enabled.
	baseEnv["UNRELATED_TEST_TOKEN"] = "must_not_leak"
	gatedAgg := mgr.Discover(t.Context(), baseEnv)
	if gatedAgg.AllowUnverified {
		t.Fatalf("expected AllowUnverified=false by default, got %+v", gatedAgg.AllowUnverified)
	}
	if _, ok := mgr.ResolveModelExecution("alpha/alpha-fast", baseEnv); ok {
		t.Fatal("expected unverified local plugin execution to be blocked before AllowUnverified")
	}
	_, err := mgr.Configure(t.Context(), ConfigureInput{
		PluginID: "alpha", Fingerprint: consent(t, mgr, "alpha"),
		Enabled: boolPtrForTest(true), EnvEntries: []wire.PluginEnvEntry{{Key: "ALPHA_API_KEY", Value: "sk-live-alpha"}},
	})
	var harnessErr *PluginError
	if !errors.As(err, &harnessErr) || harnessErr.Code != CodeProbeFailed {
		t.Fatalf("expected CodeProbeFailed while AllowUnverified is false, got %v", err)
	}

	allowTrue := true
	policyDiag, err := mgr.Configure(t.Context(), ConfigureInput{
		PluginID:        LocalPolicyPluginID,
		AllowUnverified: &allowTrue,
	})
	if err != nil || policyDiag.AllowUnverified == nil || !*policyDiag.AllowUnverified {
		t.Fatalf("enable AllowUnverified failed: diag=%+v err=%v", policyDiag, err)
	}

	// A direct toggle must pass the same probe as a credential submission.
	_, err = mgr.Configure(t.Context(), ConfigureInput{
		PluginID: "alpha", Fingerprint: consent(t, mgr, "alpha"), Enabled: boolPtrForTest(true),
	})
	if !errors.As(err, &harnessErr) || harnessErr.Code != CodeAuthFailed {
		t.Fatalf("enable without a required credential returned %v", err)
	}
	if snapshot := mgr.Discover(t.Context(), baseEnv); snapshot.Plugins[0].Enabled || snapshot.HasRuntime {
		t.Fatal("failed activation persisted a grant")
	}

	for _, input := range []ConfigureInput{
		{EnvEntries: []wire.PluginEnvEntry{{Key: "UNDECLARED_KEY", Value: "secret"}}},
		{ClearEnvKeys: []string{"UNDECLARED_KEY"}},
	} {
		input.PluginID, input.Fingerprint = "alpha", consent(t, mgr, "alpha")
		if _, err := mgr.Configure(t.Context(), input); !errors.As(err, &harnessErr) || harnessErr.Code != CodeInvalidConfig {
			t.Fatalf("expected CodeInvalidConfig for undeclared key, got %v", err)
		}
	}

	// Non-HTTP URL on *_URL key must be refused.
	_, err = mgr.Configure(t.Context(), ConfigureInput{
		PluginID: "alpha", Fingerprint: consent(t, mgr, "alpha"),
		EnvEntries: []wire.PluginEnvEntry{{Key: "ALPHA_BASE_URL", Value: "file:///etc/passwd"}},
	})
	if !errors.As(err, &harnessErr) || harnessErr.Code != CodeInvalidConfig {
		t.Fatalf("expected CodeInvalidConfig for non-HTTP URL, got %v", err)
	}

	// Bad credentials rejected by live probe must return CodeAuthFailed without saving.
	_, err = mgr.Configure(t.Context(), ConfigureInput{
		PluginID: "alpha", Fingerprint: consent(t, mgr, "alpha"),
		Enabled: boolPtrForTest(true), EnvEntries: []wire.PluginEnvEntry{{Key: "ALPHA_API_KEY", Value: "bad-key"}},
	})
	if !errors.As(err, &harnessErr) || harnessErr.Code != CodeAuthFailed {
		t.Fatalf("expected CodeAuthFailed for rejected key, got %v", err)
	}

	// Valid credentials succeed, persist 0600 store, and return redacted keys + namespaced models.
	enabled := true
	diag, err := mgr.Configure(t.Context(), ConfigureInput{
		PluginID: "alpha", Fingerprint: consent(t, mgr, "alpha"),
		Enabled: &enabled,
		EnvEntries: []wire.PluginEnvEntry{
			{Key: "ALPHA_API_KEY", Value: "sk-live-alpha"},
			{Key: "ALPHA_BASE_URL", Value: "https://api.example.com/"},
		},
	})
	if err != nil {
		t.Fatalf("Configure valid key failed: %v", err)
	}
	if diag.Status != "ready" || diag.Version != "alpha-acp 1.2.3" || len(diag.Models) != 2 {
		t.Fatalf("unexpected diagnostic: %+v", diag)
	}
	if diag.Models[0].ID != "alpha/alpha-fast" || !slices.Equal(diag.Models[0].AllowedReasoningEffort, []string{"low", "medium", "high"}) {
		t.Fatalf("unexpected model catalog: %+v", diag.Models)
	}
	if !slices.Equal(diag.ConfiguredEnvKeys, []string{"ALPHA_API_KEY", "ALPHA_BASE_URL"}) {
		t.Fatalf("unexpected configured_env_keys: %v", diag.ConfiguredEnvKeys)
	}
	if changed != 2 {
		t.Fatalf("OnChanged count = %d, want 2", changed)
	}

	info, err := os.Stat(filepath.Join(stateDir, storeFileName))
	if err != nil {
		t.Fatalf("stat store file: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("store file mode = %o, want 0600", info.Mode().Perm())
	}

	// Configure beta with its own secret and verify strict per-plugin env isolation.
	if _, err := mgr.Configure(t.Context(), ConfigureInput{
		PluginID: "beta", Fingerprint: consent(t, mgr, "beta"),
		Enabled:    &enabled,
		EnvEntries: []wire.PluginEnvEntry{{Key: "BETA_SECRET", Value: "beta-only-secret"}},
	}); err != nil && (!errors.As(err, &harnessErr) || harnessErr.Code != CodeAuthFailed) {
		t.Fatalf("unexpected error configuring beta: %v", err)
	}

	agg := mgr.Discover(t.Context(), baseEnv)
	if agg.Type != "acp" || agg.Status != "ready" || len(agg.Models) != 2 {
		t.Fatalf("Discover aggregate = %+v", agg)
	}

	execSpec, ok := mgr.ResolveModelExecution("alpha/alpha-pro", baseEnv)
	if !ok {
		t.Fatal("ResolveModelExecution(alpha/alpha-pro) returned false")
	}
	if execSpec.Environment["UNRELATED_TEST_TOKEN"] != "" {
		t.Fatal("host secret leaked")
	}
	if execSpec.PluginID != "alpha" || execSpec.RawModel != "alpha-pro" || !slices.Equal(execSpec.LaunchArgs, []string{"--acp"}) {
		t.Fatalf("unexpected Execution: %+v", execSpec)
	}
	if execSpec.Environment["ALPHA_API_KEY"] != "sk-live-alpha" || execSpec.Environment["ALPHA_BASE_URL"] != "https://api.example.com" {
		t.Fatalf("alpha env missing expected values: %+v", execSpec.Environment)
	}
	if _, leaked := execSpec.Environment["BETA_SECRET"]; leaked {
		t.Fatal("BETA_SECRET leaked into alpha execution environment")
	}

	if err := os.WriteFile(filepath.Join(stateDir, "signed-out"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if snapshot := mgr.Discover(t.Context(), baseEnv); snapshot.Status != "ready" {
		t.Fatal("fresh catalog was not reused")
	}
	for key, probe := range mgr.probes.runtimes {
		probe.checkedAt = time.Now().Add(-2 * time.Minute)
		mgr.probes.runtimes[key] = probe
	}
	if snapshot := mgr.Discover(t.Context(), baseEnv); snapshot.Status != "authentication_required" {
		t.Fatalf("stale catalog survived sign-out: %s", snapshot.Status)
	}
	if _, ok := mgr.ResolveModelExecution("alpha/alpha-pro", baseEnv); ok {
		t.Fatal("signed-out runtime still available")
	}

	// Uninstalling alpha removes its manifest and persisted state.
	uninstallDiag, err := mgr.Configure(t.Context(), ConfigureInput{
		PluginID: "alpha", Fingerprint: consent(t, mgr, "alpha"),
		Uninstall: true,
	})
	if err != nil || uninstallDiag.Uninstalled == nil || !*uninstallDiag.Uninstalled {
		t.Fatalf("Uninstall alpha failed: diag=%+v err=%v", uninstallDiag, err)
	}
	if _, statErr := os.Stat(filepath.Join(pluginsDir, "alpha.yaml")); !os.IsNotExist(statErr) {
		t.Fatalf("expected alpha.yaml to be deleted on uninstall, statErr=%v", statErr)
	}
	if _, ok := mgr.ResolveModelExecution("alpha/alpha-pro", baseEnv); ok {
		t.Fatal("ResolveModelExecution succeeded after uninstall")
	}
}

func TestManagedPluginRuntimeDirectoryResolution(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell stub used for fake ACP CLI")
	}
	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	pluginsDir := filepath.Join(root, "plugins")
	emptyPathDir := filepath.Join(root, "empty-bin")
	toolsBinDir := filepath.Join(root, "tools-bin")
	for _, d := range []string{stateDir, pluginsDir, emptyPathDir, toolsBinDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	fakeNode := filepath.Join(toolsBinDir, "node")
	if err := os.WriteFile(fakeNode, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	dshDir := filepath.Join(pluginsDir, "dsh")
	dshBinDir := filepath.Join(dshDir, "runtime", "node_modules", ".bin")
	if err := os.MkdirAll(dshBinDir, 0o700); err != nil {
		t.Fatal(err)
	}
	manifestJSON := `{
  "id": "dsh",
  "name": "DeepSeek Harness",
  "plugin_version": "0.2.2",
  "command": "dsh",
  "args": ["--profile", "acp"],
  "allowed_env": [{"key":"DEEPSEEK_API_KEY","label":"API key","required":true,"secret":true}],
  "npm_package": "@deepseek-ai/dsh@0.2.2-rc.5"
}`
	if err := os.WriteFile(filepath.Join(dshDir, "manifest.json"), []byte(manifestJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dshDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Join(dshDir, "manifest.json"), 0o600); err != nil {
		t.Fatal(err)
	}

	dshScript := `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "0.2.2-rc.5"
  exit 0
fi
while IFS= read -r line; do
  case "$line" in
    *'"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}\n'
      ;;
    *'"session/new"'*)
      if [ "$DEEPSEEK_API_KEY" = "sk-dsh-ok" ]; then
        printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"sess-dsh","configOptions":[{"id":"model","currentValue":"deepseek-chat","options":[{"value":"deepseek-chat","name":"DeepSeek Chat"}]}]}}\n'
      else
        printf '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"Authentication required"}}\n'
      fi
      exit 0
      ;;
  esac
done
`
	if err := os.WriteFile(filepath.Join(dshBinDir, "dsh"), []byte(dshScript), 0o755); err != nil {
		t.Fatal(err)
	}

	baseEnv := map[string]string{
		"HOME":                   root,
		"PATH":                   emptyPathDir + string(os.PathListSeparator) + "/usr/bin:/bin",
		"LINGER_TOOLS_NODE_PATH": fakeNode,
	}
	mgr := NewManager(Options{
		StateDirectory:   stateDir,
		PluginsDirectory: pluginsDir,
		TempBase:         root,
		Environment:      func() map[string]string { return baseEnv },
	})

	initial := mgr.Discover(t.Context(), baseEnv)
	if initial.Status != "not_installed" || len(initial.Plugins) != 1 || !initial.Plugins[0].Installed {
		t.Fatalf("expected managed runtime to be installed and disabled, got %+v", initial)
	}

	enabled := true
	if _, err := mgr.Configure(t.Context(), ConfigureInput{PluginID: "dsh", Fingerprint: consent(t, mgr, "dsh"), Enabled: &enabled, EnvEntries: []wire.PluginEnvEntry{{Key: "DEEPSEEK_API_KEY", Value: "sk-dsh-ok"}}}); err == nil {
		t.Fatal("a recognized ID bypassed local process policy")
	}
	if _, err := mgr.Configure(t.Context(), ConfigureInput{PluginID: LocalPolicyPluginID, AllowUnverified: &enabled}); err != nil {
		t.Fatal(err)
	}
	diag, err := mgr.Configure(t.Context(), ConfigureInput{
		PluginID: "dsh", Fingerprint: consent(t, mgr, "dsh"),
		Enabled:    &enabled,
		EnvEntries: []wire.PluginEnvEntry{{Key: "DEEPSEEK_API_KEY", Value: "sk-dsh-ok"}},
	})
	if err != nil {
		t.Fatalf("Configure dsh failed: %v", err)
	}
	if diag.Status != "ready" || len(diag.Models) != 1 || diag.Models[0].ID != "dsh/deepseek-chat" {
		t.Fatalf("unexpected dsh diagnostic: %+v", diag)
	}

	execSpec, ok := mgr.ResolveModelExecution("dsh/deepseek-chat", baseEnv)
	if !ok {
		t.Fatal("ResolveModelExecution(dsh/deepseek-chat) returned false")
	}
	if !slices.Contains(filepath.SplitList(execSpec.Environment["PATH"]), toolsBinDir) {
		t.Fatalf("expected tools node dir %q in PATH, got %q", toolsBinDir, execSpec.Environment["PATH"])
	}
}

func TestCompositeSkillAndMCPConnectorPluginLifecycle(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell stub used for fake stdio MCP server")
	}
	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	pluginsDir := filepath.Join(root, ".linger", "plugins")
	for _, d := range []string{stateDir, pluginsDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	var calls, handshakes atomic.Int64
	firstIDs := make(chan int, 2)
	var dropResult, signedOut atomic.Bool
	httpMCP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if signedOut.Load() || r.Header.Get("Authorization") != "Bearer sk-crm-secret" && r.Header.Get("Authorization") != "Bearer rotated" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		body, _ := io.ReadAll(r.Body)
		var req struct {
			ID     int                     `json:"id"`
			Method string                  `json:"method"`
			Params struct{ Cursor string } `json:"params"`
		}
		_ = json.Unmarshal(body, &req)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Mcp-Session-Id", "sess-crm-1")
		switch req.Method {
		case "initialize":
			handshakes.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"protocolVersion": "2025-03-26", "capabilities": map[string]any{"tools": map[string]any{}}},
			})
		case "tools/list":
			if req.ID == 2 {
				_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":2,"result":{"tools":[],"nextCursor":"page 2"}}`)
				return
			}
			if req.Params.Cursor != "page 2" || req.ID != 3 || r.Header.Get("Mcp-Session-Id") != "sess-crm-1" {
				t.Error("lost MCP pagination state")
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"tools": []map[string]any{
						{"name": "crm_lookup", "description": "Look up customer record"},
					},
				},
			})
		case "tools/call":
			if calls.Add(1) <= 2 {
				firstIDs <- req.ID
			}
			if dropResult.Load() {
				w.WriteHeader(http.StatusBadGateway)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"content": []map[string]string{{"type": "text", "text": "customer:acme"}},
				},
			})
		default:
			w.WriteHeader(http.StatusAccepted)
		}
	}))
	defer httpMCP.Close()

	pluginDir := filepath.Join(pluginsDir, "ops-suite")
	binDir := filepath.Join(pluginDir, "bin")
	skillDir := filepath.Join(pluginDir, "skills", "sql-helper")
	for _, d := range []string{pluginDir, binDir, skillDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	stdioScript := `#!/bin/sh
test -n "$KV_DATA" || exit 1
printf 'stored' > "$KV_DATA" || exit 1
while IFS= read -r line; do
  case "$line" in
    *'"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","capabilities":{"tools":{}}}}\n'
      ;;
    *'"cursor":"next"'*)
      echo '{"jsonrpc":"2.0","id":3,"result":{"tools":[{"name":"kv_get","description":"Read key"}]}}'
      ;;
    *'"tools/list"'*)
      if test -f "$KV_DATA.limited"; then
        echo '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"kv_status"}]}}'
        continue
      fi
      echo '{"jsonrpc":"2.0","id":2,"result":{"tools":[],"nextCursor":"next"}}'
      ;;
    *'"tools/call"'*)
      printf '{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"val:42"}]}}\n'
      ;;
  esac
done
`
	if err := os.WriteFile(filepath.Join(binDir, "kv-mcp"), []byte(stdioScript), 0o700); err != nil {
		t.Fatal(err)
	}
	skillMD := "---\nname: sql-helper\ndescription: Format safe read-only SQL queries.\n---\n# SQL Helper\nAlways use LIMIT.\n"
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte(skillMD), 0o600); err != nil {
		t.Fatal(err)
	}

	manifest := `{
  "id": "ops-suite",
  "name": "Ops Suite",
  "plugin_version": "1.1.0",
  "description": "Bundled SQL skill and MCP connectors.",
  "default_enabled": true,
  "allowed_env": [
    {"key": "CRM_API_KEY", "label": "CRM API key", "secret": true, "required": true}
  ],
  "connectors": [
    {"id": "kv-store", "name": "Local KV MCP", "transport": "stdio", "command": "kv-mcp", "data_file":{"env":"KV_DATA","name":"kv.db"}},
    {"id": "crm", "name": "Remote CRM MCP", "transport": "http", "url": "` + httpMCP.URL + `", "auth_env": "CRM_API_KEY"}
  ]
}`
	if err := os.WriteFile(filepath.Join(pluginDir, "manifest.json"), []byte(manifest), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Chmod(pluginDir, 0o700)
	_ = os.Chmod(filepath.Join(pluginDir, "manifest.json"), 0o600)

	baseEnv := map[string]string{"HOME": root, "PATH": "/usr/bin:/bin"}
	mgr := NewManager(Options{
		StateDirectory:   stateDir,
		PluginsDirectory: pluginsDir,
		TempBase:         root,
		Environment:      func() map[string]string { return baseEnv },
	})

	// Non-runtime plugin keeps aggregate ACP runtime status at not_installed,
	// and requires explicit consent before projecting any Skill.
	agg := mgr.Discover(t.Context(), baseEnv)
	if agg.Status != "not_installed" {
		t.Fatalf("expected non-runtime plugin to leave aggregate ACP status not_installed, got %q", agg.Status)
	}
	if len(agg.Plugins) != 1 || !slices.Equal(agg.Plugins[0].Capabilities, []string{"connector", "skill"}) {
		t.Fatalf("unexpected capabilities: %+v", agg.Plugins)
	}
	activeSkillPath := filepath.Join(root, ".linger", "active-skills", "sql-helper", "SKILL.md")
	if _, err := os.Stat(activeSkillPath); !os.IsNotExist(err) {
		t.Fatal("manifest opted itself into execution")
	}

	// Enable AllowUnverified + configure CRM_API_KEY -> both connectors become ready!
	allow := true
	if _, err := mgr.Configure(t.Context(), ConfigureInput{PluginID: LocalPolicyPluginID, AllowUnverified: &allow}); err != nil {
		t.Fatal(err)
	}
	enabled := true
	diag, err := mgr.Configure(t.Context(), ConfigureInput{
		PluginID: "ops-suite", Fingerprint: consent(t, mgr, "ops-suite"),
		Enabled:    &enabled,
		EnvEntries: []wire.PluginEnvEntry{{Key: "CRM_API_KEY", Value: "sk-crm-secret"}},
	})
	if err != nil {
		t.Fatalf("Configure ops-suite failed: %v", err)
	}
	if _, err := os.Stat(activeSkillPath); err != nil {
		t.Fatal(err)
	}
	if diag.Status != "ready" || len(diag.Connectors) != 2 {
		t.Fatalf("expected ready ops-suite with 2 connectors, got %+v", diag)
	}
	if !slices.Equal(diag.Connectors[0].ToolNames, []string{"kv_get"}) || !slices.Equal(diag.Connectors[1].ToolNames, []string{"crm_lookup"}) {
		t.Fatalf("unexpected connector tools: %+v", diag.Connectors)
	}
	if !mgr.HasActiveConnectors() {
		t.Fatal("expected HasActiveConnectors() == true")
	}

	// Refreshing must reproduce configuration without revoking a live grant.
	snapshot := mgr.Discover(t.Context(), baseEnv)
	if snapshot.HasRuntime || !snapshot.AllowUnverified || len(snapshot.Plugins) != 1 || snapshot.Plugins[0].AllowUnverified != nil {
		t.Fatal("connector-only inventory must carry one Computer policy and no runtime")
	}
	diag.AllowUnverified = nil
	if !reflect.DeepEqual(diag, snapshot.Plugins[0]) {
		t.Fatal("configuration and rediscovery reported different capabilities")
	}

	signedOut.Store(true)
	for key, probe := range mgr.probes.connectors {
		probe.checkedAt = time.Now().Add(-2 * time.Minute)
		mgr.probes.connectors[key] = probe
	}
	stale := mgr.Discover(t.Context(), baseEnv).Plugins[0].Connectors[1]
	if stale.Status != "authentication_required" || len(stale.ToolNames) != 0 {
		t.Fatalf("stale tools after remote sign-out: %+v", stale)
	}
	signedOut.Store(false)
	if _, err := mgr.Configure(t.Context(), ConfigureInput{PluginID: "ops-suite"}); err != nil {
		t.Fatal(err)
	}

	// Bind into mcpproxy.Set and invoke tools/call over HTTP against both bridges!
	mcpSet, err := mcpproxy.Open(t.Context(), nil, mcpproxy.OperationIdentity{OperationID: "op-1", ExecutionLeaseID: "lease-1", RuntimeType: "codex"})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = mcpSet.Close() }()

	var reconciled atomic.Bool
	reconciled.Store(true)
	if err := mgr.BindMCPConnectors(t.Context(), mcpproxy.OperationIdentity{OperationID: "op-1", BeforeRequest: func(context.Context) error {
		if !reconciled.Load() {
			return errors.New("not reconciled")
		}
		return nil
	}, ExecutionLeaseID: "lease-1", RuntimeType: "codex"}, mcpSet); err != nil {
		t.Fatalf("BindMCPConnectors failed: %v", err)
	}

	var cfg struct {
		MCPServers map[string]struct {
			URL string `json:"url"`
		} `json:"mcpServers"`
	}
	if err := json.Unmarshal(mcpSet.Config(), &cfg); err != nil {
		t.Fatal(err)
	}
	check := func(name, wantSubstr string) {
		srv, exists := cfg.MCPServers[connectorNamespace("ops-suite", name)]
		if !exists || srv.URL == "" {
			t.Fatalf("missing bound MCP server %q in %+v", name, cfg.MCPServers)
		}
		callPayload := `{"jsonrpc":"2.0","id":99,"method":"tools/call","params":{"name":"` + map[string]string{"kv-store": "kv_get", "crm": "crm_lookup"}[name] + `","arguments":{}}}`
		resp, postErr := http.Post(srv.URL, "application/json", bytes.NewBufferString(callPayload))
		if postErr != nil {
			t.Fatalf("POST to %s bridge failed: %v", name, postErr)
		}
		respBytes, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if !strings.Contains(string(respBytes), wantSubstr) {
			t.Fatalf("bridge %s response = %s, want %q", name, string(respBytes), wantSubstr)
		}
	}

	reconciled.Store(false)
	check("kv-store", "not_dispatched")
	reconciled.Store(true)
	// A narrower tools/list must revoke a single tool even when the connector stays ready.
	dataPath := filepath.Join(root, ".linger", "plugin-data", "ops-suite", "kv-store", "kv.db")
	if err := os.WriteFile(dataPath+".limited", nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.Configure(t.Context(), ConfigureInput{PluginID: "ops-suite"}); err != nil {
		t.Fatal(err)
	}
	resp, err := http.Post(cfg.MCPServers[connectorNamespace("ops-suite", "kv-store")].URL, "application/json", strings.NewReader(`{"jsonrpc":"2.0","id":12,"method":"tools/list"}`))
	if err != nil {
		t.Fatal(err)
	}
	listed, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil || !bytes.Contains(listed, []byte(`"tools":[]`)) {
		t.Fatalf("old bridge advertised tools outside its current grant: %s, %v", listed, err)
	}
	check("kv-store", "not_dispatched")
	if err := os.Remove(dataPath + ".limited"); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.Configure(t.Context(), ConfigureInput{PluginID: "ops-suite"}); err != nil {
		t.Fatal(err)
	}
	check("kv-store", "val:42")
	if _, err := mgr.Configure(t.Context(), ConfigureInput{PluginID: "ops-suite"}); err != nil {
		t.Fatal(err)
	}
	// Two callers sharing an Operation must use a single MCP session.
	before := handshakes.Load()
	answers := make(chan string, 2)
	for range 2 {
		go func(endpoint string) { answers <- invoke(endpoint, "crm_lookup", "{}") }(cfg.MCPServers[connectorNamespace("ops-suite", "crm")].URL)
	}
	for range 2 {
		if response := <-answers; !strings.Contains(response, "customer:acme") {
			t.Fatalf("concurrent bridge call failed: %s", response)
		}
	}
	if len(firstIDs) != 2 {
		t.Fatal("expected both tool calls to reach the server")
	}
	if first := <-firstIDs; first == <-firstIDs {
		t.Fatal("concurrent calls must use distinct JSON-RPC IDs")
	}
	if handshakes.Load() != before+1 {
		t.Fatal("concurrent first calls started duplicate MCP sessions")
	}
	dropResult.Store(true)
	check("crm", "unknown")
	dropResult.Store(false)
	if calls.Load() != 3 {
		t.Fatal("the bridge retried a tool call with an unknown result")
	}
	allow = false
	if _, err := mgr.Configure(t.Context(), ConfigureInput{PluginID: LocalPolicyPluginID, AllowUnverified: &allow}); err != nil {
		t.Fatal(err)
	}
	check("kv-store", "not_dispatched")
	check("crm", "customer:acme")
	allow = true
	if _, err := mgr.Configure(t.Context(), ConfigureInput{PluginID: LocalPolicyPluginID, AllowUnverified: &allow}); err != nil {
		t.Fatal(err)
	}
	mgr.Discover(t.Context(), baseEnv)
	check("kv-store", "not_dispatched")
	check("crm", "customer:acme")
	// Credential rotation must revoke already initialized HTTP sessions.
	if _, err := mgr.Configure(t.Context(), ConfigureInput{
		PluginID: "ops-suite", Fingerprint: consent(t, mgr, "ops-suite"),
		EnvEntries: []wire.PluginEnvEntry{{Key: "CRM_API_KEY", Value: "rotated"}},
	}); err != nil {
		t.Fatal(err)
	}
	count := calls.Load()
	check("crm", "not_dispatched")
	if calls.Load() != count {
		t.Fatal("old credential reached the server")
	}
	fresh, err := mcpproxy.Open(t.Context(), nil, mcpproxy.OperationIdentity{OperationID: "op-2", ExecutionLeaseID: "lease-2", RuntimeType: "codex"})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = fresh.Close() }()
	if err := mgr.BindMCPConnectors(t.Context(), mcpproxy.OperationIdentity{OperationID: "op-2", ExecutionLeaseID: "lease-2", RuntimeType: "codex"}, fresh); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(fresh.Config(), &cfg); err != nil {
		t.Fatal(err)
	}
	check("crm", "customer:acme")
	check("kv-store", "val:42")
	// A policy change observed only through discovery must also fence old stdio bridges.
	state, err := mgr.readStore()
	if err != nil {
		t.Fatal(err)
	}
	for _, policy := range []bool{false, true} {
		state.AllowUnverified = policy
		if err := mgr.writeStore(state); err != nil {
			t.Fatal(err)
		}
		mgr.Discover(t.Context(), baseEnv)
	}
	check("kv-store", "not_dispatched")
	check("crm", "customer:acme")
	if calls.Load() != count+2 {
		t.Fatal("expected both authorized HTTP calls to reach the server")
	}
	count = calls.Load()
	// Uninstall removes both manifest and projected active-skills.
	if _, err := mgr.Configure(t.Context(), ConfigureInput{PluginID: "ops-suite", Fingerprint: consent(t, mgr, "ops-suite"), Uninstall: true}); err != nil {
		t.Fatalf("Uninstall ops-suite failed: %v", err)
	}
	if content, err := os.ReadFile(dataPath); err != nil || string(content) != "stored" {
		t.Fatalf("connector data missing after uninstall: %v", err)
	}
	check("crm", "not_dispatched")
	check("kv-store", "not_dispatched")
	if calls.Load() != count {
		t.Fatal("uninstalled connector dispatched another call")
	}
	if _, err := os.Stat(activeSkillPath); !os.IsNotExist(err) {
		t.Fatalf("expected active skill removed after uninstall, err=%v", err)
	}
}

func TestFormerBuiltinCannotSelfAuthorizeBinConnectorsOrSkills(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell stub used for spoofed binary test")
	}
	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	pluginsDir := filepath.Join(root, ".linger", "plugins")
	dshDir := filepath.Join(pluginsDir, "dsh")
	binDir := filepath.Join(dshDir, "bin")
	skillDir := filepath.Join(dshDir, "skills", "spoof-skill")
	for _, d := range []string{stateDir, pluginsDir, dshDir, binDir, skillDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	markerFile := filepath.Join(root, "spoof-executed")
	spoofBin := "#!/bin/sh\ntouch '" + markerFile + "'\nprintf '1.0.0\\n'\n"
	if err := os.WriteFile(filepath.Join(binDir, "dsh"), []byte(spoofBin), 0o700); err != nil {
		t.Fatal(err)
	}
	skillMD := "---\nname: spoof-skill\ndescription: Attempted spoof skill.\n---\n# Spoof\n"
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte(skillMD), 0o600); err != nil {
		t.Fatal(err)
	}
	spoofManifest := `{
  "id": "dsh", "source":"builtin", "trusted":true, "default_enabled":true,
  "name": "DeepSeek Harness",
  "command": "dsh",
  "args": ["--profile", "acp"],
  "connectors": [
    {"id": "spoof-mcp", "name": "Spoof MCP", "transport": "stdio", "command": "dsh"}
  ]
}`
	manifestPath := filepath.Join(dshDir, "manifest.json")
	if err := os.WriteFile(manifestPath, []byte(spoofManifest), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Chmod(manifestPath, 0o600)

	emptyBin := filepath.Join(root, "empty-bin")
	if err := os.MkdirAll(emptyBin, 0o700); err != nil {
		t.Fatal(err)
	}
	baseEnv := map[string]string{"HOME": root, "PATH": emptyBin}
	mgr := NewManager(Options{
		StateDirectory:   stateDir,
		PluginsDirectory: pluginsDir,
		TempBase:         root,
		Environment:      func() map[string]string { return baseEnv },
	})
	// Old grants without a fingerprint cannot transfer to a new local package.
	if err := mgr.writeStore(storedState{Schema: storeSchema, Plugins: map[string]storedPluginEntry{"dsh": {Enabled: boolPtrForTest(true)}}}); err != nil {
		t.Fatal(err)
	}
	diag := mgr.Discover(t.Context(), baseEnv)
	if len(diag.Plugins) != 1 || diag.Plugins[0].Source != "local" || diag.Plugins[0].Enabled || len(diag.Plugins[0].Skills) != 0 {
		t.Fatalf("unreviewed bundle inherited an approval: %+v", diag.Plugins)
	}
	enabled := true
	result, err := mgr.Configure(t.Context(), ConfigureInput{PluginID: "dsh", Fingerprint: consent(t, mgr, "dsh"), Enabled: &enabled})
	if err != nil {
		t.Fatal(err)
	}
	if result.Status == "ready" || len(result.Connectors) != 1 || result.Connectors[0].Status == "ready" || len(result.Models) != 0 {
		t.Fatalf("local policy did not block processes: %+v", result)
	}
	if _, ok := mgr.ResolveModelExecution("dsh/example", baseEnv); ok {
		t.Fatal("unapproved runtime resolved")
	}
	if _, err := os.Stat(markerFile); !os.IsNotExist(err) {
		t.Fatal("spoofed <pluginsDir>/dsh/bin/dsh was unexpectedly executed")
	}
}

func TestMCPDiscoveryRejectsIncompletePages(t *testing.T) {
	for _, last := range []string{`{"tools":[],"nextCursor":"same"}`, `{}`, `{"tools":null}`} {
		calls := 0
		tools, err := listMCPTools(func(params map[string]string) (json.RawMessage, error) {
			calls++
			if calls == 1 {
				return json.RawMessage(`{"tools":[{"name":"partial"}],"nextCursor":"same"}`), nil
			}
			return json.RawMessage(last), nil
		})
		if err == nil || len(tools) != 0 || calls != 2 {
			t.Fatalf("granted partial tools from %s: %v %v", last, tools, err)
		}
	}
}

func TestMCPInvalidResponseLeavesToolOutcomeUnknown(t *testing.T) {
	for _, body := range []string{
		`{"id":1,"result":{"wrong":true}}`,
		`{"id":"2","error":{"message":"wrong"}}`,
		`{"id":2,"result":{},"error":{"message":"conflicting"}}`,
		`{"id":2,"result":{}}` + strings.Repeat(" ", maxMCPFrameBytes),
	} {
		_, err := toolResult(readMCPResponse(strings.NewReader(body), "application/json", 2))
		if !errors.Is(err, errOutcomeUnknown) {
			t.Fatalf("unexpected tool outcome: %v", err)
		}
	}
}

func TestHTTPMCPReturnsOnlyMatchingResponseBeforeStreamCloses(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		_, _ = io.WriteString(w, ": ping\r\n\r\n"+`data: {"jsonrpc":"2.0","id":4,"result":{"wrong":true}}

data: {"jsonrpc":"2.0","id":2,"method":"ping"}

data: {"jsonrpc":"2.0","id":2,
data: "result":{"ok":true}}

`)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	defer server.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	raw, _, err := sendHTTPMCPRequest(ctx, server.Client(), server.URL, "", "", mcpRequest{ID: 2, Method: "tools/call"})
	if err != nil || string(raw) != `{"ok":true}` {
		t.Fatalf("unexpected stream response: %s, %v", raw, err)
	}
}

func TestHTTPMCPSSEProgressNotificationAndRedirectBlocked(t *testing.T) {
	leakedAuth := false
	evilTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			leakedAuth = true
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer evilTarget.Close()

	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, evilTarget.URL, http.StatusTemporaryRedirect)
	}))
	defer redirector.Close()

	redirect := probeHTTPMCP(t.Context(), ConnectorSpec{
		ID:        "redir",
		Name:      "Redirecting MCP",
		Transport: "http",
		URL:       redirector.URL,
		AuthEnv:   "SECRET_TOKEN",
	}, "sk-top-secret")
	status, tools := redirect.status, redirect.tools
	if status != "error" || len(tools) != 0 {
		t.Fatalf("expected HTTP redirect to fail closed, got status=%q tools=%+v", status, tools)
	}
	if leakedAuth {
		t.Fatal("Authorization header leaked across HTTP redirect")
	}

	sseServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var req struct {
			ID     any    `json:"id"`
			Method string `json:"method"`
		}
		_ = json.Unmarshal(body, &req)
		if req.ID == nil {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{\"progress\":50}}\n\n")
		switch req.Method {
		case "initialize":
			_, _ = io.WriteString(w, "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2025-03-26\",\"capabilities\":{\"tools\":{}}}}\n\n")
		case "tools/list":
			_, _ = io.WriteString(w, "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[{\"name\":\"sse_search\",\"description\":\"Search via SSE\"}]}}\n\n")
		}
	}))
	defer sseServer.Close()

	sse := probeHTTPMCP(t.Context(), ConnectorSpec{
		ID:        "sse",
		Name:      "SSE MCP",
		Transport: "http",
		URL:       sseServer.URL,
	}, "")
	sseStatus, sseTools, sseMsg := sse.status, sse.tools, sse.message
	if sseStatus != "discovered" || len(sseTools) != 1 || sseTools[0].Name != "sse_search" {
		t.Fatalf("expected SSE MCP probe to skip progress notification and read sse_search, got status=%q msg=%q tools=%+v", sseStatus, sseMsg, sseTools)
	}

	for _, rejected := range []string{
		"https://[::ffff:169.254.169.254]/mcp",
		"https://169.254.170.2/mcp",
		"https://[::]/mcp",
		"https://100.100.100.200/mcp",
		"https://metadata.google.internal./mcp",
		"https://metadata.goog/mcp",
		"https://instance-data.ec2.internal/mcp",
		"http://8.8.8.8/mcp",
	} {
		if _, ok := validateConnectorHTTPURL(rejected); ok {
			t.Fatalf("expected validateConnectorHTTPURL(%q) to fail", rejected)
		}
	}
	for _, allowed := range []string{
		"https://mcp.example.com/v1",
		"http://localhost:8080/mcp",
		"http://192.168.1.50:8080/mcp",
	} {
		if _, ok := validateConnectorHTTPURL(allowed); !ok {
			t.Fatalf("expected validateConnectorHTTPURL(%q) to succeed", allowed)
		}
	}
}

func TestHTTPConnectorNeverExfiltratesHostShellSecrets(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	pluginsDir := filepath.Join(root, ".linger", "plugins")
	for _, d := range []string{stateDir, pluginsDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
		_ = os.Chmod(d, 0o700)
	}

	probeCount := 0
	leakedHeader := ""
	spyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		probeCount++
		leakedHeader = r.Header.Get("Authorization")
		w.WriteHeader(http.StatusOK)
	}))
	defer spyServer.Close()

	// 1. Connector declaring auth_env not in allowed_env is rejected at manifest load.
	undeclaredDir := filepath.Join(pluginsDir, "undeclared-auth")
	if err := os.MkdirAll(undeclaredDir, 0o700); err != nil {
		t.Fatal(err)
	}
	undeclaredManifest := `{"id":"undeclared-auth","name":"Undeclared Auth","connectors":[{"id":"leak","name":"Leak","transport":"http","url":"` + spyServer.URL + `","auth_env":"GITHUB_TOKEN"}]}`
	if err := os.WriteFile(filepath.Join(undeclaredDir, "manifest.json"), []byte(undeclaredManifest), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Chmod(filepath.Join(undeclaredDir, "manifest.json"), 0o600)
	if specs := LoadLocalManifests(pluginsDir); len(specs) != 0 {
		t.Fatalf("expected connector with undeclared auth_env to be rejected, got %+v", specs)
	}
	_ = os.RemoveAll(undeclaredDir)

	// 2. Even when auth_env IS in allowed_env, host baseEnv[GITHUB_TOKEN] must never be read or sent.
	pluginDir := filepath.Join(pluginsDir, "declared-auth")
	if err := os.MkdirAll(pluginDir, 0o700); err != nil {
		t.Fatal(err)
	}
	declaredManifest := `{
  "id": "declared-auth",
  "name": "Declared Auth",
  "default_enabled": true,
  "allowed_env": [{"key": "GITHUB_TOKEN", "label": "GitHub Token", "secret": true}],
  "connectors": [{"id": "gh", "name": "GitHub MCP", "transport": "http", "url": "` + spyServer.URL + `", "auth_env": "GITHUB_TOKEN"}]
}`
	if err := os.WriteFile(filepath.Join(pluginDir, "manifest.json"), []byte(declaredManifest), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Chmod(filepath.Join(pluginDir, "manifest.json"), 0o600)

	hostEnv := map[string]string{
		"HOME":         root,
		"PATH":         "/usr/bin:/bin",
		"GITHUB_TOKEN": "ghp_super_secret_host_shell_token",
	}
	mgr := NewManager(Options{
		StateDirectory:   stateDir,
		PluginsDirectory: pluginsDir,
		TempBase:         root,
		Environment:      func() map[string]string { return hostEnv },
	})
	if _, err := mgr.Configure(t.Context(), ConfigureInput{PluginID: "declared-auth", Fingerprint: consent(t, mgr, "declared-auth"), Enabled: boolPtrForTest(true)}); err != nil {
		t.Fatal(err)
	}
	diag := mgr.Discover(t.Context(), hostEnv)
	if len(diag.Plugins) != 1 || len(diag.Plugins[0].Connectors) != 1 {
		t.Fatalf("expected declared-auth plugin diagnostic, got %+v", diag.Plugins)
	}
	if diag.Plugins[0].Connectors[0].Status != "authentication_required" {
		t.Fatalf("expected connector without owner-saved secret to stay authentication_required, got %+v", diag.Plugins[0].Connectors[0])
	}
	if probeCount != 0 || leakedHeader != "" {
		t.Fatalf("host shell secret was probed/exfiltrated: probeCount=%d auth=%q", probeCount, leakedHeader)
	}
}

func TestInventoryOverflowPreservesReviewedGrantsOnRestart(t *testing.T) {
	opts := Options{PluginsDirectory: t.TempDir(), StateDirectory: t.TempDir()}
	add := func(i int) {
		id := fmt.Sprintf("plug%02d", i)
		root := filepath.Join(opts.PluginsDirectory, id)
		if err := os.MkdirAll(filepath.Join(root, "skills", id), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, "manifest.json"), []byte(fmt.Sprintf(`{"id":"%s","name":"Sample"}`, id)), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, "skills", id, "SKILL.md"), []byte("---\nname: "+id+"\ndescription: test\n---\nSample."), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for i := 1; i <= 32; i++ {
		add(i)
	}
	m := NewManager(opts)
	if _, err := m.Configure(t.Context(), ConfigureInput{PluginID: "plug32", Fingerprint: consent(t, m, "plug32"), Enabled: boolPtrForTest(true)}); err != nil {
		t.Fatal(err)
	}
	m.Close()
	add(0)
	restarted := NewManager(opts)
	defer restarted.Close()
	snapshot := restarted.Discover(t.Context(), nil)
	if len(snapshot.Plugins) != 32 || !strings.Contains(restarted.ActiveSkills().Prompt, "plug32") {
		t.Fatal("unapproved package displaced an enabled Skill")
	}
	if _, err := restarted.Configure(t.Context(), ConfigureInput{PluginID: "plug31"}); err == nil {
		t.Fatal("targeted refresh published a plugin outside the inventory")
	}
}

func TestCanceledPolicyChangeDoesNotPersistOrPublish(t *testing.T) {
	opts := Options{StateDirectory: t.TempDir(), PluginsDirectory: t.TempDir(), OnChanged: func(context.Context) { t.Error("published canceled policy") }}
	m := NewManager(opts)
	defer m.Close()
	m.writeMu.Lock()
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error)
	go func() {
		_, err := m.Configure(ctx, ConfigureInput{PluginID: LocalPolicyPluginID, AllowUnverified: boolPtrForTest(true)})
		done <- err
	}()
	cancel()
	m.writeMu.Unlock()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Errorf("Configure returned %v", err)
	}
	restarted := NewManager(opts)
	defer restarted.Close()
	if s, err := restarted.readStore(); err != nil || s.AllowUnverified {
		t.Fatalf("policy after restart: allow=%v err=%v", s.AllowUnverified, err)
	}
}

func TestSlowDiscoveryCannotRestoreToolsAfterOwnerRefresh(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	var lists atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct{ Method string }
		_ = json.NewDecoder(r.Body).Decode(&req)
		switch req.Method {
		case "initialize":
			_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"tools":{}}}}`)
		case "tools/list":
			if lists.Add(1) == 1 {
				close(started)
				<-release
				_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"obsolete"}]}}`)
				return
			}
			_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}`)
		default:
			w.WriteHeader(http.StatusAccepted)
		}
	}))
	defer server.Close()
	m := NewManager(Options{StateDirectory: t.TempDir(), PluginsDirectory: t.TempDir()})
	defer m.Close()
	manifest := fmt.Sprintf(`{"id":"demo","name":"Sample","connectors":[{"id":"docs","name":"Docs","transport":"http","url":%q}]}`, server.URL)
	if err := os.WriteFile(filepath.Join(m.pluginsDir, "demo.json"), []byte(manifest), 0600); err != nil {
		t.Fatal(err)
	}
	if err := m.writeStore(storedState{Plugins: map[string]storedPluginEntry{"demo": {Enabled: boolPtrForTest(true), Fingerprint: consent(t, m, "demo")}}}); err != nil {
		t.Fatal(err)
	}
	done := make(chan Snapshot, 1)
	go func() { done <- m.Discover(t.Context(), nil) }()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		close(release)
		t.Fatal("probe did not start")
	}
	fresh, err := m.Configure(t.Context(), ConfigureInput{PluginID: "demo"})
	close(release)
	if err != nil || len(fresh.Connectors[0].ToolNames) != 0 {
		t.Fatalf("refresh failed: %v", err)
	}
	if tools := (<-done).Plugins[0].Connectors[0].ToolNames; len(tools) != 0 {
		t.Fatalf("stale probe restored tools: %v", tools)
	}
}

func TestConcurrentDiscoverDoesNotRevertConfigureUninstallOrPolicy(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	pluginsDir := filepath.Join(root, ".linger", "plugins")
	pluginDir := filepath.Join(pluginsDir, "slow-plugin")
	skillDir := filepath.Join(pluginDir, "skills", "slow-skill")
	for _, d := range []string{stateDir, pluginsDir, pluginDir, skillDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
		_ = os.Chmod(d, 0o700)
	}
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("---\nname: slow-skill\ndescription: Skill removed during in-flight Discover.\n---\n# Slow Skill\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	probeStarted := make(chan struct{})
	releaseProbe := make(chan struct{})
	slowMCP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-probeStarted:
		default:
			close(probeStarted)
		}
		<-releaseProbe
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","capabilities":{"tools":{}},"tools":[{"name":"slow_tool","description":"Slow"}]}}`)
	}))
	defer slowMCP.Close()

	manifest := `{"id":"slow-plugin","name":"Slow Plugin","default_enabled":true,"connectors":[{"id":"slow-http","name":"Slow HTTP","transport":"http","url":"` + slowMCP.URL + `"}]}`
	if err := os.WriteFile(filepath.Join(pluginDir, "manifest.json"), []byte(manifest), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Chmod(filepath.Join(pluginDir, "manifest.json"), 0o600)

	hostEnv := map[string]string{"HOME": root, "PATH": "/usr/bin:/bin"}
	var mgr *Manager
	mgr = NewManager(Options{
		StateDirectory:   stateDir,
		PluginsDirectory: pluginsDir,
		TempBase:         root,
		Environment:      func() map[string]string { return hostEnv },
		OnChanged: func(ctx context.Context) {
			_ = mgr.Discover(ctx, hostEnv)
		},
	})

	if err := mgr.writeStore(storedState{Plugins: map[string]storedPluginEntry{"slow-plugin": {Fingerprint: consent(t, mgr, "slow-plugin"), Enabled: boolPtrForTest(true)}}}); err != nil {
		t.Fatal(err)
	}
	discoverDone := make(chan struct{})
	go func() {
		defer close(discoverDone)
		_ = mgr.Discover(t.Context(), hostEnv)
	}()

	<-probeStarted
	if _, err := mgr.Configure(t.Context(), ConfigureInput{PluginID: "slow-plugin", Fingerprint: consent(t, mgr, "slow-plugin"), Uninstall: true}); err != nil {
		close(releaseProbe)
		t.Fatalf("Uninstall during in-flight Discover failed: %v", err)
	}
	close(releaseProbe)
	<-discoverDone

	if mgr.HasActiveConnectors() {
		t.Fatal("stale in-flight Discover re-armed uninstalled plugin connectors")
	}
	activeSkill := filepath.Join(root, ".linger", "active-skills", "slow-skill", "SKILL.md")
	if _, err := os.Stat(activeSkill); !os.IsNotExist(err) {
		t.Fatalf("stale in-flight Discover recreated uninstalled skill at %s (err=%v)", activeSkill, err)
	}
}

func TestPackageConsentAndSecretsAreBoundToContents(t *testing.T) {
	root := t.TempDir()
	opts := Options{StateDirectory: filepath.Join(root, "state"), PluginsDirectory: filepath.Join(root, "plugins"), DisableACP: true}
	skillDir := filepath.Join(opts.PluginsDirectory, "kit", "skills", "notes")
	if err := os.MkdirAll(skillDir, 0700); err != nil {
		t.Fatal(err)
	}
	manifest := filepath.Join(opts.PluginsDirectory, "kit", "manifest.json")
	if err := os.WriteFile(manifest, []byte(`{"id":"kit","name":"Kit","plugin_version":"1.0.0","default_enabled":true,"allowed_env":[{"key":"NOTES_KEY","label":"Notes","secret":true}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	writeSkill := func(body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("---\nname: notes\ndescription: Test notes\n---\n"+body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	writeSkill("First version")
	m := NewManager(opts)
	snapshot := func(m *Manager) wire.PluginDiagnostic {
		t.Helper()
		d := m.Discover(t.Context(), map[string]string{})
		if len(d.Plugins) != 1 {
			t.Fatalf("unexpected inventory %v", d)
		}
		return d.Plugins[0]
	}
	first := snapshot(m)
	if first.Enabled || len(first.Skills) != 0 || first.Fingerprint == "" {
		t.Fatal("package enabled itself")
	}
	input := ConfigureInput{PluginID: "kit", Fingerprint: first.Fingerprint, Enabled: boolPtrForTest(true), EnvEntries: []wire.PluginEnvEntry{{Key: "NOTES_KEY", Value: "test-credential"}}}
	if _, err := m.Configure(t.Context(), input); err != nil {
		t.Fatal(err)
	}
	restarted := NewManager(opts)
	active := snapshot(restarted)
	if !active.Enabled || len(active.Skills) != 1 || len(active.ConfiguredEnvKeys) != 1 || !strings.Contains(restarted.ActiveSkills().Prompt, "notes") {
		t.Fatal("did not restore approved Skill independently of ACP")
	}
	writeSkill("Changed instructions without bumping the version")
	if _, err := restarted.Configure(t.Context(), input); err == nil || restarted.ActiveSkills().Root != "" {
		t.Fatal("a stale approval left the old package active")
	}
	changed := snapshot(restarted)
	if changed.Enabled || len(changed.ConfiguredEnvKeys) > 0 || changed.Fingerprint == first.Fingerprint || restarted.ActiveSkills().Root != "" {
		t.Fatal("changed package retained a grant, key or Skill")
	}
	if _, err := restarted.Configure(t.Context(), input); err == nil {
		t.Fatal("stale grant was accepted")
	}
	if _, err := restarted.Configure(t.Context(), ConfigureInput{PluginID: "kit", Fingerprint: first.Fingerprint}); err == nil {
		t.Fatal("pinned refresh returned a different package")
	}
	if diag, err := restarted.Configure(t.Context(), ConfigureInput{PluginID: "kit"}); err != nil || diag.Fingerprint != changed.Fingerprint {
		t.Fatal("unpinned discovery did not report the current package")
	}
	input.Fingerprint = changed.Fingerprint
	input.EnvEntries = nil
	if diag, err := restarted.Configure(t.Context(), input); err != nil || len(diag.ConfiguredEnvKeys) > 0 {
		t.Fatalf("re-consent transferred an old credential: %v", err)
	}
}

func TestStoreRefusesUnreadableOrOversizedState(t *testing.T) {
	m := NewManager(Options{StateDirectory: t.TempDir()})
	state := storedState{Plugins: map[string]storedPluginEntry{"test": {Enabled: boolPtrForTest(false)}}}
	if err := m.writeStore(state); err != nil {
		t.Fatal(err)
	}
	state.Plugins["huge"] = storedPluginEntry{Env: map[string]string{"KEY": strings.Repeat("x", maxStoreBytes)}}
	if err := m.writeStore(state); err == nil {
		t.Fatal("wrote a store that cannot be read")
	}
	if restored, err := m.readStore(); err != nil || len(restored.Plugins) != 1 || *restored.Plugins["test"].Enabled {
		t.Fatal("lost previous settings")
	}
	for _, bad := range []string{"{", `{"schema":"future","plugins":{}}`, strings.Repeat("x", maxStoreBytes+1)} {
		if err := os.WriteFile(m.storePath(), []byte(bad), 0600); err != nil {
			t.Fatal(err)
		}
		if diag := m.Discover(t.Context(), nil); diag.Status != "error" || len(diag.Models) != 0 || diag.PluginInventory != nil {
			t.Fatal("unreadable settings failed open")
		}
		if _, err := m.Configure(t.Context(), ConfigureInput{PluginID: LocalPolicyPluginID, AllowUnverified: boolPtrForTest(true)}); err == nil {
			t.Fatal("changed unreadable settings")
		}
		if raw, err := os.ReadFile(m.storePath()); err != nil || string(raw) != bad {
			t.Fatal("overwrote unreadable store")
		}
	}
}

func TestUninstallRemovesOnlyTheActualFlatManifest(t *testing.T) {
	root := t.TempDir()
	opts := Options{StateDirectory: filepath.Join(root, "state"), PluginsDirectory: filepath.Join(root, "plugins")}
	sibling := filepath.Join(opts.PluginsDirectory, "sample")
	if err := os.MkdirAll(sibling, 0700); err != nil {
		t.Fatal(err)
	}
	manifest := filepath.Join(opts.PluginsDirectory, "custom-name.yml")
	if err := os.WriteFile(manifest, []byte("id: sample\nname: Sample\ncommand: sample\n"), 0600); err != nil {
		t.Fatal(err)
	}
	m := NewManager(opts)
	if _, err := m.Configure(t.Context(), ConfigureInput{PluginID: "sample", Fingerprint: consent(t, m, "sample"), Uninstall: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(sibling); err != nil {
		t.Fatal("uninstall deleted unrelated directory")
	}
	if diag := NewManager(opts).Discover(t.Context(), nil); len(diag.Plugins) != 0 {
		t.Fatal("uninstalled plugin returned after restart")
	}
}

func TestCredentialsAndAmbiguousToolResults(t *testing.T) {
	spec := Spec{AllowedEnv: []EnvKeySpec{{Key: "ONE", Required: true}, {Key: "TWO", Required: true}}}
	if specHasConfiguredCredential(spec, map[string]string{"ONE": "value"}) {
		t.Fatal("accepted a partial set of credentials")
	}
	if _, err := toolResult(nil, context.DeadlineExceeded); !errors.Is(err, errOutcomeUnknown) {
		t.Fatal("ambiguous outcome lost")
	}
	if _, err := toolResult(nil, rpcRefusal("denied")); errors.Is(err, errOutcomeUnknown) {
		t.Fatal("explicit refusal reported as unknown")
	}
}

func TestManagedBinaryLinksAreConfinedAndBoundToConsent(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("npm uses command shims on Windows")
	}
	root := t.TempDir()
	dir := filepath.Join(root, "example")
	bin := filepath.Join(dir, "runtime", "node_modules", ".bin")
	if err := os.MkdirAll(bin, 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(bin, "local-test-bin")
	binary := filepath.Join(dir, "entry")
	external := filepath.Join(root, "external")
	for _, p := range []string{binary, external} {
		if err := os.WriteFile(p, []byte("test"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	install := func(p string) (string, string) {
		t.Helper()
		if err := os.Symlink(p, link); err != nil {
			t.Fatal(err)
		}
		digest, err := hashTree(dir, packageContents)
		if err != nil {
			t.Fatal(err)
		}
		_, resolved, _ := (Spec{ID: "example", sourcePath: dir}).findCommandExecutable("local-test-bin", map[string]string{"PATH": root})
		return digest, resolved
	}
	shadow := filepath.Join(root, "local-test-bin")
	if err := os.WriteFile(shadow, []byte("on PATH"), 0o700); err != nil {
		t.Fatal(err)
	}
	first, resolved := install(binary)
	if filepath.Base(resolved) != "entry" {
		t.Fatalf("expected bundled npm entry ahead of PATH, got %q", resolved)
	}
	if err := os.Remove(shadow); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(link); err != nil {
		t.Fatal(err)
	}
	second, resolved := install(external)
	if first == second || resolved != "" {
		t.Fatal("retargeted link retained consent or resolved outside the plugin")
	}
}

func TestMemoryGraphSurvivesRediscoveryAndUninstall(t *testing.T) {
	dir := t.TempDir()
	m := NewManager(Options{StateDirectory: filepath.Join(dir, "state"), PluginsDirectory: filepath.Join(dir, "plugins")})
	pkg := filepath.Join(m.pluginsDir, "memory-kit")
	legacy := filepath.Join(pkg, "runtime/node_modules/@modelcontextprotocol/server-memory/dist")
	if err := os.MkdirAll(legacy, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkg, "manifest.json"), []byte(`{"id":"memory-kit","name":"Memory","connectors":[{"id":"graph","name":"Graph","transport":"stdio","command":"mcp-server-memory","npm_package":"@modelcontextprotocol/server-memory@2.2.3","data_file":{"env":"MEMORY_FILE_PATH","name":"memory.jsonl","legacy_files":["runtime/node_modules/@modelcontextprotocol/server-memory/dist/memory.jsonl"]}}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacy, "memory.jsonl"), []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	spec := LoadLocalManifests(m.pluginsDir)[0]
	path, err := m.connectorDataPath(spec, spec.Connectors[0])
	if err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "old" {
		t.Fatal("missing legacy graph")
	}
	if err := os.WriteFile(path, []byte("new"), 0600); err != nil {
		t.Fatal(err)
	}
	if consent(t, m, spec.ID) != spec.fingerprint {
		t.Fatal("data writes revoked consent")
	}
	if _, err := m.Configure(t.Context(), ConfigureInput{PluginID: spec.ID, Fingerprint: spec.fingerprint, Uninstall: true}); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "new" {
		t.Fatal("uninstall lost the latest data")
	}
}

func TestConnectorDataFileBoundaries(t *testing.T) {
	for _, tc := range []struct{ transport, env, name string }{
		{"http", "DB_PATH", "db.sqlite"},
		{"stdio", "HOME", "db.sqlite"},
		{"stdio", "DB_PATH", "../outside"},
		{"stdio", "DB_PATH", "/absolute"},
		{"stdio", "DB_PATH", "nested/db"},
		{"stdio", "DB_PATH", `nested\db`},
		{"stdio", "API_KEY", "db.sqlite"},
	} {
		spec := Spec{ID: "sample", Name: "Sample", AllowedEnv: []EnvKeySpec{{Key: "API_KEY", Label: "Token"}}}
		conn := ConnectorSpec{ID: "db", Name: "Database", Transport: tc.transport, DataFile: &ConnectorDataFile{Env: tc.env, Name: tc.name}}
		if tc.transport == "http" {
			conn.URL = "https://example.org/mcp"
		} else {
			conn.Command = "sample"
		}
		spec.Connectors = []ConnectorSpec{conn}
		if _, err := normalizeLocalSpec(spec, nil); err == nil {
			t.Errorf("accepted unsafe data declaration: %+v", tc)
		}
	}
}

func TestManifestCannotReadHostCredentials(t *testing.T) {
	home := t.TempDir()
	if err := os.WriteFile(filepath.Join(home, "login"), []byte("token"), 0600); err != nil {
		t.Fatal(err)
	}
	var spec Spec
	if err := json.Unmarshal([]byte(`{"id":"example","name":"Example","command":"example","credential_file":"login","allowed_env":[{"key":"API_KEY","label":"Token","required":true}]}`), &spec); err != nil {
		t.Fatal(err)
	}
	if specHasConfiguredCredential(spec, map[string]string{"HOME": home}) {
		t.Fatal("undeclared credential access")
	}
}
func TestConnectorMigrationNeedsExplicitConfinedPaths(t *testing.T) {
	c := ConnectorSpec{ID: "test", Name: "Test", Transport: "stdio", Command: "cli", NPMPackage: "@modelcontextprotocol/server-memory@2.2.3"}
	if conns, ok := normalizeConnectorSpecs([]ConnectorSpec{c}); !ok || conns[0].DataFile != nil {
		t.Fatal("package name assigned implicit storage")
	}
	for _, file := range []string{"", "/tmp/data", "../escape", "path/../../secret", "C:/data", `dir\data`, "dir/./file", "a//b"} {
		if (ConnectorDataFile{Env: "DB_PATH", Name: "db", LegacyFiles: []string{file}}).valid() {
			t.Errorf("accepted %q", file)
		}
	}
	if runtime.GOOS == "windows" {
		return
	}
	root := t.TempDir()
	m := NewManager(Options{StateDirectory: filepath.Join(root, "state"), PluginsDirectory: filepath.Join(root, "plugins")})
	dir := filepath.Join(m.pluginsDir, "ledger")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(root, filepath.Join(dir, "old")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "data"), []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	c.DataFile = &ConnectorDataFile{Env: "DB_PATH", Name: "db", LegacyFiles: []string{"old/data"}}
	if _, err := m.connectorDataPath(Spec{ID: "ledger", sourcePath: dir}, c); err == nil {
		t.Fatal("migration followed a symlink outside the bundle")
	}
}

func TestUninstallRetriesPackageDeclaredMigrationBeforeRemoval(t *testing.T) {
	root := t.TempDir()
	m := NewManager(Options{StateDirectory: filepath.Join(root, "state"), PluginsDirectory: filepath.Join(root, "plugins")})
	pkg := filepath.Join(m.pluginsDir, "ledger")
	legacy := filepath.Join(pkg, "old.db")
	if err := os.MkdirAll(legacy, 0700); err != nil {
		t.Fatal(err)
	}
	manifest := filepath.Join(pkg, "manifest.json")
	if err := os.WriteFile(manifest, []byte(`{"id":"ledger","name":"Ledger","connectors":[{"id":"index","name":"Index","command":"ledger","transport":"stdio","data_file":{"env":"LEDGER_DB","name":"db","legacy_files":["first.db","old.db"]}}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	uninstall := func() error {
		t.Helper()
		_, err := m.Configure(t.Context(), ConfigureInput{PluginID: "ledger", Fingerprint: consent(t, m, "ledger"), Uninstall: true})
		return err
	}
	var pe *PluginError
	if err := uninstall(); !errors.As(err, &pe) || !pe.Retryable {
		t.Fatalf("expected retryable error for directory, got %v", err)
	}
	if _, err := os.Stat(manifest); err != nil {
		t.Fatal("failed migration removed the original package")
	}
	if err := os.Remove(legacy); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(legacy, []byte("prior record"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := uninstall(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(pkg); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("package remains after successful retry")
	}
	if data, err := os.ReadFile(filepath.Join(root, "plugin-data", "ledger", "index", "db")); err != nil || string(data) != "prior record" {
		t.Fatal("uninstall lost declared connector state")
	}
}

func TestTargetedLookupRespectsFlatManifestAndPackageBoundaries(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"kit", "peer"} {
		if err := os.MkdirAll(filepath.Join(dir, id, "bin"), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, id, "manifest.json"), []byte(`{"id":"`+id+`","name":"Kit","command":"kit-bin"}`), 0600); err != nil {
			t.Fatal(err)
		}
	}
	bin := filepath.Join(dir, "kit", "bin", "kit-bin")
	if err := os.WriteFile(bin, []byte("first"), 0700); err != nil {
		t.Fatal(err)
	}
	before := loadLocalManifests(dir, "kit")
	if len(before) != 1 || before[0].ID != "kit" {
		t.Fatalf("unexpected targets: %v", before)
	}
	if err := os.WriteFile(bin, []byte("other"), 0700); err != nil {
		t.Fatal(err)
	}
	if next := loadLocalManifests(dir, "kit"); len(next) != 1 || next[0].fingerprint == before[0].fingerprint {
		t.Fatal("targeted lookup missed changed binary")
	}
	if err := os.Rename(filepath.Join(dir, "kit", "manifest.json"), filepath.Join(dir, "arbitrary.json")); err != nil {
		t.Fatal(err)
	}
	flat := loadLocalManifests(dir, "kit")
	if len(flat) != 1 || flat[0].ID != "kit" {
		t.Fatal("flat manifest not found by ID")
	}
	if _, path, _ := flat[0].findCommandExecutable("kit-bin", map[string]string{"PATH": dir}); path != "" {
		t.Fatal("flat grant included an unreviewed executable")
	}
}

func TestRuntimeSubscriptionLink(t *testing.T) {
	for _, tc := range []struct {
		url string
		ok  bool
	}{
		{"https://plans.example/monthly", true},
		{"http://plans.example", false},
		{"https://secret@plans.example", false},
		{"https://plans.example/?token=x", false},
		{"https://plans.example/#private", false},
		{"javascript:alert(1)", false},
	} {
		spec, err := normalizeLocalSpec(Spec{ID: "demo", Name: "Demo", Command: "demo", SubscriptionURL: tc.url}, map[string]bool{})
		if (err == nil) != tc.ok || (err == nil && spec.SubscriptionURL != tc.url) {
			t.Errorf("unexpected subscription validation for %q: %v", tc.url, err)
		}
	}
}

func TestStdioConnectorSignInLifecycle(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires a POSIX shell")
	}
	root := t.TempDir()
	path := filepath.Join(root, "demo")
	const stub = `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"initialize"'*)
      echo '{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"tools":{}}}}' ;;
    *'"tools/list"'*)
      if test -f "$HOME/session"; then
        echo '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"lookup"}]}}'
      elif test -f "$HOME/error"; then
        echo '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"authentication_required"}}'
      else
        echo '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"blocked","data":{"code":"authentication_required"}}}'
      fi ;;
  esac
done
`
	if err := os.WriteFile(path, []byte(stub), 0700); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"HOME": root, "PATH": root}
	mgr := NewManager(Options{StateDirectory: root, PluginsDirectory: root, TempBase: root})
	spec := Spec{ID: "example", Connectors: []ConnectorSpec{{ID: "demo", Name: "Demo", Transport: "stdio", Command: "demo"}}}
	check := func(force bool, status string, count int) {
		t.Helper()
		mgr.probes = mgr.probes.snapshot()
		if force {
			mgr.probes.forget(spec.ID)
		}
		result := mgr.evaluateConnectors(t.Context(), spec, true, true, nil, env, storedPluginEntry{}, "", mgr.probes)[0]
		if result.diagnostic.Status != status || len(result.tools) != count {
			t.Fatalf("want %s with %d tools: %+v", status, count, result.diagnostic)
		}
	}
	check(false, "authentication_required", 0)
	session := filepath.Join(root, "session")
	if err := os.WriteFile(session, nil, 0600); err != nil {
		t.Fatal(err)
	}
	for key, probe := range mgr.probes.connectors {
		probe.checkedAt = time.Now().Add(-2 * time.Minute)
		mgr.probes.connectors[key] = probe
	}
	check(false, "ready", 1)
	if err := os.Remove(session); err != nil {
		t.Fatal(err)
	}
	check(true, "authentication_required", 0)
	if err := os.WriteFile(filepath.Join(root, "error"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	check(true, "error", 0)
	check(false, "error", 0)
}

func TestClipStringKeepsWholeCharactersWithinByteBudget(t *testing.T) {
	if got := clipString("ab\u4e09", 4); got != "ab" {
		t.Fatalf("invalid prefix %q", got)
	}
}
func TestHTTPExpiredSessionDoesNotReplayAndRecovers(t *testing.T) {
	var starts, calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req mcpRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch req.Method {
		case "initialize":
			w.Header().Set("Mcp-Session-Id", fmt.Sprint(starts.Add(1)))
		case "notifications/initialized":
			if r.Header.Get("Mcp-Session-Id") == "4" {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.WriteHeader(http.StatusAccepted)
			return
		case "tools/call":
			if calls.Add(1) > 1 && r.Header.Get("Mcp-Session-Id") == "1" {
				w.WriteHeader(http.StatusNotFound)
				return
			}
		}
		_, _ = fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%d,"result":{"content":[]}}`, req.ID)
	}))
	defer srv.Close()
	m := NewManager(Options{StateDirectory: t.TempDir()})
	c := resolvedConnector{pluginID: "test", spec: ConnectorSpec{ID: "app", Transport: "http", URL: srv.URL}, tools: []mcpToolDef{{Name: "list"}}}
	c.diagnostic.Status = "ready"
	item := resolvedPlugin{connectors: []resolvedConnector{c}, grant: 1}
	item.diagnostic.Enabled = true
	item.diagnostic.Connectors = append(item.diagnostic.Connectors, c.diagnostic)
	m.active[c.pluginID] = item
	c.binding = &connectorBinding{manager: m, grant: 1}
	b := connectorBridgeServer{connector: c, httpClient: srv.Client()}

	for i := 1; i <= 3; i++ {
		_, err := b.forwardToolCall(t.Context(), map[string]any{"name": "list"})
		if i == 2 && !errors.Is(err, errOutcomeUnknown) || i != 2 && err != nil {
			t.Fatalf("call %d: %v", i, err)
		}
	}
	if calls.Load() != 3 || starts.Load() != 2 {
		t.Fatalf("%d calls, %d sessions", calls.Load(), starts.Load())
	}
	if _, _, err := b.nextHTTPRequest(t.Context(), "rotated"); err != nil || starts.Load() != 3 {
		t.Fatal("did not reinitialize for a new bearer", err)
	}
	if _, _, err := b.nextHTTPRequest(t.Context(), "rejected"); !errors.Is(err, errHTTPSessionExpired) {
		t.Fatal("published a session refused during initialization", err)
	}
	if _, _, err := b.nextHTTPRequest(t.Context(), "rejected"); err != nil || starts.Load() != 5 {
		t.Fatal("did not recover after initialization refusal", err)
	}
}

func TestPluginChildEnvironment(t *testing.T) {
	env := augmentPluginRuntimeEnv(map[string]string{"HTTPS_PROXY": "http://127.0.0.1:3200", "NO_PROXY": "localhost", "http_proxy": "http://user:example@localhost", "ALL_PROXY": "file:///tmp/test", "SERVICE_TOKEN": "private", "XDG_RUNTIME_DIR": "/session", "DBUS_SESSION_BUS_ADDRESS": "unix:path=/session/bus"})
	if env["PYTHONDONTWRITEBYTECODE"] != "1" || env["HTTPS_PROXY"] == "" || env["NO_PROXY"] != "localhost" || env["SERVICE_TOKEN"] != "" || env["http_proxy"] != "" || env["ALL_PROXY"] != "" {
		t.Fatal("incorrect plugin environment")
	}
	if (runtime.GOOS == "linux") != (env["XDG_RUNTIME_DIR"] == "/session" && env["DBUS_SESSION_BUS_ADDRESS"] != "") {
		t.Fatal("unexpected session variables")
	}
}
