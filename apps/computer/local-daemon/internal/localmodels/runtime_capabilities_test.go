package localmodels

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitfixture"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
)

const testLoadID = "1234567890abcdef1234567890abcdef"

func servingFixture(row map[string]any) map[string]any {
	row["instance_id"] = testLoadID
	if row["pi_spec"] == nil {
		row["pi_spec"] = map[string]any{
			"pi_model": row["pi_model"], "base_url": row["endpoint"].(map[string]any)["base_url"],
			"api": "openai-completions", "provider": "localmodels-lib-qwen3-4b-q4-k-m", "model": "Qwen3-4B-Q4_K_M", "efforts": []string{"low", "medium", "high"},
		}
	}
	runtime := map[string]any{"schema": "localmodels.serving/v1", "engine_family": "polystrata", "thinking_control": "qwen_chat_template", "json_schema": true, "streaming_json_schema": false}
	row["runtime"] = runtime
	return runtime
}

func warmupFixture(effort, priority string) map[string]any {
	return map[string]any{"effort": effort, "priority": priority, "request": map[string]any{
		"headers":    map[string]string{"X-Fixture-Warmup": "true"},
		"extra_body": map[string]any{"fixture_cache_control": map[string]any{"id": "${prefix_id}", "boundary": "${prefix_anchor}", "preload": true}},
	}}
}

func withWarmup(row map[string]any) map[string]any {
	plan := map[string]any{"schema": "localmodels.prefix-warmup/v1", "steps": []map[string]any{warmupFixture("low", "normal"), warmupFixture("medium", "idle")}}
	servingFixture(row)["warmup"] = plan
	return plan
}

func TestRuntimeInferenceRefreshAndReload(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { requests.Add(1); w.WriteHeader(http.StatusNotFound) }))
	defer server.Close()
	fake := newFakeTool(t)
	lib := newLibrary(t, fake, &recorder{}, time.Second)
	row := model(testModel, "loaded")
	row["endpoint"] = map[string]any{"base_url": server.URL + "/v1", "gateway_model": "qwen"}
	row["concurrency"] = 3
	row["engine"] = "llama.cpp"
	runtime := servingFixture(row)
	runtime["pi_adapter"] = testPiAdapter([]string{"low", "medium", "high"}, piThinkingControlQwenChatTemplate)
	runtime["prefill_progress"] = map[string]string{"header": "X-Fixture-Progress", "value": "1", "event": "fixture_progress"}
	refresh := func() { fake.write("status.json", status(row)); lib.Refresh(t.Context()) }
	refresh()
	if !lib.ResolvePiModel(testPiModel).SupportsNativeJSONSchema(false) || lib.ResolvePiModel(testPiModel).SupportsNativeJSONSchema(true) || lib.ResolvePiModel(testPiModel).Engine != "polystrata" {
		t.Fatal("Kit facts ignored")
	}
	if lib.ResolvePiModel(testPiModel).PrefillProgress == "" {
		t.Fatal("missing progress descriptor")
	}
	lib.mu.Lock()
	adapter := lib.specs[0].Adapter
	lib.mu.Unlock()
	if adapter == nil || adapter.Compat.ThinkingFormat != "qwen-chat-template" {
		t.Fatalf("missing adapter %+v", adapter)
	}
	row["instance_id"] = strings.Repeat("a", 32)
	runtime["streaming_json_schema"] = true
	runtime["engine_family"] = "llama.cpp"
	runtime["thinking_control"] = "none"
	delete(runtime, "pi_adapter")
	delete(runtime, "prefill_progress")
	refresh()
	if specs := lib.Specs(); len(specs) != 1 || specs[0].Adapter != nil {
		t.Fatal("legacy thinking_control reactivated an adapter")
	}
	if lib.ResolvePiModel(testPiModel).PrefillProgress != "" {
		t.Fatal("stale progress descriptor")
	}
	if !lib.ResolvePiModel(testPiModel).SupportsNativeJSONSchema(true) || lib.ResolvePiModel(testPiModel).Engine != "llama.cpp" {
		t.Fatal("stale capabilities")
	}
	for _, invalid := range []any{nil, map[string]any{"schema": "localmodels.serving/v2", "engine_family": "polystrata"}, false} {
		row["runtime"] = invalid
		refresh()
		if lib.ResolvePiModel(testPiModel).Engine != "" || lib.ResolvePiModel(testPiModel).SupportsNativeJSONSchema(false) {
			t.Fatal("guessed facts")
		}
	}
	row["runtime"] = runtime
	row["pi_spec"].(map[string]any)["base_url"] = "http://127.0.0.1:1/v1"
	refresh()
	if lib.ResolvePiModel(testPiModel).Engine != "" || requests.Load() != 0 {
		t.Fatal("unverified endpoint or daemon capability request")
	}
}

