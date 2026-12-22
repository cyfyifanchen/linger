package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func maintenanceLibrary(t *testing.T, capability string, row map[string]any) (*fakeTool, *Library, *recorder, func(time.Duration)) {
	t.Helper()
	return maintenanceLibraryAt(t, capability, row, newFakeInferenceServer(t).URL)
}

func maintenanceLibraryAt(t *testing.T, capability string, row map[string]any, origin string) (*fakeTool, *Library, *recorder, func(time.Duration)) {
	t.Helper()
	fake := newFakeTool(t)
	manifest := fmt.Sprintf(`{"capabilities":{"engineUpgrade":%q}}`, capability)
	if err := os.WriteFile(filepath.Join(fake.tool.ModuleDirectory, "tool.json"), []byte(manifest), 0o600); err != nil {
		t.Fatal(err)
	}
	withFakeEndpoint(row, origin, testModel)
	if row["state"] == "loaded" {
		writeIdleRuntimeIndex(t, fake, origin, nil)
	}
	fake.write("status.json", status(row))
	record := &recorder{}
	var offset atomic.Int64
	start := time.Now()
	lib := New(Options{
		Tool: &fake.tool, Environment: map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		JobDirectory: t.TempDir(), Publish: record.publish, RuntimeChanged: record.runtimeChanged,
		Now: func() time.Time { return start.Add(time.Duration(offset.Load())) },
	})
	t.Cleanup(lib.Close)
	if snap := lib.Refresh(t.Context()); !snap.Available || len(snap.Models) != 1 {
		t.Fatalf("missing test status %+v", snap)
	}
	return fake, lib, record, func(d time.Duration) { offset.Add(int64(d)) }
}

func upgrades(fake *fakeTool) []string {
	var calls []string
	for _, call := range recordedCalls(fake) {
		if strings.HasPrefix(call, "upgrade ") {
			command, _, _ := strings.Cut(call, "|")
			calls = append(calls, command)
		}
	}
	return calls
}

func TestIdleEngineSwitch(t *testing.T) {
	for _, version := range []string{"1.0", "1.1"} {
		t.Run(version, func(t *testing.T) {
			row := modelWithEngineUpdate(testModel, "loaded", true, "")
			targetVersion := testEngineVersion
			if version == "1.1" {
				row["engine_update"].(map[string]any)["staged_ready"] = true
			} else {
				// Legacy Windows kits must defer upgrades of a live PolyStrata environment.
				targetVersion = "b13171"
				row["engine"] = "llama.cpp"
				row["concurrency"] = 1
				row["engine_label"] = "llama.cpp b12757"
				row["installed_engine"] = map[string]any{"family": "llama.cpp", "version": "b12757"}
				row["target_engine"] = map[string]any{"family": "llama.cpp", "version": targetVersion}
				update := row["engine_update"].(map[string]any)
				update["download_bytes"], update["disk_delta_bytes"] = 0, 0
			}
			fake, lib, record, advance := maintenanceLibrary(t, version, row)
			ctx := t.Context()
			if lib.engines.cooldown != 5*time.Minute {
				t.Fatalf("unexpected default cooldown %v", lib.engines.cooldown)
			}
			if version == "1.0" {
				lib.setStagedEngine(testModel, targetVersion)
			}
			after := model(testModel, "loaded")
			after["endpoint"] = row["endpoint"]
			after["engine_label"] = "New engine"
			after["engine_update"] = map[string]any{"available": false, "installed_version": targetVersion}
			script := successfulEngineUpgrade()
			script.StatusAfter = mustJSONBytes(t, status(after))
			fake.script("upgrade", script)
			before := record.changes()
			lib.sweepIdleEngines(ctx, ctx, nil)
			advance(4 * time.Minute)
			lib.sweepIdleEngines(ctx, ctx, nil)
			release := lib.AcquireUse(testPiModel)
			advance(time.Hour)
			lib.sweepIdleEngines(ctx, ctx, nil)
			release()
			advance(5*time.Minute - time.Second)
			lib.sweepIdleEngines(ctx, ctx, nil)
			if len(upgrades(fake)) != 0 || record.changes() != before {
				t.Fatalf("switched before the full post-lease cooldown: %v", recordedCalls(fake))
			}
			advance(time.Second)
			lib.mu.Lock()
			turn := lib.engineTurnLocked(testModel).turn
			turn <- struct{}{}
			lib.mu.Unlock()
			done := make(chan struct{})
			go func() {
				defer close(done)
				lib.sweepIdleEngines(ctx, ctx, nil)
			}()
			select {
			case <-done:
			case <-time.After(time.Second):
				<-turn
				t.Fatal("idle switch blocked behind a load")
			}
			<-turn
			if len(upgrades(fake)) != 0 {
				t.Fatal("interrupted a load")
			}
			lib.mu.Lock()
			lib.jobs["another"] = &job{}
			lib.mu.Unlock()
			lib.sweepIdleEngines(ctx, ctx, nil)
			lib.mu.Lock()
			delete(lib.jobs, "another")
			lib.mu.Unlock()
			if len(upgrades(fake)) != 0 {
				t.Fatal("interrupted another job")
			}
			lib.sweepIdleEngines(ctx, ctx, nil)
			calls := upgrades(fake)
			expected := "upgrade --model " + testModel
			if version == "1.1" {
				expected += " --apply-staged"
			}
			expected += " --base-dir " + fake.tool.BaseDirectory + " --jsonl"
			if len(calls) != 1 || calls[0] != expected {
				t.Fatalf("expected one in-place switch %q, got %v", expected, recordedCalls(fake))
			}
			got := modelState(*lib.Snapshot(), testModel)
			if got == nil || got.State != "loaded" || got.EngineUpdate.InstalledVersion != targetVersion || record.changes() <= before ||
				len(lib.stagedEngines()) != 0 || lib.ActiveJobCount() != 0 {
				t.Fatalf("bad post-switch snapshot %+v, runtime changes %d", got, record.changes())
			}
		})
	}
}

