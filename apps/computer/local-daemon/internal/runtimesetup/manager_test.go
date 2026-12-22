package runtimesetup

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestManagerInstallProgressAndWebOAuthLifecycle(t *testing.T) {
	dir := t.TempDir()
	codexBin := filepath.Join(dir, "codex")
	if err := os.WriteFile(codexBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}

	var discovered atomic.Value
	discovered.Store("not_installed")
	releaseLogin := make(chan struct{})
	var refreshed atomic.Int32
	var eventsMu sync.Mutex
	var events []wire.RuntimeSetupStatus

	manager := New(Options{
		OnEvent: func(status wire.RuntimeSetupStatus) {
			eventsMu.Lock()
			events = append(events, status)
			eventsMu.Unlock()
		},
		ResolveEnvironment: func() map[string]string {
			return map[string]string{"HOME": dir, "PATH": dir}
		},
		ResolveDiscoveryOptions: func() provider.DiscoveryOptions {
			return provider.DiscoveryOptions{ConfiguredPaths: map[string]string{"codex": codexBin}}
		},
		CurrentStatus: func(string) string {
			return discovered.Load().(string)
		},
		RefreshDiagnostics: func(context.Context) {
			refreshed.Add(1)
		},
		InstallRunner: func(_ context.Context, _ string, _ map[string]string, onProgress func(completed, total int64)) error {
			onProgress(256, 1024)
			onProgress(1024, 1024)
			discovered.Store("authentication_required")
			return nil
		},
		LoginStarter: func(_ context.Context, _ string, _ string, method string, _ map[string]string) (*OAuthSession, error) {
			return &OAuthSession{
				AuthURL:  "https://auth.openai.com/codex/device",
				UserCode: "ABCD-EFGH",
				Method:   "device",
				Wait: func() error {
					<-releaseLogin
					discovered.Store("ready")
					return nil
				},
				Stop: func() {},
			}, nil
		},
	})
	defer manager.Close()

	status, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "install"})
	if err != nil {
		t.Fatalf("install err=%v", err)
	}
	if status.Phase != "installing" {
		t.Fatalf("phase=%q want installing", status.Phase)
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		status, err = manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "status"})
		if err != nil {
			t.Fatal(err)
		}
		if status.Phase == "installed" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if status.Phase != "installed" {
		t.Fatalf("phase=%q want installed", status.Phase)
	}

	eventsMu.Lock()
	sawProgress := false
	for _, ev := range events {
		if ev.Phase == "installing" && ev.Progress != nil && ev.Progress.Completed == 256 && ev.Progress.Total != nil && *ev.Progress.Total == 1024 {
			sawProgress = true
		}
	}
	eventsMu.Unlock()
	if !sawProgress {
		t.Fatalf("expected progress event in %+v", events)
	}

	loginStatus, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "login", Method: "device"})
	if err != nil {
		t.Fatalf("login err=%v", err)
	}
	if loginStatus.Phase != "awaiting_oauth" || loginStatus.UserCode != "ABCD-EFGH" || loginStatus.AuthURL == "" {
		t.Fatalf("loginStatus=%+v", loginStatus)
	}

	close(releaseLogin)
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		status, err = manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "status"})
		if err != nil {
			t.Fatal(err)
		}
		if status.Phase == "ready" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if status.Phase != "ready" {
		t.Fatalf("phase=%q want ready", status.Phase)
	}
	if refreshed.Load() < 2 {
		t.Fatalf("refreshed=%d want >= 2", refreshed.Load())
	}
}

func TestManagerSubmitCodeAndCodexMethodSwitch(t *testing.T) {
	dir := t.TempDir()
	claudeBin := filepath.Join(dir, "claude")
	codexBin := filepath.Join(dir, "codex")
	for _, bin := range []string{claudeBin, codexBin} {
		if err := os.WriteFile(bin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatal(err)
		}
	}

	var receivedCode atomic.Value
	releaseClaude := make(chan struct{})
	var methodsMu sync.Mutex
	var methods []string

	manager := New(Options{
		ResolveEnvironment: func() map[string]string {
			return map[string]string{"HOME": dir, "PATH": dir}
		},
		ResolveDiscoveryOptions: func() provider.DiscoveryOptions {
			return provider.DiscoveryOptions{ConfiguredPaths: map[string]string{"claude": claudeBin, "codex": codexBin}}
		},
		CurrentStatus: func(string) string { return "authentication_required" },
		LoginStarter: func(_ context.Context, runtimeKind, _, method string, _ map[string]string) (*OAuthSession, error) {
			if runtimeKind == "claude" {
				return &OAuthSession{
					AuthURL:     "https://claude.com/cai/oauth/authorize?client_id=abc",
					AcceptsCode: true,
					Method:      "browser",
					SubmitCode: func(code string) error {
						receivedCode.Store(code)
						return nil
					},
					Wait: func() error { <-releaseClaude; return nil },
					Stop: func() {},
				}, nil
			}
			methodsMu.Lock()
			methods = append(methods, method)
			methodsMu.Unlock()
			if method == "device" {
				return &OAuthSession{
					AuthURL:  "https://auth.openai.com/codex/device",
					UserCode: "WXYZ-1234",
					Method:   "device",
					Wait:     func() error { <-releaseClaude; return nil },
					Stop:     func() {},
				}, nil
			}
			return &OAuthSession{
				AuthURL: "https://auth.openai.com/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback",
				Method:  "browser",
				Wait:    func() error { <-releaseClaude; return nil },
				Stop:    func() {},
			}, nil
		},
	})
	defer func() {
		close(releaseClaude)
		manager.Close()
	}()

	claudeStatus, err := manager.Act(context.Background(), ActRequest{Runtime: "claude", Action: "login"})
	if err != nil || claudeStatus.AcceptsCode == nil || !*claudeStatus.AcceptsCode {
		t.Fatalf("claude login status=%+v err=%v", claudeStatus, err)
	}
	if _, err := manager.Act(context.Background(), ActRequest{Runtime: "claude", Action: "submit_code", Code: "bad code with spaces"}); err == nil {
		t.Fatal("expected invalid authorization code to be rejected")
	}
	if _, err := manager.Act(context.Background(), ActRequest{Runtime: "claude", Action: "submit_code", Code: "abc_123#state"}); err != nil {
		t.Fatalf("submit_code err=%v", err)
	}
	if got, _ := receivedCode.Load().(string); got != "abc_123#state" {
		t.Fatalf("receivedCode = %q, want abc_123#state", got)
	}

	codexBrowser, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "login", Method: "browser"})
	if err != nil || codexBrowser.UserCode != "" {
		t.Fatalf("codex browser status=%+v err=%v", codexBrowser, err)
	}
	codexDevice, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "login", Method: "device"})
	if err != nil || codexDevice.UserCode != "WXYZ-1234" {
		t.Fatalf("codex device status=%+v err=%v", codexDevice, err)
	}
	methodsMu.Lock()
	defer methodsMu.Unlock()
	if len(methods) != 2 || methods[0] != "browser" || methods[1] != "device" {
		t.Fatalf("methods = %v, want [browser device]", methods)
	}
}

