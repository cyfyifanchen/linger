package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func writeActiveByokSource(t *testing.T, dir, model string) {
	t.Helper()
	writeModelSourceJSON(t, dir, map[string]any{
		"schema": modelSourceSchema, "mode": "byok", "runtime": "pi",
		"runtime_model": byokPiProviderID + "/" + model,
		"environment":   map[string]string{"PI_CODING_AGENT_DIR": ManagedPiDir(dir)},
	})
}

func TestStartupByokMetadataRefreshContextWindow(t *testing.T) {
	useTestKit(t)
	for _, tc := range []struct {
		name       string
		legacy     bool
		explicit   bool
		wantWindow uint64
	}{
		{"legacy saved window", true, true, 32768},
		{"fresh automatic window", false, false, 65536},
		{"fresh explicit window", false, true, 32768},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, byokCredentialsFileName)
			var startup atomic.Bool
			var hits atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if startup.Load() {
					if r.Method == http.MethodGet && (r.URL.Path == "/v1/status" || r.URL.Path == "/props") {
						http.NotFound(w, r)
						return
					}
					hits.Add(1)
					if r.Method != http.MethodGet || r.URL.Path != "/v1/models" {
						t.Errorf("unexpected startup request %s %s", r.Method, r.URL.Path)
					}
					_, _ = io.WriteString(w, `{"data":[{"id":"demo","max_model_len":65536,"supported_reasoning_efforts":["none","low","high"]}]}`)
					return
				}
				switch r.URL.Path {
				case "/v1/models":
					_, _ = io.WriteString(w, `{"data":[{"id":"demo","max_model_len":32768,"reasoning_efforts":["none","low"]}]}`)
				case "/v1/responses":
					_, _ = io.WriteString(w, `{"output":[]}`)
				default:
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()
			checkWindowFlag := func() {
				t.Helper()
				raw, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				var doc struct {
					Explicit *bool `json:"explicit_context_window"`
				}
				if json.Unmarshal(raw, &doc) != nil || doc.Explicit == nil || *doc.Explicit != tc.explicit {
					t.Fatalf("expected an explicit_context_window boolean of %v", tc.explicit)
				}
			}
			opts := ModelSourceOptions{StateDirectory: dir, HTTPClient: srv.Client()}
			if tc.legacy {
				if err := writePrivateJSON(path, map[string]any{
					"schema": byokCredentialsSchema, "base_url": srv.URL, "path": "/v1",
					"protocol": "openai-responses", "endpoint": "/responses",
					"model_id": "demo", "context_window": 32768,
				}); err != nil {
					t.Fatal(err)
				}
				writeActiveByokSource(t, dir, "demo")
			} else {
				input := &wire.ByokConfigInput{
					BaseURL: srv.URL, Path: "/v1", Protocol: "openai-responses", Endpoint: "/responses", ModelID: "demo",
				}
				if tc.explicit {
					window := uint64(32768)
					input.ContextWindow = &window
				}
				opts.OnApplied = func(context.Context) map[string][]RuntimeModelOption {
					return map[string][]RuntimeModelOption{
						"pi": {{ID: "localmodels-byok/demo", AllowedReasoningEffort: []string{"none", "low"}}},
					}
				}
				ms := NewModelSource(opts)
				status, err := ms.Apply(t.Context(), ModelSourceApply{Mode: "byok", Byok: input})
				ms.Close()
				if err != nil {
					t.Fatal(err)
				}
				if status.ReasoningEffort != "none" {
					t.Fatalf("BYOK default effort = %q, want none", status.ReasoningEffort)
				}
				checkWindowFlag()
				saved, err := LoadByokCredentials(dir)
				if err != nil || saved == nil || saved.ContextWindow != 32768 || !slices.Equal(saved.SupportedEfforts, []string{"none", "low"}) {
					t.Fatalf("initial save lost model metadata, error %v", err)
				}
			}

			startup.Store(true)
			var updates atomic.Int32
			for range 2 {
				ms := NewModelSource(opts)
				ms.StartStartupByokMetadataRefresh(t.Context(), func() { updates.Add(1) })
				ms.waitByokBackfill()
				if tc.explicit {
					ms.RefreshAutomaticByokWindow(t.Context())
				}
				ms.Close()
				checkWindowFlag()
				saved, err := LoadByokCredentials(dir)
				if err != nil || saved == nil {
					t.Fatalf("reload failed, error %v", err)
				}
				if saved.ExplicitContextWindow != tc.explicit || saved.ContextWindow != tc.wantWindow ||
					!slices.Equal(saved.SupportedEfforts, []string{"none", "low", "high"}) {
					t.Fatalf("reloaded window %d, explicit %v, efforts %v", saved.ContextWindow, saved.ExplicitContextWindow, saved.SupportedEfforts)
				}
			}
			if hits.Load() != 2 || updates.Load() != 1 {
				t.Fatalf("got %d startup model lists and %d updates, want 2 and 1", hits.Load(), updates.Load())
			}
			piDir := ManagedPiDir(dir)
			model := readRawPiModelJSON(t, piDir, byokPiProviderID)
			levels, _ := model["thinkingLevelMap"].(map[string]any)
			if model["contextWindow"] != float64(tc.wantWindow) || levels["off"] != "none" || levels["high"] != "high" || levels["medium"] != nil {
				t.Fatalf("unexpected refreshed Pi model %v", model)
			}
			if got := readManagedPiSettings(piDir).DefaultThinkingLevel; got != "off" {
				t.Fatalf("default thinking level = %q, want off", got)
			}
		})
	}
}

func TestAutomaticByokWindowRecoversBeforePeriodicRefresh(t *testing.T) {
	useTestKit(t)
	dir := t.TempDir()
	var lists int
	periodic := false
	client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if periodic && (r.Method != http.MethodGet || r.URL.Path != "/v1/models") {
			t.Errorf("unexpected periodic request %s %s", r.Method, r.URL.Path)
		}
		body := `{"output":[]}`
		if r.URL.Path == "/v1/models" {
			lists++
			if lists == 1 {
				return &http.Response{StatusCode: http.StatusServiceUnavailable, Body: http.NoBody}, nil
			}
			body = `{"data":[{"id":"other/demo","max_model_len":65536},{"id":"demo","max_model_len":8192,"reasoning_efforts":["high"]}]}`
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	ms := NewModelSource(ModelSourceOptions{StateDirectory: dir, HTTPClient: client})
	defer ms.Close()
	input := &wire.ByokConfigInput{BaseURL: "http://localhost", Path: "/v1", Protocol: "openai-responses", Endpoint: "/responses", ModelID: "demo"}
	if _, err := ms.Apply(t.Context(), ModelSourceApply{Mode: "byok", Byok: input}); err != nil {
		t.Fatal(err)
	}
	if lists != 1 {
		t.Fatalf("initial lookups = %d", lists)
	}
	periodic = true
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	err := provider.MonitorRuntimeDiagnostics(ctx, provider.RuntimeMonitorOptions{
		RefreshInterval: time.Millisecond, FullRefreshEveryTicks: 1,
		BeforePeriodicRefresh: ms.RefreshAutomaticByokWindow,
		Discover: func(context.Context, provider.DiscoveryOptions) (provider.DiscoveryResult, error) {
			cancel()
			model := readRawPiModelJSON(t, ManagedPiDir(dir), byokPiProviderID)
			if model["contextWindow"] != float64(8192) {
				t.Errorf("profile window = %v", model["contextWindow"])
			}
			return provider.DiscoveryResult{}, nil
		},
		OnChanged: func(provider.DiscoveryResult) error { return nil },
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	saved, err := LoadByokCredentials(dir)
	if err != nil || saved == nil || saved.ContextWindow != 8192 || saved.ExplicitContextWindow || len(saved.SupportedEfforts) != 0 || lists != 2 {
		t.Fatalf("expected only the automatic window to recover, lookups = %d, error %v", lists, err)
	}
}

func TestByokEffortRefreshInvalidatesStaleSchema(t *testing.T) {
	useTestKit(t)
	for _, tc := range []struct {
		name       string
		efforts    string
		inFlight   bool
		wantProbes int32
	}{
		{"cached", `["high"]`, false, 2},
		{"in flight", `["high"]`, true, 2},
		{"unchanged probe parameters", `["none","high"]`, false, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			creds := ByokCredentials{Protocol: "openai-chat", BaseURL: "http://localhost", Path: "/v1", Endpoint: "/chat/completions",
				ModelID: "demo", ThinkingControl: piThinkingControlReasoningEffortNone, SupportedEfforts: []string{"none"}}
			if err := SaveByokCredentials(dir, creds); err != nil {
				t.Fatal(err)
			}
			writeActiveByokSource(t, dir, creds.ModelID)
			started, release := make(chan struct{}), make(chan struct{})
			var probes atomic.Int32
			client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				body := `{"data":[{"id":"demo","reasoning_efforts":` + tc.efforts + `}]}`
				if r.Method == http.MethodPost {
					var req map[string]any
					if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
						return nil, err
					}
					if probes.Add(1) == 1 {
						close(started)
						select {
						case <-release:
						case <-r.Context().Done():
							return nil, r.Context().Err()
						}
						return &http.Response{StatusCode: http.StatusBadRequest, Body: http.NoBody}, nil
					}
					if req["reasoning_effort"] != "high" {
						t.Error("reprobe used stale efforts")
					}
					body = `{"choices":[{"message":{"content":"{\"ok\":true}"}}]}`
				}
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
			})}
			opts := ModelSourceOptions{StateDirectory: dir, HTTPClient: client}
			ms := NewModelSource(opts)
			defer ms.Close()
			ms.ReconcileOnStartup(t.Context())
			select {
			case <-started:
			case <-time.After(5 * time.Second):
				t.Fatal("schema probe did not start")
			}
			if !tc.inFlight {
				close(release)
				ms.waitByokBackfill()
			}
			updated := make(chan struct{})
			ms.StartStartupByokMetadataRefresh(t.Context(), func() { close(updated) })
			select {
			case <-updated:
			case <-time.After(5 * time.Second):
				t.Fatal("metadata did not refresh")
			}
			if tc.inFlight {
				close(release)
			}
			ms.waitByokBackfill()
			if probes.Load() != tc.wantProbes || ms.ResolvePiModel("").SupportsNativeJSONSchema(false) != (tc.wantProbes == 2) {
				t.Fatalf("metadata refresh did not finish the schema check before the first turn: probes = %d", probes.Load())
			}
			ms.Close()

			restarted := NewModelSource(opts)
			defer restarted.Close()
			restarted.ReconcileOnStartup(t.Context())
			restarted.waitByokBackfill()
			if probes.Load() != tc.wantProbes || restarted.ResolvePiModel("").SupportsNativeJSONSchema(false) != (tc.wantProbes == 2) {
				t.Fatalf("schema probes = %d, want %d, supported = %v", probes.Load(), tc.wantProbes, restarted.ResolvePiModel("").SupportsNativeJSONSchema(false))
			}
		})
	}
}

