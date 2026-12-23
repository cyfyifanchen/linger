package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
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
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestSupervisedChatKeepsAgentAlias(t *testing.T) {
	state := t.TempDir()
	token := strings.Repeat("k", 43)
	client, err := NewKitClient("http://127.0.0.1:40123", token)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	client.done = done
	defer client.Close()
	selector := NormalizeLocalPiModel(testPiModel)
	provider, alias, _ := strings.Cut(selector, "/")
	spec := DirectPiModelSpec{Provider: provider, Model: alias, PiModel: selector, API: "openai-completions", BaseURL: "http://127.0.0.1:41000/v1", libraryID: testModel}
	specs := []DirectPiModelSpec{spec}
	if err := client.bindChat(specs); err != nil || specs[0].piEndpoint().BaseURL != spec.BaseURL {
		t.Fatal("control-only Kit changed the original profile")
	}
	client.chat = true
	if client.bindChat(specs) == nil {
		t.Fatal("accepted an unfenced supervised alias")
	}
	specs[0].runtime.instanceID = testLoadID
	if err := client.bindChat(specs); err != nil {
		t.Fatal(err)
	}
	if _, active, err := SyncLocalPiProfile(state, specs, ""); err != nil || active != selector {
		t.Fatalf("selector changed: %q %v", active, err)
	}
	entry := readManagedPiModels(ManagedPiDir(state))[provider]
	if entry.BaseURL != client.origin+"/v1" || entry.APIKey != token || entry.Headers[kitModelHeader] != testModel || entry.Headers[kitInstanceHeader] != testLoadID || findExistingPiModel(entry, alias) == nil || specs[0].BaseURL != spec.BaseURL {
		t.Fatal("Kit credentials, alias or deployment identity lost")
	}
	close(done)
	if !specs[0].kitExited() {
		t.Fatal("stale supervised endpoint still trusted")
	}
}

