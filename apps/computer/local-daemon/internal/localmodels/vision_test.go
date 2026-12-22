package localmodels

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestPiInputEquality(t *testing.T) {
	if !samePiInput([]string{"image", "text", "image"}, piInput(true)) ||
		samePiInput([]string{"text", "image"}, piInput(false)) || samePiInput(nil, piInput(false)) {
		t.Fatal("Pi input must match as a set")
	}
}

func assertPiInput(t *testing.T, dir, provider string, want []string) {
	t.Helper()
	models := readManagedPiModels(ManagedPiDir(dir))[provider].Models
	if len(models) != 1 {
		t.Fatalf("got %d models, want one", len(models))
	}
	if !slices.Equal(models[0].Input, want) {
		t.Fatalf("input = %v, want %v", models[0].Input, want)
	}
}

func TestPiVisionProfileRepair(t *testing.T) {
	for _, cached := range []bool{false, true} {
		name := "disk"
		if cached {
			name = "cached"
		}
		t.Run(name, func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newEnsureLibrary(t, fake, 0)
			lib.backgroundRefresh = func() {}
			spec := DirectPiModelSpec{Provider: "localmodels-lib-demo", Model: "demo", PiModel: "localmodels-lib-demo/demo", API: "openai-completions", BaseURL: startHealthServer(t).URL + "/v1", ContextTokens: 65536, Efforts: []string{"low", "medium", "high"}, DefaultEffort: "medium", Vision: true}
			if _, _, err := SyncLocalPiProfile(fake.state, []DirectPiModelSpec{spec}, spec.PiModel); err != nil {
				t.Fatal(err)
			}
			for _, vision := range []bool{false, true, false} {
				spec.Vision = vision
				if cached {
					lib.mu.Lock()
					lib.current = &wire.LocalModelsSnapshot{Available: true, Models: []wire.LocalModel{{ID: testModel, State: "loaded", PiModel: spec.PiModel, Vision: vision, Endpoint: &wire.LocalModelEndpoint{BaseURL: spec.BaseURL}}}}
					lib.specs = []DirectPiModelSpec{spec}
					lib.mu.Unlock()
				} else {
					doc := makeDiskModelRecord(testModel, "loaded", spec.PiModel, spec.BaseURL, spec.Model, "")
					doc["pi_spec"] = spec
					doc["plan"].(map[string]any)["launch"].(map[string]any)["vision"] = vision
					writeDiskModelRecord(t, fake.state, "demo.json", doc)
				}
				if err := lib.EnsureLoaded(t.Context(), spec.PiModel); err != nil {
					t.Fatal(err)
				}
				want := []string{"text"}
				if vision {
					want = append(want, "image")
				}
				assertPiInput(t, fake.state, spec.Provider, want)
			}
			if len(recordedCalls(fake)) != 0 {
				t.Fatal("fast path called the kit")
			}
		})
	}
}

func TestPiVisionPlanRollback(t *testing.T) {
	for _, tc := range []struct {
		mode any
		want bool
	}{
		{"cpu", true}, {"gpu", true}, {true, true}, {"unknown", false}, {"false", false}, {"off", false}, {false, false}, {nil, false}, {1, false},
	} {
		doc := makeDiskModelRecord(testModel, "loaded", "localmodels-lib-demo/demo", "http://localhost:1234/v1", "demo", "")
		launch := doc["plan"].(map[string]any)["launch"].(map[string]any)
		if tc.mode == nil {
			delete(launch, "vision")
		} else {
			launch["vision"] = tc.mode
		}
		for _, empty := range []any{nil, map[string]any{}} {
			doc["pi_spec"] = empty
			raw, err := json.Marshal(doc)
			if err != nil {
				t.Fatal(err)
			}
			rec, ok := parseDiskModelRecord(raw)
			if !ok {
				t.Fatal("invalid disk record")
			}
			spec, ok := rec.toDirectPiSpec()
			if !ok || spec.Vision != tc.want {
				t.Fatalf("mode %v: valid=%v vision=%v", tc.mode, ok, spec.Vision)
			}
		}
	}
}

func TestPiVisionRuntimeIndexRollback(t *testing.T) {
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	lib.backgroundRefresh = func() {}
	engine := startHealthServer(t)
	spec := DirectPiModelSpec{Provider: "localmodels-lib-demo", Model: "demo", PiModel: "localmodels-lib-demo/demo", BaseURL: engine.URL + "/v1", Vision: true, ContextTokens: 131072, Efforts: []string{"low", "high"}}
	doc := makeDiskModelRecord(testModel, "loaded", spec.PiModel, spec.BaseURL, spec.Model, "")
	delete(doc["plan"].(map[string]any)["launch"].(map[string]any), "vision")
	writeDiskModelRecord(t, fake.state, "legacy.json", doc)
	writeIndex := func(piSpec any) {
		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema": runtimeIndexSchemaV1, "tool_version": "0.2.5",
			"models": []any{map[string]any{"id": testModel, "state": "loaded", "pi_model": spec.PiModel, "base_url": spec.BaseURL, "health_url": engine.URL + "/health", "pi_spec": piSpec}},
		})
	}
	check := func(vision bool) {
		t.Helper()
		if err := lib.EnsureLoaded(t.Context(), spec.PiModel); err != nil {
			t.Fatal(err)
		}
		assertPiInput(t, fake.state, spec.Provider, piInput(vision))
	}
	writeIndex(spec)
	check(true)
	lib.mu.Lock()
	lib.current = &wire.LocalModelsSnapshot{Available: true, Models: []wire.LocalModel{{ID: testModel, State: "loaded", PiModel: spec.PiModel, Endpoint: &wire.LocalModelEndpoint{BaseURL: spec.BaseURL}}}}
	lib.mu.Unlock()
	writeIndex(nil)
	check(false)
	cached, found := lib.PiSpecForModel(spec.PiModel)
	if !found || cached.ContextTokens != 32768 || !slices.Equal(cached.Efforts, spec.Efforts) {
		t.Fatalf("minimal index lost the plan window or inherited efforts: %+v", cached)
	}
	textOnly := spec
	textOnly.Vision = false
	writeIndex(textOnly)
	check(false)
	writeIndex(spec)
	check(true)
	lib.mu.Lock()
	lib.current = nil
	lib.specs = nil
	lib.mu.Unlock()
	writeIndex(nil)
	launch := doc["plan"].(map[string]any)["launch"].(map[string]any)
	launch["vision"] = "gpu"
	launch["window"] = 98304
	doc["catalog_entry"] = map[string]any{"reasoning_efforts": []string{"low", "high"}}
	writeDiskModelRecord(t, fake.state, "legacy.json", doc)
	check(true)
	legacy, found := lib.PiSpecForModel(spec.PiModel)
	if !found || legacy.ContextTokens != 98304 || !slices.Equal(legacy.Efforts, spec.Efforts) {
		t.Fatalf("minimal index lost the legacy plan: %+v", legacy)
	}
	delete(launch, "vision")
	writeDiskModelRecord(t, fake.state, "legacy.json", doc)
	if err := os.Remove(filepath.Join(fake.state, runtimeIndexFilename)); err != nil {
		t.Fatal(err)
	}
	check(false)
	writeIndex(spec)
	check(true)
	if len(recordedCalls(fake)) != 0 {
		t.Fatal("rollback required a kit invocation")
	}
}

func TestPiVisionMixedSnapshot(t *testing.T) {
	endpoint := &wire.LocalModelEndpoint{BaseURL: "http://localhost:1234/v1"}
	rows := []wire.LocalModel{
		{State: "loaded", PiModel: "localmodels-library/localmodels-lib-a/a", Endpoint: endpoint, Vision: true},
		{State: "loaded", PiModel: "localmodels-lib-b/b", Endpoint: endpoint, Capabilities: []string{"vision"}},
		{State: "loaded", PiModel: "localmodels-lib-c/c", Endpoint: endpoint, Vision: true},
		{State: "idle", PiModel: "localmodels-lib-d/d", Vision: true},
		{State: "loaded", PiModel: "localmodels-lib-e/e", Endpoint: endpoint},
		{State: "loaded", PiModel: "localmodels-lib-f/f", Endpoint: endpoint},
	}
	specs := specsFromSnapshot("", wire.LocalModelsSnapshot{Models: rows}, []DirectPiModelSpec{
		{Provider: "localmodels-lib-d", Model: "d", BaseURL: endpoint.BaseURL, Vision: true},
		{Provider: "localmodels-lib-e", Model: "e", Vision: true},
		{Provider: "localmodels-lib-f", Model: "f", BaseURL: "http://localhost:5678/v1", Vision: true},
		{Provider: "localmodels-lib-c", Model: "c", BaseURL: endpoint.BaseURL},
		{Provider: "localmodels-lib-a", Model: "a", BaseURL: endpoint.BaseURL, Vision: true},
	})
	if len(specs) != 5 || specs[0].PiModel != "localmodels-lib-a/a" || !specs[0].Vision || slices.ContainsFunc(specs[1:], func(spec DirectPiModelSpec) bool { return spec.Vision }) {
		t.Fatalf("unexpected loaded specs: %+v", specs)
	}
}

func TestPiVisionAdmissionEvidence(t *testing.T) {
	for _, tc := range []struct {
		name              string
		mode              any
		spec              any
		warm, unavailable bool
	}{
		{"explicit false", "gpu", map[string]any{"vision": false}, false, false},
		{"malformed false", "false", true, false, false},
		{"malformed unknown", "unknown", true, false, false},
		{"disabled", "off", true, false, false},
		{"warm minimal", "off", nil, true, false},
		{"unavailable snapshot", "gpu", false, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newEnsureLibrary(t, fake, 0)
			lib.backgroundRefresh = func() {}
			engine := startHealthServer(t)
			spec := DirectPiModelSpec{Provider: "localmodels-lib-demo", Model: "demo", PiModel: "localmodels-lib-demo/demo", BaseURL: engine.URL + "/v1", Vision: true, ContextTokens: 131072, Efforts: []string{}}
			row := wire.LocalModel{ID: testModel, State: "loaded", PiModel: spec.PiModel, Endpoint: &wire.LocalModelEndpoint{BaseURL: spec.BaseURL}, Vision: true, Capabilities: []string{"vision"}}
			if tc.warm {
				lib.current = &wire.LocalModelsSnapshot{Available: !tc.unavailable, Models: []wire.LocalModel{row}}
				lib.specs = []DirectPiModelSpec{spec}
				if _, _, err := SyncLocalPiProfile(fake.state, lib.specs, spec.PiModel); err != nil {
					t.Fatal(err)
				}
			}
			doc := makeDiskModelRecord(testModel, "loaded", spec.PiModel, spec.BaseURL, spec.Model, "")
			doc["plan"].(map[string]any)["launch"].(map[string]any)["vision"] = tc.mode
			raw := tc.spec
			if vision, ok := tc.spec.(bool); ok {
				advertised := spec
				advertised.Vision = vision
				raw = advertised
				doc["pi_spec"] = advertised
			}
			writeDiskModelRecord(t, fake.state, "demo.json", doc)
			writeVisionIndex(t, fake.state, spec, raw)
			if err := lib.EnsureLoaded(t.Context(), spec.PiModel); err != nil {
				t.Fatal(err)
			}
			assertPiInput(t, fake.state, spec.Provider, piInput(false))
			if specs := specsFromSnapshot(fake.state, wire.LocalModelsSnapshot{Models: []wire.LocalModel{row}}, []DirectPiModelSpec{spec}); len(specs) != 1 || specs[0].Vision {
				t.Fatalf("snapshot ignored negative evidence: %+v", specs)
			}
		})
	}
}

func writeVisionIndex(t *testing.T, dir string, spec DirectPiModelSpec, raw any) {
	t.Helper()
	writeRuntimeIndex(t, dir, map[string]any{"schema": runtimeIndexSchemaV1, "tool_version": "0.2.5", "models": []any{map[string]any{
		"id": testModel, "state": "loaded", "pi_model": spec.PiModel, "base_url": spec.BaseURL, "pi_spec": raw,
	}}})
}

func TestPiVisionAdmitsOnlySelectedEndpoint(t *testing.T) {
	for _, closed := range []bool{false, true} {
		fake := newFakeTool(t)
		lib := newEnsureLibrary(t, fake, 0)
		lib.backgroundRefresh = func() {}
		old := startHealthServer(t)
		selected := startHealthServer(t)
		spec := DirectPiModelSpec{Provider: "localmodels-lib-demo", Model: "demo", PiModel: "localmodels-lib-demo/demo", BaseURL: old.URL + "/v1", Vision: true, ContextTokens: 65536, Efforts: []string{}}
		lib.current = &wire.LocalModelsSnapshot{Available: true, Models: []wire.LocalModel{{ID: testModel, State: "loaded", PiModel: spec.PiModel, Endpoint: &wire.LocalModelEndpoint{BaseURL: spec.BaseURL}}}}
		lib.specs = []DirectPiModelSpec{spec}
		if _, _, err := SyncLocalPiProfile(fake.state, lib.specs, spec.PiModel); err != nil {
			t.Fatal(err)
		}
		spec.BaseURL = selected.URL + "/v1"
		if closed {
			selected.Close()
			spec.Vision = false
		}
		writeVisionIndex(t, fake.state, spec, spec)
		lib.healthCheck = func(ctx context.Context, url string) bool {
			if strings.HasPrefix(url, old.URL) {
				t.Errorf("probed old endpoint")
			}
			return gatewayAnswers(ctx, url)
		}
		if lib.IsLoadedHealthy(t.Context(), spec.PiModel) == closed {
			t.Errorf("wrong health result for closed=%v", closed)
		}
		err := lib.EnsureLoaded(t.Context(), spec.PiModel)
		if closed {
			if err == nil {
				t.Error("admitted closed endpoint")
			}
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		if got := readManagedPiModels(ManagedPiDir(fake.state))[spec.Provider].BaseURL; got != spec.BaseURL {
			t.Errorf("kept stale endpoint %q", got)
		}
	}
}

func TestPiVisionRefreshCannotUndoAdmission(t *testing.T) {
	for _, unload := range []bool{false, true} {
		fake := newFakeTool(t)
		lib := newEnsureLibrary(t, fake, 0)
		lib.backgroundRefresh = func() {}
		spec := DirectPiModelSpec{Provider: "localmodels-lib-demo", Model: "demo", PiModel: "localmodels-lib-demo/demo", BaseURL: startHealthServer(t).URL + "/v1", Vision: true}
		snapshot := wire.LocalModelsSnapshot{Available: true, Models: []wire.LocalModel{{ID: testModel, State: "loaded", PiModel: spec.PiModel, Endpoint: &wire.LocalModelEndpoint{BaseURL: spec.BaseURL}, Vision: true}}}
		entered, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
		var first atomic.Bool
		lib.withPiSettingsSync = func(fn func()) {
			if first.CompareAndSwap(false, true) {
				close(entered)
				<-release
			}
			fn()
		}
		go func() {
			defer close(done)
			lib.finishRefreshLocked(t.Context(), &fake.tool, snapshot, []DirectPiModelSpec{spec}, 0, true, 0)
		}()
		<-entered
		lib.mu.Lock()
		lib.current = &snapshot
		lib.mu.Unlock()
		next := spec
		next.Vision = false
		writeVisionIndex(t, fake.state, next, next)
		err := lib.EnsureLoaded(t.Context(), next.PiModel)
		if unload {
			lib.markModelsUnloaded(map[string]struct{}{testModel: {}})
		}
		close(release)
		<-done
		if err != nil {
			t.Fatal(err)
		}
		if unload {
			if _, ok := readManagedPiModels(ManagedPiDir(fake.state))[next.Provider]; ok || len(lib.Specs()) != 0 {
				t.Fatal("refresh restored an unloaded model")
			}
			continue
		}
		assertPiInput(t, fake.state, next.Provider, piInput(false))
		if got, ok := lib.PiSpecForModel(next.PiModel); !ok || got.Vision {
			t.Fatal("refresh restored an older positive spec")
		}
	}
}

func TestPiVisionBootstrapFencesEntireScan(t *testing.T) {
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	lib.backgroundRefresh = func() {}
	first := visionAdmissionSpec(t, "first", true)
	second := visionAdmissionSpec(t, "second", true)
	write := func(b DirectPiModelSpec) {
		row := func(spec DirectPiModelSpec) map[string]any {
			return map[string]any{"state": "loaded", "id": spec.Model, "pi_model": spec.PiModel, "base_url": spec.BaseURL, "pi_spec": spec}
		}
		writeRuntimeIndex(t, fake.state, map[string]any{"schema": runtimeIndexSchemaV1, "models": []any{row(first), row(b)}})
	}
	write(second)
	version := lib.diskVersion()
	stale, record, found := findDiskModelByPiModel(fake.state, second.PiModel)
	if !found {
		t.Fatal("missing second index entry")
	}
	paused, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var blocked atomic.Bool
	lib.healthCheck = func(ctx context.Context, url string) bool {
		if strings.HasPrefix(url, strings.TrimSuffix(first.BaseURL, "/v1")) && blocked.CompareAndSwap(false, true) {
			close(paused)
			<-release
		}
		return true
	}
	go func() { defer close(done); lib.BootstrapDiskFastPath(t.Context()) }()
	select {
	case <-paused:
	case <-done:
		t.Fatal("bootstrap skipped the first row")
	}
	updated := second
	updated.Vision = false
	write(updated)
	err := lib.EnsureLoaded(t.Context(), second.PiModel)
	close(release)
	<-done
	if err != nil {
		t.Fatal(err)
	}
	assertPiInput(t, fake.state, second.Provider, piInput(false))
	if lib.tryDiskLoadedFastPath(t.Context(), stale, record, version, diskLoadedFastPathOptions{}) {
		t.Fatal("admitted a record scanned before a newer profile revision")
	}
	assertPiInput(t, fake.state, second.Provider, piInput(false))
	lib.BootstrapDiskFastPath(t.Context())
	assertPiInput(t, fake.state, first.Provider, piInput(true))
	assertPiInput(t, fake.state, second.Provider, piInput(false))

}

func TestPiVisionCorruptPlanVetoesUnverifiedIndex(t *testing.T) {
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	lib.backgroundRefresh = func() {}
	spec := visionAdmissionSpec(t, "demo", true)
	writeVisionIndex(t, fake.state, spec, spec)
	plan := makeDiskModelRecord(testModel, "loaded", spec.PiModel, spec.BaseURL, spec.Model, "")
	plan["pi_spec"] = "invalid"
	writeDiskModelRecord(t, fake.state, "demo.json", plan)
	if !scanLibraryModelFiles(fake.state).hadParseErrors {
		t.Error("lost saved plan parse failure")
	}
	if err := lib.EnsureLoaded(t.Context(), spec.PiModel); err != nil {
		t.Fatal(err)
	}
	assertPiInput(t, fake.state, spec.Provider, piInput(false))
	plan["pi_spec"] = spec
	plan["plan"].(map[string]any)["launch"].(map[string]any)["vision"] = "gpu"
	writeDiskModelRecord(t, fake.state, "demo.json", plan)
	writeDiskModelRecord(t, fake.state, "unrelated.json", map[string]any{"id": "other", "pi_spec": "invalid"})
	if err := lib.EnsureLoaded(t.Context(), spec.PiModel); err != nil {
		t.Fatal(err)
	}
	assertPiInput(t, fake.state, spec.Provider, piInput(true))
}

func TestPiVisionWarmFallbackRechecksSavedPlan(t *testing.T) {
	for _, state := range []string{"idle", "failed", "dead port", "bare locator"} {
		for _, mode := range []string{"off", "unknown", "corrupt"} {
			t.Run(state+"/"+mode, func(t *testing.T) {
				fake := newFakeTool(t)
				lib := newEnsureLibrary(t, fake, 0)
				lib.healthCheck = gatewayAnswers
				spec := DirectPiModelSpec{Provider: "localmodels-lib-demo", Model: "demo", PiModel: "localmodels-lib-demo/demo", BaseURL: startHealthServer(t).URL + "/v1", Vision: true}
				row := loadedRowWithBaseURL(spec.BaseURL)
				row["pi_model"], row["pi_spec"], row["vision"] = spec.PiModel, spec, spec.Vision
				fake.write("status.json", status(row))
				lib.Refresh(t.Context())
				assertPiInput(t, fake.state, spec.Provider, piInput(true))
				plan := makeDiskModelRecord(testModel, "loaded", spec.PiModel, spec.BaseURL, spec.Model, "")
				plan["plan"].(map[string]any)["launch"].(map[string]any)["vision"] = mode
				if mode == "corrupt" {
					plan["pi_spec"] = "bad"
				}
				index := map[string]any{"id": testModel, "state": state, "pi_model": spec.PiModel}
				if state == "bare locator" {
					index["state"], index["base_url"] = "loaded", spec.BaseURL
					delete(plan, "pi_model")
					launchPlan := plan["plan"].(map[string]any)
					delete(launchPlan, "model")
					delete(launchPlan["endpoint"].(map[string]any), "model")
				}
				writeDiskModelRecord(t, fake.state, "demo.json", plan)
				if state == "dead port" {
					old := startHealthServer(t)
					old.Close()
					index["state"], index["base_url"] = "loaded", old.URL+"/v1"
				}
				writeRuntimeIndex(t, fake.state, map[string]any{"schema": runtimeIndexSchemaV1, "models": []any{index}})
				if lib.IsLoadedHealthy(t.Context(), spec.PiModel) {
					assertPiInput(t, fake.state, spec.Provider, piInput(false))
				}
				if err := lib.EnsureLoaded(t.Context(), spec.PiModel); err != nil {
					t.Fatal(err)
				}
				assertPiInput(t, fake.state, spec.Provider, piInput(false))
				if err := lib.EnsureLoadedByID(t.Context(), testModel); err != nil {
					t.Fatal(err)
				}
				assertPiInput(t, fake.state, spec.Provider, piInput(false))
			})
		}
	}
}

func TestPiVisionColdSelectorlessPlanVeto(t *testing.T) {
	for _, mode := range []string{"off", "unknown", "negative spec"} {
		t.Run(mode, func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newEnsureLibrary(t, fake, 0)
			lib.backgroundRefresh = func() {}
			spec := visionAdmissionSpec(t, "demo", true)
			writeVisionIndex(t, fake.state, spec, spec)
			plan := map[string]any{"endpoint": map[string]any{"base_url": spec.BaseURL}}
			record := map[string]any{"id": testModel, "state": "loaded", "plan": plan}
			if mode == "negative spec" {
				record["pi_spec"] = map[string]any{"vision": false}
			} else {
				plan["launch"] = map[string]any{"vision": mode}
			}
			writeDiskModelRecord(t, fake.state, "demo.json", record)
			if err := lib.EnsureLoaded(t.Context(), spec.PiModel); err != nil {
				t.Fatal(err)
			}
			assertPiInput(t, fake.state, spec.Provider, piInput(false))
		})
	}
}