func TestStartupByokMetadataRefreshPinnedLANEfforts(t *testing.T) {
	useTestKit(t)
	dir := t.TempDir()
	creds := ByokCredentials{
		Protocol: "openai-responses", BaseURL: "http://192.168.1.2", Path: "/v1", Endpoint: "/responses", ModelID: "demo",
		ContextWindow: 32768, ExplicitContextWindow: true, SupportedEfforts: []string{"none", "low"},
	}
	if err := SaveByokCredentials(dir, creds); err != nil {
		t.Fatal(err)
	}
	writeActiveByokSource(t, dir, creds.ModelID)
	client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.Method == http.MethodGet && (r.URL.Path == "/v1/status" || r.URL.Path == "/props") {
			return &http.Response{StatusCode: http.StatusNotFound, Body: http.NoBody}, nil
		}
		if r.Method != http.MethodGet || r.URL.String() != creds.ModelsURL() {
			t.Errorf("unexpected request %s %s", r.Method, r.URL)
		}
		body := `{"data":[{"id":"demo","max_model_len":65536,"supported_reasoning_efforts":["high","low"]}]}`
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	ms := NewModelSource(ModelSourceOptions{StateDirectory: dir, HTTPClient: client})
	defer ms.Close()
	updates := 0
	ms.StartStartupByokMetadataRefresh(t.Context(), func() { updates++ })
	ms.waitByokBackfill()
	saved, err := LoadByokCredentials(dir)
	if err != nil || saved == nil || updates != 1 || saved.ContextWindow != 32768 || !slices.Equal(saved.SupportedEfforts, []string{"high", "low"}) {
		t.Fatalf("pinned LAN profile did not refresh only the efforts, updates %d, error %v", updates, err)
	}
	if got := readManagedPiSettings(ManagedPiDir(dir)).DefaultThinkingLevel; got != "low" {
		t.Fatalf("default level = %q, want low", got)
	}
}

func TestStartupByokMetadataRefreshPolyStrata(t *testing.T) {
	useTestKit(t)
	for _, tc := range []struct {
		name, baseURL, schema string
	}{
		{"LAN", "http://192.168.1.2", piNativeJSONSchemaUnsupported},
		{"loopback", "http://127.0.0.1", piNativeJSONSchemaUnsupported},
		{"existing stream gains budget control", "http://127.0.0.1", piNativeJSONSchemaSupportedStreaming},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			creds := ByokCredentials{
				BaseURL: tc.baseURL, Path: "/v1", Endpoint: "/chat/completions", Protocol: "openai-chat", ModelID: "demo",
				ContextWindow: 32768, ExplicitContextWindow: true, SupportedEfforts: []string{"none", "low"},
				ProbedSlots: 2, ThinkingControl: piThinkingControlNone,
				NativeJSONSchema: tc.schema, NativeJSONSchemaProbeVersion: kitpolicy.Current().SchemaProbe.Current,
			}
			if err := SaveByokCredentials(dir, creds); err != nil {
				t.Fatal(err)
			}
			writeActiveByokSource(t, dir, creds.ModelID)
			var lists, statuses, budgets, updates int
			client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				switch r.Method + " " + r.URL.Path {
				case "GET /v1/models":
					lists++
					return &http.Response{StatusCode: http.StatusServiceUnavailable, Body: http.NoBody}, nil
				case "GET /v1/status":
					statuses++
					body := `{"service":"strata","concurrency":{"serving":8},"structured_output":{"constrained_decoding":true,"stream_buffered":false}}`
					return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
				case "POST /v1/chat/completions":
					budgets++
					var req map[string]any
					if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
						return nil, err
					}
					if req["reasoning_budget_tokens"] != float64(StreamingReasoningBudgetTokens) || req["reasoning_effort"] != "low" {
						t.Error("expected only the budget probe during backfill")
					}
					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": {"text/event-stream"}},
						Body:       io.NopCloser(strings.NewReader(`data: {"choices":[{"delta":{"content":"{\"ok\":true}"}}]}`)),
					}, nil
				default:
					t.Errorf("unexpected probe %s %s", r.Method, r.URL.Path)
					return nil, errors.New("unexpected probe")
				}
			})}
			ms := NewModelSource(ModelSourceOptions{StateDirectory: dir, HTTPClient: client})
			defer ms.Close()
			ms.byokNativeSchemaProbedKey = byokNativeSchemaProbeKey(creds)
			refresh := func() {
				ms.StartStartupByokMetadataRefresh(t.Context(), func() { updates++ })
				ms.waitByokBackfill()
			}
			refresh()
			saved, err := LoadByokCredentials(dir)
			if err != nil || saved == nil || saved.Engine != "polystrata" || saved.ProbedSlots != 8 ||
				saved.ThinkingControl != piThinkingControlReasoningEffortNone || saved.NativeJSONSchema != piNativeJSONSchemaSupportedStreaming ||
				saved.NativeJSONSchemaProbeVersion != kitpolicy.Current().SchemaProbe.Streaming || saved.ReasoningBudgetSupported ||
				ms.byokNativeSchemaProbedKey != "" || !ms.needsByokNativeJSONSchemaBackfill(*saved) ||
				lists != 1 || statuses != 1 || budgets != 0 || updates != 1 {
				t.Fatalf("startup did not discover streaming with a pending budget check, error %v", err)
			}
			if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
				t.Fatal(err)
			}
			ms.waitByokBackfill()
			saved, err = LoadByokCredentials(dir)
			if err != nil || saved == nil || saved.NativeJSONSchemaProbeVersion != kitpolicy.Current().SchemaProbe.Current ||
				!saved.ReasoningBudgetSupported || budgets != 1 || !ms.ResolvePiModel("").ReasoningBudget {
				t.Fatal("expected a single successful budget backfill")
			}
			path := filepath.Join(dir, byokCredentialsFileName)
			before, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}
			refresh()
			after, err := os.Stat(path)
			if err != nil || !os.SameFile(before, after) || !before.ModTime().Equal(after.ModTime()) ||
				lists != 2 || statuses != 3 || budgets != 1 || updates != 1 {
				t.Fatalf("unchanged startup should only read metadata, lists=%d statuses=%d budgets=%d updates=%d", lists, statuses, budgets, updates)
			}
			saved, err = LoadByokCredentials(dir)
			if err != nil || saved == nil || saved.NativeJSONSchemaProbeVersion != kitpolicy.Current().SchemaProbe.Current || !saved.ReasoningBudgetSupported {
				t.Fatalf("startup lost a verified budget, error %v", err)
			}
		})
	}
}

func TestStartupByokMetadataRefreshClearsObsoleteBudget(t *testing.T) {
	useTestKit(t)
	dir := t.TempDir()
	creds := ByokCredentials{
		BaseURL: "http://localhost", Path: "/v1", Endpoint: "/chat/completions", Protocol: "openai-chat", ModelID: "demo",
		ThinkingControl:              piThinkingControlReasoningEffortNone,
		NativeJSONSchema:             piNativeJSONSchemaSupportedStreaming,
		NativeJSONSchemaProbeVersion: kitpolicy.Current().SchemaProbe.Current,
		ReasoningBudgetSupported:     true,
	}
	if err := SaveByokCredentials(dir, creds); err != nil {
		t.Fatal(err)
	}
	writeActiveByokSource(t, dir, creds.ModelID)
	client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		switch r.Method + " " + r.URL.Path {
		case "GET /v1/models":
			return &http.Response{StatusCode: http.StatusNotFound, Body: http.NoBody}, nil
		case "GET /v1/status":
			body := `{"service":"polystrata","concurrency":{"serving":2},"thinking_control":"none","structured_output":{"constrained_decoding":true,"stream_buffered":false}}`
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			return nil, errors.New("unexpected request")
		}
	})}
	ms := NewModelSource(ModelSourceOptions{StateDirectory: dir, HTTPClient: client})
	defer ms.Close()
	ms.StartStartupByokMetadataRefresh(t.Context(), nil)
	ms.waitByokBackfill()

	// LoadByokCredentials filters stale budget flags, so inspect the saved value directly.
	raw, err := os.ReadFile(filepath.Join(dir, byokCredentialsFileName))
	if err != nil {
		t.Fatal(err)
	}
	var saved ByokCredentials
	if err := json.Unmarshal(raw, &saved); err != nil {
		t.Fatal(err)
	}
	if saved.ThinkingControl != piThinkingControlNone || saved.NativeJSONSchema != piNativeJSONSchemaSupportedStreaming ||
		saved.NativeJSONSchemaProbeVersion != kitpolicy.Current().SchemaProbe.Current || saved.ReasoningBudgetSupported {
		t.Fatal("startup must clear the saved budget while preserving streaming support")
	}
}

func TestByokEngineForModel(t *testing.T) {
	dir := t.TempDir()
	if err := SaveByokCredentials(dir, ByokCredentials{
		BaseURL: "http://localhost", Path: "/v1", Endpoint: "/chat/completions",
		Protocol: "openai-chat", ModelID: "vendor/demo", Engine: "Strata",
	}); err != nil {
		t.Fatal(err)
	}
	ms := NewModelSource(ModelSourceOptions{StateDirectory: dir})
	defer ms.Close()
	for model, want := range map[string]string{
		"": "polystrata", "localmodels-byok/vendor/demo": "polystrata",
		"localmodels-byok/other": "", "localmodels-lib-demo/vendor/demo": "",
	} {
		if got := ms.ResolvePiModel(model).Engine; got != want {
			t.Errorf("ByokEngineForModel(%q) = %q, want %q", model, got, want)
		}
	}
}