func TestManagerUpdateIncompatibleAntigravityRunsUpdaterWhenKitUnavailable(t *testing.T) {
	dir := t.TempDir()
	agyBin := filepath.Join(dir, "agy")
	if err := os.WriteFile(agyBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}

	var discovered atomic.Value
	discovered.Store("incompatible")
	var updatedExecutable atomic.Value
	var installCalled atomic.Bool

	manager := New(Options{
		ResolveEnvironment: func() map[string]string {
			return map[string]string{"HOME": dir, "PATH": dir}
		},
		CurrentExecutable: func(runtimeKind string) string {
			if runtimeKind == "antigravity" {
				return agyBin
			}
			return ""
		},
		CurrentStatus: func(string) string {
			return discovered.Load().(string)
		},
		RefreshDiagnostics: func(context.Context) {},
		InstallRunner: func(context.Context, string, map[string]string, func(int64, int64)) error {
			installCalled.Store(true)
			return nil
		},
		UpdateRunner: func(_ context.Context, _ string, executable string, _ map[string]string) error {
			updatedExecutable.Store(executable)
			discovered.Store("ready")
			return nil
		},
	})
	defer manager.Close()

	status, err := manager.Act(context.Background(), ActRequest{Runtime: "antigravity", Action: "install"})
	if err != nil {
		t.Fatalf("install err=%v", err)
	}
	if status.Phase != "installing" {
		t.Fatalf("phase=%q want installing", status.Phase)
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		status, err = manager.Act(context.Background(), ActRequest{Runtime: "antigravity", Action: "status"})
		if err != nil {
			t.Fatal(err)
		}
		if status.Phase == "ready" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if status.Phase != "ready" {
		t.Fatalf("phase=%q want ready", status.Phase)
	}
	if installCalled.Load() {
		t.Fatal("expected Antigravity updater to run instead of fresh install script")
	}
	if got, _ := updatedExecutable.Load().(string); got != agyBin {
		t.Fatalf("updated executable = %q, want %q", got, agyBin)
	}
}

func TestManagerFailsWhenUpdateLeavesRuntimeIncompatible(t *testing.T) {
	var discovered atomic.Value
	discovered.Store("incompatible")

	manager := New(Options{
		CurrentStatus: func(string) string {
			return discovered.Load().(string)
		},
		RefreshDiagnostics: func(context.Context) {},
		InstallRunner: func(context.Context, string, map[string]string, func(int64, int64)) error {
			return nil
		},
	})
	defer manager.Close()

	if _, err := manager.Act(context.Background(), ActRequest{Runtime: "claude", Action: "install"}); err != nil {
		t.Fatalf("install err=%v", err)
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		status, err := manager.Act(context.Background(), ActRequest{Runtime: "claude", Action: "status"})
		if err != nil {
			t.Fatal(err)
		}
		if status.Phase == "failed" {
			if status.Error == nil || status.Error.Code != "RUNTIME_UPDATE_FAILED" {
				t.Fatalf("error = %+v, want RUNTIME_UPDATE_FAILED", status.Error)
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("expected update that left runtime incompatible to report failed")
}

func TestValidAuthURLRestrictsHostsPathsAndRedirectURI(t *testing.T) {
	cases := []struct {
		runtime string
		method  string
		url     string
		want    bool
	}{
		{"claude", "browser", "https://claude.com/cai/oauth/authorize?client_id=abc", true},
		{"claude", "browser", "https://claude.ai/oauth/authorize", true},
		{"claude", "browser", "https://platform.claude.com/oauth/authorize", true},
		{"claude", "browser", "https://claude.ai/settings", false},
		{"claude", "browser", "http://claude.ai/oauth/authorize", false},
		{"claude", "browser", "https://user:pass@claude.ai/oauth/authorize", false},
		{"claude", "browser", "https://claude.ai:8443/oauth/authorize", false},
		{"claude", "browser", "https://evil.example/claude.ai", false},
		{"codex", "browser", "https://auth.openai.com/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback", true},
		{"codex", "browser", "https://auth.openai.com/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback", true},
		{"codex", "browser", "https://auth.openai.com/oauth/authorize?client_id=abc&redirect_uri=https%3A%2F%2Fevil.example%2Fcb", false},
		{"codex", "browser", "https://auth.openai.com/oauth/authorize?client_id=abc", false},
		{"codex", "browser", "https://auth.openai.com/codex/device", false},
		{"codex", "device", "https://auth.openai.com/codex/device", true},
		{"codex", "", "https://auth.openai.com/codex/device", true},
		{"codex", "device", "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback", false},
		{"codex", "browser", "javascript:alert(1)", false},
		{"codex", "browser", "https://evil.example/openai.com", false},
		{"pi", "browser", "https://auth.openai.com/oauth/authorize", false},
		{"pi", "browser", "https://github.com/login/device", false},
		{"antigravity", "browser", "https://accounts.google.com/o/oauth2/v2/auth", true},
		{"antigravity", "browser", "https://accounts.google.com/signin/oauth/v2/auth?client_id=abc", true},
		{"antigravity", "browser", "https://antigravity.google/docs/getting-started", false},
		{"antigravity", "browser", "https://sites.google.com/view/untrusted", false},
		{"antigravity", "browser", "https://docs.google.com/document/d/1", false},
		{"antigravity", "browser", "https://accounts.google.com/ServiceLogin", false},
		{"antigravity", "browser", "https://evil.example/google.com", false},
		{"unknown", "browser", "https://auth.openai.com/oauth/authorize", false},
	}
	for _, tc := range cases {
		if got := validAuthURL(tc.runtime, tc.method, tc.url); got != tc.want {
			t.Errorf("validAuthURL(%q, %q, %q) = %v, want %v", tc.runtime, tc.method, tc.url, got, tc.want)
		}
	}
}

func TestManagerRejectsAllActionsForPi(t *testing.T) {
	manager := New(Options{})
	defer manager.Close()
	for _, action := range []string{"status", "install", "update", "login", "cancel"} {
		_, err := manager.Act(context.Background(), ActRequest{Runtime: "pi", Action: action})
		var setupErr *SetupError
		if !errors.As(err, &setupErr) || setupErr.Code != "RUNTIME_SETUP_UNSUPPORTED" {
			t.Fatalf("action=%q: expected RUNTIME_SETUP_UNSUPPORTED, got %v", action, err)
		}
	}
}

func TestManagerRejectsDeviceMethodForNonCodex(t *testing.T) {
	manager := New(Options{})
	defer manager.Close()
	_, err := manager.Act(context.Background(), ActRequest{Runtime: "claude", Action: "login", Method: "device"})
	var setupErr *SetupError
	if !errors.As(err, &setupErr) || setupErr.Code != "RUNTIME_SETUP_INVALID" {
		t.Fatalf("expected RUNTIME_SETUP_INVALID, got %v", err)
	}
}

func TestWindowsBrowserCaptureHookUsesNativeExeWithoutCmdInjection(t *testing.T) {
	captureFile := filepath.Join(t.TempDir(), "dir!with&bangs", "url.txt")
	if err := os.MkdirAll(filepath.Dir(captureFile), 0o700); err != nil {
		t.Fatal(err)
	}
	rawURL := `https://auth.openai.com/oauth/authorize?client_id=abc&state=1!2&redirect_uri=http://localhost:1455/cb`
	handled, code := TryHandleBrowserCaptureHook(
		[]string{rawURL},
		[]string{browserCaptureEnvKey + "=" + captureFile},
	)
	if !handled || code != 0 {
		t.Fatalf("TryHandleBrowserCaptureHook = (%v, %d), want (true, 0)", handled, code)
	}
	got, err := os.ReadFile(captureFile)
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(string(got)) != rawURL {
		t.Fatalf("captured = %q, want %q", strings.TrimSpace(string(got)), rawURL)
	}
	if handled, _ := TryHandleBrowserCaptureHook([]string{"runtime-setup", "login"}, []string{browserCaptureEnvKey + "=" + captureFile}); handled {
		t.Fatal("normal daemon subcommand must not trigger browser capture hook")
	}
}

func TestManagerUpdateActionRunsWhenAlreadyReadyAndPreservesFailure(t *testing.T) {
	t.Run("update runs installer even while ready and resolves ready", func(t *testing.T) {
		ran := false
		refreshed := false
		manager := New(Options{
			CurrentStatus: func(string) string { return "ready" },
			InstallRunner: func(_ context.Context, runtimeKind string, _ map[string]string, onProgress func(int64, int64)) error {
				ran = runtimeKind == "codex"
				onProgress(512, 1024)
				return nil
			},
			RefreshDiagnostics: func(context.Context) { refreshed = true },
		})
		defer manager.Close()

		initial, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "update"})
		if err != nil || initial.Phase != "installing" {
			t.Fatalf("update initial = (%+v, %v), want installing", initial, err)
		}
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			st, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "status"})
			if err != nil {
				t.Fatal(err)
			}
			if st.Phase == "ready" {
				if !ran || !refreshed {
					t.Fatalf("expected ran=%v refreshed=%v", ran, refreshed)
				}
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("timed out waiting for ready update to finish")
	})

	t.Run("failed update on ready runtime stays visible via status instead of masking as ready", func(t *testing.T) {
		manager := New(Options{
			CurrentStatus: func(string) string { return "ready" },
			InstallRunner: func(context.Context, string, map[string]string, func(int64, int64)) error {
				return errors.New("network unreachable")
			},
		})
		defer manager.Close()

		if _, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "update"}); err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			st, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "status"})
			if err != nil {
				t.Fatal(err)
			}
			if st.Phase == "failed" {
				if st.Error == nil || st.Error.Code != "RUNTIME_UPDATE_FAILED" {
					t.Fatalf("unexpected error = %+v", st.Error)
				}
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("timed out waiting for failed update status")
	})
}

