package localmodels

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLoadedPiModelInstance(t *testing.T) {
	fake := newFakeTool(t)
	library := newEnsureLibrary(t, fake, 0)
	direct := NormalizeLocalPiModel(testPiModel)
	reload := func(state, url string) *PiModelInstance {
		t.Helper()
		row := model(testModel, state)
		if url != "" {
			row["endpoint"] = map[string]any{"base_url": url}
		}
		fake.write("status.json", status(row))
		library.Refresh(t.Context())
		return library.LoadedPiModel(direct)
	}
	if got := library.LoadedPiModel(direct); got != nil {
		t.Fatal("unknown selector matched")
	}
	original := reload("loaded", "")
	if original == nil || library.LoadedPiModel(testPiModel) != original || reload("loaded", "") != original {
		t.Fatal("a status refresh or legacy selector changed load identity")
	}
	for _, name := range []string{"localmodels-lib-unowned/model", "localmodels-byok/model", "cloud/model", ""} {
		if library.LoadedPiModel(name) != nil {
			t.Fatalf("unowned selector %q matched", name)
		}
	}
	if reload("idle", "") != nil {
		t.Fatal("idle model matched")
	}
	reloaded := reload("loaded", "")
	if reloaded == nil || reloaded == original {
		t.Fatal("reload at the same endpoint reused load identity")
	}
	moved := reload("loaded", "http://127.0.0.1:18101/v1")
	if moved == nil || moved == reloaded {
		t.Fatal("changed endpoint reused load identity")
	}
	library.markModelsUnloaded(map[string]struct{}{testModel: {}})
	if library.LoadedPiModel(direct) != nil {
		t.Fatal("unload retained instance")
	}
}

func TestLoadedPiModelInstanceFromRuntimeIndex(t *testing.T) {
	fake := newFakeTool(t)
	library := newEnsureLibrary(t, fake, 0)
	library.backgroundRefresh = func() {}
	deploy := filepath.Join(t.TempDir(), "deployments", "model-18100")
	key := filepath.Join(deploy, "api-key")
	if err := os.MkdirAll(deploy, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(key, []byte("test-key"), 0o600); err != nil {
		t.Fatal(err)
	}
	writeRuntimeIndex(t, fake.state, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{map[string]any{
			"id": testModel, "state": "loaded", "pi_model": NormalizeLocalPiModel(testPiModel),
			"base_url": "http://127.0.0.1:18100/v1", "api_key_file": key,
		}},
	})
	if err := library.EnsureLoaded(t.Context(), testPiModel); err != nil {
		t.Fatal(err)
	}
	instance := library.LoadedPiModel(testPiModel)
	if instance == nil || len(recordedCalls(fake)) != 0 {
		t.Fatal("disk fast path did not establish load identity")
	}
	fake.write("status.json", status(model(testModel, "loaded")))
	library.Refresh(t.Context())
	if library.LoadedPiModel(testPiModel) != instance {
		t.Fatal("refresh after disk fast path changed load identity")
	}
}

func TestConversationCacheKitLookup(t *testing.T) {
	fake := newFakeTool(t)
	lib := newLibrary(t, fake, &recorder{}, 0)
	// The race detector normally sleeps for a second at process exit.
	lib.environment["GORACE"] = "atexit_sleep_ms=0"
	instance := &PiModelInstance{id: testModel}
	look := func(wantPresent, wantKnown bool) {
		t.Helper()
		present, known := lib.HasConversationCache(t.Context(), instance)
		if present != wantPresent || known != wantKnown {
			t.Fatalf("cache lookup = (%v, %v), want (%v, %v)", present, known, wantPresent, wantKnown)
		}
	}
	reply := func(doc string, code int) {
		fake.script("conversation-cache", fakeScript{Lines: []fakeLine{{Line: json.RawMessage(doc)}}, Exit: code})
	}
	const hit = `{"schema":"localmodels.conversation-cache/v1","model_id":"` + testModel + `","present":true,"future":1}`
	reply(hit, 0)
	look(true, true)
	calls := recordedCalls(fake)
	want := "conversation-cache " + testModel + " --base-dir " + fake.tool.BaseDirectory + " --json|"
	if len(calls) != 1 || !strings.HasPrefix(calls[0], want) {
		t.Fatalf("unexpected lookup: %v", calls)
	}

	// The Kit can create or evict images without a status refresh.
	miss := strings.Replace(hit, "true", "false", 1)
	reply(miss, 0)
	look(false, true)
	reply(hit, 0)
	look(true, true)
	for _, doc := range []string{
		strings.Replace(miss, testModel, "other", 1),
		strings.Replace(miss, "/v1", "/v2", 1),
		strings.Replace(miss, "false", "null", 1),
		strings.Replace(miss, "false", `"false"`, 1),
		strings.Replace(miss, "future", strings.Repeat("k", 4096), 1),
		`{}`,
	} {
		reply(doc, 0)
		look(false, false)
	}
	for _, code := range []int{1, 2} {
		reply(miss, code)
		look(false, false)
	}
	fake.script("conversation-cache", fakeScript{Lines: []fakeLine{{Line: json.RawMessage(miss), DelayMS: 1200}}})
	look(false, false)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	before := len(recordedCalls(fake))
	if _, known := lib.HasConversationCache(ctx, instance); known || len(recordedCalls(fake)) != before {
		t.Fatal("cancelled lookup returned evidence or invoked the Kit")
	}
}
