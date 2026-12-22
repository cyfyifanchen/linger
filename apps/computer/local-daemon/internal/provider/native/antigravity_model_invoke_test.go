package native

import (
	"bufio"
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func seedFakeAntigravityHome(t *testing.T, base string) string {
	t.Helper()
	userHome := filepath.Join(base, "user-home")
	userAppData := filepath.Join(userHome, ".gemini", "antigravity-cli")
	if err := os.MkdirAll(userAppData, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userAppData, "antigravity-oauth-token"), []byte("seeded-oauth"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userAppData, "settings.json"), []byte(`{"theme":"dark"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	return userHome
}

func TestAntigravityOutputLimitLogs(t *testing.T) {
	for _, tc := range []struct{ stage, wire, field string }{
		{"frame", "private-reply" + strings.Repeat("x", modelStreamMaxLineBytes), "max_bytes=4194304"},
		{"stream", `{"event":"step_update","step_update":{"text_delta":"private-reply"}}`, "max_output_chars=4"},
	} {
		var logs strings.Builder
		logger := slog.New(slog.NewTextHandler(&logs, nil))
		stops := 0
		out := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(tc.wire)), logger, 4, false, nil, func() { stops++ })
		if !out.overflowed || stops != 1 || !strings.Contains(logs.String(), "stage="+tc.stage) ||
			!strings.Contains(logs.String(), tc.field) || strings.Contains(logs.String(), "private-reply") {
			t.Fatalf("%s: overflow=%t stops=%d log=%s", tc.stage, out.overflowed, stops, logs.String())
		}
	}
}

func TestInvokeAntigravityModelIsolatedWithoutJSONSchema(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	userHome := seedFakeAntigravityHome(t, base)
	userAppData := filepath.Join(userHome, ".gemini", "antigravity-cli")

	workDir := filepath.Join(base, "work")
	scratchDir := filepath.Join(base, "scratch")
	for _, d := range []string{workDir, scratchDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	recordPath := filepath.Join(base, "requests.jsonl")
	metaPath := filepath.Join(base, "meta.json")
	env := map[string]string{
		"HOME":           userHome,
		agyFakeEnv:       "model-invoke-json",
		agyFakeRecordEnv: recordPath,
		agyFakeMetaEnv:   metaPath,
	}

	outcome, reportedModel, err := InvokeAntigravityModel(
		t.Context(),
		Profile{Program: program, Env: env},
		AntigravityModelInvokeOptions{
			WorkDir:      workDir,
			ScratchDir:   scratchDir,
			Instructions: "Return concise JSON.",
			Input:        "hello world",
			Model:        "gemini-flash",
			Effort:       "none",
		},
	)
	if err != nil {
		t.Fatal(err)
	}
	if outcome.Status != statusCompleted || !outcome.ExitConfirmed || reportedModel != "gemini-flash" || outcome.Output != `{"ok":true}` {
		t.Fatalf("outcome=%+v model=%q", outcome, reportedModel)
	}
	// stream-json output_tokens (8) already includes thinking_tokens (2).
	if usage := outcome.Usage["gemini-flash"]; usage != (TokenCount{Input: 20, Output: 8, CacheRead: 5, CacheWrite: 3, Reasoning: 2}) {
		t.Fatalf("usage=%+v", outcome.Usage)
	}

	metaBytes, err := os.ReadFile(metaPath)
	if err != nil {
		t.Fatal(err)
	}
	var meta struct {
		Args             []string `json:"args"`
		GeminiDir        string   `json:"geminiDir"`
		Effort           string   `json:"effort"`
		Schema           string   `json:"schema"`
		SchemaFileExists bool     `json:"schemaFileExists"`
		Token            string   `json:"token"`
		Settings         string   `json:"settings"`
	}
	if err := json.Unmarshal(metaBytes, &meta); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(meta.Args, "--disable-slash-commands") || slices.Contains(meta.Args, "--json-schema") || slices.Contains(meta.Args, "acp") {
		t.Fatalf("unexpected print args: %v", meta.Args)
	}
	if meta.Effort != "low" {
		t.Fatalf("effort = %q, want clamped low for none", meta.Effort)
	}
	if meta.Schema != "" || meta.SchemaFileExists {
		t.Fatalf("expected no --json-schema or schema.json file, got meta=%+v", meta)
	}
	if _, err := os.Stat(filepath.Join(scratchDir, "schema.json")); !os.IsNotExist(err) {
		t.Fatalf("unexpected schema.json in scratchDir: %v", err)
	}
	if !strings.HasPrefix(meta.GeminiDir, scratchDir) || meta.Token != "seeded-oauth" || meta.Settings != `{"theme":"dark"}` {
		t.Fatalf("unexpected isolated meta: %+v", meta)
	}

	// Verify instructions and input were passed via stdin.
	turns := readAgyPrintRecords(t, recordPath)
	if len(turns) != 1 || !strings.Contains(turns[0].Content, "Return concise JSON.") || !strings.Contains(turns[0].Content, "<input>\nhello world\n</input>") {
		t.Fatalf("unexpected stdin records: %+v", turns)
	}

	// Verify zero pollution of user ~/.gemini/antigravity-cli (only the two original files exist).
	entries, err := os.ReadDir(userAppData)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 {
		t.Fatalf("user ~/.gemini/antigravity-cli was polluted: %v", entries)
	}
}

func TestInvokeAntigravityModelHookDeniesAllTools(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	userHome := seedFakeAntigravityHome(t, base)
	workDir := filepath.Join(base, "work")
	if err := os.MkdirAll(workDir, 0o700); err != nil {
		t.Fatal(err)
	}

	// Every tool (including run_command, read_file, and finish) is denied.
	out, _, err := InvokeAntigravityModel(
		t.Context(),
		Profile{Program: program, Env: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke-tool"}},
		AntigravityModelInvokeOptions{
			WorkDir:    workDir,
			ScratchDir: t.TempDir(),
			Input:      "run tool",
			Effort:     "low",
		},
	)
	if err != nil {
		t.Fatal(err)
	}
	if out.Status != statusCompleted || !out.ExitConfirmed || out.Output != "run=deny read=deny finish=deny" {
		t.Fatalf("tool policy outcome = %+v, want run=deny read=deny finish=deny", out)
	}
}

func TestInvokeAntigravityModelFailuresAndCancel(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	t.Run("keychain_auth_succeeds_without_oauth_token_file", func(t *testing.T) {
		emptyHome := t.TempDir()
		metaPath := filepath.Join(t.TempDir(), "meta.json")
		outcome, _, err := InvokeAntigravityModel(
			t.Context(),
			Profile{Program: program, Env: map[string]string{
				"HOME":           emptyHome,
				"GEMINI_API_KEY": "unused-when-signed-in",
				agyFakeEnv:       "model-invoke",
				agyFakeMetaEnv:   metaPath,
			}},
			AntigravityModelInvokeOptions{
				WorkDir:    t.TempDir(),
				ScratchDir: t.TempDir(),
				Input:      "hi",
			},
		)
		if err != nil || outcome.Status != statusCompleted || !outcome.ExitConfirmed {
			t.Fatalf("keychain_auth outcome=%+v err=%v", outcome, err)
		}
		rawMeta, err := os.ReadFile(metaPath)
		if err != nil {
			t.Fatal(err)
		}
		var meta map[string]any
		if err := json.Unmarshal(rawMeta, &meta); err != nil {
			t.Fatal(err)
		}
		if got, _ := meta["modelProvider"].(string); got != "" {
			t.Fatalf("signed-in invocation overrode Google sign-in with modelProvider=%q", got)
		}
	})

	t.Run("signed_out_api_key_fallback_supports_gemini_and_google_keys", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			env  map[string]string
		}{
			{name: "GEMINI_API_KEY", env: map[string]string{"GEMINI_API_KEY": "fixture-key"}},
			{name: "GOOGLE_API_KEY_with_blank_mixed_case_gemini", env: map[string]string{"Gemini_Api_Key": "   ", "GOOGLE_API_KEY": "fixture-key"}},
		} {
			emptyHome := t.TempDir()
			metaPath := filepath.Join(t.TempDir(), "meta-"+tc.name+".json")
			env := map[string]string{
				"HOME":         emptyHome,
				agyFakeEnv:     "signed-out",
				agyFakeMetaEnv: metaPath,
			}
			for k, v := range tc.env {
				env[k] = v
			}
			outcome, _, err := InvokeAntigravityModel(
				t.Context(),
				Profile{Program: program, Env: env},
				AntigravityModelInvokeOptions{
					WorkDir:    t.TempDir(),
					ScratchDir: t.TempDir(),
					Input:      "hi",
				},
			)
			if err != nil || outcome.Status != statusCompleted || !outcome.ExitConfirmed {
				t.Fatalf("%s fallback outcome=%+v err=%v", tc.name, outcome, err)
			}
			rawMeta, err := os.ReadFile(metaPath)
			if err != nil {
				t.Fatal(err)
			}
			var meta map[string]any
			if err := json.Unmarshal(rawMeta, &meta); err != nil {
				t.Fatal(err)
			}
			if got, _ := meta["modelProvider"].(string); got != "gemini" {
				t.Fatalf("%s fallback modelProvider=%q, want gemini", tc.name, got)
			}
		}
	})

	t.Run("expired_token_oauth_prompt_cancels_without_url_leak", func(t *testing.T) {
		userHome := seedFakeAntigravityHome(t, t.TempDir())
		outcome, _, err := InvokeAntigravityModel(
			t.Context(),
			Profile{Program: program, Env: map[string]string{"HOME": userHome, agyFakeEnv: "signed-out"}},
			AntigravityModelInvokeOptions{
				WorkDir:    t.TempDir(),
				ScratchDir: t.TempDir(),
				Input:      "hi",
			},
		)
		if err != nil || outcome.Status != statusFailed || outcome.FailureCode != "authentication_required" || !outcome.ExitConfirmed {
			t.Fatalf("signed_out outcome=%+v err=%v", outcome, err)
		}
		if strings.Contains(outcome.Error, "oauth2") || strings.Contains(outcome.Error, "secret-token") {
			t.Fatalf("auth error leaked OAuth URL: %q", outcome.Error)
		}
	})

	t.Run("unknown_model", func(t *testing.T) {
		userHome := seedFakeAntigravityHome(t, t.TempDir())
		outcome, _, err := InvokeAntigravityModel(
			t.Context(),
			Profile{Program: program, Env: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke"}},
			AntigravityModelInvokeOptions{
				WorkDir:    t.TempDir(),
				ScratchDir: t.TempDir(),
				Model:      "unknown-model",
				Input:      "hi",
				Effort:     "low",
			},
		)
		if err != nil || outcome.Status != statusFailed || outcome.FailureCode != "model_not_offered" || !outcome.ExitConfirmed {
			t.Fatalf("unknown_model outcome=%+v err=%v", outcome, err)
		}
	})

	t.Run("prompt_structured_429", func(t *testing.T) {
		userHome := seedFakeAntigravityHome(t, t.TempDir())
		outcome, _, err := InvokeAntigravityModel(
			t.Context(),
			Profile{Program: program, Env: map[string]string{"HOME": userHome, agyFakeEnv: "prompt-error-429"}},
			AntigravityModelInvokeOptions{
				WorkDir:    t.TempDir(),
				ScratchDir: t.TempDir(),
				Input:      "hi",
				Effort:     "low",
			},
		)
		if err != nil || outcome.Status != statusFailed || outcome.FailureCode != "rate_limited" ||
			outcome.Diagnostics.StatusCode == nil || *outcome.Diagnostics.StatusCode != 429 || !outcome.ExitConfirmed {
			t.Fatalf("prompt_structured_429 outcome=%+v err=%v", outcome, err)
		}
	})

	t.Run("cancel", func(t *testing.T) {
		base := t.TempDir()
		userHome := seedFakeAntigravityHome(t, base)
		recordPath := filepath.Join(base, "requests.jsonl")
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan Outcome, 1)
		go func() {
			out, _, _ := InvokeAntigravityModel(
				ctx,
				Profile{Program: program, Env: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke-hang", agyFakeRecordEnv: recordPath}},
				AntigravityModelInvokeOptions{
					WorkDir:    base,
					ScratchDir: t.TempDir(),
					Input:      "hang",
					Effort:     "low",
				},
			)
			done <- out
		}()
		deadline := time.Now().Add(10 * time.Second)
		for {
			if raw, readErr := os.ReadFile(recordPath); readErr == nil && strings.Contains(string(raw), `"turn":1`) {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("model-invoke-hang did not start")
			}
			time.Sleep(10 * time.Millisecond)
		}
		cancel()
		select {
		case out := <-done:
			if out.Status != statusAborted || !out.ExitConfirmed {
				t.Fatalf("canceled outcome=%+v", out)
			}
		case <-time.After(15 * time.Second):
			t.Fatal("canceled model invoke did not return")
		}
	})
}

func TestAntigravityPrintEffortNormalization(t *testing.T) {
	cases := map[string]string{
		"":        "",
		"none":    "low",
		"minimal": "low",
		"low":     "low",
		"medium":  "medium",
		"high":    "high",
		"xhigh":   "xhigh",
		"max":     "max",
		"bogus":   "",
	}
	for input, want := range cases {
		if got := antigravityPrintEffort(input); got != want {
			t.Fatalf("antigravityPrintEffort(%q) = %q, want %q", input, got, want)
		}
	}
}

type agyPrintRecord struct {
	PID     int    `json:"pid"`
	Turn    int    `json:"turn"`
	Content string `json:"content"`
	Model   string `json:"model"`
	Effort  string `json:"effort"`
	Schema  string `json:"schema"`
}

func readAgyPrintRecords(t *testing.T, path string) []agyPrintRecord {
	t.Helper()
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	var records []agyPrintRecord
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 1<<20), 1<<20)
	for scanner.Scan() {
		var rec agyPrintRecord
		if err := json.Unmarshal(scanner.Bytes(), &rec); err != nil {
			t.Fatalf("invalid JSON line %q: %v", scanner.Text(), err)
		}
		records = append(records, rec)
	}
	return records
}

func TestAntigravityProbeHomeCaseInsensitiveLookup(t *testing.T) {
	wantWin := filepath.Join(`C:\Users\Alice`, ".gemini", "antigravity-cli")
	if got := localworkspace.AntigravityUserAppDataDir(map[string]string{"UserProfile": `  C:\Users\Alice  `}); got != wantWin {
		t.Fatalf("UserProfile = %q, want %q", got, wantWin)
	}
	wantHome := filepath.Join("/home/alice", ".gemini", "antigravity-cli")
	if got := localworkspace.AntigravityUserAppDataDir(map[string]string{"Home": "/home/alice", "UserProfile": `C:\Users\Bob`}); got != wantHome {
		t.Fatalf("Home precedence = %q, want %q", got, wantHome)
	}
	wantExact := filepath.Join("/exact", ".gemini", "antigravity-cli")
	if got := localworkspace.AntigravityUserAppDataDir(map[string]string{"HOME": "/exact", "Home": "/folded"}); got != wantExact {
		t.Fatalf("exact HOME = %q, want %q", got, wantExact)
	}
}

func TestInvokeAntigravityModelUnconfirmedRetainsTempAndUnlocksOnStop(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	var allowConfirm atomic.Bool
	check := func(*exec.Cmd, time.Duration) bool {
		return allowConfirm.Load()
	}
	previous := antigravityTreeCheck.Swap(&check)
	t.Cleanup(func() {
		allowConfirm.Store(true)
		_, _ = StopAllParkedResidents()
		antigravityTreeCheck.Store(previous)
	})

	userHome := seedFakeAntigravityHome(t, t.TempDir())
	tempBase := t.TempDir()
	outcome, opPath, scratchDir := func() (Outcome, string, string) {
		opTemp, err := localworkspace.PrepareOperationTemp(tempBase)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = opTemp.Close() }()
		scratch := filepath.Join(opTemp.Path, "tmp")
		if err := os.Mkdir(scratch, 0o700); err != nil {
			t.Fatal(err)
		}
		out, _, err := InvokeAntigravityModel(
			t.Context(),
			Profile{
				Program:           program,
				Env:               map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke"},
				RetainProcessTemp: opTemp.Retain,
			},
			AntigravityModelInvokeOptions{
				WorkDir:    t.TempDir(),
				ScratchDir: scratch,
				Input:      "hello",
				Effort:     "low",
			},
		)
		if err != nil {
			t.Fatalf("InvokeAntigravityModel err = %v", err)
		}
		return out, opTemp.Path, scratch
	}()

	if !outcome.ExitUnconfirmed || outcome.ExitConfirmed {
		t.Fatalf("outcome = %+v, want ExitUnconfirmed=true", outcome)
	}
	runtime.GC()
	if removed, _ := localworkspace.PruneTaskTempDirs(tempBase, nil); removed != 0 {
		t.Fatalf("PruneTaskTempDirs removed %d retained dirs", removed)
	}
	if _, err := os.Stat(filepath.Join(scratchDir, "antigravity-hooks")); err != nil {
		t.Fatalf("retained hooks dir was removed prematurely: %v", err)
	}

	allowConfirm.Store(true)
	if _, err := StopAllParkedResidents(); err != nil {
		t.Fatalf("StopAllParkedResidents: %v", err)
	}
	if _, err := os.Stat(opPath); !os.IsNotExist(err) {
		t.Fatalf("OperationTemp %s still exists after confirmed stop: %v", opPath, err)
	}
}

func TestReadAntigravityTurnStreamStepsUsageDedupAndCircuitBreaker(t *testing.T) {
	t.Run("normal_single_turn_and_empty_step_type_frames", func(t *testing.T) {
		wire := strings.Join([]string{
			`{"event":"step_update","step_update":{"text_delta":"pre-"}}`,
			`{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"ok"}}`,
			`{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response","usage":{"input_tokens":50,"output_tokens":10,"thinking_tokens":2,"cache_read_tokens":5,"cache_write_tokens":3}}}`,
			`{"event":"result","result":{"status":"SUCCESS","response":"pre-ok"}}`,
		}, "\n") + "\n"
		stops := 0
		out := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(wire)), nil, 0, true, nil, func() { stops++ })
		if out.agentSteps != 1 || out.toolSteps != 0 || out.toolLoopExceeded || stops != 0 {
			t.Fatalf("unexpected stream summary: agent=%d tool=%d loop=%v stops=%d", out.agentSteps, out.toolSteps, out.toolLoopExceeded, stops)
		}
		wantUsage := antigravityPrintUsage{InputTokens: 50, OutputTokens: 10, ThinkingTokens: 2, CacheReadTokens: 5, CacheWriteTokens: 3}
		if out.stepUsage != wantUsage {
			t.Fatalf("stepUsage = %+v, want %+v", out.stepUsage, wantUsage)
		}
	})

	t.Run("deduplicates_repeat_usage_on_same_step_index", func(t *testing.T) {
		wire := strings.Join([]string{
			`{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"agent_response","usage":{"input_tokens":100,"output_tokens":5,"cache_read_tokens":10}}}`,
			`{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response","usage":{"input_tokens":100,"output_tokens":20,"thinking_tokens":4,"cache_read_tokens":10,"cache_write_tokens":2}}}`,
			`{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response","usage":{}}}`,
			`{"event":"step_update","step_update":{"step_index":2,"state":"DONE","step_type":"agent_response","usage":{"input_tokens":30,"output_tokens":15,"thinking_tokens":1,"cache_read_tokens":80}}}`,
			`{"event":"result","result":{"status":"SUCCESS","response":"done"}}`,
		}, "\n") + "\n"
		out := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(wire)), nil, 0, true, nil, nil)
		if out.toolLoopExceeded || out.agentSteps != 2 {
			t.Fatalf("unexpected summary: agent=%d loop=%v", out.agentSteps, out.toolLoopExceeded)
		}
		wantUsage := antigravityPrintUsage{InputTokens: 130, OutputTokens: 35, ThinkingTokens: 5, CacheReadTokens: 90, CacheWriteTokens: 2}
		if out.stepUsage != wantUsage {
			t.Fatalf("stepUsage = %+v, want %+v (duplicate frame must not double-count)", out.stepUsage, wantUsage)
		}
	})

	t.Run("turn1_parallel_denied_tools_then_turn2_recovery_succeeds", func(t *testing.T) {
		wire := strings.Join([]string{
			`{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response","usage":{"input_tokens":100,"output_tokens":10}}}`,
			`{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"read_file"}}`,
			`{"event":"step_update","step_update":{"step_index":2,"state":"ERROR","step_type":"tool","tool_name":"read_file"}}`,
			`{"event":"step_update","step_update":{"step_index":3,"state":"ACTIVE","step_type":"tool_call","tool_name":"run_command"}}`,
			`{"event":"step_update","step_update":{"step_index":3,"state":"ERROR","step_type":"tool_call","tool_name":"run_command"}}`,
			`{"event":"step_update","step_update":{"step_index":4,"state":"ACTIVE","step_type":"agent_response","text_delta":"{\"ok\":true}"}}`,
			`{"event":"step_update","step_update":{"step_index":4,"state":"DONE","step_type":"agent_response","usage":{"input_tokens":20,"output_tokens":12,"cache_read_tokens":95}}}`,
			`{"event":"result","result":{"status":"SUCCESS","response":"{\"ok\":true}"}}`,
		}, "\n") + "\n"
		stops := 0
		out := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(wire)), nil, 0, true, nil, func() { stops++ })
		if out.toolLoopExceeded || stops != 0 || out.agentSteps != 2 || out.toolSteps != 2 {
			t.Fatalf("unexpected recovery summary: agent=%d tool=%d loop=%v stops=%d", out.agentSteps, out.toolSteps, out.toolLoopExceeded, stops)
		}
		wantUsage := antigravityPrintUsage{InputTokens: 120, OutputTokens: 22, CacheReadTokens: 95}
		if out.stepUsage != wantUsage {
			t.Fatalf("stepUsage = %+v, want %+v", out.stepUsage, wantUsage)
		}
	})

	t.Run("turn2_tool_call_trips_before_turn3", func(t *testing.T) {
		var logs strings.Builder
		logger := slog.New(slog.NewTextHandler(&logs, nil))
		wire := strings.Join([]string{
			`{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response","usage":{"input_tokens":100,"output_tokens":20}}}`,
			`{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"read_file"}}`,
			`{"event":"step_update","step_update":{"step_index":2,"state":"ERROR","step_type":"tool","tool_name":"read_file"}}`,
			`{"event":"step_update","step_update":{"step_index":3,"state":"DONE","step_type":"agent_response","usage":{"input_tokens":40,"output_tokens":12,"cache_read_tokens":80}}}`,
			`{"event":"step_update","step_update":{"step_index":4,"state":"ACTIVE","step_type":"tool","tool_name":"run_command"}}`,
			`{"event":"step_update","step_update":{"step_index":5,"state":"ACTIVE","step_type":"agent_response","text_delta":"must-not-read"}}`,
		}, "\n") + "\n"
		stops := 0
		var deltas []string
		out := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(wire)), logger, 0, false, func(s string) {
			deltas = append(deltas, s)
		}, func() { stops++ })
		if !out.toolLoopExceeded || stops != 1 || out.agentSteps != 2 || out.toolSteps != 2 {
			t.Fatalf("unexpected abort summary: agent=%d tool=%d loop=%v stops=%d", out.agentSteps, out.toolSteps, out.toolLoopExceeded, stops)
		}
		if len(deltas) != 0 {
			t.Fatalf("unexpected deltas after abort: %q", deltas)
		}
		wantUsage := antigravityPrintUsage{InputTokens: 140, OutputTokens: 32, CacheReadTokens: 80}
		if out.stepUsage != wantUsage {
			t.Fatalf("preserved stepUsage = %+v, want %+v", out.stepUsage, wantUsage)
		}
		logText := logs.String()
		if !strings.Contains(logText, "antigravity.tool_loop_aborted") ||
			!strings.Contains(logText, "agent_steps=2") ||
			!strings.Contains(logText, "tool_steps=2") ||
			!strings.Contains(logText, "last_tool=run_command") ||
			strings.Contains(logText, "must-not-read") {
			t.Fatalf("unexpected tool_loop_aborted log: %s", logText)
		}
	})

	t.Run("reminder_loop_without_tools_trips_on_step3", func(t *testing.T) {
		var logs strings.Builder
		logger := slog.New(slog.NewTextHandler(&logs, nil))
		wire := strings.Join([]string{
			`{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"draft1"}}`,
			`{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response","usage":{"input_tokens":60,"output_tokens":10}}}`,
			`{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"agent_response","text_delta":"draft2"}}`,
			`{"event":"step_update","step_update":{"step_index":2,"state":"DONE","step_type":"agent_response","usage":{"input_tokens":20,"output_tokens":8,"cache_read_tokens":50}}}`,
			`{"event":"step_update","step_update":{"step_index":3,"state":"ACTIVE","step_type":"agent_response","text_delta":"secret-turn3"}}`,
		}, "\n") + "\n"
		stops := 0
		var deltas []string
		out := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(wire)), logger, 0, false, func(s string) {
			deltas = append(deltas, s)
		}, func() { stops++ })
		if !out.toolLoopExceeded || stops != 1 || out.agentSteps != 3 || out.toolSteps != 0 {
			t.Fatalf("unexpected reminder abort summary: agent=%d tool=%d loop=%v stops=%d", out.agentSteps, out.toolSteps, out.toolLoopExceeded, stops)
		}
		if strings.Contains(strings.Join(deltas, ""), "secret-turn3") {
			t.Fatalf("turn 3 delta leaked to OnDelta: %q", deltas)
		}
		wantUsage := antigravityPrintUsage{InputTokens: 80, OutputTokens: 18, CacheReadTokens: 50}
		if out.stepUsage != wantUsage {
			t.Fatalf("preserved stepUsage = %+v, want %+v", out.stepUsage, wantUsage)
		}
		logText := logs.String()
		if !strings.Contains(logText, "antigravity.tool_loop_aborted") ||
			!strings.Contains(logText, "agent_steps=3") ||
			!strings.Contains(logText, "tool_steps=0") ||
			strings.Contains(logText, "secret-turn3") || strings.Contains(logText, "draft1") {
			t.Fatalf("unexpected reminder abort log: %s", logText)
		}
	})

	t.Run("step_index_zero_and_nil_do_not_collide", func(t *testing.T) {
		wire := strings.Join([]string{
			`{"event":"step_update","step_update":{"step_index":0,"state":"ACTIVE","step_type":"agent_response","usage":{"input_tokens":50,"output_tokens":5}}}`,
			`{"event":"step_update","step_update":{"step_index":0,"state":"DONE","step_type":"agent_response","usage":{"input_tokens":50,"output_tokens":20,"thinking_tokens":3}}}`,
			`{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"tool","tool_name":"read_file"}}`,
			`{"event":"step_update","step_update":{"state":"ERROR","step_type":"tool","tool_name":"read_file"}}`,
			`{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"agent_response","text_delta":"{\"ok\":"}}`,
			`{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"agent_response","text_delta":"true}"}}`,
			`{"event":"step_update","step_update":{"state":"DONE","step_type":"agent_response","usage":{"input_tokens":25,"output_tokens":8,"thinking_tokens":1,"cache_read_tokens":40}}}`,
			`{"event":"result","result":{"status":"SUCCESS","response":"{\"ok\":true}"}}`,
		}, "\n") + "\n"
		stops := 0
		out := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(wire)), nil, 0, true, nil, func() { stops++ })
		if out.toolLoopExceeded || stops != 0 || out.agentSteps != 2 || out.toolSteps != 1 {
			t.Fatalf("unexpected step_index 0 vs nil summary: agent=%d tool=%d loop=%v stops=%d", out.agentSteps, out.toolSteps, out.toolLoopExceeded, stops)
		}
		wantUsage := antigravityPrintUsage{InputTokens: 75, OutputTokens: 28, ThinkingTokens: 4, CacheReadTokens: 40}
		if out.stepUsage != wantUsage {
			t.Fatalf("stepUsage = %+v, want %+v (step_index 0 and omitted step_index must not collide)", out.stepUsage, wantUsage)
		}
	})

	t.Run("tool_step_cap_trips_on_ninth_tool_step", func(t *testing.T) {
		// Eight parallel tool steps on Turn 1 plus Turn 2 recovery still succeeds.
		var eightLines []string
		eightLines = append(eightLines, `{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response","usage":{"input_tokens":100,"output_tokens":10}}}`)
		for i := 2; i < 2+antigravityMaxInternalToolSteps; i++ {
			for _, state := range []string{"ACTIVE", "ERROR"} {
				line, _ := json.Marshal(map[string]any{
					"event": "step_update",
					"step_update": map[string]any{
						"step_index": i,
						"state":      state,
						"step_type":  "tool",
						"tool_name":  "read_file",
					},
				})
				eightLines = append(eightLines, string(line))
			}
		}
		eightLines = append(eightLines,
			`{"event":"step_update","step_update":{"step_index":20,"state":"DONE","step_type":"agent_response","text_delta":"{\"ok\":true}","usage":{"input_tokens":20,"output_tokens":5}}}`,
			`{"event":"result","result":{"status":"SUCCESS","response":"{\"ok\":true}"}}`,
		)
		stops := 0
		okOut := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(strings.Join(eightLines, "\n")+"\n")), nil, 0, true, nil, func() { stops++ })
		if okOut.toolLoopExceeded || stops != 0 || okOut.agentSteps != 2 || okOut.toolSteps != antigravityMaxInternalToolSteps {
			t.Fatalf("8 tool steps should be allowed: agent=%d tool=%d loop=%v stops=%d", okOut.agentSteps, okOut.toolSteps, okOut.toolLoopExceeded, stops)
		}

		// Ninth tool step on Turn 1 trips the independent tool cap.
		var nineLines []string
		nineLines = append(nineLines, `{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response","usage":{"input_tokens":100,"output_tokens":10}}}`)
		for i := 2; i <= antigravityMaxInternalToolSteps+2; i++ {
			line, _ := json.Marshal(map[string]any{
				"event": "step_update",
				"step_update": map[string]any{
					"step_index": i,
					"state":      "ACTIVE",
					"step_type":  "tool",
					"tool_name":  "read_file",
				},
			})
			nineLines = append(nineLines, string(line))
		}
		stops = 0
		tripped := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(strings.Join(nineLines, "\n")+"\n")), nil, 0, false, nil, func() { stops++ })
		if !tripped.toolLoopExceeded || stops != 1 || tripped.agentSteps != 1 || tripped.toolSteps != antigravityMaxInternalToolSteps+1 {
			t.Fatalf("9th tool step should trip cap: agent=%d tool=%d loop=%v stops=%d", tripped.agentSteps, tripped.toolSteps, tripped.toolLoopExceeded, stops)
		}

		// Independent cap also trips when no agent_response frames are emitted.
		var noAgentLines []string
		for i := 1; i <= antigravityMaxInternalToolSteps+1; i++ {
			line, _ := json.Marshal(map[string]any{
				"event": "step_update",
				"step_update": map[string]any{
					"step_index": i,
					"state":      "ACTIVE",
					"step_type":  "tool",
					"tool_name":  "run_command",
				},
			})
			noAgentLines = append(noAgentLines, string(line))
		}
		stops = 0
		noAgentTripped := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(strings.Join(noAgentLines, "\n")+"\n")), nil, 0, false, nil, func() { stops++ })
		if !noAgentTripped.toolLoopExceeded || stops != 1 || noAgentTripped.agentSteps != 0 || noAgentTripped.toolSteps != antigravityMaxInternalToolSteps+1 {
			t.Fatalf("9 tool steps without agent_response should trip cap: agent=%d tool=%d loop=%v stops=%d", noAgentTripped.agentSteps, noAgentTripped.toolSteps, noAgentTripped.toolLoopExceeded, stops)
		}
	})

	t.Run("unindexed_agent_closed_by_tool_trips_on_turn2_tool", func(t *testing.T) {
		wire := strings.Join([]string{
			`{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"agent_response","text_delta":"t1"}}`,
			`{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"tool","tool_name":"read_file"}}`,
			`{"event":"step_update","step_update":{"state":"ERROR","step_type":"tool","tool_name":"read_file"}}`,
			`{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"agent_response","text_delta":"t2"}}`,
			`{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"tool","tool_name":"run_command"}}`,
		}, "\n") + "\n"
		stops := 0
		out := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(wire)), nil, 0, false, nil, func() { stops++ })
		if !out.toolLoopExceeded || stops != 1 || out.agentSteps != 2 || out.toolSteps != 2 {
			t.Fatalf("unindexed agent->tool->agent->tool = (agent=%d tool=%d loop=%v stops=%d), want agent=2 tool=2 loop=true stops=1",
				out.agentSteps, out.toolSteps, out.toolLoopExceeded, stops)
		}
	})

	t.Run("unindexed_agent_error_closes_step_and_third_step_trips", func(t *testing.T) {
		wire := strings.Join([]string{
			`{"event":"step_update","step_update":{"state":"ERROR","step_type":"agent_response"}}`,
			`{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"agent_response","text_delta":"t2"}}`,
			`{"event":"step_update","step_update":{"state":"ERROR","step_type":"agent_response"}}`,
			`{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"agent_response","text_delta":"t3"}}`,
		}, "\n") + "\n"
		stops := 0
		out := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(wire)), nil, 0, false, nil, func() { stops++ })
		if !out.toolLoopExceeded || stops != 1 || out.agentSteps != 3 || out.toolSteps != 0 {
			t.Fatalf("unindexed agent ERROR sequence = (agent=%d tool=%d loop=%v stops=%d), want agent=3 tool=0 loop=true stops=1",
				out.agentSteps, out.toolSteps, out.toolLoopExceeded, stops)
		}
	})

	t.Run("unindexed_tool_progress_frames_dedup_same_tool_and_count_distinct_tool", func(t *testing.T) {
		lines := []string{
			`{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"agent_response","text_delta":"t1"}}`,
			`{"event":"step_update","step_update":{"state":"PENDING","step_type":"tool","tool_name":"read_file"}}`,
			`{"event":"step_update","step_update":{"state":"RUNNING","step_type":"tool","tool_name":"read_file"}}`,
		}
		for range 10 {
			lines = append(lines, `{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"tool","tool_name":"read_file"}}`)
		}
		lines = append(lines,
			`{"event":"step_update","step_update":{"state":"ERROR","step_type":"tool","tool_name":"read_file"}}`,
			`{"event":"step_update","step_update":{"state":"DONE","step_type":"agent_response","text_delta":"{\"ok\":true}"}}`,
			`{"event":"result","result":{"status":"SUCCESS","response":"{\"ok\":true}"}}`,
		)
		stops := 0
		sameToolOut := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(strings.Join(lines, "\n")+"\n")), nil, 0, true, nil, func() { stops++ })
		if sameToolOut.toolLoopExceeded || stops != 0 || sameToolOut.agentSteps != 2 || sameToolOut.toolSteps != 1 {
			t.Fatalf("same-tool progress frames = (agent=%d tool=%d loop=%v stops=%d), want agent=2 tool=1 loop=false stops=0",
				sameToolOut.agentSteps, sameToolOut.toolSteps, sameToolOut.toolLoopExceeded, stops)
		}

		// A distinct tool_name arriving while an unindexed tool is still open increments toolSteps.
		distinctWire := strings.Join([]string{
			`{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"agent_response","text_delta":"t1"}}`,
			`{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"tool","tool_name":"read_file"}}`,
			`{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"tool","tool_name":"run_command"}}`,
			`{"event":"step_update","step_update":{"state":"ERROR","step_type":"tool","tool_name":"run_command"}}`,
			`{"event":"step_update","step_update":{"state":"DONE","step_type":"agent_response","text_delta":"{\"ok\":true}"}}`,
			`{"event":"result","result":{"status":"SUCCESS","response":"{\"ok\":true}"}}`,
		}, "\n") + "\n"
		stops = 0
		distinctOut := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(distinctWire)), nil, 0, true, nil, func() { stops++ })
		if distinctOut.toolLoopExceeded || stops != 0 || distinctOut.agentSteps != 2 || distinctOut.toolSteps != 2 {
			t.Fatalf("distinct-tool non-terminal frames = (agent=%d tool=%d loop=%v stops=%d), want agent=2 tool=2 loop=false stops=0",
				distinctOut.agentSteps, distinctOut.toolSteps, distinctOut.toolLoopExceeded, stops)
		}
	})
}

