package provider

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func buildAntigravityFakeBinary(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "agy-fake")
	if runtime.GOOS == "windows" {
		bin += ".exe"
	}
	cmd := exec.CommandContext(t.Context(), "go", "test", "-c", "-o", bin, "./native")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("compile native test binary: %v\n%s", err, out)
	}
	return bin
}

func TestModelInvokerAntigravity(t *testing.T) {
	fakeBin := buildAntigravityFakeBinary(t)
	userHome := t.TempDir()
	userAppData := filepath.Join(userHome, ".gemini", "antigravity-cli")
	if err := os.MkdirAll(userAppData, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userAppData, "antigravity-oauth-token"), []byte("tok"), 0o600); err != nil {
		t.Fatal(err)
	}

	makeInvoker := func(mode string, extraEnv map[string]string) ModelInvoker {
		env := map[string]string{"HOME": userHome, "NATIVE_AGY_FAKE": mode}
		for k, v := range extraEnv {
			env[k] = v
		}
		return ModelInvoker{
			TempBase:      t.TempDir(),
			StableWorkDir: filepath.Join(t.TempDir(), "stable-work"),
			Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
				return ModelInvokeRuntime{
					ExecutablePath: fakeBin,
					Environment:    env,
					Version:        "1.5.21",
					DefaultModel:   "gemini-pro",
					Models: []RuntimeModel{
						{
							ID:                     "gemini-pro",
							AllowedReasoningEffort: []string{"low", "high"},
							DefaultReasoningEffort: "low",
							IsDefault:              true,
						},
						{
							ID:                     "gemini-flash",
							AllowedReasoningEffort: []string{"medium"},
							DefaultReasoningEffort: "medium",
						},
					},
				}, runtimeType == "antigravity", nil
			},
		}
	}

	t.Run("text", func(t *testing.T) {
		metaPath := filepath.Join(t.TempDir(), "meta.json")
		invoker := makeInvoker("model-invoke", map[string]string{"AGY_FAKE_META": metaPath})
		res := invoker.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "antigravity",
			Mode:            ModelInvokeText,
			Model:           "gemini-flash",
			ReasoningEffort: "high",
			Instructions:    "Be concise.",
			Input:           "hello",
			Timeout:         15 * time.Second,
		})
		if res.Outcome != ModelInvokeCompleted || res.Text != "Antigravity answer: Be concise.\n\n<input>\nhello\n</input>" || res.Model != "gemini-flash" || res.RuntimeVersion != "1.5.21" {
			t.Fatalf("text result = %+v", res)
		}
		wantUsage := ModelInvokeUsage{
			InputTokens:           28,
			CachedInputTokens:     5,
			CacheWriteInputTokens: 3,
			OutputTokens:          8,
			ReasoningTokens:       2,
		}
		if res.Usage == nil || *res.Usage != wantUsage {
			t.Fatalf("usage = %+v, want %+v", res.Usage, wantUsage)
		}
		rawMeta, err := os.ReadFile(metaPath)
		if err != nil {
			t.Fatal(err)
		}
		var meta struct {
			Effort string `json:"effort"`
			Cwd    string `json:"cwd"`
		}
		if err := json.Unmarshal(rawMeta, &meta); err != nil {
			t.Fatal(err)
		}
		// gemini-flash advertises only "medium"; requested "high" must clamp to "medium".
		if meta.Effort != "medium" {
			t.Fatalf("effort = %q, want clamped medium", meta.Effort)
		}
		wantCwd := invoker.StableWorkDir
		if resolved, err := filepath.EvalSymlinks(wantCwd); err == nil {
			wantCwd = resolved
		}
		if meta.Cwd != wantCwd {
			t.Fatalf("cwd = %q, want stable work dir %q", meta.Cwd, wantCwd)
		}
	})

	t.Run("reuses_tempbase_fixed_empty_cwd_when_stable_unset", func(t *testing.T) {
		var cwds []string
		for i := range 2 {
			metaPath := filepath.Join(t.TempDir(), "meta.json")
			invoker := makeInvoker("model-invoke", map[string]string{"AGY_FAKE_META": metaPath})
			invoker.StableWorkDir = ""
			res := invoker.Invoke(t.Context(), ModelInvokeRequest{
				RuntimeType:     "antigravity",
				Mode:            ModelInvokeText,
				ReasoningEffort: "low",
				Instructions:    "Be concise.",
				Input:           "hello",
				Timeout:         15 * time.Second,
			})
			if res.Outcome != ModelInvokeCompleted {
				t.Fatalf("antigravity result = %+v", res)
			}
			rawMeta, err := os.ReadFile(metaPath)
			if err != nil {
				t.Fatal(err)
			}
			var meta struct {
				Cwd string `json:"cwd"`
			}
			if err := json.Unmarshal(rawMeta, &meta); err != nil {
				t.Fatal(err)
			}
			wantCwd := filepath.Join(invoker.TempBase, "model-invoke-work")
			if resolved, err := filepath.EvalSymlinks(wantCwd); err == nil {
				wantCwd = resolved
			}
			if meta.Cwd != wantCwd {
				t.Fatalf("call %d cwd = %q, want %q", i, meta.Cwd, wantCwd)
			}
			cwds = append(cwds, meta.Cwd)
		}
		if len(cwds) != 2 {
			t.Fatalf("expected 2 calls, got %d", len(cwds))
		}
	})

	t.Run("session_rejects_non_empty_shared_work_dir", func(t *testing.T) {
		invoker := makeInvoker("model-invoke", nil)
		invoker.AntigravitySessions = &AntigravitySessions{Root: filepath.Join(t.TempDir(), "agy-sessions")}
		defer invoker.Close()
		if err := os.MkdirAll(invoker.StableWorkDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(invoker.StableWorkDir, "AGENTS.md"), []byte("dirty"), 0o600); err != nil {
			t.Fatal(err)
		}
		res := invoker.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "antigravity",
			Mode:            ModelInvokeStructured,
			SessionKey:      "dirty-check",
			StreamDeltas:    true,
			ReasoningEffort: "low",
			Instructions:    "Rules.",
			Input:           "hi",
			OutputSchema:    json.RawMessage(`{"type":"object"}`),
			Timeout:         15 * time.Second,
		})
		if res.Outcome != ModelInvokeFailed || !strings.Contains(res.Reason, "not empty") {
			t.Fatalf("dirty session work dir result = %+v, want failed not empty", res)
		}
	})

	t.Run("structured_uses_prompt_guided_json", func(t *testing.T) {
		metaPath := filepath.Join(t.TempDir(), "meta.json")
		recordPath := filepath.Join(t.TempDir(), "reqs.jsonl")
		schema := json.RawMessage(`{"type":"object","properties":{"ok":{"type":"boolean"}}}`)
		res := makeInvoker("model-invoke-json", map[string]string{
			"AGY_FAKE_META":   metaPath,
			"AGY_FAKE_RECORD": recordPath,
		}).Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "antigravity",
			Mode:            ModelInvokeStructured,
			ReasoningEffort: "low",
			Instructions:    "Return JSON.",
			Input:           "json please",
			OutputSchema:    schema,
			Timeout:         15 * time.Second,
		})
		if res.Outcome != ModelInvokeCompleted || res.Text != `{"ok":true}` || res.Model != "gemini-pro" {
			t.Fatalf("structured result = %+v", res)
		}
		rawMeta, err := os.ReadFile(metaPath)
		if err != nil {
			t.Fatal(err)
		}
		var meta struct {
			Args             []string `json:"args"`
			Schema           string   `json:"schema"`
			SchemaFileExists bool     `json:"schemaFileExists"`
		}
		if err := json.Unmarshal(rawMeta, &meta); err != nil {
			t.Fatal(err)
		}
		if meta.Schema != "" || meta.SchemaFileExists || slices.Contains(meta.Args, "--json-schema") {
			t.Fatalf("structured call must omit --json-schema and schema file, got meta=%+v", meta)
		}
		rawReq, err := os.ReadFile(recordPath)
		if err != nil {
			t.Fatal(err)
		}
		var rec struct {
			Content string `json:"content"`
		}
		if err := json.Unmarshal(rawReq, &rec); err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(rec.Content, "Return JSON.") ||
			!strings.Contains(rec.Content, structuredSchemaInstructionLead) ||
			!strings.Contains(rec.Content, antigravityNoToolsNotice) ||
			!strings.Contains(rec.Content, `"ok":{"type":"boolean"}`) {
			t.Fatalf("unexpected structured prompt content: %q", rec.Content)
		}

		// Non-streaming structured calls also deny every tool including run_command, read_file, and finish.
		resTool := makeInvoker("model-invoke-tool", nil).Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "antigravity",
			Mode:            ModelInvokeStructured,
			ReasoningEffort: "low",
			Instructions:    "Return JSON.",
			Input:           "check tools",
			OutputSchema:    schema,
			Timeout:         15 * time.Second,
		})
		if resTool.Outcome != ModelInvokeCompleted || resTool.Text != "run=deny read=deny finish=deny" {
			t.Fatalf("structured tool policy result = %+v, want deny-all including finish", resTool)
		}
	})

	t.Run("session_reuses_resident_process", func(t *testing.T) {
		metaPath := filepath.Join(t.TempDir(), "session-meta.json")
		recordPath := filepath.Join(t.TempDir(), "session-turns.jsonl")
		invoker := makeInvoker("model-invoke-json", map[string]string{
			"AGY_FAKE_META":   metaPath,
			"AGY_FAKE_RECORD": recordPath,
		})
		invoker.AntigravitySessions = &AntigravitySessions{Root: filepath.Join(t.TempDir(), "agy-sessions")}
		defer invoker.Close()

		req := ModelInvokeRequest{
			RuntimeType:     "antigravity",
			Mode:            ModelInvokeStructured,
			Model:           "gemini-pro",
			ReasoningEffort: "low",
			Instructions:    "Follow strict rules.",
			Input:           "step 1",
			OutputSchema:    json.RawMessage(`{"type":"object","properties":{"ok":{"type":"boolean"}}}`),
			SessionKey:      "wiki-task:123",
			StreamDeltas:    true,
			Timeout:         15 * time.Second,
		}
		res1 := invoker.Invoke(t.Context(), req)
		if res1.Outcome != ModelInvokeCompleted || res1.Text != `{"ok":true,"turn":1}` || res1.Model != "gemini-pro" {
			t.Fatalf("session turn 1 = %+v", res1)
		}
		req.Input = "step 2"
		res2 := invoker.Invoke(t.Context(), req)
		if res2.Outcome != ModelInvokeCompleted || res2.Text != `{"ok":true,"turn":2}` || res2.Model != "gemini-pro" {
			t.Fatalf("session turn 2 = %+v", res2)
		}
		if res2.Usage == nil || res2.Usage.CachedInputTokens != 25 || res2.Usage.InputTokens != 29 {
			t.Fatalf("session turn 2 delta usage = %+v, want cached=25 total=29", res2.Usage)
		}

		// Changing OutputSchema changes embedded instructions and rotates to a new PID.
		req.Input = "step 3"
		req.OutputSchema = json.RawMessage(`{"type":"object","properties":{"ok":{"type":"boolean"},"v":{"type":"integer"}}}`)
		res3 := invoker.Invoke(t.Context(), req)
		if res3.Outcome != ModelInvokeCompleted || res3.Text != `{"ok":true,"turn":1}` || res3.Model != "gemini-pro" {
			t.Fatalf("session turn 3 after schema change = %+v, want fresh turn 1", res3)
		}

		rawMeta, err := os.ReadFile(metaPath)
		if err != nil {
			t.Fatal(err)
		}
		var meta struct {
			Args             []string `json:"args"`
			Schema           string   `json:"schema"`
			SchemaFileExists bool     `json:"schemaFileExists"`
		}
		if err := json.Unmarshal(rawMeta, &meta); err != nil {
			t.Fatal(err)
		}
		if meta.Schema != "" || meta.SchemaFileExists || slices.Contains(meta.Args, "--json-schema") {
			t.Fatalf("resident structured session must omit --json-schema and schema file, got meta=%+v", meta)
		}

		rawTurns, err := os.ReadFile(recordPath)
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.Split(strings.TrimSpace(string(rawTurns)), "\n")
		if len(lines) != 3 {
			t.Fatalf("expected 3 turn records, got %d: %s", len(lines), rawTurns)
		}
		var t1, t2, t3 struct {
			PID     int    `json:"pid"`
			Content string `json:"content"`
		}
		if json.Unmarshal([]byte(lines[0]), &t1) != nil || json.Unmarshal([]byte(lines[1]), &t2) != nil || json.Unmarshal([]byte(lines[2]), &t3) != nil {
			t.Fatalf("failed to decode turn records: %s", rawTurns)
		}
		if t1.PID == 0 || t1.PID != t2.PID {
			t.Fatalf("expected identical PID across turns 1 and 2: %s", rawTurns)
		}
		if t3.PID == 0 || t3.PID == t2.PID {
			t.Fatalf("expected new PID when OutputSchema changes: %s", rawTurns)
		}
		if !strings.HasPrefix(t1.Content, "Follow strict rules.") ||
			!strings.Contains(t1.Content, structuredSchemaInstructionLead) ||
			!strings.Contains(t1.Content, antigravityNoToolsNotice) {
			t.Fatalf("turn 1 missing embedded schema/no-tools directive: %q", t1.Content)
		}
		if strings.Contains(t2.Content, structuredSchemaInstructionLead) || strings.Contains(t2.Content, antigravityNoToolsNotice) {
			t.Fatalf("turn 2 should not repeat schema or no-tools directive: %q", t2.Content)
		}
		if !strings.Contains(t3.Content, `"v":{"type":"integer"}`) || !strings.Contains(t3.Content, antigravityNoToolsNotice) {
			t.Fatalf("turn 3 missing updated schema or no-tools directive: %q", t3.Content)
		}
	})

	t.Run("background_non_streaming_session_key_bypasses_resident_pool", func(t *testing.T) {
		recordPath := filepath.Join(t.TempDir(), "bg-turns.jsonl")
		invoker := makeInvoker("model-invoke", map[string]string{"AGY_FAKE_RECORD": recordPath})
		invoker.AntigravitySessions = &AntigravitySessions{Root: filepath.Join(t.TempDir(), "agy-bg-sessions")}
		defer invoker.Close()

		installed, ok, err := invoker.Lookup(t.Context(), "antigravity")
		if err != nil || !ok {
			t.Fatalf("lookup failed: ok=%v err=%v", ok, err)
		}
		req := ModelInvokeRequest{
			RuntimeType:     "antigravity",
			Mode:            ModelInvokeStructured,
			Model:           "gemini-pro",
			ReasoningEffort: "low",
			Instructions:    "Background memory step.",
			Input:           "extract facts",
			OutputSchema:    json.RawMessage(`{"type":"object","properties":{"ok":{"type":"boolean"}}}`),
			SessionKey:      "memory-task/1",
			Timeout:         15 * time.Second,
		}
		if _, handled := invoker.antigravitySessionInvoke(t.Context(), req, installed); handled {
			t.Fatal("background non-streaming Antigravity call with SessionKey unexpectedly entered resident AntigravitySessions pool")
		}
		res1 := invoker.Invoke(t.Context(), req)
		res2 := invoker.Invoke(t.Context(), req)
		if res1.Outcome != ModelInvokeCompleted || res1.StatefulSession || res1.SessionInstanceID != "" {
			t.Fatalf("background call 1 = %+v, want non-stateful completed", res1)
		}
		if res2.Outcome != ModelInvokeCompleted || res2.StatefulSession || res2.SessionInstanceID != "" {
			t.Fatalf("background call 2 = %+v, want non-stateful completed", res2)
		}
		rawTurns, err := os.ReadFile(recordPath)
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.Split(strings.TrimSpace(string(rawTurns)), "\n")
		if len(lines) != 2 {
			t.Fatalf("expected 2 one-shot records, got %d: %s", len(lines), rawTurns)
		}
		var t1, t2 struct {
			PID int `json:"pid"`
		}
		if json.Unmarshal([]byte(lines[0]), &t1) != nil || json.Unmarshal([]byte(lines[1]), &t2) != nil || t1.PID == t2.PID {
			t.Fatalf("expected distinct one-shot PIDs for background calls: %s", rawTurns)
		}
	})

	t.Run("streams_deltas_in_stateless_and_session_modes", func(t *testing.T) {
		var textDeltas []string
		resText := makeInvoker("model-invoke-stream", nil).Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "antigravity",
			Mode:            ModelInvokeText,
			ReasoningEffort: "low",
			Instructions:    "Be concise.",
			Input:           "say hi",
			Timeout:         15 * time.Second,
			OnDelta:         func(chunk string) { textDeltas = append(textDeltas, chunk) },
		})
		if resText.Outcome != ModelInvokeCompleted || resText.Text != "Hello from Antigravity!" {
			t.Fatalf("stateless stream text = %+v", resText)
		}
		if strings.Join(textDeltas, "") != "Hello from Antigravity!" || len(textDeltas) != 3 {
			t.Fatalf("stateless text deltas = %q, want 3 chunks joining to full reply", textDeltas)
		}

		var toolDeltas []string
		resTool := makeInvoker("model-invoke-tool", nil).Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "antigravity",
			Mode:            ModelInvokeStructured,
			ReasoningEffort: "low",
			Instructions:    "Return JSON.",
			Input:           "check tools",
			OutputSchema:    json.RawMessage(`{"type":"object","properties":{"ok":{"type":"boolean"}}}`),
			Timeout:         15 * time.Second,
			OnDelta:         func(chunk string) { toolDeltas = append(toolDeltas, chunk) },
		})
		if resTool.Outcome != ModelInvokeCompleted || resTool.Text != "run=deny read=deny finish=deny" {
			t.Fatalf("streaming structured tool policy result = %+v, want deny-all including finish", resTool)
		}
		if strings.Join(toolDeltas, "") != "run=deny read=deny finish=deny" {
			t.Fatalf("streaming structured tool policy deltas = %q", toolDeltas)
		}

		metaPath := filepath.Join(t.TempDir(), "stream-session-meta.json")
		recordPath := filepath.Join(t.TempDir(), "stream-session.jsonl")
		invoker := makeInvoker("model-invoke-stream-json", map[string]string{
			"AGY_FAKE_META":   metaPath,
			"AGY_FAKE_RECORD": recordPath,
		})
		invoker.AntigravitySessions = &AntigravitySessions{Root: filepath.Join(t.TempDir(), "agy-sessions")}
		defer invoker.Close()

		var s1Deltas []string
		req := ModelInvokeRequest{
			RuntimeType:     "antigravity",
			Mode:            ModelInvokeStructured,
			Model:           "gemini-pro",
			ReasoningEffort: "low",
			Instructions:    "Return JSON.",
			Input:           "turn 1",
			OutputSchema:    json.RawMessage(`{"type":"object","properties":{"ok":{"type":"boolean"}}}`),
			SessionKey:      "live:stream",
			Timeout:         15 * time.Second,
			OnDelta:         func(chunk string) { s1Deltas = append(s1Deltas, chunk) },
		}
		res1 := invoker.Invoke(t.Context(), req)
		if res1.Outcome != ModelInvokeCompleted || !res1.StatefulSession || res1.Text != `{"ok":true,"speech":"hello world","turn":1}` {
			t.Fatalf("session stream turn 1 = %+v", res1)
		}
		if strings.Join(s1Deltas, "") != `{"ok":true,"speech":"hello world","turn":1}` || len(s1Deltas) < 2 {
			t.Fatalf("session turn 1 deltas = %q", s1Deltas)
		}

		var s2Deltas []string
		req.Input = "turn 2"
		req.OnDelta = func(chunk string) { s2Deltas = append(s2Deltas, chunk) }
		res2 := invoker.Invoke(t.Context(), req)
		if res2.Outcome != ModelInvokeCompleted || !res2.StatefulSession || res2.Text != `{"ok":true,"speech":"hello world","turn":2}` {
			t.Fatalf("session stream turn 2 = %+v", res2)
		}
		if strings.Join(s2Deltas, "") != `{"ok":true,"speech":"hello world","turn":2}` || len(s2Deltas) < 2 {
			t.Fatalf("session turn 2 deltas = %q", s2Deltas)
		}

		rawMeta, err := os.ReadFile(metaPath)
		if err != nil {
			t.Fatal(err)
		}
		var meta struct {
			Args   []string `json:"args"`
			Schema string   `json:"schema"`
		}
		if err := json.Unmarshal(rawMeta, &meta); err != nil {
			t.Fatal(err)
		}
		if meta.Schema != "" || slices.Contains(meta.Args, "--json-schema") {
			t.Fatalf("streaming structured session must omit --json-schema, got meta=%+v", meta)
		}
		rawTurns, err := os.ReadFile(recordPath)
		if err != nil {
			t.Fatal(err)
		}
		turnLines := strings.Split(strings.TrimSpace(string(rawTurns)), "\n")
		if len(turnLines) != 2 {
			t.Fatalf("expected 2 session turns, got %d: %s", len(turnLines), rawTurns)
		}
		var t1, t2 struct {
			PID     int    `json:"pid"`
			Content string `json:"content"`
		}
		if json.Unmarshal([]byte(turnLines[0]), &t1) != nil || json.Unmarshal([]byte(turnLines[1]), &t2) != nil {
			t.Fatalf("failed to decode session records: %s", rawTurns)
		}
		if t1.PID == 0 || t1.PID != t2.PID {
			t.Fatalf("expected resident PID reuse across streaming structured turns: t1=%+v t2=%+v", t1, t2)
		}
		if !strings.Contains(t1.Content, structuredSchemaInstructionLead) || !strings.Contains(t1.Content, antigravityNoToolsNotice) ||
			strings.Contains(t2.Content, structuredSchemaInstructionLead) || strings.Contains(t2.Content, antigravityNoToolsNotice) {
			t.Fatalf("schema/no-tools instructions should be embedded once in turn 1 only: t1=%q t2=%q", t1.Content, t2.Content)
		}

		textInvoker := makeInvoker("model-invoke-stream", nil)
		textInvoker.AntigravitySessions = &AntigravitySessions{Root: filepath.Join(t.TempDir(), "agy-text-sessions")}
		defer textInvoker.Close()
		var textSessionDeltas []string
		resTextSess := textInvoker.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "antigravity",
			Mode:            ModelInvokeText,
			Model:           "gemini-pro",
			ReasoningEffort: "low",
			Instructions:    "Be concise.",
			Input:           "plain speech",
			SessionKey:      "live:stream-text",
			Timeout:         15 * time.Second,
			OnDelta:         func(chunk string) { textSessionDeltas = append(textSessionDeltas, chunk) },
		})
		if resTextSess.Outcome != ModelInvokeCompleted || !resTextSess.StatefulSession || resTextSess.Text != "Hello from Antigravity!" {
			t.Fatalf("text session stream = %+v", resTextSess)
		}
		if strings.Join(textSessionDeltas, "") != "Hello from Antigravity!" || len(textSessionDeltas) != 3 {
			t.Fatalf("text session deltas = %q", textSessionDeltas)
		}
	})

	t.Run("workspace_unsupported", func(t *testing.T) {
		res := makeInvoker("model-invoke", nil).Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "antigravity",
			Mode:            ModelInvokeWorkspace,
			ReasoningEffort: "low",
			Input:           "edit file",
			Timeout:         15 * time.Second,
		})
		if res.Outcome != ModelInvokeUnsupported || !strings.Contains(res.Reason, "file tools") {
			t.Fatalf("workspace result = %+v", res)
		}
	})

	t.Run("signed_out_auth_required", func(t *testing.T) {
		res := makeInvoker("signed-out", nil).Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "antigravity",
			Mode:            ModelInvokeText,
			ReasoningEffort: "low",
			Input:           "hello",
			Timeout:         15 * time.Second,
		})
		if res.Outcome != ModelInvokeAuthRequired {
			t.Fatalf("signed_out result = %+v", res)
		}
	})

	t.Run("unknown_model_incompatible", func(t *testing.T) {
		res := makeInvoker("model-invoke", nil).Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "antigravity",
			Mode:            ModelInvokeText,
			Model:           "unknown-model",
			ReasoningEffort: "low",
			Input:           "hello",
			Timeout:         15 * time.Second,
		})
		if res.Outcome != ModelInvokeRuntimeIncompatible {
			t.Fatalf("unknown_model result = %+v", res)
		}
	})

	t.Run("structured_limit_logs_size_without_payload", func(t *testing.T) {
		logged := captureProbeLog(t)
		res := makeInvoker("model-invoke-large-structured", nil).Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "antigravity",
			Mode:            ModelInvokeStructured,
			ReasoningEffort: "low",
			Input:           "private input",
			OutputSchema:    json.RawMessage(`{"type":"object"}`),
			MaxOutputChars:  100,
			Timeout:         15 * time.Second,
		})
		logs := logged.String()
		if res.Outcome != ModelInvokeOutputLimited || !strings.Contains(logs, "stage=result") ||
			!strings.Contains(logs, "max_output_chars=100") || strings.Contains(logs, "private input") || strings.Contains(logs, "aaaaa") {
			t.Fatalf("outcome=%s, log=%s", res.Outcome, logs)
		}
	})

	t.Run("overflow_output_limited", func(t *testing.T) {
		res := makeInvoker("model-invoke-overflow", nil).Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "antigravity",
			Mode:            ModelInvokeText,
			ReasoningEffort: "low",
			Input:           "lots of text",
			Timeout:         15 * time.Second,
		})
		if res.Outcome != ModelInvokeOutputLimited {
			t.Fatalf("overflow result = %+v", res)
		}
	})

	t.Run("tool_loop_fails_with_preserved_usage", func(t *testing.T) {
		wantUsage := ModelInvokeUsage{
			InputTokens:           242,
			CachedInputTokens:     100,
			CacheWriteInputTokens: 2,
			OutputTokens:          32,
			ReasoningTokens:       6,
		}
		schema := json.RawMessage(`{"type":"object","properties":{"ok":{"type":"boolean"}}}`)

		oneshotRes := makeInvoker("model-invoke-tool-loop", nil).Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "antigravity",
			Mode:            ModelInvokeStructured,
			Model:           "gemini-pro",
			ReasoningEffort: "low",
			Instructions:    "Return JSON.",
			Input:           "loop please",
			OutputSchema:    schema,
			Timeout:         15 * time.Second,
		})
		if oneshotRes.Outcome != ModelInvokeFailed || !strings.Contains(oneshotRes.Reason, "internal step limit") {
			t.Fatalf("oneshot tool_loop result = %+v, want ModelInvokeFailed", oneshotRes)
		}
		if oneshotRes.Usage == nil || *oneshotRes.Usage != wantUsage {
			t.Fatalf("oneshot tool_loop usage = %+v, want %+v", oneshotRes.Usage, wantUsage)
		}

		sessInvoker := makeInvoker("model-invoke-tool-loop", nil)
		sessInvoker.AntigravitySessions = &AntigravitySessions{Root: filepath.Join(t.TempDir(), "agy-loop-sessions")}
		defer sessInvoker.Close()
		sessRes := sessInvoker.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "antigravity",
			Mode:            ModelInvokeStructured,
			Model:           "gemini-pro",
			ReasoningEffort: "low",
			Instructions:    "Return JSON.",
			Input:           "loop please",
			OutputSchema:    schema,
			SessionKey:      "loop:1",
			StreamDeltas:    true,
			Timeout:         15 * time.Second,
		})
		if sessRes.Outcome != ModelInvokeFailed || sessRes.StatefulSession || !strings.Contains(sessRes.Reason, "internal step limit") {
			t.Fatalf("session tool_loop result = %+v, want non-retained ModelInvokeFailed", sessRes)
		}
		if sessRes.Usage == nil || *sessRes.Usage != wantUsage {
			t.Fatalf("session tool_loop usage = %+v, want %+v", sessRes.Usage, wantUsage)
		}
	})

	t.Run("timeout", func(t *testing.T) {
		res := makeInvoker("model-invoke-hang", nil).Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "antigravity",
			Mode:            ModelInvokeText,
			ReasoningEffort: "low",
			Input:           "hang",
			Timeout:         200 * time.Millisecond,
		})
		if res.Outcome != ModelInvokeTimedOut {
			t.Fatalf("timeout result = %+v", res)
		}
	})

	// Verify zero pollution in user ~/.gemini/antigravity-cli after all calls.
	entries, err := os.ReadDir(userAppData)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "antigravity-oauth-token" {
		t.Fatalf("unexpected files in user antigravity dir: %v", entries)
	}
}