func TestIdleEngineRollbackIsSuppressedAcrossRestarts(t *testing.T) {
	row := modelWithEngineUpdate(testModel, "loaded", true, "")
	update := row["engine_update"].(map[string]any)
	update["download_bytes"], update["disk_delta_bytes"] = 0, 0
	fake, lib, record, advance := maintenanceLibrary(t, "1.1", row)
	target := engineTarget{testModel, testEngineVersion}
	lib.setStagedEngine(testModel, target.version)
	fake.script("upgrade", fakeScript{Exit: 1, Lines: []fakeLine{
		{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","status":"rolled_back","rollback_ok":true,"ok":false}`)},
		{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":false}`)},
	}})
	lib.sweepIdleEngines(t.Context(), t.Context(), nil)
	advance(backgroundEngineSwitchCooldown)
	lib.sweepIdleEngines(t.Context(), t.Context(), nil)
	checkPrivateState(t, filepath.Join(fake.state, "engine-upgrade-rejected.json"))
	lib.waitForSnapshotDelivery(t.Context())
	got := modelState(record.last(), testModel)
	if got == nil || got.State != "loaded" || got.Error != nil || got.EngineUpdate.Error != nil || got.EngineUpdate.UpgradeState != "" ||
		!lib.engineUpgradeBlocked(target) || len(lib.stagedEngines()) != 0 {
		t.Fatalf("rollback did not preserve a healthy loaded model %+v", got)
	}
	advance(365 * 24 * time.Hour)
	lib.sweepIdleEngines(t.Context(), t.Context(), nil)
	lib.Close()
	restarted := newLibrary(t, fake, &recorder{}, time.Millisecond)
	restarted.Refresh(t.Context())
	if !restarted.engineUpgradeBlocked(target) || restarted.engineUpgradeBlocked(engineTarget{testModel, "next"}) ||
		restarted.engineUpgradeBlocked(engineTarget{"other", target.version}) || len(upgrades(fake)) != 1 {
		t.Fatalf("rollback policy crossed target boundaries or retried %v", recordedCalls(fake))
	}
	fake.write("status.json", status(modelWithEngineUpdate(testModel, "idle", true, "")))
	restarted.Refresh(t.Context())
	restarted.applyStagedBeforeLoad(t.Context(), testModel)
	if len(upgrades(fake)) != 1 {
		t.Fatal("startup retried a failed target")
	}
	script := successfulEngineUpgrade()
	script.StatusAfter = mustJSONBytes(t, status(model(testModel, "idle")))
	fake.script("upgrade", script)
	refusal, answered := restarted.Act(t.Context(), Action{Name: ActionUpgradeEngine, Model: testModel}, soon())
	if !answered || refusal != nil {
		t.Fatalf("manual retry refused %+v", refusal)
	}
	waitFor(t, "manual success clears rejection", func() bool {
		return len(upgrades(fake)) == 2 && !restarted.engineUpgradeBlocked(target) && modelState(*restarted.Snapshot(), testModel).EngineUpdate == nil
	})
}

func TestBackgroundEngineStageRetryBudget(t *testing.T) {
	fake, lib, _, advance := maintenanceLibrary(t, "1.0", modelWithEngineUpdate(testModel, "idle", true, ""))
	fake.script("upgrade-stage", fakeScript{Exit: 1, Lines: []fakeLine{
		{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"error","code":"DOWNLOAD_FAILED"}`)},
	}})
	stage := func(want prefetchStageStatus) {
		t.Helper()
		if outcome := lib.stageEngineUpgradeBackground(t.Context(), testModel, "linux", nil); outcome.status != want {
			t.Fatalf("stage = %+v, want %s", outcome, want)
		}
	}
	for _, delay := range []time.Duration{15 * time.Minute, time.Hour} {
		stage(prefetchStageFailed)
		advance(delay - time.Second)
		stage(prefetchStageSkipped)
		advance(time.Second)
	}
	stage(prefetchStageFailed)
	advance(365 * 24 * time.Hour)
	stage(prefetchStageSkipped)
	if len(upgrades(fake)) != 3 || len(lib.stagedEngines()) != 0 {
		t.Fatalf("bad retry count or receipt: %v", recordedCalls(fake))
	}
}

func TestBackgroundEngineStageAndSweepLifecycle(t *testing.T) {
	row := modelWithEngineUpdate(testModel, "loaded", true, "")
	fake, lib, _, advance := maintenanceLibrary(t, "1.1", row)
	lib.idleSweepInterval = 20 * time.Millisecond
	lib.engines.cooldown = 30 * time.Millisecond
	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle: lib.ToolHandle(), Library: lib, DisableAutoCheck: true, DisableAutoUpdate: true,
	})
	fake.script("upgrade-stage", fakeScript{Lines: []fakeLine{
		{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","ok":true}`)},
		{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true}`)},
	}})
	script := successfulEngineUpgrade()
	script.StatusAfter = mustJSONBytes(t, status(model(testModel, "loaded")))
	fake.script("upgrade", script)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	updater.Start(ctx)
	waitFor(t, "engine staging", func() bool { return len(lib.stagedEngines()) > 0 })
	advance(time.Second)
	waitFor(t, "staging and idle switch", func() bool {
		return len(upgrades(fake)) == 2 && len(lib.stagedEngines()) == 0 && lib.ActiveJobCount() == 0 && modelState(*lib.Snapshot(), testModel).EngineUpdate == nil
	})
	cancel()
	updater.Close()
	calls := upgrades(fake)
	if len(calls) != 2 || !strings.Contains(calls[0], "--stage-only") || !strings.Contains(calls[1], "--apply-staged") {
		t.Fatalf("background upgrades %v", calls)
	}
}

func TestBackgroundEngineTargetChanges(t *testing.T) {
	row := modelWithEngineUpdate(testModel, "loaded", true, "")
	row["engine_update"].(map[string]any)["staged_ready"] = true
	fake, lib, _, advance := maintenanceLibrary(t, "1.1", row)
	lib.setStagedEngine(testModel, testEngineVersion)
	advance(time.Hour)
	row["target_engine"].(map[string]any)["version"] = "next"
	fake.write("status.json", status(row))
	lib.Refresh(t.Context())
	lib.sweepIdleEngines(t.Context(), t.Context(), nil)
	if len(upgrades(fake)) != 0 || len(lib.stagedEngines()) != 0 {
		t.Fatal("a new target inherited the previous receipt or cooldown")
	}
	advance(backgroundEngineSwitchCooldown)
	fake.script("upgrade", fakeScript{Exit: 1, Lines: []fakeLine{
		{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"error","code":"ENGINE_VERIFY_FAILED"}`)},
	}})
	lib.sweepIdleEngines(t.Context(), t.Context(), nil)
	if len(upgrades(fake)) != 1 || !lib.engineUpgradeBlocked(engineTarget{testModel, "next"}) {
		t.Fatal("verification failure did not stop retries immediately")
	}
	lib.setStagedEngine(testModel, "next")
	fake.write("status.json", status())
	lib.Refresh(t.Context())
	lib.sweepIdleEngines(t.Context(), t.Context(), nil)
	if len(lib.stagedEngines()) != 0 {
		t.Fatal("removed model retained a staging receipt")
	}
}

