package localmodels

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func TestEngineAutoUpdateEffectivePolicy(t *testing.T) {
	for _, tc := range []struct {
		name                                string
		desktop, supported, disablePrefetch bool
		env                                 map[string]string
		want                                bool
	}{
		{name: "desktop default", desktop: true, supported: true, want: true},
		{name: "headless default", supported: true, want: true},
		{name: "explicit opt out", desktop: true, supported: true, env: map[string]string{"LINGER_LOCALMODELS_ENGINE_AUTO_UPDATE": "off"}},
		{name: "legacy runtime", desktop: true},
		{name: "maintenance disabled", supported: true, disablePrefetch: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeTool(t)
			if tc.supported {
				writeEngineUpgradeCapableKit(t, fake)
			} else if err := os.WriteFile(filepath.Join(fake.tool.ModuleDirectory, "tool.json"), []byte(`{"capabilities":{}}`), 0o600); err != nil {
				t.Fatal(err)
			}
			fake.write("status.json", status())
			lib := newLibrary(t, fake, &recorder{}, 10*time.Millisecond)
			lib.Refresh(context.Background())
			u := NewKitUpdater(KitUpdaterOptions{ToolHandle: lib.ToolHandle(), Library: lib, Environment: tc.env, DisableAutoCheck: tc.desktop, DisableAutoUpdate: tc.desktop, DisableBackgroundPrefetch: tc.disablePrefetch, InitialDelay: time.Hour})
			if lib.EngineAutoUpdateEnabled() {
				t.Fatal("maintenance reported active before Start")
			}
			u.Start(context.Background())
			if got := lib.EngineAutoUpdateEnabled(); got != tc.want {
				t.Fatalf("effective policy = %v, want %v", got, tc.want)
			}
			snapshot := lib.Snapshot()
			if got := snapshot.EngineAutoUpdateEnabled != nil && *snapshot.EngineAutoUpdateEnabled; got != tc.want {
				t.Fatalf("snapshot policy = %v, want %v", got, tc.want)
			}
			u.Close()
			if lib.EngineAutoUpdateEnabled() {
				t.Fatal("maintenance remained active after Close")
			}
		})
	}
}

func TestEngineAutoUpdateCanceledStartIsInactive(t *testing.T) {
	fake := newFakeTool(t)
	writeEngineUpgradeCapableKit(t, fake)
	fake.write("status.json", status())
	lib := newLibrary(t, fake, &recorder{}, 10*time.Millisecond)
	lib.Refresh(t.Context())
	u := NewKitUpdater(KitUpdaterOptions{ToolHandle: lib.ToolHandle(), Library: lib, DisableAutoCheck: true})
	defer u.Close()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	u.Start(ctx)
	if lib.EngineAutoUpdateEnabled() {
		t.Fatal("canceled maintenance reported as active")
	}
}

func TestRestoreAppliesOnlyReceiptedVersionedEngine(t *testing.T) {
	for _, tc := range []struct {
		name, capability, receipt string
		want                      bool
	}{
		{name: "matching receipt", capability: "1.1", receipt: testEngineVersion, want: true},
		{name: "missing receipt", capability: "1.1"},
		{name: "wrong target", capability: "1.1", receipt: "old"},
		{name: "legacy kit", capability: "1.0", receipt: testEngineVersion},
	} {
		t.Run(tc.name, func(t *testing.T) {
			row := modelWithEngineUpdate(testModel, "idle", true, "")
			update := row["engine_update"].(map[string]any)
			update["download_bytes"], update["disk_delta_bytes"] = 0, 0
			fake, lib, _, _ := maintenanceLibrary(t, tc.capability, row)
			prepareStoppedModel(t, fake)
			loaded := model(testModel, "loaded")
			withFakeEndpoint(loaded, newFakeInferenceServer(t).URL, testModel)
			fake.script("load", fakeScript{Lines: []fakeLine{{Line: resultLine(testModel)}}, StatusAfter: mustJSONBytes(t, status(loaded))})
			fake.script("upgrade", successfulEngineUpgrade())
			lib.setStagedEngine(testModel, tc.receipt)
			u := NewKitUpdater(KitUpdaterOptions{ToolHandle: lib.ToolHandle(), Library: lib, DisableAutoCheck: true, DisableAutoUpdate: true})
			u.Start(t.Context())
			defer u.Close()
			result, err := lib.RestoreOnStartup(t.Context(), RestoreOptions{KitUpdater: u})
			if err != nil || len(result.Errors) != 0 || len(result.Restored) != 1 {
				t.Fatalf("restore = %+v, %v", result, err)
			}
			calls := strings.Join(recordedCalls(fake), "\n")
			upgrade := strings.Index(calls, "upgrade --model "+testModel+" --apply-staged")
			load := strings.Index(calls, "load "+testModel)
			if (upgrade >= 0) != tc.want || load < 0 || upgrade >= 0 && upgrade > load {
				t.Fatalf("unexpected restore order: %s", calls)
			}
		})
	}
}