func TestClassifyAntigravityModelInvokeFailure(t *testing.T) {
	cases := []struct {
		name   string
		err    error
		answer native.Outcome
		want   string
	}{
		{
			name: "start error",
			err:  errors.New("exec failed"),
			want: ModelInvokeRuntimeUnavailable,
		},
		{
			name:   "context too long failure code",
			answer: native.Outcome{Status: "failed", FailureCode: "context_too_long", ExitConfirmed: true},
			want:   ModelInvokeContextTooLong,
		},
		{
			name:   "output limited failure code",
			answer: native.Outcome{Status: "failed", FailureCode: "output_limited", ExitConfirmed: true},
			want:   ModelInvokeOutputLimited,
		},
		{
			name:   "tool loop failure code",
			answer: native.Outcome{Status: "failed", FailureCode: "tool_loop", Error: "Antigravity background call exceeded internal step limit", ExitConfirmed: true},
			want:   ModelInvokeFailed,
		},
		{
			name:   "structured context length exceeded",
			answer: native.Outcome{Status: "failed", Error: `{"error":{"code":"context_length_exceeded"}}`, ExitConfirmed: true},
			want:   ModelInvokeContextTooLong,
		},
		{
			name:   "structured model not found",
			answer: native.Outcome{Status: "failed", Error: `{"error":{"code":"model_not_found"}}`, ExitConfirmed: true},
			want:   ModelInvokeRuntimeIncompatible,
		},
		{
			name:   "structured auth error",
			answer: native.Outcome{Status: "failed", Error: `{"error":{"type":"authentication_error"}}`, ExitConfirmed: true},
			want:   ModelInvokeAuthRequired,
		},
		{
			name:   "network errno",
			answer: native.Outcome{Status: "failed", Error: "dial tcp: ECONNREFUSED", ExitConfirmed: true},
			want:   ModelInvokeRuntimeUnavailable,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := classifyAntigravityModelInvokeFailure(tc.err, tc.answer)
			if got.Outcome != tc.want {
				t.Fatalf("got %+v, want %q", got, tc.want)
			}
		})
	}
}