func TestExtractAntigravityAuthURL(t *testing.T) {
	osc8Bel := "prefix \x1b]8;id=1;https://accounts.google.com/o/oauth2/auth?client_id=abc&state=xyz\x07link\x1b]8;;\x07"
	if got := extractAntigravityAuthURL(osc8Bel); got != "https://accounts.google.com/o/oauth2/auth?client_id=abc&state=xyz" {
		t.Fatalf("osc8 BEL = %q", got)
	}
	osc8ST := "\x1b]8;;https://accounts.google.com/o/oauth2/auth?state=st\x1b\\link\x1b]8;;\x1b\\"
	if got := extractAntigravityAuthURL(osc8ST); got != "https://accounts.google.com/o/oauth2/auth?state=st" {
		t.Fatalf("osc8 ST = %q", got)
	}
	plainLine := "\x1b[32mhttps://accounts.google.com/o/oauth2/auth?state=plain\x1b[0m\r\n"
	if got := extractAntigravityAuthURL(plainLine); got != "https://accounts.google.com/o/oauth2/auth?state=plain" {
		t.Fatalf("plain line = %q", got)
	}
	if got := extractAntigravityAuthURL("https://accounts.google.com/o/oauth2/auth?partial"); got != "" {
		t.Fatalf("incomplete plain line should be ignored, got %q", got)
	}
	if got := extractAntigravityAuthURL("\x1b]8;;https://evil.example/oauth\x07x\x1b]8;;\x07"); got != "" {
		t.Fatalf("untrusted domain should be ignored, got %q", got)
	}
}

