package native

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/finalpath"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestAntigravityHookEndpointWritesHooksConfigAndRoutesBySession(t *testing.T) {
	if AntigravityHookTimeout != 15*time.Second {
		t.Fatalf("AntigravityHookTimeout = %v, want 15s", AntigravityHookTimeout)
	}
	ep, err := newAntigravityHookEndpoint("/opt/linger/daemon's-bin", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ep.Close() })

	hooksPath := filepath.Join(ep.Dir(), ".agents", "hooks.json")
	raw, err := os.ReadFile(hooksPath)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]map[string][]map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("hooks.json is invalid JSON: %v", err)
	}
	entry := doc["linger-steer"]
	if len(entry["PreInvocation"]) != 1 || len(entry["Stop"]) != 1 || len(entry["PreToolUse"]) == 0 {
		t.Fatalf("unexpected hooks.json structure: %s", raw)
	}
	for _, hook := range entry["PreToolUse"] {
		nested, _ := hook["hooks"].([]any)
		if len(nested) != 1 {
			t.Fatalf("unexpected PreToolUse hooks: %v", hook)
		}
		cmd, _ := nested[0].(map[string]any)["command"].(string)
		if !strings.Contains(cmd, ep.URL()+"?tool="+hook["matcher"].(string)) {
			t.Fatalf("PreToolUse hook command=%q missing tool matcher", cmd)
		}
	}
	cmd, _ := entry["PreInvocation"][0]["command"].(string)
	if !strings.Contains(cmd, "antigravity-hook") || !strings.Contains(cmd, ep.URL()) || strings.Contains(cmd, "?tool=") {
		t.Fatalf("hook command=%q unexpected for PreInvocation URL %q", cmd, ep.URL())
	}

	// Unregistered sessions fail open with {} for PreInvocation and {"decision":"allow"} for PreToolUse.
	var out bytes.Buffer
	code := AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreInvocation","conversationId":"unknown","invocationNum":1}`), &out, ep.URL(), nil)
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("unregistered PreInvocation code=%d out=%q", code, out.String())
	}
	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreToolUse","conversationId":"unknown","toolCall":{"name":"run_command"}}`), &out, ep.URL(), nil)
	if code != 0 || strings.TrimSpace(out.String()) != `{"decision":"allow"}` {
		t.Fatalf("unregistered PreToolUse code=%d out=%q", code, out.String())
	}
	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreToolUse"}`), &out, ep.URL(), nil)
	if code != 0 || strings.TrimSpace(out.String()) != `{"decision":"allow"}` {
		t.Fatalf("missing conversationId PreToolUse code=%d out=%q", code, out.String())
	}

	// Registered session receives the event and returns injectSteps; empty PreToolUse decision defaults to allow.
	var seenReq AntigravityHookRequest
	unreg := ep.Register("sess-1", "", func(_ context.Context, req AntigravityHookRequest) AntigravityHookResponse {
		seenReq = req
		if req.HookEventName == "PreInvocation" {
			return AntigravityHookResponse{
				InjectSteps: []AntigravityInjectStep{{UserMessage: "change direction"}},
			}
		}
		return AntigravityHookResponse{}
	})
	defer unreg()

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreInvocation","conversationId":"sess-1","invocationNum":2}`), &out, ep.URL(), nil)
	if code != 0 {
		t.Fatalf("registered hook exit code=%d", code)
	}
	if seenReq.ConversationID != "sess-1" || seenReq.InvocationNum != 2 || seenReq.HookEventName != "PreInvocation" {
		t.Fatalf("seenReq=%+v", seenReq)
	}
	var resp AntigravityHookResponse
	if err := json.Unmarshal(out.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal response %q: %v", out.String(), err)
	}
	if len(resp.InjectSteps) != 1 || resp.InjectSteps[0].UserMessage != "change direction" {
		t.Fatalf("resp=%+v", resp)
	}

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreToolUse","conversationId":"sess-1","toolCall":{"name":"run_command"}}`), &out, ep.URL(), nil)
	if code != 0 || strings.TrimSpace(out.String()) != `{"decision":"allow"}` {
		t.Fatalf("empty PreToolUse response should default to allow: code=%d out=%q", code, out.String())
	}

	// After unregistering, the session fails open again.
	unreg()
	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"Stop","conversationId":"sess-1","fullyIdle":false}`), &out, ep.URL(), nil)
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("after unregister code=%d out=%q", code, out.String())
	}
}

func TestAntigravityRunHookFailsOpenAndSupportsDenyTools(t *testing.T) {
	ep, err := newAntigravityHookEndpoint("/bin/daemon", "")
	if err != nil {
		t.Fatal(err)
	}
	url := ep.URL()
	_ = ep.Close()

	var out bytes.Buffer
	code := AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreInvocation","conversationId":"sess-1"}`), &out, url, nil)
	if code != 0 || out.String() != "{}\n" {
		t.Fatalf("unreachable PreInvocation hook code=%d out=%q", code, out.String())
	}

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreToolUse","conversationId":"sess-1"}`), &out, url, nil)
	if code != 0 || out.String() != "{\"decision\":\"allow\"}\n" {
		t.Fatalf("unreachable PreToolUse hook code=%d out=%q", code, out.String())
	}

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreToolUse"}`), &out, "https://example.com/not-loopback", nil)
	if code != 0 || out.String() != "{\"decision\":\"allow\"}\n" {
		t.Fatalf("non-loopback PreToolUse hook code=%d out=%q", code, out.String())
	}

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{}`), &out, "http://127.0.0.1:1/bad", nil)
	if code != 0 || out.String() != "{}\n" {
		t.Fatalf("closed port hook code=%d out=%q", code, out.String())
	}

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{}`), &out, "https://example.com/not-loopback", nil)
	if code != 0 || out.String() != "{}\n" {
		t.Fatalf("non-loopback hook code=%d out=%q", code, out.String())
	}

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreToolUse","toolCall":{"name":"run_command"}}`), &out, antigravityHookDenyToolsArg, nil)
	var denyResp AntigravityHookResponse
	if code != 0 || json.Unmarshal(out.Bytes(), &denyResp) != nil || denyResp.Decision != "deny" ||
		!strings.Contains(denyResp.Reason, "Do not call any tools") {
		t.Fatalf("deny-tools hook code=%d out=%q", code, out.String())
	}

	// --deny-tools-allow-finish allows only the structured-output `finish` tool
	// and fails closed on every other tool or malformed input.
	for _, tc := range []struct {
		name         string
		stdin        string
		wantDecision string
	}{
		{name: "allow_finish", stdin: `{"hookEventName":"PreToolUse","toolCall":{"name":"finish"}}`, wantDecision: "allow"},
		{name: "allow_finish_case", stdin: `{"hookEventName":"PreToolUse","toolCall":{"name":" FINISH "}}`, wantDecision: "allow"},
		{name: "deny_run_command", stdin: `{"hookEventName":"PreToolUse","toolCall":{"name":"run_command"}}`, wantDecision: "deny"},
		{name: "deny_read_file", stdin: `{"hookEventName":"PreToolUse","toolCall":{"name":"read_file"}}`, wantDecision: "deny"},
		{name: "deny_missing_tool", stdin: `{"hookEventName":"PreToolUse"}`, wantDecision: "deny"},
		{name: "deny_invalid_json", stdin: `{not-json`, wantDecision: "deny"},
		{name: "deny_oversized", stdin: strings.Repeat("x", maxAntigravityHookBytes+16), wantDecision: "deny"},
	} {
		t.Run("deny_tools_allow_finish_"+tc.name, func(t *testing.T) {
			var stdout bytes.Buffer
			gotCode := AntigravityRunHook(strings.NewReader(tc.stdin), &stdout, antigravityHookDenyToolsAllowFinishArg, nil)
			var resp AntigravityHookResponse
			if gotCode != 0 || json.Unmarshal(stdout.Bytes(), &resp) != nil || resp.Decision != tc.wantDecision {
				t.Fatalf("code=%d out=%q, want decision=%q", gotCode, stdout.String(), tc.wantDecision)
			}
		})
	}

	// PreToolUse URL fails open with {"decision":"allow"} even when stdin exceeds 1 MiB or is invalid JSON.
	liveEP, err := newAntigravityHookEndpoint("/bin/daemon", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = liveEP.Close() })
	preToolUseURL := liveEP.URL() + "?event=PreToolUse"
	oversized := strings.Repeat("x", maxAntigravityHookBytes+16)

	for name, body := range map[string]string{
		"oversized":    oversized,
		"invalid_json": "{not-json",
	} {
		t.Run("run_hook_pretooluse_"+name, func(t *testing.T) {
			var stdout bytes.Buffer
			code := AntigravityRunHook(strings.NewReader(body), &stdout, preToolUseURL, nil)
			if code != 0 || stdout.String() != "{\"decision\":\"allow\"}\n" {
				t.Fatalf("PreToolUse %s code=%d out=%q, want allow", name, code, stdout.String())
			}
		})
		t.Run("endpoint_serve_pretooluse_"+name, func(t *testing.T) {
			resp, postErr := http.Post(preToolUseURL, "application/json", strings.NewReader(body))
			if postErr != nil {
				t.Fatal(postErr)
			}
			defer resp.Body.Close()
			respBody, _ := io.ReadAll(resp.Body)
			if resp.StatusCode != http.StatusOK || strings.TrimSpace(string(respBody)) != `{"decision":"allow"}` {
				t.Fatalf("serve PreToolUse %s status=%d body=%q, want allow", name, resp.StatusCode, string(respBody))
			}
		})
	}
}

