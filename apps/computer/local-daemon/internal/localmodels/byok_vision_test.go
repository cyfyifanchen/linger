package localmodels

import (
	"bytes"
	"encoding/json"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func byokVisionCredentials() ByokCredentials {
	return ByokCredentials{
		Protocol: "openai-chat", BaseURL: "https://api.example.com", Path: "/v1", Endpoint: "/chat/completions",
		ModelID: "demo", APIKey: "fixture", ContextWindow: 65536,
	}
}

func TestByokLegacyInputRepair(t *testing.T) {
	dir := t.TempDir()
	creds := byokVisionCredentials()
	if err := SaveByokCredentials(dir, creds); err != nil {
		t.Fatal(err)
	}
	base, api, _ := DirectPiByokTarget(creds)
	entry := buildByokProviderEntry(creds, base, api)
	entry.Models[0].Input = []string{"text", "image"}
	piDir := ManagedPiDir(dir)
	if err := writePrivateJSON(filepath.Join(piDir, "models.json"), piModelsFile{Providers: map[string]piProviderEntry{byokPiProviderID: entry}}); err != nil {
		t.Fatal(err)
	}
	ms := NewModelSource(ModelSourceOptions{StateDirectory: dir})
	defer ms.Close()
	if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokPiProviderID+"/demo"); err != nil {
		t.Fatal(err)
	}
	assertPiInput(t, dir, byokPiProviderID, []string{"text"})
}

func TestByokVisionPersistence(t *testing.T) {
	dir := t.TempDir()
	yes, no := true, false
	creds := byokVisionCredentials()
	ms := NewModelSource(ModelSourceOptions{StateDirectory: dir})
	defer ms.Close()
	for _, tc := range []struct {
		state  ByokVision
		vision bool
	}{
		{ByokVision{}, false},
		{ByokVision{Owner: &yes}, true},
		{ByokVision{Owner: &no}, false},
	} {
		creds.Vision = tc.state
		if err := SaveByokCredentials(dir, creds); err != nil {
			t.Fatal(err)
		}
		input := &wire.ByokConfigInput{Protocol: creds.Protocol, BaseURL: creds.BaseURL, Path: creds.Path, Endpoint: creds.Endpoint, ModelID: creds.ModelID, APIKey: creds.APIKey}
		endpoint, err := ResolveByokEndpoint(dir, input, true, true)
		if err != nil || endpoint.Vision.enabled() != tc.vision || (endpoint.Vision.Owner == nil) != (tc.state.Owner == nil) {
			t.Fatalf("failed to restore saved capability, vision=%v error=%v", tc.vision, err)
		}
		for _, change := range []func(*wire.ByokConfigInput){
			func(in *wire.ByokConfigInput) { in.ModelID = "other" },
			func(in *wire.ByokConfigInput) { in.BaseURL = "https://other.example.com" },
			func(in *wire.ByokConfigInput) { in.Path = "/v2" },
			func(in *wire.ByokConfigInput) { in.Endpoint = "/other" },
			func(in *wire.ByokConfigInput) { in.Protocol = "anthropic" },
			func(in *wire.ByokConfigInput) { in.APIKey = "different" },
		} {
			other := *input
			change(&other)
			ep, err := ResolveByokEndpoint(dir, &other, true, true)
			if err != nil || ep.Vision != (ByokVision{}) {
				t.Fatalf("vision crossed an identity change: %v", err)
			}
		}
		if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokPiProviderID+"/demo"); err != nil {
			t.Fatal(err)
		}
		assertPiInput(t, dir, byokPiProviderID, piInput(tc.vision))
	}
}