func TestStartAntigravityPTYOAuthCapturesOpenerAndAcceptsCode(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		t.Skip("PTY OAuth test runs on unix platforms")
	}
	dir := t.TempDir()
	codeFile := filepath.Join(dir, "submitted-code.txt")
	fakeAgy := filepath.Join(dir, "agy")
	script := "#!/bin/sh\n" +
		"if [ ! -t 0 ]; then\n" +
		"  echo 'no tty' >&2\n" +
		"  exit 1\n" +
		"fi\n" +
		"printf 'menu\\n'\n" +
		"IFS= read -r _choice\n" +
		"open 'https://accounts.google.com/o/oauth2/auth?client_id=test&state=abc'\n" +
		"IFS= read -r code\n" +
		"printf '%s' \"$code\" > " + shellSingleQuote(codeFile) + "\n" +
		"exit 0\n"
	if err := os.WriteFile(fakeAgy, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	session, err := startAntigravityOAuth(ctx, fakeAgy, map[string]string{
		"HOME": dir,
		"PATH": "/usr/bin:/bin",
	})
	if err != nil {
		t.Fatalf("startAntigravityOAuth failed: %v", err)
	}
	defer session.Stop()

	wantURL := "https://accounts.google.com/o/oauth2/auth?client_id=test&state=abc"
	if session.AuthURL != wantURL {
		t.Fatalf("AuthURL = %q, want %q", session.AuthURL, wantURL)
	}
	if !session.AcceptsCode {
		t.Fatal("expected AcceptsCode = true")
	}
	if !session.BrowserCaptured {
		t.Fatal("expected BrowserCaptured = true from open shim")
	}
	if err := session.SubmitCode("4/0A_FAKE_CODE_123"); err != nil {
		t.Fatalf("SubmitCode failed: %v", err)
	}
	if err := session.Wait(); err != nil {
		t.Fatalf("Wait failed: %v", err)
	}
	gotCode, err := os.ReadFile(codeFile)
	if err != nil {
		t.Fatalf("failed reading submitted code: %v", err)
	}
	if strings.TrimSpace(string(gotCode)) != "4/0A_FAKE_CODE_123" {
		t.Fatalf("submitted code = %q, want %q", string(gotCode), "4/0A_FAKE_CODE_123")
	}
}

func TestPosixBrowserCaptureHookSingleQuotesSpecialChars(t *testing.T) {
	capturePath := "/tmp/dir with $HOME `id` 'quote'/url.txt"
	name, content := unixBrowserCaptureHookContent(capturePath)
	if name != "capture-browser.sh" {
		t.Fatalf("name=%q want capture-browser.sh", name)
	}
	wantTarget := shellSingleQuote(capturePath)
	if !strings.Contains(content, "> "+wantTarget+"\n") {
		t.Fatalf("POSIX capture hook must single-quote capture path (%s), got:\n%s", wantTarget, content)
	}
}

