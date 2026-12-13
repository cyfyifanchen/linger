package provider_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/plugins"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestLiveDeepSeekHarnessACP10EndToEnd(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell stub used for teamhub CLI")
	}
	dshBin, err := exec.LookPath("dsh")
	if err != nil {
		t.Skip("dsh binary not on PATH; skipping live dsh ACP 1.0 E2E verification")
	}
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node binary not on PATH; skipping live dsh ACP 1.0 E2E verification")
	}
	dshDir := filepath.Dir(dshBin)
	nodeDir := filepath.Dir(nodeBin)

	var (
		mu           sync.Mutex
		requestPaths []string
		llmCalls     int
		sawSystem    bool
		sawReminder  bool
	)

	mockAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bodyBytes, _ := io.ReadAll(r.Body)
		bodyText := string(bodyBytes)

		mu.Lock()
		requestPaths = append(requestPaths, r.Method+" "+r.URL.Path)
		mu.Unlock()

		if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/models") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"object":"list","data":[{"id":"deepseek-chat","object":"model"}]}`)
			return
		}

		// Handle Anthropic Messages API (/anthropic/v1/messages or /v1/messages)
		if strings.Contains(r.URL.Path, "/messages") {
			mu.Lock()
			if strings.Contains(bodyText, "<system_instructions>") {
				sawSystem = true
			}
			hasToolResult := strings.Contains(bodyText, `"tool_result"`)
			if strings.Contains(bodyText, "ROOM_REPLY_REMINDER") {
				sawReminder = true
			}
			callIndex := llmCalls
			llmCalls++
			mu.Unlock()

			isStream := strings.Contains(bodyText, `"stream":true`)
			w.Header().Set("Content-Type", "text/event-stream")
			if !isStream {
				w.Header().Set("Content-Type", "application/json")
			}

			// Call 0: finish without calling teamhub message send so StopHook triggers continuation!
			if callIndex == 0 {
				writeAnthropicResponse(w, isStream, "msg_1", []map[string]any{
					{"type": "text", "text": "Checking room context first."},
				}, "end_turn")
				return
			}
			// Call 1 (after StopHook continuation): invoke dsh's bash tool to run teamhub message send!
			if !hasToolResult {
				writeAnthropicResponse(w, isStream, "msg_2", []map[string]any{
					{
						"type": "tool_use",
						"id":   "toolu_send_1",
						"name": "bash",
						"input": map[string]any{
							"command":     `teamhub message send --room room_e2e --text "Hello from dsh ACP"`,
							"description": "Send Room reply with teamhub CLI",
						},
					},
				}, "tool_use")
				return
			}
			// Call 2 (after bash tool_result): complete the turn cleanly!
			writeAnthropicResponse(w, isStream, "msg_3", []map[string]any{
				{"type": "text", "text": "Sent reply to room_e2e."},
			}, "end_turn")
			return
		}

		// Handle OpenAI Chat Completions API (/v1/chat/completions or /chat/completions)
		if strings.Contains(r.URL.Path, "/chat/completions") {
			mu.Lock()
			if strings.Contains(bodyText, "<system_instructions>") {
				sawSystem = true
			}
			hasToolResult := strings.Contains(bodyText, `"role":"tool"`)
			if strings.Contains(bodyText, "ROOM_REPLY_REMINDER") {
				sawReminder = true
			}
			callIndex := llmCalls
			llmCalls++
			mu.Unlock()

			isStream := strings.Contains(bodyText, `"stream":true`)
			if callIndex == 0 {
				writeOpenAIResponse(w, isStream, "chatcmpl_1", "Checking room context first.", "", "")
				return
			}
			if !hasToolResult {
				writeOpenAIResponse(
					w,
					isStream,
					"chatcmpl_2",
					"",
					"bash",
					`{"command":"teamhub message send --room room_e2e --text \"Hello from dsh ACP\""}`,
				)
				return
			}
			writeOpenAIResponse(w, isStream, "chatcmpl_3", "Sent reply to room_e2e.", "", "")
			return
		}

		http.NotFound(w, r)
	}))
	defer mockAPI.Close()

	homeDir := t.TempDir()
	stateDir := t.TempDir()
	workspaceDir := t.TempDir()
	cliBinDir := t.TempDir()
	teamhubLog := filepath.Join(workspaceDir, "teamhub-invocations.log")

	teamhubScript := filepath.Join(cliBinDir, "teamhub")
	scriptBody := fmt.Sprintf("#!/bin/sh\nprintf '%%s\\n' \"$*\" >> %q\nprintf '{\"ok\":true}\\n'\n", teamhubLog)
	if err := os.WriteFile(teamhubScript, []byte(scriptBody), 0o755); err != nil {
		t.Fatal(err)
	}
	// Write a minimal teamhub command manifest so TeamHubCLIBin recognizes safe commands.
	if err := os.WriteFile(filepath.Join(cliBinDir, "commands.json"), []byte(`{"commands":[{"path":["message","send"],"mutating":true}]}`), 0o644); err != nil {
		t.Fatal(err)
	}

	baseEnv := map[string]string{
		"HOME": homeDir,
		"PATH": strings.Join([]string{cliBinDir, dshDir, nodeDir, "/usr/bin", "/bin"}, string(os.PathListSeparator)),
	}

	manager := plugins.NewManager(plugins.Options{
		StateDirectory:   stateDir,
		PluginsDirectory: filepath.Join(homeDir, ".linger", "plugins"),
		TempBase:         t.TempDir(),
		Environment: func() map[string]string {
			out := make(map[string]string, len(baseEnv))
			for k, v := range baseEnv {
				out[k] = v
			}
			return out
		},
	})

	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	// 0. Before importing a plugin, Discover reports no installed local plugins.
	emptyAgg := manager.Discover(ctx, baseEnv)
	if emptyAgg.Status != "not_installed" || len(emptyAgg.Plugins) != 0 {
		t.Fatalf("expected empty local plugin inventory before import, got %+v", emptyAgg)
	}

	// 1. Import curated dsh plugin bundle into pluginsDir; without DEEPSEEK_API_KEY it remains disabled.
	dshPluginDir := filepath.Join(homeDir, ".linger", "plugins", "dsh")
	if err := os.MkdirAll(dshPluginDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dshPluginDir, 0o700); err != nil {
		t.Fatal(err)
	}
	dshManifestPath := filepath.Join(dshPluginDir, "manifest.json")
	if err := os.WriteFile(dshManifestPath, []byte(`{"id":"dsh","name":"DeepSeek Harness","plugin_version":"0.2.2","command":"dsh","args":["--profile","acp"]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dshManifestPath, 0o600); err != nil {
		t.Fatal(err)
	}
	initialAgg := manager.Discover(ctx, baseEnv)
	if initialAgg.Status != "not_installed" || len(initialAgg.Plugins) != 1 || initialAgg.Plugins[0].IconSvg == "" {
		t.Fatalf("expected disabled dsh aggregate status not_installed with icon, got %+v", initialAgg)
	}

	// 2. Owner configures DEEPSEEK_API_KEY + DEEPSEEK_BASE_URL; state persists 0600 and probe discovers models.
	enabled := true
	configuredDiag, err := manager.Configure(ctx, plugins.ConfigureInput{
		PluginID: "dsh", Fingerprint: initialAgg.Plugins[0].Fingerprint,
		Enabled: &enabled,
		EnvEntries: []wire.PluginEnvEntry{
			{Key: "DEEPSEEK_API_KEY", Value: "sk-live-dsh-e2e"},
			{Key: "DEEPSEEK_BASE_URL", Value: mockAPI.URL},
		},
	})
	if err != nil {
		t.Fatalf("Configure dsh failed: %v", err)
	}
	if configuredDiag.Status != "ready" || len(configuredDiag.Models) == 0 {
		t.Fatalf("expected ready dsh diagnostic with models, got %+v", configuredDiag)
	}

	stateFile := filepath.Join(stateDir, "local-plugins.json")
	info, err := os.Stat(stateFile)
	if err != nil {
		t.Fatalf("stat local-plugins.json: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("expected 0600 permissions on local-plugins.json, got %04o", perm)
	}

	selectedModel := configuredDiag.Models[0].ID
	resolved, ok := manager.ResolveModelExecution(selectedModel, baseEnv)
	if !ok {
		t.Fatalf("ResolveModelExecution(%q) returned false", selectedModel)
	}
	const scopeID = "ctx_live_dsh_e2e"
	t.Cleanup(func() {
		_, _ = native.StopParkedResidentsForContext(scopeID)
	})

	// 3. Full Executor turn with StopHook continuation and bash -> teamhub message send!
	var (
		eventsMu  sync.Mutex
		events    []protocol.Event
		stopAsk   int
		execution *provider.Execution
	)
	executor := provider.Executor{
		NewBackend:      native.Open,
		TempBase:        t.TempDir(),
		RuntimeHomeRoot: filepath.Join(stateDir, "runtime-homes"),
	}

	execution, err = executor.Start(ctx, provider.OperationSpec{
		OperationKind:    "run.start",
		TaskID:           "op_live_dsh_e2e",
		ScopeID:          scopeID,
		AgentID:          "agent_live_dsh_e2e",
		Provider:         "acp",
		ExecutablePath:   resolved.ExecutablePath,
		PluginID:         resolved.PluginID,
		PluginName:       resolved.PluginName,
		PluginArgs:       resolved.LaunchArgs,
		Model:            resolved.RawModel,
		RequestedModel:   selectedModel,
		DefaultModel:     "acp-default",
		WorkingDirectory: workspaceDir,
		Environment:      resolved.Environment,
		TeamHubCLIBin:    cliBinDir,
		SystemPrompt:     "Always reply in the Room with teamhub message send.",
		Prompt:           "Say hello to room_e2e.",
		StopHook:         true,
		Timeout:          30 * time.Second,
	}, func(_ context.Context, event protocol.Event) error {
		eventsMu.Lock()
		events = append(events, event)
		eventsMu.Unlock()
		if event.Type == protocol.EventOperationEvent {
			var envelope struct {
				Type    string `json:"type"`
				Request struct {
					Kind      string `json:"kind"`
					Hook      string `json:"hook"`
					RequestID string `json:"request_id"`
				} `json:"request"`
			}
			if json.Unmarshal(event.Payload, &envelope) == nil &&
				envelope.Type == "human_interaction.requested" &&
				envelope.Request.Kind == "runtime_hook" &&
				envelope.Request.Hook == "stop" {
				eventsMu.Lock()
				stopAsk++
				attempt := stopAsk
				eventsMu.Unlock()
				reqID := envelope.Request.RequestID
				go func() {
					var decision string
					if attempt == 1 {
						decision = `{"action":"block","reason":"ROOM_REPLY_REMINDER: send your reply with teamhub message send."}`
					} else {
						decision = `{"action":"allow"}`
					}
					for range 50 {
						if execution != nil && execution.Respond(ctx, reqID, json.RawMessage(decision)) == nil {
							return
						}
						time.Sleep(10 * time.Millisecond)
					}
				}()
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("executor.Start failed: %v", err)
	}

	result := <-execution.Result
	mu.Lock()
	pathsSnapshot := append([]string(nil), requestPaths...)
	gotSystem := sawSystem
	gotReminder := sawReminder
	mu.Unlock()

	if result.Status != "completed" {
		t.Fatalf("expected completed run, got %+v (mock API requests: %v)", result, pathsSnapshot)
	}
	if !gotSystem {
		t.Fatalf("expected <system_instructions> to reach LLM via dsh ACP prompt, requests=%v", pathsSnapshot)
	}
	if !gotReminder {
		t.Fatalf("expected StopHook ROOM_REPLY_REMINDER continuation on same ACP session, requests=%v", pathsSnapshot)
	}

	loggedBytes, err := os.ReadFile(teamhubLog)
	if err != nil {
		t.Fatalf("expected dsh bash tool to invoke teamhub CLI, read log err=%v (requests=%v)", err, pathsSnapshot)
	}
	if !strings.Contains(string(loggedBytes), "message send --room room_e2e") {
		t.Fatalf("unexpected teamhub CLI invocations: %q", string(loggedBytes))
	}

	eventsMu.Lock()
	defer eventsMu.Unlock()
	sawMessageActivity := false
	for _, ev := range events {
		raw, _ := json.Marshal(ev)
		if strings.Contains(string(raw), `"tool":"message"`) || strings.Contains(string(raw), "teamhub message send") {
			sawMessageActivity = true
			break
		}
	}
	if !sawMessageActivity {
		rawAll, _ := json.Marshal(events)
		t.Fatalf("expected message activity event from dsh bash tool call, got %s", string(rawAll))
	}
}

func writeAnthropicResponse(w http.ResponseWriter, stream bool, id string, content []map[string]any, stopReason string) {
	if !stream {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":          id,
			"type":        "message",
			"role":        "assistant",
			"model":       "deepseek-chat",
			"content":     content,
			"stop_reason": stopReason,
			"usage":       map[string]any{"input_tokens": 25, "output_tokens": 12},
		})
		return
	}
	flusher, _ := w.(http.Flusher)
	writeSSE := func(event string, payload any) {
		raw, _ := json.Marshal(payload)
		_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, string(raw))
		if flusher != nil {
			flusher.Flush()
		}
	}
	writeSSE("message_start", map[string]any{
		"type": "message_start",
		"message": map[string]any{
			"id": id, "type": "message", "role": "assistant", "model": "deepseek-chat",
			"content": []any{}, "stop_reason": nil,
			"usage": map[string]any{"input_tokens": 25, "output_tokens": 1},
		},
	})
	for idx, block := range content {
		if block["type"] == "text" {
			writeSSE("content_block_start", map[string]any{
				"type": "content_block_start", "index": idx,
				"content_block": map[string]any{"type": "text", "text": ""},
			})
			writeSSE("content_block_delta", map[string]any{
				"type": "content_block_delta", "index": idx,
				"delta": map[string]any{"type": "text_delta", "text": block["text"]},
			})
			writeSSE("content_block_stop", map[string]any{"type": "content_block_stop", "index": idx})
		} else if block["type"] == "tool_use" {
			inputJSON, _ := json.Marshal(block["input"])
			writeSSE("content_block_start", map[string]any{
				"type": "content_block_start", "index": idx,
				"content_block": map[string]any{
					"type": "tool_use", "id": block["id"], "name": block["name"], "input": map[string]any{},
				},
			})
			writeSSE("content_block_delta", map[string]any{
				"type": "content_block_delta", "index": idx,
				"delta": map[string]any{"type": "input_json_delta", "partial_json": string(inputJSON)},
			})
			writeSSE("content_block_stop", map[string]any{"type": "content_block_stop", "index": idx})
		}
	}
	writeSSE("message_delta", map[string]any{
		"type":  "message_delta",
		"delta": map[string]any{"stop_reason": stopReason, "stop_sequence": nil},
		"usage": map[string]any{"output_tokens": 12},
	})
	writeSSE("message_stop", map[string]any{"type": "message_stop"})
}

func writeOpenAIResponse(w http.ResponseWriter, stream bool, id, text, toolName, toolArgs string) {
	if !stream {
		w.Header().Set("Content-Type", "application/json")
		msg := map[string]any{"role": "assistant", "content": text}
		finishReason := "stop"
		if toolName != "" {
			finishReason = "tool_calls"
			msg["content"] = nil
			msg["tool_calls"] = []map[string]any{{
				"id":   "call_1",
				"type": "function",
				"function": map[string]any{
					"name":      toolName,
					"arguments": toolArgs,
				},
			}}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":      id,
			"object":  "chat.completion",
			"model":   "deepseek-chat",
			"choices": []map[string]any{{"index": 0, "message": msg, "finish_reason": finishReason}},
			"usage":   map[string]any{"prompt_tokens": 25, "completion_tokens": 12, "total_tokens": 37},
		})
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	flusher, _ := w.(http.Flusher)
	writeChunk := func(payload any) {
		raw, _ := json.Marshal(payload)
		_, _ = fmt.Fprintf(w, "data: %s\n\n", string(raw))
		if flusher != nil {
			flusher.Flush()
		}
	}
	if toolName != "" {
		writeChunk(map[string]any{
			"id": id, "object": "chat.completion.chunk", "model": "deepseek-chat",
			"choices": []map[string]any{{
				"index": 0,
				"delta": map[string]any{
					"role": "assistant",
					"tool_calls": []map[string]any{{
						"index": 0, "id": "call_1", "type": "function",
						"function": map[string]any{"name": toolName, "arguments": toolArgs},
					}},
				},
				"finish_reason": nil,
			}},
		})
		writeChunk(map[string]any{
			"id": id, "object": "chat.completion.chunk", "model": "deepseek-chat",
			"choices": []map[string]any{{"index": 0, "delta": map[string]any{}, "finish_reason": "tool_calls"}},
		})
	} else {
		writeChunk(map[string]any{
			"id": id, "object": "chat.completion.chunk", "model": "deepseek-chat",
			"choices": []map[string]any{{
				"index": 0, "delta": map[string]any{"role": "assistant", "content": text}, "finish_reason": nil,
			}},
		})
		writeChunk(map[string]any{
			"id": id, "object": "chat.completion.chunk", "model": "deepseek-chat",
			"choices": []map[string]any{{"index": 0, "delta": map[string]any{}, "finish_reason": "stop"}},
		})
	}
	_, _ = io.WriteString(w, "data: [DONE]\n\n")
	if flusher != nil {
		flusher.Flush()
	}
}
