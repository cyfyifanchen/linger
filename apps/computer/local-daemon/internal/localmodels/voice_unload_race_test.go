package localmodels

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestTtsUnloadRejectsStatusReadStartedBeforeUnload(t *testing.T) {
	fake := newFakeTool(t)
	server := httptest.NewServer(http.NotFoundHandler())
	defer server.Close()
	keyFile := filepath.Join(t.TempDir(), "key")
	if err := os.WriteFile(keyFile, []byte("test-key"), 0o600); err != nil {
		t.Fatal(err)
	}
	statusDoc := func(running bool, state, model string) map[string]any {
		runtime := map[string]any{"running": running, "state": state, "active_model": model}
		if running {
			runtime["base_url"], runtime["key_file"] = server.URL, keyFile
		}
		return map[string]any{"schema": ttsStatusSchema, "tool_version": "0.1.0.dev102", "observed_at": "2026-12-02T12:00:00Z", "runtime": runtime, "models": []any{}}
	}
	fake.write("tts-status.json", statusDoc(true, "loaded", "kokoro-v1.1-zh"))
	gate := filepath.Join(fake.state, "tts-status-wait")
	fake.write("tts-status-wait", true)
	defer os.Remove(gate)
	lib := NewTts(TtsOptions{Tool: &fake.tool, Environment: fakeSpeechEnv(), JobDirectory: t.TempDir(), HTTPClient: server.Client()})
	defer lib.Close()
	lib.mu.Lock()
	lib.sidecarBaseURL, lib.sidecarKeyFile, lib.lastLoadedModel = server.URL, keyFile, "kokoro-v1.1-zh"
	lib.mu.Unlock()
	refreshed := make(chan struct{})
	go func() { defer close(refreshed); lib.Refresh(context.Background()) }()
	waitFor(t, "pre-unload status read", func() bool { _, err := os.Stat(filepath.Join(fake.state, "tts-status-entered")); return err == nil })
	fake.write("tts-status.json", statusDoc(false, "stopped", ""))
	unloaded := make(chan bool, 1)
	go func() {
		refusal, answered := lib.Act(context.Background(), TtsAction{Name: TtsActionUnload}, time.Now().Add(15*time.Second))
		unloaded <- answered && refusal == nil
	}()
	waitFor(t, "unload invalidates old status", func() bool {
		lib.mu.Lock()
		defer lib.mu.Unlock()
		return lib.mutationSeq != 0 && lib.sidecarBaseURL == "" && lib.lastLoadedModel == ""
	})
	if err := os.Remove(gate); err != nil {
		t.Fatal(err)
	}
	if !<-unloaded {
		t.Fatal("unload was refused")
	}
	<-refreshed
	lib.mu.Lock()
	defer lib.mu.Unlock()
	if lib.sidecarBaseURL != "" || lib.sidecarKeyFile != "" || lib.lastLoadedModel != "" {
		t.Fatal("stale status resurrected an unloaded sidecar")
	}
}