func TestPiVisionPlanScanLimit(t *testing.T) {
	fake := newFakeTool(t)
	spec := DirectPiModelSpec{Provider: "localmodels-lib-demo", Model: "demo", PiModel: "localmodels-lib-demo/demo", BaseURL: startHealthServer(t).URL + "/v1", Vision: true}
	writeVisionIndex(t, fake.state, spec, spec)
	writeDiskModelRecord(t, fake.state, "target.json", makeDiskModelRecord(testModel, "loaded", spec.PiModel, spec.BaseURL, spec.Model, ""))
	row := loadedRowWithBaseURL(spec.BaseURL)
	row["pi_model"], row["pi_spec"] = spec.PiModel, spec
	fake.write("status.json", status(row))
	for i := 1; i <= DefaultMaxKitCatalogModels; i++ {
		id := fmt.Sprintf("idle-%04d", i)
		writeDiskModelRecord(t, fake.state, id+".json", map[string]any{"id": id, "state": "idle"})
		if i == 256 || i >= DefaultMaxKitCatalogModels-1 {
			t.Run(id, func(t *testing.T) {
				if scanLibraryModelFiles(fake.state).hadParseErrors != (i == DefaultMaxKitCatalogModels) {
					t.Error("wrong truncation flag")
				}
				lib := newEnsureLibrary(t, fake, 0)
				lib.backgroundRefresh = func() {}
				if err := lib.EnsureLoaded(t.Context(), spec.PiModel); err != nil {
					t.Fatal(err)
				}
				assertPiInput(t, fake.state, spec.Provider, piInput(false))
				lib.Refresh(t.Context())
				assertPiInput(t, fake.state, spec.Provider, piInput(false))
			})
		}
	}
}

func visionAdmissionSpec(t *testing.T, name string, vision bool) DirectPiModelSpec {
	t.Helper()
	provider := "localmodels-lib-" + name
	return DirectPiModelSpec{
		Provider: provider, Model: name, PiModel: provider + "/" + name,
		BaseURL: startHealthServer(t).URL + "/v1", Vision: vision,
		ContextTokens: 65536, Efforts: []string{},
	}
}

func visionStatusRow(id string, spec DirectPiModelSpec) map[string]any {
	row := loadedRowWithBaseURL(spec.BaseURL)
	row["id"], row["pi_model"], row["pi_spec"], row["vision"] = id, spec.PiModel, spec, spec.Vision
	return row
}

func visionIndexRow(id string, spec DirectPiModelSpec) map[string]any {
	return map[string]any{"id": id, "state": "loaded", "pi_model": spec.PiModel, "base_url": spec.BaseURL, "pi_spec": spec}
}

func TestPiVisionIncompleteIndexMissRestrictsFallback(t *testing.T) {
	for _, mode := range []string{"malformed field", "malformed spec", "truncated index", "unreadable JSON"} {
		for _, warm := range []bool{false, true} {
			for _, byID := range []bool{false, true} {
				t.Run(fmt.Sprintf("%s/warm=%t/byID=%t", mode, warm, byID), func(t *testing.T) {
					checkIncompleteVisionIndex(t, mode, warm, byID)
				})
			}
		}
	}
}

func checkIncompleteVisionIndex(t *testing.T, mode string, warm, byID bool) {
	t.Helper()
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	lib.healthCheck = gatewayAnswers
	lib.backgroundRefresh = func() {}
	a := visionAdmissionSpec(t, "demo", true)
	b := visionAdmissionSpec(t, "other", true)
	fake.write("status.json", status(visionStatusRow(testModel, a), visionStatusRow("other", b)))
	if warm {
		lib.Refresh(t.Context())
		assertPiInput(t, fake.state, a.Provider, piInput(true))
	}
	plan := makeDiskModelRecord(testModel, "loaded", a.PiModel, a.BaseURL, a.Model, "")
	plan["plan"].(map[string]any)["launch"].(map[string]any)["vision"] = "gpu"
	if byID {
		plan["pi_spec"] = a
	}
	writeDiskModelRecord(t, fake.state, "demo.json", plan)
	records := []any{visionIndexRow("other", b)}
	target := visionIndexRow(testModel, a)
	switch mode {
	case "malformed field":
		target["pi_spec"] = map[string]any{"vision": false, "context_tokens": "bad"}
	case "malformed spec":
		target["pi_spec"] = "bad"
	case "truncated index":
		for len(records) < DefaultMaxKitCatalogModels {
			records = append(records, map[string]any{"id": fmt.Sprintf("idle-%04d", len(records)), "state": "idle"})
		}
		target["pi_spec"] = map[string]any{"vision": false}
	}
	if mode == "unreadable JSON" {
		if err := os.WriteFile(filepath.Join(fake.state, runtimeIndexFilename), []byte(`{"models":[`), 0o600); err != nil {
			t.Fatal(err)
		}
	} else {
		writeRuntimeIndex(t, fake.state, map[string]any{"schema": runtimeIndexSchemaV1, "models": append(records, target)})
	}
	var err error
	if byID {
		err = lib.EnsureLoadedByID(t.Context(), testModel)
	} else {
		err = lib.EnsureLoaded(t.Context(), a.PiModel)
	}
	if err != nil {
		t.Fatal(err)
	}
	assertPiInput(t, fake.state, a.Provider, piInput(false))
	if mode == "unreadable JSON" {
		lib.Refresh(t.Context())
		assertPiInput(t, fake.state, a.Provider, piInput(false))
		return
	}
	if err := lib.EnsureLoaded(t.Context(), b.PiModel); err != nil {
		t.Fatal(err)
	}
	assertPiInput(t, fake.state, b.Provider, piInput(true))
}

func TestPiVisionContinuousLoadVeto(t *testing.T) {
	for _, provider := range []string{"localmodels-lib-demo", "localmodels-library", "localmodels"} {
		for _, method := range []string{"health", "selector", "id", "implicit", "explicit"} {
			t.Run(provider+"/"+method, func(t *testing.T) {
				fake := newFakeTool(t)
				lib := newEnsureLibrary(t, fake, 0)
				lib.backgroundRefresh = func() {}
				spec := visionAdmissionSpec(t, "demo", false)
				spec.Provider, spec.PiModel = provider, provider+"/demo"
				fake.write("status.json", status(visionStatusRow(testModel, spec)))
				lib.Refresh(t.Context())
				assertPiInput(t, fake.state, provider, piInput(false))
				spec.Vision = true
				writeVisionIndex(t, fake.state, spec, spec)
				var err error
				switch method {
				case "health":
					if !lib.IsLoadedHealthy(t.Context(), spec.PiModel) {
						t.Fatal("healthy legacy load was rejected")
					}
				case "selector":
					err = lib.EnsureLoaded(t.Context(), spec.PiModel)
				case "id":
					err = lib.EnsureLoadedByID(t.Context(), testModel)
				default:
					target := ""
					if method == "explicit" {
						target = testModel
					}
					applyVisionSource(t, fake, lib, target)
				}
				if err != nil {
					t.Fatal(err)
				}
				if got, ok := lib.PiSpecForModel(spec.PiModel); !ok || got.Vision || lib.Snapshot().Models[0].Vision {
					t.Error("stale disk metadata overrode live text capability")
				}
				assertPiInput(t, fake.state, provider, piInput(false))
			})
		}
	}
}

func applyVisionSource(t *testing.T, fake *fakeTool, lib *Library, target string) {
	t.Helper()
	ms := NewModelSource(ModelSourceOptions{StateDirectory: fake.state, Tool: &fake.tool, Library: lib})
	defer ms.Close()
	lib.withPiSettingsSync = ms.WithPiSettingsSync
	if _, err := ms.Apply(t.Context(), ModelSourceApply{Mode: "local", Runtime: "pi", LocalModelID: target}); err != nil {
		t.Fatal(err)
	}
}

func TestPiVisionRechecksUnavailableStatus(t *testing.T) {
	for _, byID := range []bool{false, true} {
		t.Run(fmt.Sprintf("byID=%t", byID), func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newEnsureLibrary(t, fake, 0)
			lib.progressInterval = time.Hour
			lib.backgroundRefresh = func() {}
			spec := visionAdmissionSpec(t, "demo", true)
			spec.ContextTokens, spec.Efforts = 131072, []string{"low", "high"}
			fake.write("status.json", status(visionStatusRow(testModel, spec)))
			lib.Refresh(t.Context())
			assertPiInput(t, fake.state, spec.Provider, piInput(true))
			fake.write("status-exit", 1)
			if lib.Refresh(t.Context()).Available {
				t.Fatal("expected unavailable snapshot")
			}
			if err := os.Remove(filepath.Join(fake.state, "status-exit")); err != nil {
				t.Fatal(err)
			}
			writeVisionIndex(t, fake.state, spec, map[string]any{"vision": false})
			before := len(callsWithPrefix(fake, "status "))
			for range 2 {
				var err error
				if byID {
					err = lib.EnsureLoadedByID(t.Context(), testModel)
				} else {
					err = lib.EnsureLoaded(t.Context(), spec.PiModel)
				}
				if err != nil {
					t.Errorf("healthy load did not recover: %v", err)
				}
			}
			if len(callsWithPrefix(fake, "status ")) != before+1 || len(callsWithPrefix(fake, "load ")) != 0 {
				t.Error("expected one status read to recover both turns without reloading")
			}
			assertVisionProfileSettings(t, fake, lib, spec)
		})
	}
}

func assertVisionProfileSettings(t *testing.T, fake *fakeTool, lib *Library, want DirectPiModelSpec) {
	t.Helper()
	assertPiInput(t, fake.state, want.Provider, piInput(false))
	got, ok := lib.PiSpecForModel(want.PiModel)
	if !ok || got.ContextTokens != want.ContextTokens || !slices.Equal(got.Efforts, want.Efforts) || got.Vision {
		t.Errorf("admitted context=%d efforts=%v vision=%t", got.ContextTokens, got.Efforts, got.Vision)
	}
	model := readManagedPiModels(ManagedPiDir(fake.state))[want.Provider].Models[0]
	levels := piThinkingLevelMapForControl(want.Efforts, "", false)
	if model.ContextWindow != want.ContextTokens || !thinkingLevelMapsEqual(model.ThinkingLevelMap, levels) {
		t.Errorf("published context=%d or incorrect effort levels", model.ContextWindow)
	}
}

func TestPiVisionLiveSettingsRemainAuthoritative(t *testing.T) {
	for _, source := range []string{"plan", "index"} {
		t.Run(source, func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newEnsureLibrary(t, fake, 0)
			lib.backgroundRefresh = func() {}
			spec := visionAdmissionSpec(t, "demo", true)
			spec.ContextTokens, spec.Efforts, spec.DefaultEffort = 16384, []string{"none", "low", "high"}, "high"
			fake.write("status.json", status(visionStatusRow(testModel, spec)))
			lib.Refresh(t.Context())

			// A stale plan can veto vision without raising a degraded window,
			// removing the off switch or advertising unsupported effort levels.
			offered := []string{"low", "medium", "high"}
			if source == "plan" {
				plan := makeDiskModelRecord(testModel, "loaded", spec.PiModel, spec.BaseURL, spec.Model, "")
				plan["catalog_entry"] = map[string]any{"reasoning_efforts": offered}
				writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json", plan)
			} else {
				writeVisionIndex(t, fake.state, spec, map[string]any{
					"pi_model": spec.PiModel, "vision": false, "efforts": offered, "context_tokens": 32768,
				})
			}
			check := func() {
				t.Helper()
				assertVisionProfileSettings(t, fake, lib, spec)
				if got, _ := lib.PiSpecForModel(spec.PiModel); got.DefaultEffort != spec.DefaultEffort {
					t.Fatalf("default effort = %q", got.DefaultEffort)
				}
			}
			if err := lib.EnsureLoadedByID(t.Context(), testModel); err != nil {
				t.Fatal(err)
			}
			check()
			lib.Refresh(t.Context())
			check()
			for _, target := range []string{"", testModel} {
				applyVisionSource(t, fake, lib, target)
				check()
			}
		})
	}
}

func TestPiVisionDiskFillsOnlyOmittedLiveFields(t *testing.T) {
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	spec := visionAdmissionSpec(t, "demo", false)
	plan := makeDiskModelRecord(testModel, "loaded", spec.PiModel, spec.BaseURL, spec.Model, "")
	plan["catalog_entry"] = map[string]any{"reasoning_efforts": []string{"low", "high"}}
	writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json", plan)
	writeVisionIndex(t, fake.state, spec, map[string]any{"context_tokens": 49152, "vision": false})

	for _, efforts := range [][]string{nil, {}} {
		spec.ContextTokens, spec.Efforts = 0, efforts
		fake.write("status.json", status(visionStatusRow(testModel, spec)))
		lib.Refresh(t.Context())
		want := spec
		want.ContextTokens = 49152
		if efforts == nil {
			want.Efforts = []string{"low", "high"}
		}
		assertVisionProfileSettings(t, fake, lib, want)
	}
}

func TestPiVisionApplyUsesCurrentLoadedSet(t *testing.T) {
	for _, target := range []string{"", testModel} {
		t.Run("target="+target, func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newEnsureLibrary(t, fake, 0)
			lib.backgroundRefresh = func() {}
			a, b := visionAdmissionSpec(t, "a", true), visionAdmissionSpec(t, "b", true)
			fake.write("status.json", status(visionStatusRow(testModel, a)))
			lib.Refresh(t.Context())
			writeVisionIndex(t, fake.state, a, a)
			a.Vision = false
			fake.write("status.json", status(visionStatusRow(testModel, a), visionStatusRow("other", b)))
			before := len(callsWithPrefix(fake, "status "))
			applyVisionSource(t, fake, lib, target)
			if len(callsWithPrefix(fake, "status ")) != before+1 {
				t.Fatal("Apply should reconcile the loaded set with one fresh status read")
			}
			assertPiInput(t, fake.state, a.Provider, piInput(false))
			assertPiInput(t, fake.state, b.Provider, piInput(true))
		})
	}
}

