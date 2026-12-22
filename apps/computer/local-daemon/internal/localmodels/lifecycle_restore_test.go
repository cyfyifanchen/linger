package localmodels

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestRestoreOnStartupSkipsAlreadyHealthyEngineWithZeroPythonForks(t *testing.T) {
	fake := newFakeTool(t)
	var healthHits atomic.Int32
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			healthHits.Add(1)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer engine.Close()

	modelsDir := filepath.Join(fake.state, "library", "models")
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	deployDir := filepath.Join(fake.tool.BaseDirectory, "deploy-qwen")
	if err := os.MkdirAll(deployDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(deployDir, "api-key"), []byte("local-key-123\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	writeDiskModelJSON(t, modelsDir, "qwen3_4b_Q4_K_M.json", map[string]any{
		"schema":   "localmodels.library-model/v2",
		"id":       "qwen3-4b:Q4_K_M",
		"state":    "loaded",
		"pi_model": testPiModel,
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": engine.URL + "/v1", "model": "Qwen3-4B-Q4_K_M"},
			"service":  map[string]any{"deploy_dir": deployDir},
		},
	})
	// Admission of the first model advances the profile revision before
	// restore scans the second healthy engine.
	other := startHealthServer(t)
	writeDiskModelRecord(t, fake.state, "other.json", makeDiskModelRecord(
		"other", "loaded", "localmodels-lib-other/other", other.URL+"/v1", "other", ""))
	healthy := []string{"qwen3-4b:Q4_K_M", "other"}
	if err := WriteResumeLocalModels(fake.state, healthy); err != nil {
		t.Fatal(err)
	}

	var bgRefreshes atomic.Int32
	lib := New(Options{
		Tool:         &fake.tool,
		Environment:  map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
	})
	lib.backgroundRefresh = func() { bgRefreshes.Add(1) }
	defer lib.Close()

	res, err := lib.RestoreOnStartup(context.Background(), RestoreOptions{})
	if err != nil {
		t.Fatalf("RestoreOnStartup error: %v", err)
	}
	if !slices.Equal(res.AlreadyHealthy, healthy) || len(res.Restored) != 0 || len(res.Errors) != 0 {
		t.Fatalf("RestoreOnStartup result = %+v", res)
	}
	if healthHits.Load() == 0 {
		t.Fatal("expected direct loopback /health probe")
	}
	// Verify zero Python forks occurred.
	if rawCalls, err := os.ReadFile(filepath.Join(fake.state, "calls.log")); err == nil && len(rawCalls) > 0 {
		t.Fatalf("expected zero Python calls on healthy fast path, got:\n%s", string(rawCalls))
	}
	// Verify resume-models.json was cleared atomically.
	if _, exists := ReadResumeLocalModels(fake.state); exists {
		t.Fatal("expected resume-models.json to be cleared after settling")
	}
	if bgRefreshes.Load() != 1 {
		t.Fatalf("expected 1 background refresh scheduled off critical path, got %d", bgRefreshes.Load())
	}
}

func TestRestoreOnStartupReloadsStoppedModelAndClearsResumeFile(t *testing.T) {
	fake := newFakeTool(t)
	modelsDir := filepath.Join(fake.state, "library", "models")
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	writeDiskModelJSON(t, modelsDir, "qwen3_4b_Q4_K_M.json", map[string]any{
		"schema":   "localmodels.library-model/v2",
		"id":       "qwen3-4b:Q4_K_M",
		"state":    "idle",
		"pi_model": testPiModel,
	})
	if err := WriteResumeLocalModels(fake.state, []string{"qwen3-4b:Q4_K_M"}); err != nil {
		t.Fatal(err)
	}

	loadedStatus, _ := json.Marshal(status(model("qwen3-4b:Q4_K_M", "loaded")))
	fake.write("status.json", status(model("qwen3-4b:Q4_K_M", "idle")))
	fake.script("load", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"progress","model":"qwen3-4b:Q4_K_M","step":"starting"}`)},
			{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":"qwen3-4b:Q4_K_M"}`)},
		},
		StatusAfter: loadedStatus,
	})

	var runtimeChanged atomic.Int32
	var catalogChanged atomic.Int32
	lib := New(Options{
		Tool:           &fake.tool,
		Environment:    map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		JobDirectory:   filepath.Join(t.TempDir(), "jobs"),
		RuntimeChanged: func() { runtimeChanged.Add(1) },
		CatalogChanged: func() { catalogChanged.Add(1) },
	})
	defer lib.Close()

	res, err := lib.RestoreOnStartup(context.Background(), RestoreOptions{})
	if err != nil {
		t.Fatalf("RestoreOnStartup error: %v", err)
	}
	if !slices.Equal(res.Restored, []string{"qwen3-4b:Q4_K_M"}) || len(res.Errors) != 0 {
		t.Fatalf("RestoreOnStartup result = %+v", res)
	}
	if _, exists := ReadResumeLocalModels(fake.state); exists {
		t.Fatal("expected resume-models.json to be cleared after restore")
	}
	if runtimeChanged.Load() == 0 || catalogChanged.Load() == 0 {
		t.Fatalf("expected in-place runtimeChanged (%d) and catalogChanged (%d) notifications", runtimeChanged.Load(), catalogChanged.Load())
	}
}

