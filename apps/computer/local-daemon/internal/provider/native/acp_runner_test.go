package native

import (
	"bufio"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

const (
	stdACPFakeEnv       = "NATIVE_STD_ACP_FAKE"
	stdACPFakeRecordEnv = "STD_ACP_FAKE_RECORD"
	stdACPFakePIDEnv    = "STD_ACP_FAKE_PID"
)

func init() {
	if mode := os.Getenv(stdACPFakeEnv); mode != "" {
		os.Exit(runStdACPFake(mode, os.Args[1:]))
	}
}

func runStdACPFake(mode string, _ []string) int {
	if pidFile := os.Getenv(stdACPFakePIDEnv); pidFile != "" {
		_ = os.WriteFile(pidFile, []byte(strconv.Itoa(os.Getpid())+"\n"), 0o600)
	}
	recordPath := os.Getenv(stdACPFakeRecordEnv)
	send := func(v any) {
		b, err := json.Marshal(v)
		if err != nil {
			return
		}
		_, _ = os.Stdout.Write(append(b, '\n'))
	}

	currentModel := `["deepseek-official","deepseek-flash"]`
	currentEffort := "high"
	optionsFor := func() []map[string]any {
		return []map[string]any{
			{
				"id":           "model",
				"name":         "Model",
				"category":     "model",
				"type":         "select",
				"currentValue": currentModel,
				"options": []map[string]any{
					{
						"group": "deepseek-official",
						"name":  "DeepSeek",
						"options": []map[string]any{
							{"value": `["deepseek-official","deepseek-flash"]`, "name": "DeepSeek-V4.1-Flash"},
							{"value": `["deepseek-official","deepseek-v4-pro"]`, "name": "DeepSeek-V4-Pro"},
						},
					},
				},
			},
			{
				"id":           "reasoning_effort",
				"name":         "Reasoning effort",
				"category":     "thought_level",
				"type":         "select",
				"currentValue": currentEffort,
				"options": []map[string]any{
					{"value": "off", "name": "Off"},
					{"value": "low", "name": "Low"},
					{"value": "high", "name": "High"},
					{"value": "max", "name": "Max"},
				},
			},
		}
	}

	if mode == "models" {
		currentModel = "alpha"
	}
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(strings.TrimSpace(string(line))) == 0 {
			continue
		}
		var frame acpFrame
		if json.Unmarshal(line, &frame) != nil {
			continue
		}
		if mode == "models" {
			switch frame.Method {
			case "session/new", "session/resume":
				send(map[string]any{"jsonrpc": "2.0", "id": frame.ID, "result": map[string]any{"sessionId": "std-sess-1", "models": map[string]any{"currentModelId": currentModel, "availableModels": []map[string]string{{"modelId": "alpha", "name": "Alpha"}, {"modelId": "beta", "name": "Beta"}}}}})
				continue
			case "session/set_model":
				var change struct {
					SessionID string `json:"sessionId"`
					ModelID   string `json:"modelId"`
				}
				if json.Unmarshal(frame.Params, &change) != nil || change.SessionID != "std-sess-1" || change.ModelID == currentModel || (change.ModelID != "alpha" && change.ModelID != "beta") {
					send(map[string]any{"jsonrpc": "2.0", "id": frame.ID, "error": map[string]any{"code": -32602, "message": "redundant or invalid model change"}})
				} else {
					currentModel = change.ModelID
					send(map[string]any{"jsonrpc": "2.0", "id": frame.ID, "result": map[string]any{}})
				}
				continue
			case "session/set_config_option":
				send(map[string]any{"jsonrpc": "2.0", "id": frame.ID, "error": map[string]any{"code": -32601, "message": "no config options"}})
				continue
			}
		}
		switch frame.Method {
		case "initialize":
			send(map[string]any{
				"jsonrpc": "2.0",
				"id":      frame.ID,
				"result": map[string]any{
					"protocolVersion": 1,
					"agentInfo":       map[string]any{"name": "fake-dsh-acp", "version": "0.2.2"},
					"agentCapabilities": map[string]any{
						"mcpCapabilities":     map[string]any{"http": true},
						"sessionCapabilities": map[string]any{"close": map[string]any{}, "list": map[string]any{}, "resume": map[string]any{}},
					},
					"authMethods": []any{},
				},
			})
		case "session/new":
			if mode == "auth-required" {
				send(map[string]any{
					"jsonrpc": "2.0",
					"id":      frame.ID,
					"error":   map[string]any{"code": acpAuthRequired, "message": "Authentication required"},
				})
				continue
			}
			send(map[string]any{
				"jsonrpc": "2.0",
				"id":      frame.ID,
				"result": map[string]any{
					"sessionId":     "std-sess-1",
					"configOptions": optionsFor(),
				},
			})
			send(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"sessionId": "std-sess-1",
					"update": map[string]any{
						"sessionUpdate": "usage_update",
						"used":          100,
						"size":          1048576,
					},
				},
			})
		case "session/resume":
			send(map[string]any{
				"jsonrpc": "2.0",
				"id":      frame.ID,
				"result": map[string]any{
					"configOptions": optionsFor(),
				},
			})
		case "session/set_config_option":
			var req struct {
				ConfigID string `json:"configId"`
				Value    string `json:"value"`
			}
			_ = json.Unmarshal(frame.Params, &req)
			switch req.ConfigID {
			case "model":
				if req.Value != `["deepseek-official","deepseek-flash"]` && req.Value != `["deepseek-official","deepseek-v4-pro"]` {
					send(map[string]any{
						"jsonrpc": "2.0",
						"id":      frame.ID,
						"error":   map[string]any{"code": -32602, "message": "unknown model option: " + req.Value},
					})
					continue
				}
				currentModel = req.Value
			case "reasoning_effort":
				if !slices.Contains([]string{"off", "low", "high", "max"}, req.Value) {
					send(map[string]any{
						"jsonrpc": "2.0",
						"id":      frame.ID,
						"error":   map[string]any{"code": -32602, "message": "unknown reasoning effort: " + req.Value},
					})
					continue
				}
				currentEffort = req.Value
			default:
				send(map[string]any{
					"jsonrpc": "2.0",
					"id":      frame.ID,
					"error":   map[string]any{"code": -32602, "message": "unknown configId: " + req.Value},
				})
				continue
			}
			send(map[string]any{
				"jsonrpc": "2.0",
				"id":      frame.ID,
				"result":  map[string]any{"configOptions": optionsFor()},
			})
		case "session/prompt":
			if mode == "send-cli" {
				send(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": "std-sess-1",
						"update": map[string]any{
							"sessionUpdate": "tool_call",
							"toolCallId":    "tc-1",
							"title":         "bash",
							"kind":          "other",
							"status":        "in_progress",
							"rawInput":      map[string]any{"command": "teamhub message send --message-file -"},
						},
					},
				})
				send(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": "std-sess-1",
						"update": map[string]any{
							"sessionUpdate": "tool_call_update",
							"toolCallId":    "tc-1",
							"status":        "completed",
							"content": []map[string]any{
								{"type": "content", "content": map[string]any{"type": "text", "text": `{"message_id":"m1"}`}},
							},
						},
					},
				})
			}
			send(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"sessionId": "std-sess-1",
					"update": map[string]any{
						"sessionUpdate": "agent_message_chunk",
						"messageId":     "msg-1",
						"content":       map[string]any{"type": "text", "text": "Ack:" + currentModel + ":" + currentEffort},
					},
				},
			})
			send(map[string]any{
				"jsonrpc": "2.0",
				"id":      frame.ID,
				"result": map[string]any{
					"stopReason": "end_turn",
					"usage":      map[string]any{"inputTokens": 42, "outputTokens": 7},
				},
			})
		case "session/close":
			send(map[string]any{
				"jsonrpc": "2.0",
				"id":      frame.ID,
				"result":  map[string]any{},
			})
		}
		if recordPath != "" {
			f, err := os.OpenFile(recordPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
			if err == nil {
				_, _ = f.Write(append(line, '\n'))
				_ = f.Close()
			}
		}
	}
	return 0
}