func TestPiVisionWaitsForReplacementProfile(t *testing.T) {
	for _, action := range []string{ActionLoad, ActionUpgradeEngine} {
		t.Run(action, func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newEnsureLibrary(t, fake, 0)
			spec := visionAdmissionSpec(t, "demo", true)
			fake.write("status.json", status(visionStatusRow(testModel, spec)))
			lib.Refresh(t.Context())

			waiting := make(chan struct{})
			lib.testWaiting = func(string) { close(waiting) }
			lib.mu.Lock()
			lib.jobs[testModel] = &job{action: Action{Name: action, Model: testModel}}
			if action == ActionUpgradeEngine {
				lib.engineUpgrades[testModel] = &engineUpgradeOverlay{restarting: true}
			}
			lib.mu.Unlock()

			// Status during teardown can still describe the old vision server.
			before := len(callsWithPrefix(fake, "status "))
			done := make(chan error, 1)
			go func() { done <- lib.EnsureLoaded(t.Context(), spec.PiModel) }()
			select {
			case err := <-done:
				t.Fatalf("Run returned during replacement: %v", err)
			case <-waiting:
			case <-time.After(5 * time.Second):
				t.Fatal("Run did not wait for the replacement")
			}
			if len(callsWithPrefix(fake, "status ")) != before {
				t.Error("Run read status during teardown")
			}
			spec.Vision = false
			fake.write("status.json", status(visionStatusRow(testModel, spec)))
			lib.mu.Lock()
			delete(lib.jobs, testModel)
			delete(lib.engineUpgrades, testModel)
			delete(lib.piInstances, testModel)
			lib.markJobEndedLocked(testModel)
			lib.mu.Unlock()
			lib.Refresh(t.Context())
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			assertPiInput(t, fake.state, spec.Provider, piInput(false))
		})
	}
}

func TestPiVisionRunDuringByokSwitchKeepsByokDefault(t *testing.T) {
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	spec := visionAdmissionSpec(t, "demo", true)
	spec.Efforts = []string{"low", "high"}
	fake.write("status.json", status(visionStatusRow(testModel, spec)))
	lib.Refresh(t.Context())
	spec.Vision = false
	writeVisionIndex(t, fake.state, spec, spec)
	ms := NewModelSource(ModelSourceOptions{StateDirectory: fake.state, Tool: &fake.tool, Library: lib})
	defer ms.Close()
	lib.withPiSettingsSync = ms.WithPiSettingsSync
	piDir := ManagedPiDir(fake.state)
	if err := WriteModelSourceState(fake.state, storedModelSourceFile{Mode: "local", Runtime: "pi", RuntimeModel: spec.PiModel}); err != nil {
		t.Fatal(err)
	}
	unlock, err := acquirePiFileLock(filepath.Join(piDir, "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	creds := ByokCredentials{Protocol: "openai-chat", BaseURL: "https://api.example.com", Path: "/v1", Endpoint: "/chat/completions", ModelID: "alpha", APIKey: "test"}
	// Give the waiting Run time to acquire the profile lock if it is
	// released while the runtime paths are being serialized.
	paths := make(map[string]string)
	for i := range 512 {
		paths[fmt.Sprintf("runtime-%d", i)] = "bin"
	}
	applied := make(chan error, 1)
	go func() {
		_, err := ms.withSettingsSyncWriteLocked(func() (wire.ModelSourceStatus, error) {
			return ms.materializeByokLocked(creds, paths)
		})
		applied <- err
	}()
	waitFor(t, "BYOK provider write", func() bool {
		return len(readManagedPiModels(piDir)[byokPiProviderID].Models) == 1
	})
	run := make(chan error, 1)
	go func() { run <- lib.EnsureLoaded(t.Context(), spec.PiModel) }()
	waitFor(t, "local Run waiting on profile publication", ms.settingsSyncMissed.Load)
	unlock()
	if err := <-applied; err != nil {
		t.Fatal(err)
	}
	if err := <-run; err != nil {
		t.Fatal(err)
	}
	assertPiInput(t, fake.state, spec.Provider, piInput(false))
	settings := readManagedPiSettings(piDir)
	if overlay := ReadOverlay(fake.state); overlay == nil || overlay.Mode != "byok" ||
		settings.DefaultProvider != byokPiProviderID || settings.DefaultModel != creds.ModelID {
		t.Fatalf("local Run changed the BYOK default to %s/%s", settings.DefaultProvider, settings.DefaultModel)
	}
}

func TestPiVisionRunRechecksFailedEndpoint(t *testing.T) {
	for _, warm := range []bool{false, true} {
		t.Run(fmt.Sprintf("warm=%t", warm), func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newEnsureLibrary(t, fake, 0)
			spec := visionAdmissionSpec(t, "demo", true)
			fake.write("status.json", status(visionStatusRow(testModel, spec)))
			if warm {
				lib.Refresh(t.Context())
			}
			writeVisionIndex(t, fake.state, spec, spec)
			replacement := visionAdmissionSpec(t, "demo", false)
			lib.healthCheck = func(context.Context, string) bool {
				// A concurrent refresh can commit an observation of the old
				// endpoint just before this health probe reports its failure.
				lib.Refresh(t.Context())
				fake.write("status.json", status(visionStatusRow(testModel, replacement)))
				return false
			}
			if err := lib.EnsureLoaded(t.Context(), spec.PiModel); err != nil {
				t.Fatal(err)
			}
			if got, _ := lib.PiSpecForModel(spec.PiModel); got.BaseURL != replacement.BaseURL || got.Vision {
				t.Fatal("reused the failed vision endpoint")
			}
			assertPiInput(t, fake.state, spec.Provider, piInput(false))
		})
	}
}

func TestPiVisionRunReusesStartupStatus(t *testing.T) {
	for _, byID := range []bool{false, true} {
		t.Run(fmt.Sprintf("byID=%t", byID), func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newEnsureLibrary(t, fake, 0)
			spec := visionAdmissionSpec(t, "demo", false)
			spec.ContextTokens = 131072
			fake.write("status.json", status(visionStatusRow(testModel, spec)))
			fake.write("status-wait", 1)
			gate := filepath.Join(fake.state, "status-wait")
			defer os.Remove(gate)
			ready := make(chan struct{})
			go func() {
				defer close(ready)
				lib.Refresh(t.Context())
			}()
			waitFor(t, "startup status", func() bool {
				_, err := os.Stat(filepath.Join(fake.state, "status-entered"))
				return err == nil
			})
			go func() { _ = os.Remove(gate) }()
			var err error
			if byID {
				err = lib.EnsureLoadedByID(t.Context(), testModel)
			} else {
				err = lib.EnsureLoaded(t.Context(), spec.PiModel)
			}
			if err != nil {
				t.Fatal(err)
			}
			<-ready
			if n := len(callsWithPrefix(fake, "status ")); n != 1 {
				t.Fatalf("status reads = %d, want one shared read", n)
			}
			assertVisionProfileSettings(t, fake, lib, spec)
		})
	}
}

// Pause a force reload between its result and process exit.
func holdVisionReload(t *testing.T, lib *Library) (chan<- jobTailResult, <-chan struct{}) {
	t.Helper()
	events, ended := make(chan libraryEvent, 1), make(chan jobTailResult, 1)
	events <- libraryEvent{Event: "result"}
	close(events)
	t.Cleanup(func() { close(ended) })
	answer := newPendingAnswer()
	supervised := make(chan struct{})
	go func() {
		defer close(supervised)
		lib.superviseJob(Action{Name: ActionLoad, Model: testModel, Force: true}, events, ended, answer, false)
	}()
	if refusal, ok := answer.await(t.Context(), soon()); refusal != nil || !ok {
		t.Fatalf("load refused: %v", refusal)
	}
	return ended, supervised
}

func TestPiVisionOverlappingRefreshCannotReleaseReload(t *testing.T) {
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	probing, resume := make(chan struct{}, 1), make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/props" {
			probing <- struct{}{}
			<-resume
		}
	}))
	defer server.Close()
	defer close(resume)
	spec := visionAdmissionSpec(t, "demo", true)
	spec.BaseURL = server.URL + "/v1"
	fake.write("status.json", status(visionStatusRow(testModel, spec)))
	lib.Refresh(t.Context())

	// A concurrent status can still be probing /props when the job ends.
	ended, supervised := holdVisionReload(t, lib)
	spec.Efforts = []string{"low"}
	fake.write("status.json", status(visionStatusRow(testModel, spec)))
	writeVisionIndex(t, fake.state, spec, spec)
	go lib.Refresh(t.Context())
	select {
	case <-probing:
	case <-time.After(5 * time.Second):
		t.Fatal("status never reached the old endpoint")
	}
	waiting, done := make(chan struct{}), make(chan error, 1)
	lib.testWaiting = func(string) { close(waiting) }
	go func() { done <- lib.EnsureLoaded(t.Context(), spec.PiModel) }()
	select {
	case <-waiting:
	case err := <-done:
		t.Fatalf("Run returned before load completion: %v", err)
	}
	spec.Vision, spec.Efforts = false, []string{}
	fake.write("status.json", status(visionStatusRow(testModel, spec)))
	writeVisionIndex(t, fake.state, spec, spec)
	fake.write("status-wait", 1)
	gate := filepath.Join(fake.state, "status-wait")
	defer os.Remove(gate)
	ended <- jobTailResult{}
	waitFor(t, "reload completion", func() bool {
		lib.mu.Lock()
		defer lib.mu.Unlock()
		return lib.jobs[testModel] == nil
	})
	resume <- struct{}{}
	waitFor(t, "post-load status", func() bool {
		_, err := os.Stat(filepath.Join(fake.state, "status-entered"))
		return err == nil
	})
	select {
	case err := <-done:
		t.Fatalf("overlapping status released the Run: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	if err := os.Remove(gate); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	<-supervised
	assertPiInput(t, fake.state, spec.Provider, piInput(false))
}

func TestPiVisionChangedHealthPathVetoesAndRefreshes(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/ready" {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	}))
	defer server.Close()
	for _, sparse := range []bool{false, true} {
		for _, byID := range []bool{false, true} {
			t.Run(fmt.Sprintf("sparse=%t/byID=%t", sparse, byID), func(t *testing.T) {
				fake := newFakeTool(t)
				lib := newEnsureLibrary(t, fake, 0)
				lib.healthCheck = gatewayAnswers
				spec := visionAdmissionSpec(t, "demo", true)
				spec.BaseURL = server.URL + "/v1"
				fake.write("status.json", status(visionStatusRow(testModel, spec)))
				lib.Refresh(t.Context())
				assertPiInput(t, fake.state, spec.Provider, piInput(true))
				spec.Vision = false
				row := visionIndexRow(testModel, spec)
				row["health_url"] = server.URL + "/ready"
				if sparse {
					row["pi_spec"] = map[string]any{"vision": false}
				}
				writeRuntimeIndex(t, fake.state, map[string]any{"schema": runtimeIndexSchemaV1, "models": []any{row}})
				// Even a lagging positive status must honor the same-base veto.
				if !byID {
					fake.write("status.json", status(visionStatusRow(testModel, spec)))
				}
				if lib.IsLoadedHealthy(t.Context(), spec.PiModel) {
					t.Error("failed readiness check was bypassed through /health")
				}
				before := len(callsWithPrefix(fake, "status "))
				var err error
				if byID {
					err = lib.EnsureLoadedByID(t.Context(), testModel)
				} else {
					err = lib.EnsureLoaded(t.Context(), spec.PiModel)
				}
				if err != nil {
					t.Fatal(err)
				}
				if len(callsWithPrefix(fake, "status ")) <= before {
					t.Error("failed readiness check did not force fresh status")
				}
				assertPiInput(t, fake.state, spec.Provider, piInput(false))
			})
		}
	}
}

func readVisionModels(t *testing.T, path string) map[string]map[string]map[string]any {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]map[string]map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	return doc
}

func TestPiVisionOverrideKeys(t *testing.T) {
	model := piModelEntry{ID: "demo", Input: piInput(false), ContextWindow: 16384}
	for _, tc := range []struct {
		raw   string
		match bool
	}{
		{`{"modelOverrides":{"demo":{"input":["text"],"contextWindow":16384}}}`, true},
		{`{"modelOverrides":{"Demo":{"input":["image"]}}}`, true},
		{`{"modelOverrides":{},"modelOverrides":{}}`, false},
		{`{"modeloverrides":{},"modelOverrides":{}}`, false},
		{`{"modelOverrides":{"demo":{"Input":["text"]}}}`, false},
		{`{"modelOverrides":{"demo":{"contextWindow":32768,"contextWindow":16384}}}`, false},
	} {
		var entry piProviderEntry
		if err := json.Unmarshal([]byte(tc.raw), &entry); err != nil {
			t.Fatal(err)
		}
		if entry.localOverridesMatch(model) != tc.match {
			t.Errorf("expected match=%t for %s", tc.match, tc.raw)
		}
	}
}

func TestPiVisionManagedModelOverrides(t *testing.T) {
	for _, path := range []string{"cold", "warm", "byID", "refresh", "apply", "standalone"} {
		for _, tc := range []struct{ name, fields string }{
			{"input", `"input":["text","image"]`},
			{"contextWindow", `"contextWindow":32768`},
			{"foldedInput", `"input":["text","image"],"Input":["text"]`},
			{"foldedContext", `"contextWindow":32768,"ContextWindow":16384`},
			{"foldedProvider", `"input":["text","image"]`},
			{"duplicateInput", `"input":["text","image"],"input":["text"]`},
			{"nullInput", `"input":null`},
			{"nullContext", `"contextWindow":null`},
		} {
			t.Run(path+"/"+tc.name, func(t *testing.T) {
				fake := newFakeTool(t)
				if path == "standalone" {
					fake.tool.Python = ""
				}
				lib := newEnsureLibrary(t, fake, 0)
				lib.backgroundRefresh = func() {}
				spec := visionAdmissionSpec(t, "demo", false)
				spec.ContextTokens = 16384
				fake.write("status.json", status(visionStatusRow(testModel, spec)))
				writeVisionIndex(t, fake.state, spec, spec)
				if path == "warm" || path == "byID" {
					lib.Refresh(t.Context())
				}
				piDir, _, err := SyncLocalPiProfile(fake.state, []DirectPiModelSpec{spec}, spec.PiModel)
				if err != nil {
					t.Fatal(err)
				}
				if path == "standalone" && !lib.IsLoadedHealthy(t.Context(), spec.PiModel) {
					t.Fatal("standalone text-only profile was refused before override")
				}
				models := filepath.Join(piDir, "models.json")
				doc := readVisionModels(t, models)
				provider := doc["providers"][spec.Provider]
				provider["modelOverrides"] = json.RawMessage(`{"demo":{"samplingParams":{"temperature":0.25},` + tc.fields + `}}`)
				if tc.name == "foldedProvider" {
					provider["modeloverrides"] = map[string]any{}
				}
				if err := writePrivateJSON(models, doc); err != nil {
					t.Fatal(err)
				}
				if managedPiMatchesLocalSpec(fake.state, spec) {
					t.Error("stale override accepted as a matching profile")
				}
				switch path {
				case "standalone":
					if lib.IsLoadedHealthy(t.Context(), spec.PiModel) || lib.EnsureLoaded(t.Context(), spec.PiModel) == nil {
						t.Error("standalone admission accepted a conflicting override")
					}
					return
				case "apply":
					applyVisionSource(t, fake, lib, testModel)
				case "refresh":
					lib.Refresh(t.Context())
				case "byID":
					err = lib.EnsureLoadedByID(t.Context(), testModel)
				default:
					err = lib.EnsureLoaded(t.Context(), spec.PiModel)
				}
				if err != nil {
					t.Fatal(err)
				}
				repaired := readVisionModels(t, models)["providers"][spec.Provider]
				if _, ok := repaired["modeloverrides"]; ok {
					t.Error("ambiguous provider override survived repair")
				}
				overrides := repaired["modelOverrides"].(map[string]any)
				got := overrides[spec.Model].(map[string]any)
				if len(got) != 1 || got["samplingParams"].(map[string]any)["temperature"] != 0.25 {
					t.Fatalf("unexpected override after repair: %v", got)
				}
				if !managedPiMatchesLocalSpec(fake.state, spec) {
					t.Fatal("repaired profile does not match the local spec")
				}
			})
		}
	}
}

func TestPiVisionColdApplyReconcilesSiblingProfiles(t *testing.T) {
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	lib.backgroundRefresh = func() {}
	a, b := visionAdmissionSpec(t, "a", false), visionAdmissionSpec(t, "b", true)
	if _, _, err := SyncLocalPiProfile(fake.state, []DirectPiModelSpec{a, b}, b.PiModel); err != nil {
		t.Fatal(err)
	}
	b.Vision = false
	writeRuntimeIndex(t, fake.state, map[string]any{"schema": runtimeIndexSchemaV1, "models": []any{
		visionIndexRow(testModel, a), visionIndexRow("other", b),
	}})
	fake.write("status.json", status(visionStatusRow(testModel, a), visionStatusRow("other", b)))
	applyVisionSource(t, fake, lib, testModel)
	assertPiInput(t, fake.state, a.Provider, piInput(false))
	assertPiInput(t, fake.state, b.Provider, piInput(false))
}

func TestPiVisionMalformedOverrideRepair(t *testing.T) {
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	lib.backgroundRefresh = func() {}
	spec := visionAdmissionSpec(t, "demo", false)
	writeVisionIndex(t, fake.state, spec, spec)
	dir, _, err := SyncLocalPiProfile(fake.state, []DirectPiModelSpec{spec}, spec.PiModel)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "models.json")
	doc := readVisionModels(t, path)
	for _, invalid := range []string{`"bad"`, `[]`, `null`, `{"demo":"bad"}`, `{"demo":[]}`, `{"demo":null}`} {
		doc["providers"][spec.Provider]["modelOverrides"] = json.RawMessage(invalid)
		if err := writePrivateJSON(path, doc); err != nil {
			t.Fatal(err)
		}
		if err := lib.EnsureLoaded(t.Context(), spec.PiModel); err != nil {
			t.Errorf("override %s: %v", invalid, err)
			continue
		}
		if !managedPiMatchesLocalSpec(fake.state, spec) {
			t.Errorf("malformed override %s survived repair", invalid)
		}
	}
}