func TestStartupByokMetadataRefreshSkipsPublicAndInactiveSources(t *testing.T) {
	useTestKit(t)
	for _, tc := range []struct{ mode, baseURL string }{
		{"byok", "https://api.example.com"},
		{"local", "http://localhost"},
		{"subscription", "http://localhost"},
		{"", "http://localhost"},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			dir := t.TempDir()
			if err := SaveByokCredentials(dir, ByokCredentials{
				BaseURL: tc.baseURL, Protocol: "openai-chat", Path: "/v1", Endpoint: "/chat/completions", ModelID: "demo",
			}); err != nil {
				t.Fatal(err)
			}
			if tc.mode == "byok" {
				writeActiveByokSource(t, dir, "demo")
			} else if tc.mode != "" {
				writeModelSourceJSON(t, dir, map[string]any{"schema": modelSourceSchema, "mode": tc.mode, "runtime": "pi"})
			}
			var calls atomic.Int32
			client := &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
				calls.Add(1)
				return nil, errors.New("unexpected metadata request")
			})}
			ms := NewModelSource(ModelSourceOptions{StateDirectory: dir, HTTPClient: client})
			defer ms.Close()
			ms.StartStartupByokMetadataRefresh(t.Context(), func() { t.Error("unexpected metadata update") })
			ms.waitByokBackfill()
			if calls.Load() != 0 {
				t.Fatalf("unexpected startup probes = %d", calls.Load())
			}
		})
	}
}

func TestStartupByokMetadataRefreshDiscardsStaleResults(t *testing.T) {
	useTestKit(t)
	for _, change := range []string{"endpoint", "model", "generation"} {
		t.Run(change, func(t *testing.T) {
			dir := t.TempDir()
			creds := ByokCredentials{
				BaseURL: "http://192.168.1.2", Protocol: "openai-chat", Path: "/v1",
				Endpoint: "/chat/completions", ModelID: "demo", ContextWindow: 32768,
			}
			if err := SaveByokCredentials(dir, creds); err != nil {
				t.Fatal(err)
			}
			writeActiveByokSource(t, dir, creds.ModelID)
			started, release := make(chan struct{}), make(chan struct{})
			client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.Path != "/v1/models" {
					return &http.Response{StatusCode: http.StatusNotFound, Body: http.NoBody}, nil
				}
				close(started)
				select {
				case <-r.Context().Done():
					return nil, r.Context().Err()
				case <-release:
				}
				body := `{"data":[{"id":"demo","max_model_len":65536,"supported_reasoning_efforts":["high"]}]}`
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
			})}
			ms := NewModelSource(ModelSourceOptions{StateDirectory: dir, HTTPClient: client})
			defer ms.Close()
			ms.StartStartupByokMetadataRefresh(t.Context(), func() { t.Error("stale update published") })
			select {
			case <-started:
			case <-time.After(5 * time.Second):
				t.Fatal("metadata request never started")
			}
			switch change {
			case "endpoint":
				creds.BaseURL = "http://192.168.1.3"
			case "model":
				creds.ModelID = "other"
			case "generation":
				ms.mu.Lock()
				ms.resetByokProbeStateLocked()
				ms.mu.Unlock()
			}
			if err := SaveByokCredentials(dir, creds); err != nil {
				t.Fatal(err)
			}
			close(release)
			ms.waitByokBackfill()
			saved, err := LoadByokCredentials(dir)
			if err != nil || saved == nil || saved.ModelID != creds.ModelID || saved.BaseURL != creds.BaseURL ||
				saved.ContextWindow != 32768 || len(saved.SupportedEfforts) != 0 {
				t.Fatalf("stale metadata overwrote the new configuration, error %v", err)
			}
		})
	}
}

func TestEnsureGatewayUpgradesLegacyBifrostByokToDirectPi(t *testing.T) {
	stateDir := t.TempDir()
	creds := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       "https://api.example.com",
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-legacy-key",
		ModelID:       "gpt-4o",
		ContextWindow: 128000,
		KeySaved:      true,
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	// Simulate an upgraded Computer still carrying a legacy Bifrost BYOK record.
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "byok",
		"runtime":       "claude",
		"runtime_model": "localmodels-byok",
		"model_label":   "gpt-4o",
		"gateway_url":   "http://127.0.0.1:18480",
		"environment": map[string]string{
			"CLAUDE_CONFIG_DIR": filepath.Join(stateDir, "byok-home", ".claude"),
		},
	})

	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir})
	defer ms.Close()

	if !ms.ReconcileOnStartup(t.Context()) {
		t.Fatal("expected ReconcileOnStartup to migrate legacy Bifrost BYOK state")
	}
	overlay := ReadOverlay(stateDir)
	if overlay == nil {
		t.Fatal("expected model-source.json after startup reconciliation")
	}
	if overlay.Mode != "byok" || overlay.Runtime != "pi" || overlay.RuntimeModel != "localmodels-byok/gpt-4o" || overlay.GatewayURL != "" {
		t.Fatalf("unexpected migrated overlay: %+v", overlay)
	}
	if overlay.Environment["PI_CODING_AGENT_DIR"] != ManagedPiDir(stateDir) {
		t.Fatalf("PI_CODING_AGENT_DIR = %q, want %q", overlay.Environment["PI_CODING_AGENT_DIR"], ManagedPiDir(stateDir))
	}
	if overlay.NeedsCleanup {
		t.Fatalf("expected NeedsCleanup=false after migration, got %+v", overlay)
	}

	// Second call is an immediate no-op.
	if ms.ReconcileOnStartup(t.Context()) {
		t.Fatal("expected second ReconcileOnStartup to be a no-op")
	}
	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("EnsureGateway error: %v", err)
	}
}

func TestReconcileOnStartupScrubsLegacyLocalModeAndKeepsSavedByok(t *testing.T) {
	stateDir := t.TempDir()
	creds := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       "https://api.example.com",
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-saved-byok",
		ModelID:       "deepseek/v4.1-flash",
		ContextWindow: 128000,
		KeySaved:      true,
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	// Legacy local-mode record carrying stale CODEX_HOME/CLAUDE_CONFIG_DIR and gateway_url.
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "local",
		"runtime":       "pi",
		"runtime_model": "localmodels-lib-qwen/Qwen",
		"gateway_url":   "http://127.0.0.1:18480",
		"environment": map[string]string{
			"CODEX_HOME":          filepath.Join(stateDir, "byok-home", ".codex"),
			"CLAUDE_CONFIG_DIR":   filepath.Join(stateDir, "byok-home", ".claude"),
			"PI_CODING_AGENT_DIR": filepath.Join(stateDir, "gateway-home", ".pi", "agent"),
		},
	})

	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir})
	defer ms.Close()

	if !ms.ReconcileOnStartup(t.Context()) {
		t.Fatal("expected ReconcileOnStartup to clean legacy local model-source.json")
	}
	overlay := ReadOverlay(stateDir)
	if overlay == nil || overlay.Mode != "local" || overlay.GatewayURL != "" || overlay.NeedsCleanup ||
		overlay.Environment["PI_CODING_AGENT_DIR"] != ManagedPiDir(stateDir) {
		t.Fatalf("unexpected cleaned local overlay: %+v", overlay)
	}
	// Saved BYOK provider is materialized inside unified models.json even while active mode is local.
	if !managedPiMatchesByok(stateDir, creds, "https://api.example.com/v1", "openai-completions") {
		t.Fatal("expected saved BYOK provider materialized in unified models.json during local startup reconcile")
	}
	if ms.ReconcileOnStartup(t.Context()) {
		t.Fatal("expected second local ReconcileOnStartup to be a no-op")
	}
}

