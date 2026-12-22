package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	secondModel   = "gemma3-4b:Q4_K_M"
	secondPiModel = "localmodels-library/localmodels-lib-gemma3-4b-q4-k-m/Gemma3-4B"
)

func secondRow(state string) map[string]any {
	row := model(secondModel, state)
	row["name"] = "Gemma 3 4B"
	if _, ok := row["pi_model"]; ok {
		row["pi_model"] = secondPiModel
	}
	return row
}

func piDiagnostic(status string, models ...provider.RuntimeModel) []provider.RuntimeDiagnostic {
	diagnostic := provider.RuntimeDiagnostic{Type: "pi", Status: status, Models: models}
	if status == "authentication_required" {
		diagnostic.Error = &provider.DiagnosticError{Code: "RUNTIME_AUTHENTICATION_REQUIRED", Message: "sign in"}
	}
	return []provider.RuntimeDiagnostic{{Type: "codex", Status: "ready", Models: []provider.RuntimeModel{{ID: "gpt", AllowedReasoningEffort: []string{}}}}, diagnostic}
}

// catalogFixture reads the library once and merges against that read, as
// the Daemon's discovery shaping does.
type catalogFixture struct {
	library *Library
	catalog *PiCatalog
}

func catalogLibrary(t *testing.T, fake *fakeTool) *catalogFixture {
	t.Helper()
	library := newEnsureLibrary(t, fake, 0)
	library.Refresh(context.Background())
	return &catalogFixture{library: library, catalog: NewPiCatalog(t.TempDir())}
}

func (f *catalogFixture) MergePiCatalog(diagnostics []provider.RuntimeDiagnostic, source *OverlayState) []provider.RuntimeDiagnostic {
	return f.catalog.Merge(diagnostics, source, f.library.Snapshot())
}

func (f *catalogFixture) Refresh(ctx context.Context) { f.library.Refresh(ctx) }

func (f *catalogFixture) piCatalogPath() string { return f.catalog.path }

func (f *catalogFixture) readPiCatalog() map[string]provider.RuntimeModel {
	f.catalog.mu.Lock()
	defer f.catalog.mu.Unlock()
	return f.catalog.read()
}

func modelIDs(diagnostic provider.RuntimeDiagnostic) []string {
	var ids []string
	for _, model := range diagnostic.Models {
		ids = append(ids, model.ID)
	}
	return ids
}

func TestPiCatalogVisionNeedsALoadedLocalModel(t *testing.T) {
	catalog := NewPiCatalog(t.TempDir())
	diagnostics := piDiagnostic("ready",
		provider.RuntimeModel{ID: testPiModel, SupportsVision: new(true)},
		provider.RuntimeModel{ID: "localmodels-byok/demo", SupportsVision: new(true)},
	)
	for _, snapshot := range []*wire.LocalModelsSnapshot{nil, {Available: false}} {
		models := catalog.Merge(diagnostics, nil, snapshot)[1].Models
		if models[0].SupportsVision != nil || models[1].SupportsVision == nil || !*models[1].SupportsVision {
			t.Fatal("expected only the BYOK declaration while the library is unavailable")
		}
		if diagnostics[1].Models[0].SupportsVision == nil {
			t.Fatal("mutated the discovery result")
		}
	}
}

func TestTheMergedPiCatalogRemembersWhatPiListedWhileLoaded(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "loaded")))
	library := catalogLibrary(t, fake)
	listed := provider.RuntimeModel{ID: testPiModel, Label: "Qwen3 4B (local)", SupportsVision: new(true), AllowedReasoningEffort: []string{"low", "high"}, DefaultReasoningEffort: "high", ContextWindow: 32768}
	defaultModel := provider.RuntimeModel{ID: "anthropic/claude", Label: "Claude", AllowedReasoningEffort: []string{}, IsDefault: true}
	loaded := library.MergePiCatalog(piDiagnostic("ready", defaultModel, listed), nil)
	if !slices.Equal(modelIDs(loaded[1]), []string{"anthropic/claude", testPiModel}) || !loaded[1].Models[0].IsDefault {
		t.Fatalf("loaded catalog = %+v", loaded[1].Models)
	}
	info, err := os.Stat(library.piCatalogPath())
	// Windows reports no Unix permission bits; the file's ACL is not checked here.
	if err != nil || runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("pi-catalog.json %v, %v", info, err)
	}

	// A quit unloaded it: Pi lists only its own model.
	fake.write("status.json", status(model(testModel, "idle")))
	library.Refresh(context.Background())
	stale := library.MergePiCatalog(piDiagnostic("ready", listed), nil)
	if stale[1].Models[0].SupportsVision != nil || !*listed.SupportsVision {
		t.Fatal("idle model retained live vision or mutated the discovery result")
	}
	merged := library.MergePiCatalog(piDiagnostic("ready", defaultModel), nil)
	if len(merged[1].Models) != 2 || !merged[1].Models[0].IsDefault {
		t.Fatalf("merged = %+v", merged[1].Models)
	}
	got := merged[1].Models[1]
	if got.SupportsVision != nil || got.ID != testPiModel || got.Label != listed.Label || got.DefaultReasoningEffort != "high" || !slices.Equal(got.AllowedReasoningEffort, listed.AllowedReasoningEffort) || got.ContextWindow != 32768 || got.IsDefault {
		t.Fatalf("remembered entry = %+v", got)
	}
	if len(merged[0].Models) != 1 {
		t.Fatalf("another Runtime changed: %+v", merged[0])
	}
}

