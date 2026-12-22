package native

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

func agyFakePrint(mode string, args []string) int {
	var (
		geminiDir   string
		logFile     string
		addDir      string
		inputFmt    = "text"
		outputFmt   string
		model       string
		effort      string
		schemaArg   string
		settingsArg string
		disableCmds bool
	)
	for i := 0; i < len(args); {
		switch args[i] {
		case "--disable-slash-commands":
			disableCmds = true
			i++
		case "--gemini_dir", "--log-file", "--add-dir", "--input-format", "--output-format", "--model", "--effort", "--json-schema", "--settings":
			if i+1 >= len(args) {
				fmt.Fprintln(os.Stderr, "missing flag value:", args[i])
				return 2
			}
			val := args[i+1]
			switch args[i] {
			case "--gemini_dir":
				geminiDir = val
				if !filepath.IsAbs(geminiDir) {
					fmt.Fprintln(os.Stderr, "gemini_dir must be absolute")
					return 2
				}
			case "--log-file":
				logFile = val
				if !filepath.IsAbs(logFile) {
					fmt.Fprintln(os.Stderr, "log-file must be absolute")
					return 2
				}
			case "--add-dir":
				addDir = val
				if !filepath.IsAbs(addDir) {
					fmt.Fprintln(os.Stderr, "add-dir must be absolute")
					return 2
				}
			case "--input-format":
				inputFmt = val
			case "--output-format":
				outputFmt = val
			case "--model":
				model = val
			case "--effort":
				effort = val
			case "--json-schema":
				schemaArg = val
			case "--settings":
				settingsArg = val
			}
			i += 2
		default:
			fmt.Fprintln(os.Stderr, "flag provided but not defined:", args[i])
			return 2
		}
	}
	if outputFmt != "stream-json" {
		fmt.Fprintln(os.Stderr, "expected --output-format stream-json")
		return 2
	}
	if !disableCmds {
		fmt.Fprintln(os.Stderr, "expected --disable-slash-commands")
		return 2
	}
	if effort != "" {
		switch effort {
		case "low", "medium", "high", "xhigh", "max":
		default:
			fmt.Fprintf(os.Stderr, "invalid value %q for flag --effort\n", effort)
			return 2
		}
	}

	f := &agyFakeProcess{
		mode:      mode,
		geminiDir: geminiDir,
		logFile:   logFile,
		addDir:    addDir,
	}
	schemaText := schemaArg
	if schemaArg != "" {
		if raw, err := os.ReadFile(schemaArg); err == nil {
			schemaText = string(raw)
		}
	}
	// Write isolated state files to verify user ~/.gemini is never touched.
	convDir := filepath.Join(f.appDataDir(), "conversations")
	_ = os.MkdirAll(convDir, 0o700)
	_ = os.WriteFile(filepath.Join(convDir, "fake-print.db"), []byte("sqlite"), 0o600)
	if logFile != "" {
		_ = os.MkdirAll(filepath.Dir(logFile), 0o700)
		_ = os.WriteFile(logFile, []byte("started\n"), 0o600)
	}
	var settingsOverride map[string]any
	if settingsArg != "" {
		if err := json.Unmarshal([]byte(settingsArg), &settingsOverride); err != nil {
			fmt.Fprintln(os.Stderr, "invalid --settings JSON:", err)
			return 2
		}
	}
	modelProvider, _ := settingsOverride["modelProvider"].(string)

	cwd, _ := os.Getwd()
	if metaPath := os.Getenv(agyFakeMetaEnv); metaPath != "" {
		token, _ := os.ReadFile(filepath.Join(f.appDataDir(), "antigravity-oauth-token"))
		settings, _ := os.ReadFile(filepath.Join(f.appDataDir(), "settings.json"))
		schemaFileExists := false
		if geminiDir != "" {
			if _, statErr := os.Stat(filepath.Join(filepath.Dir(filepath.Dir(geminiDir)), "schema.json")); statErr == nil {
				schemaFileExists = true
			}
		}
		meta, _ := json.Marshal(map[string]any{
			"pid":              os.Getpid(),
			"args":             args,
			"cwd":              cwd,
			"geminiDir":        geminiDir,
			"logFile":          logFile,
			"addDir":           addDir,
			"inputFormat":      inputFmt,
			"model":            model,
			"effort":           effort,
			"schema":           schemaText,
			"schemaFileExists": schemaFileExists,
			"token":            string(token),
			"settings":         string(settings),
			"modelProvider":    modelProvider,
		})
		_ = os.WriteFile(metaPath, meta, 0o600)
	}

	var recordFile *os.File
	if path := os.Getenv(agyFakeRecordEnv); path != "" {
		recordFile, _ = os.OpenFile(path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600)
		if recordFile != nil {
			defer recordFile.Close()
		}
	}

	emit := func(payload map[string]any) {
		encoded, _ := json.Marshal(payload)
		_, _ = os.Stdout.Write(append(encoded, '\n'))
	}

	if mode == "prompt-auth-error" {
		fmt.Fprintln(os.Stderr, "Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?client_id=secret-token")
		time.Sleep(30 * time.Second)
		return 1
	}
	if modelProvider == "gemini" {
		if strings.TrimSpace(os.Getenv("GEMINI_API_KEY")) == "" {
			fmt.Fprintln(os.Stderr, `modelProvider is set to "gemini" in settings.json, but the GEMINI_API_KEY environment variable is not set.`)
			return 1
		}
	} else if mode == "signed-out" {
		fmt.Fprintln(os.Stderr, "Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?client_id=secret-token")
		// Block like real `agy` consumer OAuth until the host cancels us.
		time.Sleep(30 * time.Second)
		return 1
	}
	if model == "unknown-model" {
		errMsg := `invalid model selection (--model "unknown-model" --effort "` + effort + `"): model unknown-model is not recognized as a known model`
		emit(map[string]any{
			"event": "result",
			"result": map[string]any{
				"conversation_id": "",
				"status":          "ERROR",
				"response":        "",
				"error":           errMsg,
			},
		})
		fmt.Fprintln(os.Stderr, "error:", errMsg)
		return 1
	}

	initPayload := map[string]any{
		"cwd":   cwd,
		"tools": []string{"run_command", "read_file"},
	}
	if model != "" {
		initPayload["model"] = model
	}
	emit(map[string]any{
		"event":           "init",
		"conversation_id": "conv-fake-1",
		"init":            initPayload,
	})

	var cumInput, cumCacheRead, cumCacheWrite, cumOutput, cumThinking int64
	turn := 0
	runTurn := func(content string) int {
		turn++
		if recordFile != nil {
			rec, _ := json.Marshal(map[string]any{
				"pid":           os.Getpid(),
				"turn":          turn,
				"content":       content,
				"model":         model,
				"effort":        effort,
				"schema":        schemaText,
				"modelProvider": modelProvider,
			})
			_, _ = recordFile.Write(append(rec, '\n'))
		}
		if gate := os.Getenv(agyFakeGateEnv); gate != "" {
			_ = os.WriteFile(gate+".started", []byte(strconv.Itoa(os.Getpid())), 0o600)
			for {
				if _, err := os.Stat(gate); err == nil {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
		}
		switch mode {
		case "model-invoke-hang":
			time.Sleep(30 * time.Second)
			return 0
		case "model-invoke-overflow":
			chunk := strings.Repeat("x", 64*1024)
			for range 20 {
				emit(map[string]any{
					"event": "step_update",
					"step_update": map[string]any{
						"conversation_id": "conv-fake-1",
						"step_index":      1,
						"state":           "ACTIVE",
						"step_type":       "agent_response",
						"text_delta":      chunk,
					},
				})
			}
			return 0
		case "model-invoke-large-structured":
			big := strings.Repeat("a", 500)
			emit(map[string]any{
				"event": "result",
				"result": map[string]any{
					"conversation_id": "conv-fake-1",
					"status":          "SUCCESS",
					"response":        `{"ok":true,"blob":"` + big + `"}`,
					"usage": map[string]any{
						"input_tokens":      20,
						"output_tokens":     80,
						"thinking_tokens":   0,
						"cache_read_tokens": 0,
					},
				},
			})
			return 0
		case "model-invoke-multi-step-recovery":
			baseStep := (turn - 1) * 10
			// Emit duplicate ACTIVE + DONE usage on step 1 to verify per-step dedup.
			emit(map[string]any{
				"event": "step_update",
				"step_update": map[string]any{
					"conversation_id": "conv-fake-1",
					"step_index":      baseStep + 1,
					"state":           "ACTIVE",
					"step_type":       "agent_response",
					"usage": map[string]any{
						"input_tokens":      100,
						"output_tokens":     5,
						"cache_read_tokens": 10,
					},
				},
			})
			emit(map[string]any{
				"event": "step_update",
				"step_update": map[string]any{
					"conversation_id": "conv-fake-1",
					"step_index":      baseStep + 1,
					"state":           "DONE",
					"step_type":       "agent_response",
					"usage": map[string]any{
						"input_tokens":       100,
						"output_tokens":      20,
						"thinking_tokens":    5,
						"cache_read_tokens":  10,
						"cache_write_tokens": 4,
						"total_tokens":       120,
					},
				},
			})
			for i, tool := range []string{"read_file", "run_command"} {
				_ = f.callHook(map[string]any{
					"hookEventName":  "PreToolUse",
					"conversationId": "conv-fake-1",
					"toolCall":       map[string]any{"id": fmt.Sprintf("tc-%d-%d", turn, i+1), "name": tool},
				})
				emit(map[string]any{
					"event": "step_update",
					"step_update": map[string]any{
						"conversation_id": "conv-fake-1",
						"step_index":      baseStep + 2 + i,
						"state":           "ACTIVE",
						"step_type":       "tool",
						"tool_name":       tool,
					},
				})
				emit(map[string]any{
					"event": "step_update",
					"step_update": map[string]any{
						"conversation_id": "conv-fake-1",
						"step_index":      baseStep + 2 + i,
						"state":           "ERROR",
						"step_type":       "tool",
						"tool_name":       tool,
					},
				})
			}
			answer := `{"ok":true,"recovered":true}`
			if inputFmt == "stream-json" {
				answer = fmt.Sprintf(`{"ok":true,"recovered":true,"turn":%d}`, turn)
			}
			step2Usage := map[string]any{
				"input_tokens":       int64(30),
				"output_tokens":      int64(15),
				"thinking_tokens":    int64(3),
				"cache_read_tokens":  int64(110),
				"cache_write_tokens": int64(0),
				"total_tokens":       int64(45),
			}
			emit(map[string]any{
				"event": "step_update",
				"step_update": map[string]any{
					"conversation_id": "conv-fake-1",
					"step_index":      baseStep + 4,
					"state":           "ACTIVE",
					"step_type":       "agent_response",
					"text_delta":      answer,
				},
			})
			emit(map[string]any{
				"event": "step_update",
				"step_update": map[string]any{
					"conversation_id": "conv-fake-1",
					"step_index":      baseStep + 4,
					"state":           "DONE",
					"step_type":       "agent_response",
					"usage":           step2Usage,
				},
			})
			// Deliberately under-report result.usage (only Step 2, omitting Step 1)
			// so callers must reconcile against deduplicated step_update totals.
			cumInput += 30
			cumCacheRead += 110
			cumOutput += 15
			cumThinking += 3
			emit(map[string]any{
				"event": "result",
				"result": map[string]any{
					"conversation_id": "conv-fake-1",
					"status":          "SUCCESS",
					"response":        answer,
					"usage": map[string]any{
						"input_tokens":       cumInput,
						"output_tokens":      cumOutput,
						"thinking_tokens":    cumThinking,
						"cache_read_tokens":  cumCacheRead,
						"cache_write_tokens": cumCacheWrite,
						"total_tokens":       cumInput + cumOutput,
					},
				},
			})
			return 0
		case "model-invoke-tool-loop", "model-invoke-turn2-tool-loop":
			if mode == "model-invoke-turn2-tool-loop" && turn == 1 {
				break
			}
			baseStep := (turn - 1) * 10
			emit(map[string]any{
				"event": "step_update",
				"step_update": map[string]any{
					"conversation_id": "conv-fake-1",
					"step_index":      baseStep + 1,
					"state":           "DONE",
					"step_type":       "agent_response",
					"usage": map[string]any{
						"input_tokens":       100,
						"output_tokens":      20,
						"thinking_tokens":    4,
						"cache_read_tokens":  10,
						"cache_write_tokens": 2,
						"total_tokens":       120,
					},
				},
			})
			emit(map[string]any{
				"event": "step_update",
				"step_update": map[string]any{
					"conversation_id": "conv-fake-1",
					"step_index":      baseStep + 2,
					"state":           "ACTIVE",
					"step_type":       "tool",
					"tool_name":       "read_file",
				},
			})
			emit(map[string]any{
				"event": "step_update",
				"step_update": map[string]any{
					"conversation_id": "conv-fake-1",
					"step_index":      baseStep + 2,
					"state":           "ERROR",
					"step_type":       "tool",
					"tool_name":       "read_file",
				},
			})
			emit(map[string]any{
				"event": "step_update",
				"step_update": map[string]any{
					"conversation_id": "conv-fake-1",
					"step_index":      baseStep + 3,
					"state":           "DONE",
					"step_type":       "agent_response",
					"usage": map[string]any{
						"input_tokens":       40,
						"output_tokens":      12,
						"thinking_tokens":    2,
						"cache_read_tokens":  90,
						"cache_write_tokens": 0,
						"total_tokens":       52,
					},
				},
			})
			emit(map[string]any{
				"event": "step_update",
				"step_update": map[string]any{
					"conversation_id": "conv-fake-1",
					"step_index":      baseStep + 4,
					"state":           "ACTIVE",
					"step_type":       "tool",
					"tool_name":       "run_command",
				},
			})
			// Block like a live agy preparing Turn 3 so the host circuit breaker
			// must actively stop the child process.
			time.Sleep(30 * time.Second)
			return 0
		case "model-invoke-reminder-loop":
			baseStep := (turn - 1) * 10
			emit(map[string]any{
				"event": "step_update",
				"step_update": map[string]any{
					"conversation_id": "conv-fake-1",
					"step_index":      baseStep + 1,
					"state":           "ACTIVE",
					"step_type":       "agent_response",
					"text_delta":      "draft 1",
				},
			})
			emit(map[string]any{
				"event": "step_update",
				"step_update": map[string]any{
					"conversation_id": "conv-fake-1",
					"step_index":      baseStep + 1,
					"state":           "DONE",
					"step_type":       "agent_response",
					"usage": map[string]any{
						"input_tokens":      60,
						"output_tokens":     10,
						"thinking_tokens":   1,
						"cache_read_tokens": 5,
						"total_tokens":      70,
					},
				},
			})
			emit(map[string]any{
				"event": "step_update",
				"step_update": map[string]any{
					"conversation_id": "conv-fake-1",
					"step_index":      baseStep + 2,
					"state":           "ACTIVE",
					"step_type":       "agent_response",
					"text_delta":      "draft 2",
				},
			})
			emit(map[string]any{
				"event": "step_update",
				"step_update": map[string]any{
					"conversation_id": "conv-fake-1",
					"step_index":      baseStep + 2,
					"state":           "DONE",
					"step_type":       "agent_response",
					"usage": map[string]any{
						"input_tokens":      20,
						"output_tokens":     8,
						"thinking_tokens":   1,
						"cache_read_tokens": 50,
						"total_tokens":      28,
					},
				},
			})
			emit(map[string]any{
				"event": "step_update",
				"step_update": map[string]any{
					"conversation_id": "conv-fake-1",
					"step_index":      baseStep + 3,
					"state":           "ACTIVE",
					"step_type":       "agent_response",
					"text_delta":      "secret-turn3-leak",
				},
			})
			time.Sleep(30 * time.Second)
			return 0
		case "prompt-error-429":
			emit(map[string]any{
				"event": "result",
				"result": map[string]any{
					"conversation_id": "conv-fake-1",
					"status":          "ERROR",
					"error":           `{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded"}}`,
				},
			})
			return 1
		case "signed-out-result":
			if modelProvider != "gemini" {
				emit(map[string]any{
					"event": "result",
					"result": map[string]any{
						"conversation_id": "conv-fake-1",
						"status":          "ERROR",
						"error":           "You are not logged into Antigravity.",
					},
				})
				return 1
			}
		}

		// Compute per-turn and cumulative usage (matching real agy stream-json).
		var stepIn, stepCacheRead, stepCacheWrite, stepOut, stepThink int64
		if turn == 1 {
			stepIn, stepCacheRead, stepCacheWrite, stepOut, stepThink = 20, 5, 3, 8, 2
		} else {
			stepIn, stepCacheRead, stepCacheWrite, stepOut, stepThink = 4, 25, 0, 6, 1
		}
		if mode == "model-invoke-heavy-input" {
			stepIn = 200_000
		}
		cumInput += stepIn
		cumCacheRead += stepCacheRead
		cumCacheWrite += stepCacheWrite
		cumOutput += stepOut
		cumThinking += stepThink
		stepUsage := map[string]any{
			"input_tokens":       stepIn,
			"output_tokens":      stepOut,
			"thinking_tokens":    stepThink,
			"cache_read_tokens":  stepCacheRead,
			"cache_write_tokens": stepCacheWrite,
			"total_tokens":       stepIn + stepOut,
		}
		totalUsage := map[string]any{
			"input_tokens":       cumInput,
			"output_tokens":      cumOutput,
			"thinking_tokens":    cumThinking,
			"cache_read_tokens":  cumCacheRead,
			"cache_write_tokens": cumCacheWrite,
			"total_tokens":       cumInput + cumOutput,
		}

		answer := "Antigravity answer: " + strings.TrimSpace(content)
		if mode == "model-invoke-json" || mode == "model-invoke-turn2-tool-loop" {
			answer = `{"ok":true}`
			if inputFmt == "stream-json" {
				answer = fmt.Sprintf(`{"ok":true,"turn":%d}`, turn)
			}
		} else if mode == "model-invoke-tool" {
			runResp := f.callHook(map[string]any{
				"hookEventName":  "PreToolUse",
				"conversationId": "conv-fake-1",
				"toolCall":       map[string]any{"id": "tc-1", "name": "run_command"},
			})
			readResp := f.callHook(map[string]any{
				"hookEventName":  "PreToolUse",
				"conversationId": "conv-fake-1",
				"toolCall":       map[string]any{"id": "tc-2", "name": "read_file"},
			})
			finishResp := f.callHook(map[string]any{
				"hookEventName":  "PreToolUse",
				"conversationId": "conv-fake-1",
				"toolCall":       map[string]any{"id": "tc-3", "name": "finish"},
			})
			answer = "run=" + runResp.Decision + " read=" + readResp.Decision + " finish=" + finishResp.Decision
		}
		if mode == "model-invoke-stream" || mode == "model-invoke-stream-json" {
			chunks := []string{"Hello ", "from ", "Antigravity!"}
			if mode == "model-invoke-stream-json" {
				chunks = []string{`{"ok":true,`, `"speech":"hello `, `world","turn":`, strconv.Itoa(turn), `}`}
			}
			answer = strings.Join(chunks, "")
			for i, chunk := range chunks {
				step := map[string]any{
					"conversation_id": "conv-fake-1",
					"step_index":      turn,
					"state":           "ACTIVE",
					"step_type":       "agent_response",
					"text_delta":      chunk,
				}
				if i == len(chunks)-1 {
					step["state"] = "DONE"
					step["usage"] = stepUsage
				}
				emit(map[string]any{
					"event":       "step_update",
					"step_update": step,
				})
			}
		} else {
			emit(map[string]any{
				"event": "step_update",
				"step_update": map[string]any{
					"conversation_id": "conv-fake-1",
					"step_index":      turn,
					"state":           "DONE",
					"step_type":       "agent_response",
					"text_delta":      answer,
					"usage":           stepUsage,
				},
			})
		}
		emit(map[string]any{
			"event": "result",
			"result": map[string]any{
				"conversation_id": "conv-fake-1",
				"status":          "SUCCESS",
				"response":        answer,
				"usage":           totalUsage,
			},
		})
		return 0
	}

	if inputFmt == "stream-json" {
		scanner := bufio.NewScanner(os.Stdin)
		scanner.Buffer(make([]byte, 64<<10), 4<<20)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" {
				continue
			}
			var msg struct {
				Event   string `json:"event"`
				Message struct {
					Content string `json:"content"`
				} `json:"message"`
			}
			if json.Unmarshal([]byte(line), &msg) != nil || msg.Event != "user" {
				fmt.Fprintln(os.Stderr, "invalid stream-json message")
				return 2
			}
			if rc := runTurn(msg.Message.Content); rc != 0 {
				return rc
			}
		}
		return 0
	}

	promptBytes, _ := io.ReadAll(os.Stdin)
	return runTurn(string(promptBytes))
}
