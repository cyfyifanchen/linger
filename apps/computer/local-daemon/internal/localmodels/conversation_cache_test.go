package localmodels

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitfixture"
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

func observeCacheModel(lib *Library, id string) *PiModelInstance {
	selector := localPiProviderPrefix + id + "/model"
	lib.mu.Lock()
	lib.observePiModelLocked(id, selector, "http://127.0.0.1:18101/v1")
	lib.mu.Unlock()
	return lib.LoadedPiModel(selector)
}

func TestCacheReaderLifecycle(t *testing.T) {
	fake := newFakeTool(t)
	fake.tool.Python = kitfixture.Python(t)
	module := filepath.Join(fake.tool.ModuleDirectory, "localmodels")
	if err := os.MkdirAll(module, 0o700); err != nil {
		t.Fatal(err)
	}
	code := `import json, os, sys, time
open(os.path.join(os.environ["LOCALMODELS_STATE"], "reader-ready"), "w").close()
for line in sys.stdin:
    model = line.strip()
    if model == "exit":
        sys.exit(1)
    if model == "hang":
        time.sleep(5)
    if model == "large":
        print(" " * 4097, flush=True)
    print(json.dumps({"schema":"localmodels.conversation-cache/v1",
        "model_id": "other" if model == "mismatch" else model, "present":model=="hit"}), flush=True)
`
	for name, body := range map[string]string{"__init__.py": "", "library_cache_reader.py": code} {
		if err := os.WriteFile(filepath.Join(module, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	lib := New(Options{Tool: &fake.tool, IdleUnloadTTL: -1, Environment: map[string]string{"PATH": os.Getenv("PATH")}})
	t.Cleanup(lib.Close)
	instances := make(map[string]*PiModelInstance)
	unloaded := make(map[string]struct{})
	for _, id := range []string{"hit", "miss", "mismatch", "exit", "large", "hang"} {
		instances[id] = observeCacheModel(lib, id)
		unloaded[id] = struct{}{}
	}
	lookup := func(id string, known bool) {
		t.Helper()
		got, ok := lib.HasConversationCache(t.Context(), instances[id])
		if ok != known || got != (id == "hit" && known) {
			t.Errorf("%s: present=%t known=%t", id, got, ok)
		}
	}
	lib.mu.Lock()
	lib.syncCacheReaderLocked()
	lib.mu.Unlock()
	lib.wg.Wait()
	first := lib.cacheReader
	if first == nil {
		t.Fatal("model discovery did not start the reader")
	}
	// Discovery starts Python asynchronously. Exercise the warm pipe without
	// charging interpreter startup to every concurrent lookup on slow hosts.
	waitFor(t, "cache reader startup", func() bool {
		_, err := os.Stat(filepath.Join(fake.state, "reader-ready"))
		return err == nil
	})
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() { lookup("hit", true) })
		wg.Go(func() { lookup("miss", true) })
	}
	wg.Wait()
	if first != lib.cacheReader {
		t.Fatal("concurrent lookups did not share the reader")
	}
	lib.toolHandle.Swap(&fake.tool)
	lookup("miss", true)
	select {
	case <-first.done:
	default:
		t.Fatal("Kit replacement retained the old process")
	}
	for _, id := range []string{"mismatch", "exit", "large", "hang"} {
		lookup(id, false)
		lookup("hit", true)
	}
	lib.cacheGate <- struct{}{}
	lib.markModelsUnloaded(unloaded)
	<-lib.cacheGate
	lib.wg.Wait()
	if lib.cacheReader != nil {
		t.Fatal("idle library kept the reader")
	}
	lookup("hit", false)
	if lib.cacheReader != nil {
		t.Fatal("retired load started another reader")
	}
	next := observeCacheModel(lib, "hit")
	lookup("hit", false)
	instances["hit"] = next
	lookup("hit", true)
	reader := lib.cacheReader
	lib.resetStateAfterStop(fake.state)
	lib.wg.Wait()
	select {
	case <-reader.done:
	default:
		t.Fatal("stop retained the cache reader")
	}
	lib.Close()
	lookup("miss", false)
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
	row := model(testModel, "loaded")
	servingFixture(row)
	fake.write("status.json", status(row))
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
	instance := observeCacheModel(lib, testModel)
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

	// Retire the model while an otherwise valid reply is pending.
	fake.write("hold", true)
	fake.script("conversation-cache", fakeScript{Lines: []fakeLine{{Line: json.RawMessage(hit), WaitFile: "hold"}}})
	result := make(chan bool, 1)
	go func() {
		_, known := lib.HasConversationCache(t.Context(), instance)
		result <- known
	}()
	waitFor(t, "pending cache lookup", func() bool { return len(recordedCalls(fake)) > before })
	lib.markModelsUnloaded(map[string]struct{}{testModel: {}})
	observeCacheModel(lib, testModel)
	if err := os.Remove(filepath.Join(fake.state, "hold")); err != nil {
		t.Fatal(err)
	}
	if <-result {
		t.Fatal("accepted reply after model reload")
	}
}