func TestBackgroundEngineSwitchFencesLeasesDuringRestart(t *testing.T) {
	row := modelWithEngineUpdate(testModel, "loaded", true, "")
	row["engine_update"].(map[string]any)["staged_ready"] = true
	fake, lib, _, advance := maintenanceLibrary(t, "1.1", row)
	fake.write("switch-gate", true)
	statusGate := filepath.Join(fake.state, "status-wait")
	defer func() { _ = os.Remove(statusGate) }()
	gate := filepath.Join(fake.state, "switch-gate")
	defer func() { _ = os.Remove(gate) }()
	script := successfulEngineUpgrade()
	script.Lines[0].WaitFile = "switch-gate"
	after := model(testModel, "loaded")
	after["endpoint"] = row["endpoint"]
	after["engine_update"] = map[string]any{"available": false, "installed_version": testEngineVersion}
	script.StatusAfter = mustJSONBytes(t, status(after))
	fake.script("upgrade", script)
	advance(backgroundEngineSwitchCooldown)
	done := make(chan struct{})
	go func() {
		defer close(done)
		lib.sweepIdleEngines(t.Context(), t.Context(), nil)
	}()
	waitFor(t, "switch to start", func() bool { return len(upgrades(fake)) == 1 })
	for _, selector := range []string{testPiModel, ""} {
		if release := lib.AcquireUse(selector); release != nil {
			release()
			t.Fatalf("granted %q a lease on the dying engine", selector)
		}
		if lib.IsLoadedHealthy(t.Context(), selector) {
			t.Fatalf("reported %q ready mid-swap", selector)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
		err := lib.EnsureLoaded(ctx, selector)
		cancel()
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("wait for %q was not cancellable: %v", selector, err)
		}
	}
	refreshDone := make(chan bool, 1)
	other := model("second:Q4", "idle")
	fake.write("status.json", status(row, other))
	go func() {
		snap := lib.Refresh(t.Context())
		refreshDone <- modelState(snap, "second:Q4") != nil && lib.Snapshot() != nil
	}()
	select {
	case ok := <-refreshDone:
		if !ok {
			t.Fatal("other model disappeared during swap")
		}
	case <-time.After(4 * time.Second):
		t.Fatal("global refresh blocked by another model's swap")
	}
	fake.write("status-wait", true)
	loaded := make(chan error, 1)
	go func() { loaded <- lib.EnsureLoadedByID(t.Context(), testModel) }()
	select {
	case err := <-loaded:
		t.Fatalf("turn entered a restarting engine: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	if err := os.Remove(gate); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "post-switch status read", func() bool {
		_, err := os.Stat(filepath.Join(fake.state, "status-entered"))
		return err == nil
	})
	second := make(chan error, 1)
	go func() { second <- lib.EnsureLoaded(t.Context(), testPiModel) }()
	select {
	case err := <-second:
		t.Fatalf("turn used the old descriptor before status publication: %v", err)
	case <-time.After(150 * time.Millisecond):
	}
	// A second status request can finish while the post-swap request is
	// still in flight. Its newer catalog must survive the older response.
	if !lib.refreshMu.TryLock() {
		t.Fatal("post-switch status call held the global refresh lock")
	}
	ready := make(map[engineTarget]bool)
	newer, specs, err := mapStatusWithStaging(mustJSONBytes(t, status(after, other)), lib.now(), ready)
	if err != nil {
		lib.refreshMu.Unlock()
		t.Fatal(err)
	}
	lib.engines.pendingReady = ready
	_, gen := lib.stopState()
	lib.finishRefreshLocked(t.Context(), lib.currentTool(), newer, specs, gen, true, nil, nil)
	lib.refreshMu.Unlock()
	if err := os.Remove(statusGate); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("switch failed to release the turn")
	}
	if err := <-loaded; err != nil {
		t.Fatalf("load after switch failed: %v", err)
	}
	if err := <-second; err != nil {
		t.Fatalf("load during status refresh failed: %v", err)
	}
	if modelState(*lib.Snapshot(), "second:Q4") == nil {
		t.Fatal("late post-switch status replaced the newer catalog")
	}
	if got := modelState(*lib.Snapshot(), testModel); got == nil || got.EngineUpdate == nil || got.EngineUpdate.InstalledVersion != testEngineVersion {
		t.Fatalf("stale descriptor after restart: %+v", got)
	}
	for _, selector := range []string{testPiModel, ""} {
		release := lib.AcquireUse(selector)
		if release == nil {
			t.Fatalf("refused %q after publication", selector)
		}
		release()
	}
	if strings.Contains(strings.Join(recordedCalls(fake), "\n"), "load "+testModel) {
		t.Fatal("incoming turn triggered a duplicate load")
	}
}

func TestIdleEngineRequiresExactZeroBytes(t *testing.T) {
	row := modelWithEngineUpdate(testModel, "loaded", true, "")
	update := row["engine_update"].(map[string]any)
	update["download_bytes"], update["disk_delta_bytes"] = -1, 0
	fake, lib, _, advance := maintenanceLibrary(t, "1.0", row)
	advance(backgroundEngineSwitchCooldown)
	lib.sweepIdleEngines(t.Context(), t.Context(), nil)
	update["download_bytes"], update["disk_delta_bytes"] = 0, 0.5
	fake.write("status.json", status(row))
	lib.Refresh(t.Context())
	advance(backgroundEngineSwitchCooldown)
	lib.sweepIdleEngines(t.Context(), t.Context(), nil)
	if len(upgrades(fake)) != 0 {
		t.Fatal("invalid cost counters authorized a legacy engine download")
	}
}