func TestPiVisionLateAdmissionJoinsReload(t *testing.T) {
	for _, ended := range []bool{false, true} {
		t.Run(fmt.Sprintf("ended=%t", ended), func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newEnsureLibrary(t, fake, 0)
			spec := visionAdmissionSpec(t, "demo", true)
			fake.write("status.json", status(visionStatusRow(testModel, spec)))
			lib.Refresh(t.Context())
			waiting, done := make(chan struct{}), make(chan error, 1)
			lib.testWaiting = func(string) { close(waiting) }
			lib.mu.Lock()
			if ended {
				lib.markJobEndedLocked(testModel)
			} else {
				lib.jobs[testModel] = &job{action: Action{Name: ActionLoad, Model: testModel}}
			}
			lib.mu.Unlock()
			go func() {
				target := piLoadTarget{id: testModel, piModel: spec.PiModel}
				done <- lib.ensureAndPublish(t.Context(), target, "loaded", time.Now(), false, 0)
			}()
			select {
			case err := <-done:
				t.Fatalf("late admission missed the pending reload: %v", err)
			case <-waiting:
			}
			select {
			case err := <-done:
				t.Fatalf("late admission returned before fresh status: %v", err)
			case <-time.After(50 * time.Millisecond):
			}
			if !ended {
				lib.mu.Lock()
				delete(lib.jobs, testModel)
				lib.markJobEndedLocked(testModel)
				lib.mu.Unlock()
			}
			spec.Vision = false
			fake.write("status.json", status(visionStatusRow(testModel, spec)))
			lib.Refresh(t.Context())
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			assertPiInput(t, fake.state, spec.Provider, piInput(false))
		})
	}
}

func TestPiVisionLateAdmissionSeesTerminalReload(t *testing.T) {
	for state, want := range map[string]string{"failed": "ENGINE_START_FAILED", "idle": CodeLoadFailed} {
		t.Run(state, func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newEnsureLibrary(t, fake, 200*time.Millisecond)
			row := model(testModel, state)
			if state == "failed" {
				row["error"] = map[string]any{"code": want, "detail": "engine exited"}
			}
			// The supervisor's final status arrived after observing "loading"
			// but before this caller acquired its turn. No further read is due.
			fake.write("status.json", status(row))
			lib.Refresh(t.Context())
			err := lib.ensureByIDWithMode(t.Context(), testModel, "loading", time.Now(), false)
			if got := loadCode(err); got != want {
				t.Fatalf("terminal %s returned %q, want %q", state, got, want)
			}
		})
	}
}

func TestPiVisionStopReleasesReload(t *testing.T) {
	for _, interrupted := range []bool{false, true} {
		t.Run(fmt.Sprintf("interrupted=%t", interrupted), func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newEnsureLibrary(t, fake, 0)
			spec := visionAdmissionSpec(t, "demo", true)
			fake.write("status.json", status(visionStatusRow(testModel, spec)))
			lib.Refresh(t.Context())
			ended, supervised := holdVisionReload(t, lib)
			waiting, run := make(chan struct{}), make(chan error, 1)
			lib.testWaiting = func(string) { close(waiting) }
			go func() { run <- lib.EnsureLoaded(t.Context(), spec.PiModel) }()
			<-waiting

			// Finish the job after StopAll fenced refreshes and before it can
			// reset the snapshot. A canceled stop must retry the missed status.
			fake.write("status.json", status(model(testModel, "idle")))
			fake.write("stack-down-all.json", map[string]any{
				"schema": stackDownSchema, "scope": "all", "ok": true,
				"subsystems": map[string]any{"library": map[string]any{"stopped": []string{testModel}}},
			})
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			stopped := make(chan error, 1)
			lib.lifecycleMu.Lock()
			go func() {
				_, err := lib.StopAll(ctx, StopOptions{Timeout: 5 * time.Second})
				stopped <- err
			}()
			waitFor(t, "stop fence", func() bool {
				lib.mu.Lock()
				defer lib.mu.Unlock()
				return lib.stoppingCount > 0
			})
			ended <- jobTailResult{}
			<-supervised
			if interrupted {
				cancel()
			}
			lib.lifecycleMu.Unlock()
			if err := <-stopped; (err != nil) != interrupted {
				t.Fatalf("unexpected stop outcome: %v", err)
			}
			select {
			case err := <-run:
				if loadCode(err) != CodeLoadFailed {
					t.Fatalf("stopped Run returned %v", err)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("Run still waiting after stop")
			}
			waitFor(t, "post-stop idle snapshot", func() bool {
				lib.mu.Lock()
				defer lib.mu.Unlock()
				return !lib.awaitingLoadLocked(testModel) && lib.current.Models[0].State == "idle"
			})
		})
	}
}

func TestPiVisionExplicitFalseMatchesProfileAndCatalog(t *testing.T) {
	for _, tc := range []struct {
		name         string
		rowVision    bool
		capabilities []string
		specVision   bool
	}{
		{name: "row_vision_false_overrides_pi_spec_true", rowVision: false, capabilities: []string{"coding", "vision"}, specVision: true},
		{name: "capabilities_without_vision_overrides_pi_spec_true", rowVision: true, capabilities: []string{"coding"}, specVision: true},
		{name: "pi_spec_false_overrides_row_vision_true", rowVision: true, capabilities: []string{"coding", "vision"}, specVision: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newEnsureLibrary(t, fake, 0)
			lib.backgroundRefresh = func() {}
			spec := visionAdmissionSpec(t, "contra", tc.specVision)
			row := loadedRowWithBaseURL(spec.BaseURL)
			row["id"], row["pi_model"], row["pi_spec"] = testModel, spec.PiModel, spec
			row["vision"], row["capabilities"] = tc.rowVision, tc.capabilities
			fake.write("status.json", status(row))
			snap := lib.Refresh(t.Context())
			assertPiInput(t, fake.state, spec.Provider, piInput(false))

			piModels := readManagedPiModels(ManagedPiDir(fake.state))[spec.Provider].Models
			profileHasVision := slices.Contains(piModels[0].Input, "image")
			catalog := NewPiCatalog(t.TempDir())
			merged := catalog.Merge([]provider.RuntimeDiagnostic{{
				Type:   "pi",
				Status: "ready",
				Models: []provider.RuntimeModel{{ID: spec.PiModel, Label: "Contra", SupportsVision: &profileHasVision}},
			}}, nil, &snap)
			if len(merged) != 1 || len(merged[0].Models) != 1 {
				t.Fatalf("unexpected catalog diagnostics: %+v", merged)
			}
			got := merged[0].Models[0].SupportsVision
			if got == nil || *got {
				t.Fatalf("published catalog supports_vision = %v, want false to match text-only Pi profile", got)
			}
		})
	}
}

func TestPiSpecsFromSnapshotReusesBoundedPlanLookup(t *testing.T) {
	stateDir := t.TempDir()
	modelsDir := filepath.Join(stateDir, "library", "models")
	if err := os.MkdirAll(modelsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	canonicalDeploy := filepath.Join(stateDir, "deploy-canonical")
	beyondDeploy := filepath.Join(stateDir, "deploy-beyond")
	for i := range maxDiskModelFiles + 10 {
		name := fmt.Sprintf("m-%04d.json", i)
		if err := os.WriteFile(filepath.Join(modelsDir, name), []byte(`{"id":"filler","state":"idle"}`), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writePlan := func(filename, id, baseURL, deployDir string) {
		t.Helper()
		raw := fmt.Sprintf(`{"id":%q,"state":"loaded","plan":{"endpoint":{"base_url":%q},"service":{"deploy_dir":%q}}}`, id, baseURL, deployDir)
		if err := os.WriteFile(filepath.Join(modelsDir, filename), []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writePlan(sanitizeModelFilename("canon-model")+".json", "canon-model", "http://127.0.0.1:18101/v1", canonicalDeploy)
	writePlan("zzz-beyond-cap.json", "beyond-model", "http://127.0.0.1:18102/v1", beyondDeploy)
	writePlan(sanitizeModelFilename("unsafe-model")+".json", "unsafe-model", "http://127.0.0.1:18103/v1", "../relative-escape")

	parsedSpec := DirectPiModelSpec{
		Provider: "localmodels-lib-parsed", Model: "parsed", PiModel: "localmodels-lib-parsed/parsed",
		BaseURL: "http://127.0.0.1:18100/v1", ContextTokens: 32768,
	}
	snap := wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{ID: "parsed-model", State: "loaded", PiModel: parsedSpec.PiModel, Endpoint: &wire.LocalModelEndpoint{BaseURL: parsedSpec.BaseURL}},
			{ID: "canon-model", State: "loaded", PiModel: "localmodels-lib-canon/canon", Endpoint: &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18101/v1"}},
			{ID: "beyond-model", State: "loaded", PiModel: "localmodels-lib-beyond/beyond", Endpoint: &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18102/v1"}},
			{ID: "unsafe-model", State: "loaded", PiModel: "localmodels-lib-unsafe/unsafe", Endpoint: &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18103/v1"}},
		},
	}
	specs := specsFromSnapshot(stateDir, snap, []DirectPiModelSpec{parsedSpec})
	byProvider := make(map[string]DirectPiModelSpec, len(specs))
	for _, s := range specs {
		byProvider[s.Provider] = s
	}
	wantCanonicalKey := filepath.Join(canonicalDeploy, "api-key")
	if got := byProvider["localmodels-lib-canon"].APIKeyFile; got != wantCanonicalKey {
		t.Fatalf("canonical keyFile = %q, want %q", got, wantCanonicalKey)
	}
	if got := byProvider["localmodels-lib-beyond"].APIKeyFile; got != "" {
		t.Fatalf("beyond-cap keyFile = %q, want empty because scan must stop at %d files", got, maxDiskModelFiles)
	}
	if got := byProvider["localmodels-lib-unsafe"].APIKeyFile; got != "" {
		t.Fatalf("unsafe relative deploy_dir keyFile = %q, want empty", got)
	}
}

func TestPiVisionCapabilitiesSanitizationAndOmittedVision(t *testing.T) {
	for _, tc := range []struct {
		name         string
		omitVision   bool
		rowVision    bool
		capabilities []string
		omitCaps     bool
		omitPiSpec   bool
		wantVision   bool
	}{
		{
			name:         "unknown_only_capabilities_veto_vision",
			rowVision:    true,
			capabilities: []string{"audio_realtime"},
			wantVision:   false,
		},
		{
			name:       "omitted_capabilities_keeps_declared_vision",
			rowVision:  true,
			omitCaps:   true,
			wantVision: true,
		},
		{
			name:       "omitted_row_vision_fails_closed",
			omitVision: true,
			omitCaps:   true,
			wantVision: false,
		},
		{
			name:       "legacy_row_without_pi_spec_or_capabilities_keeps_vision",
			rowVision:  true,
			omitCaps:   true,
			omitPiSpec: true,
			wantVision: true,
		},
		{
			name:         "legacy_row_without_pi_spec_unknown_only_capabilities_vetoes_vision",
			rowVision:    true,
			capabilities: []string{"audio_realtime"},
			omitPiSpec:   true,
			wantVision:   false,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newEnsureLibrary(t, fake, 0)
			lib.backgroundRefresh = func() {}
			spec := visionAdmissionSpec(t, "capcheck", true)
			row := loadedRowWithBaseURL(spec.BaseURL)
			row["id"], row["pi_model"] = testModel, spec.PiModel
			if !tc.omitPiSpec {
				row["pi_spec"] = spec
			}
			if tc.omitVision {
				delete(row, "vision")
			} else {
				row["vision"] = tc.rowVision
			}
			if tc.omitCaps {
				delete(row, "capabilities")
			} else {
				row["capabilities"] = tc.capabilities
			}
			fake.write("status.json", status(row))
			snap := lib.Refresh(t.Context())
			if len(snap.Models) != 1 {
				t.Fatalf("snapshot models = %d, want 1", len(snap.Models))
			}
			if snap.Models[0].Vision != tc.wantVision {
				t.Fatalf("snapshot row.Vision = %v, want %v", snap.Models[0].Vision, tc.wantVision)
			}
			assertPiInput(t, fake.state, spec.Provider, piInput(tc.wantVision))

			piModels := readManagedPiModels(ManagedPiDir(fake.state))[spec.Provider].Models
			profileHasVision := slices.Contains(piModels[0].Input, "image")
			catalog := NewPiCatalog(t.TempDir())
			merged := catalog.Merge([]provider.RuntimeDiagnostic{{
				Type:   "pi",
				Status: "ready",
				Models: []provider.RuntimeModel{{ID: spec.PiModel, Label: "CapCheck", SupportsVision: &profileHasVision}},
			}}, nil, &snap)
			if len(merged) != 1 || len(merged[0].Models) != 1 {
				t.Fatalf("unexpected catalog diagnostics: %+v", merged)
			}
			got := merged[0].Models[0].SupportsVision
			if got == nil || *got != tc.wantVision {
				t.Fatalf("published catalog supports_vision = %v, want %v", got, tc.wantVision)
			}
		})
	}
}

func TestColdAdmissionMinimalIndexReusesSingleLegacyScan(t *testing.T) {
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	lib.backgroundRefresh = func() {}

	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			w.WriteHeader(http.StatusOK)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(engine.Close)

	spec := visionAdmissionSpec(t, "coldscan", true)
	spec.BaseURL = engine.URL + "/v1"
	writeRuntimeIndex(t, fake.state, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{
				"id":      "unrelated-malformed",
				"state":   "loaded",
				"pi_spec": "bad",
			},
			map[string]any{
				"id":         testModel,
				"state":      "loaded",
				"base_url":   spec.BaseURL,
				"health_url": engine.URL + "/health",
			},
		},
	})
	// Store the plan under a non-canonical filename so canonical lookup misses
	// and legacy directory scanning must run.
	writeDiskModelRecord(t, fake.state, "legacy-noncanonical.json", map[string]any{
		"id":       testModel,
		"state":    "loaded",
		"pi_model": spec.PiModel,
		"base_url": spec.BaseURL,
		"pi_spec":  spec,
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": spec.BaseURL, "model": spec.Model},
			"launch":   map[string]any{"vision": true, "window": spec.ContextTokens},
		},
	})

	var scans atomic.Int32
	targetDir := filepath.Clean(fake.state)
	hook := func(dir string) {
		if filepath.Clean(dir) == targetDir {
			scans.Add(1)
		}
	}
	prev := onScanLibraryModelFiles.Swap(&hook)
	t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

	if err := lib.EnsureLoaded(t.Context(), spec.PiModel); err != nil {
		t.Fatalf("expected cold admission fast path to admit healthy loaded model: %v", err)
	}
	release := lib.AcquireUse(spec.PiModel)
	defer release()
	lib.mu.Lock()
	leases := lib.activity[testModel].activeLeases
	lib.mu.Unlock()
	if leases != 1 {
		t.Fatalf("active leases after cold AcquireUse = %d, want 1", leases)
	}
	wantPiDir := ManagedPiDir(fake.state)
	if got := lib.ManagedPiDirFor(spec.PiModel); got != wantPiDir {
		t.Fatalf("first ManagedPiDirFor = %q, want %q", got, wantPiDir)
	}
	if got := lib.ManagedPiDirFor(spec.PiModel); got != wantPiDir {
		t.Fatalf("second ManagedPiDirFor = %q, want %q", got, wantPiDir)
	}
	assertPiInput(t, fake.state, spec.Provider, piInput(true))
	if got := scans.Load(); got != 1 {
		t.Fatalf("legacy directory scan count across full cold Run prep = %d, want 1", got)
	}
}

func TestWarmAdmissionFailedHealthProbeReusesSingleLegacyScan(t *testing.T) {
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	lib.backgroundRefresh = func() {}

	var healthy atomic.Bool
	healthy.Store(true)
	lib.healthCheck = func(context.Context, string) bool { return healthy.Load() }
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			if healthy.Load() {
				w.WriteHeader(http.StatusOK)
				return
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(engine.Close)

	spec := visionAdmissionSpec(t, "warmprobe", true)
	spec.BaseURL = engine.URL + "/v1"
	const siblingModel = "sibling-vision:Q4_K_M"
	siblingSpec := visionAdmissionSpec(t, "warmsibling", true)
	siblingSpec.BaseURL = engine.URL + "/v1"
	fake.write("status.json", status(
		visionStatusRow(testModel, spec),
		visionStatusRow(siblingModel, siblingSpec),
	))
	if err := lib.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}
	snap := lib.Refresh(t.Context())
	if !snap.Available {
		t.Fatalf("expected warm snapshot, got %+v", snap)
	}

	// No runtime-index.json; store both loaded legacy records under
	// non-canonical filenames so findDiskModelByID must scan library/models/.
	writeDiskModelRecord(t, fake.state, "legacy-noncanonical.json", map[string]any{
		"id":       testModel,
		"state":    "loaded",
		"pi_model": spec.PiModel,
		"base_url": spec.BaseURL,
		"pi_spec":  spec,
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": spec.BaseURL, "model": spec.Model},
			"launch":   map[string]any{"vision": true, "window": spec.ContextTokens},
		},
	})
	writeDiskModelRecord(t, fake.state, "legacy-sibling-noncanonical.json", map[string]any{
		"id":       siblingModel,
		"state":    "loaded",
		"pi_model": siblingSpec.PiModel,
		"base_url": siblingSpec.BaseURL,
		"pi_spec":  siblingSpec,
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": siblingSpec.BaseURL, "model": siblingSpec.Model},
			"launch":   map[string]any{"vision": true, "window": siblingSpec.ContextTokens},
		},
	})
	healthy.Store(false)

	var scans atomic.Int32
	targetDir := filepath.Clean(fake.state)
	hook := func(dir string) {
		if filepath.Clean(dir) == targetDir {
			scans.Add(1)
		}
	}
	prev := onScanLibraryModelFiles.Swap(&hook)
	t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

	// Cached admission probes health -> fails -> ensureLocalModel ->
	// refreshRunTarget -> specsFromSnapshot must reuse the first legacy scan
	// for both the target vision model and its loaded sibling.
	if err := lib.EnsureLoaded(t.Context(), spec.PiModel); err != nil {
		t.Fatalf("EnsureLoaded after failed warm health probe: %v", err)
	}
	assertPiInput(t, fake.state, spec.Provider, piInput(true))
	assertPiInput(t, fake.state, siblingSpec.Provider, piInput(true))
	currentSnap := lib.Snapshot()
	catalog := NewPiCatalog(t.TempDir())
	merged := catalog.Merge([]provider.RuntimeDiagnostic{{
		Type:   "pi",
		Status: "ready",
		Models: []provider.RuntimeModel{
			{ID: spec.PiModel, Label: "WarmTarget", SupportsVision: new(true)},
			{ID: siblingSpec.PiModel, Label: "WarmSibling", SupportsVision: new(true)},
		},
	}}, nil, currentSnap)
	for i, model := range merged[0].Models {
		if model.SupportsVision == nil || !*model.SupportsVision {
			t.Fatalf("catalog model[%d] (%s) SupportsVision = %v, want true", i, model.ID, model.SupportsVision)
		}
	}
	if got := scans.Load(); got != 1 {
		t.Fatalf("legacy directory scan count on failed warm health probe = %d, want 1", got)
	}
}

