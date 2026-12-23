package native

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestAntigravityModelSessionsReuseProcessAndSubtractDeltaUsage(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	userHome := seedFakeAntigravityHome(t, base)
	workDir := filepath.Join(base, "work")
	rootDir := filepath.Join(base, "sessions")
	for _, d := range []string{workDir, rootDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	recordPath := filepath.Join(base, "turns.jsonl")
	metaPath := filepath.Join(base, "meta.json")
	sessions := &AntigravityModelSessions{}
	defer sessions.Close()

	runtimeCfg := AntigravityModelRuntime{
		Executable: program,
		Version:    "1.5.21",
		Model:      "gemini-flash",
		Environment: map[string]string{
			"HOME":           userHome,
			agyFakeEnv:       "model-invoke-json",
			agyFakeRecordEnv: recordPath,
			agyFakeMetaEnv:   metaPath,
		},
		Dir:             workDir,
		Root:            rootDir,
		AuthFingerprint: "fp-1",
	}

	ans1, err := sessions.Run(t.Context(), runtimeCfg, AntigravityModelCall{
		Session:      "task-1",
		Instructions: "System rules.\nSchema v1.",
		Input:        "step one",
		Effort:       "low",
	})
	if err != nil {
		t.Fatal(err)
	}
	if ans1.Text != `{"ok":true,"turn":1}` || ans1.Model != "gemini-flash" ||
		ans1.Input != 28 || ans1.CachedInput != 5 || ans1.CacheWrite != 3 || ans1.Output != 8 || ans1.Reasoning != 2 {
		t.Fatalf("turn 1 answer = %+v", ans1)
	}

	ans2, err := sessions.Run(t.Context(), runtimeCfg, AntigravityModelCall{
		Session:      "task-1",
		Instructions: "System rules.\nSchema v1.",
		Input:        "step two",
		Effort:       "low",
	})
	if err != nil {
		t.Fatal(err)
	}
	// Turn 2 delta: input=4 + cache_read=25 = 29, output=6, reasoning=1.
	if ans2.Text != `{"ok":true,"turn":2}` || ans2.Model != "gemini-flash" ||
		ans2.Input != 29 || ans2.CachedInput != 25 || ans2.CacheWrite != 0 || ans2.Output != 6 || ans2.Reasoning != 1 {
		t.Fatalf("turn 2 answer = %+v", ans2)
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
	if meta.Schema != "" || meta.SchemaFileExists || strings.Contains(strings.Join(meta.Args, " "), "--json-schema") {
		t.Fatalf("resident session must omit --json-schema and schema.json, got meta=%+v", meta)
	}

	records := readAgyPrintRecords(t, recordPath)
	if len(records) != 2 {
		t.Fatalf("expected 2 records, got %d", len(records))
	}
	if records[0].PID != records[1].PID {
		t.Fatalf("expected same PID across turns, got %d and %d", records[0].PID, records[1].PID)
	}
	if !strings.Contains(records[0].Content, "System rules.\nSchema v1.") || !strings.Contains(records[0].Content, "step one") {
		t.Fatalf("turn 1 content missing instructions/input: %q", records[0].Content)
	}
	if strings.Contains(records[1].Content, "System rules.") || records[1].Content != "step two" {
		t.Fatalf("turn 2 content should send only new input, got %q", records[1].Content)
	}

	// Changing instructions (e.g. embedded schema) must retire the previous process and start a new PID.
	ans3, err := sessions.Run(t.Context(), runtimeCfg, AntigravityModelCall{
		Session:      "task-1",
		Instructions: "System rules.\nSchema v2.",
		Input:        "step three",
		Effort:       "low",
	})
	if err != nil {
		t.Fatal(err)
	}
	if ans3.Text != `{"ok":true,"turn":1}` {
		t.Fatalf("turn 3 after instructions change = %+v, want fresh turn 1", ans3)
	}
	records = readAgyPrintRecords(t, recordPath)
	if len(records) != 3 || records[2].PID == records[1].PID {
		t.Fatalf("expected new PID after instructions change: %+v", records)
	}
}

func TestAntigravityModelSessionsRetiresOnMaxInputLimitAndBusyFallback(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	userHome := seedFakeAntigravityHome(t, base)
	workDir := filepath.Join(base, "work")
	rootDir := filepath.Join(base, "sessions")
	for _, d := range []string{workDir, rootDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("max_input_tokens_retires", func(t *testing.T) {
		recordPath := filepath.Join(t.TempDir(), "turns.jsonl")
		sessions := &AntigravityModelSessions{MaxInputTokens: 100_000}
		defer sessions.Close()
		rt := AntigravityModelRuntime{
			Executable:  program,
			Version:     "1.5.21",
			Model:       "gemini-flash",
			Environment: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke-heavy-input", agyFakeRecordEnv: recordPath},
			Dir:         workDir,
			Root:        rootDir,
		}
		call := AntigravityModelCall{Session: "heavy", Instructions: "Rules", Input: "a", Effort: "low"}
		if _, err := sessions.Run(t.Context(), rt, call); err != nil {
			t.Fatal(err)
		}
		if _, err := sessions.Run(t.Context(), rt, call); err != nil {
			t.Fatal(err)
		}
		records := readAgyPrintRecords(t, recordPath)
		if len(records) != 2 || records[0].PID == records[1].PID {
			t.Fatalf("expected process rotation after heavy input: %+v", records)
		}
	})

	t.Run("max_output_chars_returns_output_limited", func(t *testing.T) {
		sessions := &AntigravityModelSessions{}
		defer sessions.Close()
		var logs strings.Builder
		rt := AntigravityModelRuntime{
			Logger:      slog.New(slog.NewTextHandler(&logs, nil)),
			Executable:  program,
			Version:     "1.5.21",
			Model:       "gemini-flash",
			Environment: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke-large-structured"},
			Dir:         workDir,
			Root:        rootDir,
		}
		ans, err := sessions.Run(t.Context(), rt, AntigravityModelCall{
			Session:        "cap",
			Instructions:   "Rules",
			Input:          "go",
			Effort:         "low",
			MaxOutputChars: 100,
		})
		if !errors.Is(err, ErrAntigravityModelOutputLimit) || ans.Text == "" {
			t.Fatalf("got ans=%+v err=%v, want ErrAntigravityModelOutputLimit", ans, err)
		}
		if !strings.Contains(logs.String(), "stage=result") || strings.Contains(logs.String(), "aaaaa") {
			t.Fatalf("unexpected session limit log: %s", logs.String())
		}
	})

	t.Run("busy_session_and_idle_cleanup", func(t *testing.T) {
		gate := filepath.Join(t.TempDir(), "gate")
		sessions := &AntigravityModelSessions{Idle: 50 * time.Millisecond}
		defer sessions.Close()
		rt := AntigravityModelRuntime{
			Executable:  program,
			Version:     "1.5.21",
			Model:       "gemini-flash",
			Environment: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke", agyFakeGateEnv: gate},
			Dir:         workDir,
			Root:        rootDir,
		}
		call := AntigravityModelCall{Session: "concurrent", Instructions: "Rules", Input: "first", Effort: "low"}
		firstDone := make(chan error, 1)
		go func() {
			_, runErr := sessions.Run(t.Context(), rt, call)
			firstDone <- runErr
		}()
		deadline := time.Now().Add(10 * time.Second)
		for {
			if _, statErr := os.Stat(gate + ".started"); statErr == nil {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("first call did not reach gate")
			}
			time.Sleep(10 * time.Millisecond)
		}
		if _, busyErr := sessions.Run(t.Context(), rt, call); !errors.Is(busyErr, ErrAntigravityModelSessionBusy) {
			t.Fatalf("concurrent call err = %v, want ErrAntigravityModelSessionBusy", busyErr)
		}
		if err := os.WriteFile(gate, []byte("go"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := <-firstDone; err != nil {
			t.Fatal(err)
		}
		// Wait past Idle and confirm the session directory is cleaned up.
		cleanDeadline := time.Now().Add(5 * time.Second)
		for {
			entries, _ := os.ReadDir(rootDir)
			if len(entries) == 0 {
				break
			}
			if time.Now().After(cleanDeadline) {
				t.Fatalf("idle session dirs survived: %v", entries)
			}
			time.Sleep(20 * time.Millisecond)
		}
	})

	t.Run("prunes_stale_dirs_and_retains_unconfirmed_exit_until_stopped", func(t *testing.T) {
		sessRoot := t.TempDir()
		abandoned := filepath.Join(sessRoot, localworkspace.TaskTempDirPrefix+"crashed")
		if err := os.MkdirAll(abandoned, 0o700); err != nil {
			t.Fatal(err)
		}
		lock, err := localworkspace.LockTaskTempDir(abandoned)
		if err != nil {
			t.Fatal(err)
		}
		localworkspace.ReleaseTaskTempLock(lock)

		sessions := &AntigravityModelSessions{}
		var allowConfirm atomic.Bool
		check := func(*exec.Cmd, time.Duration) bool {
			return allowConfirm.Load()
		}
		previous := antigravityTreeCheck.Swap(&check)
		t.Cleanup(func() {
			allowConfirm.Store(true)
			sessions.Close()
			_, _ = StopAllParkedResidents()
			antigravityTreeCheck.Store(previous)
		})
		rt := AntigravityModelRuntime{
			Executable:  program,
			Version:     "1.5.21",
			Model:       "gemini-flash",
			Environment: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke"},
			Dir:         workDir,
			Root:        sessRoot,
		}
		call := AntigravityModelCall{Session: "retain-test", Instructions: "Rules", Input: "hi", Effort: "low"}
		if _, err := sessions.Run(t.Context(), rt, call); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(abandoned); !os.IsNotExist(err) {
			t.Fatalf("stale abandoned session dir was not pruned on startup: %v", err)
		}

		// Close while tree exit is unconfirmed: hooks and session dir must stay retained.
		sessions.Close()
		runtime.GC()
		if removed, _ := localworkspace.PruneTaskTempDirs(sessRoot, nil); removed != 0 {
			t.Fatalf("PruneTaskTempDirs removed %d retained session dirs", removed)
		}
		entries, err := os.ReadDir(sessRoot)
		if err != nil || len(entries) != 1 {
			t.Fatalf("expected 1 retained session dir while unconfirmed, got %v (err=%v)", entries, err)
		}
		retainedHooks := filepath.Join(sessRoot, entries[0].Name(), "antigravity-hooks")
		if _, err := os.Stat(retainedHooks); err != nil {
			t.Fatalf("retained session hooks dir removed prematurely: %v", err)
		}

		allowConfirm.Store(true)
		if _, err := StopAllParkedResidents(); err != nil {
			t.Fatalf("StopAllParkedResidents: %v", err)
		}
		after, _ := os.ReadDir(sessRoot)
		if len(after) != 0 {
			t.Fatalf("retained session dir survived confirmed stop: %v", after)
		}
	})

	t.Run("signed_out_google_api_key_fallback_reuses_resident_process", func(t *testing.T) {
		for _, fakeMode := range []string{"signed-out", "signed-out-result"} {
			recordPath := filepath.Join(t.TempDir(), "api-key-turns.ndjson")
			sessions := &AntigravityModelSessions{}
			t.Cleanup(sessions.Close)

			rt := AntigravityModelRuntime{
				Executable: program,
				Version:    "1.5.21",
				Model:      "gemini-flash",
				Environment: map[string]string{
					"HOME":           t.TempDir(),
					"Gemini_Api_Key": "  ",
					"GOOGLE_API_KEY": "fixture-google-key",
					agyFakeEnv:       fakeMode,
					agyFakeRecordEnv: recordPath,
				},
				Dir:  workDir,
				Root: t.TempDir(),
			}
			ans1, err := sessions.Run(t.Context(), rt, AntigravityModelCall{
				Session:      "api-key-sess",
				Instructions: "Rules",
				Input:        "turn-1",
				Effort:       "low",
			})
			if err != nil || ans1.Text == "" {
				t.Fatalf("%s turn 1 err=%v ans=%+v", fakeMode, err, ans1)
			}
			ans2, err := sessions.Run(t.Context(), rt, AntigravityModelCall{
				Session:      "api-key-sess",
				Instructions: "Rules",
				Input:        "turn-2",
				Effort:       "low",
			})
			if err != nil || ans2.Text == "" {
				t.Fatalf("%s turn 2 err=%v ans=%+v", fakeMode, err, ans2)
			}
			rawRecords, err := os.ReadFile(recordPath)
			if err != nil {
				t.Fatal(err)
			}
			lines := strings.Split(strings.TrimSpace(string(rawRecords)), "\n")
			if fakeMode == "signed-out-result" {
				// Attempt 1 records 1 failed turn before exiting; retry records turns 1 and 2.
				if len(lines) != 3 {
					t.Fatalf("%s recorded turns = %d, want 3:\n%s", fakeMode, len(lines), rawRecords)
				}
				lines = lines[1:]
			} else if len(lines) != 2 {
				t.Fatalf("%s recorded turns = %d, want 2:\n%s", fakeMode, len(lines), rawRecords)
			}
			var rec1, rec2 struct {
				PID           int    `json:"pid"`
				Turn          int    `json:"turn"`
				ModelProvider string `json:"modelProvider"`
			}
			if err := json.Unmarshal([]byte(lines[0]), &rec1); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal([]byte(lines[1]), &rec2); err != nil {
				t.Fatal(err)
			}
			if rec1.PID == 0 || rec1.PID != rec2.PID || rec1.Turn != 1 || rec2.Turn != 2 || rec1.ModelProvider != "gemini" {
				t.Fatalf("%s records mismatch: rec1=%+v rec2=%+v", fakeMode, rec1, rec2)
			}
		}
	})

	t.Run("cancel_at_turn_end_and_stopping_alive_check_retire_cleanly", func(t *testing.T) {
		sessions := &AntigravityModelSessions{}
		defer sessions.Close()
		rt := AntigravityModelRuntime{
			Executable:  program,
			Version:     "1.5.21",
			Model:       "gemini-flash",
			Environment: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke-stream"},
			Dir:         workDir,
			Root:        t.TempDir(),
		}
		ctx1, cancel1 := context.WithCancel(t.Context())
		ans1, err := sessions.Run(ctx1, rt, AntigravityModelCall{
			Session:      "agy-cancel-race",
			Instructions: "Rules",
			Input:        "turn-1",
			Effort:       "low",
			OnDelta: func(_ string) {
				cancel1()
			},
		})
		if err == nil || ans1.SessionRetained || ans1.SessionInstanceID != "" {
			t.Fatalf("turn 1 = (%+v, %v), want canceled & retired session", ans1, err)
		}
		if remaining := sessions.pool.count(); remaining != 0 {
			t.Fatalf("expected canceled Antigravity session removed from pool, remaining=%d", remaining)
		}

		// Turn 2 gets a clean retained process.
		ans2, err := sessions.Run(t.Context(), rt, AntigravityModelCall{
			Session:      "agy-cancel-race",
			Instructions: "Rules",
			Input:        "turn-2",
			Effort:       "low",
		})
		if err != nil || !ans2.SessionRetained || ans2.SessionInstanceID == "" {
			t.Fatalf("turn 2 = (%+v, %v), want retained fresh session", ans2, err)
		}

		// Mark the underlying process as stopping (gone()==false, alive()==false):
		// acquire must reject reuse with ErrModelSessionMismatch instead of reusing a stopping process.
		sess2, ok := sessions.pool.lookup("agy-cancel-race")
		if !ok || sess2 == nil {
			t.Fatal("expected retained Antigravity session in pool")
		}
		sess2.proc.res.stopping.Store(true)
		if sess2.proc.gone() {
			t.Fatal("expected proc.gone()=false while only stopping flag is set")
		}
		if sess2.proc.alive() {
			t.Fatal("expected proc.alive()=false when stopping flag is set")
		}
		if _, mismatchErr := sessions.Run(t.Context(), rt, AntigravityModelCall{
			Session:                   "agy-cancel-race",
			ExpectedSessionInstanceID: ans2.SessionInstanceID,
			Instructions:              "Rules",
			Input:                     "turn-3",
			Effort:                    "low",
		}); !errors.Is(mismatchErr, ErrModelSessionMismatch) {
			t.Fatalf("expected ErrModelSessionMismatch on stopping process, got %v", mismatchErr)
		}
	})

	t.Run("multi_step_recovery_reconciles_usage_across_turns", func(t *testing.T) {
		recordPath := filepath.Join(t.TempDir(), "recovery-turns.jsonl")
		var logs strings.Builder
		sessions := &AntigravityModelSessions{}
		defer sessions.Close()
		rt := AntigravityModelRuntime{
			Logger:      slog.New(slog.NewTextHandler(&logs, nil)),
			Executable:  program,
			Version:     "1.5.21",
			Model:       "gemini-flash",
			Environment: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke-multi-step-recovery", agyFakeRecordEnv: recordPath},
			Dir:         workDir,
			Root:        t.TempDir(),
		}
		for turn, input := range []string{"turn-1", "turn-2"} {
			ans, err := sessions.Run(t.Context(), rt, AntigravityModelCall{
				Session:      "multi-step-sess",
				Instructions: "Rules",
				Input:        input,
				Effort:       "low",
			})
			if err != nil {
				t.Fatalf("turn %d err = %v", turn+1, err)
			}
			wantText := `{"ok":true,"recovered":true,"turn":1}`
			if turn == 1 {
				wantText = `{"ok":true,"recovered":true,"turn":2}`
			}
			if !ans.SessionRetained || ans.Text != wantText {
				t.Fatalf("turn %d ans = %+v, want retained %q", turn+1, ans, wantText)
			}
			// Reconciled deduplicated step sum: input=130+120+4=254, cached=120, cache_write=4, output=35, reasoning=8.
			if ans.Input != 254 || ans.CachedInput != 120 || ans.CacheWrite != 4 || ans.Output != 35 || ans.Reasoning != 8 {
				t.Fatalf("turn %d reconciled usage = %+v, want input=254 cached=120 write=4 out=35 reasoning=8", turn+1, ans)
			}
		}
		records := readAgyPrintRecords(t, recordPath)
		if len(records) != 2 || records[0].PID != records[1].PID {
			t.Fatalf("expected same PID across multi-step recovery turns: %+v", records)
		}
		logText := logs.String()
		if !strings.Contains(logText, "antigravity.model_invoke.multi_step") ||
			!strings.Contains(logText, "mode=session") ||
			!strings.Contains(logText, "agent_steps=2") ||
			!strings.Contains(logText, "tool_steps=2") {
			t.Fatalf("missing session multi_step warning log: %s", logText)
		}
	})

	t.Run("tool_loop_aborts_preserves_usage_and_retires_session", func(t *testing.T) {
		var logs strings.Builder
		sessions := &AntigravityModelSessions{}
		defer sessions.Close()
		rt := AntigravityModelRuntime{
			Logger:      slog.New(slog.NewTextHandler(&logs, nil)),
			Executable:  program,
			Version:     "1.5.21",
			Model:       "gemini-flash",
			Environment: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke-tool-loop"},
			Dir:         workDir,
			Root:        t.TempDir(),
		}
		started := time.Now()
		ans, err := sessions.Run(t.Context(), rt, AntigravityModelCall{
			Session:      "tool-loop-sess",
			Instructions: "secret-session-rules",
			Input:        "secret-session-input",
			Effort:       "low",
		})
		elapsed := time.Since(started)
		if elapsed >= 1500*time.Millisecond {
			t.Fatalf("session tool_loop abort stalled for %v (want immediate terminate < 1.5s)", elapsed)
		}
		var failErr *AntigravityModelFailureError
		if !errors.As(err, &failErr) || failErr.FailureCode != "tool_loop" {
			t.Fatalf("err = %v, want AntigravityModelFailureError(tool_loop)", err)
		}
		if ans.SessionRetained || ans.SessionInstanceID != "" {
			t.Fatalf("tool_loop session should be retired: %+v", ans)
		}
		if remaining := sessions.pool.count(); remaining != 0 {
			t.Fatalf("expected retired session removed from pool, remaining=%d", remaining)
		}
		// Preserved Turn 1+2 usage: input=140+100+2=242, cached=100, cache_write=2, output=32, reasoning=6.
		if ans.Input != 242 || ans.CachedInput != 100 || ans.CacheWrite != 2 || ans.Output != 32 || ans.Reasoning != 6 {
			t.Fatalf("preserved session usage = %+v, want input=242 cached=100 write=2 out=32 reasoning=6", ans)
		}
		logText := logs.String()
		if !strings.Contains(logText, "antigravity.tool_loop_aborted") ||
			!strings.Contains(logText, "agent_steps=2") ||
			!strings.Contains(logText, "tool_steps=2") ||
			!strings.Contains(logText, "last_tool=run_command") ||
			strings.Contains(logText, "secret-session-rules") ||
			strings.Contains(logText, "secret-session-input") {
			t.Fatalf("unexpected session tool_loop log: %s", logText)
		}
	})

	t.Run("reminder_loop_aborts_preserves_usage_and_retires_session", func(t *testing.T) {
		var logs strings.Builder
		var deltas []string
		sessions := &AntigravityModelSessions{}
		defer sessions.Close()
		rt := AntigravityModelRuntime{
			Logger:      slog.New(slog.NewTextHandler(&logs, nil)),
			Executable:  program,
			Version:     "1.5.21",
			Model:       "gemini-flash",
			Environment: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke-reminder-loop"},
			Dir:         workDir,
			Root:        t.TempDir(),
		}
		started := time.Now()
		ans, err := sessions.Run(t.Context(), rt, AntigravityModelCall{
			Session:      "reminder-loop-sess",
			Instructions: "Rules",
			Input:        "go",
			Effort:       "low",
			OnDelta:      func(s string) { deltas = append(deltas, s) },
		})
		elapsed := time.Since(started)
		if elapsed >= 1500*time.Millisecond {
			t.Fatalf("session reminder_loop abort stalled for %v (want immediate terminate < 1.5s)", elapsed)
		}
		var failErr *AntigravityModelFailureError
		if !errors.As(err, &failErr) || failErr.FailureCode != "tool_loop" {
			t.Fatalf("err = %v, want AntigravityModelFailureError(tool_loop)", err)
		}
		if ans.SessionRetained || sessions.pool.count() != 0 {
			t.Fatalf("reminder_loop session should be retired: ans=%+v pool=%d", ans, sessions.pool.count())
		}
		if ans.Input != 135 || ans.CachedInput != 55 || ans.Output != 18 || ans.Reasoning != 2 {
			t.Fatalf("preserved reminder usage = %+v, want input=135 cached=55 out=18 reasoning=2", ans)
		}
		if strings.Contains(strings.Join(deltas, ""), "secret-turn3-leak") {
			t.Fatalf("turn 3 delta leaked: %q", deltas)
		}
		if !strings.Contains(logs.String(), "antigravity.tool_loop_aborted") || !strings.Contains(logs.String(), "agent_steps=3") {
			t.Fatalf("unexpected reminder_loop log: %s", logs.String())
		}
	})

	t.Run("turn1_success_then_turn2_tool_loop_preserves_turn2_usage_and_cleans_temp", func(t *testing.T) {
		sessRoot := t.TempDir()
		sessions := &AntigravityModelSessions{}
		defer sessions.Close()
		rt := AntigravityModelRuntime{
			Executable:  program,
			Version:     "1.5.21",
			Model:       "gemini-flash",
			Environment: map[string]string{"HOME": userHome, agyFakeEnv: "model-invoke-turn2-tool-loop"},
			Dir:         workDir,
			Root:        sessRoot,
		}
		ans1, err := sessions.Run(t.Context(), rt, AntigravityModelCall{
			Session:      "turn2-loop-sess",
			Instructions: "Rules",
			Input:        "turn-1",
			Effort:       "low",
		})
		if err != nil || !ans1.SessionRetained || ans1.Text != `{"ok":true,"turn":1}` ||
			ans1.Input != 28 || ans1.CachedInput != 5 || ans1.CacheWrite != 3 || ans1.Output != 8 || ans1.Reasoning != 2 {
			t.Fatalf("turn 1 = (%+v, %v), want clean retained turn 1", ans1, err)
		}
		if entries, readErr := os.ReadDir(sessRoot); readErr != nil || len(entries) != 1 {
			t.Fatalf("expected 1 active session dir after turn 1, got %v (err=%v)", entries, readErr)
		}

		started := time.Now()
		ans2, err := sessions.Run(t.Context(), rt, AntigravityModelCall{
			Session:      "turn2-loop-sess",
			Instructions: "Rules",
			Input:        "turn-2",
			Effort:       "low",
		})
		elapsed := time.Since(started)
		if elapsed >= 1500*time.Millisecond {
			t.Fatalf("turn 2 tool_loop abort stalled for %v (want immediate terminate < 1.5s)", elapsed)
		}
		var failErr *AntigravityModelFailureError
		if !errors.As(err, &failErr) || failErr.FailureCode != "tool_loop" {
			t.Fatalf("turn 2 err = %v, want AntigravityModelFailureError(tool_loop)", err)
		}
		if ans2.SessionRetained || ans2.SessionInstanceID != "" || sessions.pool.count() != 0 {
			t.Fatalf("turn 2 tool_loop should retire session: ans=%+v pool=%d", ans2, sessions.pool.count())
		}
		// Must report Turn 2's partial stepUsage ONLY (not Turn 1's usage).
		if ans2.Input != 242 || ans2.CachedInput != 100 || ans2.CacheWrite != 2 || ans2.Output != 32 || ans2.Reasoning != 6 {
			t.Fatalf("turn 2 usage = %+v, want Turn 2 partial only (input=242 cached=100 write=2 out=32 reasoning=6)", ans2)
		}
		if entries, readErr := os.ReadDir(sessRoot); readErr != nil || len(entries) != 0 {
			t.Fatalf("expected session temp dir removed after retired tool_loop, got %v (err=%v)", entries, readErr)
		}
	})
}

func TestAntigravitySessionTurnUsageReconciliation(t *testing.T) {
	stepSum := antigravityPrintUsage{InputTokens: 130, OutputTokens: 35, ThinkingTokens: 8, CacheReadTokens: 120, CacheWriteTokens: 4}

	// Turn 1 with under-reported result.usage picks higher stepSum.
	turn1Under := &antigravityPrintResult{Usage: &antigravityPrintUsage{InputTokens: 30, OutputTokens: 15, ThinkingTokens: 3, CacheReadTokens: 110}}
	if got := antigravitySessionTurnUsage(turn1Under, antigravityPrintUsage{}, stepSum); got != stepSum {
		t.Fatalf("turn 1 under-reported = %+v, want %+v", got, stepSum)
	}

	// Turn 2 monotonic delta under-reports relative to stepSum -> picks stepSum.
	prev := antigravityPrintUsage{InputTokens: 30, OutputTokens: 15, ThinkingTokens: 3, CacheReadTokens: 110}
	turn2Under := &antigravityPrintResult{Usage: &antigravityPrintUsage{InputTokens: 60, OutputTokens: 30, ThinkingTokens: 6, CacheReadTokens: 220}}
	if got := antigravitySessionTurnUsage(turn2Under, prev, stepSum); got != stepSum {
		t.Fatalf("turn 2 under-reported delta = %+v, want %+v", got, stepSum)
	}

	// Turn 2 monotonic delta higher than stepSum -> keeps delta.
	turn2Higher := &antigravityPrintResult{Usage: &antigravityPrintUsage{InputTokens: 250, OutputTokens: 60, ThinkingTokens: 11, CacheReadTokens: 240, CacheWriteTokens: 4}}
	wantDelta := antigravityPrintUsage{InputTokens: 220, OutputTokens: 45, ThinkingTokens: 8, CacheReadTokens: 130, CacheWriteTokens: 4}
	if got := antigravitySessionTurnUsage(turn2Higher, prev, stepSum); got != wantDelta {
		t.Fatalf("turn 2 higher delta = %+v, want %+v", got, wantDelta)
	}

	// Non-monotonic result.usage falls back to stepSum.
	nonMonotonic := &antigravityPrintResult{Usage: &antigravityPrintUsage{InputTokens: 10, OutputTokens: 5}}
	if got := antigravitySessionTurnUsage(nonMonotonic, prev, stepSum); got != stepSum {
		t.Fatalf("non-monotonic = %+v, want %+v", got, stepSum)
	}

	// Missing finalResult (e.g. tool_loop abort) falls back to stepSum.
	if got := antigravitySessionTurnUsage(nil, prev, stepSum); got != stepSum {
		t.Fatalf("nil finalResult = %+v, want %+v", got, stepSum)
	}
}
