package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func TestForegroundActionsDoNotOverlapDrainingStage(t *testing.T) {
	fake := newFakeTool(t)
	writeEngineUpgradeCapableKit(t, fake)
	fake.write("status.json", status(modelWithEngineUpdate(testModel, "idle", true, "")))
	fake.write("hold-stage", true)
	fake.script("upgrade-stage", fakeScript{Lines: []fakeLine{{WaitFile: "hold-stage", Line: json.RawMessage(`{"event":"result","ok":true}`)}}})
	lib := newLibrary(t, fake, &recorder{}, time.Millisecond)
	lib.Refresh(t.Context())
	cmd := fake.tool.command(map[string]string{"LOCALMODELS_FAKE_TOOL": "1"}, Action{Name: ActionUpgradeEngine, Model: testModel, StageOnly: true})
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { _ = cmd.Wait(); close(done) }()
	handle := &bgPrefetchStageHandle{cancel: func() {}, done: done}
	lib.prefetchStage.mu.Lock()
	lib.prefetchStage.activeHandle = handle
	lib.prefetchStage.mu.Unlock()
	defer func() {
		_ = cmd.Process.Kill()
		<-done
		lib.prefetchStage.mu.Lock()
		lib.prefetchStage.activeHandle = nil
		lib.prefetchStage.mu.Unlock()
		_ = os.Remove(filepath.Join(fake.state, "hold-stage"))
	}()
	waitFor(t, "staging child start", func() bool { return len(fake.calls()) > 0 })
	for _, action := range []Action{{Name: ActionLoad, Model: testModel}, {Name: ActionRemove, Model: testModel}, {Name: ActionUpgradeEngine, Model: testModel}} {
		t.Run(action.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
			defer cancel()
			refusal, answered := lib.Act(ctx, action, time.Now().Add(200*time.Millisecond))
			if answered && (refusal == nil || refusal.Code != CodeModelBusy) {
				t.Fatalf("unexpected answer: %+v", refusal)
			}
			waitFor(t, "pre-launch reservation release", func() bool { lib.mu.Lock(); defer lib.mu.Unlock(); return lib.activePreLaunch == 0 })
			select {
			case <-done:
				t.Fatal("staging child exited before the test released it")
			default:
			}
			calls := strings.Join(fake.calls(), "\n")
			if strings.Contains(calls, "load ") || strings.Contains(calls, "remove ") || strings.Count(calls, "upgrade ") != 1 {
				t.Fatalf("conflicting tool call while staging drains: %s", calls)
			}
		})
	}
	refusal, answered := lib.Act(t.Context(), Action{Name: ActionRemove, Model: testModel}, time.Now().Add(12*time.Second))
	if !answered || refusal == nil || refusal.Code != CodeModelBusy {
		t.Fatalf("preemption timeout: answered=%t refusal=%+v", answered, refusal)
	}
	if strings.Contains(strings.Join(fake.calls(), "\n"), "remove ") {
		t.Fatal("remove launched after preemption timed out")
	}
	if err := os.Remove(filepath.Join(fake.state, "hold-stage")); err != nil {
		t.Fatal(err)
	}
	<-done
	fake.script("remove", fakeScript{Lines: []fakeLine{{Line: resultLine(testModel)}}})
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	refusal, answered = lib.Act(ctx, Action{Name: ActionRemove, Model: testModel}, time.Now().Add(15*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("remove after staging drained: answered=%t refusal=%+v", answered, refusal)
	}
	if !strings.Contains(strings.Join(fake.calls(), "\n"), "remove ") {
		t.Fatal("remove did not launch after staging drained")
	}
}

func TestUnconfirmedStagingCleanupKeepsForegroundFenced(t *testing.T) {
	fake := newFakeTool(t)
	writeEngineUpgradeCapableKit(t, fake)
	fake.write("status.json", status(modelWithEngineUpdate(testModel, "idle", true, "")))
	lib := newLibrary(t, fake, &recorder{}, time.Millisecond)
	lib.Refresh(t.Context())
	done := make(chan struct{})
	close(done)
	handle := &bgPrefetchStageHandle{cancel: func() {}, done: done, cleanupErr: process.ErrCleanupUnconfirmed}
	lib.prefetchStage.mu.Lock()
	lib.prefetchStage.activeHandle = handle
	lib.prefetchStage.mu.Unlock()
	for range 2 {
		if err := lib.CancelBackgroundEnginePrefetch(t.Context()); !errors.Is(err, process.ErrCleanupUnconfirmed) {
			t.Fatalf("cleanup error = %v", err)
		}
		refusal, answered := lib.Act(t.Context(), Action{Name: ActionRemove, Model: testModel}, time.Now().Add(3*time.Second))
		if !answered || refusal == nil || refusal.Code != CodeModelBusy {
			t.Fatalf("unconfirmed cleanup admitted remove: %+v", refusal)
		}
		if strings.Contains(strings.Join(fake.calls(), "\n"), "remove ") {
			t.Fatal("remove started after unconfirmed cleanup")
		}
	}
	if lib.registerPrefetchStageHandle(&bgPrefetchStageHandle{cancel: func() {}, done: make(chan struct{})}) {
		t.Fatal("new staging started after unconfirmed cleanup")
	}
}

func TestUnconfirmedStagingCleanupFencesIdleSwitch(t *testing.T) {
	row := modelWithEngineUpdate(testModel, "loaded", true, "")
	row["engine_update"].(map[string]any)["staged_ready"] = true
	fake, lib, _, advance := maintenanceLibrary(t, "1.1", row)
	lib.setStagedEngine(testModel, testEngineVersion)
	fake.script("upgrade", successfulEngineUpgrade())
	done := make(chan struct{})
	close(done)
	lib.prefetchStage.mu.Lock()
	lib.prefetchStage.activeHandle = &bgPrefetchStageHandle{cancel: func() {}, done: done, cleanupErr: process.ErrCleanupUnconfirmed}
	lib.prefetchStage.mu.Unlock()
	advance(backgroundEngineSwitchCooldown)
	lib.sweepIdleEngines(t.Context(), t.Context(), nil)
	if len(upgrades(fake)) != 0 {
		t.Fatalf("idle switch started after unconfirmed staging cleanup: %v", upgrades(fake))
	}
}