func TestWarmAdmissionFailedProbeOverlappingRefreshDoesNotRepublishStaleVision(t *testing.T) {
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	lib.backgroundRefresh = func() {}

	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	t.Cleanup(engine.Close)

	spec := visionAdmissionSpec(t, "overlapveto", true)
	spec.BaseURL = engine.URL + "/v1"
	fake.write("status.json", status(visionStatusRow(testModel, spec)))
	if err := lib.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}
	if snap := lib.Refresh(t.Context()); !snap.Available {
		t.Fatalf("expected warm snapshot, got %+v", snap)
	}

	writeDiskModelRecord(t, fake.state, "legacy-overlap-noncanonical.json", map[string]any{
		"id":       testModel,
		"state":    "loaded",
		"pi_model": spec.PiModel,
		"base_url": spec.BaseURL,
		"pi_spec":  spec,
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": spec.BaseURL, "model": spec.Model},
			"launch":   map[string]any{"vision": true, "window": spec.ContextTokens},
		},
	})

	probeEntered := make(chan struct{})
	probeRelease := make(chan struct{})
	var firstProbe atomic.Bool
	lib.healthCheck = func(context.Context, string) bool {
		if firstProbe.CompareAndSwap(false, true) {
			close(probeEntered)
			<-probeRelease
		}
		return false
	}

	ensureDone := make(chan error, 1)
	go func() {
		ensureDone <- lib.EnsureLoaded(t.Context(), spec.PiModel)
	}()

	<-probeEntered
	// While the warm probe is in flight, the non-canonical launch record turns
	// vision off and an overlapping refresh commits that veto.
	writeDiskModelRecord(t, fake.state, "legacy-overlap-noncanonical.json", map[string]any{
		"id":       testModel,
		"state":    "loaded",
		"pi_model": spec.PiModel,
		"base_url": spec.BaseURL,
		"pi_spec":  spec,
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": spec.BaseURL, "model": spec.Model},
			"launch":   map[string]any{"vision": false, "window": spec.ContextTokens},
		},
	})
	overlapSnap := lib.Refresh(t.Context())
	if !overlapSnap.Available {
		t.Fatalf("overlapping refresh unavailable: %+v", overlapSnap)
	}
	assertPiInput(t, fake.state, spec.Provider, piInput(false))

	close(probeRelease)
	if err := <-ensureDone; err != nil {
		t.Fatalf("EnsureLoaded after overlapping refresh: %v", err)
	}
	assertPiInput(t, fake.state, spec.Provider, piInput(false))
	currentSnap := lib.Snapshot()
	catalog := NewPiCatalog(t.TempDir())
	piModels := readManagedPiModels(ManagedPiDir(fake.state))[spec.Provider].Models
	profileHasVision := slices.Contains(piModels[0].Input, "image")
	merged := catalog.Merge([]provider.RuntimeDiagnostic{{
		Type:   "pi",
		Status: "ready",
		Models: []provider.RuntimeModel{{ID: spec.PiModel, Label: "Overlap", SupportsVision: &profileHasVision}},
	}}, nil, currentSnap)
	if got := merged[0].Models[0].SupportsVision; got == nil || *got {
		t.Fatalf("published catalog supports_vision after overlapping veto = %v, want false", got)
	}
}

func TestDeclinedFastPathReusesLegacyScanAcrossFallbackRefresh(t *testing.T) {
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	lib.backgroundRefresh = func() {}

	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			w.WriteHeader(http.StatusOK)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(engine.Close)

	spec := visionAdmissionSpec(t, "declinedfp", true)
	spec.BaseURL = engine.URL + "/v1"
	fake.write("status.json", status(visionStatusRow(testModel, spec)))
	if err := lib.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}

	// Healthy runtime-index entry with capability-only (incomplete) pi_spec and
	// no matching saved plan in library/models/ -> pi_admission.go:80 scans
	// library/models/, then library_disk.go declines tryDiskLoadedFastPath, and
	// fallback refreshRunTarget must reuse that same-generation legacy scan.
	writeRuntimeIndex(t, fake.state, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []map[string]any{{
			"id":         testModel,
			"state":      "loaded",
			"base_url":   spec.BaseURL,
			"health_url": engine.URL + "/health",
			"pi_spec": map[string]any{
				"pi_model": spec.PiModel,
				"base_url": spec.BaseURL,
				"vision":   true,
			},
		}},
	})
	writeDiskModelRecord(t, fake.state, "unrelated-legacy.json", map[string]any{
		"id":       "other-model:Q4_K_M",
		"state":    "idle",
		"pi_model": "localmodels-lib-other/other",
	})

	var scans atomic.Int32
	targetDir := filepath.Clean(fake.state)
	hook := func(dir string) {
		if filepath.Clean(dir) == targetDir {
			scans.Add(1)
		}
	}
	prev := onScanLibraryModelFiles.Swap(&hook)
	t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

	if err := lib.EnsureLoaded(t.Context(), spec.PiModel); err != nil {
		t.Fatalf("EnsureLoaded after declined fast path: %v", err)
	}
	assertPiInput(t, fake.state, spec.Provider, piInput(true))
	if got := scans.Load(); got != 1 {
		t.Fatalf("legacy directory scan count across declined fast path + fallback refresh = %d, want 1", got)
	}
}

func TestWarmAdmissionFailedProbeFileOnlyVetoWithoutOverlappingRefresh(t *testing.T) {
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	lib.backgroundRefresh = func() {}

	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	t.Cleanup(engine.Close)

	spec := visionAdmissionSpec(t, "fileonlyveto", true)
	spec.BaseURL = engine.URL + "/v1"
	fake.write("status.json", status(visionStatusRow(testModel, spec)))
	if err := lib.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}
	if snap := lib.Refresh(t.Context()); !snap.Available {
		t.Fatalf("expected warm snapshot, got %+v", snap)
	}

	writeDiskModelRecord(t, fake.state, "legacy-fileonly-noncanonical.json", map[string]any{
		"id":       testModel,
		"state":    "loaded",
		"pi_model": spec.PiModel,
		"base_url": spec.BaseURL,
		"pi_spec":  spec,
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": spec.BaseURL, "model": spec.Model},
			"launch":   map[string]any{"vision": true, "window": spec.ContextTokens},
		},
	})

	var scans atomic.Int32
	targetDir := filepath.Clean(fake.state)
	hook := func(dir string) {
		if filepath.Clean(dir) == targetDir {
			scans.Add(1)
		}
	}
	prev := onScanLibraryModelFiles.Swap(&hook)
	t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

	probeEntered := make(chan struct{})
	probeRelease := make(chan struct{})
	var firstProbe atomic.Bool
	lib.healthCheck = func(context.Context, string) bool {
		if firstProbe.CompareAndSwap(false, true) {
			close(probeEntered)
			<-probeRelease
		}
		return false
	}

	ensureDone := make(chan error, 1)
	go func() {
		ensureDone <- lib.EnsureLoaded(t.Context(), spec.PiModel)
	}()

	<-probeEntered
	// Rewrite ONLY the non-canonical launch file on disk to vision=false WITHOUT
	// running an overlapping Library.Refresh (all three in-memory counters stay unchanged).
	writeDiskModelRecord(t, fake.state, "legacy-fileonly-noncanonical.json", map[string]any{
		"id":       testModel,
		"state":    "loaded",
		"pi_model": spec.PiModel,
		"base_url": spec.BaseURL,
		"pi_spec":  spec,
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": spec.BaseURL, "model": spec.Model},
			"launch":   map[string]any{"vision": false, "window": spec.ContextTokens},
		},
	})
	close(probeRelease)

	if err := <-ensureDone; err != nil {
		t.Fatalf("EnsureLoaded after file-only veto: %v", err)
	}
	assertPiInput(t, fake.state, spec.Provider, piInput(false))
	currentSnap := lib.Snapshot()
	catalog := NewPiCatalog(t.TempDir())
	piModels := readManagedPiModels(ManagedPiDir(fake.state))[spec.Provider].Models
	profileHasVision := slices.Contains(piModels[0].Input, "image")
	merged := catalog.Merge([]provider.RuntimeDiagnostic{{
		Type:   "pi",
		Status: "ready",
		Models: []provider.RuntimeModel{{ID: spec.PiModel, Label: "FileOnly", SupportsVision: &profileHasVision}},
	}}, nil, currentSnap)
	if got := merged[0].Models[0].SupportsVision; got == nil || *got {
		t.Fatalf("published catalog supports_vision after file-only veto = %v, want false", got)
	}
	if got := scans.Load(); got != 1 {
		t.Fatalf("legacy directory scan count across file-only revalidation = %d, want 1", got)
	}
}

func TestWarmAdmissionFailedProbeDiskMissReusesSingleLegacyScan(t *testing.T) {
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	lib.backgroundRefresh = func() {}

	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	t.Cleanup(engine.Close)

	spec := visionAdmissionSpec(t, "warmmiss", true)
	spec.BaseURL = engine.URL + "/v1"
	fake.write("status.json", status(visionStatusRow(testModel, spec)))
	if err := lib.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}
	if snap := lib.Refresh(t.Context()); !snap.Available {
		t.Fatalf("expected warm snapshot, got %+v", snap)
	}

	// No runtime-index.json and no saved plan matching testModel -> disk miss
	// in admitCachedPiModel before probing cached liveHealth.
	writeDiskModelRecord(t, fake.state, "unrelated-warm-miss.json", map[string]any{
		"id":       "other-model:Q4_K_M",
		"state":    "idle",
		"pi_model": "localmodels-lib-other/other",
	})
	lib.healthCheck = func(context.Context, string) bool { return false }

	var scans atomic.Int32
	targetDir := filepath.Clean(fake.state)
	hook := func(dir string) {
		if filepath.Clean(dir) == targetDir {
			scans.Add(1)
		}
	}
	prev := onScanLibraryModelFiles.Swap(&hook)
	t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

	if err := lib.EnsureLoaded(t.Context(), spec.PiModel); err != nil {
		t.Fatalf("EnsureLoaded after warm disk-miss failed probe: %v", err)
	}
	assertPiInput(t, fake.state, spec.Provider, piInput(true))
	if got := scans.Load(); got != 1 {
		t.Fatalf("legacy directory scan count across warm disk-miss failed probe = %d, want 1", got)
	}
}

func TestWarmAdmissionSuccessfulProbeRevalidatesLegacyFileVeto(t *testing.T) {
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	lib.backgroundRefresh = func() {}

	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(engine.Close)

	spec := visionAdmissionSpec(t, "warmsuccessveto", true)
	spec.BaseURL = engine.URL + "/v1"
	fake.write("status.json", status(visionStatusRow(testModel, spec)))
	if err := lib.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}
	if snap := lib.Refresh(t.Context()); !snap.Available {
		t.Fatalf("expected warm snapshot, got %+v", snap)
	}

	writeDiskModelRecord(t, fake.state, "legacy-warmsuccess-noncanonical.json", map[string]any{
		"id":       testModel,
		"state":    "loaded",
		"pi_model": spec.PiModel,
		"base_url": spec.BaseURL,
		"pi_spec":  spec,
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": spec.BaseURL, "model": spec.Model},
			"launch":   map[string]any{"vision": true, "window": spec.ContextTokens},
		},
	})

	var scans atomic.Int32
	targetDir := filepath.Clean(fake.state)
	hook := func(dir string) {
		if filepath.Clean(dir) == targetDir {
			scans.Add(1)
		}
	}
	prev := onScanLibraryModelFiles.Swap(&hook)
	t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

	probeEntered := make(chan struct{})
	probeRelease := make(chan struct{})
	var firstProbe atomic.Bool
	lib.healthCheck = func(context.Context, string) bool {
		if firstProbe.CompareAndSwap(false, true) {
			close(probeEntered)
			<-probeRelease
		}
		return true
	}

	ensureDone := make(chan error, 1)
	go func() {
		ensureDone <- lib.EnsureLoaded(t.Context(), spec.PiModel)
	}()

	<-probeEntered
	// Rewrite ONLY the non-canonical launch file on disk to vision=false WITHOUT
	// an overlapping Library refresh while the probe is blocked, then let the
	// probe return healthy (true).
	writeDiskModelRecord(t, fake.state, "legacy-warmsuccess-noncanonical.json", map[string]any{
		"id":       testModel,
		"state":    "loaded",
		"pi_model": spec.PiModel,
		"base_url": spec.BaseURL,
		"pi_spec":  spec,
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": spec.BaseURL, "model": spec.Model},
			"launch":   map[string]any{"vision": false, "window": spec.ContextTokens},
		},
	})
	close(probeRelease)

	if err := <-ensureDone; err != nil {
		t.Fatalf("EnsureLoaded after warm successful probe with file-only veto: %v", err)
	}
	assertPiInput(t, fake.state, spec.Provider, piInput(false))
	currentSnap := lib.Snapshot()
	catalog := NewPiCatalog(t.TempDir())
	piModels := readManagedPiModels(ManagedPiDir(fake.state))[spec.Provider].Models
	profileHasVision := slices.Contains(piModels[0].Input, "image")
	merged := catalog.Merge([]provider.RuntimeDiagnostic{{
		Type:   "pi",
		Status: "ready",
		Models: []provider.RuntimeModel{{ID: spec.PiModel, Label: "WarmSuccessVeto", SupportsVision: &profileHasVision}},
	}}, nil, currentSnap)
	if got := merged[0].Models[0].SupportsVision; got == nil || *got {
		t.Fatalf("published catalog supports_vision after warm successful probe veto = %v, want false", got)
	}
	if got := scans.Load(); got != 1 {
		t.Fatalf("legacy directory scan count across warm successful probe revalidation = %d, want 1", got)
	}
}

func TestColdAdmissionSuccessfulProbeRevalidatesLegacyFileVeto(t *testing.T) {
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	lib.backgroundRefresh = func() {}

	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(engine.Close)

	spec := visionAdmissionSpec(t, "coldsuccessveto", true)
	spec.BaseURL = engine.URL + "/v1"
	fake.write("status.json", status(visionStatusRow(testModel, spec)))
	if err := lib.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}

	writeDiskModelRecord(t, fake.state, "legacy-coldsuccess-noncanonical.json", map[string]any{
		"id":       testModel,
		"state":    "loaded",
		"pi_model": spec.PiModel,
		"base_url": spec.BaseURL,
		"pi_spec":  spec,
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": spec.BaseURL, "model": spec.Model},
			"launch":   map[string]any{"vision": true, "window": spec.ContextTokens},
		},
	})

	var scans atomic.Int32
	targetDir := filepath.Clean(fake.state)
	hook := func(dir string) {
		if filepath.Clean(dir) == targetDir {
			scans.Add(1)
		}
	}
	prev := onScanLibraryModelFiles.Swap(&hook)
	t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

	probeEntered := make(chan struct{})
	probeRelease := make(chan struct{})
	var firstProbe atomic.Bool
	lib.healthCheck = func(context.Context, string) bool {
		if firstProbe.CompareAndSwap(false, true) {
			close(probeEntered)
			<-probeRelease
		}
		return true
	}

	ensureDone := make(chan error, 1)
	go func() {
		ensureDone <- lib.EnsureLoaded(t.Context(), spec.PiModel)
	}()

	<-probeEntered
	writeDiskModelRecord(t, fake.state, "legacy-coldsuccess-noncanonical.json", map[string]any{
		"id":       testModel,
		"state":    "loaded",
		"pi_model": spec.PiModel,
		"base_url": spec.BaseURL,
		"pi_spec":  spec,
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": spec.BaseURL, "model": spec.Model},
			"launch":   map[string]any{"vision": false, "window": spec.ContextTokens},
		},
	})
	close(probeRelease)

	if err := <-ensureDone; err != nil {
		t.Fatalf("EnsureLoaded after cold successful probe with file-only veto: %v", err)
	}
	assertPiInput(t, fake.state, spec.Provider, piInput(false))
	catalog := NewPiCatalog(t.TempDir())
	piModels := readManagedPiModels(ManagedPiDir(fake.state))[spec.Provider].Models
	profileHasVision := slices.Contains(piModels[0].Input, "image")
	merged := catalog.Merge([]provider.RuntimeDiagnostic{{
		Type:   "pi",
		Status: "ready",
		Models: []provider.RuntimeModel{{ID: spec.PiModel, Label: "ColdSuccessVeto", SupportsVision: &profileHasVision}},
	}}, nil, lib.Snapshot())
	if got := merged[0].Models[0].SupportsVision; got != nil && *got {
		t.Fatalf("published catalog supports_vision after cold successful probe veto = %v, want false or omitted", *got)
	}
	if got := scans.Load(); got != 1 {
		t.Fatalf("legacy directory scan count across cold successful probe revalidation = %d, want 1", got)
	}
}

func TestWarmAdmissionFailedProbeDiskMissMalformedSiblingReusesSingleLegacyScan(t *testing.T) {
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	lib.backgroundRefresh = func() {}

	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	t.Cleanup(engine.Close)

	spec := visionAdmissionSpec(t, "warmmissmalformed", true)
	spec.BaseURL = engine.URL + "/v1"
	fake.write("status.json", status(visionStatusRow(testModel, spec)))
	if err := lib.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}
	if snap := lib.Refresh(t.Context()); !snap.Available {
		t.Fatalf("expected warm snapshot, got %+v", snap)
	}

	// No runtime-index.json, no matching saved plan for testModel, and one
	// malformed sibling JSON file -> scan.hadParseErrors == true. Fallback
	// refresh must reuse the first scan (scan count == 1) while strictly
	// withholding vision due to the incomplete scan.
	modelsDir := filepath.Join(fake.state, "library", "models")
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modelsDir, "corrupt-sibling.json"), []byte(`{"id":`), 0o600); err != nil {
		t.Fatal(err)
	}
	lib.healthCheck = func(context.Context, string) bool { return false }

	var scans atomic.Int32
	targetDir := filepath.Clean(fake.state)
	hook := func(dir string) {
		if filepath.Clean(dir) == targetDir {
			scans.Add(1)
		}
	}
	prev := onScanLibraryModelFiles.Swap(&hook)
	t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

	if err := lib.EnsureLoaded(t.Context(), spec.PiModel); err != nil {
		t.Fatalf("EnsureLoaded after warm disk-miss malformed sibling: %v", err)
	}
	assertPiInput(t, fake.state, spec.Provider, piInput(false))
	currentSnap := lib.Snapshot()
	catalog := NewPiCatalog(t.TempDir())
	piModels := readManagedPiModels(ManagedPiDir(fake.state))[spec.Provider].Models
	profileHasVision := slices.Contains(piModels[0].Input, "image")
	merged := catalog.Merge([]provider.RuntimeDiagnostic{{
		Type:   "pi",
		Status: "ready",
		Models: []provider.RuntimeModel{{ID: spec.PiModel, Label: "MalformedSibling", SupportsVision: &profileHasVision}},
	}}, nil, currentSnap)
	if got := merged[0].Models[0].SupportsVision; got == nil || *got {
		t.Fatalf("published catalog supports_vision with malformed sibling = %v, want false", got)
	}
	if got := scans.Load(); got != 1 {
		t.Fatalf("legacy directory scan count across warm disk-miss malformed sibling = %d, want 1", got)
	}
}

