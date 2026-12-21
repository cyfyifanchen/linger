package localmodels

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestRuntimeCacheControlsManagedWarmupAndResume(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		w.WriteHeader(http.StatusNotFound)
	}))
	defer server.Close()
	fake := newFakeTool(t)
	lib := newLibrary(t, fake, &recorder{}, time.Second)
	started := make(chan PrefixWarmupTarget, 8)
	lib.warmupPrefix = func(_ context.Context, target PrefixWarmupTarget) (bool, error) {
		started <- target
		return true, nil
	}
	row := model(testModel, "loaded")
	row["engine"] = "polystrata"
	row["concurrency"] = 1
	row["endpoint"] = map[string]any{"base_url": server.URL + "/v1", "gateway_model": "Qwen3-4B-Q4_K_M"}
	row["pi_spec"] = map[string]any{
		"base_url": server.URL + "/v1", "api": "openai-completions",
		"provider": "localmodels-lib-qwen3-4b-q4-k-m", "model": "Qwen3-4B-Q4_K_M",
		"pi_model": testPiModel, "efforts": []string{"low", "medium"},
	}
	family := "splash"
	refresh := func(id, mode, protocol string) *PiModelInstance {
		t.Helper()
		runtime := servingFixture(row)
		if mode == "explicit" {
			withWarmup(row)["schema"] = protocol
			runtime = row["runtime"].(map[string]any)
		}
		runtime["engine_family"] = family
		runtime["json_schema"] = false
		row["instance_id"] = id
		fake.write("status.json", status(row))
		snapshot := lib.Refresh(t.Context())
		if got := modelState(snapshot, testModel); got == nil || got.State != "loaded" {
			t.Fatalf("unexpected load state: %+v", got)
		}
		waitFor(t, "background prefill to finish", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return len(lib.prefixWarmups) == 0
		})
		instance := lib.LoadedPiModel(testPiModel)
		if instance == nil {
			t.Fatal("no loaded Pi model")
		}
		return instance
	}
	initial := refresh(testLoadID, "automatic", "")
	if got := lib.ResolvePiModel(testPiModel).Engine; got != "splash" {
		t.Fatalf("expected Kit family, got %s", got)
	}
	row["engine"] = "llama.cpp"
	refresh(testLoadID, "unknown", "")
	if lib.ResolvePiModel(testPiModel).SupportsNativeJSONSchema(false) {
		t.Fatal("legacy llama.cpp default overrode the active Kit family")
	}
	refresh(testLoadID, "none", "")
	refresh(testLoadID, "explicit", "localmodels.prefix-warmup/v2")
	if len(started) != 0 {
		t.Fatal("unexpected warmup for an automatic, disabled or unrecognized protocol")
	}
	row["engine"] = "future"
	family = "polystrata"
	refresh(testLoadID, "explicit", "localmodels.prefix-warmup/v1")
	lib.toolHandle.Swap(&fake.tool)
	if refresh(testLoadID, "explicit", "localmodels.prefix-warmup/v1") != initial {
		t.Fatal("swapping the Kit changed the identity of a still-running model")
	}
	if len(started) != 1 {
		t.Fatalf("expected one plan execution, got %d", len(started))
	}
	first := <-started
	if first.Plan == nil || len(first.Plan.Steps) != 2 || first.Plan.Steps[0].Effort != "low" || first.Plan.Steps[1].Effort != "medium" || first.EngineFamily != "polystrata" {
		t.Fatalf("unexpected plan %+v", first.Plan)
	}
	next := refresh(strings.Repeat("d", 32), "explicit", "localmodels.prefix-warmup/v1")
	if next == initial || len(started) != 1 {
		t.Fatal("a new load at the same endpoint must refresh pins and invalidate warm sessions")
	}
	<-started
	refresh(strings.Repeat("e", 32), "unknown", "")
	if len(started) != 0 {
		t.Fatal("missing plan must not trigger speculative warmup")
	}
	if requests.Load() != 0 {
		t.Fatalf("unexpected status or props requests: %d", requests.Load())
	}
}

func TestWarmupPlanValidation(t *testing.T) {
	decode := func(steps ...map[string]any) *PrefixWarmupPlan {
		t.Helper()
		raw, err := json.Marshal(map[string]any{"schema": "localmodels.prefix-warmup/v1", "steps": steps})
		if err != nil {
			t.Fatal(err)
		}
		return decodeWarmup(raw)
	}
	normal := warmupFixture("low", "normal")
	missing := warmupFixture("", "normal")
	delete(missing, "effort")
	null := warmupFixture("", "normal")
	null["effort"] = nil
	missingHeaders := warmupFixture("", "normal")
	delete(missingHeaders["request"].(map[string]any), "headers")
	for _, steps := range [][]map[string]any{
		nil, {missing}, {null}, {missingHeaders}, {warmupFixture("bad", "normal")}, {warmupFixture("low", "idle")},
		{normal, warmupFixture("low", "idle")}, {normal, warmupFixture("high", "normal")},
		{normal, warmupFixture("high", "idle"), warmupFixture("high", "idle")},
	} {
		if decode(steps...) != nil {
			t.Fatalf("accepted invalid steps %v", steps)
		}
	}
	for _, field := range []string{"messages", "tools", "model", "stream", "__proto__", "base_url"} {
		step := warmupFixture("", "normal")
		step["request"].(map[string]any)["extra_body"] = map[string]any{field: map[string]string{"name": "${prefix_id}", "mark": "${prefix_anchor}"}}
		if decode(step) != nil {
			t.Fatalf("accepted protected field %s", field)
		}
	}
	for _, header := range []string{"Authorization", "Cookie", "Host", "X-Api-Key", "X-Test-Warmup\r\nHost"} {
		step := warmupFixture("", "normal")
		step["request"].(map[string]any)["headers"] = map[string]string{header: "1"}
		if decode(step) != nil {
			t.Fatalf("accepted header %q", header)
		}
	}
	plan := decode(warmupFixture("", "normal"))
	if plan == nil {
		t.Fatal("rejected default effort")
	}
	bound := plan.Steps[0].Bind("a", `mark " ${prefix_id}`)
	if bound.ExtraBody["fixture_cache_control"]["boundary"] != `mark " ${prefix_id}` || plan.Steps[0].Bind("b", "mark").ExtraBody["fixture_cache_control"]["id"] != "b" {
		t.Fatal("prefix substitution leaked between requests")
	}
	if decodeWarmup([]byte(`{"protocol":"legacy","ram_effort":"low","disk_efforts":[]}`)) != nil {
		t.Fatal("legacy summary cannot authorize execution")
	}
}

func TestProgressDescriptorValidation(t *testing.T) {
	for _, raw := range []string{`{"header":"Authorization","value":"1","event":"test_progress"}`, `{"header":"X-My-Progress","value":"token","event":"test_progress"}`, `{"header":"X-My-Progress","value":"1","event":"choices"}`} {
		if decodeProgress([]byte(raw)) != "" {
			t.Fatalf("accepted %s", raw)
		}
	}
	if decodeProgress([]byte(`{"header":"X-My-Progress","value":"1","event":"test_progress"}`)) == "" {
		t.Fatal("missing progress")
	}
}
