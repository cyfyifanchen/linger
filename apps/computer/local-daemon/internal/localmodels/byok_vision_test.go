package localmodels

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestByokLegacyInputRepair(t *testing.T) {
	dir := t.TempDir()
	creds := ByokCredentials{Protocol: "openai-chat", BaseURL: "https://api.example.com", Path: "/v1", Endpoint: "/chat/completions", ModelID: "demo", APIKey: "fixture", ContextWindow: 65536}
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
	creds := ByokCredentials{Protocol: "openai-chat", BaseURL: "https://api.example.com", Path: "/v1", Endpoint: "/chat/completions", ModelID: "demo", APIKey: "fixture", ContextWindow: 65536}
	ms := NewModelSource(ModelSourceOptions{StateDirectory: dir})
	defer ms.Close()
	for _, tc := range []struct {
		state  ByokVision
		vision bool
	}{
		{ByokVision{}, false},
		{ByokVision{Probed: &yes}, true},
		{ByokVision{Probed: &yes, Owner: &no}, false},
		{ByokVision{Probed: &no, Owner: &yes}, true},
		{ByokVision{Owner: &no}, false},
	} {
		creds.Vision = tc.state
		if err := SaveByokCredentials(dir, creds); err != nil {
			t.Fatal(err)
		}
		input := &wire.ByokConfigInput{Protocol: creds.Protocol, BaseURL: creds.BaseURL, Path: creds.Path, Endpoint: creds.Endpoint, ModelID: creds.ModelID, APIKey: creds.APIKey}
		endpoint, err := ResolveByokEndpoint(dir, input, true, true)
		if err != nil || endpoint.Vision.enabled() != tc.vision || (endpoint.Vision.Owner == nil) != (tc.state.Owner == nil) || (endpoint.Vision.Probed == nil) != (tc.state.Probed == nil) {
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