func TestCatalogFromACPSessionParsesGroupedTuplesAndEffortAliases(t *testing.T) {
	var session acpSession
	raw := `{
		"sessionId": "s1",
		"configOptions": [
			{
				"id": "model",
				"category": "model",
				"currentValue": "[\"deepseek-official\",\"deepseek-v4-flash\"]",
				"options": [
					{
						"group": "deepseek-official",
						"name": "DeepSeek",
						"options": [
							{"value": "[\"deepseek-official\",\"deepseek-v4-flash\"]", "name": "deepseek-v4-flash"},
							{"value": "[\"deepseek-official\",\"deepseek-flash\"]", "name": "DeepSeek-V4.1-Flash"},
							{"value": "[\"deepseek-official\",\"deepseek-v4-pro\"]", "name": "DeepSeek-V4-Pro"}
						]
					},
					{
						"group": "custom-gw",
						"name": "Custom",
						"options": [
							{"value": "[\"custom-gw\",\"deepseek-v4-pro\"]", "name": "Gateway V4 Pro"}
						]
					}
				]
			},
			{
				"id": "reasoning_effort",
				"category": "thought_level",
				"currentValue": "high",
				"options": [
					{"value": "", "name": "Provider default"},
					{"value": "off", "name": "Off"},
					{"value": "low", "name": "Low"},
					{"value": "high", "name": "High"},
					{"value": "max", "name": "Max"}
				]
			}
		]
	}`
	if err := json.Unmarshal([]byte(raw), &session); err != nil {
		t.Fatal(err)
	}

	catalog := CatalogFromACPSession(session, "dsh", map[string]int{"deepseek-flash": 1048576})
	if len(catalog.Models) != 4 || !catalog.Models[0].Default || catalog.Models[1].ContextWindow != 1048576 {
		t.Fatalf("catalog = %+v", catalog.Models)
	}
	// Change the default route between discovery and execution.
	session.ConfigOptions[0].CurrentValue = `["custom-gw","deepseek-v4-pro"]`
	for i, want := range []string{`["deepseek-official","deepseek-v4-pro"]`, `["custom-gw","deepseek-v4-pro"]`} {
		option := catalog.Models[i+2]
		if _, got := acpResolveConfigMutation(session.ConfigOptions, "model", option.ID); got != want || option.ID != want {
			t.Fatalf("route %q selected %q, want %q", option.ID, got, want)
		}
	}
	if got := acpConfigValue(session.ConfigOptions, "model"); got != catalog.Models[3].ID {
		t.Fatalf("default route = %q", got)
	}
	effort := catalog.Models[0].Effort
	if effort == nil || effort.Default != "high" {
		t.Fatalf("effort = %+v, want default high", effort)
	}
	var gotEfforts []string
	for _, opt := range effort.Options {
		gotEfforts = append(gotEfforts, opt.Value)
	}
	wantEfforts := []string{"none", "low", "high", "max"}
	if !slices.Equal(gotEfforts, wantEfforts) {
		t.Fatalf("efforts = %v, want %v", gotEfforts, wantEfforts)
	}

	cfgID, wireModel := acpResolveConfigMutation(session.ConfigOptions, "model", "deepseek-v4-pro")
	if cfgID != "model" || wireModel != "" {
		t.Fatalf("resolved model = (%q, %q), want ambiguous route rejected", cfgID, wireModel)
	}
	cfgID, wireEffort := acpResolveConfigMutation(session.ConfigOptions, "thought_level", "none")
	if cfgID != "reasoning_effort" || wireEffort != "off" {
		t.Fatalf("resolved effort = (%q, %q), want (reasoning_effort, off)", cfgID, wireEffort)
	}
}