func TestColdAdmissionRejectsMidProbeSelectorChange(t *testing.T) {
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	lib.backgroundRefresh = func() {}

	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(engine.Close)

	specA := visionAdmissionSpec(t, "coldalpha", true)
	specA.BaseURL = engine.URL + "/v1"
	specB := visionAdmissionSpec(t, "coldbeta", true)
	specB.BaseURL = engine.URL + "/v1"

	// Live status reflects the post-rewrite reality: testModel now serves selector B, not A.
	fake.write("status.json", status(visionStatusRow(testModel, specB)))
	if err := lib.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}

	// Cold disk initially has a non-canonical legacy record for selector A.
	writeDiskModelRecord(t, fake.state, "legacy-selector-change.json", map[string]any{
		"id":       testModel,
		"state":    "loaded",
		"pi_model": specA.PiModel,
		"base_url": specA.BaseURL,
		"pi_spec":  specA,
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": specA.BaseURL, "model": specA.Model},
			"launch":   map[string]any{"vision": true, "window": specA.ContextTokens},
		},
	})

	probeEntered := make(chan struct{})
	probeRelease := make(chan struct{})
	var firstProbe atomic.Bool
	lib.healthCheck = func(context.Context, string) bool {
		if firstProbe.CompareAndSwap(false, true) {
			close(probeEntered)
			<-probeRelease
		}
		return true
	}

	ensureDone := make(chan error, 1)
	go func() {
		ensureDone <- lib.EnsureLoaded(t.Context(), specA.PiModel)
	}()

	<-probeEntered
	// Rewrite the same legacy file to selector B with the same library ID and endpoint.
	writeDiskModelRecord(t, fake.state, "legacy-selector-change.json", map[string]any{
		"id":       testModel,
		"state":    "loaded",
		"pi_model": specB.PiModel,
		"base_url": specB.BaseURL,
		"pi_spec":  specB,
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": specB.BaseURL, "model": specB.Model},
			"launch":   map[string]any{"vision": true, "window": specB.ContextTokens},
		},
	})
	close(probeRelease)

	err := <-ensureDone
	if err == nil {
		t.Fatalf("EnsureLoaded(%q) returned ready after mid-probe selector rewrite to %q; models=%+v", specA.PiModel, specB.PiModel, readManagedPiModels(ManagedPiDir(fake.state)))
	}
	if _, hasA := readManagedPiModels(ManagedPiDir(fake.state))[specA.Provider]; hasA {
		t.Fatalf("EnsureLoaded(%q) should not have published stale selector A", specA.PiModel)
	}
}

func TestWarmCachedLiveLoadIdleIndexRevalidatesLegacyFileVetoAfterProbe(t *testing.T) {
	for _, indexState := range []string{"idle", "failed"} {
		t.Run("index_"+indexState, func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newEnsureLibrary(t, fake, 0)
			lib.backgroundRefresh = func() {}

			engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusOK)
			}))
			t.Cleanup(engine.Close)

			spec := visionAdmissionSpec(t, "cachedlive"+indexState, true)
			spec.BaseURL = engine.URL + "/v1"
			fake.write("status.json", status(visionStatusRow(testModel, spec)))
			if err := lib.awaitSettled(t.Context()); err != nil {
				t.Fatal(err)
			}
			if snap := lib.Refresh(t.Context()); !snap.Available {
				t.Fatalf("expected warm snapshot, got %+v", snap)
			}
			assertPiInput(t, fake.state, spec.Provider, piInput(true))

			// Runtime index lags in idle/failed while legacy non-canonical plan
			// starts out vision-capable for the same loaded endpoint.
			writeRuntimeIndex(t, fake.state, map[string]any{
				"schema": runtimeIndexSchemaV1,
				"models": []any{map[string]any{
					"id":       testModel,
					"state":    indexState,
					"pi_model": spec.PiModel,
				}},
			})
			writeDiskModelRecord(t, fake.state, "legacy-cachedlive-plan.json", map[string]any{
				"id":       testModel,
				"state":    "loaded",
				"pi_model": spec.PiModel,
				"base_url": spec.BaseURL,
				"pi_spec":  spec,
				"plan": map[string]any{
					"endpoint": map[string]any{"base_url": spec.BaseURL, "model": spec.Model},
					"launch":   map[string]any{"vision": true, "window": spec.ContextTokens},
				},
			})

			var scans atomic.Int32
			targetDir := filepath.Clean(fake.state)
			hook := func(dir string) {
				if filepath.Clean(dir) == targetDir {
					scans.Add(1)
				}
			}
			prev := onScanLibraryModelFiles.Swap(&hook)
			t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

			probeEntered := make(chan struct{})
			probeRelease := make(chan struct{})
			var firstProbe atomic.Bool
			lib.healthCheck = func(context.Context, string) bool {
				if firstProbe.CompareAndSwap(false, true) {
					close(probeEntered)
					<-probeRelease
				}
				return true
			}

			ensureDone := make(chan error, 1)
			go func() {
				ensureDone <- lib.EnsureLoaded(t.Context(), spec.PiModel)
			}()

			<-probeEntered
			// Rewrite legacy plan file to vision=false during the blocked liveHealth probe.
			vetoSpec := spec
			vetoSpec.Vision = false
			writeDiskModelRecord(t, fake.state, "legacy-cachedlive-plan.json", map[string]any{
				"id":       testModel,
				"state":    "loaded",
				"pi_model": spec.PiModel,
				"base_url": spec.BaseURL,
				"pi_spec":  vetoSpec,
				"plan": map[string]any{
					"endpoint": map[string]any{"base_url": spec.BaseURL, "model": spec.Model},
					"launch":   map[string]any{"vision": false, "window": spec.ContextTokens},
				},
			})
			close(probeRelease)

			if err := <-ensureDone; err != nil {
				t.Fatalf("EnsureLoaded with %s index and mid-probe file veto: %v", indexState, err)
			}
			assertPiInput(t, fake.state, spec.Provider, piInput(false))
			catalog := NewPiCatalog(t.TempDir())
			piModels := readManagedPiModels(ManagedPiDir(fake.state))[spec.Provider].Models
			profileHasVision := slices.Contains(piModels[0].Input, "image")
			merged := catalog.Merge([]provider.RuntimeDiagnostic{{
				Type:   "pi",
				Status: "ready",
				Models: []provider.RuntimeModel{{ID: spec.PiModel, Label: "CachedLiveVeto", SupportsVision: &profileHasVision}},
			}}, nil, lib.Snapshot())
			if got := merged[0].Models[0].SupportsVision; got == nil || *got {
				t.Fatalf("published catalog supports_vision = %v, want false", got)
			}
			if got := scans.Load(); got != 1 {
				t.Fatalf("legacy directory scan count = %d, want 1", got)
			}
		})
	}
}

func TestWarmAdmissionLoadedRecordMissingEndpointReusesSingleLegacyScan(t *testing.T) {
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	lib.backgroundRefresh = func() {}

	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(engine.Close)

	spec := visionAdmissionSpec(t, "missingep", true)
	spec.BaseURL = engine.URL + "/v1"
	fake.write("status.json", status(visionStatusRow(testModel, spec)))
	if err := lib.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}
	if snap := lib.Refresh(t.Context()); !snap.Available {
		t.Fatalf("expected warm snapshot, got %+v", snap)
	}

	// Non-canonical loaded record with missing/invalid endpoint produces an empty
	// health URL after the first legacy scan; fallback refresh must reuse that scan.
	writeDiskModelRecord(t, fake.state, "legacy-missing-endpoint.json", map[string]any{
		"id":       testModel,
		"state":    "loaded",
		"pi_model": spec.PiModel,
		"base_url": "not-a-loopback-url",
	})

	var scans atomic.Int32
	targetDir := filepath.Clean(fake.state)
	hook := func(dir string) {
		if filepath.Clean(dir) == targetDir {
			scans.Add(1)
		}
	}
	prev := onScanLibraryModelFiles.Swap(&hook)
	t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

	if err := lib.EnsureLoaded(t.Context(), spec.PiModel); err != nil {
		t.Fatalf("EnsureLoaded with missing-endpoint legacy record: %v", err)
	}
	assertPiInput(t, fake.state, spec.Provider, piInput(false))
	if got := scans.Load(); got != 1 {
		t.Fatalf("legacy directory scan count with missing endpoint = %d, want 1", got)
	}
}

func TestWarmAdmissionDeclinedSelectPiSpecPropagatesLazyLegacyScan(t *testing.T) {
	fake := newFakeTool(t)
	lib := newEnsureLibrary(t, fake, 0)
	lib.backgroundRefresh = func() {}

	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(engine.Close)
	altEngine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(altEngine.Close)

	spec := visionAdmissionSpec(t, "declinedselect", true)
	spec.BaseURL = engine.URL + "/v1"
	fake.write("status.json", status(visionStatusRow(testModel, spec)))
	if err := lib.awaitSettled(t.Context()); err != nil {
		t.Fatal(err)
	}
	if snap := lib.Refresh(t.Context()); !snap.Available {
		t.Fatalf("expected warm snapshot, got %+v", snap)
	}

	// Minimal runtime-index row on a new healthy port (no pi_model, no legacy
	// scan yet) + non-canonical legacy file still in idle: selectPiSpec calls
	// plans.resolve -> plans.lookup (lazily populating plans.legacy), cannot
	// match live.BaseURL, and declines at pi_admission.go:246. Fallback refresh
	// must reuse plans.legacy instead of running a second directory scan.
	writeRuntimeIndex(t, fake.state, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{map[string]any{
			"id":       testModel,
			"state":    "loaded",
			"base_url": altEngine.URL + "/v1",
			"pi_spec":  map[string]any{"vision": true},
		}},
	})
	writeDiskModelRecord(t, fake.state, "legacy-declined-selector.json", map[string]any{
		"id":       testModel,
		"state":    "idle",
		"pi_model": spec.PiModel,
	})
	lib.healthCheck = func(context.Context, string) bool { return true }

	var scans atomic.Int32
	targetDir := filepath.Clean(fake.state)
	hook := func(dir string) {
		if filepath.Clean(dir) == targetDir {
			scans.Add(1)
		}
	}
	prev := onScanLibraryModelFiles.Swap(&hook)
	t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

	if err := lib.EnsureLoaded(t.Context(), spec.PiModel); err != nil {
		t.Fatalf("EnsureLoaded after declined selectPiSpec: %v", err)
	}
	if got := scans.Load(); got != 1 {
		t.Fatalf("legacy directory scan count after declined selectPiSpec = %d, want 1", got)
	}
}

func TestWarmCachedLiveLoadPriorDiskMissReconcilesCanonicalPlanAfterProbe(t *testing.T) {
	for _, writeVeto := range []bool{true, false} {
		name := "control_no_file"
		if writeVeto {
			name = "veto_canonical_written_during_probe"
		}
		t.Run(name, func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newEnsureLibrary(t, fake, 0)
			lib.backgroundRefresh = func() {}

			engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusOK)
			}))
			t.Cleanup(engine.Close)

			spec := visionAdmissionSpec(t, "priormiss"+name, true)
			spec.BaseURL = engine.URL + "/v1"
			fake.write("status.json", status(visionStatusRow(testModel, spec)))
			if err := lib.awaitSettled(t.Context()); err != nil {
				t.Fatal(err)
			}
			if snap := lib.Refresh(t.Context()); !snap.Available {
				t.Fatalf("expected warm snapshot, got %+v", snap)
			}
			assertPiInput(t, fake.state, spec.Provider, piInput(true))

			// No runtime-index.json and no disk record for testModel initially (found == false, known == true).
			var scans atomic.Int32
			targetDir := filepath.Clean(fake.state)
			hook := func(dir string) {
				if filepath.Clean(dir) == targetDir {
					scans.Add(1)
				}
			}
			prev := onScanLibraryModelFiles.Swap(&hook)
			t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

			probeEntered := make(chan struct{})
			probeRelease := make(chan struct{})
			var firstProbe atomic.Bool
			lib.healthCheck = func(context.Context, string) bool {
				if firstProbe.CompareAndSwap(false, true) {
					close(probeEntered)
					<-probeRelease
				}
				return true
			}

			ensureDone := make(chan error, 1)
			go func() {
				ensureDone <- lib.EnsureLoaded(t.Context(), spec.PiModel)
			}()

			<-probeEntered
			if writeVeto {
				vetoSpec := spec
				vetoSpec.Vision = false
				writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json", map[string]any{
					"id":       testModel,
					"state":    "loaded",
					"pi_model": spec.PiModel,
					"base_url": spec.BaseURL,
					"pi_spec":  vetoSpec,
					"plan": map[string]any{
						"endpoint": map[string]any{"base_url": spec.BaseURL, "model": spec.Model},
						"launch":   map[string]any{"vision": false, "window": spec.ContextTokens},
					},
				})
			}
			close(probeRelease)

			if err := <-ensureDone; err != nil {
				t.Fatalf("EnsureLoaded (%s): %v", name, err)
			}
			wantVision := !writeVeto
			assertPiInput(t, fake.state, spec.Provider, piInput(wantVision))
			catalog := NewPiCatalog(t.TempDir())
			piModels := readManagedPiModels(ManagedPiDir(fake.state))[spec.Provider].Models
			profileHasVision := slices.Contains(piModels[0].Input, "image")
			merged := catalog.Merge([]provider.RuntimeDiagnostic{{
				Type:   "pi",
				Status: "ready",
				Models: []provider.RuntimeModel{{ID: spec.PiModel, Label: "PriorMiss", SupportsVision: &profileHasVision}},
			}}, nil, lib.Snapshot())
			gotVision := merged[0].Models[0].SupportsVision
			if gotVision == nil || *gotVision != wantVision {
				t.Fatalf("published catalog supports_vision (%s) = %v, want %t", name, gotVision, wantVision)
			}
			if got := scans.Load(); got != 1 {
				t.Fatalf("legacy directory scan count (%s) = %d, want 1", name, got)
			}
		})
	}
}

func TestColdAdmissionRuntimeIndexPostProbeRevalidation(t *testing.T) {
	t.Run("selector_change_rejected", func(t *testing.T) {
		fake := newFakeTool(t)
		lib := newEnsureLibrary(t, fake, 0)
		lib.backgroundRefresh = func() {}

		engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(engine.Close)

		specA := visionAdmissionSpec(t, "idxalpha", true)
		specA.BaseURL = engine.URL + "/v1"
		specB := visionAdmissionSpec(t, "idxbeta", true)
		specB.BaseURL = engine.URL + "/v1"

		// Live status reflects post-rewrite reality: testModel serves B, not A.
		fake.write("status.json", status(visionStatusRow(testModel, specB)))
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		// Complete runtime-index.json ONLY (no legacy plan files) initially has selector A.
		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []any{visionIndexRow(testModel, specA)},
		})

		probeEntered := make(chan struct{})
		probeRelease := make(chan struct{})
		var firstProbe atomic.Bool
		lib.healthCheck = func(context.Context, string) bool {
			if firstProbe.CompareAndSwap(false, true) {
				close(probeEntered)
				<-probeRelease
			}
			return true
		}

		ensureDone := make(chan error, 1)
		go func() {
			ensureDone <- lib.EnsureLoaded(t.Context(), specA.PiModel)
		}()

		<-probeEntered
		// Rewrite runtime-index.json to selector B at the same library ID and port.
		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []any{visionIndexRow(testModel, specB)},
		})
		close(probeRelease)

		if err := <-ensureDone; err == nil {
			t.Fatalf("EnsureLoaded(%q) returned ready with stale profile after runtime-index selector rewrite to %q; models=%+v",
				specA.PiModel, specB.PiModel, readManagedPiModels(ManagedPiDir(fake.state)))
		}
		if _, hasA := readManagedPiModels(ManagedPiDir(fake.state))[specA.Provider]; hasA {
			t.Fatalf("EnsureLoaded(%q) should not have published stale selector A", specA.PiModel)
		}
	})

	t.Run("same_model_vision_tightening", func(t *testing.T) {
		fake := newFakeTool(t)
		lib := newEnsureLibrary(t, fake, 0)
		lib.backgroundRefresh = func() {}

		engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(engine.Close)

		spec := visionAdmissionSpec(t, "idxtighten", true)
		spec.BaseURL = engine.URL + "/v1"
		fake.write("status.json", status(visionStatusRow(testModel, spec)))
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []any{visionIndexRow(testModel, spec)},
		})

		var scans atomic.Int32
		targetDir := filepath.Clean(fake.state)
		hook := func(dir string) {
			if filepath.Clean(dir) == targetDir {
				scans.Add(1)
			}
		}
		prev := onScanLibraryModelFiles.Swap(&hook)
		t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

		probeEntered := make(chan struct{})
		probeRelease := make(chan struct{})
		var firstProbe atomic.Bool
		lib.healthCheck = func(context.Context, string) bool {
			if firstProbe.CompareAndSwap(false, true) {
				close(probeEntered)
				<-probeRelease
			}
			return true
		}

		ensureDone := make(chan error, 1)
		go func() {
			ensureDone <- lib.EnsureLoaded(t.Context(), spec.PiModel)
		}()

		<-probeEntered
		tightened := spec
		tightened.Vision = false
		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []any{visionIndexRow(testModel, tightened)},
		})
		close(probeRelease)

		if err := <-ensureDone; err != nil {
			t.Fatalf("EnsureLoaded after runtime-index vision tightening: %v", err)
		}
		assertPiInput(t, fake.state, spec.Provider, piInput(false))
		catalog := NewPiCatalog(t.TempDir())
		piModels := readManagedPiModels(ManagedPiDir(fake.state))[spec.Provider].Models
		profileHasVision := slices.Contains(piModels[0].Input, "image")
		merged := catalog.Merge([]provider.RuntimeDiagnostic{{
			Type:   "pi",
			Status: "ready",
			Models: []provider.RuntimeModel{{ID: spec.PiModel, Label: "IdxTighten", SupportsVision: &profileHasVision}},
		}}, nil, lib.Snapshot())
		if got := merged[0].Models[0].SupportsVision; got != nil && *got {
			t.Fatalf("published catalog supports_vision after runtime-index tightening = %v, want false or omitted", *got)
		}
		if got := scans.Load(); got != 0 {
			t.Fatalf("legacy directory scan count after runtime-index tightening = %d, want 0", got)
		}
	})

	t.Run("unchanged_control", func(t *testing.T) {
		fake := newFakeTool(t)
		lib := newEnsureLibrary(t, fake, 0)
		lib.backgroundRefresh = func() {}

		engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(engine.Close)

		spec := visionAdmissionSpec(t, "idxcontrol", true)
		spec.BaseURL = engine.URL + "/v1"
		fake.write("status.json", status(visionStatusRow(testModel, spec)))
		if err := lib.awaitSettled(t.Context()); err != nil {
			t.Fatal(err)
		}

		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []any{visionIndexRow(testModel, spec)},
		})

		var scans atomic.Int32
		targetDir := filepath.Clean(fake.state)
		hook := func(dir string) {
			if filepath.Clean(dir) == targetDir {
				scans.Add(1)
			}
		}
		prev := onScanLibraryModelFiles.Swap(&hook)
		t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

		lib.healthCheck = func(context.Context, string) bool { return true }
		if err := lib.EnsureLoaded(t.Context(), spec.PiModel); err != nil {
			t.Fatalf("EnsureLoaded unchanged runtime-index control: %v", err)
		}
		assertPiInput(t, fake.state, spec.Provider, piInput(true))
		if got := scans.Load(); got > 1 {
			t.Fatalf("legacy directory scan count on unchanged runtime-index control = %d, want <= 1", got)
		}
	})
}

