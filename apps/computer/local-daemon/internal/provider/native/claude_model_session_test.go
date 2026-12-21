package native

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

const (
	claudeSessionFixtureModeEnv   = "CLAUDE_MODEL_SESSION_FAKE_MODE"
	claudeSessionFixtureRecordEnv = "CLAUDE_MODEL_SESSION_FAKE_RECORD"
	claudeSessionFixtureGateEnv   = "CLAUDE_MODEL_SESSION_FAKE_GATE"
)

type claudeSessionRecord struct {
	PID          int      `json:"pid"`
	Turn         int      `json:"turn"`
	Content      string   `json:"content"`
	SystemPrompt string   `json:"systemPrompt"`
	Model        string   `json:"model"`
	Effort       string   `json:"effort"`
	Thinking     string   `json:"thinking"`
	Schema       string   `json:"schema"`
	Args         []string `json:"args"`
}

func claudeModelSessionFixture(args []string) int {
	var (
		systemPromptFile string
		model            string
		effort           string
		thinking         string
		schema           string
	)
	for i := 0; i < len(args); i++ {
		if i+1 >= len(args) {
			break
		}
		switch args[i] {
		case "--system-prompt-file":
			systemPromptFile = args[i+1]
			i++
		case "--model":
			model = args[i+1]
			i++
		case "--effort":
			effort = args[i+1]
			i++
		case "--thinking":
			thinking = args[i+1]
			i++
		case "--json-schema":
			schema = args[i+1]
			i++
		}
	}
	systemPrompt := ""
	if systemPromptFile != "" {
		if raw, err := os.ReadFile(systemPromptFile); err == nil {
			systemPrompt = string(raw)
		}
	}
	if model == "" {
		model = "claude-sonnet-4-6"
	}

	mode := os.Getenv(claudeSessionFixtureModeEnv)
	recordPath := os.Getenv(claudeSessionFixtureRecordEnv)
	var recordFile *os.File
	if recordPath != "" {
		var err error
		recordFile, err = os.OpenFile(recordPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			fmt.Fprintf(os.Stderr, "open record: %v\n", err)
			return 2
		}
		defer recordFile.Close()
	}

	emit := func(v any) {
		raw, _ := json.Marshal(v)
		_, _ = os.Stdout.Write(append(raw, '\n'))
	}

	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 64<<10), 4<<20)
	turn := 0
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var msg struct {
			Type    string `json:"type"`
			Message struct {
				Role    string `json:"role"`
				Content string `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal([]byte(line), &msg) != nil || msg.Type != "user" {
			fmt.Fprintln(os.Stderr, "invalid stream-json user message")
			return 2
		}
		turn++
		if recordFile != nil {
			rec, _ := json.Marshal(claudeSessionRecord{
				PID:          os.Getpid(),
				Turn:         turn,
				Content:      msg.Message.Content,
				SystemPrompt: systemPrompt,
				Model:        model,
				Effort:       effort,
				Thinking:     thinking,
				Schema:       schema,
				Args:         args,
			})
			_, _ = recordFile.Write(append(rec, '\n'))
		}
		if gate := os.Getenv(claudeSessionFixtureGateEnv); gate != "" {
			_ = os.WriteFile(gate+".started", []byte(strconv.Itoa(os.Getpid())), 0o600)
			for {
				if _, err := os.Stat(gate); err == nil {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
		}

		switch mode {
		case "hang":
			time.Sleep(30 * time.Second)
			return 0
		case "prompt-too-long":
			emit(map[string]any{
				"type":            "result",
				"is_error":        true,
				"terminal_reason": "prompt_too_long",
				"result":          "Prompt is too long",
				"usage": map[string]any{
					"input_tokens":                100,
					"cache_read_input_tokens":     400,
					"cache_creation_input_tokens": 50,
					"output_tokens":               10,
				},
				"modelUsage": map[string]any{model: map[string]any{}},
			})
			return 0
		case "signed-out":
			emit(map[string]any{
				"type":     "result",
				"is_error": true,
				"result":   "Not logged in · Please run /login",
			})
			return 0
		case "overflow":
			emit(map[string]any{
				"type": "stream_event",
				"event": map[string]any{
					"type":          "content_block_start",
					"index":         0,
					"content_block": map[string]any{"type": "text"},
				},
			})
			for range 10 {
				emit(map[string]any{
					"type": "stream_event",
					"event": map[string]any{
						"type":  "content_block_delta",
						"index": 0,
						"delta": map[string]any{"type": "text_delta", "text": strings.Repeat("a", 100)},
					},
				})
			}
			time.Sleep(5 * time.Second)
			return 0
		case "oversized-second-turn":
			if turn == 2 {
				// Keep stdout open without sending a newline or another byte.
				if _, err := os.Stdout.WriteString(strings.Repeat("x", modelStreamMaxLineBytes+1)); err != nil {
					return 2
				}
				continue
			}
		case "overflow-pipe-full":
			emit(map[string]any{
				"type": "stream_event",
				"event": map[string]any{
					"type":          "content_block_start",
					"index":         0,
					"content_block": map[string]any{"type": "text"},
				},
			})
			// Flood well beyond a 64 KiB OS pipe buffer so stdout write blocks unless
			// the parent closes stdout and sends SIGTERM immediately on overflow.
			chunk := strings.Repeat("b", 4096)
			for range 128 {
				emit(map[string]any{
					"type": "stream_event",
					"event": map[string]any{
						"type":  "content_block_delta",
						"index": 0,
						"delta": map[string]any{"type": "text_delta", "text": chunk},
					},
				})
			}
			time.Sleep(30 * time.Second)
			return 0
		}

		var inTok, cacheRead, cacheCreate int64
		if turn == 1 {
			inTok, cacheRead, cacheCreate = 10, 0, 900
		} else {
			inTok, cacheRead, cacheCreate = 5, 900, 40
		}
		if mode == "heavy-input" {
			inTok = 200_000
		}
		usage := map[string]any{
			"input_tokens":                inTok,
			"cache_read_input_tokens":     cacheRead,
			"cache_creation_input_tokens": cacheCreate,
			"output_tokens":               20,
			"output_tokens_details":       map[string]any{"thinking_tokens": 0},
		}

		if schema != "" {
			// Emit non-JSON prose before StructuredOutput tool_use; only the tool's
			// input_json_delta chunks must be forwarded to OnDelta.
			emit(map[string]any{
				"type": "stream_event",
				"event": map[string]any{
					"type":          "content_block_start",
					"index":         0,
					"content_block": map[string]any{"type": "text"},
				},
			})
			emit(map[string]any{
				"type": "stream_event",
				"event": map[string]any{
					"type":  "content_block_delta",
					"index": 0,
					"delta": map[string]any{"type": "text_delta", "text": "Let me answer."},
				},
			})
			emit(map[string]any{
				"type":  "stream_event",
				"event": map[string]any{"type": "content_block_stop", "index": 0},
			})
			emit(map[string]any{
				"type": "stream_event",
				"event": map[string]any{
					"type":          "content_block_start",
					"index":         1,
					"content_block": map[string]any{"type": "tool_use", "name": "StructuredOutput"},
				},
			})
			for _, part := range []string{`{"speech":"turn `, strconv.Itoa(turn), `: `, msg.Message.Content, `"}`} {
				emit(map[string]any{
					"type": "stream_event",
					"event": map[string]any{
						"type":  "content_block_delta",
						"index": 1,
						"delta": map[string]any{"type": "input_json_delta", "partial_json": part},
					},
				})
			}
			emit(map[string]any{
				"type":  "stream_event",
				"event": map[string]any{"type": "content_block_stop", "index": 1},
			})
			emit(map[string]any{
				"type":     "result",
				"is_error": false,
				"result":   "",
				"structured_output": map[string]any{
					"speech": fmt.Sprintf("turn %d: %s", turn, msg.Message.Content),
				},
				"usage":      usage,
				"modelUsage": map[string]any{model: map[string]any{}},
			})
			continue
		}

		// Plain text mode.
		parts := []string{"reply ", strconv.Itoa(turn), ": ", msg.Message.Content}
		emit(map[string]any{
			"type": "stream_event",
			"event": map[string]any{
				"type":          "content_block_start",
				"index":         0,
				"content_block": map[string]any{"type": "text"},
			},
		})
		for _, part := range parts {
			emit(map[string]any{
				"type": "stream_event",
				"event": map[string]any{
					"type":  "content_block_delta",
					"index": 0,
					"delta": map[string]any{"type": "text_delta", "text": part},
				},
			})
		}
		emit(map[string]any{
			"type":     "result",
			"is_error": false,
			"result":   strings.Join(parts, ""),
			"usage":    usage,
			"modelUsage": map[string]any{
				model: map[string]any{},
			},
		})
	}
	if mode == "ignore-eof" {
		// Simulate a resident Claude Node process that ignores stdin EOF and
		// exits only on SIGTERM/SIGKILL.
		time.Sleep(30 * time.Second)
	}
	return 0
}

func readClaudeSessionRecords(t *testing.T, path string) []claudeSessionRecord {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var out []claudeSessionRecord
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if line == "" {
			continue
		}
		var rec claudeSessionRecord
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			t.Fatalf("decode record %q: %v", line, err)
		}
		out = append(out, rec)
	}
	return out
}

func TestClaudeModelSessionsReuseProcessStreamDeltasAndRotateOnSignatureChange(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	workDir := filepath.Join(base, "work")
	rootDir := filepath.Join(base, "sessions")
	for _, d := range []string{workDir, rootDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	recordPath := filepath.Join(base, "turns.jsonl")
	sessions := &ClaudeModelSessions{}
	defer sessions.Close()

	runtimeCfg := ClaudeModelRuntime{
		Executable:      program,
		Version:         "2.1.335",
		Model:           "claude-sonnet-4-6",
		Environment:     map[string]string{fixtureEnvKey: "claude-model-session", claudeSessionFixtureRecordEnv: recordPath},
		Dir:             workDir,
		Root:            rootDir,
		AuthFingerprint: "fp-1",
	}
	schema := json.RawMessage(`{"type":"object","properties":{"speech":{"type":"string"}},"required":["speech"]}`)

	var deltas1 []string
	ans1, err := sessions.Run(t.Context(), runtimeCfg, ClaudeModelCall{
		Session:      "live:room-1",
		Instructions: "Concise voice assistant.",
		Input:        "hello",
		OutputSchema: schema,
		Effort:       "none",
		OnDelta:      func(chunk string) { deltas1 = append(deltas1, chunk) },
	})
	if err != nil {
		t.Fatal(err)
	}
	if ans1.Text != `{"speech":"turn 1: hello"}` || ans1.Model != "claude-sonnet-4-6" ||
		ans1.Input != 910 || ans1.CachedInput != 0 || ans1.CacheWrite != 900 || ans1.Output != 20 {
		t.Fatalf("turn 1 answer = %+v", ans1)
	}
	if strings.Join(deltas1, "") != `{"speech":"turn 1: hello"}` || len(deltas1) < 2 {
		t.Fatalf("turn 1 deltas = %q", deltas1)
	}

	var deltas2 []string
	ans2, err := sessions.Run(t.Context(), runtimeCfg, ClaudeModelCall{
		Session:      "live:room-1",
		Instructions: "Concise voice assistant.",
		Input:        "follow up",
		OutputSchema: schema,
		Effort:       "none",
		OnDelta:      func(chunk string) { deltas2 = append(deltas2, chunk) },
	})
	if err != nil {
		t.Fatal(err)
	}
	if ans2.Text != `{"speech":"turn 2: follow up"}` || ans2.CachedInput != 900 || ans2.Input != 945 {
		t.Fatalf("turn 2 answer = %+v", ans2)
	}
	if strings.Join(deltas2, "") != `{"speech":"turn 2: follow up"}` || len(deltas2) < 2 {
		t.Fatalf("turn 2 deltas = %q", deltas2)
	}

	records := readClaudeSessionRecords(t, recordPath)
	if len(records) != 2 {
		t.Fatalf("expected 2 records, got %d", len(records))
	}
	if records[0].PID != records[1].PID {
		t.Fatalf("expected same PID across turns, got %d and %d", records[0].PID, records[1].PID)
	}
	if records[0].SystemPrompt != "Concise voice assistant." || records[0].Content != "hello" || records[1].Content != "follow up" {
		t.Fatalf("unexpected records: %+v", records)
	}
	if records[0].Thinking != "disabled" || !slices.Contains(records[0].Args, "--system-prompt-file") {
		t.Fatalf("unexpected args on turn 1: %+v", records[0])
	}

	// Changing instructions must retire the previous process and launch a new PID.
	ans3, err := sessions.Run(t.Context(), runtimeCfg, ClaudeModelCall{
		Session:      "live:room-1",
		Instructions: "Updated system prompt.",
		Input:        "fresh turn",
		OutputSchema: schema,
		Effort:       "none",
	})
	if err != nil {
		t.Fatal(err)
	}
	if ans3.Text != `{"speech":"turn 1: fresh turn"}` {
		t.Fatalf("turn 3 after prompt change = %+v, want fresh turn 1", ans3)
	}
	records = readClaudeSessionRecords(t, recordPath)
	if len(records) != 3 || records[2].PID == records[1].PID || records[2].SystemPrompt != "Updated system prompt." {
		t.Fatalf("expected rotated PID after prompt change: %+v", records)
	}
}

func TestClaudeModelSessionsLimitsBusyCancelAndIdleCleanup(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	workDir := filepath.Join(base, "work")
	rootDir := filepath.Join(base, "sessions")
	for _, d := range []string{workDir, rootDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("max_input_tokens_retires_process", func(t *testing.T) {
		recordPath := filepath.Join(t.TempDir(), "heavy.jsonl")
		sessions := &ClaudeModelSessions{MaxInputTokens: 100_000}
		defer sessions.Close()
		rt := ClaudeModelRuntime{
			Executable: program,
			Version:    "2.1.335",
			Environment: map[string]string{
				fixtureEnvKey:                 "claude-model-session",
				claudeSessionFixtureModeEnv:   "heavy-input",
				claudeSessionFixtureRecordEnv: recordPath,
			},
			Dir:  workDir,
			Root: rootDir,
		}
		for i := range 2 {
			if _, err := sessions.Run(t.Context(), rt, ClaudeModelCall{
				Session:      "heavy",
				Instructions: "Rules.",
				Input:        fmt.Sprintf("turn %d", i+1),
			}); err != nil {
				t.Fatalf("turn %d: %v", i+1, err)
			}
		}
		recs := readClaudeSessionRecords(t, recordPath)
		if len(recs) != 2 || recs[0].PID == recs[1].PID {
			t.Fatalf("expected process rotation after heavy input: %+v", recs)
		}
	})

	t.Run("max_output_chars_returns_output_limited", func(t *testing.T) {
		sessions := &ClaudeModelSessions{}
		defer sessions.Close()
		rt := ClaudeModelRuntime{
			Executable: program,
			Version:    "2.1.335",
			Environment: map[string]string{
				fixtureEnvKey:               "claude-model-session",
				claudeSessionFixtureModeEnv: "overflow",
			},
			Dir:  workDir,
			Root: rootDir,
		}
		ans, err := sessions.Run(t.Context(), rt, ClaudeModelCall{
			Session:        "overflow",
			Instructions:   "Rules.",
			Input:          "go",
			MaxOutputChars: 150,
		})
		if !errors.Is(err, ErrClaudeModelOutputLimit) {
			t.Fatalf("err = %v, want ErrClaudeModelOutputLimit (ans=%+v)", err, ans)
		}
	})

	t.Run("busy_and_idle_cleanup", func(t *testing.T) {
		gate := filepath.Join(t.TempDir(), "gate")
		sessions := &ClaudeModelSessions{Idle: 150 * time.Millisecond}
		defer sessions.Close()
		rt := ClaudeModelRuntime{
			Executable: program,
			Version:    "2.1.335",
			Environment: map[string]string{
				fixtureEnvKey:               "claude-model-session",
				claudeSessionFixtureGateEnv: gate,
			},
			Dir:  workDir,
			Root: rootDir,
		}
		done := make(chan error, 1)
		go func() {
			_, runErr := sessions.Run(t.Context(), rt, ClaudeModelCall{
				Session:      "busy-sess",
				Instructions: "Rules.",
				Input:        "hold",
			})
			done <- runErr
		}()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(gate + ".started"); err == nil {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		_, busyErr := sessions.Run(t.Context(), rt, ClaudeModelCall{
			Session:      "busy-sess",
			Instructions: "Rules.",
			Input:        "second",
		})
		if !errors.Is(busyErr, ErrClaudeModelSessionBusy) {
			t.Fatalf("concurrent err = %v, want ErrClaudeModelSessionBusy", busyErr)
		}
		if err := os.WriteFile(gate, []byte("go"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := <-done; err != nil {
			t.Fatalf("first turn failed: %v", err)
		}

		// Wait for idle reaper to stop and clear the session.
		waitDeadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(waitDeadline) {
			if sessions.pool.count() == 0 {
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
		if remaining := sessions.pool.count(); remaining != 0 {
			t.Fatalf("expected idle session to expire, remaining=%d", remaining)
		}
	})

	t.Run("cancel_stops_and_retires_session", func(t *testing.T) {
		sessions := &ClaudeModelSessions{}
		defer sessions.Close()
		rt := ClaudeModelRuntime{
			Executable: program,
			Version:    "2.1.335",
			Environment: map[string]string{
				fixtureEnvKey:               "claude-model-session",
				claudeSessionFixtureModeEnv: "hang",
			},
			Dir:  workDir,
			Root: rootDir,
		}
		ctx, cancel := context.WithTimeout(t.Context(), 150*time.Millisecond)
		defer cancel()
		started := time.Now()
		_, err := sessions.Run(ctx, rt, ClaudeModelCall{
			Session:      "cancel-sess",
			Instructions: "Rules.",
			Input:        "hang",
		})
		elapsed := time.Since(started)
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("cancel err = %v, want DeadlineExceeded", err)
		}
		if elapsed > 2*time.Second {
			t.Fatalf("cancel took %v, want immediate SIGTERM termination (<2s)", elapsed)
		}
		if remaining := sessions.pool.count(); remaining != 0 {
			t.Fatalf("expected canceled session to retire, remaining=%d", remaining)
		}
	})

	t.Run("oversized_unterminated_frame_retires_session", func(t *testing.T) {
		sessions := &ClaudeModelSessions{}
		defer sessions.Close()
		rt := ClaudeModelRuntime{
			Executable: program,
			Version:    "2.1.335",
			Environment: map[string]string{
				fixtureEnvKey:               "claude-model-session",
				claudeSessionFixtureModeEnv: "oversized-second-turn",
			},
			Dir:  workDir,
			Root: rootDir,
		}
		call := ClaudeModelCall{Session: "oversized", Instructions: "Rules.", Input: "hello"}
		first, err := sessions.Run(t.Context(), rt, call)
		if err != nil || !first.SessionRetained {
			t.Fatalf("first turn = (%+v, %v), want retained session", first, err)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		answer, err := sessions.Run(ctx, rt, call)
		if !errors.Is(err, ErrClaudeModelOutputLimit) || answer.SessionRetained || sessions.pool.count() != 0 {
			t.Fatalf("oversized turn = (%+v, %v), want output limit and retired session", answer, err)
		}
		next, err := sessions.Run(t.Context(), rt, call)
		if err != nil || !next.SessionRetained || next.SessionInstanceID == first.SessionInstanceID || next.Text != "reply 1: hello" {
			t.Fatalf("next turn = (%+v, %v), want reply from a fresh session", next, err)
		}
	})

	t.Run("overflow_pipe_full_terminates_immediately", func(t *testing.T) {
		sessions := &ClaudeModelSessions{}
		defer sessions.Close()
		rt := ClaudeModelRuntime{
			Executable: program,
			Version:    "2.1.335",
			Environment: map[string]string{
				fixtureEnvKey:               "claude-model-session",
				claudeSessionFixtureModeEnv: "overflow-pipe-full",
			},
			Dir:  workDir,
			Root: rootDir,
		}
		started := time.Now()
		ans, err := sessions.Run(t.Context(), rt, ClaudeModelCall{
			Session:        "overflow-pipe",
			Instructions:   "Rules.",
			Input:          "flood",
			MaxOutputChars: 100,
		})
		elapsed := time.Since(started)
		if !errors.Is(err, ErrClaudeModelOutputLimit) || ans.SessionRetained {
			t.Fatalf("overflow pipe-full = (%+v, %v), want ErrClaudeModelOutputLimit and SessionRetained=false", ans, err)
		}
		if elapsed > 2*time.Second {
			t.Fatalf("overflow pipe-full took %v, want immediate SIGTERM + stdout close (<2s)", elapsed)
		}
		if remaining := sessions.pool.count(); remaining != 0 {
			t.Fatalf("expected overflow session to retire, remaining=%d", remaining)
		}
	})

	t.Run("cancel_at_turn_end_retires_without_killing_next_turn", func(t *testing.T) {
		recordPath := filepath.Join(t.TempDir(), "cancel-race.jsonl")
		sessions := &ClaudeModelSessions{}
		defer sessions.Close()
		rt := ClaudeModelRuntime{
			Executable: program,
			Version:    "2.1.335",
			Environment: map[string]string{
				fixtureEnvKey:                 "claude-model-session",
				claudeSessionFixtureRecordEnv: recordPath,
			},
			Dir:  workDir,
			Root: rootDir,
		}
		ctx1, cancel1 := context.WithCancel(t.Context())
		ans1, err := sessions.Run(ctx1, rt, ClaudeModelCall{
			Session:      "race-sess",
			Instructions: "Rules.",
			Input:        "turn 1",
			OnDelta: func(_ string) {
				cancel1()
			},
		})
		if err == nil || ans1.SessionRetained || ans1.SessionInstanceID != "" {
			t.Fatalf("turn 1 = (%+v, %v), want cancel error and SessionRetained=false", ans1, err)
		}
		if remaining := sessions.pool.count(); remaining != 0 {
			t.Fatalf("expected canceled session removed from pool, remaining=%d", remaining)
		}
		// Turn 2 must succeed on a fresh process and remain alive & retained.
		ans2, err := sessions.Run(t.Context(), rt, ClaudeModelCall{
			Session:      "race-sess",
			Instructions: "Rules.",
			Input:        "turn 2",
		})
		if err != nil || !ans2.SessionRetained || ans2.SessionInstanceID == "" {
			t.Fatalf("turn 2 = (%+v, %v), want retained healthy session", ans2, err)
		}
		// Turn 3 reuses Turn 2's process cleanly (not killed by Turn 1's cancel).
		ans3, err := sessions.Run(t.Context(), rt, ClaudeModelCall{
			Session:                   "race-sess",
			ExpectedSessionInstanceID: ans2.SessionInstanceID,
			Instructions:              "Rules.",
			Input:                     "turn 3",
		})
		if err != nil || !ans3.SessionRetained || ans3.SessionInstanceID != ans2.SessionInstanceID {
			t.Fatalf("turn 3 = (%+v, %v), want reused instance %q", ans3, err, ans2.SessionInstanceID)
		}
	})

	t.Run("session_retained_and_expected_instance_id_guard", func(t *testing.T) {
		sessions := &ClaudeModelSessions{MaxInputTokens: 50_000}
		defer sessions.Close()
		rt := ClaudeModelRuntime{
			Executable: program,
			Version:    "2.1.335",
			Environment: map[string]string{
				fixtureEnvKey: "claude-model-session",
			},
			Dir:  workDir,
			Root: rootDir,
		}
		ans1, err := sessions.Run(t.Context(), rt, ClaudeModelCall{
			Session:      "inst-sess",
			Instructions: "Rules.",
			Input:        "turn 1",
		})
		if err != nil || !ans1.SessionRetained || ans1.SessionInstanceID == "" {
			t.Fatalf("turn 1 = %+v, err=%v (want retained + instanceID)", ans1, err)
		}
		// Matching ExpectedSessionInstanceID reuses the same live instance.
		ans2, err := sessions.Run(t.Context(), rt, ClaudeModelCall{
			Session:                   "inst-sess",
			ExpectedSessionInstanceID: ans1.SessionInstanceID,
			Instructions:              "Rules.",
			Input:                     "turn 2",
		})
		if err != nil || !ans2.SessionRetained || ans2.SessionInstanceID != ans1.SessionInstanceID {
			t.Fatalf("turn 2 = %+v, err=%v (want same instance %q)", ans2, err, ans1.SessionInstanceID)
		}
		// Wrong ExpectedSessionInstanceID fails fast without replacing the session.
		if _, mismatchErr := sessions.Run(t.Context(), rt, ClaudeModelCall{
			Session:                   "inst-sess",
			ExpectedSessionInstanceID: "stale-instance-id",
			Instructions:              "Rules.",
			Input:                     "delta",
		}); !errors.Is(mismatchErr, ErrModelSessionMismatch) {
			t.Fatalf("mismatch err = %v, want ErrModelSessionMismatch", mismatchErr)
		}
		// Evicting the session causes the old instance ID to fail fast with ErrModelSessionMismatch.
		sessions.Close()
		if _, evictedErr := sessions.Run(t.Context(), rt, ClaudeModelCall{
			Session:                   "inst-sess",
			ExpectedSessionInstanceID: ans1.SessionInstanceID,
			Instructions:              "Rules.",
			Input:                     "delta after close",
		}); !errors.Is(evictedErr, ErrModelSessionMismatch) {
			t.Fatalf("evicted err = %v, want ErrModelSessionMismatch", evictedErr)
		}
		// Heavy input retires the session and reports SessionRetained=false.
		heavyRT := rt
		heavyRT.Environment = map[string]string{
			fixtureEnvKey:               "claude-model-session",
			claudeSessionFixtureModeEnv: "heavy-input",
		}
		heavyAns, err := sessions.Run(t.Context(), heavyRT, ClaudeModelCall{
			Session:      "heavy-sess",
			Instructions: "Rules.",
			Input:        "big prompt",
		})
		if err != nil || heavyAns.SessionRetained || heavyAns.SessionInstanceID != "" {
			t.Fatalf("heavy turn = %+v, err=%v (want retired, empty instanceID)", heavyAns, err)
		}
	})

	t.Run("registers_claude_model_residents_for_unconfirmed_stop_recovery", func(t *testing.T) {
		found := false
		for _, store := range residentStores() {
			if store == claudeModelResidents {
				found = true
				break
			}
		}
		if !found {
			t.Fatal("claudeModelResidents is not registered in residentStores()")
		}
		released := false
		proc, err := startClaudeModelProcess(
			profileInvocation(program, nil, map[string]string{fixtureEnvKey: "claude-model-session"}),
			workDir,
			nil,
			nil,
		)
		if err != nil {
			t.Fatalf("startClaudeModelProcess: %v", err)
		}
		proc.releaseTemp = func() error {
			released = true
			return nil
		}
		proc.res.bind(filepath.Join(rootDir, "held-claude-model"), Profile{Program: program})
		claudeModelResidents.hold(proc)
		stopped, stopErr := StopAllParkedResidents()
		if stopErr != nil || stopped < 1 {
			t.Fatalf("StopAllParkedResidents = (%d, %v), want >=1 and nil err", stopped, stopErr)
		}
		if !released {
			t.Fatal("expected held claudeModelProcess releaseTemp to run on StopAllParkedResidents")
		}
	})

	t.Run("close_terminates_multiple_sessions_concurrently_without_eof_wait", func(t *testing.T) {
		sessions := &ClaudeModelSessions{MaxProcs: 4}
		rt := ClaudeModelRuntime{
			Executable: program,
			Version:    "2.1.335",
			Environment: map[string]string{
				fixtureEnvKey:               "claude-model-session",
				claudeSessionFixtureModeEnv: "ignore-eof",
			},
			Dir:  workDir,
			Root: rootDir,
		}
		for _, key := range []string{"close-1", "close-2", "close-3"} {
			ans, err := sessions.Run(t.Context(), rt, ClaudeModelCall{
				Session:      key,
				Instructions: "Rules.",
				Input:        "hello",
			})
			if err != nil || !ans.SessionRetained {
				t.Fatalf("session %s failed: (%+v, %v)", key, ans, err)
			}
		}
		if count := sessions.pool.count(); count != 3 {
			t.Fatalf("active sessions = %d, want 3", count)
		}
		started := time.Now()
		sessions.Close()
		elapsed := time.Since(started)
		if elapsed > 2500*time.Millisecond {
			t.Fatalf("Close() took %v for 3 ignore-eof sessions, want immediate concurrent termination (<2.5s)", elapsed)
		}
		if count := sessions.pool.count(); count != 0 {
			t.Fatalf("remaining sessions after Close() = %d, want 0", count)
		}
	})

	t.Run("terminate_escalates_in_flight_slow_graceful_stop", func(t *testing.T) {
		rt := ClaudeModelRuntime{
			Executable: program,
			Version:    "2.1.335",
			Environment: map[string]string{
				fixtureEnvKey:               "claude-model-session",
				claudeSessionFixtureModeEnv: "ignore-eof",
			},
			Dir:  workDir,
			Root: rootDir,
		}
		sess, err := startClaudeModelSession(t.Context(), rt, ClaudeModelCall{
			Session:      "escalate-stop",
			Instructions: "Rules.",
			Input:        "hi",
		})
		if err != nil {
			t.Fatalf("startClaudeModelSession: %v", err)
		}
		stopDone := make(chan struct{})
		go func() {
			sess.stop()
			close(stopDone)
		}()
		// Give stop() a moment to enter stopTree's 3s stdin-EOF wait.
		time.Sleep(60 * time.Millisecond)

		started := time.Now()
		sess.terminate()
		elapsed := time.Since(started)
		if elapsed > 1500*time.Millisecond {
			t.Fatalf("terminate() behind slow stop() took %v, want immediate escalation (<1.5s)", elapsed)
		}
		select {
		case <-stopDone:
		case <-time.After(1500 * time.Millisecond):
			t.Fatal("in-flight stop() did not complete promptly after terminate() escalation")
		}
	})
}

func TestClaudeSessionStreamOverflowsAtModelSessionMaxBuffer(t *testing.T) {
	// A reply of 1 MiB + 100 bytes must trigger overflow inside the resident
	// stream reader so the session retires instead of returning a >1 MiB text
	// that gets rejected externally while leaving a dirty turn retained.
	var sb strings.Builder
	sb.WriteString(`{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text"}}}` + "\n")
	chunk := strings.Repeat("x", 64*1024)
	for range 16 {
		fmt.Fprintf(&sb, `{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":%q}}}`+"\n", chunk)
	}
	fmt.Fprintf(&sb, `{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":%q}}}`+"\n", strings.Repeat("y", 100))
	sb.WriteString(`{"type":"result","is_error":false,"result":"done"}` + "\n")

	overflowCalled := false
	stream := readClaudeSessionTurnStream(bufio.NewReader(strings.NewReader(sb.String())), false, 0, nil, func() {
		overflowCalled = true
	})
	if !stream.overflowed || !overflowCalled {
		t.Fatalf("1 MiB + 100 byte stream overflowed=%v onOverflow=%v, want true/true", stream.overflowed, overflowCalled)
	}
	if len(stream.streamed) != ModelSessionMaxBuffer {
		t.Fatalf("streamed len = %d, want %d", len(stream.streamed), ModelSessionMaxBuffer)
	}
}