func TestEnsureGatewayStartsInProcessProxyForCustomByokEndpointPath(t *testing.T) {
	var (
		mu       sync.Mutex
		seenPath string
		seenAuth string
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seenPath = r.URL.Path
		seenAuth = r.Header.Get("Authorization")
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"OK"}}]}`)
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	creds := ByokCredentials{
		Schema:           byokCredentialsSchema,
		Protocol:         "openai-chat",
		BaseURL:          upstream.URL,
		Path:             "/custom",
		Endpoint:         "/my-chat",
		APIKey:           "sk-custom-path",
		ModelID:          "custom-model",
		ContextWindow:    65536,
		ThinkingControl:  piThinkingControlNone,
		NativeJSONSchema: piNativeJSONSchemaUnsupported,
		KeySaved:         true,
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "byok",
		"runtime":       "pi",
		"runtime_model": "localmodels-byok/custom-model",
		"model_label":   "custom-model",
		"gateway_url":   nil,
		"environment": map[string]string{
			"PI_CODING_AGENT_DIR": ManagedPiDir(stateDir),
		},
	})

	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: upstream.Client()})
	defer ms.Close()

	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("EnsureGateway failed: %v", err)
	}
	overlay := ReadOverlay(stateDir)
	if overlay == nil || !strings.HasPrefix(overlay.GatewayURL, "http://127.0.0.1:") {
		t.Fatalf("expected loopback proxy gateway_url, got %+v", overlay)
	}
	if !gatewayAnswers(t.Context(), overlay.GatewayURL+"/health") {
		t.Fatalf("custom path proxy health check failed at %s", overlay.GatewayURL)
	}

	// Verify models.json points to the loopback proxy and requests rewrite to /custom/my-chat.
	raw, err := os.ReadFile(filepath.Join(ManagedPiDir(stateDir), "models.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc piModelsFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	provider := doc.Providers[byokPiProviderID]
	if provider.BaseURL != overlay.GatewayURL+"/v1" {
		t.Fatalf("models.json baseUrl = %q, want %q", provider.BaseURL, overlay.GatewayURL+"/v1")
	}

	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, provider.BaseURL+"/chat/completions", strings.NewReader(`{"model":"custom-model"}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer sk-custom-path")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("proxy status = %d, want 200", resp.StatusCode)
	}
	mu.Lock()
	gotPath, gotAuth := seenPath, seenAuth
	mu.Unlock()
	if gotPath != "/custom/my-chat" || gotAuth != "Bearer sk-custom-path" {
		t.Fatalf("upstream saw path=%q auth=%q, want /custom/my-chat and Bearer sk-custom-path", gotPath, gotAuth)
	}

	// Unknown paths are rejected by the proxy mux.
	badResp, err := http.Get(overlay.GatewayURL + "/admin/secrets")
	if err != nil {
		t.Fatal(err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusNotFound {
		t.Fatalf("disallowed path status = %d, want 404", badResp.StatusCode)
	}
}

func TestGatewayModeNamesTheManagedSourceARuntimeReaches(t *testing.T) {
	stateDir := t.TempDir()
	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir})
	if got := ms.GatewayMode("pi"); got != "" {
		t.Fatalf("mode without a saved source = %q, want empty", got)
	}
	for _, tc := range []struct {
		mode, home, runtime, want string
	}{
		{"byok", "byok-home", "pi", "byok"},
		{"local", "pi-home", "pi", "local"},
		{"local", "gateway-home", "pi", "local"},
		{"byok", "byok-home", "codex", ""},
		{"subscription", "byok-home", "pi", ""},
	} {
		t.Run(tc.mode+"/"+tc.home+"/"+tc.runtime, func(t *testing.T) {
			writeModelSourceJSON(t, stateDir, map[string]any{
				"schema":        modelSourceSchema,
				"mode":          tc.mode,
				"runtime":       "pi",
				"runtime_model": "localmodels-byok/gpt-4o",
				"gateway_url":   nil,
				"environment":   map[string]string{"PI_CODING_AGENT_DIR": filepath.Join(stateDir, tc.home, ".pi", "agent")},
			})
			if got := ms.GatewayMode(tc.runtime); got != tc.want {
				t.Fatalf("mode = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestEnsureGatewayFastPathDetectsCredentialChangesAndReconcileNormalizesLegacy(t *testing.T) {
	stateDir := t.TempDir()
	creds := ByokCredentials{
		Schema: byokCredentialsSchema, Protocol: "openai-chat",
		BaseURL: "https://api.example.com", Path: "/v1", Endpoint: "/chat/completions",
		APIKey: "sk-key-v1", ModelID: "gpt-4o", ContextWindow: 128000, KeySaved: true,
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir})
	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("initial EnsureGateway: %v", err)
	}
	// Rotate API key and context window in byok-credentials.json; fast path must rewrite models.json.
	creds.APIKey = "sk-key-v2"
	creds.ContextWindow = 256000
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("second EnsureGateway: %v", err)
	}
	providers := readManagedPiModels(ManagedPiDir(stateDir))
	gotByok := providers[byokPiProviderID]
	if gotByok.APIKey != "sk-key-v2" || len(gotByok.Models) != 1 || gotByok.Models[0].ContextWindow != 256000 {
		t.Fatalf("models.json not updated after credential change: %+v", gotByok)
	}

	// ReconcileOnStartup normalizes legacy 3-segment localmodels-library/ runtime_model.
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "local",
		"runtime":       "pi",
		"runtime_model": "localmodels-library/localmodels-lib-qwen3-4b/Qwen3-4B",
		"gateway_url":   nil,
		"environment":   map[string]string{"PI_CODING_AGENT_DIR": ManagedPiDir(stateDir)},
	})
	if changed := ms.ReconcileOnStartup(t.Context()); !changed {
		t.Fatal("expected ReconcileOnStartup to normalize legacy local runtime_model")
	}
	overlay := ReadOverlay(stateDir)
	if overlay == nil || overlay.RuntimeModel != "localmodels-lib-qwen3-4b/Qwen3-4B" {
		t.Fatalf("overlay after ReconcileOnStartup = %+v", overlay)
	}
}

func TestEnsureGatewaySkipsWriteWhenContextCanceled(t *testing.T) {
	stateDir := t.TempDir()
	creds := ByokCredentials{
		Schema: byokCredentialsSchema, Protocol: "openai-chat",
		BaseURL: "https://api.example.com", Path: "/custom/v1", Endpoint: "/chat/completions",
		APIKey: "sk-key-cancel", ModelID: "gpt-4o", ContextWindow: 128000, KeySaved: true,
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir})

	canceledCtx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := ms.EnsureGateway(canceledCtx, "pi"); !errors.Is(err, context.Canceled) {
		t.Fatalf("EnsureGateway(canceled) = %v, want context.Canceled", err)
	}
	if _, err := os.Stat(filepath.Join(ManagedPiDir(stateDir), "models.json")); !os.IsNotExist(err) {
		t.Fatalf("expected no models.json written after canceled EnsureGateway, stat err=%v", err)
	}
}

func TestEnsureGatewayForExplicitByokModelWorksInSubscriptionMode(t *testing.T) {
	stateDir := t.TempDir()
	creds := ByokCredentials{
		Schema: byokCredentialsSchema, Protocol: "openai-chat",
		BaseURL: "https://api.example.com", Path: "/custom/v1", Endpoint: "/custom/completions",
		APIKey: "sk-key-sub", ModelID: "gpt-5.4", ContextWindow: 128000, KeySaved: true,
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "subscription",
		"runtime":       "claude",
		"runtime_model": "claude-default",
		"gateway_url":   nil,
		"environment":   map[string]string{},
	})
	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir})
	defer ms.Close()

	// Without an explicit BYOK model, subscription mode skips BYOK proxy/profile setup.
	if err := ms.EnsureGatewayForModel(t.Context(), "pi", ""); err != nil {
		t.Fatalf("EnsureGatewayForModel(empty): %v", err)
	}
	if providers := readManagedPiModels(ManagedPiDir(stateDir)); len(providers) != 0 {
		t.Fatalf("expected no models.json written for non-BYOK call in subscription mode, got %+v", providers)
	}

	// An explicit localmodels-byok/* call in subscription mode must start the
	// custom-path loopback proxy and materialize localmodels-byok without
	// writing settings.json's default to paid BYOK.
	if err := ms.EnsureGatewayForModel(t.Context(), "pi", "localmodels-byok/gpt-5.4"); err != nil {
		t.Fatalf("EnsureGatewayForModel(explicit BYOK): %v", err)
	}
	providers := readManagedPiModels(ManagedPiDir(stateDir))
	entry, ok := providers[byokPiProviderID]
	if !ok || !strings.HasPrefix(entry.BaseURL, "http://127.0.0.1:") {
		t.Fatalf("expected proxy-backed BYOK entry in models.json, got %+v", entry)
	}
	if settings := readManagedPiSettings(ManagedPiDir(stateDir)); settings.DefaultProvider == byokPiProviderID {
		t.Fatalf("explicit BYOK in subscription mode must not hijack settings.json default: %+v", settings)
	}
}

func TestEnsureGatewayBackfillsLegacyPrivateByokThinkingControl(t *testing.T) {
	useTestKit(t)
	var propsCalls atomic.Int32
	var seenAuth atomic.Value
	propsGate := make(chan struct{})
	propsEntered := make(chan struct{}, 1)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/props" {
			propsCalls.Add(1)
			seenAuth.Store(r.Header.Get("Authorization"))
			select {
			case propsEntered <- struct{}{}:
			default:
			}
			<-propsGate
			_, _ = io.WriteString(w, `{"chat_template":"{%- set eff = reasoning_effort if reasoning_effort is defined else 0.9 -%}"}`)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	creds := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       upstream.URL,
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-llama-local",
		ModelID:       "inkling-2-mini",
		ContextWindow: 65536,
		KeySaved:      true,
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	piDir := ManagedPiDir(stateDir)
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "byok",
		"runtime":       "pi",
		"runtime_model": "localmodels-byok/inkling-2-mini",
		"model_label":   "inkling-2-mini",
		"gateway_url":   nil,
		"environment":   map[string]string{"PI_CODING_AGENT_DIR": piDir},
	})
	// Write a pre-upgrade models.json lacking thinkingLevelMap.off="none".
	if _, _, err := WriteByokPiProfile(stateDir, creds, upstream.URL+"/v1", "openai-completions"); err != nil {
		t.Fatal(err)
	}

	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: upstream.Client()})
	defer ms.Close()

	// EnsureGateway must return immediately without blocking the user turn on /props.
	started := time.Now()
	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("first EnsureGateway: %v", err)
	}
	if elapsed := time.Since(started); elapsed > 500*time.Millisecond {
		t.Fatalf("EnsureGateway blocked on backfill for %v, want immediate return", elapsed)
	}
	select {
	case <-propsEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("background /props backfill did not start")
	}
	close(propsGate)
	ms.waitByokBackfill()

	gotAuth, _ := seenAuth.Load().(string)
	if propsCalls.Load() != 1 || gotAuth != "Bearer sk-llama-local" {
		t.Fatalf("/props calls=%d auth=%q, want 1 and Bearer sk-llama-local", propsCalls.Load(), gotAuth)
	}
	loaded, err := LoadByokCredentials(stateDir)
	if err != nil {
		t.Fatalf("LoadByokCredentials: %v", err)
	}
	if loaded.ThinkingControl != piThinkingControlReasoningEffortNone {
		t.Fatalf("saved ThinkingControl = %q, want %q", loaded.ThinkingControl, piThinkingControlReasoningEffortNone)
	}
	model := readRawPiModelJSON(t, piDir, byokPiProviderID)
	levelMap, _ := model["thinkingLevelMap"].(map[string]any)
	if got, _ := levelMap["off"].(string); got != "none" {
		t.Fatalf("rewritten models.json thinkingLevelMap.off = %#v, want \"none\"", levelMap["off"])
	}

	// Second call must take the zero-network fast path.
	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("second EnsureGateway: %v", err)
	}
	ms.waitByokBackfill()
	if propsCalls.Load() != 1 {
		t.Fatalf("/props calls after second EnsureGateway = %d, want 1", propsCalls.Load())
	}
}