func TestReconcileAntigravityUsage(t *testing.T) {
	stepSum := antigravityPrintUsage{InputTokens: 130, OutputTokens: 35, ThinkingTokens: 8, CacheReadTokens: 120, CacheWriteTokens: 4}
	underReported := antigravityPrintUsage{InputTokens: 30, OutputTokens: 15, ThinkingTokens: 3, CacheReadTokens: 110}
	higherReported := antigravityPrintUsage{InputTokens: 200, OutputTokens: 40, ThinkingTokens: 8, CacheReadTokens: 120, CacheWriteTokens: 4}
	tiedMissingThinking := antigravityPrintUsage{InputTokens: 130, OutputTokens: 35, ThinkingTokens: 0, CacheReadTokens: 120, CacheWriteTokens: 4}
	tiedEqualThinking := antigravityPrintUsage{InputTokens: 130, OutputTokens: 35, ThinkingTokens: 8, CacheReadTokens: 120, CacheWriteTokens: 4, TotalTokens: 999}

	if got := reconcileAntigravityUsage(nil, stepSum); got != stepSum {
		t.Fatalf("nil reported = %+v, want %+v", got, stepSum)
	}
	zero := antigravityPrintUsage{}
	if got := reconcileAntigravityUsage(&zero, stepSum); got != stepSum {
		t.Fatalf("zero reported = %+v, want %+v", got, stepSum)
	}
	if got := reconcileAntigravityUsage(&underReported, stepSum); got != stepSum {
		t.Fatalf("under-reported = %+v, want %+v", got, stepSum)
	}
	if got := reconcileAntigravityUsage(&higherReported, stepSum); got != higherReported {
		t.Fatalf("higher reported = %+v, want %+v", got, higherReported)
	}
	if got := reconcileAntigravityUsage(&tiedMissingThinking, stepSum); got != stepSum {
		t.Fatalf("billed tie with higher stepSum thinking = %+v, want %+v", got, stepSum)
	}
	if got := reconcileAntigravityUsage(&tiedEqualThinking, stepSum); got != tiedEqualThinking {
		t.Fatalf("billed tie with equal thinking = %+v, want %+v", got, tiedEqualThinking)
	}
	if got := reconcileAntigravityUsage(&underReported, zero); got != underReported {
		t.Fatalf("zero stepSum = %+v, want %+v", got, underReported)
	}
}