func TestTheMergedPiCatalogListsEveryDownloadedModelOnly(t *testing.T) {
	fake := newFakeTool(t)
	stopped := secondRow("failed")
	stopped["error"] = map[string]any{"code": "DOWNLOAD_FAILED", "detail": "stopped"}
	stopped["pi_model"] = secondPiModel
	downloading := model("downloading-1b:Q4_K_M", "downloading")
	downloading["pi_model"] = "localmodels-library/downloading"
	fake.write("status.json", status(model(testModel, "idle"), stopped, downloading, model("absent-1b:Q4_K_M", "absent")))
	library := catalogLibrary(t, fake)
	merged := library.MergePiCatalog(piDiagnostic("ready"), nil)
	if !slices.Equal(modelIDs(merged[1]), []string{testPiModel}) {
		t.Fatalf("models = %v", modelIDs(merged[1]))
	}
	entry := merged[1].Models[0]
	if entry.Label != "Qwen3 4B" || entry.ContextWindow != 32768 || len(entry.AllowedReasoningEffort) != 0 || entry.AllowedReasoningEffort == nil || entry.DefaultReasoningEffort != "" || entry.IsDefault {
		t.Fatalf("row-derived entry = %+v", entry)
	}
}

func TestLibraryModelsMakeAnEmptyPiCatalogReady(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "idle")))
	library := catalogLibrary(t, fake)
	merged := library.MergePiCatalog(piDiagnostic("authentication_required"), nil)
	if merged[1].Status != "ready" || merged[1].Error != nil || len(merged[1].Models) != 1 {
		t.Fatalf("pi = %+v", merged[1])
	}
	// Another reason stays.
	errored := piDiagnostic("error")
	errored[1].Error = &provider.DiagnosticError{Code: "RUNTIME_DIAGNOSTIC_FAILED"}
	if got := library.MergePiCatalog(errored, nil)[1]; got.Status != "error" {
		t.Fatalf("pi = %+v", got)
	}

	empty := newFakeTool(t)
	empty.write("status.json", status())
	if got := catalogLibrary(t, empty).MergePiCatalog(piDiagnostic("authentication_required"), nil)[1]; got.Status != "authentication_required" || len(got.Models) != 0 {
		t.Fatalf("pi without library models = %+v", got)
	}
}

func TestABYOKPiSourceKeepsLibraryModelsAlongsideBYOK(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "idle")))
	library := catalogLibrary(t, fake)
	byok := []provider.RuntimeModel{{ID: "localmodels-byok/deepseek", Label: "My model", AllowedReasoningEffort: []string{}, IsDefault: true}}
	merged := library.MergePiCatalog(piDiagnostic("ready", byok...), &OverlayState{Mode: "byok", Runtime: "pi"})
	if !slices.Equal(modelIDs(merged[1]), []string{"localmodels-byok/deepseek", testPiModel}) {
		t.Fatalf("models = %v", modelIDs(merged[1]))
	}
	if !merged[1].Models[0].IsDefault || merged[1].Models[1].IsDefault {
		t.Fatalf("expected BYOK default preserved and local model non-default: %+v", merged[1].Models)
	}
}