func TestKitAdapterDiskSnapshot(t *testing.T) {
	dir := t.TempDir()
	adapter := testPiAdapter([]string{"none", "low"}, piThinkingControlQwenChatTemplate)
	adapter.UIBudgetField = "fixture_budget"
	indexBytes := []byte("current index")
	raw, err := json.Marshal(map[string]any{
		"schema": "localmodels.runtime-capabilities/v1", "updated_at": "stamp", "tool_version": "v", "index_sha256": runtimeIndexDigest(indexBytes),
		"models": map[string]any{"model": map[string]any{"pi_adapter": adapter}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "runtime-capabilities.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	recs := []diskModelRecord{{ID: "model", State: "loaded", PiSpec: &DirectPiModelSpec{Efforts: []string{"none", "low"}}}}
	index := rawRuntimeIndex{ToolVersion: "v", UpdatedAt: "stale"}
	applyDiskCapabilities(dir, index, recs, indexBytes)
	if recs[0].PiSpec.Adapter != nil {
		t.Fatal("accepted stale snapshot")
	}
	index.UpdatedAt = "stamp"
	applyDiskCapabilities(dir, index, recs, []byte("another index in the same second"))
	if recs[0].PiSpec.Adapter != nil {
		t.Fatal("accepted mismatched snapshot with identical timestamp")
	}
	applyDiskCapabilities(dir, index, recs, indexBytes)
	got := recs[0].PiSpec.Adapter
	if got == nil || !got.CanDisable || got.UIBudgetField != "fixture_budget" || !samePiModelCompat(got.Compat, adapter.Compat) || !thinkingLevelMapsEqual(got.Levels, adapter.Levels) {
		t.Fatalf("unexpected adapter %+v", got)
	}
}

func TestKitSwapChangesOnlyManagedCapabilities(t *testing.T) {
	previous := kitpolicy.Snapshot()
	t.Cleanup(previous.Activate)
	python, module := kitfixture.Paths(t)
	candidate, err := kitpolicy.Prepare(t.Context(), python, module)
	if err != nil {
		t.Fatal(err)
	}
	const family = "testnewfamily"
	candidate.Policy.EngineNames[family] = family

	state := t.TempDir()
	raw := []byte(`{"schema":"localmodels.byok-credentials/v2","base_url":"https://example.com","path":"/v1","endpoint":"/responses","protocol":"openai-responses","model_id":"demo","engine":"testnewfamily","context_window":8192}`)
	if err := os.WriteFile(filepath.Join(state, byokCredentialsFileName), raw, 0600); err != nil {
		t.Fatal(err)
	}
	checkEngine := func(want string) {
		t.Helper()
		creds, err := LoadByokCredentials(state)
		if err != nil || creds == nil {
			t.Fatalf("load credentials: %v", err)
		}
		if creds.PiCapabilities().Engine != want {
			t.Fatalf("cached engine = %q, want %q", creds.PiCapabilities().Engine, want)
		}
	}
	checkEngine("")
	fake := newFakeTool(t)
	lib := newLibrary(t, fake, &recorder{}, time.Second)
	row := model(testModel, "loaded")
	servingFixture(row)["engine_family"] = family
	_, gen := lib.stopState()
	verify := func() {
		if kitpolicy.Current() != previous.Policy {
			t.Fatal("published before status verification")
		}
		candidate.Activate()
	}
	refresh := func() error {
		return lib.refreshForKitSwap(t.Context(), t.Context(), &fake.tool, candidate.Policy, false, 0, gen, verify)
	}
	fake.write("status.json", map[string]any{"schema": "invalid"})
	if err := refresh(); err == nil || kitpolicy.Current() != previous.Policy {
		t.Fatal("invalid status must leave the previous policy active")
	}
	fake.write("status.json", status(row))
	if err := refresh(); err != nil {
		t.Fatal(err)
	}
	if got := lib.ResolvePiModel(testPiModel).Engine; got != family {
		t.Fatalf("first snapshot engine = %q", got)
	}
	checkEngine("")
	previous.Activate()
	checkEngine("")
}

func TestLoadedModelRuntimeUpgrade(t *testing.T) {
	data, err := os.ReadFile("testdata/model-runtime-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	fake := newFakeTool(t)
	lib := newLibrary(t, fake, &recorder{}, time.Second)
	row := model(testModel, "loaded")
	row["endpoint"] = map[string]any{"base_url": "http://127.0.0.1:18881/v1", "gateway_model": "qwen"}
	row["concurrency"] = 4
	servingFixture(row)
	refresh := func() PiModelBinding {
		fake.write("status.json", status(row))
		lib.Refresh(t.Context())
		return lib.ResolvePiModel(testPiModel)
	}
	old := refresh()
	if old.Concurrency != 4 || old.StreamingSchema {
		t.Fatal("older Kit serving contract lost")
	}
	row["model_runtime"] = json.RawMessage(data)
	got := refresh()
	if got.ContextWindow != 32768 || got.RunContextWindow(262144) != 32768 || got.Concurrency != 2 || !got.StreamingSchema {
		t.Fatalf("runtime not applied: %+v", got)
	}
	spec := row["pi_spec"].(map[string]any)
	for _, protocol := range []string{"openai-responses", "anthropic-messages"} {
		spec["api"] = protocol
		row["model_runtime"] = json.RawMessage(strings.Replace(string(data), "openai-chat", protocol, 1))
		if got := refresh(); got.ContextWindow != 32768 || got.Concurrency != 2 {
			t.Fatalf("matching %s runtime was ignored: %+v", protocol, got)
		}
	}
	spec["api"] = "openai-completions"
	for _, bad := range []string{
		strings.Replace(string(data), testLoadID, strings.Repeat("a", 32), 1),
		strings.Replace(string(data), "model-runtime/v1", "model-runtime/v9", 1),
		strings.Replace(string(data), "openai-chat", "openai-responses", 1),
		strings.Replace(string(data), "openai-chat", "unknown", 1),
		strings.Replace(string(data), testModel, "another", 1),
		strings.Replace(string(data), "32768", "-1", 1),
		strings.Replace(string(data), "room_warmup", "unrecognized", 1),
		strings.Replace(string(data), "effective_concurrency\": 2", "effective_concurrency\": 0", 1),
	} {
		row["model_runtime"] = json.RawMessage(bad)
		if got := refresh(); got.Concurrency != old.Concurrency || got.ContextWindow != old.ContextWindow || got.StreamingSchema {
			t.Fatalf("invalid projection replaced current serving data: %+v", got)
		}
	}
	row["model_runtime"] = json.RawMessage(strings.Replace(string(data), `"conversation_cache": true`, `"conversation_cache": false`, 1))
	refresh()
	if lib.LoadedPiModel(testPiModel) != nil {
		t.Fatal("cache lookup was enabled against a disabled runtime")
	}
	delete(row, "model_runtime")
	refresh()
	if lib.LoadedPiModel(testPiModel) == nil {
		t.Fatal("a legacy load lost its cache reader")
	}
}