func TestAntigravitySharedHookEndpointCloseCleansTempDir(t *testing.T) {
	t.Cleanup(func() { _ = CloseAntigravitySharedHookEndpoint() })

	ep1, err := AntigravitySharedHookEndpoint()
	if err != nil {
		t.Fatal(err)
	}
	dir1 := ep1.Dir()
	if _, err := os.Stat(filepath.Join(dir1, ".agents", "hooks.json")); err != nil {
		t.Fatalf("expected hooks.json in %q: %v", dir1, err)
	}
	if err := CloseAntigravitySharedHookEndpoint(); err != nil {
		t.Fatalf("CloseAntigravitySharedHookEndpoint error: %v", err)
	}
	if _, err := os.Stat(dir1); !os.IsNotExist(err) {
		t.Fatalf("expected temp dir %q removed after close, stat err=%v", dir1, err)
	}
	if err := CloseAntigravitySharedHookEndpoint(); err != nil {
		t.Fatalf("idempotent close error: %v", err)
	}

	ep2, err := AntigravitySharedHookEndpoint()
	if err != nil {
		t.Fatalf("re-init error: %v", err)
	}
	if ep2.Dir() == dir1 {
		t.Fatalf("expected fresh temp dir after close, got %q again", dir1)
	}
}

func TestAntigravityHookEndpointCanonicalizesDir(t *testing.T) {
	ep, err := newAntigravityHookEndpoint("/bin/daemon", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ep.Close() })

	resolved, err := filepath.EvalSymlinks(ep.Dir())
	if err != nil {
		t.Fatalf("EvalSymlinks(%q): %v", ep.Dir(), err)
	}
	if ep.Dir() != resolved {
		t.Fatalf("ep.Dir()=%q, want canonical symlink-resolved path %q", ep.Dir(), resolved)
	}
}

