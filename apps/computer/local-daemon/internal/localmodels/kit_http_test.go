package localmodels

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitfixture"
)

func TestKitClientRuntimeContract(t *testing.T) {
	token := strings.Repeat("x", 43)
	for _, origin := range []string{"http://192.0.2.1:81", "http://localhost", "https://user@host", "https://host?secret", "https://host/v1", "https://host#frag", "file:///tmp"} {
		if _, err := NewKitClient(origin, token); err == nil {
			t.Fatalf("accepted %q", origin)
		}
	}
	fixture, err := os.ReadFile("testdata/model-runtime-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/runtimes":
			_, _ = fmt.Fprintf(w, `{"schema":"localmodels.runtimes/v1","models":[%s]}`, fixture)
		case "/v1/runtimes/" + testModel + "/conversation-cache":
			if r.Header.Get("X-LocalModels-Instance") != testLoadID {
				t.Error("missing load identity")
			}
			_, _ = fmt.Fprintf(w, `{"model_id":%q,"instance_id":"stale","present":false}`, testModel)
		case "/redirect":
			http.Redirect(w, r, "/v1/runtimes", http.StatusFound)
		default:
			t.Error("unexpected request")
		}
	}))
	defer server.Close()
	client, err := NewKitClient(server.URL, token)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	client.http.Transport = server.Client().Transport
	got, err := client.Runtimes(t.Context())
	if err != nil || len(got) != 1 || got[0].Resources.Window != 32768 || got[0].Resources.RequestedWindow != 262144 || got[0].InstanceID != testLoadID {
		t.Fatalf("wrong public capabilities: %+v %v", got, err)
	}
	if _, err = client.get(t.Context(), "/redirect", "", maxStatusOutputBytes); err == nil {
		t.Fatal("followed redirect")
	}
	if _, err = client.get(t.Context(), "/v1/runtimes", "", 128); err == nil {
		t.Fatal("accepted oversized reply")
	}
	if _, err = client.readInstance(t.Context(), testModel, testLoadID, "conversation-cache", 4096); err == nil {
		t.Fatal("accepted stale miss")
	}
	client.token = strings.Repeat("y", 43)
	if _, err = client.Runtimes(t.Context()); err == nil || strings.Contains(err.Error(), client.token) {
		t.Fatal("authentication failure was not contained")
	}
}

func TestKitProcessLive(t *testing.T) {
	python, module := kitfixture.Paths(t)
	home := t.TempDir()
	tool := &Tool{Python: python, ModuleDirectory: module, StateDirectory: filepath.Join(home, "state"), BaseDirectory: filepath.Join(home, "models")}
	if !tool.hasModelServer() {
		t.Skip("the pinned Kit predates the runtime HTTP contract")
	}
	if err := os.MkdirAll(tool.StateDirectory, 0700); err != nil {
		t.Fatal(err)
	}
	lib := New(Options{Tool: tool, IdleUnloadTTL: -1, Environment: map[string]string{
		"PATH": os.Getenv("PATH"), "HOME": home, "USERPROFILE": home, "LOCALMODELS_DEBUG": "simulate",
	}})
	t.Cleanup(lib.Close)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	if snapshot := lib.Refresh(ctx); !snapshot.Available || len(snapshot.Models) == 0 {
		t.Fatalf("status from supervised Kit: %+v", snapshot.Reason)
	}
	lib.wg.Wait()
	inst := observeCacheModel(lib, "demo")
	lib.mu.Lock()
	lib.syncKitProcessLocked()
	lib.mu.Unlock()
	lib.wg.Wait()
	first := lib.kitProcess
	if first == nil || first.client == nil {
		t.Fatal("did not start HTTP server")
	}
	models, err := first.client.Runtimes(ctx)
	if err != nil || len(models) != 0 {
		t.Fatalf("expected empty isolated library: %v %v", models, err)
	}
	path := filepath.Join(tool.BaseDirectory, "caches", "demo", "conversation-cache", "conv-test.bin")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	check := func(want bool) {
		t.Helper()
		present, known := lib.HasConversationCache(ctx, inst)
		if !known || present != want {
			t.Fatalf("live lookup = (%v,%v), want %v", present, known, want)
		}
	}
	check(false)
	if err := os.WriteFile(path, []byte("test"), 0600); err != nil {
		t.Fatal(err)
	}
	check(true)
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	check(false)
	if lib.kitProcess != first {
		t.Fatal("did not reuse process")
	}
	lib.mu.Lock()
	lib.runtimeByModel[inst.id] = runtimeObservation{instanceID: testLoadID}
	lib.mu.Unlock()
	if _, known := lib.HasConversationCache(ctx, inst); known {
		t.Fatal("stale runtime treated as a cache miss")
	}
	lib.toolHandle.Swap(tool)
	_, gen := lib.toolHandle.Snapshot()
	next, err := lib.modelClient(ctx, tool, gen)
	if err != nil || next == first.client {
		t.Fatal("did not replace process")
	}
	select {
	case <-first.done:
	default:
		t.Fatal("old process still running")
	}
	lib.Close()
	if _, err = next.Runtimes(ctx); err == nil {
		t.Fatal("orphaned child")
	}
}

func TestBrokenModelServerDoesNotRunLegacyReader(t *testing.T) {
	fake := newFakeTool(t)
	fake.tool.Python = kitfixture.Python(t)
	module := filepath.Join(fake.tool.ModuleDirectory, "localmodels")
	if err := os.MkdirAll(module, 0700); err != nil {
		t.Fatal(err)
	}
	for name, code := range map[string]string{
		"__init__.py":     "",
		"model_server.py": `print('{"schema":"unknown","port":1}',flush=True)`,
		"library_cache_reader.py": `import os
open(os.path.join(os.environ["LOCALMODELS_STATE"], "unexpected-reader"),"w").close()`,
	} {
		if err := os.WriteFile(filepath.Join(module, name), []byte(code), 0600); err != nil {
			t.Fatal(err)
		}
	}
	lib := New(Options{Tool: &fake.tool, IdleUnloadTTL: -1, Environment: map[string]string{"PATH": os.Getenv("PATH")}})
	t.Cleanup(lib.Close)
	if _, known := lib.HasConversationCache(t.Context(), observeCacheModel(lib, "demo")); known {
		t.Fatal("failed handshake established cache evidence")
	}
	if lib.kitProcess != nil {
		t.Fatal("kept broken model server")
	}
	if _, err := os.Stat(filepath.Join(fake.state, "unexpected-reader")); !os.IsNotExist(err) {
		t.Fatal("failed over to legacy reader")
	}
}
