package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestPolyStrataOversizedPromptSkipsSchemaFallback(t *testing.T) {
	for _, tc := range []struct {
		name      string
		spec      uint64
		effective int
		nominal   int
	}{
		{"loaded limit overrides spec", 131072, 16384, 131072},
		{"spec overrides catalog", 32768, 0, 131072},
		{"catalog without spec limit", 0, 0, 32768},
	} {
		t.Run(tc.name, func(t *testing.T) {
			checkPolyStrataOverflow(t, tc.spec, tc.effective, tc.nominal)
		})
	}
}

func checkPolyStrataOverflow(t *testing.T, specLimit uint64, effective, nominal int) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("fixture launches the POSIX pnpm Pi shim")
	}
	pi, err := filepath.Abs("../../../node_modules/.bin/pi")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(pi); err != nil {
		t.Skip("install Computer's pinned Pi to run this fixture")
	}
	const model = "localmodels-lib-fixture/fixture"
	var calls, counts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/chat/completions":
			calls.Add(1)
			w.WriteHeader(http.StatusBadRequest)
			if _, err := fmt.Fprint(w, `{"error":{"type":"invalid_request_error","message":"fixture"}}`); err != nil {
				t.Errorf("write fixture response: %v", err)
			}
		case "/v1/messages/count_tokens":
			counts.Add(1)
			if _, err := fmt.Fprint(w, `{"input_tokens":38749}`); err != nil {
				t.Errorf("write fixture response: %v", err)
			}
		default:
			t.Errorf("unexpected request %q", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	root := t.TempDir()
	spec := localmodels.DirectPiModelSpec{
		Provider: "localmodels-lib-fixture", Model: "fixture", PiModel: model,
		API: "openai-completions", BaseURL: server.URL + "/v1", ContextTokens: specLimit, Engine: "polystrata",
	}
	dir, _, err := localmodels.SyncLocalPiProfile(root, []localmodels.DirectPiModelSpec{spec}, model)
	if err != nil {
		t.Fatal(err)
	}
	d := &Daemon{
		localModels: &fakeLocalModels{
			managedPiDir:     dir,
			effectiveWindow:  effective,
			nominalWindow:    nominal,
			piSpecs:          map[string]localmodels.DirectPiModelSpec{model: spec},
			engines:          map[string]string{model: spec.Engine},
			nativeJSONSchema: map[string]bool{model: true},
		},
		modelInvoker: provider.ModelInvoker{
			TempBase: root,
			Lookup: func(context.Context, string) (provider.ModelInvokeRuntime, bool, error) {
				return provider.ModelInvokeRuntime{
					ExecutablePath: pi,
					Environment:    map[string]string{"HOME": root, "PATH": os.Getenv("PATH")},
				}, true, nil
			},
		},
	}
	req := modelInvokeRequest{
		Model: model, Mode: provider.ModelInvokeStructured, Input: "Question", Instructions: "Answer.",
		OutputSchema: json.RawMessage("{\"type\":\"object\"}"), ReasoningEffort: "low", TimeoutMS: 30000,
	}
	result := d.invokeModelWithLease(t.Context(), nil, protocol.Command{RuntimeType: "pi"}, req, &modelInvoke{}, func() {})
	if result.Outcome != provider.ModelInvokeContextTooLong || calls.Load() != 1 || counts.Load() != 1 {
		t.Fatalf("outcome %s, inference calls %d, token counts %d", result.Outcome, calls.Load(), counts.Load())
	}
}