func TestLegacyPrunedStageDoesNotDownloadOnIdle(t *testing.T) {
	for _, cost := range []string{"download_bytes", "disk_delta_bytes"} {
		t.Run(cost, func(t *testing.T) {
			row := modelWithEngineUpdate(testModel, "loaded", true, "")
			update := row["engine_update"].(map[string]any)
			update["download_bytes"], update["disk_delta_bytes"] = 0, 0
			fake, lib, _, advance := maintenanceLibrary(t, "1.0", row)
			lib.setStagedEngine(testModel, testEngineVersion)
			advance(backgroundEngineSwitchCooldown)
			// A prune between publication and the sweep leaves both caches stale.
			update[cost] = 120000000
			fake.write("status.json", status(row))
			lib.sweepIdleEngines(t.Context(), t.Context(), nil)
			if len(upgrades(fake)) != 0 || len(lib.stagedEngines()) != 0 {
				t.Fatalf("pruned stage was trusted: %v", recordedCalls(fake))
			}
			lib.Refresh(t.Context())
			fake.script("upgrade-stage", fakeScript{Lines: []fakeLine{{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true}`)}}})
			if got := lib.stageEngineUpgradeBackground(t.Context(), testModel, "linux", nil); got.status != prefetchStageStaged {
				t.Fatalf("restaging blocked: %+v", got)
			}
		})
	}
}

func TestStartupRequiresKnownVersionedEngineTarget(t *testing.T) {
	row := modelWithEngineUpdate(testModel, "idle", true, "")
	fake, lib, _, _ := maintenanceLibrary(t, "1.1", row)
	prepareStoppedModel(t, fake)
	lib.Close()
	cold := newLibrary(t, fake, &recorder{}, time.Millisecond)
	target := engineTarget{testModel, testEngineVersion}
	cold.recordEngineOutcome(target, engineRejected)
	cold.setStagedEngine(testModel, "obsolete")
	cold.applyStagedBeforeLoad(t.Context(), testModel)
	if len(upgrades(fake)) != 0 {
		t.Fatal("cold apply guessed a target from the receipt")
	}
	cold.Refresh(t.Context())
	cold.applyStagedBeforeLoad(t.Context(), testModel)
	if len(upgrades(fake)) != 0 || len(cold.stagedEngines()) != 0 {
		t.Fatal("suppressed target was applied or stale receipt survived")
	}
	row["target_engine"].(map[string]any)["version"] = "next"
	fake.write("status.json", status(row))
	cold.Refresh(t.Context())
	cold.setStagedEngine(testModel, "next")
	fake.script("upgrade", fakeScript{Exit: 1, Lines: []fakeLine{{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","status":"rolled_back","rollback_ok":true,"ok":false}`)}}})
	cold.applyStagedBeforeLoad(t.Context(), testModel)
	if len(upgrades(fake)) != 1 || !cold.engineUpgradeBlocked(engineTarget{testModel, "next"}) {
		t.Fatal("rollback was not keyed to the published target")
	}
}

func TestLegacyWindowsSharedPolyStrataEnvironment(t *testing.T) {
	row := modelWithEngineUpdate(testModel, "loaded", true, "")
	row["engine"] = "polystrata"
	update := row["engine_update"].(map[string]any)
	update["download_bytes"], update["disk_delta_bytes"] = 0, 0
	fake, lib, _, _ := maintenanceLibrary(t, "1.0", row)
	if _, ok := lib.legacyStagedTarget(t.Context(), &fake.tool, testModel, "loaded", "windows"); ok {
		t.Fatal("legacy Windows switch would modify the running engine's environment")
	}
	other := modelWithEngineUpdate("second:Q4", "loaded", true, "")
	other["engine"] = "strata-poly"
	fake.write("status.json", status(row, other))
	if _, ok := lib.legacyStagedTarget(t.Context(), &fake.tool, testModel, "loaded", "windows"); ok {
		t.Fatal("legacy Windows switch would mutate a live shared environment")
	}
	if _, ok := lib.legacyStagedTarget(t.Context(), &fake.tool, testModel, "loaded", "linux"); !ok {
		t.Fatal("unexpected Linux deferral")
	}
}

func TestIdleEngineFailedPublicationKeepsLeaseFence(t *testing.T) {
	row := modelWithEngineUpdate(testModel, "loaded", true, "")
	row["engine_update"].(map[string]any)["staged_ready"] = true
	fake, lib, _, advance := maintenanceLibrary(t, "1.1", row)
	fake.script("upgrade", successfulEngineUpgrade())
	fake.write("status-exit", 1)
	advance(backgroundEngineSwitchCooldown)
	lib.sweepIdleEngines(t.Context(), t.Context(), nil)
	for _, selector := range []string{testPiModel, ""} {
		if lib.IsLoadedHealthy(t.Context(), selector) || lib.AcquireUse(selector) != nil {
			t.Fatalf("failed status admitted stale selector %q", selector)
		}
	}
	if current := modelState(*lib.Snapshot(), testModel); current != nil && current.State == "loaded" {
		t.Fatal("old engine remained loaded after failed publication")
	}
	if _, ok := lib.PiSpecForModel(testPiModel); ok {
		t.Fatal("old Pi descriptor remained available")
	}
	wait := make(chan error, 1)
	go func() { wait <- lib.EnsureLoadedByID(t.Context(), testModel) }()
	select {
	case err := <-wait:
		t.Fatalf("wakeable caller released without a descriptor: %v", err)
	case <-time.After(80 * time.Millisecond):
	}
	after := model(testModel, "loaded")
	after["endpoint"] = row["endpoint"]
	after["engine_update"] = map[string]any{"available": false, "installed_version": testEngineVersion}
	fake.write("status.json", status(after))
	if err := os.Remove(filepath.Join(fake.state, "status-exit")); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-wait:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("successful status retry failed to unblock the waiting turn")
	}
	if release := lib.AcquireUse(testPiModel); release == nil {
		t.Fatal("new descriptor never became available")
	} else {
		release()
	}
	if len(upgrades(fake)) != 1 {
		t.Fatal("status retry reran the engine upgrade")
	}
}

func TestIdleEngineDelayedStatusPreservesConcurrentLoad(t *testing.T) {
	row := modelWithEngineUpdate(testModel, "loaded", true, "")
	row["engine_update"].(map[string]any)["staged_ready"] = true
	fake, lib, _, advance := maintenanceLibrary(t, "1.1", row)
	const second = "other:Q4"
	other := model(second, "idle")
	other["pi_model"] = "localmodels-library/other/model"
	fake.write("status.json", status(row, other))
	lib.Refresh(t.Context())
	fake.write("status-wait", true)
	gate := filepath.Join(fake.state, "status-wait")
	defer func() { _ = os.Remove(gate) }()
	fake.script("upgrade", successfulEngineUpgrade())
	advance(backgroundEngineSwitchCooldown)
	done := make(chan struct{})
	go func() {
		defer close(done)
		lib.sweepIdleEngines(t.Context(), t.Context(), nil)
	}()
	waitFor(t, "delayed status", func() bool {
		_, err := os.Stat(filepath.Join(fake.state, "status-entered"))
		return err == nil
	})
	lib.mu.Lock()
	lib.jobs[second] = &job{action: Action{Name: ActionLoad, Model: second}}
	lib.mu.Unlock()
	var event libraryEvent
	if err := json.Unmarshal(progressLine(second, "load", 1, 2), &event); err != nil {
		t.Fatal(err)
	}
	lib.applyProgressEvent(event, true)
	if err := os.Remove(gate); err != nil {
		t.Fatal(err)
	}
	<-done
	if got := modelState(*lib.Snapshot(), second); got == nil || got.State != "loading" {
		t.Fatalf("delayed publication reset the concurrent job: %+v", got)
	}
}

func TestIdleEngineProgressDuringProfileSync(t *testing.T) {
	row := modelWithEngineUpdate(testModel, "loaded", true, "")
	row["engine_update"].(map[string]any)["staged_ready"] = true
	fake, lib, _, advance := maintenanceLibrary(t, "1.1", row)
	const otherID = "other:Q4"
	other := model(otherID, "idle")
	other["pi_model"] = "localmodels-library/other/model"
	fake.write("status.json", status(row, other))
	lib.Refresh(t.Context())
	after := model(testModel, "loaded")
	after["endpoint"] = row["endpoint"]
	after["engine_label"] = "Updated"
	script := successfulEngineUpgrade()
	script.StatusAfter = mustJSONBytes(t, status(after, other))
	fake.script("upgrade", script)

	var event libraryEvent
	if err := json.Unmarshal(progressLine(otherID, "load", 1, 2), &event); err != nil {
		t.Fatal(err)
	}
	// A failed phase read has already released refreshMu. Its progress
	// may land after the switch read, while Pi settings are being synced.
	entered := make(chan struct{})
	progress := make(chan struct{})
	block := sync.OnceFunc(func() {
		close(entered)
		<-progress
	})
	lib.withPiSettingsSync = func(syncProfile func()) {
		block()
		syncProfile()
	}
	advance(backgroundEngineSwitchCooldown)
	done := make(chan struct{})
	go func() {
		defer close(done)
		lib.sweepIdleEngines(t.Context(), t.Context(), nil)
	}()
	select {
	case <-entered:
	case <-time.After(6 * time.Second):
		close(progress)
		t.Fatal("switch missed Pi sync")
	}
	lib.mu.Lock()
	lib.jobs[otherID] = &job{action: Action{Name: ActionLoad, Model: otherID}}
	lib.mu.Unlock()
	lib.applyProgressEvent(event, true)
	close(progress)
	<-done
	snapshot := *lib.Snapshot()
	if current := modelState(snapshot, otherID); current == nil || current.State != "loading" {
		t.Fatal("the idle switch lost a loading event during Pi sync")
	}
	if current := modelState(snapshot, testModel); current == nil || current.EngineLabel != "Updated" {
		t.Fatal("the new engine was not published")
	}
}