func TestRememberedPiEntriesFollowTheLibrary(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "loaded")))
	library := catalogLibrary(t, fake)
	if err := os.WriteFile(library.piCatalogPath(), []byte(`{"schema":"elsewhere/v9"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	listed := provider.RuntimeModel{ID: testPiModel, Label: "First", AllowedReasoningEffort: []string{}}
	library.MergePiCatalog(piDiagnostic("ready", listed), nil)
	listed.Label = "Second"
	library.MergePiCatalog(piDiagnostic("ready", listed), nil)
	if remembered := library.readPiCatalog(); remembered[testPiModel].Label != "Second" {
		t.Fatalf("remembered = %+v", remembered)
	}
	// Removed from the Computer: its entry goes.
	fake.write("status.json", status(model(testModel, "absent")))
	library.Refresh(context.Background())
	library.MergePiCatalog(piDiagnostic("ready"), nil)
	encoded, _ := os.ReadFile(library.piCatalogPath())
	var document piCatalogFile
	if err := json.Unmarshal(encoded, &document); err != nil || document.Schema != piCatalogSchema || len(document.Models) != 0 {
		t.Fatalf("pi-catalog.json = %s (%v)", encoded, err)
	}
}

func TestTheCatalogChangesWhenTheDownloadedModelsDo(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "idle")))
	changes := 0
	library := New(Options{
		Tool: &fake.tool, Environment: map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "PATH": os.Getenv("PATH")},
		JobDirectory: t.TempDir() + "/jobs", CatalogChanged: func() { changes++ },
	})
	t.Cleanup(library.Close)
	library.Refresh(context.Background())
	if changes != 1 {
		t.Fatalf("first read with a library model: %d changes", changes)
	}
	library.Refresh(context.Background())
	fake.write("status.json", status(model(testModel, "loaded")))
	library.Refresh(context.Background())
	if changes != 1 {
		t.Fatalf("unchanged models: %d changes", changes)
	}
	fake.write("status.json", status(model(testModel, "loaded"), secondRow("idle")))
	library.Refresh(context.Background())
	if changes != 2 {
		t.Fatalf("a new download: %d changes", changes)
	}
}

func rememberedCatalog(t *testing.T, models ...provider.RuntimeModel) *PiCatalog {
	t.Helper()
	directory := t.TempDir()
	document := piCatalogFile{Schema: piCatalogSchema, Models: map[string]provider.RuntimeModel{}}
	for _, model := range models {
		document.Models[model.ID] = model
	}
	encoded, _ := json.Marshal(document)
	if err := os.WriteFile(directory+"/"+piCatalogFileName, encoded, 0o600); err != nil {
		t.Fatal(err)
	}
	// A crash left a temporary write behind.
	if err := os.WriteFile(directory+"/"+piCatalogTempPrefix+"stale", nil, 0o600); err != nil {
		t.Fatal(err)
	}
	return NewPiCatalog(directory)
}

// Before the Library has read anything, the first discovery and the hello
// already list what Pi listed while the models were loaded.
func TestRememberedEntriesStandInBeforeTheFirstRead(t *testing.T) {
	entry := provider.RuntimeModel{ID: testPiModel, Label: "Qwen3 4B", AllowedReasoningEffort: []string{"high"}, DefaultReasoningEffort: "high"}
	catalog := rememberedCatalog(t, entry)
	if _, err := os.Stat(filepath.Dir(catalog.path) + "/" + piCatalogTempPrefix + "stale"); err == nil {
		t.Fatal("a stale temporary write was left")
	}
	merged := catalog.Merge(piDiagnostic("authentication_required"), nil, nil)
	if merged[1].Status != "ready" || !slices.Equal(modelIDs(merged[1]), []string{testPiModel}) || merged[1].Models[0].DefaultReasoningEffort != "high" {
		t.Fatalf("pi = %+v", merged[1])
	}
	if !catalog.LibraryOnly() {
		t.Fatal("Pi is ready only through library models")
	}
	// A failed read keeps them.
	unreadable := unavailable(CodeToolFailed, "", time.Now())
	if got := catalog.Merge(piDiagnostic("authentication_required"), nil, &unreadable)[1]; got.Status != "ready" {
		t.Fatalf("pi after a failed read = %+v", got)
	}
}

func TestManagedPiSourcesGetLibraryModels(t *testing.T) {
	entry := provider.RuntimeModel{ID: testPiModel, Label: "Qwen3 4B", AllowedReasoningEffort: []string{}}
	for _, tc := range []struct {
		source *OverlayState
		merges bool
	}{
		{nil, true},
		{&OverlayState{Mode: "local"}, true},
		{&OverlayState{Mode: "byok", Runtime: "pi"}, true},
		{&OverlayState{Mode: "subscription"}, true},
		{&OverlayState{Mode: "subscription", Runtime: "pi"}, true},
	} {
		catalog := rememberedCatalog(t, entry)
		got := catalog.Merge(piDiagnostic("authentication_required"), tc.source, nil)[1]
		if (len(got.Models) == 1) != tc.merges || (got.Status == "ready") != tc.merges {
			t.Fatalf("source %+v: pi = %+v", tc.source, got)
		}
	}
}

func TestOnlyAReadyOrSignedOutPiGetsLibraryModels(t *testing.T) {
	entry := provider.RuntimeModel{ID: testPiModel, Label: "Qwen3 4B", AllowedReasoningEffort: []string{}}
	for _, status := range []string{"not_installed", "error"} {
		got := rememberedCatalog(t, entry).Merge(piDiagnostic(status), nil, nil)[1]
		if got.Status != status || len(got.Models) != 0 {
			t.Fatalf("%s: pi = %+v", status, got)
		}
	}
}

func TestLibraryModelsStayWithinTheCatalogBound(t *testing.T) {
	var own []provider.RuntimeModel
	for i := range provider.MaxRuntimeModels - 1 {
		own = append(own, provider.RuntimeModel{ID: fmt.Sprintf("own/%03d", i), AllowedReasoningEffort: []string{}})
	}
	long := strings.Repeat("x", provider.MaxRuntimeModelTextRunes+1)
	catalog := rememberedCatalog(t,
		provider.RuntimeModel{ID: "lib/a", Label: "A", AllowedReasoningEffort: []string{}},
		provider.RuntimeModel{ID: "lib/b", AllowedReasoningEffort: []string{}},
		provider.RuntimeModel{ID: long, AllowedReasoningEffort: []string{}},
	)
	got := catalog.Merge(piDiagnostic("ready", own...), nil, nil)[1]
	if len(got.Models) != provider.MaxRuntimeModels || got.Models[len(got.Models)-1].ID != "lib/a" {
		t.Fatalf("%d models, last %+v", len(got.Models), got.Models[len(got.Models)-1])
	}
}

func TestTheCatalogChangesWhenTheLibraryCanBeReadAgain(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "idle")))
	changes := 0
	library := New(Options{
		Tool: &fake.tool, Environment: map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "PATH": os.Getenv("PATH")},
		JobDirectory: t.TempDir() + "/jobs", CatalogChanged: func() { changes++ }, ProgressInterval: time.Hour,
	})
	t.Cleanup(library.Close)
	library.Refresh(context.Background())
	failing := filepath.Join(fake.state, "status-exit")
	if err := os.WriteFile(failing, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	library.Refresh(context.Background())
	_ = os.Remove(failing)
	library.Refresh(context.Background())
	if changes != 2 {
		t.Fatalf("%d changes, want the first read and the recovery", changes)
	}
}

// A remembered entry the catalog cannot carry is dropped, never sent, and
// the condition is logged once, not on every discovery.
func TestInvalidRememberedEntriesAreDroppedAndLoggedOnce(t *testing.T) {
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })
	valid := provider.RuntimeModel{ID: "lib/valid", Label: "Valid", AllowedReasoningEffort: []string{"high"}, DefaultReasoningEffort: "high"}
	catalog := rememberedCatalog(t,
		valid,
		provider.RuntimeModel{ID: "lib/effort", Label: "Effort", AllowedReasoningEffort: []string{"bad effort"}},
		provider.RuntimeModel{ID: "lib/window", Label: "Window", AllowedReasoningEffort: []string{}, ContextWindow: provider.MaxRuntimeModelContextWindow + 1},
	)
	for range 3 {
		got := catalog.Merge(piDiagnostic("ready"), nil, nil)[1]
		if !slices.Equal(modelIDs(got), []string{"lib/valid"}) {
			t.Fatalf("models = %v", modelIDs(got))
		}
		for _, model := range got.Models {
			if !provider.ValidRuntimeModel(model) {
				t.Fatalf("sent an invalid entry %+v", model)
			}
		}
	}
	if count := strings.Count(logs.String(), "local_models.pi_catalog_invalid"); count != 1 {
		t.Fatalf("logged %d times:\n%s", count, logs.String())
	}
}

func TestARowDerivedEntryStaysWithinTheBounds(t *testing.T) {
	fake := newFakeTool(t)
	row := model(testModel, "idle")
	row["context_tokens"] = provider.MaxRuntimeModelContextWindow * 10
	row["name"] = strings.Repeat("y", provider.MaxRuntimeModelTextRunes+5)
	fake.write("status.json", status(row))
	got := catalogLibrary(t, fake).MergePiCatalog(piDiagnostic("ready"), nil)[1]
	if len(got.Models) != 1 || got.Models[0].ContextWindow != provider.MaxRuntimeModelContextWindow ||
		len([]rune(got.Models[0].Label)) != provider.MaxRuntimeModelTextRunes {
		t.Fatalf("models = %+v", got.Models)
	}
}

func TestLibrarySyncsManagedPiSettingsWithEffectivePosture(t *testing.T) {
	fake := newFakeTool(t)
	managedAgentDir := ManagedPiDir(fake.tool.StateDirectory)
	if err := os.MkdirAll(managedAgentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(managedAgentDir, "settings.json"), []byte(`{"theme":"dark","defaultProvider":"localmodels-library"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	row := model(testModel, "loaded")
	row["context_tokens"] = 131072
	row["effective_posture"] = map[string]any{
		"context_tokens": 16384,
		"slots":          1,
	}
	fake.write("status.json", status(row))

	fix := catalogLibrary(t, fake)
	if got := fix.library.PiModelContextWindow(testPiModel); got != 16384 {
		t.Fatalf("PiModelContextWindow = %d, want 16384", got)
	}
	if got := fix.library.PiModelEffectiveContextWindow(testPiModel); got != 16384 {
		t.Fatalf("PiModelEffectiveContextWindow = %d, want 16384", got)
	}
	listed := provider.RuntimeModel{ID: testPiModel, Label: "Qwen3 4B", AllowedReasoningEffort: []string{}, ContextWindow: 131072}
	merged := fix.MergePiCatalog(piDiagnostic("ready", listed), nil)
	if merged[1].Models[0].ContextWindow != 16384 {
		t.Fatalf("merged loaded context window = %d, want 16384", merged[1].Models[0].ContextWindow)
	}

	raw, err := os.ReadFile(filepath.Join(managedAgentDir, "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if doc["theme"] != "dark" || doc["defaultProvider"] != "localmodels-lib-qwen3-4b-q4-k-m" {
		t.Fatalf("settings.json lost theme or normalized defaultProvider: %+v", doc)
	}
	overrides := doc["compaction"].(map[string]any)["modelOverrides"].(map[string]any)
	override := overrides[testPiModel].(map[string]any)
	if override["reserveTokens"] != float64(6144) || override["keepRecentTokens"] != float64(2048) {
		t.Fatalf("synced override = %+v, want reserve=6144 keep=2048", override)
	}
	normalizedOverride := overrides[NormalizeLocalPiModel(testPiModel)].(map[string]any)
	if normalizedOverride["reserveTokens"] != float64(6144) || normalizedOverride["keepRecentTokens"] != float64(2048) {
		t.Fatalf("normalized synced override = %+v, want reserve=6144 keep=2048", normalizedOverride)
	}
}

func TestLibraryPreservesDiscoveredWindowWhenLoadedPostureIsMissing(t *testing.T) {
	fake := newFakeTool(t)
	managedAgentDir := ManagedPiDir(fake.tool.StateDirectory)
	if err := os.MkdirAll(managedAgentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// Pi already discovered and synced a 16K window for the loaded model.
	if err := os.WriteFile(filepath.Join(managedAgentDir, "settings.json"), []byte(fmt.Sprintf(`{
  "compaction": {
    "modelOverrides": {
      %q: {
        "reserveTokens": 6144,
        "keepRecentTokens": 2048
      }
    }
  }
}`, testPiModel)), 0o600); err != nil {
		t.Fatal(err)
	}

	loadedWithoutPosture := model(testModel, "loaded")
	loadedWithoutPosture["context_tokens"] = 131072
	unloadedCatalog := secondRow("idle")
	unloadedCatalog["context_tokens"] = 32768
	fake.write("status.json", status(loadedWithoutPosture, unloadedCatalog))

	fix := catalogLibrary(t, fake)
	if got := fix.library.PiModelEffectiveContextWindow(testPiModel); got != 0 {
		t.Fatalf("PiModelEffectiveContextWindow = %d, want 0 when effective_posture is missing", got)
	}
	if got := fix.library.PiModelContextWindow(testPiModel); got != 131072 {
		t.Fatalf("PiModelContextWindow = %d, want 131072", got)
	}

	raw, err := os.ReadFile(filepath.Join(managedAgentDir, "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	overrides := doc["compaction"].(map[string]any)["modelOverrides"].(map[string]any)
	loadedOverride := overrides[testPiModel].(map[string]any)
	if loadedOverride["reserveTokens"] != float64(6144) || loadedOverride["keepRecentTokens"] != float64(2048) {
		t.Fatalf("loaded model without posture overwrote discovered override: %+v", loadedOverride)
	}
	unloadedOverride := overrides[secondPiModel].(map[string]any)
	if unloadedOverride["reserveTokens"] != float64(8192) || unloadedOverride["keepRecentTokens"] != float64(4096) {
		t.Fatalf("unloaded catalog override = %+v, want reserve=8192 keep=4096", unloadedOverride)
	}
}

func TestManagedPiRootCacheCachesRootsWithoutDiskScan(t *testing.T) {
	base := t.TempDir()
	stateDir := filepath.Join(base, "state")
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		t.Fatal(err)
	}

	cache := NewManagedPiRootCache(stateDir)
	staticWant := []string{stateDir, ToolsDirectory(stateDir)}
	if got := cache.Roots(); !slices.Equal(got, staticWant) {
		t.Fatalf("initial cache.Roots() = %v, want %v", got, staticWant)
	}
	if got := cache.Refresh(nil); !slices.Equal(got, staticWant) {
		t.Fatalf("cache.Refresh() = %v, want %v", got, staticWant)
	}
	gotCached := cache.Roots()
	gotCached[0] = "/mutated"
	if gotAgain := cache.Roots(); !slices.Equal(gotAgain, staticWant) {
		t.Fatalf("cache.Roots() after caller slice mutation = %v, want %v", gotAgain, staticWant)
	}

	customRoot := filepath.Join(base, "custom-root")
	cache.Set([]string{customRoot, customRoot})
	if got := cache.Roots(); !slices.Equal(got, []string{customRoot}) {
		t.Fatalf("cache.Roots() after Set = %v, want [%s]", got, customRoot)
	}
	cache.Set(nil)
	if got := cache.Roots(); !slices.Equal(got, staticWant) {
		t.Fatalf("cache.Roots() after Set(nil) = %v, want %v", got, staticWant)
	}
}

func TestLibrarySkipsPiSettingsSyncWhileSourceApplying(t *testing.T) {
	var nilSource *ModelSource
	nilRan := false
	nilSource.WithPiSettingsSync(func() { nilRan = true })
	if !nilRan {
		t.Fatal("nil *ModelSource.WithPiSettingsSync skipped callback")
	}

	fake := newFakeTool(t)
	managedAgentDir := ManagedPiDir(fake.tool.StateDirectory)
	if err := os.MkdirAll(managedAgentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	settingsPath := filepath.Join(managedAgentDir, "settings.json")
	const initialSettings = `{"defaultProvider":"localmodels-library"}`
	if err := os.WriteFile(settingsPath, []byte(initialSettings), 0o600); err != nil {
		t.Fatal(err)
	}

	row := model(testModel, "loaded")
	row["effective_posture"] = map[string]any{"context_tokens": 16384, "slots": 1}
	fake.write("status.json", status(row))

	var active atomic.Pointer[ModelSource]
	library := New(Options{
		Tool:          &fake.tool,
		Environment:   map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		JobDirectory:  t.TempDir(),
		StatusTimeout: 5 * time.Second,
		ActionTimeout: 5 * time.Second,
		WithPiSettingsSync: func(fn func()) {
			active.Load().WithPiSettingsSync(fn)
		},
	})
	t.Cleanup(library.Close)

	var refreshedInOnApplied bool
	var syncedInOnApplied bool
	ms := NewModelSource(ModelSourceOptions{
		StateDirectory: fake.tool.StateDirectory,
		Tool:           &fake.tool,
		Library:        library,
		Environment:    map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		JobDirectory:   t.TempDir(),
		OnApplied: func(ctx context.Context) map[string][]RuntimeModelOption {
			active.Load().WithPiSettingsSync(func() { syncedInOnApplied = true })
			library.Refresh(ctx)
			refreshedInOnApplied = true
			return nil
		},
	})
	active.Store(ms)

	// While source apply holds the exclusive write lock, Refresh skips
	// settings.json sync without blocking and leaves settings.json untouched.
	ms.settingsSyncMu.Lock()
	library.Refresh(t.Context())
	rawDuringApply, err := os.ReadFile(settingsPath)
	if err != nil {
		ms.settingsSyncMu.Unlock()
		t.Fatal(err)
	}
	if string(rawDuringApply) != initialSettings {
		ms.settingsSyncMu.Unlock()
		t.Fatalf("settings.json modified while write lock held: %q", rawDuringApply)
	}
	ms.settingsSyncMu.Unlock()

	if _, err := ms.Apply(t.Context(), ModelSourceApply{Mode: "local", Runtime: "pi"}); err != nil {
		t.Fatalf("ModelSource.Apply = %v", err)
	}
	if !refreshedInOnApplied || !syncedInOnApplied {
		t.Fatalf("onApplied=%v syncedInOnApplied=%v, want true/true after write lock released", refreshedInOnApplied, syncedInOnApplied)
	}

	rawAfterApply, err := os.ReadFile(settingsPath)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(rawAfterApply, &doc); err != nil {
		t.Fatal(err)
	}
	compaction, ok := doc["compaction"].(map[string]any)
	if !ok {
		t.Fatalf("settings.json missing compaction after Apply released write lock: %q", rawAfterApply)
	}
	override := compaction["modelOverrides"].(map[string]any)[testPiModel].(map[string]any)
	if override["reserveTokens"] != float64(6144) || override["keepRecentTokens"] != float64(2048) {
		t.Fatalf("override after Apply = %+v, want reserve=6144 keep=2048", override)
	}

	// Reverse direction: while an in-flight WithPiSettingsSync holds the shared
	// read lock, ModelSource.Apply waits until it finishes before applying.
	syncStarted := make(chan struct{})
	releaseSync := make(chan struct{})
	syncDone := make(chan struct{})
	go func() {
		defer close(syncDone)
		ms.WithPiSettingsSync(func() {
			close(syncStarted)
			<-releaseSync
		})
	}()
	<-syncStarted

	secondApplyDone := make(chan error, 1)
	go func() {
		_, err := ms.Apply(t.Context(), ModelSourceApply{Mode: "local", Runtime: "pi"})
		secondApplyDone <- err
	}()

	waitFor(t, "Apply queued on settingsSyncMu write lock", func() bool {
		entered := false
		ms.WithPiSettingsSync(func() { entered = true })
		return !entered
	})
	select {
	case err := <-secondApplyDone:
		t.Fatalf("ModelSource.Apply returned early while read lock held: %v", err)
	default:
	}

	close(releaseSync)
	<-syncDone
	if err := <-secondApplyDone; err != nil {
		t.Fatalf("second ModelSource.Apply = %v", err)
	}
}

func TestPiCatalogRestoresNominalWindowWhenLoadedDegradedModelBecomesIdle(t *testing.T) {
	fake := newFakeTool(t)
	degraded := model(testModel, "loaded")
	degraded["context_tokens"] = 131072
	degraded["effective_posture"] = map[string]any{
		"context_tokens": 16384,
		"slots":          1,
	}
	fake.write("status.json", status(degraded))

	fix := catalogLibrary(t, fake)
	listed := provider.RuntimeModel{
		ID:                     testPiModel,
		Label:                  "Qwen3 4B",
		AllowedReasoningEffort: []string{},
		ContextWindow:          131072,
	}
	mergedLoaded := fix.MergePiCatalog(piDiagnostic("ready", listed), nil)
	if got := mergedLoaded[1].Models[0].ContextWindow; got != 16384 {
		t.Fatalf("merged loaded context window = %d, want 16384", got)
	}

	idle := model(testModel, "idle")
	idle["context_tokens"] = 131072
	fake.write("status.json", status(idle))
	fix.library.Refresh(context.Background())

	mergedIdle := fix.MergePiCatalog(piDiagnostic("ready"), nil)
	if got := mergedIdle[1].Models[0].ContextWindow; got != 131072 {
		t.Fatalf("merged idle context window = %d, want 131072", got)
	}
}

func TestPiCatalogPrunesRetiredInvalidStateModels(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "idle")))
	fix := catalogLibrary(t, fake)

	mergedBefore := fix.MergePiCatalog(piDiagnostic("ready"), nil)
	if !slices.Equal(modelIDs(mergedBefore[1]), []string{testPiModel}) {
		t.Fatalf("before retirement: models = %v, want [%s]", modelIDs(mergedBefore[1]), testPiModel)
	}

	retired := model(testModel, "failed")
	retired["error"] = map[string]any{"code": "INVALID_STATE", "detail": "Retired model"}
	fake.write("status.json", status(retired))
	fix.library.Refresh(context.Background())

	mergedAfter := fix.MergePiCatalog(piDiagnostic("ready"), nil)
	if len(mergedAfter[1].Models) != 0 {
		t.Fatalf("after retirement: models = %v, want empty", modelIDs(mergedAfter[1]))
	}
}

func TestMacOSUnifiedDualEnginePiProfileAndCatalogIsolation(t *testing.T) {
	stateDir := t.TempDir()
	llamaKeyFile := filepath.Join(t.TempDir(), "llama-key")
	polyKeyFile := filepath.Join(t.TempDir(), "poly-key")
	if err := os.WriteFile(llamaKeyFile, []byte("llama-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(polyKeyFile, []byte("poly-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	const (
		llamaID      = "inkling-2-mini:UD-Q4_K_M"
		llamaPiModel = "localmodels-lib-inkling-2-mini/Inkling-2-Mini"
		polyID       = "inkling-2-mini-q4-poly:UD-Q4_K_XL"
		polyPiModel  = "localmodels-lib-inkling-2-mini-q4-poly/Inkling-2-Mini"
	)

	specs := []DirectPiModelSpec{
		{
			Provider:      "localmodels-lib-inkling-2-mini",
			Model:         "Inkling-2-Mini",
			PiModel:       llamaPiModel,
			Name:          "Inkling 2 Mini (UD-Q4_K_M)",
			API:           "openai-completions",
			BaseURL:       "http://127.0.0.1:18200/v1",
			APIKeyFile:    llamaKeyFile,
			ContextTokens: 204800,
			Vision:        true,
			Efforts:       []string{"low", "medium", "high"},
			DefaultEffort: "medium",
		},
		{
			Provider:      "localmodels-lib-inkling-2-mini-q4-poly",
			Model:         "Inkling-2-Mini",
			PiModel:       polyPiModel,
			Name:          "Inkling 2 Mini (UD-Q4_K_XL)",
			API:           "openai-completions",
			BaseURL:       "http://127.0.0.1:18201/v1",
			APIKeyFile:    polyKeyFile,
			ContextTokens: 204800,
			Vision:        true,
			Efforts:       []string{"low", "medium", "high"},
			DefaultEffort: "medium",
		},
	}

	piDir, defaultModel, err := SyncLocalPiProfile(stateDir, specs, polyPiModel)
	if err != nil {
		t.Fatalf("SyncLocalPiProfile: %v", err)
	}
	if defaultModel != polyPiModel {
		t.Fatalf("defaultModel = %q, want %q", defaultModel, polyPiModel)
	}
	providers := readManagedPiModels(piDir)
	if len(providers) != 2 {
		t.Fatalf("providers count = %d, want 2: %+v", len(providers), providers)
	}
	llamaProv := providers["localmodels-lib-inkling-2-mini"]
	polyProv := providers["localmodels-lib-inkling-2-mini-q4-poly"]
	if llamaProv.BaseURL != "http://127.0.0.1:18200/v1" || llamaProv.APIKey != "llama-token" ||
		polyProv.BaseURL != "http://127.0.0.1:18201/v1" || polyProv.APIKey != "poly-token" {
		t.Fatalf("providers not isolated: llama=%+v poly=%+v", llamaProv, polyProv)
	}

	// On macOS unified memory, PiCatalog keeps both llama.cpp (idle) and PolyStrata (loaded) distinct.
	fake := newFakeTool(t)
	llamaRow := model(llamaID, "idle")
	llamaRow["name"] = "Inkling 2 Mini (UD-Q4_K_M)"
	llamaRow["engine"] = "llama.cpp"
	llamaRow["fit"] = "unified"
	llamaRow["pool"] = "unified"
	llamaRow["pi_model"] = llamaPiModel

	polyRow := model(polyID, "loaded")
	polyRow["name"] = "Inkling 2 Mini (UD-Q4_K_XL)"
	polyRow["engine"] = "polystrata"
	polyRow["fit"] = "unified"
	polyRow["pool"] = "unified"
	polyRow["pi_model"] = polyPiModel

	doc := status(llamaRow, polyRow)
	doc["host"].(map[string]any)["platform"] = "darwin"
	doc["host"].(map[string]any)["arch"] = "arm64"
	doc["pools"] = []any{map[string]any{"id": "unified", "kind": "unified", "total_bytes": 50 << 30, "used_bytes": 26 << 30, "holders": []any{}}}
	fake.write("status.json", doc)

	fix := catalogLibrary(t, fake)
	loadedPoly := provider.RuntimeModel{
		ID:                     polyPiModel,
		Label:                  "Inkling 2 Mini (UD-Q4_K_XL)",
		AllowedReasoningEffort: []string{"low", "medium", "high"},
		DefaultReasoningEffort: "medium",
		ContextWindow:          204800,
		IsDefault:              true,
	}
	merged := fix.MergePiCatalog(piDiagnostic("ready", loadedPoly), nil)
	ids := modelIDs(merged[1])
	if !slices.Equal(ids, []string{polyPiModel, llamaPiModel}) {
		t.Fatalf("merged Pi model IDs = %v, want [%s %s]", ids, polyPiModel, llamaPiModel)
	}
}