func TestEnsureGatewayBackfillsLegacyPrivateByokNativeJSONSchema(t *testing.T) {
	useTestKit(t)
	var propsCalls atomic.Int32
	var schemaCalls atomic.Int32
	var seenReasoningEffort atomic.Value
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/props":
			propsCalls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"chat_template":"{%- set eff = reasoning_effort if reasoning_effort is defined else 0.9 -%}"}`)
		case "/v1/chat/completions":
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if _, ok := body["response_format"]; ok {
				schemaCalls.Add(1)
				if eff, ok := body["reasoning_effort"]; ok {
					seenReasoningEffort.Store(eff)
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"{\"ok\":true}"}}]}`)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"OK"}}]}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	creds := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       upstream.URL,
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-llama-local",
		ModelID:       "inkling-2-mini",
		ContextWindow: 65536,
		KeySaved:      true,
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	piDir := ManagedPiDir(stateDir)
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "byok",
		"runtime":       "pi",
		"runtime_model": "localmodels-byok/inkling-2-mini",
		"model_label":   "inkling-2-mini",
		"gateway_url":   nil,
		"environment":   map[string]string{"PI_CODING_AGENT_DIR": piDir},
	})

	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: upstream.Client()})
	defer ms.Close()

	if ms.ResolvePiModel("localmodels-byok/inkling-2-mini").SupportsNativeJSONSchema(false) {
		t.Fatal("expected SupportsByokNativeJSONSchema=false before backfill")
	}

	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("first EnsureGateway: %v", err)
	}
	ms.waitByokBackfill()
	if propsCalls.Load() != 1 || schemaCalls.Load() != 1 {
		t.Fatalf("calls props=%d schema=%d, want 1 and 1", propsCalls.Load(), schemaCalls.Load())
	}
	if seenReasoningEffort.Load() != "low" || ms.ResolvePiModel("").ReasoningBudget {
		t.Fatal("a buffered reply must not enable the streaming reasoning budget")
	}
	loaded, err := LoadByokCredentials(stateDir)
	if err != nil {
		t.Fatalf("LoadByokCredentials: %v", err)
	}
	if loaded.NativeJSONSchema != piNativeJSONSchemaSupportedBuffered {
		t.Fatalf("saved NativeJSONSchema = %q, want %q", loaded.NativeJSONSchema, piNativeJSONSchemaSupportedBuffered)
	}
	if !ms.ResolvePiModel("localmodels-byok/inkling-2-mini").SupportsNativeJSONSchema(false) {
		t.Fatal("expected SupportsByokNativeJSONSchema(streaming=false)=true for buffered BYOK model")
	}
	if ms.ResolvePiModel("localmodels-byok/inkling-2-mini").SupportsNativeJSONSchema(true) {
		t.Fatal("expected SupportsByokNativeJSONSchema(streaming=true)=false for buffered BYOK model")
	}
	if !ms.ResolvePiModel("").SupportsNativeJSONSchema(false) {
		t.Fatal("expected SupportsByokNativeJSONSchema(empty, streaming=false)=true for active buffered BYOK model")
	}
	if ms.ResolvePiModel("localmodels-byok/other-model").SupportsNativeJSONSchema(false) {
		t.Fatal("expected SupportsByokNativeJSONSchema=false for mismatched BYOK model")
	}
	if ms.ResolvePiModel("localmodels-lib-foo/bar").SupportsNativeJSONSchema(false) {
		t.Fatal("expected SupportsByokNativeJSONSchema=false for non-BYOK model")
	}

	// Second call takes the zero-network fast path.
	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("second EnsureGateway: %v", err)
	}
	ms.waitByokBackfill()
	if propsCalls.Load() != 1 || schemaCalls.Load() != 1 {
		t.Fatalf("calls after second EnsureGateway props=%d schema=%d, want 1 and 1", propsCalls.Load(), schemaCalls.Load())
	}

	// Legacy "supported" value saved before streaming classification upgrades once in background.
	loaded.NativeJSONSchema = piNativeJSONSchemaLegacySupported
	if err := SaveByokCredentials(stateDir, *loaded); err != nil {
		t.Fatal(err)
	}
	ms2 := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: upstream.Client()})
	defer ms2.Close()
	if err := ms2.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("upgrade EnsureGateway: %v", err)
	}
	ms2.waitByokBackfill()
	upgraded, err := LoadByokCredentials(stateDir)
	if err != nil {
		t.Fatalf("LoadByokCredentials upgraded: %v", err)
	}
	if upgraded.NativeJSONSchema != piNativeJSONSchemaSupportedBuffered ||
		upgraded.NativeJSONSchemaProbeVersion != kitpolicy.Current().SchemaProbe.Current ||
		schemaCalls.Load() != 2 {
		t.Fatalf("upgraded NativeJSONSchema=%q probeVersion=%d schemaCalls=%d, want %q, %d, and 2",
			upgraded.NativeJSONSchema, upgraded.NativeJSONSchemaProbeVersion, schemaCalls.Load(),
			piNativeJSONSchemaSupportedBuffered, kitpolicy.Current().SchemaProbe.Current)
	}

	// Once saved at the current probe version, supported_buffered does not re-probe.
	ms3 := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: upstream.Client()})
	defer ms3.Close()
	if err := ms3.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("versioned EnsureGateway: %v", err)
	}
	ms3.waitByokBackfill()
	if schemaCalls.Load() != 2 {
		t.Fatalf("schemaCalls after versioned supported_buffered=%d, want 2", schemaCalls.Load())
	}

	// A stale supported_buffered saved without probe version re-probes once and records the version.
	upgraded.NativeJSONSchemaProbeVersion = 0
	if err := SaveByokCredentials(stateDir, *upgraded); err != nil {
		t.Fatal(err)
	}
	ms4 := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: upstream.Client()})
	defer ms4.Close()
	if err := ms4.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("stale buffered EnsureGateway: %v", err)
	}
	ms4.waitByokBackfill()
	reprobed, err := LoadByokCredentials(stateDir)
	if err != nil {
		t.Fatalf("LoadByokCredentials reprobed: %v", err)
	}
	if reprobed.NativeJSONSchemaProbeVersion != kitpolicy.Current().SchemaProbe.Current || schemaCalls.Load() != 3 {
		t.Fatalf("reprobed probeVersion=%d schemaCalls=%d, want %d and 3",
			reprobed.NativeJSONSchemaProbeVersion, schemaCalls.Load(), kitpolicy.Current().SchemaProbe.Current)
	}
}