func TestAntigravityHookCommandForOS(t *testing.T) {
	const endpointURL = "http://127.0.0.1:54321/antigravity-hook/0123456789abcdef"

	winStandard := antigravityHookCommandForOS("windows", `C:\Program Files\Linger\linger-computer-daemon.exe`, endpointURL)
	wantWinStandard := `"C:\Program Files\Linger\linger-computer-daemon.exe" antigravity-hook ` + endpointURL
	if winStandard != wantWinStandard {
		t.Fatalf("windows standard command=%q, want %q", winStandard, wantWinStandard)
	}
	if strings.HasPrefix(winStandard, `"`) && strings.HasSuffix(winStandard, `"`) && strings.Count(winStandard, `"`) > 2 {
		t.Fatalf("windows standard command would have quotes stripped by cmd /c: %q", winStandard)
	}

	fileURL := endpointURL + "?tool=write_file"
	if got := antigravityHookCommandForOS("windows", `C:\Program Files\Linger\linger-computer-daemon.exe`, fileURL); got != wantWinStandard+"?tool=write_file" {
		t.Fatalf("unsafe Windows file matcher: %s", got)
	}
	for _, specialExe := range []string{
		`C:\Program Files (x86)\Linger\linger-computer-daemon.exe`,
		`C:\Users\A&B\linger-computer-daemon.exe`,
	} {
		got := antigravityHookCommandForOS("windows", specialExe, endpointURL)
		want := `""` + specialExe + `" antigravity-hook "` + endpointURL + `""`
		if got != want {
			t.Fatalf("windows special exe (%q) command=%q, want %q", specialExe, got, want)
		}
	}

	posix := antigravityHookCommandForOS("darwin", "/opt/linger/daemon's-bin", endpointURL)
	wantPosix := `'/opt/linger/daemon'\''s-bin' antigravity-hook '` + endpointURL + `'`
	if posix != wantPosix {
		t.Fatalf("posix command=%q, want %q", posix, wantPosix)
	}
}

func TestAntigravityHookEndpointUsesOperationTempBaseAndCleansUp(t *testing.T) {
	opTempBase := filepath.Join(t.TempDir(), "daemon-state", "operation-tmp")
	ep, err := newAntigravityHookEndpoint("/bin/daemon", opTempBase)
	if err != nil {
		t.Fatal(err)
	}
	expectedBase := opTempBase
	if resolved, err := filepath.EvalSymlinks(opTempBase); err == nil && resolved != "" {
		expectedBase = resolved
	}
	hookDir := ep.Dir()
	opTempDir := filepath.Dir(hookDir)
	if !strings.HasPrefix(opTempDir, expectedBase+string(os.PathSeparator)) {
		_ = ep.Close()
		t.Fatalf("hook endpoint dir %q is not under operation-tmp base %q", hookDir, expectedBase)
	}
	if err := privatefs.CheckPath(hookDir, "directory", true); err != nil {
		_ = ep.Close()
		t.Fatalf("hookDir not private: %v", err)
	}
	if err := privatefs.CheckPath(filepath.Join(hookDir, ".agents", "hooks.json"), "file", true); err != nil {
		_ = ep.Close()
		t.Fatalf("hooks.json not private: %v", err)
	}
	if removed, _, err := localworkspace.PruneOperationTemps(opTempBase, nil); err != nil || removed != 0 {
		_ = ep.Close()
		t.Fatalf("prune removed active hook endpoint dir: removed=%d err=%v", removed, err)
	}
	if err := ep.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if _, err := os.Stat(opTempDir); !os.IsNotExist(err) {
		t.Fatalf("hook operation temp dir survived Close: %v", err)
	}

	// Shared singleton respects ConfigureAntigravityHookTempBase.
	t.Cleanup(func() {
		_ = CloseAntigravitySharedHookEndpoint()
		ConfigureAntigravityHookTempBase("")
	})
	_ = CloseAntigravitySharedHookEndpoint()
	ConfigureAntigravityHookTempBase(opTempBase)
	shared, err := AntigravitySharedHookEndpoint()
	if err != nil {
		t.Fatalf("AntigravitySharedHookEndpoint: %v", err)
	}
	sharedOpDir := filepath.Dir(shared.Dir())
	if !strings.HasPrefix(sharedOpDir, expectedBase+string(os.PathSeparator)) {
		t.Fatalf("shared hook dir %q is not under configured base %q", shared.Dir(), expectedBase)
	}
	if err := CloseAntigravitySharedHookEndpoint(); err != nil {
		t.Fatalf("CloseAntigravitySharedHookEndpoint: %v", err)
	}
	if _, err := os.Stat(sharedOpDir); !os.IsNotExist(err) {
		t.Fatalf("shared hook dir survived close: %v", err)
	}
}