func TestLoadWaitsForItsOwnPostJobRefresh(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "idle")))
	lib := newLibrary(t, fake, &recorder{}, 10*time.Millisecond)
	lib.Refresh(t.Context())
	entered := make(chan struct{})
	lib.testWaiting = func(string) { close(entered) }
	lib.mu.Lock()
	since := lib.commits
	lib.jobEndSeq++
	lib.jobEnded[testModel] = lib.jobEndSeq
	lib.mu.Unlock()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- lib.waitLoaded(ctx, ctx, testModel, since, true) }()
	<-entered
	lib.mu.Lock()
	lib.signalLocked()
	lib.mu.Unlock()
	select {
	case err := <-done:
		t.Fatalf("stale status completed load: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	lib.mu.Lock()
	for i := range lib.current.Models {
		if lib.current.Models[i].ID == testModel {
			lib.current.Models[i].State = "loaded"
		}
	}
	delete(lib.jobEnded, testModel)
	lib.signalLocked()
	lib.mu.Unlock()
	if err := <-done; err != nil {
		t.Fatalf("post-job status did not complete load: %v", err)
	}
}

func TestEngineAutoUpdatePolicyWinsOverInflightRefresh(t *testing.T) {
	for _, tc := range []struct {
		name          string
		before, after bool
	}{{"start", false, true}, {"stop", true, false}} {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeTool(t)
			writeEngineUpgradeCapableKit(t, fake)
			fake.write("status.json", status())
			lib := newLibrary(t, fake, &recorder{}, time.Millisecond)
			lib.Refresh(t.Context())
			lib.setEngineMaintenanceRunning(tc.before)
			entered, release := make(chan struct{}), make(chan struct{})
			lib.withPiSettingsSync = func(fn func()) { close(entered); <-release; fn() }
			done := make(chan struct{})
			go func() { defer close(done); lib.Refresh(t.Context()) }()
			<-entered
			lib.setEngineMaintenanceRunning(tc.after)
			close(release)
			<-done
			snapshot := lib.Snapshot()
			got := snapshot.EngineAutoUpdateEnabled != nil && *snapshot.EngineAutoUpdateEnabled
			if got != tc.after {
				t.Fatalf("committed policy = %t, want %t", got, tc.after)
			}
		})
	}
}

func TestEnginePolicyTracksStagingCleanup(t *testing.T) {
	fake := newFakeTool(t)
	writeEngineUpgradeCapableKit(t, fake)
	fake.write("status.json", status())
	record := &recorder{}
	lib := newLibrary(t, fake, record, time.Millisecond)
	lib.Refresh(t.Context())
	lib.setEngineMaintenanceRunning(true)
	waitFor(t, "enabled policy publication", func() bool {
		value := record.last().EngineAutoUpdateEnabled
		return value != nil && *value
	})
	for _, failed := range []bool{false, true} {
		handle := &bgPrefetchStageHandle{cancel: func() {}, done: make(chan struct{})}
		if failed {
			handle.cleanupErr = process.ErrCleanupUnconfirmed
		}
		if !lib.registerPrefetchStageHandle(handle) {
			t.Fatal("stage registration failed")
		}
		lib.finishPrefetchStage(handle, func() {})
		got := lib.Snapshot().EngineAutoUpdateEnabled
		if enabled := got != nil && *got; enabled == failed {
			t.Fatalf("cleanup failed=%t, snapshot enabled=%t", failed, enabled)
		}
		if lib.EngineAutoUpdateEnabled() == failed {
			t.Fatalf("cleanup failed=%t, effective policy mismatch", failed)
		}
		if failed {
			waitFor(t, "fenced policy publication", func() bool {
				value := record.last().EngineAutoUpdateEnabled
				return value == nil || !*value
			})
		}
	}
}