func TestAttachNativeModelInvokeOutcomeUnifiedAndFailureUsage(t *testing.T) {
	completed := attachNativeModelInvokeOutcome(
		ModelInvokeResult{Outcome: ModelInvokeCompleted},
		"gemini-2.5-pro",
		map[string]native.TokenCount{
			"gemini-2.5-pro": {
				Input:      500,
				CacheRead:  100000,
				CacheWrite: 2500,
				Output:     100,
				Reasoning:  20,
			},
		},
	)
	wantCompleted := ModelInvokeUsage{
		InputTokens:           103000,
		CachedInputTokens:     100000,
		CacheWriteInputTokens: 2500,
		OutputTokens:          100,
		ReasoningTokens:       20,
	}
	if completed.Model != "gemini-2.5-pro" || completed.Usage == nil || *completed.Usage != wantCompleted {
		t.Fatalf("completed = %+v (usage=%+v), want usage=%+v", completed, completed.Usage, wantCompleted)
	}

	failed := attachNativeModelInvokeOutcome(
		ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "aborted after partial"},
		"anthropic/claude-sonnet-4",
		map[string]native.TokenCount{
			"anthropic/claude-sonnet-4": {Input: 40, CacheRead: 10, CacheWrite: 5, Output: 12, Reasoning: 4},
		},
	)
	wantFailed := ModelInvokeUsage{
		InputTokens:           55,
		CachedInputTokens:     10,
		CacheWriteInputTokens: 5,
		OutputTokens:          12,
		ReasoningTokens:       4,
	}
	if failed.Model != "anthropic/claude-sonnet-4" || failed.Usage == nil || *failed.Usage != wantFailed {
		t.Fatalf("failed = %+v (usage=%+v), want usage=%+v", failed, failed.Usage, wantFailed)
	}

	zeroFailed := attachNativeModelInvokeOutcome(
		ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "no usage"},
		"anthropic/claude-sonnet-4",
		map[string]native.TokenCount{"anthropic/claude-sonnet-4": {}},
	)
	if zeroFailed.Usage != nil || zeroFailed.Model != "anthropic/claude-sonnet-4" {
		t.Fatalf("zeroFailed = %+v, want nil usage with preserved model", zeroFailed)
	}
}