func TestWarmCachedLiveLoadReconcilesRuntimeIndexVetoAfterProbe(t *testing.T) {
	for _, initialIndex := range []string{"absent", "idle", "failed"} {
		for _, writeVeto := range []bool{true, false} {
			mode := "control"
			if writeVeto {
				mode = "index_veto"
			}
			t.Run(initialIndex+"/"+mode, func(t *testing.T) {
				fake := newFakeTool(t)
				lib := newEnsureLibrary(t, fake, 0)
				lib.backgroundRefresh = func() {}

				engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.WriteHeader(http.StatusOK)
				}))
				t.Cleanup(engine.Close)

				spec := visionAdmissionSpec(t, "idxpostprobe"+initialIndex+mode, true)
				spec.BaseURL = engine.URL + "/v1"
				fake.write("status.json", status(visionStatusRow(testModel, spec)))
				if err := lib.awaitSettled(t.Context()); err != nil {
					t.Fatal(err)
				}
				if snap := lib.Refresh(t.Context()); !snap.Available {
					t.Fatalf("expected warm snapshot, got %+v", snap)
				}
				assertPiInput(t, fake.state, spec.Provider, piInput(true))

				if initialIndex != "absent" {
					writeRuntimeIndex(t, fake.state, map[string]any{
						"schema": runtimeIndexSchemaV1,
						"models": []any{map[string]any{
							"id":       testModel,
							"state":    initialIndex,
							"pi_model": spec.PiModel,
						}},
					})
				}

				var scans atomic.Int32
				targetDir := filepath.Clean(fake.state)
				hook := func(dir string) {
					if filepath.Clean(dir) == targetDir {
						scans.Add(1)
					}
				}
				prev := onScanLibraryModelFiles.Swap(&hook)
				t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

				probeEntered := make(chan struct{})
				probeRelease := make(chan struct{})
				var firstProbe atomic.Bool
				lib.healthCheck = func(context.Context, string) bool {
					if firstProbe.CompareAndSwap(false, true) {
						close(probeEntered)
						<-probeRelease
					}
					return true
				}

				ensureDone := make(chan error, 1)
				go func() {
					ensureDone <- lib.EnsureLoaded(t.Context(), spec.PiModel)
				}()

				<-probeEntered
				if writeVeto {
					vetoSpec := spec
					vetoSpec.Vision = false
					writeRuntimeIndex(t, fake.state, map[string]any{
						"schema": runtimeIndexSchemaV1,
						"models": []any{visionIndexRow(testModel, vetoSpec)},
					})
				}
				close(probeRelease)

				if err := <-ensureDone; err != nil {
					t.Fatalf("EnsureLoaded (%s/%s): %v", initialIndex, mode, err)
				}
				wantVision := !writeVeto
				assertPiInput(t, fake.state, spec.Provider, piInput(wantVision))
				catalog := NewPiCatalog(t.TempDir())
				piModels := readManagedPiModels(ManagedPiDir(fake.state))[spec.Provider].Models
				profileHasVision := slices.Contains(piModels[0].Input, "image")
				merged := catalog.Merge([]provider.RuntimeDiagnostic{{
					Type:   "pi",
					Status: "ready",
					Models: []provider.RuntimeModel{{ID: spec.PiModel, Label: "IdxPostProbe", SupportsVision: &profileHasVision}},
				}}, nil, lib.Snapshot())
				gotVision := merged[0].Models[0].SupportsVision
				if gotVision == nil || *gotVision != wantVision {
					t.Fatalf("published catalog supports_vision (%s/%s) = %v, want %t", initialIndex, mode, gotVision, wantVision)
				}
				if got := scans.Load(); got != 1 {
					t.Fatalf("legacy directory scan count (%s/%s) = %d, want 1", initialIndex, mode, got)
				}
			})
		}
	}
}

func TestBootstrapDiskFastPathTwoRowLegacyFileMidProbeVeto(t *testing.T) {
	for _, vetoSecond := range []bool{true, false} {
		name := "control_unchanged"
		if vetoSecond {
			name = "veto_second_row_during_probe"
		}
		t.Run(name, func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newEnsureLibrary(t, fake, 0)
			lib.backgroundRefresh = func() {}

			engine1 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusOK)
			}))
			t.Cleanup(engine1.Close)
			engine2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusOK)
			}))
			t.Cleanup(engine2.Close)

			spec1 := visionAdmissionSpec(t, "bootone", true)
			spec1.BaseURL = engine1.URL + "/v1"
			spec2 := visionAdmissionSpec(t, "boottwo", true)
			spec2.BaseURL = engine2.URL + "/v1"
			const id1 = "demo-one:Q4_K_M"
			const id2 = "demo-two:Q4_K_M"

			writeRuntimeIndex(t, fake.state, map[string]any{
				"schema": runtimeIndexSchemaV1,
				"models": []any{
					visionIndexRow(id1, spec1),
					visionIndexRow(id2, spec2),
				},
			})
			writeDiskModelRecord(t, fake.state, "legacy-boot-row-1.json", map[string]any{
				"id":       id1,
				"state":    "loaded",
				"pi_model": spec1.PiModel,
				"base_url": spec1.BaseURL,
				"pi_spec":  spec1,
				"plan": map[string]any{
					"endpoint": map[string]any{"base_url": spec1.BaseURL, "model": spec1.Model},
					"launch":   map[string]any{"vision": true, "window": spec1.ContextTokens},
				},
			})
			writeDiskModelRecord(t, fake.state, "legacy-boot-row-2.json", map[string]any{
				"id":       id2,
				"state":    "loaded",
				"pi_model": spec2.PiModel,
				"base_url": spec2.BaseURL,
				"pi_spec":  spec2,
				"plan": map[string]any{
					"endpoint": map[string]any{"base_url": spec2.BaseURL, "model": spec2.Model},
					"launch":   map[string]any{"vision": true, "window": spec2.ContextTokens},
				},
			})

			var scans atomic.Int32
			targetDir := filepath.Clean(fake.state)
			hook := func(dir string) {
				if filepath.Clean(dir) == targetDir {
					scans.Add(1)
				}
			}
			prev := onScanLibraryModelFiles.Swap(&hook)
			t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

			probe2Entered := make(chan struct{})
			probe2Release := make(chan struct{})
			var probed2 atomic.Bool
			lib.healthCheck = func(_ context.Context, healthURL string) bool {
				if strings.HasPrefix(healthURL, engine2.URL) && probed2.CompareAndSwap(false, true) {
					close(probe2Entered)
					<-probe2Release
				}
				return true
			}

			done := make(chan struct{})
			go func() {
				defer close(done)
				lib.BootstrapDiskFastPath(t.Context())
			}()

			<-probe2Entered
			if vetoSecond {
				veto2 := spec2
				veto2.Vision = false
				writeDiskModelRecord(t, fake.state, "legacy-boot-row-2.json", map[string]any{
					"id":       id2,
					"state":    "loaded",
					"pi_model": spec2.PiModel,
					"base_url": spec2.BaseURL,
					"pi_spec":  veto2,
					"plan": map[string]any{
						"endpoint": map[string]any{"base_url": spec2.BaseURL, "model": spec2.Model},
						"launch":   map[string]any{"vision": false, "window": spec2.ContextTokens},
					},
				})
			}
			close(probe2Release)
			<-done

			assertPiInput(t, fake.state, spec1.Provider, piInput(true))
			assertPiInput(t, fake.state, spec2.Provider, piInput(!vetoSecond))
			if got := scans.Load(); got != 1 {
				t.Fatalf("legacy directory scan count (%s) = %d, want 1", name, got)
			}
		})
	}
}

func TestInitialLegacyPlanMidProbeRuntimeIndexVeto(t *testing.T) {
	for _, mode := range []string{"warm", "cold"} {
		for _, writeVeto := range []bool{true, false} {
			name := mode + "/control_unchanged"
			if writeVeto {
				name = mode + "/veto_written_during_probe"
			}
			t.Run(name, func(t *testing.T) {
				fake := newFakeTool(t)
				lib := newEnsureLibrary(t, fake, 0)
				lib.backgroundRefresh = func() {}

				engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.WriteHeader(http.StatusOK)
				}))
				t.Cleanup(engine.Close)

				spec := visionAdmissionSpec(t, "legacyidx", true)
				spec.BaseURL = engine.URL + "/v1"

				if mode == "warm" {
					fake.write("status.json", status(visionStatusRow(testModel, spec)))
					if err := lib.awaitSettled(t.Context()); err != nil {
						t.Fatal(err)
					}
					if snap := lib.Refresh(t.Context()); !snap.Available {
						t.Fatalf("expected warm snapshot, got %+v", snap)
					}
				}

				// No runtime-index.json initially; model is loaded from a
				// non-canonical legacy plan file (rec.indexed == false).
				writeDiskModelRecord(t, fake.state, "legacy-init-noncanonical.json", map[string]any{
					"id":       testModel,
					"state":    "loaded",
					"pi_model": spec.PiModel,
					"base_url": spec.BaseURL,
					"pi_spec":  spec,
					"plan": map[string]any{
						"endpoint": map[string]any{"base_url": spec.BaseURL, "model": spec.Model},
						"launch":   map[string]any{"vision": true, "window": spec.ContextTokens},
					},
				})

				var scans atomic.Int32
				targetDir := filepath.Clean(fake.state)
				hook := func(dir string) {
					if filepath.Clean(dir) == targetDir {
						scans.Add(1)
					}
				}
				prev := onScanLibraryModelFiles.Swap(&hook)
				t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

				probeEntered := make(chan struct{})
				probeRelease := make(chan struct{})
				var probed atomic.Bool
				lib.healthCheck = func(context.Context, string) bool {
					if probed.CompareAndSwap(false, true) {
						close(probeEntered)
						<-probeRelease
					}
					return true
				}

				ensureDone := make(chan error, 1)
				go func() {
					ensureDone <- lib.EnsureLoaded(t.Context(), spec.PiModel)
				}()

				<-probeEntered
				if writeVeto {
					vetoSpec := spec
					vetoSpec.Vision = false
					writeRuntimeIndex(t, fake.state, map[string]any{
						"schema": runtimeIndexSchemaV1,
						"models": []any{visionIndexRow(testModel, vetoSpec)},
					})
				}
				close(probeRelease)

				if err := <-ensureDone; err != nil {
					t.Fatalf("EnsureLoaded (%s): %v", name, err)
				}
				wantVision := !writeVeto
				assertPiInput(t, fake.state, spec.Provider, piInput(wantVision))
				if mode == "warm" {
					catalog := NewPiCatalog(t.TempDir())
					piModels := readManagedPiModels(ManagedPiDir(fake.state))[spec.Provider].Models
					profileHasVision := slices.Contains(piModels[0].Input, "image")
					merged := catalog.Merge([]provider.RuntimeDiagnostic{{
						Type:   "pi",
						Status: "ready",
						Models: []provider.RuntimeModel{{ID: spec.PiModel, Label: "LegacyIdxVeto", SupportsVision: &profileHasVision}},
					}}, nil, lib.Snapshot())
					gotVision := merged[0].Models[0].SupportsVision
					if gotVision == nil || *gotVision != wantVision {
						t.Fatalf("published catalog supports_vision (%s) = %v, want %t", name, gotVision, wantVision)
					}
				}
				if got := scans.Load(); got != 1 {
					t.Fatalf("legacy directory scan count (%s) = %d, want 1", name, got)
				}
			})
		}
	}
}

func TestFailedProbeLegacyAPIKeyFileRevalidatesBeforeReuse(t *testing.T) {
	for _, mutation := range []string{"removed", "moved", "control_unchanged"} {
		t.Run(mutation, func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newEnsureLibrary(t, fake, 0)
			lib.backgroundRefresh = func() {}

			engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusServiceUnavailable)
			}))
			t.Cleanup(engine.Close)
			otherEngine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusOK)
			}))
			t.Cleanup(otherEngine.Close)

			spec := visionAdmissionSpec(t, "legacykey", false)
			spec.BaseURL = engine.URL + "/v1"

			deployDir := filepath.Join(fake.state, "legacy-deploy")
			if err := os.MkdirAll(deployDir, 0o700); err != nil {
				t.Fatal(err)
			}
			keyPath := filepath.Join(deployDir, "api-key")
			if err := os.WriteFile(keyPath, []byte("secret-legacy-token\n"), 0o600); err != nil {
				t.Fatal(err)
			}

			// Warm status row intentionally omits pi_spec so fallback refresh
			// derives the Pi spec via specsFromSnapshotWithLegacy -> plans.apiKeyFile.
			rowNoSpec := visionStatusRow(testModel, spec)
			delete(rowNoSpec, "pi_spec")
			fake.write("status.json", status(rowNoSpec))
			if err := lib.awaitSettled(t.Context()); err != nil {
				t.Fatal(err)
			}
			if snap := lib.Refresh(t.Context()); !snap.Available {
				t.Fatalf("expected warm snapshot, got %+v", snap)
			}

			// Non-canonical legacy plan file with the API key file for spec.BaseURL.
			legacyFilename := "legacy-key-source.json"
			writeDiskModelRecord(t, fake.state, legacyFilename, map[string]any{
				"id":       testModel,
				"state":    "loaded",
				"pi_model": spec.PiModel,
				"base_url": spec.BaseURL,
				"plan": map[string]any{
					"endpoint": map[string]any{
						"base_url":   spec.BaseURL,
						"health_url": engine.URL + "/health",
						"model":      spec.Model,
					},
					"service": map[string]any{"deploy_dir": deployDir},
					"launch":  map[string]any{"vision": false, "window": spec.ContextTokens},
				},
			})

			var scans atomic.Int32
			targetDir := filepath.Clean(fake.state)
			hook := func(dir string) {
				if filepath.Clean(dir) == targetDir {
					scans.Add(1)
				}
			}
			prev := onScanLibraryModelFiles.Swap(&hook)
			t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

			probeEntered := make(chan struct{})
			probeRelease := make(chan struct{})
			var probed atomic.Bool
			lib.healthCheck = func(context.Context, string) bool {
				if probed.CompareAndSwap(false, true) {
					close(probeEntered)
					<-probeRelease
				}
				return false
			}

			ensureDone := make(chan error, 1)
			go func() {
				ensureDone <- lib.EnsureLoaded(t.Context(), spec.PiModel)
			}()

			<-probeEntered
			legacyPath := filepath.Join(fake.state, "library", "models", legacyFilename)
			switch mutation {
			case "removed":
				if err := os.Remove(legacyPath); err != nil {
					t.Fatalf("remove legacy plan: %v", err)
				}
			case "moved":
				writeDiskModelRecord(t, fake.state, legacyFilename, map[string]any{
					"id":       testModel,
					"state":    "loaded",
					"pi_model": spec.PiModel,
					"base_url": otherEngine.URL + "/v1",
					"plan": map[string]any{
						"endpoint": map[string]any{
							"base_url":   otherEngine.URL + "/v1",
							"health_url": otherEngine.URL + "/health",
							"model":      spec.Model,
						},
						"service": map[string]any{"deploy_dir": deployDir},
						"launch":  map[string]any{"vision": false, "window": spec.ContextTokens},
					},
				})
			}
			close(probeRelease)

			if err := <-ensureDone; err != nil {
				t.Fatalf("EnsureLoaded (%s): %v", mutation, err)
			}

			providers := readManagedPiModels(ManagedPiDir(fake.state))
			gotKey := providers[spec.Provider].APIKey
			if mutation == "control_unchanged" {
				if gotKey != "secret-legacy-token" {
					t.Fatalf("control_unchanged APIKey = %q, want %q", gotKey, "secret-legacy-token")
				}
			} else if gotKey == "secret-legacy-token" {
				t.Fatalf("%s resurrected stale API key from %s: got %q", mutation, legacyFilename, gotKey)
			}
			if got := scans.Load(); got != 1 {
				t.Fatalf("legacy directory scan count (%s) = %d, want 1", mutation, got)
			}
		})
	}
}