func TestInvokeAntigravityModelMultiStepRecoveryAndToolLoopAbort(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	userHome := seedFakeAntigravityHome(t, t.TempDir())

	t.Run("multi_step_recovery_reconciles_usage_and_logs_warning", func(t *testing.T) {
		var logs strings.Builder
		logger := slog.New(slog.NewTextHandler(&logs, nil))
		out, _, err := InvokeAntigravityModel(
			t.Context(),
			Profile{
				Program: program,
				Env:     map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke-multi-step-recovery"},
				Logger:  logger,
			},
			AntigravityModelInvokeOptions{
				WorkDir:    t.TempDir(),
				ScratchDir: t.TempDir(),
				Model:      "gemini-flash",
				Input:      "recover please",
				Effort:     "low",
			},
		)
		if err != nil {
			t.Fatal(err)
		}
		if out.Status != statusCompleted || !out.ExitConfirmed || out.Output != `{"ok":true,"recovered":true}` {
			t.Fatalf("recovery outcome = %+v", out)
		}
		// Deduplicated Turn 1 (100/20/5/10/4) + Turn 2 (30/15/3/110/0) beats under-reported result.usage.
		wantUsage := TokenCount{Input: 130, Output: 35, CacheRead: 120, CacheWrite: 4, Reasoning: 8}
		if got := out.Usage["gemini-flash"]; got != wantUsage {
			t.Fatalf("reconciled usage = %+v, want %+v", got, wantUsage)
		}
		logText := logs.String()
		if !strings.Contains(logText, "antigravity.model_invoke.multi_step") ||
			!strings.Contains(logText, "mode=oneshot") ||
			!strings.Contains(logText, "agent_steps=2") ||
			!strings.Contains(logText, "tool_steps=2") {
			t.Fatalf("missing multi_step warning log: %s", logText)
		}
	})

	t.Run("tool_loop_aborts_cleanly_and_preserves_usage", func(t *testing.T) {
		var logs strings.Builder
		logger := slog.New(slog.NewTextHandler(&logs, nil))
		started := time.Now()
		out, _, err := InvokeAntigravityModel(
			t.Context(),
			Profile{
				Program: program,
				Env:     map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke-tool-loop"},
				Logger:  logger,
			},
			AntigravityModelInvokeOptions{
				WorkDir:      t.TempDir(),
				ScratchDir:   t.TempDir(),
				Model:        "gemini-flash",
				Instructions: "secret-prompt-text",
				Input:        "secret-user-input",
				Effort:       "low",
			},
		)
		elapsed := time.Since(started)
		if err != nil {
			t.Fatal(err)
		}
		if elapsed >= 1500*time.Millisecond {
			t.Fatalf("tool_loop abort stalled for %v (want immediate terminate < 1.5s)", elapsed)
		}
		if out.Status != statusFailed || out.FailureCode != "tool_loop" || !out.ExitConfirmed {
			t.Fatalf("tool_loop outcome = %+v, want failed/tool_loop/ExitConfirmed", out)
		}
		wantUsage := TokenCount{Input: 140, Output: 32, CacheRead: 100, CacheWrite: 2, Reasoning: 6}
		if got := out.Usage["gemini-flash"]; got != wantUsage {
			t.Fatalf("preserved usage = %+v, want %+v", got, wantUsage)
		}
		logText := logs.String()
		if !strings.Contains(logText, "antigravity.tool_loop_aborted") ||
			!strings.Contains(logText, "agent_steps=2") ||
			!strings.Contains(logText, "tool_steps=2") ||
			!strings.Contains(logText, "last_tool=run_command") ||
			strings.Contains(logText, "secret-prompt-text") ||
			strings.Contains(logText, "secret-user-input") {
			t.Fatalf("unexpected tool_loop log: %s", logText)
		}
	})

	t.Run("reminder_loop_aborts_on_step3_and_preserves_usage", func(t *testing.T) {
		var logs strings.Builder
		logger := slog.New(slog.NewTextHandler(&logs, nil))
		var deltas []string
		started := time.Now()
		out, _, err := InvokeAntigravityModel(
			t.Context(),
			Profile{
				Program: program,
				Env:     map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke-reminder-loop"},
				Logger:  logger,
			},
			AntigravityModelInvokeOptions{
				WorkDir:    t.TempDir(),
				ScratchDir: t.TempDir(),
				Model:      "gemini-flash",
				Input:      "reminder loop",
				Effort:     "low",
				OnDelta:    func(s string) { deltas = append(deltas, s) },
			},
		)
		elapsed := time.Since(started)
		if err != nil {
			t.Fatal(err)
		}
		if elapsed >= 1500*time.Millisecond {
			t.Fatalf("reminder_loop abort stalled for %v (want immediate terminate < 1.5s)", elapsed)
		}
		if out.Status != statusFailed || out.FailureCode != "tool_loop" || !out.ExitConfirmed {
			t.Fatalf("reminder_loop outcome = %+v, want failed/tool_loop/ExitConfirmed", out)
		}
		wantUsage := TokenCount{Input: 80, Output: 18, CacheRead: 55, CacheWrite: 0, Reasoning: 2}
		if got := out.Usage["gemini-flash"]; got != wantUsage {
			t.Fatalf("preserved usage = %+v, want %+v", got, wantUsage)
		}
		if strings.Contains(strings.Join(deltas, ""), "secret-turn3-leak") {
			t.Fatalf("turn 3 delta leaked: %q", deltas)
		}
		logText := logs.String()
		if !strings.Contains(logText, "antigravity.tool_loop_aborted") ||
			!strings.Contains(logText, "agent_steps=3") ||
			!strings.Contains(logText, "tool_steps=0") ||
			strings.Contains(logText, "secret-turn3-leak") ||
			strings.Contains(logText, "draft 1") {
			t.Fatalf("unexpected reminder_loop log: %s", logText)
		}
	})
}