func TestProbeACPCatalogAndUnifiedStandardDialectLifecycle(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	t.Run("probe_auth_required", func(t *testing.T) {
		inv := profileInvocation(exe, nil, map[string]string{stdACPFakeEnv: "auth-required"})
		probe, err := ProbeACPCatalog(t.Context(), inv, ACPProbeOptions{
			ProviderID:  "dsh",
			DisplayName: "DeepSeek Harness",
			Args:        []string{"--profile", "acp"},
			TempBase:    t.TempDir(),
		})
		if err != nil {
			t.Fatal(err)
		}
		if !probe.AuthenticationRequired || len(probe.Models.Models) != 0 {
			t.Fatalf("probe = %+v, want AuthenticationRequired", probe)
		}
	})

	t.Run("probe_catalog_and_close_session", func(t *testing.T) {
		recordFile := filepath.Join(t.TempDir(), "probe.jsonl")
		inv := profileInvocation(exe, nil, map[string]string{
			stdACPFakeEnv:       "ready",
			stdACPFakeRecordEnv: recordFile,
		})
		probe, err := ProbeACPCatalog(t.Context(), inv, ACPProbeOptions{
			ProviderID:  "dsh",
			DisplayName: "DeepSeek Harness",
			Args:        []string{"--profile", "acp"},
			TempBase:    t.TempDir(),
		})
		if err != nil {
			t.Fatal(err)
		}
		if probe.AuthenticationRequired || len(probe.Models.Models) != 2 {
			t.Fatalf("probe = %+v, want 2 models", probe)
		}
		if probe.Models.Models[0].ContextWindow != 1048576 {
			t.Fatalf("context window = %d, want 1048576", probe.Models.Models[0].ContextWindow)
		}
		recorded, _ := os.ReadFile(recordFile)
		if !strings.Contains(string(recorded), `"session/close"`) {
			t.Fatalf("probe did not close temporary session: %s", recorded)
		}
	})

	t.Run("resident_reuse_and_tuple_selection", func(t *testing.T) {
		table := newResidentTable[*acpProcess]("acp-test")
		withResidentCap(t, table, DefaultResidentCap)
		t.Cleanup(func() {
			_, _ = table.invalidateAll("test_cleanup", nil)
		})

		dialect := &acpDialect{
			ID:          "dsh",
			DisplayName: "DeepSeek Harness",
			Residents:   table,
			ResolveProgram: func(p Profile) (string, error) {
				return p.Program, nil
			},
			PrepareLaunch: func(_ RunSpec, _ Profile) ([]string, *AntigravityHookEndpoint, string, string, string, error) {
				return []string{"--profile", "acp"}, nil, "", "", "", nil
			},
			FormatPrompt: acpBuildSystemInstructionsPrompt,
		}

		workDir := t.TempDir()
		recordFile := filepath.Join(t.TempDir(), "run.jsonl")
		pidFile := filepath.Join(t.TempDir(), "pid.txt")
		profile := Profile{
			Program:    exe,
			ContextKey: "ctx-std-acp",
			AgentID:    "agent-1",
			Env: map[string]string{
				stdACPFakeEnv:       "send-cli",
				stdACPFakeRecordEnv: recordFile,
				stdACPFakePIDEnv:    pidFile,
			},
		}
		rt := newACPRuntime(profile, dialect)

		run1, err := rt.Start(t.Context(), "Hello Room", RunSpec{
			Dir:          workDir,
			Model:        "deepseek-v4-pro",
			Effort:       "none",
			SystemPrompt: "Use teamhub message send.",
		})
		if err != nil {
			t.Fatal(err)
		}
		_, out1 := drainAgy(t, run1)
		if out1.Status != statusCompleted || out1.SessionID != "std-sess-1" {
			t.Fatalf("turn1 outcome = %+v", out1)
		}
		if out1.Output != `Ack:["deepseek-official","deepseek-v4-pro"]:off` {
			t.Fatalf("turn1 output = %q", out1.Output)
		}
		pid1Bytes, _ := os.ReadFile(pidFile)

		// Second turn on the parked resident switches back to deepseek-flash
		// and omits duplicate <system_instructions> injection.
		run2, err := rt.Start(t.Context(), "Follow up", RunSpec{
			Dir:          workDir,
			ResumeID:     out1.SessionID,
			Model:        "deepseek-flash",
			Effort:       "max",
			SystemPrompt: "Use teamhub message send.",
		})
		if err != nil {
			t.Fatal(err)
		}
		_, out2 := drainAgy(t, run2)
		if out2.Status != statusCompleted || out2.Output != `Ack:["deepseek-official","deepseek-flash"]:max` {
			t.Fatalf("turn2 outcome = %+v", out2)
		}
		pid2Bytes, _ := os.ReadFile(pidFile)
		if string(pid1Bytes) != string(pid2Bytes) {
			t.Fatalf("expected resident PID reuse: pid1=%q pid2=%q", pid1Bytes, pid2Bytes)
		}

		recorded, _ := os.ReadFile(recordFile)
		if strings.Count(string(recorded), "<system_instructions>") != 1 {
			t.Fatalf("expected <system_instructions> only on initial prompt, got:\n%s", recorded)
		}
	})
}