func TestApplyByokVision(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"output":[{"type":"message"}]}`)
	}))
	defer server.Close()
	dir := t.TempDir()
	ms := NewModelSource(ModelSourceOptions{StateDirectory: dir, HTTPClient: server.Client()})
	defer ms.Close()
	const key = "private-vision-fixture"
	for _, tc := range []struct {
		model  string
		choice *bool
		want   bool
	}{
		{"first", nil, false},
		{"first", new(true), true},
		{"first", nil, true},
		{"second", nil, false},
		{"third", new(true), true},
		{"third", new(false), false},
	} {
		status, err := ms.Apply(t.Context(), ModelSourceApply{
			Mode: "byok", Runtime: "pi",
			Byok: &wire.ByokConfigInput{
				Protocol: "openai-responses", BaseURL: server.URL, Path: "/v1", Endpoint: "/responses",
				ModelID: tc.model, APIKey: key, SupportsVision: tc.choice,
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		saved, err := ms.Status(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		for _, result := range []wire.ModelSourceStatus{status, saved} {
			data, err := json.Marshal(result)
			if err != nil || bytes.Contains(data, []byte(key)) || bytes.Contains(data, []byte("api_key")) {
				t.Fatal("expected redacted status")
			}
			if result.Byok.SupportsVision == nil || *result.Byok.SupportsVision != tc.want {
				t.Fatalf("expected vision=%t for %s", tc.want, tc.model)
			}
		}
		assertPiInput(t, dir, byokPiProviderID, piInput(tc.want))
	}
}

func TestByokVisionEffectiveProfile(t *testing.T) {
	for _, tc := range []struct {
		name            string
		vision          bool
		override, model map[string]any
	}{
		{"stale opt-in", false, map[string]any{"input": piInput(true)}, nil},
		{"stale opt-out", true, map[string]any{"input": piInput(false)}, nil},
		{"null input", true, map[string]any{"input": nil}, nil},
		{"folded input", false, map[string]any{"Input": piInput(true)}, nil},
		{"null route", true, nil, map[string]any{"baseUrl": nil}},
		{"null protocol", false, nil, map[string]any{"api": nil}},
		{"folded route", false, nil, map[string]any{"baseURL": "https://old.example.com", "API": nil}},
		{"stale route", true, nil, map[string]any{"baseUrl": "https://old.example.com/v1"}},
		{"stale protocol", false, nil, map[string]any{"api": "openai-responses"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			creds := byokVisionCredentials()
			creds.Vision.Owner = &tc.vision
			if err := SaveByokCredentials(dir, creds); err != nil {
				t.Fatal(err)
			}
			base, api, _ := DirectPiByokTarget(creds)
			path := filepath.Join(ManagedPiDir(dir), "models.json")
			raw, err := json.Marshal(buildByokProviderEntry(creds, base, api))
			if err != nil {
				t.Fatal(err)
			}
			var provider map[string]any
			if err := json.Unmarshal(raw, &provider); err != nil {
				t.Fatal(err)
			}
			override := map[string]any{"name": "My label", "contextWindow": 32768}
			maps.Copy(override, tc.override)
			provider["modelOverrides"] = map[string]any{"demo": override, "other": map[string]any{"input": piInput(true)}}
			maps.Copy(provider["models"].([]any)[0].(map[string]any), tc.model)
			if err := writePrivateJSON(path, map[string]any{"providers": map[string]any{byokPiProviderID: provider}}); err != nil {
				t.Fatal(err)
			}
			if managedPiMatchesByok(dir, creds, base, api) {
				t.Fatal("warm path accepted stale effective Pi settings")
			}
			ms := NewModelSource(ModelSourceOptions{StateDirectory: dir})
			defer ms.Close()
			if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokPiProviderID+"/demo"); err != nil {
				t.Fatal(err)
			}
			if !managedPiMatchesByok(dir, creds, base, api) {
				t.Fatal("repair did not converge")
			}
			assertPiInput(t, dir, byokPiProviderID, piInput(tc.vision))
			doc, err := readStrictPiModelsDoc(path)
			if err != nil {
				t.Fatal(err)
			}
			var repaired struct {
				Models         []map[string]any
				ModelOverrides map[string]map[string]any
			}
			if err := json.Unmarshal(doc.rawProviders[byokPiProviderID], &repaired); err != nil {
				t.Fatal(err)
			}
			_, hasBase := repaired.Models[0]["baseUrl"]
			_, hasAPI := repaired.Models[0]["api"]
			_, hasInput := repaired.ModelOverrides["demo"]["input"]
			if hasBase || hasAPI || hasInput {
				t.Fatal("Pi overrides still shadow the managed model")
			}
			if repaired.ModelOverrides["demo"]["name"] != "My label" || repaired.ModelOverrides["demo"]["contextWindow"] != float64(32768) || repaired.ModelOverrides["other"]["input"] == nil {
				t.Fatal("lost unrelated user overrides")
			}
		})
	}
}

func TestByokVisionStartupRepair(t *testing.T) {
	for _, mode := range []string{"byok", "subscription"} {
		t.Run(mode, func(t *testing.T) {
			dir := t.TempDir()
			piDir := ManagedPiDir(dir)
			creds := byokVisionCredentials()
			if mode == "subscription" {
				if err := SaveByokCredentials(dir, creds); err != nil {
					t.Fatal(err)
				}
				if err := writePrivateJSON(filepath.Join(piDir, "settings.json"), piSettingsFile{DefaultProvider: "remote", DefaultModel: "paid"}); err != nil {
					t.Fatal(err)
				}
			}
			writeModelSourceJSON(t, dir, map[string]any{
				"schema": modelSourceSchema, "mode": mode, "runtime": "pi",
				"runtime_model": byokPiProviderID + "/demo",
				"environment":   map[string]string{"PI_CODING_AGENT_DIR": piDir},
			})
			base, api, _ := DirectPiByokTarget(creds)
			entry := buildByokProviderEntry(creds, base, api)
			entry.Models[0].Input = piInput(true)
			entry.ModelOverrides = json.RawMessage(`{"demo":{"input":["text","image"]}}`)
			writeLegacy := func() {
				t.Helper()
				if err := writePrivateJSON(filepath.Join(piDir, "models.json"), piModelsFile{Providers: map[string]piProviderEntry{byokPiProviderID: entry}}); err != nil {
					t.Fatal(err)
				}
			}
			writeLegacy()
			ms := NewModelSource(ModelSourceOptions{StateDirectory: dir})
			defer ms.Close()
			ms.ReconcileOnStartup(t.Context())
			assertPiInput(t, dir, byokPiProviderID, piInput(false))
			if mode == "subscription" {
				if got := readManagedPiSettings(piDir); got.DefaultProvider != "remote" || got.DefaultModel != "paid" {
					t.Fatal("startup changed subscription default")
				}
				if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
					t.Fatal(err)
				}
			} else {
				// A legacy write after startup must also be repaired at launch.
				writeLegacy()
				if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokPiProviderID+"/demo"); err != nil {
					t.Fatal(err)
				}
			}
			assertPiInput(t, dir, byokPiProviderID, piInput(false))
			if readManagedPiModels(piDir)[byokPiProviderID].hasInputOverride("demo") {
				t.Fatal("a legacy input override survived repair")
			}
		})
	}
}

func TestByokVisionAliasRepair(t *testing.T) {
	const alias = "localmodels-byok-vendor"
	for _, tc := range []struct {
		name  string
		saved bool
		owner *bool
	}{
		{"subscription", true, nil},
		{"orphan", false, nil},
		{"canonical opt-in", true, new(true)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			piDir := ManagedPiDir(dir)
			creds := byokVisionCredentials()
			creds.Vision.Owner = tc.owner
			mode, runtime, model := "byok", "pi", alias+"/demo"
			if tc.saved {
				mode, runtime, model = "subscription", "codex", ""
				if err := SaveByokCredentials(dir, creds); err != nil {
					t.Fatal(err)
				}
			}
			writeModelSourceJSON(t, dir, map[string]any{
				"schema": modelSourceSchema, "mode": mode, "runtime": runtime,
				"runtime_model": model, "environment": map[string]string{},
			})
			base, api, _ := DirectPiByokTarget(creds)
			stale := buildByokProviderEntry(creds, base, api)
			stale.Models[0].Input = piInput(true)
			stale.ModelOverrides = json.RawMessage(`{"demo":{"input":["text","image"]}}`)
			overrideOnly := buildByokProviderEntry(creds, base, api)
			overrideOnly.Models[0].Input = piInput(false)
			overrideOnly.ModelOverrides = stale.ModelOverrides
			write := func(providers map[string]piProviderEntry) {
				t.Helper()
				providers[alias] = stale
				providers["localmodels-byok-other"] = overrideOnly
				providers["remote"] = stale
				if err := writePrivateJSON(filepath.Join(piDir, "models.json"), piModelsFile{Providers: providers}); err != nil {
					t.Fatal(err)
				}
			}
			check := func() {
				t.Helper()
				for _, id := range []string{alias, "localmodels-byok-other"} {
					assertPiInput(t, dir, id, piInput(false))
					if readManagedPiModels(piDir)[id].hasInputOverride("demo") {
						t.Fatalf("%s kept its image override", id)
					}
				}
				assertPiInput(t, dir, "remote", piInput(true))
				if tc.saved {
					assertPiInput(t, dir, byokPiProviderID, piInput(creds.Vision.enabled()))
				}
			}

			// Startup sees only aliases, with no canonical provider to trigger repair.
			write(make(map[string]piProviderEntry))
			ms := NewModelSource(ModelSourceOptions{StateDirectory: dir})
			defer ms.Close()
			ms.ReconcileOnStartup(t.Context())
			check()

			// At launch the canonical provider may already be a warm match.
			write(readManagedPiModels(piDir))
			if err := ms.EnsureGatewayForModel(t.Context(), "pi", alias+"/demo"); err != nil {
				t.Fatal(err)
			}
			check()
		})
	}
}

func TestByokVisionRetainsManualResources(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodGet {
			_, _ = io.WriteString(w, `{"data":[{"id":"demo","max_model_len":131072}]}`)
			return
		}
		_, _ = io.WriteString(w, `{"output":[{"type":"message"}]}`)
	}))
	defer server.Close()
	dir := t.TempDir()
	ms := NewModelSource(ModelSourceOptions{StateDirectory: dir, HTTPClient: server.Client()})
	defer ms.Close()
	input := wire.ByokConfigInput{
		Protocol: "openai-responses", BaseURL: server.URL, Path: "/v1", Endpoint: "/responses",
		ModelID: "demo", APIKey: "fixture", ContextWindow: new(uint64(32768)), Concurrency: new(uint64(3)),
	}
	apply := func() *ByokCredentials {
		t.Helper()
		if _, err := ms.Apply(t.Context(), ModelSourceApply{Mode: "byok", Runtime: "pi", Byok: &input}); err != nil {
			t.Fatal(err)
		}
		saved, err := LoadByokCredentials(dir)
		if err != nil || saved == nil {
			t.Fatal("missing saved credentials")
		}
		return saved
	}
	apply()
	input.APIKey, input.ReuseSavedKey = "", new(true)
	input.ContextWindow, input.Concurrency = nil, nil
	for _, vision := range []bool{true, false} {
		input.SupportsVision = &vision
		saved := apply()
		if !saved.ExplicitContextWindow || saved.ContextWindow != 32768 || saved.Concurrency != 3 || saved.Vision.enabled() != vision {
			t.Fatalf("vision update changed resources: explicit=%v context=%d concurrency=%d", saved.ExplicitContextWindow, saved.ContextWindow, saved.Concurrency)
		}
	}
	input.ModelID = "other"
	if saved := apply(); saved.ExplicitContextWindow || saved.Concurrency != 0 {
		t.Fatal("resource overrides crossed model identity")
	}
}