func TestByokBackfillSingleflightTransientRetryAndPublicGuard(t *testing.T) {
	useTestKit(t)
	t.Run("concurrent_callers_share_singleflight_and_wait", func(t *testing.T) {
		var propsCalls atomic.Int32
		var schemaCalls atomic.Int32
		propsGate := make(chan struct{})
		propsEntered := make(chan struct{}, 1)
		schemaGate := make(chan struct{})
		schemaEntered := make(chan struct{}, 1)

		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/props":
				propsCalls.Add(1)
				select {
				case propsEntered <- struct{}{}:
				default:
				}
				<-propsGate
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"chat_template":"reasoning_effort"}`)
			case "/v1/chat/completions":
				schemaCalls.Add(1)
				select {
				case schemaEntered <- struct{}{}:
				default:
				}
				<-schemaGate
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"{\\\"ok\\\":\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"true}\"}}]}\n\ndata: [DONE]\n\n")
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer upstream.Close()

		stateDir := t.TempDir()
		creds := ByokCredentials{
			Schema:        byokCredentialsSchema,
			Protocol:      "openai-chat",
			BaseURL:       upstream.URL,
			Path:          "/v1",
			Endpoint:      "/chat/completions",
			APIKey:        "sk-singleflight",
			ModelID:       "model-a",
			ContextWindow: 65536,
			KeySaved:      true,
		}
		if err := SaveByokCredentials(stateDir, creds); err != nil {
			t.Fatal(err)
		}
		ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: upstream.Client()})
		defer ms.Close()

		var wg sync.WaitGroup
		for range 4 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				ms.backfillByokThinkingControl(t.Context(), creds)
			}()
		}
		select {
		case <-propsEntered:
		case <-time.After(3 * time.Second):
			close(propsGate)
			t.Fatal("timed out waiting for /props probe")
		}
		time.Sleep(25 * time.Millisecond)
		close(propsGate)
		wg.Wait()

		if propsCalls.Load() != 1 {
			t.Fatalf("concurrent thinking backfill made %d /props calls, want 1", propsCalls.Load())
		}
		loaded, err := LoadByokCredentials(stateDir)
		if err != nil || loaded.ThinkingControl != piThinkingControlReasoningEffortNone {
			t.Fatalf("loaded ThinkingControl = %+v (err=%v), want %q", loaded, err, piThinkingControlReasoningEffortNone)
		}

		for range 4 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				ms.backfillByokNativeJSONSchema(t.Context(), *loaded)
			}()
		}
		select {
		case <-schemaEntered:
		case <-time.After(3 * time.Second):
			close(schemaGate)
			t.Fatal("timed out waiting for schema probe")
		}
		time.Sleep(25 * time.Millisecond)
		close(schemaGate)
		wg.Wait()

		if schemaCalls.Load() != 1 {
			t.Fatalf("concurrent schema backfill made %d calls, want 1", schemaCalls.Load())
		}
		loaded, err = LoadByokCredentials(stateDir)
		if err != nil || loaded.NativeJSONSchema != piNativeJSONSchemaSupportedStreaming {
			t.Fatalf("loaded NativeJSONSchema = %+v (err=%v), want %q", loaded, err, piNativeJSONSchemaSupportedStreaming)
		}
	})

	t.Run("transient_empty_result_does_not_permanently_cache_probed_key", func(t *testing.T) {
		var propsAttempt atomic.Int32
		var schemaAttempt atomic.Int32
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/props":
				if propsAttempt.Add(1) == 1 {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"chat_template":"reasoning_effort"}`)
			case "/v1/chat/completions":
				if schemaAttempt.Add(1) == 1 {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"{\\\"ok\\\":true}\"}}]}\n\ndata: [DONE]\n\n")
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer upstream.Close()

		stateDir := t.TempDir()
		creds := ByokCredentials{
			Schema:        byokCredentialsSchema,
			Protocol:      "openai-chat",
			BaseURL:       upstream.URL,
			Path:          "/v1",
			Endpoint:      "/chat/completions",
			APIKey:        "sk-retry",
			ModelID:       "model-retry",
			ContextWindow: 65536,
			KeySaved:      true,
		}
		if err := SaveByokCredentials(stateDir, creds); err != nil {
			t.Fatal(err)
		}
		ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: upstream.Client()})
		defer ms.Close()

		// Attempt 1 sees transient HTTP 503 (empty outcome); must NOT poison probedKey.
		if updated, transientFailure := ms.backfillByokThinkingControl(t.Context(), creds); updated || !transientFailure {
			t.Fatalf("transient 503 /props = (updated=%v, transient=%v), want (false, true)", updated, transientFailure)
		}
		if !ms.needsByokThinkingBackfill(creds) {
			t.Fatal("transient /props failure permanently cached probedKey")
		}
		if updated, transientFailure := ms.backfillByokNativeJSONSchema(t.Context(), creds); updated || !transientFailure {
			t.Fatalf("transient 503 schema = (updated=%v, transient=%v), want (false, true)", updated, transientFailure)
		}
		if !ms.needsByokNativeJSONSchemaBackfill(creds) {
			t.Fatal("transient schema failure permanently cached probedKey")
		}

		// Attempt 2 retries and persists definitive results.
		if updated, transientFailure := ms.backfillByokThinkingControl(t.Context(), creds); !updated || transientFailure {
			t.Fatalf("retry /props = (updated=%v, transient=%v), want (true, false)", updated, transientFailure)
		}
		if updated, transientFailure := ms.backfillByokNativeJSONSchema(t.Context(), creds); !updated || transientFailure {
			t.Fatalf("retry schema = (updated=%v, transient=%v), want (true, false)", updated, transientFailure)
		}
		loaded, err := LoadByokCredentials(stateDir)
		if err != nil || loaded.ThinkingControl != piThinkingControlReasoningEffortNone ||
			loaded.NativeJSONSchema != piNativeJSONSchemaSupportedStreaming {
			t.Fatalf("retried credentials = %+v (err=%v)", loaded, err)
		}
	})

	t.Run("exponential_backoff_cooldown_prevents_per_turn_reprobing", func(t *testing.T) {
		var propsCalls atomic.Int32
		var schemaCalls atomic.Int32
		var failProbes atomic.Bool
		failProbes.Store(true)
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/props":
				propsCalls.Add(1)
				if failProbes.Load() {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"chat_template":"reasoning_effort"}`)
			case "/v1/chat/completions":
				schemaCalls.Add(1)
				if failProbes.Load() {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"{\\\"ok\\\":true}\"}}]}\n\ndata: [DONE]\n\n")
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer upstream.Close()

		stateDir := t.TempDir()
		creds := ByokCredentials{
			Schema:        byokCredentialsSchema,
			Protocol:      "openai-chat",
			BaseURL:       upstream.URL,
			Path:          "/v1",
			Endpoint:      "/chat/completions",
			APIKey:        "sk-backoff",
			ModelID:       "model-backoff",
			ContextWindow: 65536,
			KeySaved:      true,
		}
		if err := SaveByokCredentials(stateDir, creds); err != nil {
			t.Fatal(err)
		}
		var clockMu sync.Mutex
		now := time.Date(2026, 12, 9, 0, 0, 0, 0, time.UTC)
		advance := func(d time.Duration) {
			clockMu.Lock()
			now = now.Add(d)
			clockMu.Unlock()
		}
		ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: upstream.Client()})
		ms.now = func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return now
		}
		defer ms.Close()

		// Failure 1 triggers one probe and arms the initial 30s cooldown.
		if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokPiProviderID+"/model-backoff"); err != nil {
			t.Fatal(err)
		}
		ms.waitByokBackfill()
		if propsCalls.Load() != 1 || schemaCalls.Load() != 1 {
			t.Fatalf("after first failure: props=%d schema=%d, want 1/1", propsCalls.Load(), schemaCalls.Load())
		}

		// Subsequent turns within the 30s cooldown must NOT re-probe.
		advance(29 * time.Second)
		for range 3 {
			if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokPiProviderID+"/model-backoff"); err != nil {
				t.Fatal(err)
			}
		}
		ms.waitByokBackfill()
		if propsCalls.Load() != 1 || schemaCalls.Load() != 1 {
			t.Fatalf("during first cooldown: props=%d schema=%d, want 1/1", propsCalls.Load(), schemaCalls.Load())
		}

		// After 30s elapses, failure 2 probes once and doubles cooldown to 60s.
		advance(2 * time.Second)
		if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokPiProviderID+"/model-backoff"); err != nil {
			t.Fatal(err)
		}
		ms.waitByokBackfill()
		if propsCalls.Load() != 2 || schemaCalls.Load() != 2 {
			t.Fatalf("after second failure: props=%d schema=%d, want 2/2", propsCalls.Load(), schemaCalls.Load())
		}

		// Within the doubled 60s cooldown, turns still skip re-probing.
		advance(59 * time.Second)
		if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokPiProviderID+"/model-backoff"); err != nil {
			t.Fatal(err)
		}
		ms.waitByokBackfill()
		if propsCalls.Load() != 2 || schemaCalls.Load() != 2 {
			t.Fatalf("during second cooldown: props=%d schema=%d, want 2/2", propsCalls.Load(), schemaCalls.Load())
		}

		// Once cooldown expires and endpoint recovers, backfill succeeds and persists.
		failProbes.Store(false)
		advance(2 * time.Second)
		if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokPiProviderID+"/model-backoff"); err != nil {
			t.Fatal(err)
		}
		ms.waitByokBackfill()
		if propsCalls.Load() != 3 || schemaCalls.Load() != 3 {
			t.Fatalf("after recovery: props=%d schema=%d, want 3/3", propsCalls.Load(), schemaCalls.Load())
		}
		loaded, err := LoadByokCredentials(stateDir)
		if err != nil || loaded.ThinkingControl != piThinkingControlReasoningEffortNone ||
			loaded.NativeJSONSchema != piNativeJSONSchemaSupportedStreaming {
			t.Fatalf("recovered credentials = %+v (err=%v)", loaded, err)
		}
	})

	t.Run("backfill_profile_sync_serializes_with_settingsSyncMu", func(t *testing.T) {
		stateDir := t.TempDir()
		creds := ByokCredentials{
			Schema:          byokCredentialsSchema,
			Protocol:        "openai-chat",
			BaseURL:         "http://127.0.0.1:18100",
			Path:            "/v1",
			Endpoint:        "/chat/completions",
			APIKey:          "sk-sync",
			ModelID:         "model-sync",
			ContextWindow:   65536,
			ThinkingControl: piThinkingControlReasoningEffortNone,
			KeySaved:        true,
		}
		if err := SaveByokCredentials(stateDir, creds); err != nil {
			t.Fatal(err)
		}
		if err := WriteModelSourceState(stateDir, storedModelSourceFile{
			Schema:       modelSourceSchema,
			Mode:         "byok",
			Runtime:      "pi",
			RuntimeModel: byokPiProviderID + "/model-sync",
			Environment:  map[string]string{"PI_CODING_AGENT_DIR": ManagedPiDir(stateDir)},
		}); err != nil {
			t.Fatal(err)
		}
		ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir})
		defer ms.Close()

		// Hold settingsSyncMu read lock (simulating Library.Refresh) and confirm
		// syncByokProfileAfterBackfill waits for exclusive settingsSyncMu write lock.
		ms.settingsSyncMu.RLock()
		done := make(chan struct{})
		go func() {
			ms.syncByokProfileAfterBackfill(creds, 0)
			close(done)
		}()
		select {
		case <-done:
			ms.settingsSyncMu.RUnlock()
			t.Fatal("syncByokProfileAfterBackfill wrote settings.json without waiting for settingsSyncMu")
		case <-time.After(40 * time.Millisecond):
		}
		ms.settingsSyncMu.RUnlock()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Fatal("syncByokProfileAfterBackfill did not complete after releasing settingsSyncMu")
		}
	})

	t.Run("public_endpoint_never_receives_props_or_backfill_requests", func(t *testing.T) {
		var outgoing atomic.Int32
		client := &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				outgoing.Add(1)
				return nil, errors.New("unexpected network call to " + r.URL.String())
			}),
		}
		stateDir := t.TempDir()
		creds := ByokCredentials{
			Schema:        byokCredentialsSchema,
			Protocol:      "openai-chat",
			BaseURL:       "https://api.example.com",
			Path:          "/v1",
			Endpoint:      "/chat/completions",
			APIKey:        "sk-public-secret",
			ModelID:       "gpt-4o",
			ContextWindow: 128000,
			KeySaved:      true,
		}
		if err := SaveByokCredentials(stateDir, creds); err != nil {
			t.Fatal(err)
		}
		ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: client})
		defer ms.Close()

		if updated, failed := ms.backfillByokThinkingControl(t.Context(), creds); updated || failed {
			t.Fatalf("public thinking backfill = (updated=%v, failed=%v), want (false, false)", updated, failed)
		}
		if updated, failed := ms.backfillByokNativeJSONSchema(t.Context(), creds); updated || failed {
			t.Fatalf("public schema backfill = (updated=%v, failed=%v), want (false, false)", updated, failed)
		}
		if outgoing.Load() != 0 {
			t.Fatalf("public endpoint sent %d HTTP requests during backfill, want 0", outgoing.Load())
		}
	})

	t.Run("stale_backfill_failure_from_old_key_does_not_cooldown_new_key", func(t *testing.T) {
		oldProbeEntered := make(chan struct{})
		oldProbeRelease := make(chan struct{})
		var oldProbeOnce sync.Once
		var newKeyHealthy atomic.Bool
		var newKeyPropsCalls atomic.Int32
		var newKeySchemaCalls atomic.Int32

		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			auth := r.Header.Get("Authorization")
			switch r.URL.Path {
			case "/props":
				if auth == "Bearer sk-old-bad" {
					oldProbeOnce.Do(func() { close(oldProbeEntered) })
					<-oldProbeRelease
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				newKeyPropsCalls.Add(1)
				if !newKeyHealthy.Load() {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"chat_template":"reasoning_effort"}`)
			case "/v1/models":
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"data":[{"id":"model-gen","context_length":65536}]}`)
			case "/v1/chat/completions":
				var body map[string]any
				_ = json.NewDecoder(r.Body).Decode(&body)
				_, hasSchema := body["response_format"]
				if auth == "Bearer sk-old-bad" {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				if hasSchema {
					newKeySchemaCalls.Add(1)
					if !newKeyHealthy.Load() {
						w.WriteHeader(http.StatusServiceUnavailable)
						return
					}
					w.Header().Set("Content-Type", "text/event-stream")
					_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"{\\\"ok\\\":true}\"}}]}\n\ndata: [DONE]\n\n")
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"OK"}}]}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer upstream.Close()

		stateDir := t.TempDir()
		oldCreds := ByokCredentials{
			Schema:        byokCredentialsSchema,
			Protocol:      "openai-chat",
			BaseURL:       upstream.URL,
			Path:          "/v1",
			Endpoint:      "/chat/completions",
			APIKey:        "sk-old-bad",
			ModelID:       "model-gen",
			ContextWindow: 65536,
			KeySaved:      true,
		}
		if err := SaveByokCredentials(stateDir, oldCreds); err != nil {
			t.Fatal(err)
		}
		now := time.Date(2026, 12, 9, 0, 0, 0, 0, time.UTC)
		ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir, HTTPClient: upstream.Client()})
		ms.now = func() time.Time { return now }
		defer ms.Close()

		// Launch async backfill for old bad key and pause it inside /props.
		if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokPiProviderID+"/model-gen"); err != nil {
			t.Fatal(err)
		}
		select {
		case <-oldProbeEntered:
		case <-time.After(3 * time.Second):
			close(oldProbeRelease)
			t.Fatal("timed out waiting for old-key backfill probe")
		}

		// Save a new valid key via Apply while old-key backfill is still in flight.
		// Keep capability probes transiently 503 during Apply so the new key still
		// needs backfill right after Apply.
		if _, err := ms.Apply(t.Context(), ModelSourceApply{
			Mode:    "byok",
			Runtime: "pi",
			Byok: &wire.ByokConfigInput{
				BaseURL:  upstream.URL,
				Path:     "/v1",
				Endpoint: "/chat/completions",
				Protocol: "openai-chat",
				APIKey:   "sk-new-valid",
				ModelID:  "model-gen",
			},
		}); err != nil {
			close(oldProbeRelease)
			t.Fatalf("Apply with new key failed: %v", err)
		}

		// Release the stale old-key backfill so it completes with transientFailure=true.
		close(oldProbeRelease)
		ms.waitByokBackfill()

		// Stale failure from old generation must NOT record cooldown for the new generation.
		ms.mu.Lock()
		cooldownLen := len(ms.byokBackfillCooldown)
		ms.mu.Unlock()
		if cooldownLen != 0 {
			t.Fatalf("stale old-key failure recorded %d cooldown entries for newly applied key", cooldownLen)
		}

		// With zero clock advance, the next turn under the new valid key must
		// backfill immediately and persist its capabilities.
		newKeyHealthy.Store(true)
		propsBefore := newKeyPropsCalls.Load()
		schemaBefore := newKeySchemaCalls.Load()
		if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokPiProviderID+"/model-gen"); err != nil {
			t.Fatal(err)
		}
		ms.waitByokBackfill()
		if newKeyPropsCalls.Load() != propsBefore+1 || newKeySchemaCalls.Load() != schemaBefore+1 {
			t.Fatalf("expected immediate new-key backfill without cooldown: props %d->%d schema %d->%d",
				propsBefore, newKeyPropsCalls.Load(), schemaBefore, newKeySchemaCalls.Load())
		}
		loaded, err := LoadByokCredentials(stateDir)
		if err != nil || loaded == nil ||
			loaded.APIKey != "sk-new-valid" ||
			loaded.ThinkingControl != piThinkingControlReasoningEffortNone ||
			loaded.NativeJSONSchema != piNativeJSONSchemaSupportedStreaming {
			t.Fatalf("loaded new-key credentials = %+v (err=%v)", loaded, err)
		}

		// Calling scheduleByokBackfill with a pre-Apply generation must abort immediately
		// without running another probe or arming cooldown on the newer generation.
		propsBeforeStale := newKeyPropsCalls.Load()
		schemaBeforeStale := newKeySchemaCalls.Load()
		ms.mu.Lock()
		staleGen := ms.byokGeneration - 1
		ms.mu.Unlock()
		ms.scheduleByokBackfill(oldCreds, staleGen)
		ms.waitByokBackfill()
		if newKeyPropsCalls.Load() != propsBeforeStale || newKeySchemaCalls.Load() != schemaBeforeStale {
			t.Fatalf("stale expectedGen triggered probes: props %d->%d schema %d->%d",
				propsBeforeStale, newKeyPropsCalls.Load(), schemaBeforeStale, newKeySchemaCalls.Load())
		}
	})
}

func TestByokBackfillDefersBudgetUntilThinkingControlIsSaved(t *testing.T) {
	useTestKit(t)
	dir := t.TempDir()
	creds := ByokCredentials{
		BaseURL: "http://localhost", Path: "/v1", Endpoint: "/chat/completions", Protocol: "openai-chat", ModelID: "demo",
	}
	if err := SaveByokCredentials(dir, creds); err != nil {
		t.Fatal(err)
	}
	writeActiveByokSource(t, dir, creds.ModelID)
	var statuses, props, completions int
	client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		switch r.Method + " " + r.URL.Path {
		case "GET /v1/status":
			statuses++
			if statuses == 1 {
				return &http.Response{StatusCode: http.StatusServiceUnavailable, Body: http.NoBody}, nil
			}
			body := `{"service":"polystrata","thinking_control":"reasoning_effort_none","structured_output":{"constrained_decoding":true,"stream_buffered":false}}`
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
		case "GET /props":
			props++
			return &http.Response{StatusCode: http.StatusServiceUnavailable, Body: http.NoBody}, nil
		case "POST /v1/chat/completions":
			completions++
			var req map[string]any
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				return nil, err
			}
			if req["reasoning_effort"] != "low" || req["reasoning_budget_tokens"] != float64(StreamingReasoningBudgetTokens) {
				t.Error("expected a streaming budget probe")
			}
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": {"text/event-stream"}},
				Body:       io.NopCloser(strings.NewReader(`data: {"choices":[{"delta":{"content":"{\"ok\":true}"}}]}`)),
			}, nil
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			return nil, errors.New("unexpected request")
		}
	})}
	ms := NewModelSource(ModelSourceOptions{StateDirectory: dir, HTTPClient: client})
	defer ms.Close()
	if !ms.runByokBackfill(t.Context(), creds, ms.byokGeneration) {
		t.Fatal("expected a transient thinking control failure")
	}
	saved, err := LoadByokCredentials(dir)
	if err != nil || saved == nil || saved.ThinkingControl != "" || saved.NativeJSONSchema != piNativeJSONSchemaSupportedStreaming ||
		saved.NativeJSONSchemaProbeVersion != kitpolicy.Current().SchemaProbe.Streaming || saved.ReasoningBudgetSupported ||
		statuses != 2 || props != 1 || completions != 0 {
		t.Fatalf("expected streaming with budget pending, status=%d props=%d completions=%d error=%v", statuses, props, completions, err)
	}

	if ms.runByokBackfill(t.Context(), *saved, ms.byokGeneration) {
		t.Fatal("unexpected transient failure on retry")
	}
	saved, err = LoadByokCredentials(dir)
	if err != nil || saved == nil || saved.ThinkingControl != piThinkingControlReasoningEffortNone ||
		saved.NativeJSONSchema != piNativeJSONSchemaSupportedStreaming || saved.NativeJSONSchemaProbeVersion != kitpolicy.Current().SchemaProbe.Current ||
		!saved.ReasoningBudgetSupported || completions != 1 {
		t.Fatalf("expected one verified budget after reload, completions=%d error=%v", completions, err)
	}
}

func TestEnsureGatewayBackfillsByokReasoningBudget(t *testing.T) {
	useTestKit(t)
	for _, tc := range []struct {
		name       string
		status     int
		wantBudget bool
		wantCalls  int32
		wantRetry  bool
		listed     bool
	}{
		{"accepted", http.StatusOK, true, 1, false, false},
		{"rejected", http.StatusBadRequest, false, 2, false, false},
		{"timeout", 0, false, 2, true, false},
		{"request timeout", http.StatusRequestTimeout, false, 2, true, false},
		{"gateway timeout", http.StatusGatewayTimeout, false, 2, true, false},
		{"rate limited", http.StatusTooManyRequests, false, 1, true, false},
		{"unavailable", http.StatusServiceUnavailable, false, 1, true, false},
		{"listed low accepted", http.StatusOK, true, 1, false, true},
		{"listed low rejected", http.StatusBadRequest, false, 2, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.Path == "/v1/status" {
					return &http.Response{StatusCode: http.StatusNotFound, Body: http.NoBody}, nil
				}
				var body map[string]any
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					return nil, err
				}
				budget, present := body["reasoning_budget_tokens"]
				if calls.Add(1) == 1 {
					if budget != float64(StreamingReasoningBudgetTokens) || body["reasoning_effort"] != "low" {
						t.Error("missing live reasoning budget on streaming upgrade")
					}
					if tc.status == 0 {
						return nil, context.DeadlineExceeded
					}
					if tc.status != http.StatusOK {
						return &http.Response{StatusCode: tc.status, Body: http.NoBody}, nil
					}
				} else {
					want := "none"
					if tc.listed {
						want = "low"
					}
					if present || body["reasoning_effort"] != want {
						t.Errorf("unexpected fallback, want %q without a budget", want)
					}
				}
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": {"text/event-stream"}},
					Body:       io.NopCloser(strings.NewReader(`data: {"choices":[{"delta":{"content":"{\"ok\":true}"}}]}`)),
				}, nil
			})}
			dir := t.TempDir()
			creds := ByokCredentials{
				Protocol: "openai-chat", BaseURL: "http://localhost", Path: "/v1",
				Endpoint: "/chat/completions", ModelID: "demo",
				ThinkingControl:              piThinkingControlReasoningEffortNone,
				NativeJSONSchema:             piNativeJSONSchemaSupportedStreaming,
				NativeJSONSchemaProbeVersion: kitpolicy.Current().SchemaProbe.Streaming,
			}
			if tc.listed {
				creds.ThinkingControl = piThinkingControlNone
				creds.SupportedEfforts = []string{"none", "low"}
				creds.NativeJSONSchemaProbeVersion = 3 // Persisted before explicit low verification.
			}
			if err := SaveByokCredentials(dir, creds); err != nil {
				t.Fatal(err)
			}
			ms := NewModelSource(ModelSourceOptions{StateDirectory: dir, HTTPClient: client})
			defer ms.Close()
			model := byokPiProviderID + "/demo"
			if ms.ResolvePiModel(model).ReasoningBudget {
				t.Fatal("existing streaming capability alone must not authorize the new field")
			}
			for range 2 {
				if err := ms.EnsureGatewayForModel(t.Context(), "pi", model); err != nil {
					t.Fatal(err)
				}
				ms.waitByokBackfill()
			}
			if !ms.ResolvePiModel(model).SupportsNativeJSONSchema(true) || ms.ResolvePiModel(model).ReasoningBudget != tc.wantBudget ||
				ms.ResolvePiModel(byokPiProviderID+"/other").ReasoningBudget || calls.Load() != tc.wantCalls {
				t.Fatalf("streaming=%v budget=%v calls=%d", ms.ResolvePiModel(model).SupportsNativeJSONSchema(true), ms.ResolvePiModel(model).ReasoningBudget, calls.Load())
			}
			loaded, err := LoadByokCredentials(dir)
			if err != nil || loaded == nil || needsByokNativeJSONSchemaReprobe(*loaded) != tc.wantRetry {
				t.Fatalf("only a transient failure should leave the probe pending: %v", err)
			}
		})
	}
}

func TestByokBudgetProbeIndependentFallbackDeadline(t *testing.T) {
	useTestKit(t)
	synctest.Test(t, func(t *testing.T) {
		var requests []string
		var acceptBudget bool
		client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			body := `{"data":[]}`
			switch r.URL.Path {
			case "/props":
				body = `{"chat_template":"reasoning_effort"}`
			case "/v1/chat/completions":
				var req map[string]any
				if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
					return nil, err
				}
				if req["response_format"] == nil {
					body = `{"choices":[]}`
					break
				}
				deadline, ok := r.Context().Deadline()
				if !ok || time.Until(deadline) != byokNativeSchemaProbeTimeout {
					t.Errorf("schema probe %v has %v left", req["reasoning_effort"], time.Until(deadline))
				}
				effort, _ := req["reasoning_effort"].(string)
				requests = append(requests, effort)
				if req["reasoning_budget_tokens"] != nil && !acceptBudget {
					if req["model"] == "strict" {
						time.Sleep(byokNativeSchemaProbeTimeout - time.Second)
						return &http.Response{StatusCode: http.StatusBadRequest, Body: http.NoBody}, nil
					}
					<-r.Context().Done()
					return nil, r.Context().Err()
				}
				time.Sleep(byokNativeSchemaProbeTimeout - time.Second)
				if err := r.Context().Err(); err != nil {
					return nil, err
				}
				body = `data: {"choices":[{"delta":{"content":"{\"ok\":true}"}}]}`
			}
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
		})}
		dir := t.TempDir()
		ms := NewModelSource(ModelSourceOptions{StateDirectory: dir, HTTPClient: client})
		defer ms.Close()
		check := func(model string, version int, budget bool) {
			t.Helper()
			saved, err := LoadByokCredentials(dir)
			if err != nil || saved == nil || saved.ModelID != model ||
				saved.NativeJSONSchema != piNativeJSONSchemaSupportedStreaming ||
				saved.NativeJSONSchemaProbeVersion != version || saved.ReasoningBudgetSupported != budget {
				t.Fatalf("%s: expected streaming schema version %d with budget=%v (err=%v)", model, version, budget, err)
			}
			want := "low,none"
			if budget {
				want = "low"
			}
			if got := strings.Join(requests, ","); got != want {
				t.Fatalf("schema requests = %q, want %q", got, want)
			}
			requests = nil
		}
		for _, model := range []string{"fresh", "strict", "switched"} {
			input := wire.ByokConfigInput{
				BaseURL: "http://localhost", Path: "/v1", Endpoint: "/chat/completions",
				Protocol: "openai-chat", ModelID: model,
			}
			if _, err := ms.Apply(t.Context(), ModelSourceApply{Mode: "byok", Runtime: "pi", Byok: &input}); err != nil {
				t.Fatal(err)
			}
			if model == "strict" {
				check(model, kitpolicy.Current().SchemaProbe.Current, false)
				continue
			}
			check(model, kitpolicy.Current().SchemaProbe.Streaming, false)
		}
		backfill := func() {
			t.Helper()
			if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokPiProviderID+"/switched"); err != nil {
				t.Fatal(err)
			}
			ms.waitByokBackfill()
		}
		time.Sleep(byokBackfillInitialBackoff)
		backfill()
		check("switched", kitpolicy.Current().SchemaProbe.Streaming, false)
		acceptBudget = true
		backfill()
		if len(requests) != 0 {
			t.Fatal("a successful fallback must not bypass the budget retry cooldown")
		}
		time.Sleep(byokBackfillInitialBackoff)
		backfill()
		check("switched", kitpolicy.Current().SchemaProbe.Current, true)
	})
}

func TestByokBudgetProbeStopsOnParentCancellation(t *testing.T) {
	useTestKit(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	calls := 0
	client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		cancel()
		return nil, context.DeadlineExceeded
	})}
	probeByokSchemaWithStatus(ctx, client, ByokEndpoint{
		BaseURL: "http://localhost", Protocol: "openai-chat", ModelID: "demo", Private: true,
	}, piThinkingControlReasoningEffortNone, "")
	if calls != 1 {
		t.Fatalf("schema calls = %d, want no fallback after cancellation", calls)
	}
}

func TestApplyByokReasoningBudgetTimeoutPreservesOnlyMatchingStream(t *testing.T) {
	useTestKit(t)
	dir := t.TempDir()
	creds := ByokCredentials{
		Protocol: "openai-chat", BaseURL: "http://localhost", Path: "/v1",
		Endpoint: "/chat/completions", ModelID: "demo",
		NativeJSONSchema: piNativeJSONSchemaSupportedStreaming,
	}
	var props string
	client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		body := `{"data":[]}`
		switch r.URL.Path {
		case "/props":
			body = props
		case "/v1/chat/completions":
			var req map[string]any
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				return nil, err
			}
			if req["response_format"] != nil {
				return &http.Response{StatusCode: http.StatusRequestTimeout, Body: http.NoBody}, nil
			}
			if req["reasoning_budget_tokens"] != nil {
				t.Error("ordinary connection check sent a reasoning budget")
			}
			body = `{"choices":[]}`
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	ms := NewModelSource(ModelSourceOptions{StateDirectory: dir, HTTPClient: client})
	defer ms.Close()
	for _, tc := range []struct {
		model, previousControl, template string
		wantStream                       bool
	}{
		{"demo", piThinkingControlReasoningEffortNone, "reasoning_effort", true},
		{"other", piThinkingControlReasoningEffortNone, "reasoning_effort", false},
		{"demo", piThinkingControlQwenChatTemplate, "", false},
	} {
		creds.ThinkingControl = tc.previousControl
		if err := SaveByokCredentials(dir, creds); err != nil {
			t.Fatal(err)
		}
		props = `{"chat_template":"` + tc.template + `"}`
		input := wire.ByokConfigInput{
			BaseURL: creds.BaseURL, Path: creds.Path, Endpoint: creds.Endpoint,
			Protocol: creds.Protocol, ModelID: tc.model,
		}
		if _, err := ms.Apply(t.Context(), ModelSourceApply{Mode: "byok", Runtime: "pi", Byok: &input}); err != nil {
			t.Fatal(err)
		}
		if ms.ResolvePiModel("").SupportsNativeJSONSchema(true) != tc.wantStream || ms.ResolvePiModel("").ReasoningBudget {
			t.Fatalf("unexpected capabilities after timeout for %s with %q", tc.model, tc.template)
		}
	}
}

func TestByokListedLowWaitsForThinkingControl(t *testing.T) {
	useTestKit(t)
	for _, binary := range []bool{false, true} {
		name := "no template"
		if binary {
			name = "binary template"
		}
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			creds := ByokCredentials{
				BaseURL: "http://localhost", Path: "/v1", Endpoint: "/chat/completions", Protocol: "openai-chat", ModelID: "demo",
				SupportedEfforts: []string{"none", "low"},
			}
			if err := SaveByokCredentials(dir, creds); err != nil {
				t.Fatal(err)
			}
			writeActiveByokSource(t, dir, creds.ModelID)
			var ready bool
			var schemas, budgets int
			client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				switch r.URL.Path {
				case "/props":
					if !ready {
						return &http.Response{StatusCode: http.StatusServiceUnavailable, Body: http.NoBody}, nil
					}
					if binary {
						body := `{"chat_template":"{%- if enable_thinking is defined and enable_thinking is false -%}"}`
						return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
					}
				case "/v1/chat/completions":
					schemas++
					var payload map[string]any
					if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
						return nil, err
					}
					if !ready && (payload["reasoning_effort"] != nil || payload["reasoning_budget_tokens"] != nil) {
						t.Error("used effort before discovering control")
					}
					if ready && binary {
						kwargs, _ := payload["chat_template_kwargs"].(map[string]any)
						if kwargs["enable_thinking"] != false || payload["reasoning_effort"] != nil {
							t.Error("did not recheck schema with the binary template")
						}
					}
					if payload["reasoning_budget_tokens"] != nil {
						budgets++
						return &http.Response{StatusCode: http.StatusBadRequest, Body: http.NoBody}, nil
					}
					return &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Content-Type": {"text/event-stream"}}, Body: io.NopCloser(strings.NewReader(`data: {"choices":[{"delta":{"content":"{\"ok\":true}"}}]}`))}, nil
				}
				return &http.Response{StatusCode: http.StatusNotFound, Body: http.NoBody}, nil
			})}
			ms := NewModelSource(ModelSourceOptions{StateDirectory: dir, HTTPClient: client})
			defer ms.Close()
			for i := range 4 {
				ready = i >= 2
				saved, err := LoadByokCredentials(dir)
				if err != nil || saved == nil {
					t.Fatal("missing credentials")
				}
				if failed := ms.runByokBackfill(t.Context(), *saved, ms.byokGeneration); failed == ready {
					t.Fatalf("unexpected backfill result on cycle %d", i)
				}
				if !ready && (budgets != 0 || schemas != 1 || ms.ResolvePiModel("").SupportsStreamingLow(false)) {
					t.Fatalf("pending control: schemas=%d budgets=%d", schemas, budgets)
				}
			}
			if binary {
				if budgets != 0 || schemas != 2 || ms.ResolvePiModel("").SupportsStreamingLow(true) {
					t.Fatalf("binary template: schemas=%d budgets=%d", schemas, budgets)
				}
			} else if budgets != 1 || schemas != 3 || !ms.ResolvePiModel("").SupportsStreamingLow(true) || ms.ResolvePiModel("").ReasoningBudget {
				t.Fatalf("cached rejection: schemas=%d budgets=%d", schemas, budgets)
			}
		})
	}
}