func TestManagerLoginFailsWhenPostOAuthStatusRemainsUnauthenticated(t *testing.T) {
	dir := t.TempDir()
	claudeBin := filepath.Join(dir, "claude")
	if err := os.WriteFile(claudeBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	release := make(chan struct{})
	manager := New(Options{
		ResolveEnvironment: func() map[string]string { return map[string]string{"HOME": dir, "PATH": dir} },
		ResolveDiscoveryOptions: func() provider.DiscoveryOptions {
			return provider.DiscoveryOptions{ConfiguredPaths: map[string]string{"claude": claudeBin}}
		},
		CurrentStatus:      func(string) string { return "authentication_required" },
		RefreshDiagnostics: func(context.Context) {},
		LoginStarter: func(_ context.Context, _, _, _ string, _ map[string]string) (*OAuthSession, error) {
			return &OAuthSession{
				AuthURL: "https://claude.com/cai/oauth/authorize?client_id=abc",
				Method:  "browser",
				Wait:    func() error { <-release; return nil },
				Stop:    func() {},
			}, nil
		},
	})
	defer manager.Close()

	if _, err := manager.Act(context.Background(), ActRequest{Runtime: "claude", Action: "login"}); err != nil {
		t.Fatalf("login err=%v", err)
	}
	close(release)

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		st, err := manager.Act(context.Background(), ActRequest{Runtime: "claude", Action: "status"})
		if err != nil {
			t.Fatal(err)
		}
		if st.Phase == "failed" {
			if st.Error == nil || st.Error.Code != "RUNTIME_LOGIN_FAILED" {
				t.Fatalf("unexpected error = %+v, want RUNTIME_LOGIN_FAILED", st.Error)
			}
			return
		}
		if st.Phase == "ready" {
			t.Fatal("OAuth exit 0 while still authentication_required must not transition to ready")
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("timed out waiting for failed status after unauthenticated OAuth exit")
}

func TestManagerLoginHonorsCallerCancellationDuringStartup(t *testing.T) {
	dir := t.TempDir()
	codexBin := filepath.Join(dir, "codex")
	if err := os.WriteFile(codexBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	starterEntered := make(chan struct{})
	starterSawCancel := make(chan struct{})
	manager := New(Options{
		ResolveEnvironment: func() map[string]string { return map[string]string{"HOME": dir, "PATH": dir} },
		ResolveDiscoveryOptions: func() provider.DiscoveryOptions {
			return provider.DiscoveryOptions{ConfiguredPaths: map[string]string{"codex": codexBin}}
		},
		CurrentStatus: func(string) string { return "authentication_required" },
		LoginStarter: func(ctx context.Context, _, _, _ string, _ map[string]string) (*OAuthSession, error) {
			close(starterEntered)
			<-ctx.Done()
			close(starterSawCancel)
			return nil, ctx.Err()
		},
	})
	defer manager.Close()

	callerCtx, callerCancel := context.WithCancel(context.Background())
	go func() {
		<-starterEntered
		callerCancel()
	}()

	_, err := manager.Act(callerCtx, ActRequest{Runtime: "codex", Action: "login"})
	var setupErr *SetupError
	if !errors.As(err, &setupErr) || setupErr.Code != "RUNTIME_SETUP_CANCELED" {
		t.Fatalf("expected RUNTIME_SETUP_CANCELED, got %v", err)
	}
	select {
	case <-starterSawCancel:
	case <-time.After(time.Second):
		t.Fatal("expected LoginStarter context to cancel when caller context canceled")
	}
}

func TestManagerAntigravityPollingUsesLightweightProbe(t *testing.T) {
	dir := t.TempDir()
	agyBin := filepath.Join(dir, "agy")
	if err := os.WriteFile(agyBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	var probes atomic.Int32
	var refreshes atomic.Int32
	var status atomic.Value
	status.Store("authentication_required")
	stopped := make(chan struct{})
	var stopOnce sync.Once

	manager := New(Options{
		ResolveEnvironment: func() map[string]string { return map[string]string{"HOME": dir, "PATH": dir} },
		ResolveDiscoveryOptions: func() provider.DiscoveryOptions {
			return provider.DiscoveryOptions{ConfiguredPaths: map[string]string{"antigravity": agyBin}}
		},
		CurrentStatus: func(string) string { return status.Load().(string) },
		ProbeRuntimeReady: func(_ context.Context, runtimeKind string) bool {
			if runtimeKind != "antigravity" {
				return false
			}
			n := probes.Add(1)
			if n >= 2 {
				status.Store("ready")
				return true
			}
			return false
		},
		RefreshDiagnostics: func(context.Context) {
			refreshes.Add(1)
		},
		LoginStarter: func(_ context.Context, _, _, _ string, _ map[string]string) (*OAuthSession, error) {
			return &OAuthSession{
				AuthURL:     "https://accounts.google.com/o/oauth2/v2/auth?state=test",
				AcceptsCode: true,
				Method:      "browser",
				Wait: func() error {
					<-stopped
					return nil
				},
				Stop: func() {
					stopOnce.Do(func() { close(stopped) })
				},
			}, nil
		},
	})
	defer manager.Close()

	if _, err := manager.Act(context.Background(), ActRequest{Runtime: "antigravity", Action: "login"}); err != nil {
		t.Fatalf("login err=%v", err)
	}
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		st, err := manager.Act(context.Background(), ActRequest{Runtime: "antigravity", Action: "status"})
		if err != nil {
			t.Fatal(err)
		}
		if st.Phase == "ready" {
			if probes.Load() < 2 {
				t.Fatalf("expected >= 2 lightweight probes, got %d", probes.Load())
			}
			if refreshes.Load() != 1 {
				t.Fatalf("expected exactly 1 full RefreshDiagnostics after auth ready, got %d", refreshes.Load())
			}
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("timed out waiting for Antigravity lightweight auth poll to complete")
}

func TestManagerInstallReprobesErrorStatusBeforeReinstalling(t *testing.T) {
	var status atomic.Value
	status.Store("error")
	var installCalled atomic.Bool
	manager := New(Options{
		CurrentStatus: func(string) string { return status.Load().(string) },
		RefreshDiagnostics: func(context.Context) {
			status.Store("ready")
		},
		InstallRunner: func(context.Context, string, map[string]string, func(int64, int64)) error {
			installCalled.Store(true)
			return nil
		},
	})
	defer manager.Close()

	got, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "install"})
	if err != nil {
		t.Fatalf("install err=%v", err)
	}
	if got.Phase != "ready" {
		t.Fatalf("phase=%q want ready after re-probe", got.Phase)
	}
	if installCalled.Load() {
		t.Fatal("expected re-probe to detect ready Codex without invoking installer")
	}
}

func TestManagerCancelDuringLoginStartupCancelsPendingJob(t *testing.T) {
	dir := t.TempDir()
	codexBin := filepath.Join(dir, "codex")
	if err := os.WriteFile(codexBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	starterEntered := make(chan struct{})
	starterSawCancel := make(chan struct{})
	var firstStopped atomic.Bool

	manager := New(Options{
		ResolveEnvironment: func() map[string]string { return map[string]string{"HOME": dir, "PATH": dir} },
		ResolveDiscoveryOptions: func() provider.DiscoveryOptions {
			return provider.DiscoveryOptions{ConfiguredPaths: map[string]string{"codex": codexBin}}
		},
		CurrentStatus: func(string) string { return "authentication_required" },
		LoginStarter: func(ctx context.Context, _, _, _ string, _ map[string]string) (*OAuthSession, error) {
			close(starterEntered)
			<-ctx.Done()
			close(starterSawCancel)
			// Simulate a starter that raced to create a session just before observing cancel.
			return &OAuthSession{
				AuthURL: "https://auth.openai.com/codex/device",
				Method:  "device",
				Stop:    func() { firstStopped.Store(true) },
			}, nil
		},
	})
	defer manager.Close()

	errCh := make(chan error, 1)
	go func() {
		_, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "login", Method: "device"})
		errCh <- err
	}()

	<-starterEntered
	// Status while starter is running should report the discovered installed
	// state rather than a placeholder idle phase.
	st, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "status"})
	if err != nil || st.Phase != "installed" {
		t.Fatalf("status during startup = %+v err=%v, want installed", st, err)
	}

	if _, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "cancel"}); err != nil {
		t.Fatalf("cancel err=%v", err)
	}
	select {
	case <-starterSawCancel:
	case <-time.After(time.Second):
		t.Fatal("expected cancel action to cancel LoginStarter context during startup")
	}
	var setupErr *SetupError
	if err := <-errCh; !errors.As(err, &setupErr) || setupErr.Code != "RUNTIME_SETUP_CANCELED" {
		t.Fatalf("expected RUNTIME_SETUP_CANCELED, got %v", err)
	}
	if !firstStopped.Load() {
		t.Fatal("expected session returned after cancel to be stopped immediately")
	}
	if after, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "status"}); err != nil || after.Phase != "installed" {
		t.Fatalf("status after cancel = %+v err=%v, want installed", after, err)
	}
}

