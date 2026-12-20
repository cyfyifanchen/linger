package localmodels

import (
	"reflect"
	"testing"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestPiCapabilitiesSharedProfileAndSourceIsolation(t *testing.T) {
	const window = 32768
	const model = "vendor/model"
	const libraryID = "localmodels-lib-fixture/" + model
	const byokID = byokPiProviderID + "/" + model
	efforts := []string{"none", "low", "high"}
	adapter := testPiAdapter(efforts, piThinkingControlReasoningEffortNone)
	adapter.UIBudgetField = "fixture_budget"
	spec := DirectPiModelSpec{
		PiModel: libraryID, Model: model, BaseURL: "http://127.0.0.1:8765/v1",
		ContextTokens: window, Efforts: efforts, DefaultEffort: "high", Adapter: adapter,
	}
	var row wire.LocalModel
	row.ID, row.PiModel, row.State = "fixture", libraryID, "loaded"
	slots := uint64(3)
	row.Concurrency = &slots
	row.Endpoint = &wire.LocalModelEndpoint{BaseURL: spec.BaseURL}
	lib := &Library{
		specs:   []DirectPiModelSpec{spec},
		current: &wire.LocalModelsSnapshot{Available: true, Models: []wire.LocalModel{row}},
		runtimeByModel: map[string]runtimeObservation{row.ID: {
			instanceID: testLoadID, piModel: libraryID, baseURL: spec.BaseURL,
			engineFamily: "polystrata", jsonSchema: true, streamingJSONSchema: true, progress: "fixture",
		}},
	}
	dir := t.TempDir()
	creds := ByokCredentials{
		BaseURL: "http://localhost", Path: "/v1", Endpoint: "/chat/completions", ModelID: model,
		Protocol: "openai-chat", ContextWindow: window, SupportedEfforts: efforts, Engine: "strata",
		Concurrency: 3, ProbedSlots: 7, ThinkingControl: piThinkingControlReasoningEffortNone,
		NativeJSONSchema: piNativeJSONSchemaSupportedStreaming, ReasoningBudgetSupported: true,
	}
	if err := SaveByokCredentials(dir, creds); err != nil {
		t.Fatal(err)
	}
	source := NewModelSource(ModelSourceOptions{StateDirectory: dir, OneShot: true})
	defer source.Close()
	managed, byok := lib.ResolvePiModel(libraryID).PiCapabilities, source.ResolvePiModel(byokID).PiCapabilities
	for _, caps := range []PiCapabilities{managed, byok} {
		if caps.Engine != "polystrata" || !caps.SupportsNativeJSONSchema(true) || !caps.Adapter.CanDisable ||
			caps.ContextWindow != window || caps.Concurrency != 3 || !reflect.DeepEqual(caps.Adapter.Levels, adapter.Levels) {
			t.Fatalf("incomplete capabilities for %q: %+v", caps.PiModel, caps)
		}
	}
	if managed.ThinkingLevel("") != "high" || byok.ThinkingLevel("") != "" ||
		managed.PrefillProgress == "" || byok.PrefillProgress != "" ||
		managed.Adapter.UIBudgetField == "" || byok.Adapter.UIBudgetField != "" ||
		managed.SupportsStreamingLow(true) || !byok.SupportsStreamingLow(true) || !byok.ReasoningBudget {
		t.Fatalf("cross-source policy leak: managed=%+v byok=%+v", managed, byok)
	}
	for _, caps := range []PiCapabilities{lib.ResolvePiModel(byokID).PiCapabilities, source.ResolvePiModel(libraryID).PiCapabilities, source.ResolvePiModel(byokID + "-other").PiCapabilities} {
		if !reflect.DeepEqual(caps, PiCapabilities{}) {
			t.Fatalf("unmatched selector returned %+v", caps)
		}
	}
}

func TestPiBindingKeepsSourceDefaultsAndManualLimits(t *testing.T) {
	const window = 16384
	managed := DirectPiModelSpec{ContextTokens: window}.PiCapabilities()
	endpoint := (&ByokCredentials{Protocol: "openai-chat", ContextWindow: window}).PiCapabilities()
	for _, tc := range []struct {
		name      string
		caps      PiCapabilities
		automatic uint64
	}{{"managed", managed, 8192}, {"byok", endpoint, 4096}} {
		t.Run(tc.name, func(t *testing.T) {
			for _, limit := range []struct{ saved, want uint64 }{{0, tc.automatic}, {4096, tc.automatic}, {2048, 2048}, {32768, 8192}} {
				existing := &piModelEntry{ContextWindow: window, MaxTokens: limit.saved}
				if got := tc.caps.profileEntry("model", "model", existing).MaxTokens; got != limit.want {
					t.Fatalf("saved %d: got %d, want %d", limit.saved, got, limit.want)
				}
			}
		})
	}
}

func TestPiBindingImplicitAndMismatchedEndpoints(t *testing.T) {
	dir := t.TempDir()
	if err := SaveByokCredentials(dir, ByokCredentials{
		Protocol: "openai-chat", BaseURL: "http://localhost", Path: "/v1", Endpoint: "/chat/completions",
		ModelID: "demo", Engine: "strata", ContextWindow: 32768,
	}); err != nil {
		t.Fatal(err)
	}
	source := NewModelSource(ModelSourceOptions{StateDirectory: dir, OneShot: true})
	defer source.Close()
	active := source.ResolvePiModel("")
	if active.Engine != "polystrata" || active.Directory != "" || active.RunContextWindow(4096) != 4096 || active.RunContextWindow(0) != 0 {
		t.Fatal("implicit selector changed profile routing or replaced discovery with a profile default")
	}
	other := source.ResolvePiModel("localmodels-byok/other")
	if other.Directory != ManagedPiDir(dir) || !reflect.DeepEqual(other.PiCapabilities, PiCapabilities{}) {
		t.Fatal("another selector must retain profile routing without importing endpoint hints")
	}
}