func TestJobCompletionRequiresAuthoritativeRefresh(t *testing.T) {
	for _, job := range []string{"load", "engine"} {
		for _, interrupted := range []string{"kit fence", "canceled", "tool generation"} {
			t.Run(job+"/"+interrupted, func(t *testing.T) {
				fake := newFakeTool(t)
				fake.write("status.json", status(model(testModel, "loaded")))
				lib := newLibrary(t, fake, &recorder{}, time.Millisecond)
				lib.Refresh(t.Context())
				lib.mu.Lock()
				since := lib.commits - 1
				lib.jobEndSeq++
				seq := lib.jobEndSeq
				lib.jobEnded[testModel] = seq
				lib.mu.Unlock()
				entered, release := make(chan struct{}), make(chan struct{})
				lib.withPiSettingsSync = func(fn func()) { close(entered); <-release; fn() }
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				refreshed := make(chan struct{})
				go func() { defer close(refreshed); lib.Refresh(ctx) }()
				<-entered
				var fence chan struct{}
				if interrupted == "kit fence" {
					fence = make(chan struct{})
					lib.mu.Lock()
					lib.kitSwitchDone = fence
					lib.mu.Unlock()
				} else if interrupted == "canceled" {
					cancel()
				} else {
					lib.toolHandle.Swap(lib.currentTool())
				}
				close(release)
				<-refreshed
				lib.mu.Lock()
				pending := lib.jobEnded[testModel] == seq
				lib.mu.Unlock()
				if !pending {
					t.Fatal("interrupted refresh cleared completion token")
				}
				waitCtx, stop := context.WithTimeout(t.Context(), 100*time.Millisecond)
				err := lib.waitLoaded(waitCtx, waitCtx, testModel, since, true)
				stop()
				if err == nil {
					t.Fatal("stale snapshot settled before post-job refresh")
				}
				if fence != nil {
					lib.mu.Lock()
					lib.kitSwitchDone = nil
					close(fence)
					lib.mu.Unlock()
				}
				lib.withPiSettingsSync = nil
				lib.refreshAfterJob(testModel, seq)
				lib.mu.Lock()
				_, pending = lib.jobEnded[testModel]
				lib.mu.Unlock()
				if pending {
					t.Fatal("authoritative refresh did not clear token")
				}
				if err := lib.waitLoaded(t.Context(), t.Context(), testModel, since, true); err != nil {
					t.Fatalf("post-job refresh did not settle: %v", err)
				}
			})
		}
	}
}

func TestCompletedJobsWaitForKitFenceBeforeSettling(t *testing.T) {
	for _, name := range []string{ActionLoad, ActionUpgradeEngine} {
		t.Run(name, func(t *testing.T) {
			fake := newFakeTool(t)
			writeEngineUpgradeCapableKit(t, fake)
			fake.write("status.json", status(modelWithEngineUpdate(testModel, "idle", true, "")))
			gatePath := filepath.Join(fake.state, "finish-job")
			if err := os.WriteFile(gatePath, []byte("1"), 0o600); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Remove(gatePath) })
			if name == ActionLoad {
				fake.script("load", fakeScript{Lines: []fakeLine{{Line: progressLine(testModel, "load", 0, 1)}, {WaitFile: "finish-job", Line: resultLine(testModel)}}, StatusAfter: mustJSONBytes(t, status(model(testModel, "loaded")))})
			} else {
				script := successfulEngineUpgrade()
				script.Lines[len(script.Lines)-1].WaitFile = "finish-job"
				fake.script("upgrade", script)
			}
			lib := newLibrary(t, fake, &recorder{}, time.Millisecond)
			lib.Refresh(t.Context())
			answer := make(chan struct{}, 1)
			go func() {
				lib.Act(t.Context(), Action{Name: name, Model: testModel}, time.Now().Add(15*time.Second))
				answer <- struct{}{}
			}()
			waitFor(t, "job process", func() bool {
				for _, call := range fake.calls() {
					if strings.HasPrefix(call, strings.TrimSuffix(name, "_engine")+" ") {
						return true
					}
				}
				return false
			})
			fence := make(chan struct{})
			lib.mu.Lock()
			lib.kitSwitchDone = fence
			lib.mu.Unlock()
			defer func() {
				lib.mu.Lock()
				if lib.kitSwitchDone == fence {
					lib.kitSwitchDone = nil
					close(fence)
				}
				lib.mu.Unlock()
			}()
			if err := os.Remove(gatePath); err != nil {
				t.Fatal(err)
			}
			waitFor(t, "job completion fence", func() bool { lib.mu.Lock(); defer lib.mu.Unlock(); return lib.jobEnded[testModel] != 0 })
			lib.mu.Lock()
			seq := lib.jobEnded[testModel]
			lib.mu.Unlock()
			time.Sleep(350 * time.Millisecond)
			lib.mu.Lock()
			stillPending := lib.jobEnded[testModel] == seq
			lib.kitSwitchDone = nil
			close(fence)
			lib.mu.Unlock()
			if !stillPending {
				t.Fatal("job settled while kit switch blocked status")
			}
			waitFor(t, "post-job status", func() bool { lib.mu.Lock(); defer lib.mu.Unlock(); return lib.jobEnded[testModel] == 0 })
			<-answer
		})
	}
}