func TestRestoreOnStartupExplicitEmptyResumeStaysStandby(t *testing.T) {
	fake := newFakeTool(t)
	modelsDir := filepath.Join(fake.state, "library", "models")
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	writeModelSourceJSON(t, fake.state, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "local",
		"runtime":       "pi",
		"runtime_model": NormalizeLocalPiModel(testPiModel),
		"gateway_url":   nil,
		"environment":   map[string]string{},
	})
	writeDiskModelJSON(t, modelsDir, "qwen3_4b_Q4_K_M.json", map[string]any{
		"schema":   "localmodels.library-model/v2",
		"id":       "qwen3-4b:Q4_K_M",
		"state":    "idle",
		"pi_model": testPiModel,
	})
	if err := WriteResumeLocalModels(fake.state, []string{}); err != nil {
		t.Fatal(err)
	}

	lib := New(Options{
		Tool:         &fake.tool,
		Environment:  map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
	})
	defer lib.Close()

	// Both the initial startup and a subsequent Daemon restart must stay Standby
	// because explicit empty resume-models.json (`[]`) is preserved on disk.
	for attempt := 1; attempt <= 2; attempt++ {
		res, err := lib.RestoreOnStartup(context.Background(), RestoreOptions{})
		if err != nil {
			t.Fatalf("RestoreOnStartup attempt %d error: %v", attempt, err)
		}
		if len(res.Restored) != 0 || len(res.AlreadyHealthy) != 0 || len(res.Errors) != 0 {
			t.Fatalf("attempt %d expected standby no-op, got %+v", attempt, res)
		}
		if rawCalls, err := os.ReadFile(filepath.Join(fake.state, "calls.log")); err == nil && len(rawCalls) > 0 {
			t.Fatalf("attempt %d expected zero Python calls for empty resume record, got:\n%s", attempt, string(rawCalls))
		}
		models, exists := ReadResumeLocalModels(fake.state)
		if !exists || len(models) != 0 {
			t.Fatalf("attempt %d expected empty resume-models.json preserved on disk, got (%v, %v)", attempt, models, exists)
		}
	}
}