func TestAntigravityHookEndpointCloseJoinsRemoveRootError(t *testing.T) {
	sentinel := os.ErrPermission
	ep := &AntigravityHookEndpoint{
		dir:        t.TempDir(),
		removeRoot: func() error { return sentinel },
	}
	if err := ep.Close(); !errors.Is(err, sentinel) {
		t.Fatalf("Close() = %v, want joined %v", err, sentinel)
	}
}

func TestAntigravityPreToolUseMatchers(t *testing.T) {
	for _, goos := range []string{"windows", "darwin", "linux"} {
		doc := antigravityHooksDocument(goos, "daemon", "http://127.0.0.1:12345/hook")
		group := doc["linger-steer"].(map[string]any)
		if group["PreInvocation"] == nil || group["Stop"] == nil {
			t.Fatalf("%s missing session hooks", goos)
		}
		entries, _ := group["PreToolUse"].([]any)
		var got []string
		for _, entry := range entries {
			hook := entry.(map[string]any)
			got = append(got, hook["matcher"].(string))
			cmd := hook["hooks"].([]any)[0].(map[string]any)["command"].(string)
			if !strings.Contains(cmd, "http://127.0.0.1:12345/hook?tool="+hook["matcher"].(string)) {
				t.Errorf("%s missing matcher in hook command %q", goos, cmd)
			}
		}
		want := []string{"write_file", "write_to_file", "edit_file", "replace_file_content", "multi_replace_file_content"}
		if goos != "windows" {
			want = append(want, "run_command")
		}
		if !slices.Equal(got, want) {
			t.Errorf("%s matchers = %v, want %v", goos, got, want)
		}
	}
}

func TestAntigravityRelativeWriteHook(t *testing.T) {
	ep, err := newAntigravityHookEndpoint("daemon", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ep.Close() })
	dir := filepath.Join(t.TempDir(), "working dir")
	turn := &antigravityTurn{spec: RunSpec{Dir: dir}, proc: &acpProcess{}}
	t.Cleanup(ep.Register("session", "", turn.onHook))
	for _, tc := range []struct{ tool, key, path string }{
		{"write_file", "Path", "./playground/a.json"},
		{"write_file", "Path", "playground/a.json"},
		{"write_to_file", "TargetFile", "playground/a.json"},
		{"edit_file", "Path", "playground/a.json"},
		{"replace_file_content", "TargetFile", "playground/a.json"},
		{"multi_replace_file_content", "TargetFile", "playground/a.json"},
	} {
		call := &AntigravityHookToolCall{Name: tc.tool, Args: map[string]any{tc.key: tc.path, "Content": "unchanged"}}
		raw, err := json.Marshal(AntigravityHookRequest{HookEventName: "PreToolUse", ConversationID: "session", ToolCall: call})
		if err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		if code := AntigravityRunHook(bytes.NewReader(raw), &out, ep.URL()+"?event=PreToolUse", nil); code != 0 {
			t.Fatalf("hook exit code = %d", code)
		}
		var resp struct {
			Decision  string            `json:"decision"`
			Overwrite map[string]string `json:"overwrite"`
		}
		if err := json.Unmarshal(out.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		if resp.Decision != "allow" || len(resp.Overwrite) != 1 || resp.Overwrite[tc.key] != filepath.Join(dir, "playground", "a.json") {
			t.Errorf("%s %q returned %s", tc.tool, tc.path, out.String())
		}
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("hook created a directory: %v", err)
	}
}