func TestManagerConcurrentLoginCancelsPreviousStartupWithoutOverwriting(t *testing.T) {
	dir := t.TempDir()
	codexBin := filepath.Join(dir, "codex")
	if err := os.WriteFile(codexBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	firstEntered := make(chan struct{})
	firstSawCancel := make(chan struct{})
	releaseSecond := make(chan struct{})
	var firstStopped atomic.Bool
	var callNum atomic.Int32

	manager := New(Options{
		ResolveEnvironment: func() map[string]string { return map[string]string{"HOME": dir, "PATH": dir} },
		ResolveDiscoveryOptions: func() provider.DiscoveryOptions {
			return provider.DiscoveryOptions{ConfiguredPaths: map[string]string{"codex": codexBin}}
		},
		CurrentStatus: func(string) string { return "authentication_required" },
		LoginStarter: func(ctx context.Context, _, _, method string, _ map[string]string) (*OAuthSession, error) {
			if callNum.Add(1) == 1 {
				close(firstEntered)
				<-ctx.Done()
				close(firstSawCancel)
				return &OAuthSession{
					AuthURL:  "https://auth.openai.com/codex/device",
					UserCode: "OLD1-0000",
					Method:   "device",
					Stop:     func() { firstStopped.Store(true) },
				}, nil
			}
			return &OAuthSession{
				AuthURL:  "https://auth.openai.com/codex/device",
				UserCode: "NEW2-9999",
				Method:   method,
				Wait:     func() error { <-releaseSecond; return nil },
				Stop:     func() {},
			}, nil
		},
	})
	defer func() {
		close(releaseSecond)
		manager.Close()
	}()

	firstErrCh := make(chan error, 1)
	go func() {
		_, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "login", Method: "device"})
		firstErrCh <- err
	}()

	<-firstEntered
	secondStatus, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "login", Method: "device"})
	if err != nil || secondStatus.Phase != "awaiting_oauth" || secondStatus.UserCode != "NEW2-9999" {
		t.Fatalf("second login status=%+v err=%v", secondStatus, err)
	}
	select {
	case <-firstSawCancel:
	case <-time.After(time.Second):
		t.Fatal("expected second login to cancel first pending starter")
	}
	var setupErr *SetupError
	if err := <-firstErrCh; !errors.As(err, &setupErr) || setupErr.Code != "RUNTIME_SETUP_CANCELED" {
		t.Fatalf("expected first login to return RUNTIME_SETUP_CANCELED, got %v", err)
	}
	if !firstStopped.Load() {
		t.Fatal("expected superseded starter session to be stopped immediately")
	}
	current, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "status"})
	if err != nil || current.Phase != "awaiting_oauth" || current.UserCode != "NEW2-9999" {
		t.Fatalf("current status = %+v err=%v, want second login preserved", current, err)
	}
}

