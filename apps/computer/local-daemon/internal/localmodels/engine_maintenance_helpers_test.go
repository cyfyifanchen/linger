package localmodels

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func newFakeInferenceServer(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/status":
			_, _ = w.Write([]byte(`{"status":"ok","concurrency":{"serving":2},"activity":{"in_flight":0,"queued_requests":0}}`))
		case "/props":
			_, _ = w.Write([]byte(`{"total_slots":2}`))
		default:
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func withFakeEndpoint(row map[string]any, serverURL, id string) map[string]any {
	if row["state"] == "loaded" {
		row["endpoint"] = map[string]any{
			"base_url":      serverURL + "/v1",
			"gateway_model": "localmodels-library/" + id,
		}
	}
	return row
}

func mustJSONBytes(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

const testEngineVersion = "0.2.20-poly.1"

func checkPrivateState(t *testing.T, path string) {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || (runtime.GOOS != "windows" && info.Mode().Perm() != 0o600) {
		t.Fatalf("expected private regular file %s, got %v, %v", filepath.Base(path), info, err)
	}
}

func successfulEngineUpgrade() fakeScript {
	return fakeScript{Lines: []fakeLine{
		{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","ok":true,"status":"upgraded"}`)},
		{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true}`)},
	}}
}

func prepareStoppedModel(t *testing.T, fake *fakeTool) {
	t.Helper()
	writeDiskModelRecord(t, fake.state, "model.json", model(testModel, "idle"))
	if err := WriteResumeLocalModels(fake.state, []string{testModel}); err != nil {
		t.Fatal(err)
	}
	fake.script("load", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(testModel)}},
		StatusAfter: mustJSONBytes(t, status(model(testModel, "loaded"))),
	})
}

func writeUnsettledVoiceRuntime(t *testing.T, stateDir, kind, mode string) {
	t.Helper()
	dir := filepath.Join(stateDir, kind)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "runtime.json")
	switch mode {
	case "starting":
		writeLegacySidecarRuntimeFile(t, stateDir, kind, map[string]any{"running": false, "state": "starting"})
	case "live_pid":
		writeLegacySidecarRuntimeFile(t, stateDir, kind, map[string]any{"running": false, "state": "stopped", "pid": os.Getpid()})
	case "corrupt":
		if err := os.WriteFile(path, []byte("{"), 0o600); err != nil {
			t.Fatal(err)
		}
	case "unreadable":
		if err := os.Mkdir(path, 0o700); err != nil {
			t.Fatal(err)
		}
	default:
		t.Fatalf("unexpected voice runtime mode %q", mode)
	}
}