func TestAntigravityContextViewWrites(t *testing.T) {
	root := t.TempDir()
	views := filepath.Join(root, "context-views")
	dir := filepath.Join(views, "0123456789abcdef0123456789ab7910", "workspace")
	typo := filepath.Join(views, "0123456789abcdef0123456789ab7e79")
	other := filepath.Join(views, "another", "workspace")
	for _, path := range []string{dir, other} {
		if err := os.MkdirAll(path, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	turn := antigravityTurn{spec: RunSpec{Dir: dir}}
	for _, tc := range []struct {
		name, tool, key, path, decision string
	}{
		{"typo", "write_file", "Path", filepath.Join(typo, "workspace", "args.json"), "deny"},
		{"existing", "write_to_file", "TargetFile", filepath.Join(other, "args.json"), "deny"},
		{"outside via parent", "write_file", "Path", "../outside.json", "deny"},
		{"edit", "edit_file", "Path", filepath.Join(other, "file"), "deny"},
		{"replace", "replace_file_content", "TargetFile", filepath.Join(other, "file"), "deny"},
		{"multi", "multi_replace_file_content", "TargetFile", filepath.Join(other, "file"), "deny"},
		{"absolute alias", "write_file", "AbsolutePath", filepath.Join(other, "file"), "deny"},
		{"normalized name", " WRITE_FILE ", "Path", filepath.Join(other, "file"), "deny"},
		{"blank", "write_file", "Path", "  ", "deny"},
		{"padded absolute", "write_file", "Path", " " + filepath.Join(other, "bad"), "deny"},
		{"relative escape", "write_file", "path", "../../another/workspace/args.json", "deny"},
		{"prefix", "write_file", "Path", filepath.Dir(dir) + "-other/workspace/args.json", "deny"},
		{"nested", "write_file", "Path", filepath.Join(dir, "playground", "new", "args.json"), "allow"},
		{"outside", "write_file", "Path", filepath.Join(root, "context-views-backup", "file"), "allow"},
		{"read", "read_file", "Path", filepath.Join(other, "file"), "allow"},
		{"relative read", "read_file", "Path", "playground/file", "allow"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			call := &AntigravityHookToolCall{Name: tc.tool, Args: map[string]any{tc.key: tc.path}}
			resp := turn.onHook(t.Context(), AntigravityHookRequest{HookEventName: "PreToolUse", ToolCall: call})
			if resp.Decision != tc.decision || len(resp.Overwrite) != 0 || tc.decision == "deny" && !strings.Contains(resp.Reason, dir) {
				t.Errorf("hook response = %+v, want %s", resp, tc.decision)
			}

			if tc.decision == "deny" && (!strings.Contains(resp.Reason, "relative") || strings.HasPrefix(tc.path, "..") && !strings.Contains(resp.Reason, "absolute")) {
				t.Errorf("missing retry guidance: %q", resp.Reason)
			}
			checkFilePermission(t, dir, map[string]any{"name": call.Name, "rawInput": call.Args}, tc.decision)
		})
	}
	for _, args := range []map[string]any{
		{"Path": filepath.Join(dir, "ok"), "TargetFile": filepath.Join(typo, "bad")},
		{"Path": "ok", "AbsolutePath": filepath.Join(typo, "bad")},
	} {
		resp := turn.onHook(t.Context(), AntigravityHookRequest{HookEventName: "PreToolUse", ToolCall: &AntigravityHookToolCall{Name: "write_to_file", Args: args}})
		if resp.Decision != "deny" || len(resp.Overwrite) != 0 {
			t.Errorf("conflicting fields accepted: %+v", resp)
		}
		checkFilePermission(t, dir, map[string]any{"name": "write_to_file", "rawInput": args}, "deny")
	}
	if _, err := os.Stat(typo); !os.IsNotExist(err) {
		t.Fatalf("unexpected view directory: %v", err)
	}
}

func TestAntigravityUnnamedEditPermission(t *testing.T) {
	views := filepath.Join(t.TempDir(), "context-views")
	for _, tc := range []struct{ kind, view, decision string }{
		{"edit", "other", "deny"}, {"edit", "current", "allow"}, {"read", "other", "allow"},
		{" EDIT ", "other", "deny"}, {"move", "other", "deny"}, {"delete", "other", "deny"},
	} {
		checkFilePermission(t, filepath.Join(views, "current", "workspace"), map[string]any{
			"kind": tc.kind, "rawInput": map[string]string{"Path": filepath.Join(views, tc.view, "workspace", "f")},
		}, tc.decision)
	}
}

func checkFilePermission(t *testing.T, dir string, call map[string]any, want string) {
	t.Helper()
	var out, logs bytes.Buffer
	turn := antigravityTurn{
		spec:    RunSpec{Dir: dir},
		proc:    &acpProcess{conn: newACPConn(&out, nil)},
		profile: Profile{Logger: slog.New(slog.NewJSONHandler(&logs, nil))},
	}
	params, err := json.Marshal(map[string]any{
		"toolCall": call,
		"options":  []map[string]string{{"kind": "allow_once", "optionId": "allow"}, {"kind": "reject_once", "optionId": "deny"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	turn.permission(acpFrame{ID: json.RawMessage("1"), Params: params})
	if !strings.Contains(out.String(), `"optionId":"`+want+`"`) {
		t.Errorf("permission response = %s, want %s", out.String(), want)
	}
	if want == "deny" {
		var event map[string]any
		if json.Unmarshal(logs.Bytes(), &event) != nil || event["source"] != "acp" || event["reason"] == nil || strings.Contains(logs.String(), "context-views") {
			t.Errorf("expected a redacted denial reason, got %s", logs.String())
		}
		if event["reason"] == "missing_path" && (event["has_locations"] != false || event["input_key_count"] == nil) {
			t.Errorf("missing ACP diagnostics: %s", logs.String())
		}
	}
}

func TestAntigravityWriteHookMetadata(t *testing.T) {
	ep, err := newAntigravityHookEndpoint("daemon", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ep.Close() })
	views := filepath.Join(t.TempDir(), "context-views")
	dir := filepath.Join(views, "current", "workspace")
	turn := antigravityTurn{spec: RunSpec{Dir: dir}, proc: &acpProcess{}}
	t.Cleanup(ep.Register("live", "", func(ctx context.Context, req AntigravityHookRequest) AntigravityHookResponse {
		if len(req.ToolCall.Args) != 1 {
			t.Error("expected only the path to reach the daemon")
		}
		return turn.onHook(ctx, req)
	}))
	url := ep.URL() + "?event=PreToolUse"
	forward := func(raw []byte) AntigravityHookResponse {
		t.Helper()
		var out bytes.Buffer
		code := AntigravityRunHook(bytes.NewReader(raw), &out, url, nil)
		var resp AntigravityHookResponse
		if code != 0 || json.Unmarshal(out.Bytes(), &resp) != nil {
			t.Fatalf("invalid result %d %s", code, out.String())
		}
		return resp
	}
	for _, tc := range []struct{ tool, key, content, path, decision string }{
		{"write_file", "Path", "Content", "file", "allow"},
		{"write_to_file", "TargetFile", "CodeContent", filepath.Join(views, "other", "workspace", "file"), "deny"},
	} {
		args := map[string]any{tc.key: tc.path, tc.content: ""}
		req := AntigravityHookRequest{HookEventName: "PreToolUse", ConversationID: "live", ToolCall: &AntigravityHookToolCall{Name: tc.tool, Args: args}}
		base, err := json.Marshal(req)
		if err != nil {
			t.Fatal(err)
		}
		for _, size := range []int{maxAntigravityHookBytes - 1, maxAntigravityHookBytes, maxAntigravityHookBytes + 1} {
			args[tc.content] = strings.Repeat("x", size-len(base))
			raw, err := json.Marshal(req)
			if err != nil || len(raw) != size {
				t.Fatalf("fixture size %d: %v", len(raw), err)
			}
			got := forward(raw)
			if got.Decision != tc.decision || tc.decision == "allow" && got.Overwrite[tc.key] != filepath.Join(dir, tc.path) {
				t.Errorf("%s size %d: %+v", tc.tool, size, got)
			}
		}
	}
	largePath := []byte(`{"hookEventName":"PreToolUse","conversationId":"live","toolCall":{"name":"write_file","args":{"Path":"` + strings.Repeat("a", maxAntigravityHookBytes) + `"}}}`)
	if forward(largePath).Decision != "deny" {
		t.Error("oversized path metadata allowed")
	}
	write := []byte(`{"hookEventName":"PreToolUse","conversationId":"missing","toolCall":{"name":"write_file","args":{"Path":"file"}}}`)
	if forward(write).Decision != "deny" {
		t.Error("unregistered write allowed")
	}
	_ = ep.Close()
	if forward(write).Decision != "deny" {
		t.Error("unreachable write hook allowed")
	}
}

func TestAntigravityRelativeWriteThroughDirectoryLink(t *testing.T) {
	views := filepath.Join(t.TempDir(), "context-views")
	dir := filepath.Join(views, "a", "workspace")
	other := filepath.Join(views, "b", "workspace")
	for _, d := range []string{dir, other} {
		if err := os.MkdirAll(d, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(other, filepath.Join(dir, "other")); err != nil {
		if runtime.GOOS == "windows" {
			t.Skipf("directory symlink unavailable: %v", err)
		}
		t.Fatal(err)
	}
	turn := antigravityTurn{spec: RunSpec{Dir: dir}}
	got := turn.onHook(t.Context(), AntigravityHookRequest{HookEventName: "PreToolUse", ToolCall: &AntigravityHookToolCall{Name: "write_file", Args: map[string]any{"Path": "other/new.txt"}}})
	if got.Decision != "deny" || len(got.Overwrite) > 0 {
		t.Fatalf("unexpected result %+v", got)
	}
}

func TestAntigravityFileMatcherFailures(t *testing.T) {
	const url = "http://127.0.0.1:1/unused?tool="
	for _, tc := range []struct{ tool, input, want string }{
		{"write_file", "{", "deny"},
		{"edit_file", `{"toolCall":{"toolName":"edit_file"}}`, "deny"},
		{"edit_file", `{"toolCall":{"name":"edit_file","args":{"unknown":"value"}}}`, "deny"},
		{"run_command", "{", "allow"},
	} {
		var out bytes.Buffer
		AntigravityRunHook(strings.NewReader(tc.input), &out, url+tc.tool, nil)
		if !strings.Contains(out.String(), `"decision":"`+tc.want+`"`) {
			t.Errorf("%s %s => %q", tc.tool, tc.input, out.String())
		}
	}
	for tool, want := range map[string]string{"write_file": "deny", "run_command": "allow", "": "allow"} {
		var out bytes.Buffer
		endpoint := url + tool
		if tool == "" {
			endpoint = "http://127.0.0.1:1/unused?event=PreToolUse"
		}
		AntigravityRunHook(io.LimitReader(zeroReader{}, frameLimit+1), &out, endpoint, nil)
		var resp AntigravityHookResponse
		if !strings.HasSuffix(out.String(), "\n") || json.Unmarshal(out.Bytes(), &resp) != nil || resp.Decision != want {
			t.Errorf("%s oversized response: %q", tool, out.String())
		}
	}
}

type zeroReader struct{}

func (zeroReader) Read(b []byte) (int, error) { clear(b); return len(b), nil }

func physicalTestDir(t *testing.T, dir string) string {
	t.Helper()
	path, err := finalpath.Resolve(dir)
	if err != nil {
		t.Fatal(err)
	}
	return path
}

func TestAntigravityChildFileHooksFollowActiveProcess(t *testing.T) {
	ep, err := newAntigravityHookEndpoint("daemon", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ep.Close() })
	views := filepath.Join(physicalTestDir(t, t.TempDir()), "context-views")
	first := filepath.Join(views, "first", "workspace")
	second := filepath.Join(views, "second", "workspace")
	for _, dir := range []string{first, second} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	register := func(sessionID, processID, dir string) func() {
		turn := &antigravityTurn{spec: RunSpec{Dir: dir}, proc: &acpProcess{sessionID: sessionID}}
		return ep.Register(sessionID, processID, func(ctx context.Context, req AntigravityHookRequest) AntigravityHookResponse {
			if req.HookEventName != "PreToolUse" {
				t.Errorf("child event reached parent: %s", req.HookEventName)
				return AntigravityHookResponse{}
			}
			return turn.onHook(ctx, req)
		})
	}
	unregister := register("parent", "process-1", first)
	t.Cleanup(register("other", "process-2", second))
	write := func(sessionID, processID, path, want string) {
		t.Helper()
		call := &AntigravityHookToolCall{Name: "write_file", Args: map[string]any{"Path": path}}
		cwd := first
		if processID == "process-2" {
			cwd = second
		}
		raw, err := json.Marshal(map[string]any{"hookEventName": "PreToolUse", "conversationId": sessionID, "toolCall": call, "cwd": cwd, "workspacePaths": []string{cwd}})
		if err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		AntigravityRunHook(bytes.NewReader(raw), &out, ep.URL()+"?event=PreToolUse&tool=write_file", map[string]string{antigravityHookProcessEnv: processID})
		var resp AntigravityHookResponse
		if err := json.Unmarshal(out.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		decision := "allow"
		if want == "" {
			decision = "deny"
		}
		if resp.Decision != decision || resp.Overwrite["Path"] != want {
			t.Errorf("session %q process %q got %s, want %s %q", sessionID, processID, out.String(), decision, want)
		}
	}
	write("child", "process-1", "file", filepath.Join(first, "file"))
	write("child", "process-2", "file", filepath.Join(second, "file"))
	write("child", "process-1", filepath.Join(second, "file"), "")
	write("child", "", "file", "")
	write("child", "unknown", "file", "")
	write("other", "process-1", "file", "")
	for _, event := range []string{"Stop", "PreInvocation"} {
		req, err := http.NewRequest(http.MethodPost, ep.URL(), strings.NewReader(`{"hookEventName":"`+event+`","conversationId":"child"}`))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set(hookProcessHeader, "process-1")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = res.Body.Close()
	}
	undo := register("ambiguous", "process-1", first)
	write("child", "process-1", "file", "")
	undo()
	unregister()
	write("child", "process-1", "file", "")
	t.Cleanup(register("next", "process-1", first))
	write("next-child", "process-1", "file", filepath.Join(first, "file"))
}

func TestAntigravityChildWriteInheritsProcessRoute(t *testing.T) {
	h := newAgyHarness(t, "child-write", nil)
	run, err := h.runtime.Start(t.Context(), "write", RunSpec{Dir: h.dir})
	if err != nil {
		t.Fatal(err)
	}
	_, outcome := drainAgy(t, run)
	if outcome.Status != statusCompleted || outcome.Output != "allow "+filepath.Join(physicalTestDir(t, h.dir), "child.txt") {
		t.Fatalf("child write outcome = %+v", outcome)
	}
}

func TestAntigravityFileRequestMetadata(t *testing.T) {
	ep, err := newAntigravityHookEndpoint("daemon", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ep.Close() })
	views := filepath.Join(t.TempDir(), "context-views")
	parent := filepath.Join(views, "first", "workspace")
	sibling := filepath.Join(views, "second", "workspace")
	child := physicalTestDir(t, t.TempDir())
	sub := filepath.Join(child, "sub")
	for _, d := range []string{parent, sibling, sub} {
		if err := os.MkdirAll(d, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(child, "file"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	turn := antigravityTurn{spec: RunSpec{Dir: parent}, proc: &acpProcess{sessionID: "parent"}}
	t.Cleanup(ep.Register("parent", "live", turn.onHook))
	for _, tc := range []struct{ label, session, root, cwd, primary, event, path, want string }{
		{"parent uses run dir", "parent", "parent", child, child, "PreToolUse", "a", parent},
		{"child workspace", "child", "parent", child, child, "PreToolUse", "a", child},
		{"legacy child", "child", "", child, child, "PreToolUse", "a", child},
		{"workflow cwd", "child", "parent", sub, child, "PreToolUse", "a", sub},
		{"old parent", "child", "retired", child, child, "PreToolUse", "a", ""},
		{"no cwd", "child", "parent", "", child, "PreToolUse", "a", ""},
		{"missing cwd", "child", "parent", filepath.Join(child, "absent"), child, "PreToolUse", "a", ""},
		{"file as cwd", "child", "parent", filepath.Join(child, "file"), child, "PreToolUse", "a", ""},
		{"no workspace", "child", "parent", child, "", "PreToolUse", "a", ""},
		{"unrelated cwd", "child", "parent", parent, child, "PreToolUse", "a", ""},
		{"sibling", "child", "parent", sibling, sibling, "PreToolUse", "a", ""},
		{"child absolute retry", "child", "parent", "", "", "PreToolUse", filepath.Join(child, "a"), "absolute"},
		{"wrong event", "parent", "parent", parent, parent, "Stop", "a", ""},
		{"omitted event", "parent", "parent", parent, parent, "", "a", parent},
	} {
		t.Run(tc.label, func(t *testing.T) {
			raw, err := json.Marshal(map[string]any{
				"hookEventName": tc.event, "conversationId": tc.session, "rootConversationId": tc.root,
				"cwd": tc.cwd, "workspacePaths": []string{tc.primary},
				"toolCall": map[string]any{"name": "edit_file", "args": map[string]any{"Path": tc.path, "TargetFile": nil}},
			})
			if err != nil {
				t.Fatal(err)
			}
			var out bytes.Buffer
			AntigravityRunHook(bytes.NewReader(raw), &out, ep.URL()+"?tool=edit_file", map[string]string{antigravityHookProcessEnv: "live"})
			var got AntigravityHookResponse
			if err := json.Unmarshal(out.Bytes(), &got); err != nil {
				t.Fatal(err)
			}
			switch tc.want {
			case "":
				if got.Decision != "deny" || len(got.Overwrite) != 0 {
					t.Errorf("expected denial, got %s", out.String())
				}
				if tc.cwd == "" && !strings.Contains(got.Reason, "absolute") {
					t.Errorf("missing absolute retry guidance: %s", out.String())
				}
			case "absolute":
				if got.Decision != "allow" || len(got.Overwrite) > 0 {
					t.Errorf("absolute retry: %s", out.String())
				}
			default:
				if got.Decision != "allow" || got.Overwrite["Path"] != filepath.Join(tc.want, tc.path) || len(got.Overwrite) != 1 {
					t.Errorf("wrong target: %s", out.String())
				}
			}
		})
	}
}

func TestAntigravityChildDirectoryAliases(t *testing.T) {
	root := t.TempDir()
	primary := filepath.Join(root, "Workspace")
	sub := filepath.Join(primary, "sub")
	if err := os.MkdirAll(sub, 0700); err != nil {
		t.Fatal(err)
	}
	req := AntigravityHookRequest{ConversationID: "child", RootConversationID: "parent"}
	check := func(base, cwd string, want bool) {
		t.Helper()
		req.WorkspacePaths, req.CWD = []string{base}, cwd
		got := req.fileDir(root)
		expected := ""
		if want {
			expected = physicalTestDir(t, sub)
		}
		if got != expected {
			t.Errorf("workspace %q cwd %q: got %q, want %q", base, cwd, got, expected)
		}
	}
	alias := filepath.Join(root, "workspace")
	_, err := os.Stat(alias)
	check(alias, sub, err == nil)
	link := filepath.Join(root, "alias")
	if !symlinkOrSkip(t, primary, link) {
		return
	}
	check(link, sub, true)
	check(primary, filepath.Join(link, "sub"), true)
	outside := filepath.Join(primary, "outside")
	if symlinkOrSkip(t, root, outside) {
		check(primary, outside, false)
	}
}

func TestAntigravityFileLocations(t *testing.T) {
	views := filepath.Join(t.TempDir(), "context-views")
	dir := filepath.Join(views, "current", "workspace")
	local := filepath.Join(dir, "ok")
	other := filepath.Join(views, "other", "workspace", "bad")
	for _, key := range []string{"Destination", "DestinationPath", "NewPath", "to", "destination", "destination_path", "new_path"} {
		t.Run(key, func(t *testing.T) {
			checkFilePermission(t, dir, map[string]any{"kind": "move", "rawInput": map[string]any{key: local}}, "allow")
			checkFilePermission(t, dir, map[string]any{"kind": "move", "rawInput": map[string]any{"Path": local, key: other}}, "deny")
		})
	}
	for _, kind := range []string{"edit", "delete", "move"} {
		checkFilePermission(t, dir, map[string]any{"kind": kind, "rawInput": map[string]any{"patch": other}}, "deny")
		checkFilePermission(t, dir, map[string]any{"kind": kind, "locations": []any{map[string]string{"path": local}, map[string]string{"path": other}}}, "deny")
		checkFilePermission(t, dir, map[string]any{"kind": kind, "locations": []any{map[string]string{"path": local}}}, "allow")
	}
	checkFilePermission(t, dir, map[string]any{"name": "edit_file", "rawInput": map[string]any{"Path": local, "TargetFile": nil}}, "allow")
	checkFilePermission(t, dir, map[string]any{"name": "edit_file", "rawInput": map[string]any{"Path": nil}}, "deny")
	checkFilePermission(t, dir, map[string]any{"name": "read_file", "kind": "read", "locations": []any{map[string]string{"path": other}}}, "allow")
}