func TestExtractAntigravityAuthURLIgnoresNonOAuthLinks(t *testing.T) {
	output := "Docs: https://antigravity.google/docs/getting-started\r\n" +
		"Visit https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&state=123\r\n"
	want := "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&state=123"
	if got := extractAntigravityAuthURL(output); got != want {
		t.Fatalf("extractAntigravityAuthURL = %q, want %q", got, want)
	}
}

func TestWaitForOAuthURLCallsOnFoundBeforeGraceWindow(t *testing.T) {
	foundCh := make(chan parsedOAuth, 2)
	exitedCh := make(chan struct{})
	onFoundCh := make(chan struct{}, 1)

	foundCh <- parsedOAuth{authURL: "https://accounts.google.com/o/oauth2/v2/auth?state=pty"}

	resultCh := make(chan parsedOAuth, 1)
	errCh := make(chan error, 1)
	go func() {
		res, err := waitForOAuthURL(
			context.Background(),
			foundCh,
			exitedCh,
			true,
			func() {
				select {
				case onFoundCh <- struct{}{}:
				default:
				}
			},
			func() error { return nil },
		)
		if err != nil {
			errCh <- err
			return
		}
		resultCh <- res
	}()

	select {
	case <-onFoundCh:
	case <-time.After(300 * time.Millisecond):
		t.Fatal("expected onFound to fire immediately before the 1.5s grace window")
	}

	// Delivering the hook URL resolves waitForOAuthURL right away without waiting the full grace window.
	foundCh <- parsedOAuth{authURL: "https://accounts.google.com/o/oauth2/v2/auth?state=hook", fromHook: true}
	select {
	case err := <-errCh:
		t.Fatalf("waitForOAuthURL error: %v", err)
	case res := <-resultCh:
		if !res.fromHook || !strings.Contains(res.authURL, "state=hook") {
			t.Fatalf("unexpected result: %+v", res)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("timed out waiting for hook URL result")
	}
}

func TestValidAuthURLRejectsTraversalAndOverlongURLs(t *testing.T) {
	if validAuthURL("antigravity", "browser", "https://accounts.google.com/o/oauth2/../../arbitrary") {
		t.Fatal("must reject path traversal in antigravity auth URL")
	}
	if validAuthURL("claude", "browser", "https://claude.ai/oauth/%2e%2e/evil") {
		t.Fatal("must reject percent-encoded dot segments in claude auth URL")
	}
	overlong := "https://accounts.google.com/o/oauth2/v2/auth?state=" + strings.Repeat("a", maxAuthURLLength)
	if validAuthURL("antigravity", "browser", overlong) {
		t.Fatal("must reject auth URLs exceeding maxAuthURLLength")
	}
}

func TestScanOAuthStreamHandlesOSC8AndDrainsLinesOver64KiB(t *testing.T) {
	pr, pw, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = pr.Close() }()

	foundCh := make(chan parsedOAuth, 4)
	done := make(chan struct{})
	go func() {
		defer close(done)
		scanOAuthStream(pr, "claude", "browser", foundCh)
	}()

	oscURL := "https://claude.com/cai/oauth/authorize?client_id=test"
	longTail := strings.Repeat("x", 2*1024*1024) + "\n"
	writeDone := make(chan error, 1)
	go func() {
		if _, werr := pw.Write([]byte("\x1b]8;;" + oscURL + "\x07Sign in\x1b]8;;\x07\n")); werr != nil {
			writeDone <- werr
			return
		}
		// Write > 1 MiB single line without panic or pipe deadlock.
		_, werr := pw.Write([]byte(longTail))
		_ = pw.Close()
		writeDone <- werr
	}()

	select {
	case res := <-foundCh:
		if res.authURL != oscURL {
			t.Fatalf("authURL = %q, want %q", res.authURL, oscURL)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OSC-8 URL")
	}
	select {
	case werr := <-writeDone:
		if werr != nil {
			t.Fatalf("writer failed: %v", werr)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("writer deadlocked on >64 KiB output line")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("scanOAuthStream did not exit after EOF")
	}
}

func TestManagerStatusDoesNotKillCodexCallbackProcessBeforeExit(t *testing.T) {
	dir := t.TempDir()
	codexBin := filepath.Join(dir, "codex")
	if err := os.WriteFile(codexBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	var discovered atomic.Value
	discovered.Store("authentication_required")
	var stopped atomic.Bool
	release := make(chan struct{})

	manager := New(Options{
		ResolveEnvironment: func() map[string]string { return map[string]string{"HOME": dir, "PATH": dir} },
		ResolveDiscoveryOptions: func() provider.DiscoveryOptions {
			return provider.DiscoveryOptions{ConfiguredPaths: map[string]string{"codex": codexBin}}
		},
		CurrentStatus: func(string) string { return discovered.Load().(string) },
		LoginStarter: func(_ context.Context, _, _, _ string, _ map[string]string) (*OAuthSession, error) {
			return &OAuthSession{
				AuthURL: "https://auth.openai.com/oauth/authorize?redirect_uri=http://localhost:1455/auth/callback",
				Method:  "browser",
				Wait:    func() error { <-release; return nil },
				Stop:    func() { stopped.Store(true) },
			}, nil
		},
	})
	defer func() {
		close(release)
		manager.Close()
	}()

	if _, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "login", Method: "browser"}); err != nil {
		t.Fatalf("login err=%v", err)
	}
	// Simulate credentials hitting disk before Codex finishes responding to localhost callback.
	discovered.Store("ready")
	st, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "status"})
	if err != nil || st.Phase != "ready" {
		t.Fatalf("status = (%+v, %v), want ready", st, err)
	}
	if stopped.Load() {
		t.Fatal("read-only status poll must not kill Codex while finishing its localhost callback HTTP response")
	}
}