func TestEngineUpgradeReservationUntilAcceptance(t *testing.T) {
	for _, state := range []string{"idle", "loaded"} {
		t.Run(state, func(t *testing.T) {
			fake, lib, _, _ := maintenanceLibrary(t, "1.1", modelWithEngineUpdate(testModel, state, true, ""))
			fake.write("before-accept", true)
			fake.write("before-exit", true)
			release := func(name string) { _ = os.Remove(filepath.Join(fake.state, name)) }
			defer release("before-exit")
			defer release("before-accept")
			script := fakeScript{Lines: []fakeLine{
				{WaitFile: "before-accept", Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","total":100}`)},
				{WaitFile: "before-exit", Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true}`)},
			}}
			fake.script("upgrade", script)
			fake.script("upgrade-stage", script)
			answer := make(chan bool, 1)
			go func() {
				refusal, answered := lib.Act(t.Context(), Action{Name: ActionUpgradeEngine, Model: testModel}, time.Now().Add(15*time.Second))
				answer <- answered && refusal == nil
			}()
			waitFor(t, "engine upgrade spawn", func() bool { return len(upgrades(fake)) == 1 })
			updater := NewKitUpdater(KitUpdaterOptions{ToolHandle: lib.ToolHandle(), Library: lib})
			defer updater.Close()
			check := func(phase string) {
				t.Helper()
				if lib.lifecycleMu.TryLock() {
					releaseSwitch, err := updater.beginKitSwitchLocked(t.Context(), false)
					lib.lifecycleMu.Unlock()
					if err == nil {
						releaseSwitch()
						t.Fatalf("migration entered during %s", phase)
					}
				}
				if count := lib.ActiveJobCount(); count != 1 {
					t.Fatalf("%s counted %d jobs", phase, count)
				}
			}
			check("engine upgrade spawn")
			release("before-accept")
			if !<-answer {
				t.Fatal("upgrade was refused")
			}
			check("accepted upgrade")
			release("before-exit")
			waitFor(t, "engine reservation release", func() bool { return lib.ActiveJobCount() == 0 })
		})
	}
}

func TestModelSelectionWaitsOutsideSettingsLock(t *testing.T) {
	row := modelWithEngineUpdate(testModel, "loaded", true, "")
	row["engine_update"].(map[string]any)["staged_ready"] = true
	fake, lib, _, advance := maintenanceLibrary(t, "1.1", row)
	source := NewModelSource(ModelSourceOptions{StateDirectory: fake.state, Tool: &fake.tool, Library: lib})
	defer source.Close()
	lib.withPiSettingsSync = source.WithPiSettingsSync
	// Reproduce the lease fence left behind by an unsuccessful status read.
	lib.mu.Lock()
	lib.engines.unpublished = map[string]unpublishedEngine{testModel: {piModel: testPiModel}}
	lib.mu.Unlock()
	lib.markModelsUnloaded(map[string]struct{}{testModel: {}})

	// Keep the settings write pending after the retry has published.
	source.settingsSyncMu.RLock()
	unlock := sync.OnceFunc(source.settingsSyncMu.RUnlock)
	defer unlock()
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := source.Apply(ctx, ModelSourceApply{Mode: "local", LocalModelID: testModel})
		done <- err
	}()
	waitFor(t, "selection to start", func() bool {
		if source.mu.TryLock() {
			source.mu.Unlock()
			return false
		}
		return true
	})
	lib.Refresh(ctx)
	lib.mu.Lock()
	_, pending := lib.engines.unpublished[testModel]
	lib.mu.Unlock()
	if pending {
		unlock()
		cancel()
		<-done
		t.Fatal("selection blocked the retry that publishes its own Pi provider")
	}
	waitFor(t, "selection to lease the restarted engine", func() bool {
		lib.mu.Lock()
		defer lib.mu.Unlock()
		return lib.activity[testModel] != nil && lib.activity[testModel].activeLeases == 1
	})
	advance(backgroundEngineSwitchCooldown)
	lib.sweepIdleEngines(ctx, ctx, nil)
	unlock()
	select {
	case err := <-done:
		if err != nil || len(upgrades(fake)) != 0 {
			t.Fatalf("selection lost the restarted model during settings sync: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("selection remained blocked after the successful retry")
	}
	lib.mu.Lock()
	defer lib.mu.Unlock()
	if lib.activity[testModel].activeLeases != 0 {
		t.Fatal("selection leaked its engine lease")
	}
}

func TestStopAllCancelsPlanOnlyEngineUpgrade(t *testing.T) {
	fake, lib, _, _ := maintenanceLibrary(t, "1.1", modelWithEngineUpdate(testModel, "idle", true, ""))
	fake.write("stall-after-plan", true)
	defer func() { _ = os.Remove(filepath.Join(fake.state, "stall-after-plan")) }()
	fake.script("upgrade", fakeScript{Lines: []fakeLine{
		{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"plan"}`)},
		{WaitFile: "stall-after-plan", Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start"}`)},
	}})
	answer := make(chan bool, 1)
	go func() {
		refusal, answered := lib.Act(t.Context(), Action{Name: ActionUpgradeEngine, Model: testModel}, time.Now().Add(15*time.Second))
		answer <- answered && refusal != nil
	}()
	waitFor(t, "the plan event", func() bool {
		files, _ := filepath.Glob(filepath.Join(lib.jobDirectory, "*.jsonl"))
		if len(files) != 1 {
			return false
		}
		data, _ := os.ReadFile(files[0])
		return strings.Contains(string(data), `"event":"plan"`)
	})
	stopped := make(chan error, 1)
	go func() {
		_, err := lib.StopAll(t.Context(), StopOptions{Timeout: 10 * time.Second})
		stopped <- err
	}()
	select {
	case rejected := <-answer:
		if !rejected {
			t.Fatal("the unaccepted upgrade survived stop or was admitted")
		}
	case <-time.After(2 * time.Second):
		_ = os.Remove(filepath.Join(fake.state, "stall-after-plan"))
		<-stopped
		t.Fatal("StopAll waited for prelaunch before canceling the plan-only child")
	}
	if err := <-stopped; err != nil {
		t.Fatal(err)
	}
	if lib.ActiveJobCount() != 0 || hasRunningFakeJobs(filepath.Dir(fake.state)) {
		t.Fatal("StopAll left an upgrade child or reservation behind")
	}
}

func writeIdleRuntimeIndex(t *testing.T, fake *fakeTool, origin string, fields map[string]any) {
	t.Helper()
	record := map[string]any{
		"id": testModel, "state": "loaded", "base_url": origin + "/v1", "health_url": "/health",
	}
	for key, value := range fields {
		record[key] = value
	}
	writeRuntimeIndex(t, fake.state, map[string]any{"schema": runtimeIndexSchemaV1, "models": []any{record}})
}

func assertIdleSwitchDeferred(t *testing.T, fake *fakeTool, lib *Library, calls int) {
	t.Helper()
	if len(upgrades(fake)) != calls || lib.ActiveJobCount() != 0 || modelState(*lib.Snapshot(), testModel).State != "loaded" {
		t.Fatalf("deferral disrupted the running model: %v", recordedCalls(fake))
	}
	if _, err := os.Stat(filepath.Join(fake.state, "engine-upgrade-rejected.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("deferral updated rejection state: %v", err)
	}
}

func TestIdleEngineExternalActivity(t *testing.T) {
	for _, family := range []string{"polystrata", "llama.cpp-mix"} {
		t.Run(family, func(t *testing.T) {
			const (
				slotsBusy = iota
				queued
				active
				idle
			)
			var phase atomic.Int32
			var statusReads atomic.Int32
			var recent atomic.Int64
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/health" {
					return
				}
				if r.Header.Get("Authorization") != "Bearer fixture" {
					w.WriteHeader(http.StatusUnauthorized)
					return
				}
				step := phase.Load()
				switch r.URL.Path {
				case "/slots":
					if step == slotsBusy {
						_, _ = fmt.Fprint(w, `[{"is_processing":true}]`)
					} else {
						_, _ = fmt.Fprint(w, `[]`)
					}
				case "/metrics":
					if r.Header.Get("Accept") != "application/json, text/plain;q=0.9" {
						w.WriteHeader(http.StatusNotAcceptable)
						return
					}
					if family == "llama.cpp-mix" {
						processing, deferred := 0, 0
						if step == active {
							processing = 1
						}
						if step == queued {
							deferred = 1
						}
						_, _ = fmt.Fprintln(w, `llamacpp:requests_processing{pool="one"}`, processing)
						_, _ = fmt.Fprintln(w, `llamacpp:requests_processing{pool="two"} 0`)
						_, _ = fmt.Fprintln(w, "llamacpp:requests_deferred", deferred)
						return
					}
					if step == slotsBusy {
						_, _ = fmt.Fprint(w, `{"live":{"state":"generating"}}`)
					} else {
						_, _ = fmt.Fprint(w, `{"live":{"state":"sleeping","queued":0,"running":0,"slots":[{"state":"idle"}]}}`)
					}
				case "/v1/status":
					statusReads.Add(1)
					queuedRequests := 0
					if step == queued {
						queuedRequests = 1
					}
					_, _ = fmt.Fprintf(w, `{"activity":{"in_flight":0,"queued_requests":%d,"last_request_at":%d}}`, queuedRequests, recent.Load())
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer server.Close()
			row := modelWithEngineUpdate(testModel, "loaded", true, "")
			row["concurrency"] = 1
			row["engine_update"].(map[string]any)["staged_ready"] = true
			version := testEngineVersion
			fields := map[string]any{"slots_url": nil, "metrics_url": server.URL + "/metrics", "metrics_requires_auth": true}
			if family == "llama.cpp-mix" {
				version = "b13171"
				row["engine"] = family
				row["installed_engine"] = map[string]any{"family": family, "version": "b12757-mix-ef2df21"}
				row["target_engine"] = map[string]any{"family": "llama.cpp", "version": version}
				fields["slots_url"] = "/slots"
			}
			fake, lib, _, advance := maintenanceLibraryAt(t, "1.2", row, server.URL)
			keyPath := filepath.Join(fake.state, "api-key")
			if err := os.WriteFile(keyPath, []byte(" fixture\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			fields["api_key_file"] = keyPath
			writeIdleRuntimeIndex(t, fake, server.URL, fields)
			after := model(testModel, "loaded")
			after["endpoint"] = row["endpoint"]
			after["installed_engine"] = row["target_engine"]
			after["engine_update"] = map[string]any{"available": false, "installed_version": version}
			script := successfulEngineUpgrade()
			script.StatusAfter = mustJSONBytes(t, status(after))
			fake.script("upgrade", script)
			for step := int32(slotsBusy); step < idle; step++ {
				phase.Store(step)
				advance(backgroundEngineSwitchCooldown)
				if step == active {
					recent.Store(lib.now().Add(-time.Second).Unix())
				}
				lib.sweepIdleEngines(t.Context(), t.Context(), nil)
				assertIdleSwitchDeferred(t, fake, lib, 0)
			}
			phase.Store(idle)
			advance(backgroundEngineSwitchCooldown - time.Second)
			lib.sweepIdleEngines(t.Context(), t.Context(), nil)
			assertIdleSwitchDeferred(t, fake, lib, 0)
			advance(time.Second)
			lib.sweepIdleEngines(t.Context(), t.Context(), nil)
			got := modelState(*lib.Snapshot(), testModel)
			if len(upgrades(fake)) != 1 || got.EngineUpdate.InstalledVersion != version || got.State != "loaded" {
				t.Fatalf("idle engine did not switch: %+v, calls %v", got, recordedCalls(fake))
			}
			if (family == "polystrata") != (statusReads.Load() > 0) {
				t.Fatalf("unexpected status fallback count %d", statusReads.Load())
			}
		})
	}
}

func TestIdleEngineUnknownActivity(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/idle":
			_, _ = fmt.Fprint(w, `[{"is_processing":false}]`)
		case "/error":
			w.WriteHeader(http.StatusInternalServerError)
		case "/denied":
			w.WriteHeader(http.StatusUnauthorized)
		case "/redirect":
			http.Redirect(w, r, "/valid", http.StatusFound)
		case "/valid":
			_, _ = fmt.Fprint(w, `{"activity":{"in_flight":0,"queued_requests":0}}`)
		case "/large":
			_, _ = fmt.Fprint(w, strings.Repeat(" ", maxEngineTelemetryBody)+"[]")
		case "/timeout":
			<-r.Context().Done()
		default:
			_, _ = fmt.Fprint(w, "{")
		}
	}))
	defer server.Close()
	row := modelWithEngineUpdate(testModel, "loaded", true, "")
	row["concurrency"] = 1
	row["engine_update"].(map[string]any)["staged_ready"] = true
	fake, lib, _, advance := maintenanceLibraryAt(t, "1.2", row, server.URL)
	for _, path := range []string{"/error", "/denied", "/redirect", "/large", "/bad", "/timeout", "http://example.invalid/metrics", "http://127.0.0.1:1/metrics"} {
		t.Run(path, func(t *testing.T) {
			writeIdleRuntimeIndex(t, fake, server.URL, map[string]any{"slots_url": "/idle", "metrics_url": path})
			advance(backgroundEngineSwitchCooldown)
			lib.sweepIdleEngines(t.Context(), t.Context(), nil)
			assertIdleSwitchDeferred(t, fake, lib, 0)
		})
	}
	server.Close()
	writeIdleRuntimeIndex(t, fake, server.URL, map[string]any{"slots_url": "/idle"})
	advance(backgroundEngineSwitchCooldown)
	lib.sweepIdleEngines(t.Context(), t.Context(), nil)
	assertIdleSwitchDeferred(t, fake, lib, 0)
}

func TestIdleEnginePreservesVoice(t *testing.T) {
	row := modelWithEngineUpdate(testModel, "loaded", true, "")
	row["engine_update"].(map[string]any)["staged_ready"] = true
	fake, lib, record, advance := maintenanceLibrary(t, "1.2", row)
	lib.setStagedEngine(testModel, testEngineVersion)
	before := record.changes()
	for i, skip := range []string{
		fmt.Sprintf(`"skipped":[%q],"details":[{"model_id":%q,"status":"skipped","reason":"VOICE_ACTIVE_MEMORY_TIGHT"}]`, testModel, testModel),
		fmt.Sprintf(`"details":[{"model_id":%q,"status":"skipped","reason":"VOICE_ACTIVE_MEMORY_TIGHT"}]`, testModel),
	} {
		result := fmt.Sprintf(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,%s}`, skip)
		fake.script("upgrade", fakeScript{Lines: []fakeLine{{Line: json.RawMessage(result)}}})
		advance(backgroundEngineSwitchCooldown)
		lib.sweepIdleEngines(t.Context(), t.Context(), nil)
		lib.sweepIdleEngines(t.Context(), t.Context(), nil)
		assertIdleSwitchDeferred(t, fake, lib, i+1)
		if !strings.Contains(upgrades(fake)[i], "--apply-staged --preserve-voice") || lib.stagedEngines()[testModel].TargetVersion != testEngineVersion || record.changes() != before {
			t.Fatalf("voice deferral lost pending switch: %v", recordedCalls(fake))
		}
	}
	script := successfulEngineUpgrade()
	script.StatusAfter = mustJSONBytes(t, status(model(testModel, "loaded")))
	fake.script("upgrade", script)
	advance(backgroundEngineSwitchCooldown)
	lib.sweepIdleEngines(t.Context(), t.Context(), nil)
	if len(upgrades(fake)) != 3 || len(lib.stagedEngines()) != 0 {
		t.Fatalf("switch did not resume after voice stopped: %v", recordedCalls(fake))
	}
}

func TestIdleEngineLegacyVoice(t *testing.T) {
	for _, version := range []string{"1.0", "1.1", "1.2"} {
		t.Run(version, func(t *testing.T) {
			row := modelWithEngineUpdate(testModel, "loaded", true, "")
			update := row["engine_update"].(map[string]any)
			update["download_bytes"], update["disk_delta_bytes"] = 0, 0
			fake, lib, _, advance := maintenanceLibrary(t, version, row)
			updater := &KitUpdater{library: lib, speech: &SpeechLibrary{
				current: &wire.LocalSpeechSnapshot{Runtime: &wire.LocalSpeechRuntime{Running: true}},
			}}
			if version != "1.2" {
				advance(backgroundEngineSwitchCooldown)
				lib.sweepIdleEngines(t.Context(), t.Context(), updater.voiceActive)
				assertIdleSwitchDeferred(t, fake, lib, 0)
				updater.speech = nil
				updater.tts = &TtsLibrary{current: &wire.LocalTtsSnapshot{Models: []wire.LocalTtsModel{{State: "loading"}}}}
				advance(backgroundEngineSwitchCooldown)
				lib.sweepIdleEngines(t.Context(), t.Context(), updater.voiceActive)
				assertIdleSwitchDeferred(t, fake, lib, 0)
			}
			fake.script("upgrade-stage", fakeScript{Lines: []fakeLine{
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","ok":true}`)},
				{Line: json.RawMessage(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true}`)},
			}})
			script := successfulEngineUpgrade()
			script.StatusAfter = mustJSONBytes(t, status(model(testModel, "loaded")))
			fake.script("upgrade", script)
			refusal, answered := lib.Act(t.Context(), Action{Name: ActionUpgradeEngine, Model: testModel}, soon())
			if !answered || refusal != nil {
				t.Fatalf("manual request refused: %+v", refusal)
			}
			waitFor(t, "explicit loaded upgrade", func() bool {
				return len(upgrades(fake)) == 2 && lib.ActiveJobCount() == 0
			})
			if strings.Contains(strings.Join(upgrades(fake), " "), "--preserve-voice") {
				t.Fatal("automatic voice policy applied to an explicit upgrade")
			}
		})
	}
}

func TestIdleEngineActivityEvidence(t *testing.T) {
	now := time.Unix(1_000, 0)
	for _, body := range []string{
		`{}`, `null`, `{"slots":[{}]}`,
		`{"live":{"state":"reading"}}`,
		`{"live":{"state":"unknown"}}`,
		`{"live":{"slots":[{"state":"generating"}]}}`,
		`{"live":{"state":"idle","running":1}}`,
		`{"live":{"state":"idle","queued":1}}`,
		`{"live":{"state":"idle","waiting":1}}`,
		`{"live":{"state":"idle","admitting":1}}`,
		`{"activity":{"in_flight":1,"queued_requests":0}}`,
		`{"activity":{"in_flight":0,"queued_requests":0,"last_request_at":700.5}}`,
		`{"activity":{"in_flight":0,"queued_requests":0},"slots":[{"is_processing":true}]}`,
	} {
		if idle, _ := idleActivityJSON([]byte(body), now, backgroundEngineSwitchCooldown); idle {
			t.Errorf("accepted busy or unknown activity %s", body)
		}
	}
	for _, body := range []string{
		`{"live":{"state":"idle","running":0,"queued":0,"waiting":0,"admitting":0}}`,
		`{"activity":{"in_flight":0,"queued_requests":0,"last_request_at":700}}`,
		`{"slots":[{"is_processing":false}]}`,
	} {
		if idle, complete := idleActivityJSON([]byte(body), now, backgroundEngineSwitchCooldown); !idle || !complete {
			t.Errorf("rejected idle activity %s", body)
		}
	}
	for _, body := range []string{
		"llamacpp:requests_processing 0",
		"llamacpp:requests_processing NaN\nllamacpp:requests_deferred 0",
		"llamacpp:requests_processing 0\nllamacpp:requests_deferred 0\nllamacpp:requests_deferred invalid",
	} {
		if idleRequestCounters([]byte(body)) {
			t.Errorf("accepted incomplete or invalid counters %s", body)
		}
	}
}

func TestIdleEngineProbeOrigin(t *testing.T) {
	for _, host := range []string{"127.0.0.1", "localhost", "[::1]"} {
		origin := "http://" + host + ":9100"
		rec := diskModelRecord{State: "loaded", HealthURL: origin + "/health", SlotsURL: "/slots"}
		target, ok := idleProbeTarget(rec, origin+"/v1")
		if !ok || target.slotsURL != origin+"/slots" {
			t.Errorf("failed to resolve slots on %s", origin)
		}
		for _, bad := range []string{"http://127.0.0.2:9100", origin + "0", "//example.invalid", "https://localhost:9100"} {
			rec.MetricsURL = bad + "/metrics"
			if _, ok := idleProbeTarget(rec, origin+"/v1"); ok {
				t.Errorf("accepted mismatched metrics endpoint %q", rec.MetricsURL)
			}
		}
		rec.MetricsURL = "/metrics"
		rec.NeedsAuth = true
		if _, ok := idleProbeTarget(rec, origin+"/v1"); ok {
			t.Error("accepted missing credentials")
		}
	}
}

func TestIdleEngineLeaseDuringActivityProbe(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/slots" {
			close(started)
			<-release
			_, _ = fmt.Fprint(w, "[]")
		}
	}))
	defer server.Close()
	defer unblock()
	row := modelWithEngineUpdate(testModel, "loaded", true, "")
	row["concurrency"] = 1
	row["engine_update"].(map[string]any)["staged_ready"] = true
	fake, lib, _, advance := maintenanceLibraryAt(t, "1.2", row, server.URL)
	writeIdleRuntimeIndex(t, fake, server.URL, map[string]any{"slots_url": "/slots"})
	advance(backgroundEngineSwitchCooldown)
	done := make(chan struct{})
	go func() {
		defer close(done)
		lib.sweepIdleEngines(t.Context(), t.Context(), nil)
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("activity probe did not run")
	}
	endLease := lib.AcquireUse(testPiModel)
	unblock()
	<-done
	if endLease == nil {
		t.Fatal("activity probe blocked a foreground lease")
	}
	defer endLease()
	assertIdleSwitchDeferred(t, fake, lib, 0)
}

// Hold sidecar startup before any runtime record or cached snapshot exists.
func startVoiceDuringSwitch(t *testing.T, h *ToolHandle, kind string) func() {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	var unlock func()
	if kind == sidecarKindSpeech {
		s := NewSpeech(SpeechOptions{ToolHandle: h})
		t.Cleanup(s.Close)
		s.startMu.Lock()
		unlock = s.startMu.Unlock
		go func() {
			defer close(done)
			_, _ = s.Transcribe(ctx, SpeechTranscribeRequest{AudioWavBase64: "AQ=="})
		}()
	} else {
		tts := NewTts(TtsOptions{ToolHandle: h})
		t.Cleanup(tts.Close)
		tts.startMu.Lock()
		unlock = tts.startMu.Unlock
		go func() {
			defer close(done)
			_, _ = tts.Synthesize(ctx, TtsSynthesizeRequest{Input: "speech"})
		}()
	}
	release := sync.OnceFunc(func() { cancel(); unlock(); <-done })
	t.Cleanup(release)
	waitFor(t, "voice reservation", func() bool { return h.voice.count() > 0 })
	return release
}

func TestIdleEngineVoiceStartsDuringProbe(t *testing.T) {
	for _, kind := range []string{sidecarKindSpeech, sidecarKindTts} {
		for _, mode := range []string{"request", "runtime", "loaded", "loading", "index", "starting", "corrupt", "unreadable", "live_pid"} {
			t.Run(kind+"/"+mode, func(t *testing.T) {
				entered, release := make(chan struct{}), make(chan struct{})
				unblock := sync.OnceFunc(func() { close(release) })
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.URL.Path == "/slots" {
						close(entered)
						<-release
						_, _ = fmt.Fprint(w, "[]")
					}
				}))
				defer server.Close()
				defer unblock()
				row := modelWithEngineUpdate(testModel, "loaded", true, "")
				row["concurrency"] = 1
				row["engine_update"].(map[string]any)["staged_ready"] = true
				fake, lib, _, advance := maintenanceLibraryAt(t, "1.1", row, server.URL)
				writeIdleRuntimeIndex(t, fake, server.URL, map[string]any{"slots_url": "/slots"})
				advance(backgroundEngineSwitchCooldown)
				done := make(chan struct{})
				go func() { defer close(done); lib.sweepIdleEngines(t.Context(), t.Context(), nil) }()
				select {
				case <-entered:
				case <-time.After(3 * time.Second):
					t.Fatal("probe did not start")
				}
				switch mode {
				case "request":
					defer startVoiceDuringSwitch(t, lib.toolHandle, kind)()
				case "runtime":
					writeLegacySidecarRuntimeFile(t, fake.state, kind, map[string]any{"running": true, "base_url": server.URL})
				case "loaded":
					writeLegacySidecarRuntimeFile(t, fake.state, kind, map[string]any{"running": true, "state": "loaded", "pid": os.Getpid()})
				case "loading":
					writeLegacySidecarRuntimeFile(t, fake.state, kind, map[string]any{"state": "loading", "running": false})
				case "index":
					writeRuntimeIndexFile(t, fake.state, map[string]any{kind: map[string]any{"base_url": server.URL}})
				default:
					writeUnsettledVoiceRuntime(t, fake.state, kind, mode)
				}
				unblock()
				<-done
				assertIdleSwitchDeferred(t, fake, lib, 0)
			})
		}
	}
}

func TestIdleEngineNonVoiceSkipClearsStagedReceipt(t *testing.T) {
	for _, reason := range []string{"NOT_STAGED", "ALREADY_UP_TO_DATE"} {
		t.Run(reason, func(t *testing.T) {
			row := modelWithEngineUpdate(testModel, "loaded", true, "")
			row["engine_update"].(map[string]any)["staged_ready"] = true
			fake, lib, _, advance := maintenanceLibrary(t, "1.2", row)
			lib.setStagedEngine(testModel, testEngineVersion)
			result := fmt.Sprintf(`{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"skipped":[%q],"details":[{"model_id":%q,"status":"skipped","reason":%q}]}`, testModel, testModel, reason)
			fake.script("upgrade", fakeScript{Lines: []fakeLine{{Line: json.RawMessage(result)}}})
			advance(backgroundEngineSwitchCooldown)
			lib.sweepIdleEngines(t.Context(), t.Context(), nil)
			if len(upgrades(fake)) != 1 || len(lib.stagedEngines()) != 0 {
				t.Fatalf("non-voice skip retained staged receipt: %v, %v", upgrades(fake), lib.stagedEngines())
			}
		})
	}
}

func TestRestartedModelPublicationFenceClears(t *testing.T) {
	for _, scenario := range []string{"stop", "removed", "changed_selector"} {
		t.Run(scenario, func(t *testing.T) {
			row := modelWithEngineUpdate(testModel, "loaded", true, "")
			fake, lib, _, _ := maintenanceLibrary(t, "1.2", row)
			lib.mu.Lock()
			lib.engines.unpublished = map[string]unpublishedEngine{testModel: {piModel: testPiModel + "-old"}}
			lib.mu.Unlock()
			switch scenario {
			case "stop":
				if _, err := lib.StopAll(t.Context(), StopOptions{}); err != nil {
					t.Fatal(err)
				}
			case "removed":
				fake.write("status.json", status())
				lib.Refresh(t.Context())
			case "changed_selector":
				lib.Refresh(t.Context())
			}
			lib.mu.Lock()
			_, pending := lib.engines.unpublished[testModel]
			lib.mu.Unlock()
			if pending {
				t.Fatal("stale publication fence remained")
			}
			ctx, cancel := context.WithTimeout(t.Context(), time.Second)
			defer cancel()
			if err := lib.EnsureLoaded(ctx, ""); err != nil {
				t.Fatalf("unnamed model remained blocked: %v", err)
			}
			release := lib.AcquireUse("")
			if release == nil {
				t.Fatal("unnamed use remained blocked")
			}
			release()
		})
	}
}