func TestRestoreOnStartupPreemptedByStopAllWithoutDeadlock(t *testing.T) {
	fake := newFakeTool(t)
	if err := os.WriteFile(filepath.Join(fake.tool.ModuleDirectory, "tool.json"), []byte(`{"version":"0.1.0.dev106"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	modelsDir := filepath.Join(fake.state, "library", "models")
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	writeDiskModelJSON(t, modelsDir, "qwen3_4b_Q4_K_M.json", map[string]any{
		"schema":   "localmodels.library-model/v2",
		"id":       "qwen3-4b:Q4_K_M",
		"state":    "idle",
		"pi_model": testPiModel,
	})
	if err := WriteResumeLocalModels(fake.state, []string{"qwen3-4b:Q4_K_M"}); err != nil {
		t.Fatal(err)
	}

	// Gate the load script so restore is actively loading when StopAll arrives.
	gate := filepath.Join(fake.state, "load-gate")
	if err := os.WriteFile(gate, []byte("hold"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(gate) })
	fake.write("status.json", status(model("qwen3-4b:Q4_K_M", "loading")))
	afterCancel, _ := json.Marshal(status(model("qwen3-4b:Q4_K_M", "idle")))
	fake.script("load", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"progress","model":"qwen3-4b:Q4_K_M","step":"starting"}`)},
			{WaitFile: "load-gate", CancelAware: true, Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":"qwen3-4b:Q4_K_M"}`)},
		},
	})
	fake.script("cancel", fakeScript{
		Lines:         []fakeLine{{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"result","ok":true}`)}},
		StatusAfter:   afterCancel,
		MarkCancelled: true,
	})

	lib := New(Options{
		Tool:         &fake.tool,
		Environment:  map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
	})
	defer lib.Close()

	lib.StartStartupRestore(context.Background(), RestoreOptions{})
	// Wait until the fake load job has started.
	waitFor(t, "startup restore load to start", func() bool {
		entries, err := os.ReadDir(filepath.Join(fake.state, "jobs"))
		return err == nil && len(entries) > 0
	})

	// StopAll must preempt restore immediately without waiting for the gated load,
	// cancel the load, and preserve qwen3-4b:Q4_K_M in resume-models.json.
	stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	go func() {
		time.Sleep(150 * time.Millisecond)
		_ = os.Remove(gate)
	}()
	res, err := lib.StopAll(stopCtx, StopOptions{
		Timeout:         4 * time.Second,
		CancelPollEvery: 20 * time.Millisecond,
		CancelWaitMax:   2 * time.Second,
	})
	if err != nil {
		t.Fatalf("StopAll error: %v", err)
	}
	if !res.OK {
		t.Fatalf("StopAll failed: %+v", res)
	}
	resumeModels, ok := ReadResumeLocalModels(fake.state)
	if !ok || !slices.Equal(resumeModels, []string{"qwen3-4b:Q4_K_M"}) {
		t.Fatalf("expected resume-models.json preserved after preempted restore, got (%v, %v)", resumeModels, ok)
	}
}

func TestRestoreOnStartupLegacyStackPlanNestedModelAndOfflineLockCoordination(t *testing.T) {
	fake := newFakeTool(t)
	modelsDir := filepath.Join(fake.state, "library", "models")
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// Legacy localmodels.stack-plan/v1 stores llm.model.{id,quant}.
	planPath := PlanFile(fake.state)
	planPayload, _ := json.Marshal(map[string]any{
		"schema":  "localmodels.stack-plan/v1",
		"plan_id": "legacy-plan-1",
		"llm": map[string]any{
			"model": map[string]any{
				"id":    "qwen3-4b",
				"quant": "Q4_K_M",
			},
		},
	})
	if err := os.WriteFile(planPath, planPayload, 0o600); err != nil {
		t.Fatal(err)
	}
	writeModelSourceJSON(t, fake.state, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "local",
		"runtime":       "pi",
		"runtime_model": "localmodels/localmodels-agent",
		"gateway_url":   nil,
		"environment":   map[string]string{},
	})
	writeDiskModelJSON(t, modelsDir, "qwen3.json", map[string]any{
		"schema":   "localmodels.library-model/v2",
		"id":       testModel,
		"state":    "idle",
		"pi_model": testPiModel,
	})
	fake.write("status.json", status(model(testModel, "idle")))
	fake.script("load", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(testModel)}},
		StatusAfter: statusJSON(model(testModel, "loaded")),
	})

	if got := readSavedPlanModelID(fake.state); got != testModel {
		t.Fatalf("readSavedPlanModelID(legacy nested) = %q, want %q", got, testModel)
	}

	// Hold daemon-localmodels.lock to simulate an in-flight offline CLI stop
	// and verify RestoreOnStartup waits until the lock is released before reading
	// resume-models.json and loading models.
	unlock, err := AcquireOfflineLifecycleLock(context.Background(), fake.state)
	if err != nil {
		t.Fatalf("AcquireOfflineLifecycleLock: %v", err)
	}
	lib := newLibrary(t, fake, &recorder{}, time.Second)
	done := make(chan RestoreResult, 1)
	go func() {
		res, _ := lib.RestoreOnStartup(context.Background(), RestoreOptions{})
		done <- res
	}()

	select {
	case res := <-done:
		t.Fatalf("RestoreOnStartup finished while daemon-localmodels.lock was held: %+v", res)
	case <-time.After(150 * time.Millisecond):
	}
	unlock()

	select {
	case res := <-done:
		if !slices.Equal(res.Restored, []string{testModel}) {
			t.Fatalf("expected legacy plan model %q restored after lock release, got %+v", testModel, res)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("RestoreOnStartup did not complete after offline lock released")
	}
}

func TestRestoreOnStartupRespectsProbingUnloadingAndAuthoritativeRefreshOnFastPathMiss(t *testing.T) {
	// 1. Active concurrency probe -> AlreadyHealthy without unload/load.
	t.Run("active_probe_treated_as_healthy", func(t *testing.T) {
		fake := newFakeTool(t)
		modelsDir := filepath.Join(fake.state, "library", "models")
		if err := os.MkdirAll(modelsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		writeDiskModelJSON(t, modelsDir, "qwen3.json", map[string]any{
			"schema":   "localmodels.library-model/v2",
			"id":       testModel,
			"state":    "loaded",
			"pi_model": testPiModel,
		})
		if err := WriteResumeLocalModels(fake.state, []string{testModel}); err != nil {
			t.Fatal(err)
		}
		lib := newLibrary(t, fake, &recorder{}, time.Second)
		lib.mu.Lock()
		lib.probes[testModel] = &activeProbe{cancel: func() {}}
		lib.mu.Unlock()
		defer func() {
			lib.mu.Lock()
			delete(lib.probes, testModel)
			lib.mu.Unlock()
		}()

		res, err := lib.RestoreOnStartup(context.Background(), RestoreOptions{})
		if err != nil {
			t.Fatalf("RestoreOnStartup error: %v", err)
		}
		if !slices.Equal(res.AlreadyHealthy, []string{testModel}) || len(res.Restored) != 0 || len(res.Errors) != 0 {
			t.Fatalf("expected probing model kept as AlreadyHealthy, got %+v", res)
		}
		if rawCalls, err := os.ReadFile(filepath.Join(fake.state, "calls.log")); err == nil && len(rawCalls) > 0 {
			t.Fatalf("expected zero Python calls while probe active, got:\n%s", string(rawCalls))
		}
	})

	// 2. Active owner unload -> Skipped without unload/load.
	t.Run("active_unload_skipped", func(t *testing.T) {
		fake := newFakeTool(t)
		modelsDir := filepath.Join(fake.state, "library", "models")
		if err := os.MkdirAll(modelsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		writeDiskModelJSON(t, modelsDir, "qwen3.json", map[string]any{
			"schema":   "localmodels.library-model/v2",
			"id":       testModel,
			"state":    "loaded",
			"pi_model": testPiModel,
		})
		if err := WriteResumeLocalModels(fake.state, []string{testModel}); err != nil {
			t.Fatal(err)
		}
		lib := newLibrary(t, fake, &recorder{}, time.Second)
		lib.mu.Lock()
		lib.unloading[testModel] = struct{}{}
		lib.mu.Unlock()
		defer func() {
			lib.mu.Lock()
			delete(lib.unloading, testModel)
			lib.mu.Unlock()
		}()

		res, err := lib.RestoreOnStartup(context.Background(), RestoreOptions{})
		if err != nil {
			t.Fatalf("RestoreOnStartup error: %v", err)
		}
		if !slices.Equal(res.Skipped, []string{testModel}) || len(res.Restored) != 0 || len(res.AlreadyHealthy) != 0 {
			t.Fatalf("expected unloading model skipped, got %+v", res)
		}
		if rawCalls, err := os.ReadFile(filepath.Join(fake.state, "calls.log")); err == nil && len(rawCalls) > 0 {
			t.Fatalf("expected zero Python calls while unloading, got:\n%s", string(rawCalls))
		}
	})

	// 3. Disk-loaded model misses tryDiskLoadedFastPath (e.g. missing DirectPiModelSpec),
	//    authoritative Refresh reports loaded -> kept as AlreadyHealthy without unload/load.
	t.Run("fast_path_miss_healthy_on_refresh_never_unloads", func(t *testing.T) {
		fake := newFakeTool(t)
		modelsDir := filepath.Join(fake.state, "library", "models")
		if err := os.MkdirAll(modelsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		// No plan.endpoint / deploy_dir -> tryDiskLoadedFastPath returns false.
		writeDiskModelJSON(t, modelsDir, "qwen3.json", map[string]any{
			"schema":   "localmodels.library-model/v2",
			"id":       testModel,
			"state":    "loaded",
			"pi_model": testPiModel,
		})
		if err := WriteResumeLocalModels(fake.state, []string{testModel}); err != nil {
			t.Fatal(err)
		}
		fake.write("status.json", status(model(testModel, "loaded")))

		lib := newLibrary(t, fake, &recorder{}, time.Second)
		res, err := lib.RestoreOnStartup(context.Background(), RestoreOptions{})
		if err != nil {
			t.Fatalf("RestoreOnStartup error: %v", err)
		}
		if !slices.Equal(res.AlreadyHealthy, []string{testModel}) || len(res.Restored) != 0 || len(res.Errors) != 0 {
			t.Fatalf("expected warm model kept as AlreadyHealthy after Refresh, got %+v", res)
		}
		rawCalls, _ := os.ReadFile(filepath.Join(fake.state, "calls.log"))
		for _, line := range strings.Split(strings.TrimSpace(string(rawCalls)), "\n") {
			if strings.HasPrefix(line, "unload ") || strings.HasPrefix(line, "load ") {
				t.Fatalf("expected zero unload/load calls when Refresh confirms loaded, got:\n%s", string(rawCalls))
			}
		}
	})

	// 4. Disk-loaded model whose engine died -> Refresh confirms HEALTH_CHECK_FAILED,
	//    EnsureLoadedByID / needsUnloadBeforeLoad unloads and reloads cleanly.
	t.Run("fast_path_miss_confirmed_dead_reloads_via_ensure", func(t *testing.T) {
		fake := newFakeTool(t)
		modelsDir := filepath.Join(fake.state, "library", "models")
		if err := os.MkdirAll(modelsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		writeDiskModelJSON(t, modelsDir, "qwen3.json", map[string]any{
			"schema":   "localmodels.library-model/v2",
			"id":       testModel,
			"state":    "loaded",
			"pi_model": testPiModel,
		})
		if err := WriteResumeLocalModels(fake.state, []string{testModel}); err != nil {
			t.Fatal(err)
		}
		deadModel := model(testModel, "failed")
		deadModel["error"] = map[string]any{
			"code":   "HEALTH_CHECK_FAILED",
			"detail": "engine exited",
		}
		fake.write("status.json", status(deadModel))
		fake.script("unload", fakeScript{
			Lines:       []fakeLine{{Line: resultLine(testModel)}},
			StatusAfter: statusJSON(model(testModel, "idle")),
		})
		fake.script("load", fakeScript{
			Lines:       []fakeLine{{Line: resultLine(testModel)}},
			StatusAfter: statusJSON(model(testModel, "loaded")),
		})

		lib := newLibrary(t, fake, &recorder{}, time.Second)
		res, err := lib.RestoreOnStartup(context.Background(), RestoreOptions{})
		if err != nil {
			t.Fatalf("RestoreOnStartup error: %v", err)
		}
		if !slices.Equal(res.Restored, []string{testModel}) || len(res.Errors) != 0 {
			t.Fatalf("expected confirmed dead model reloaded, got %+v", res)
		}
		rawCalls, _ := os.ReadFile(filepath.Join(fake.state, "calls.log"))
		var sawUnload, sawLoad bool
		for _, line := range strings.Split(strings.TrimSpace(string(rawCalls)), "\n") {
			if strings.HasPrefix(line, "unload ") {
				sawUnload = true
			}
			if strings.HasPrefix(line, "load ") {
				sawLoad = true
			}
		}
		if !sawUnload || !sawLoad {
			t.Fatalf("expected unload then load for confirmed dead engine, got:\n%s", string(rawCalls))
		}
	})
}

func TestRestoreOnStartupMigratesLegacyLocalRuntimeModelAfterReconcileOnStartup(t *testing.T) {
	fake := newFakeTool(t)
	modelsDir := filepath.Join(fake.state, "library", "models")
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	deployDir := filepath.Join(fake.tool.BaseDirectory, "deploy-qwen")
	if err := os.MkdirAll(deployDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(deployDir, "api-key"), []byte("local-key-migrate\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer engine.Close()

	// Legacy model-source.json from an older release with gateway_url +
	// runtime_model "localmodels/localmodels-agent".
	writeModelSourceJSON(t, fake.state, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "local",
		"runtime":       "pi",
		"runtime_model": "localmodels/localmodels-agent",
		"gateway_url":   "http://127.0.0.1:18480",
		"environment":   map[string]string{},
	})
	planPayload, _ := json.Marshal(map[string]any{
		"schema":  "localmodels.stack-plan/v1",
		"plan_id": "legacy-plan-migrate",
		"llm": map[string]any{
			"model": map[string]any{"id": "qwen3-4b", "quant": "Q4_K_M"},
		},
	})
	if err := os.WriteFile(PlanFile(fake.state), planPayload, 0o600); err != nil {
		t.Fatal(err)
	}
	writeDiskModelJSON(t, modelsDir, "qwen3.json", map[string]any{
		"schema":   "localmodels.library-model/v2",
		"id":       testModel,
		"state":    "loaded",
		"pi_model": testPiModel,
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": engine.URL + "/v1", "model": "Qwen3-4B"},
			"service":  map[string]any{"deploy_dir": deployDir},
		},
	})
	loadedRow := model(testModel, "loaded")
	loadedRow["pi_model"] = testPiModel
	loadedRow["endpoint"] = map[string]any{"base_url": engine.URL + "/v1", "model": "Qwen3-4B"}
	loadedRow["service"] = map[string]any{"deploy_dir": deployDir}
	fake.write("status.json", status(loadedRow))

	wantPiModel := NormalizeLocalPiModel(testPiModel)
	lib := newLibrary(t, fake, &recorder{}, time.Second)
	ms := NewModelSource(ModelSourceOptions{
		StateDirectory: fake.state,
		Tool:           &fake.tool,
		Library:        lib,
		Environment:    map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		JobDirectory:   filepath.Join(t.TempDir(), "jobs"),
		OnApplied: func(context.Context) map[string][]RuntimeModelOption {
			return map[string][]RuntimeModelOption{
				"pi": {{ID: wantPiModel, IsDefault: true}},
			}
		},
	})
	defer ms.Close()

	// Matches cmd/linger-computer-daemon/main.go startup order:
	// ReconcileOnStartup runs before StartStartupRestore and clears NeedsCleanup
	// while keeping legacy runtime_model "localmodels/localmodels-agent".
	ms.ReconcileOnStartup(context.Background())
	preOverlay := ReadOverlay(fake.state)
	if preOverlay == nil || preOverlay.NeedsCleanup || preOverlay.RuntimeModel != "localmodels/localmodels-agent" {
		t.Fatalf("unexpected pre-restore overlay after ReconcileOnStartup: %+v", preOverlay)
	}

	res, err := lib.RestoreOnStartup(context.Background(), RestoreOptions{ModelSource: ms})
	if err != nil {
		t.Fatalf("RestoreOnStartup error: %v", err)
	}
	if !slices.Equal(res.AlreadyHealthy, []string{testModel}) {
		t.Fatalf("expected %q AlreadyHealthy, got %+v", testModel, res)
	}

	postOverlay := ReadOverlay(fake.state)
	if postOverlay == nil || postOverlay.RuntimeModel != wantPiModel {
		t.Fatalf("expected legacy runtime_model migrated to %q, got overlay=%+v", wantPiModel, postOverlay)
	}
	st, err := ms.Status(context.Background())
	if err != nil {
		t.Fatalf("ModelSource.Status error: %v", err)
	}
	if st.Mode != "local" || st.RuntimeModel != wantPiModel {
		t.Fatalf("ModelSource.Status = (%q, %q), want (local, %q)", st.Mode, st.RuntimeModel, wantPiModel)
	}
}

func TestRestoreOnStartupStaysStandbyAfterManualAndIdleUnload(t *testing.T) {
	runScenario := func(t *testing.T, triggerUnload func(lib *Library)) {
		t.Helper()
		fake := newFakeTool(t)
		modelsDir := filepath.Join(fake.state, "library", "models")
		if err := os.MkdirAll(modelsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		writeModelSourceJSON(t, fake.state, map[string]any{
			"schema":        modelSourceSchema,
			"mode":          "local",
			"runtime":       "pi",
			"runtime_model": NormalizeLocalPiModel(testPiModel),
			"gateway_url":   nil,
			"environment":   map[string]string{},
		})
		writeDiskModelJSON(t, modelsDir, "qwen3.json", map[string]any{
			"schema":   "localmodels.library-model/v2",
			"id":       testModel,
			"state":    "idle",
			"pi_model": testPiModel,
		})
		fake.write("status.json", status(model(testModel, "loaded")))
		fake.script("unload", fakeScript{
			Lines:       []fakeLine{{Line: resultLine(testModel)}},
			StatusAfter: statusJSON(model(testModel, "idle")),
		})

		lib := newLibrary(t, fake, &recorder{}, time.Second)
		lib.Refresh(context.Background())
		triggerUnload(lib)

		models, exists := ReadResumeLocalModels(fake.state)
		if !exists || len(models) != 0 {
			t.Fatalf("expected empty resume-models.json after unload, got (%v, %v)", models, exists)
		}

		// Simulate a subsequent Daemon restart calling RestoreOnStartup.
		lib2 := newLibrary(t, fake, &recorder{}, time.Second)
		res, err := lib2.RestoreOnStartup(context.Background(), RestoreOptions{})
		if err != nil {
			t.Fatalf("RestoreOnStartup after unload error: %v", err)
		}
		if len(res.Restored) != 0 || len(res.AlreadyHealthy) != 0 || len(res.Errors) != 0 {
			t.Fatalf("expected unloaded model to stay Standby on restart, got %+v", res)
		}
	}

	t.Run("manual_action_unload", func(t *testing.T) {
		runScenario(t, func(lib *Library) {
			if refusal, answered := lib.Act(context.Background(), Action{Name: ActionUnload, Model: testModel}, time.Now().Add(10*time.Second)); !answered || refusal != nil {
				t.Fatalf("ActionUnload = (answered=%v, refusal=%+v)", answered, refusal)
			}
		})
	})

	t.Run("idle_vram_sweeper_unload", func(t *testing.T) {
		runScenario(t, func(lib *Library) {
			lib.mu.Lock()
			lib.idleUnloadTTL = 30 * time.Minute
			lib.activity[testModel] = &modelActivity{lastUsedAt: lib.now().Add(-31 * time.Minute)}
			lib.mu.Unlock()
			lib.sweepIdleModels()
		})
	})

	t.Run("unload_preserves_non_empty_pending_resume_list_and_load_clears_standby", func(t *testing.T) {
		fake := newFakeTool(t)
		fake.write("status.json", status(model(testModel, "loaded")))
		fake.script("unload", fakeScript{
			Lines:       []fakeLine{{Line: resultLine(testModel)}},
			StatusAfter: statusJSON(model(testModel, "idle")),
		})
		fake.script("load", fakeScript{
			Lines:       []fakeLine{{Line: resultLine(testModel)}},
			StatusAfter: statusJSON(model(testModel, "loaded")),
		})
		if err := WriteResumeLocalModels(fake.state, []string{"other-model:Q4_K_M"}); err != nil {
			t.Fatal(err)
		}

		lib := newLibrary(t, fake, &recorder{}, time.Second)
		lib.Refresh(context.Background())
		if refusal, answered := lib.Act(context.Background(), Action{Name: ActionUnload, Model: testModel}, time.Now().Add(10*time.Second)); !answered || refusal != nil {
			t.Fatalf("ActionUnload = (answered=%v, refusal=%+v)", answered, refusal)
		}
		// Unload finishing while a non-empty pending list exists must preserve it.
		pending, exists := ReadResumeLocalModels(fake.state)
		if !exists || !slices.Equal(pending, []string{"other-model:Q4_K_M"}) {
			t.Fatalf("expected non-empty resume-models.json preserved, got (%v, %v)", pending, exists)
		}

		// Once in Standby (`[]`), a subsequent successful load clears the stale `[]`.
		if err := WriteResumeLocalModels(fake.state, []string{}); err != nil {
			t.Fatal(err)
		}
		if err := lib.EnsureLoadedByID(context.Background(), testModel); err != nil {
			t.Fatalf("EnsureLoadedByID error: %v", err)
		}
		if models, exists := ReadResumeLocalModels(fake.state); exists {
			t.Fatalf("expected stale empty resume-models.json cleared after load, got (%v, %v)", models, exists)
		}
	})
}

func TestRestoreOnStartupSkipsLegacySourceApplyWhenOwnerSwitchedDuringLoad(t *testing.T) {
	fake := newFakeTool(t)
	modelsDir := filepath.Join(fake.state, "library", "models")
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	writeModelSourceJSON(t, fake.state, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "local",
		"runtime":       "pi",
		"runtime_model": "localmodels/localmodels-agent",
		"gateway_url":   nil,
		"environment":   map[string]string{},
	})
	planPayload, _ := json.Marshal(map[string]any{
		"schema":  "localmodels.stack-plan/v1",
		"plan_id": "legacy-switch-race",
		"llm": map[string]any{
			"model": map[string]any{"id": "qwen3-4b", "quant": "Q4_K_M"},
		},
	})
	if err := os.WriteFile(PlanFile(fake.state), planPayload, 0o600); err != nil {
		t.Fatal(err)
	}
	writeDiskModelJSON(t, modelsDir, "qwen3.json", map[string]any{
		"schema":   "localmodels.library-model/v2",
		"id":       testModel,
		"state":    "idle",
		"pi_model": testPiModel,
	})
	gate := filepath.Join(fake.state, "switch-load-gate")
	if err := os.WriteFile(gate, []byte("hold"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(gate) })
	fake.write("status.json", status(model(testModel, "idle")))
	fake.script("load", fakeScript{
		Lines: []fakeLine{
			{Line: json.RawMessage(`{"schema":"localmodels.library-event/v1","event":"progress","model":"qwen3-4b:Q4_K_M","step":"starting"}`)},
			{WaitFile: "switch-load-gate", Line: resultLine(testModel)},
		},
		StatusAfter: statusJSON(model(testModel, "loaded")),
	})

	lib := newLibrary(t, fake, &recorder{}, time.Second)
	ms := NewModelSource(ModelSourceOptions{
		StateDirectory: fake.state,
		Tool:           &fake.tool,
		Library:        lib,
		Environment:    map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		JobDirectory:   filepath.Join(t.TempDir(), "jobs"),
	})
	defer ms.Close()

	done := make(chan RestoreResult, 1)
	go func() {
		res, _ := lib.RestoreOnStartup(context.Background(), RestoreOptions{ModelSource: ms})
		done <- res
	}()

	waitFor(t, "startup restore load to start", func() bool {
		entries, err := os.ReadDir(filepath.Join(fake.state, "jobs"))
		return err == nil && len(entries) > 0
	})

	// Owner switches to subscription in Settings while the model is loading.
	writeModelSourceJSON(t, fake.state, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "subscription",
		"runtime":       "claude",
		"runtime_model": "",
		"gateway_url":   nil,
		"environment":   map[string]string{},
	})
	if err := os.Remove(gate); err != nil {
		t.Fatal(err)
	}

	select {
	case res := <-done:
		if !slices.Equal(res.Restored, []string{testModel}) {
			t.Fatalf("expected %q restored, got %+v", testModel, res)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("RestoreOnStartup did not complete")
	}

	postOverlay := ReadOverlay(fake.state)
	if postOverlay == nil || postOverlay.Mode != "subscription" || postOverlay.Runtime != "claude" {
		t.Fatalf("RestoreOnStartup reverted owner source switch: overlay=%+v", postOverlay)
	}
}