func TestEnsureRuntimeConfigDirCreatesMissingDirBeforeOAuthLogin(t *testing.T) {
	t.Run("creates missing CODEX_HOME and CLAUDE_CONFIG_DIR privately", func(t *testing.T) {
		root := t.TempDir()
		codexHome := filepath.Join(root, "fresh-home", ".codex")
		if err := ensureRuntimeConfigDir("codex", map[string]string{"CODEX_HOME": codexHome}); err != nil {
			t.Fatalf("ensureRuntimeConfigDir(codex) err = %v", err)
		}
		info, err := os.Stat(codexHome)
		if err != nil || !info.IsDir() {
			t.Fatalf("stat(%q) = (%v, %v), want created directory", codexHome, info, err)
		}
		if runtime.GOOS != "windows" && info.Mode().Perm() != 0o700 {
			t.Fatalf("perm = %#o, want 0700", info.Mode().Perm())
		}

		claudeDir := filepath.Join(root, "fresh-home", ".claude")
		if err := ensureRuntimeConfigDir("claude", map[string]string{"claude_config_dir": claudeDir}); err != nil {
			t.Fatalf("ensureRuntimeConfigDir(claude) err = %v", err)
		}
		if claudeInfo, statErr := os.Stat(claudeDir); statErr != nil || !claudeInfo.IsDir() {
			t.Fatalf("stat(%q) = (%v, %v), want created directory", claudeDir, claudeInfo, statErr)
		}
	})

	t.Run("preserves valid dotfile symlink and rejects regular file or dangling symlink", func(t *testing.T) {
		root := t.TempDir()
		fileCollision := filepath.Join(root, "not-a-dir")
		if err := os.WriteFile(fileCollision, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := ensureRuntimeConfigDir("codex", map[string]string{"CODEX_HOME": fileCollision}); err == nil {
			t.Fatal("expected error when CODEX_HOME points to a regular file")
		}

		if runtime.GOOS != "windows" {
			targetDir := filepath.Join(root, "dotfiles-codex")
			if err := os.MkdirAll(targetDir, 0o755); err != nil {
				t.Fatal(err)
			}
			validLink := filepath.Join(root, "linked-codex")
			if err := os.Symlink(targetDir, validLink); err != nil {
				t.Fatal(err)
			}
			if err := ensureRuntimeConfigDir("codex", map[string]string{"CODEX_HOME": validLink}); err != nil {
				t.Fatalf("valid symlink should be preserved, got %v", err)
			}

			danglingLink := filepath.Join(root, "dangling-codex")
			if err := os.Symlink(filepath.Join(root, "missing-target"), danglingLink); err != nil {
				t.Fatal(err)
			}
			if err := ensureRuntimeConfigDir("codex", map[string]string{"CODEX_HOME": danglingLink}); err == nil {
				t.Fatal("expected error when CODEX_HOME is a dangling symlink")
			}
		}
	})

	if runtime.GOOS != "windows" {
		t.Run("startOAuthFlow creates missing CODEX_HOME before spawning codex login", func(t *testing.T) {
			root := t.TempDir()
			codexHome := filepath.Join(root, "uninitialized", ".codex")
			codexBin := filepath.Join(root, "codex")
			script := "#!/bin/sh\nif [ ! -d \"$CODEX_HOME\" ]; then\n  echo \"CODEX_HOME does not exist\" >&2\n  exit 1\nfi\necho 'https://auth.openai.com/codex/device'\necho 'ABCD-12345'\nsleep 5\n"
			if err := os.WriteFile(codexBin, []byte(script), 0o700); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			session, err := startOAuthFlow(ctx, "codex", codexBin, "device", map[string]string{
				"HOME":       root,
				"CODEX_HOME": codexHome,
			})
			if err != nil {
				t.Fatalf("startOAuthFlow failed with missing CODEX_HOME: %v", err)
			}
			defer session.Stop()
			if session.AuthURL != "https://auth.openai.com/codex/device" || session.UserCode != "ABCD-12345" {
				t.Fatalf("unexpected session = %+v", session)
			}
		})
	}
}