func TestOneShotLeavesSupervisedCredentialsToDaemon(t *testing.T) {
	fake := newFakeTool(t)
	module := filepath.Join(fake.tool.ModuleDirectory, "localmodels")
	if err := os.MkdirAll(module, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(module, "model_server.py"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	row := model(testModel, "loaded")
	servingFixture(row)
	fake.write("status.json", status(row))
	source := NewModelSource(ModelSourceOptions{StateDirectory: fake.tool.StateDirectory, Tool: &fake.tool, OneShot: true, Environment: map[string]string{"LOCALMODELS_FAKE_TOOL": "1"}, JobDirectory: t.TempDir()})
	defer source.Close()
	got, err := source.Apply(t.Context(), ModelSourceApply{Mode: "local", LocalModelID: testModel})
	if err != nil || !sameLocalPiModel(got.RuntimeModel, testPiModel) {
		t.Fatalf("could not persist selection: %q %v", got.RuntimeModel, err)
	}
	if len(readManagedPiModels(ManagedPiDir(fake.tool.StateDirectory))) != 0 {
		t.Fatal("one-shot setup exposed the engine")
	}
}

func TestRemoteKitProfileAndReloadWithoutLocalTool(t *testing.T) {
	fixture, err := os.ReadFile("testdata/model-runtime-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	r, ok := decodeModelRuntime(fixture)
	if !ok {
		t.Fatal("invalid fixture")
	}
	encode := func(value any) json.RawMessage {
		data, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	r.Inference.Efforts = append(r.Inference.Efforts, "none")
	adapter := testPiAdapter(r.Inference.Efforts, piThinkingControlQwenChatTemplate)
	adapter.UIBudgetField = "fixture_budget"
	r.Inference.Adapter = encode(adapter)
	r.Inference.DefaultEffort = "high"
	r.Inference.CountTokens = true
	*r.Optimizations.RoomWarmup = true
	*r.Optimizations.PrefixWarmup = true
	*r.Optimizations.PrefillProgress = true
	r.Optimizations.PrefixPlan = encode(map[string]any{"schema": "localmodels.prefix-warmup/v1", "steps": []any{warmupFixture("high", "normal")}})
	r.Optimizations.Progress = encode(map[string]string{"header": "X-Test-Progress", "event": "test_progress", "value": "1"})
	fixture = encode(r)
	row := model(testModel, "loaded")
	servingFixture(row)
	delete(row, "runtime") // Public facts must be sufficient on either host.
	row["pi_spec"].(map[string]any)["efforts"] = r.Inference.Efforts
	row["model_runtime"] = json.RawMessage(fixture)
	_, specs, err := mapStatusWithSpecs(encode(status(row)), time.Now())
	if err != nil || len(specs) != 1 {
		t.Fatalf("local mapping: %v", err)
	}
	token := strings.Repeat("r", 43)
	var reload, offline atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token || offline.Load() {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		instance := testLoadID
		if reload.Load() {
			instance = strings.Repeat("a", 32)
		}
		if strings.HasPrefix(r.URL.Path, "/v1/runtimes/") && r.Header.Get(kitInstanceHeader) != instance {
			if r.Header.Get(kitInstanceHeader) == "" {
				t.Error("unfenced query")
			}
			w.WriteHeader(http.StatusConflict)
			return
		}
		switch r.URL.Path {
		case "/v1/runtimes":
			doc := strings.ReplaceAll(string(fixture), testLoadID, instance)
			if reload.Load() {
				doc = strings.Replace(doc, "32768", "16384", 1)
			}
			_, _ = fmt.Fprintf(w, `{"schema":"localmodels.runtimes/v1","models":[%s]}`, doc)
		case "/v1/models":
			_, _ = fmt.Fprintf(w, `{"data":[{"id":%q,"instance_id":%q}]}`, testModel, instance)
		case "/v1/runtimes/" + testModel + "/count-tokens":
			var body map[string]string
			if r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&body) != nil || body["input"] != "question" || body["system"] != "system" || len(body) != 2 {
				t.Error("unexpected token counter request")
			}
			_, _ = fmt.Fprintf(w, `{"model_id":%q,"instance_id":%q,"input_tokens":32768}`, testModel, instance)
		case "/v1/runtimes/" + testModel + "/conversation-cache":
			_, _ = fmt.Fprintf(w, `{"schema":"localmodels.conversation-cache/v1","model_id":%q,"instance_id":%q,"present":true}`, testModel, instance)
		case "/v1/runtimes/" + testModel + "/room-warmup":
			_, _ = fmt.Fprintf(w, `{"model_id":%q,"instance_id":%q,"probed":true,"reason":"unsupported"}`, testModel, instance)
		default:
			t.Errorf("unexpected endpoint %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	client, err := NewKitClient(server.URL, token)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	state := t.TempDir()
	source := NewModelSource(ModelSourceOptions{StateDirectory: state, OneShot: true})
	defer source.Close()
	ctx := t.Context()
	status, err := source.Apply(ctx, ModelSourceApply{Mode: "local", LocalModelID: testModel, RemoteKit: client})
	if err != nil {
		t.Fatal(err)
	}
	selector := status.RuntimeModel
	raw, err := os.ReadFile(filepath.Join(state, "model-source.json"))
	var stored storedModelSourceFile
	if err != nil || json.Unmarshal(raw, &stored) != nil || !stored.RemoteKit || strings.Contains(string(raw), token) {
		t.Fatal("missing remote marker or secret in installer state")
	}
	if !IsRemoteKitModel(selector) || ReadOverlay(state).UsesLocalKit() {
		t.Fatal("independent Kit requires local bootstrap")
	}
	if _, def, err := SyncLocalPiProfile(state, nil, ""); err != nil || def != selector {
		t.Fatalf("local unload lost remote default: %q %v", def, err)
	}
	warmed := make(chan PrefixWarmupTarget, 3)
	lib := New(Options{StateDirectory: state, WarmupPrefix: func(_ context.Context, target PrefixWarmupTarget) (bool, error) { warmed <- target; return true, nil }})
	defer lib.Close()
	ensure := func(window int) {
		t.Helper()
		if err := lib.EnsureLoaded(ctx, selector); err != nil {
			t.Fatal(err)
		}
		b := lib.ResolvePiModel(selector)
		if !b.RoomWarmup || b.LoadedWindow != window || b.Concurrency != 2 || !b.SupportsNativeJSONSchema(true) || b.Directory != ManagedPiDir(state) {
			t.Fatalf("missing capabilities: %+v", b)
		}
		entry := readManagedPiModels(b.Directory)[client.remoteProvider(testModel)]
		if entry.APIKey != token || entry.BaseURL != server.URL+"/v1" || entry.Headers[kitModelHeader] != "" || entry.Headers[kitInstanceHeader] != lib.remoteFor(selector).spec.runtime.instanceID || len(entry.Models) != 1 || entry.Models[0].ContextWindow != uint64(window) {
			t.Fatal("incorrect remote profile")
		}
	}
	if !lib.IsLoadedHealthy(ctx, selector) {
		t.Fatal("background request could not discover an already loaded remote model")
	}
	ensure(32768)
	lib.wg.Wait()
	if len(warmed) != 1 {
		t.Fatalf("warmups: %d", len(warmed))
	}
	if target := <-warmed; target.PiModel != selector || target.Plan.Steps[0].Effort != "high" || target.ContextTokens != 32768 {
		t.Fatal("incorrect remote warmup target")
	}
	b := lib.ResolvePiModel(selector)
	if !b.Adapter.CanDisable || b.Adapter.UIBudgetField != "fixture_budget" || b.PrefillProgress == "" || b.PrefillProgress != specs[0].runtime.progress || specs[0].runtime.warmup == nil || specs[0].DefaultEffort != "high" || !samePiModelCompat(b.Adapter.Compat, specs[0].Adapter.Compat) {
		t.Fatal("the same public projection produced different managed profiles")
	}
	if b.PromptExceedsContext == nil || !b.PromptExceedsContext(ctx, "system", "question") {
		t.Fatal("missing load-bound Kit token count")
	}
	first := lib.LoadedPiModel(selector)
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if err := lib.EnsureLoaded(canceled, selector); !errors.Is(err, context.Canceled) || lib.LoadedPiModel(selector) != first {
		t.Fatal("caller cancellation evicted a shared Kit binding")
	}
	diagnostics := []provider.RuntimeDiagnostic{{Type: "pi", Models: []provider.RuntimeModel{{ID: selector}, {ID: "localmodels-byok/demo", Concurrency: 4}}}}
	checkCatalog := func(window, capacity int) {
		t.Helper()
		shaped := lib.WithRemoteCapabilities(diagnostics)
		if got := shaped[0].Models[0]; got.Concurrency != capacity || got.ContextWindow != window || diagnostics[0].Models[0].Concurrency != 0 || shaped[0].Models[1].Concurrency != 4 {
			t.Fatalf("incorrect published runtime limits: %+v", shaped)
		}
	}
	checkCatalog(32768, 2)
	if present, known := lib.HasConversationCache(ctx, first); !known || !present {
		t.Fatal("missing remote cache")
	}
	if !lib.ProbeRoomWarmup(ctx, selector).Probed {
		t.Fatal("missing remote warmup decision")
	}
	lib.Refresh(ctx) // Missing local Kit cannot invalidate a remote warmup.
	lib.mu.Lock()
	_, stillWarm := lib.prefixWarmed[selector]
	lib.mu.Unlock()
	if !stillWarm {
		t.Fatal("local refresh evicted an independent Kit warmup")
	}
	ensure(32768)
	if first != lib.LoadedPiModel(selector) {
		t.Fatal("unchanged load lost its session")
	}
	reload.Store(true)
	ensure(16384)
	checkCatalog(16384, 2)
	lib.wg.Wait()
	if len(warmed) != 1 || (<-warmed).ContextTokens != 16384 {
		t.Fatal("reloaded remote model did not warm exactly once")
	}
	if b.PromptExceedsContext(ctx, "system", "question") {
		t.Fatal("old load still authorized token overflow")
	}
	if _, known := lib.HasConversationCache(ctx, first); known {
		t.Fatal("stale cache result")
	}
	offline.Store(true)
	if lib.EnsureLoaded(ctx, selector) == nil || lib.LoadedPiModel(selector) != nil {
		t.Fatal("accepted an unavailable remote deployment")
	}
	checkCatalog(0, 0)
}

func TestKitSwapRejectsBrokenServerBeforeActivation(t *testing.T) {
	fake := newFakeTool(t)
	lib := newLibrary(t, fake, &recorder{}, time.Second)
	row := model(testModel, "loaded")
	servingFixture(row)
	fake.write("status.json", status(row))
	if !lib.Refresh(t.Context()).Available {
		t.Fatal("expected a working prior Kit")
	}
	first := lib.LoadedPiModel(testPiModel)
	candidate := newFakeTool(t)
	candidate.write("status.json", status(row))
	module := filepath.Join(candidate.tool.ModuleDirectory, "localmodels")
	if err := os.MkdirAll(module, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(module, "model_server.py"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	_, gen := lib.stopState()
	activated := false
	err := lib.refreshForKitSwap(t.Context(), t.Context(), &candidate.tool, kitpolicy.Current(), true, 1, gen, func() { activated = true })
	if err == nil || activated || !lib.Snapshot().Available || lib.LoadedPiModel(testPiModel) != first {
		t.Fatalf("broken Kit displaced live load, activated=%v err=%v", activated, err)
	}
}

func TestKitSwapRequiresLivePiProfile(t *testing.T) {
	fake := newFakeTool(t)
	fake.tool.Python = kitfixture.Python(t)
	row := model(testModel, "loaded")
	servingFixture(row)
	fake.write("status.json", status(row))
	fake.write("models.json", map[string]any{"data": []any{map[string]string{"id": testModel, "instance_id": testLoadID}}})
	module := filepath.Join(fake.tool.ModuleDirectory, "localmodels")
	if err := os.MkdirAll(module, 0700); err != nil {
		t.Fatal(err)
	}
	const server = `import http.server, json, os, pathlib
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        route = {"/v1/models": "models.json", "/v1/library/status": "status.json"}
        body = (pathlib.Path(os.environ["LOCALMODELS_STATE"]) / route[self.path]).read_bytes()
        self.send_response(200)
        self.end_headers()
        self.wfile.write(body)
httpd = http.server.HTTPServer(("127.0.0.1", 0), Handler)
print(json.dumps({"schema":"localmodels.model-server/v1", "port":httpd.server_port, "token":"t"*43, "chat":True}), flush=True)
httpd.serve_forever()`
	if err := os.WriteFile(filepath.Join(module, "model_server.py"), []byte(server), 0600); err != nil {
		t.Fatal(err)
	}
	lib := newLibrary(t, fake, &recorder{}, time.Second)
	_, gen := lib.stopState()
	activated := false
	if err := os.MkdirAll(filepath.Join(ManagedPiDir(fake.state), "models.json"), 0700); err != nil {
		t.Fatal(err)
	}
	err := lib.refreshForKitSwap(t.Context(), t.Context(), &fake.tool, kitpolicy.Current(), true, 1, gen, func() { activated = true })
	if !activated || err == nil || lib.Snapshot().Available {
		t.Fatalf("failed Pi install must trigger rollback, activated=%v err=%v", activated, err)
	}
}

func TestRemoteKitAdmissionIsolation(t *testing.T) {
	state := t.TempDir()
	fixture, err := os.ReadFile("testdata/model-runtime-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	started, release := make(chan struct{}), make(chan struct{})
	lib := New(Options{StateDirectory: state})
	defer lib.Close()
	configure := func(slow bool) string {
		t.Helper()
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if slow {
				close(started)
				select {
				case <-release:
				case <-r.Context().Done():
					return
				}
			}
			_, _ = fmt.Fprintf(w, `{"schema":"localmodels.runtimes/v1","models":[%s]}`, fixture)
		}))
		t.Cleanup(server.Close)
		client, err := NewKitClient(server.URL, strings.Repeat("t", 43))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(client.Close)
		id := client.remoteProvider(testModel)
		spec := DirectPiModelSpec{Provider: id, PiModel: id + "/" + testModel, Model: testModel, libraryID: testModel, kit: client, API: "openai-completions", runtime: runtimeObservation{instanceID: testLoadID}}
		if _, _, err := upsertLocalPiModelSpecs(state, []DirectPiModelSpec{spec}, spec.PiModel); err != nil {
			t.Fatal(err)
		}
		return spec.PiModel
	}
	slow, fast := configure(true), configure(false)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	result := make(chan error, 1)
	go func() { result <- lib.EnsureLoaded(ctx, slow) }()
	select {
	case <-started:
	case err := <-result:
		t.Fatalf("request failed before discovery: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("slow origin not contacted")
	}
	other, stop := context.WithTimeout(t.Context(), time.Second)
	defer stop()
	if err := lib.EnsureLoaded(other, fast); err != nil {
		t.Fatal(err)
	}
	stopped, stopWait := context.WithCancel(t.Context())
	stopWait()
	if err := lib.EnsureLoaded(stopped, slow); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled wait: %v", err)
	}
	close(release)
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	if lib.LoadedPiModel(fast) == nil || lib.LoadedPiModel(slow) == nil {
		t.Fatal("cross-origin binding lost")
	}
}
