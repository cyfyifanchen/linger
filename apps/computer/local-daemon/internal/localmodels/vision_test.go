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
				row["pi_model"], row["pi_spec"] = spec.PiModel, spec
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
	row["id"], row["pi_model"], row["pi_spec"] = id, spec.PiModel, spec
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