func TestInitialLegacyPlanMidProbeRuntimeIndexChangedHealthURL(t *testing.T) {
	for _, mode := range []string{"warm", "cold"} {
		for _, changeHealth := range []bool{true, false} {
			name := mode + "/control_same_health_url"
			if changeHealth {
				name = mode + "/changed_health_url_503"
			}
			t.Run(name, func(t *testing.T) {
				fake := newFakeTool(t)
				lib := newEnsureLibrary(t, fake, 0)
				lib.backgroundRefresh = func() {}

				engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					switch r.URL.Path {
					case "/health":
						w.WriteHeader(http.StatusOK)
					case "/ready":
						w.WriteHeader(http.StatusServiceUnavailable)
					default:
						w.WriteHeader(http.StatusNotFound)
					}
				}))
				t.Cleanup(engine.Close)

				spec := visionAdmissionSpec(t, "idxhealth", true)
				spec.BaseURL = engine.URL + "/v1"

				// Fallback status reports text-only so declining the fast path
				// is directly observable via the synced Pi profile input list.
				fallbackSpec := spec
				fallbackSpec.Vision = false
				if mode == "warm" {
					fake.write("status.json", status(visionStatusRow(testModel, spec)))
					if err := lib.awaitSettled(t.Context()); err != nil {
						t.Fatal(err)
					}
					if snap := lib.Refresh(t.Context()); !snap.Available {
						t.Fatalf("expected warm snapshot, got %+v", snap)
					}
				}
				fake.write("status.json", status(visionStatusRow(testModel, fallbackSpec)))

				// Initially only a non-canonical legacy plan file exists (no runtime-index.json).
				writeDiskModelRecord(t, fake.state, "legacy-health-noncanonical.json", map[string]any{
					"id":       testModel,
					"state":    "loaded",
					"pi_model": spec.PiModel,
					"base_url": spec.BaseURL,
					"pi_spec":  spec,
					"plan": map[string]any{
						"endpoint": map[string]any{"base_url": spec.BaseURL, "model": spec.Model},
						"launch":   map[string]any{"vision": true, "window": spec.ContextTokens},
					},
				})

				var scans atomic.Int32
				targetDir := filepath.Clean(fake.state)
				hook := func(dir string) {
					if filepath.Clean(dir) == targetDir {
						scans.Add(1)
					}
				}
				prev := onScanLibraryModelFiles.Swap(&hook)
				t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

				probeEntered := make(chan struct{})
				probeRelease := make(chan struct{})
				var probed atomic.Bool
				lib.healthCheck = func(_ context.Context, healthURL string) bool {
					if strings.HasSuffix(healthURL, "/health") && probed.CompareAndSwap(false, true) {
						close(probeEntered)
						<-probeRelease
						return true
					}
					return strings.HasSuffix(healthURL, "/health")
				}

				ensureDone := make(chan error, 1)
				go func() {
					ensureDone <- lib.EnsureLoaded(t.Context(), spec.PiModel)
				}()

				<-probeEntered
				row := visionIndexRow(testModel, spec)
				if changeHealth {
					row["health_url"] = engine.URL + "/ready"
				} else {
					row["health_url"] = engine.URL + "/health"
				}
				writeRuntimeIndex(t, fake.state, map[string]any{
					"schema": runtimeIndexSchemaV1,
					"models": []any{row},
				})
				close(probeRelease)

				if err := <-ensureDone; err != nil {
					t.Fatalf("EnsureLoaded (%s): %v", name, err)
				}
				// When health_url changed to /ready (503), fast path MUST be declined
				// and fallback status (text-only) must win instead of publishing stale vision.
				assertPiInput(t, fake.state, spec.Provider, piInput(!changeHealth))
				if got := scans.Load(); got != 1 {
					t.Fatalf("legacy directory scan count (%s) = %d, want 1", name, got)
				}
			})
		}
	}
}

func TestInitialLegacyPlanMidProbeCanonicalPlanVeto(t *testing.T) {
	for _, mode := range []string{"warm", "cold"} {
		for _, scenario := range []string{"canonical_vision_false", "canonical_changed_health_url", "control_no_canonical"} {
			name := mode + "/" + scenario
			t.Run(name, func(t *testing.T) {
				fake := newFakeTool(t)
				lib := newEnsureLibrary(t, fake, 0)
				lib.backgroundRefresh = func() {}

				engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					switch r.URL.Path {
					case "/health":
						w.WriteHeader(http.StatusOK)
					case "/ready":
						w.WriteHeader(http.StatusServiceUnavailable)
					default:
						w.WriteHeader(http.StatusNotFound)
					}
				}))
				t.Cleanup(engine.Close)

				spec := visionAdmissionSpec(t, "canonveto", true)
				spec.BaseURL = engine.URL + "/v1"

				fallbackSpec := spec
				fallbackSpec.Vision = false
				if mode == "warm" {
					fake.write("status.json", status(visionStatusRow(testModel, spec)))
					if err := lib.awaitSettled(t.Context()); err != nil {
						t.Fatal(err)
					}
					if snap := lib.Refresh(t.Context()); !snap.Available {
						t.Fatalf("expected warm snapshot, got %+v", snap)
					}
				}
				// For canonical_changed_health_url, fallback status returns text-only
				// so declining the fast path is unambiguously observed.
				if scenario == "canonical_changed_health_url" {
					fake.write("status.json", status(visionStatusRow(testModel, fallbackSpec)))
				}

				// Initially ONLY a non-canonical legacy plan file exists (no runtime-index.json, no canonical file).
				writeDiskModelRecord(t, fake.state, "legacy-only-noncanonical.json", map[string]any{
					"id":       testModel,
					"state":    "loaded",
					"pi_model": spec.PiModel,
					"base_url": spec.BaseURL,
					"pi_spec":  spec,
					"plan": map[string]any{
						"endpoint": map[string]any{"base_url": spec.BaseURL, "model": spec.Model},
						"launch":   map[string]any{"vision": true, "window": spec.ContextTokens},
					},
				})

				var scans atomic.Int32
				targetDir := filepath.Clean(fake.state)
				hook := func(dir string) {
					if filepath.Clean(dir) == targetDir {
						scans.Add(1)
					}
				}
				prev := onScanLibraryModelFiles.Swap(&hook)
				t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

				probeEntered := make(chan struct{})
				probeRelease := make(chan struct{})
				var probed atomic.Bool
				lib.healthCheck = func(_ context.Context, healthURL string) bool {
					if strings.HasSuffix(healthURL, "/health") && probed.CompareAndSwap(false, true) {
						close(probeEntered)
						<-probeRelease
						return true
					}
					return strings.HasSuffix(healthURL, "/health")
				}

				ensureDone := make(chan error, 1)
				go func() {
					ensureDone <- lib.EnsureLoaded(t.Context(), spec.PiModel)
				}()

				<-probeEntered
				switch scenario {
				case "canonical_vision_false":
					vetoSpec := spec
					vetoSpec.Vision = false
					writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json", map[string]any{
						"id":       testModel,
						"state":    "loaded",
						"pi_model": spec.PiModel,
						"base_url": spec.BaseURL,
						"pi_spec":  vetoSpec,
						"plan": map[string]any{
							"endpoint": map[string]any{"base_url": spec.BaseURL, "model": spec.Model},
							"launch":   map[string]any{"vision": false, "window": spec.ContextTokens},
						},
					})
				case "canonical_changed_health_url":
					writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json", map[string]any{
						"id":         testModel,
						"state":      "loaded",
						"pi_model":   spec.PiModel,
						"base_url":   spec.BaseURL,
						"health_url": engine.URL + "/ready",
						"pi_spec":    spec,
						"plan": map[string]any{
							"endpoint": map[string]any{
								"base_url":   spec.BaseURL,
								"health_url": engine.URL + "/ready",
								"model":      spec.Model,
							},
							"launch": map[string]any{"vision": true, "window": spec.ContextTokens},
						},
					})
				}
				close(probeRelease)

				if err := <-ensureDone; err != nil {
					t.Fatalf("EnsureLoaded (%s): %v", name, err)
				}
				wantVision := scenario == "control_no_canonical"
				assertPiInput(t, fake.state, spec.Provider, piInput(wantVision))
				if got := scans.Load(); got != 1 {
					t.Fatalf("legacy directory scan count (%s) = %d, want 1", name, got)
				}
			})
		}
	}
}

func TestWarmCachedLiveLoadPriorDiskMissCanonicalReadinessReconciliation(t *testing.T) {
	cases := []struct {
		name        string
		wantHealthy bool
		wantVision  bool
	}{
		{name: "canonical_changed_health_url_503", wantHealthy: false},
		{name: "canonical_non_loaded_state", wantHealthy: false},
		{name: "canonical_changed_base_url", wantHealthy: false},
		{name: "canonical_changed_selector", wantHealthy: false},
		{name: "canonical_corrupt_json", wantHealthy: false},
		{name: "canonical_vision_false", wantHealthy: true, wantVision: false},
		{name: "control_matching_canonical", wantHealthy: true, wantVision: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newEnsureLibrary(t, fake, 0)
			lib.backgroundRefresh = func() {}

			engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/health":
					w.WriteHeader(http.StatusOK)
				case "/ready":
					w.WriteHeader(http.StatusServiceUnavailable)
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			t.Cleanup(engine.Close)
			otherEngine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusOK)
			}))
			t.Cleanup(otherEngine.Close)

			spec := visionAdmissionSpec(t, "pmcanon"+tc.name, true)
			spec.BaseURL = engine.URL + "/v1"
			fake.write("status.json", status(visionStatusRow(testModel, spec)))
			if err := lib.awaitSettled(t.Context()); err != nil {
				t.Fatal(err)
			}
			if snap := lib.Refresh(t.Context()); !snap.Available {
				t.Fatalf("expected warm snapshot, got %+v", snap)
			}

			// No runtime-index.json and no plan files initially (found == false, known == true).
			var scans atomic.Int32
			targetDir := filepath.Clean(fake.state)
			hook := func(dir string) {
				if filepath.Clean(dir) == targetDir {
					scans.Add(1)
				}
			}
			prev := onScanLibraryModelFiles.Swap(&hook)
			t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

			probeEntered := make(chan struct{})
			probeRelease := make(chan struct{})
			var firstProbe atomic.Bool
			lib.healthCheck = func(_ context.Context, healthURL string) bool {
				if strings.HasSuffix(healthURL, "/health") && firstProbe.CompareAndSwap(false, true) {
					close(probeEntered)
					<-probeRelease
					return true
				}
				return strings.HasSuffix(healthURL, "/health")
			}

			healthyCh := make(chan bool, 1)
			go func() {
				healthyCh <- lib.IsLoadedHealthy(t.Context(), spec.PiModel)
			}()

			<-probeEntered
			canonName := sanitizeModelFilename(testModel) + ".json"
			switch tc.name {
			case "canonical_changed_health_url_503":
				writeDiskModelRecord(t, fake.state, canonName, map[string]any{
					"id":         testModel,
					"state":      "loaded",
					"pi_model":   spec.PiModel,
					"base_url":   spec.BaseURL,
					"health_url": engine.URL + "/ready",
					"pi_spec":    spec,
					"plan": map[string]any{
						"endpoint": map[string]any{
							"base_url":   spec.BaseURL,
							"health_url": engine.URL + "/ready",
							"model":      spec.Model,
						},
						"launch": map[string]any{"vision": true, "window": spec.ContextTokens},
					},
				})
			case "canonical_non_loaded_state":
				writeDiskModelRecord(t, fake.state, canonName, map[string]any{
					"id":       testModel,
					"state":    "idle",
					"pi_model": spec.PiModel,
					"base_url": spec.BaseURL,
					"pi_spec":  spec,
					"plan": map[string]any{
						"endpoint": map[string]any{"base_url": spec.BaseURL, "model": spec.Model},
						"launch":   map[string]any{"vision": true, "window": spec.ContextTokens},
					},
				})
			case "canonical_changed_base_url":
				movedSpec := spec
				movedSpec.BaseURL = otherEngine.URL + "/v1"
				writeDiskModelRecord(t, fake.state, canonName, map[string]any{
					"id":       testModel,
					"state":    "loaded",
					"pi_model": spec.PiModel,
					"base_url": otherEngine.URL + "/v1",
					"pi_spec":  movedSpec,
					"plan": map[string]any{
						"endpoint": map[string]any{"base_url": otherEngine.URL + "/v1", "model": spec.Model},
						"launch":   map[string]any{"vision": true, "window": spec.ContextTokens},
					},
				})
			case "canonical_changed_selector":
				otherSpec := visionAdmissionSpec(t, "pmother", true)
				otherSpec.BaseURL = spec.BaseURL
				writeDiskModelRecord(t, fake.state, canonName, map[string]any{
					"id":       testModel,
					"state":    "loaded",
					"pi_model": otherSpec.PiModel,
					"base_url": spec.BaseURL,
					"pi_spec":  otherSpec,
					"plan": map[string]any{
						"endpoint": map[string]any{"base_url": spec.BaseURL, "model": otherSpec.Model},
						"launch":   map[string]any{"vision": true, "window": otherSpec.ContextTokens},
					},
				})
			case "canonical_corrupt_json":
				modelsDir := filepath.Join(fake.state, "library", "models")
				if err := os.MkdirAll(modelsDir, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(modelsDir, canonName), []byte("{corrupt"), 0o600); err != nil {
					t.Fatal(err)
				}
			case "canonical_vision_false":
				vetoSpec := spec
				vetoSpec.Vision = false
				writeDiskModelRecord(t, fake.state, canonName, map[string]any{
					"id":       testModel,
					"state":    "loaded",
					"pi_model": spec.PiModel,
					"base_url": spec.BaseURL,
					"pi_spec":  vetoSpec,
					"plan": map[string]any{
						"endpoint": map[string]any{"base_url": spec.BaseURL, "model": spec.Model},
						"launch":   map[string]any{"vision": false, "window": spec.ContextTokens},
					},
				})
			case "control_matching_canonical":
				writeDiskModelRecord(t, fake.state, canonName, map[string]any{
					"id":         testModel,
					"state":      "loaded",
					"pi_model":   spec.PiModel,
					"base_url":   spec.BaseURL,
					"health_url": engine.URL + "/health",
					"pi_spec":    spec,
					"plan": map[string]any{
						"endpoint": map[string]any{
							"base_url":   spec.BaseURL,
							"health_url": engine.URL + "/health",
							"model":      spec.Model,
						},
						"launch": map[string]any{"vision": true, "window": spec.ContextTokens},
					},
				})
			}
			close(probeRelease)

			gotHealthy := <-healthyCh
			if gotHealthy != tc.wantHealthy {
				t.Fatalf("IsLoadedHealthy (%s) = %t, want %t", tc.name, gotHealthy, tc.wantHealthy)
			}
			if tc.wantHealthy {
				assertPiInput(t, fake.state, spec.Provider, piInput(tc.wantVision))
			}
			if got := scans.Load(); got != 1 {
				t.Fatalf("legacy directory scan count (%s) = %d, want 1", tc.name, got)
			}
		})
	}
}

func TestWarmCachedStateLessDeploymentMetadataReconcilesPostProbeReadiness(t *testing.T) {
	cases := []struct {
		name        string
		wantHealthy bool
	}{
		{name: "runtime_index_changed_health_url_503", wantHealthy: false},
		{name: "runtime_index_non_loaded_state", wantHealthy: false},
		{name: "canonical_changed_health_url_503", wantHealthy: false},
		{name: "control_matching_health_url", wantHealthy: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newEnsureLibrary(t, fake, 0)
			lib.backgroundRefresh = func() {}

			engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/health":
					w.WriteHeader(http.StatusOK)
				case "/ready":
					w.WriteHeader(http.StatusServiceUnavailable)
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			t.Cleanup(engine.Close)

			spec := visionAdmissionSpec(t, "stateless"+tc.name, true)
			spec.BaseURL = engine.URL + "/v1"
			fake.write("status.json", status(visionStatusRow(testModel, spec)))
			if err := lib.awaitSettled(t.Context()); err != nil {
				t.Fatal(err)
			}
			if snap := lib.Refresh(t.Context()); !snap.Available {
				t.Fatalf("expected warm snapshot, got %+v", snap)
			}

			// State-less legacy deployment metadata record (id set, state omitted).
			deployDir := filepath.Join(fake.state, "stateless-deploy")
			if err := os.MkdirAll(deployDir, 0o700); err != nil {
				t.Fatal(err)
			}
			writeDiskModelRecord(t, fake.state, "legacy-deploy-metadata.json", map[string]any{
				"id": testModel,
				"plan": map[string]any{
					"service": map[string]any{"deploy_dir": deployDir},
				},
			})

			var scans atomic.Int32
			targetDir := filepath.Clean(fake.state)
			hook := func(dir string) {
				if filepath.Clean(dir) == targetDir {
					scans.Add(1)
				}
			}
			prev := onScanLibraryModelFiles.Swap(&hook)
			t.Cleanup(func() { onScanLibraryModelFiles.Store(prev) })

			probeEntered := make(chan struct{})
			probeRelease := make(chan struct{})
			var firstProbe atomic.Bool
			lib.healthCheck = func(_ context.Context, healthURL string) bool {
				if strings.HasSuffix(healthURL, "/health") && firstProbe.CompareAndSwap(false, true) {
					close(probeEntered)
					<-probeRelease
					return true
				}
				return strings.HasSuffix(healthURL, "/health")
			}

			healthyCh := make(chan bool, 1)
			go func() {
				healthyCh <- lib.IsLoadedHealthy(t.Context(), spec.PiModel)
			}()

			<-probeEntered
			switch tc.name {
			case "runtime_index_changed_health_url_503":
				row := visionIndexRow(testModel, spec)
				row["health_url"] = engine.URL + "/ready"
				writeRuntimeIndex(t, fake.state, map[string]any{
					"schema": runtimeIndexSchemaV1,
					"models": []any{row},
				})
			case "runtime_index_non_loaded_state":
				writeRuntimeIndex(t, fake.state, map[string]any{
					"schema": runtimeIndexSchemaV1,
					"models": []any{map[string]any{
						"id":       testModel,
						"state":    "idle",
						"pi_model": spec.PiModel,
					}},
				})
			case "canonical_changed_health_url_503":
				writeDiskModelRecord(t, fake.state, sanitizeModelFilename(testModel)+".json", map[string]any{
					"id":         testModel,
					"state":      "loaded",
					"pi_model":   spec.PiModel,
					"base_url":   spec.BaseURL,
					"health_url": engine.URL + "/ready",
					"pi_spec":    spec,
					"plan": map[string]any{
						"endpoint": map[string]any{
							"base_url":   spec.BaseURL,
							"health_url": engine.URL + "/ready",
							"model":      spec.Model,
						},
						"launch": map[string]any{"vision": true, "window": spec.ContextTokens},
					},
				})
			case "control_matching_health_url":
				row := visionIndexRow(testModel, spec)
				row["health_url"] = engine.URL + "/health"
				writeRuntimeIndex(t, fake.state, map[string]any{
					"schema": runtimeIndexSchemaV1,
					"models": []any{row},
				})
			}
			close(probeRelease)

			gotHealthy := <-healthyCh
			if gotHealthy != tc.wantHealthy {
				t.Fatalf("IsLoadedHealthy (%s) = %t, want %t", tc.name, gotHealthy, tc.wantHealthy)
			}
			if tc.wantHealthy {
				// State-less legacy deployment metadata keeps monotonic text-only restriction.
				assertPiInput(t, fake.state, spec.Provider, piInput(false))
			}
			if got := scans.Load(); got != 1 {
				t.Fatalf("legacy directory scan count (%s) = %d, want 1", tc.name, got)
			}
		})
	}
}