func TestExternalACPResumeUsesCurrentPluginIndex(t *testing.T) {
	for _, index := range []string{"<plugin_skills>new/notes/SKILL.md</plugin_skills>", ""} {
		runtime := newExternalACPRuntime(Profile{PluginSkillPrompt: index}).(*acpRuntime)
		spec := RunSpec{SystemPrompt: "full instructions", MCPServers: json.RawMessage(`{"mcpServers":{"notes":{"url":"http://localhost/private","headers":{"Authorization":"private"}}}}`)}
		formatted := runtime.dialect.FormatPrompt("next", spec, true)
		if !strings.Contains(formatted, `["notes"]`) || strings.Contains(formatted, "private") {
			t.Fatalf("unexpected server index: %q", formatted)
		}
		if cleared := runtime.dialect.FormatPrompt("next", RunSpec{}, true); !strings.Contains(cleared, "[]") {
			t.Fatalf("missing revocation: %q", cleared)
		}
		if strings.Contains(formatted, "full instructions") || !strings.Contains(formatted, "<plugin_skills>") || !strings.Contains(formatted, index) || !strings.Contains(formatted, "next") {
			t.Fatalf("incorrect resumed prompt: %q", formatted)
		}
	}
}

func TestACPModelListRunsCurrentAndSwitchesOnResume(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	env := map[string]string{stdACPFakeEnv: "models"}
	probe, err := ProbeACPCatalog(t.Context(), profileInvocation(exe, nil, env), ACPProbeOptions{ProviderID: "generic", DisplayName: "Generic", Args: []string{"acp"}, TempBase: t.TempDir()})
	if err != nil || len(probe.Models.Models) != 2 || !probe.Models.Models[0].Default {
		t.Fatal(probe, err)
	}
	dir := t.TempDir()
	rt := newExternalACPRuntime(Profile{Program: exe, PluginID: "generic", PluginArgs: []string{"acp"}, ContextKey: dir, AgentID: "agent-1", Env: env})
	t.Cleanup(func() { _ = StopParkedExternalACPResidents("generic", "test_cleanup") })
	var resume string
	for _, idx := range []int{0, 1, 0} {
		id := probe.Models.Models[idx].ID
		run, err := rt.Start(t.Context(), "hello", RunSpec{Dir: dir, Model: id, ResumeID: resume})
		if err != nil {
			t.Fatal(err)
		}
		_, out := drainAgy(t, run)
		if out.Status != statusCompleted || out.Output != "Ack:"+id+":high" {
			t.Fatalf("model %s: %+v", id, out)
		}
		resume = out.SessionID
	}
}
