package localmodels

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestKitSwitchFencesVoiceCLIAndEngineLeases(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "loaded")))
	lib := newLibrary(t, fake, &recorder{}, 10*time.Millisecond)
	lib.Refresh(t.Context())
	u := NewKitUpdater(KitUpdaterOptions{ToolHandle: lib.ToolHandle(), Library: lib, StateDirectory: fake.state})
	defer u.Close()
	begin := func() (func(), error) {
		lib.lifecycleMu.Lock()
		defer lib.lifecycleMu.Unlock()
		return u.beginKitSwitchLocked(t.Context(), true)
	}
	cliDone, err := lib.toolHandle.reserveVoice(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if done, err := begin(); err == nil {
		done()
		t.Fatal("voice CLI did not fence kit switch")
	}
	cliDone()
	requestDone, err := lib.toolHandle.reserveVoiceRequest(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer requestDone()
	leaseDone := lib.AcquireUse(testPiModel)
	if leaseDone == nil {
		t.Fatal("initial inference lease refused")
	}
	if done, err := begin(); err == nil {
		done()
		t.Fatal("unified switch did not drain active inference")
	}
	leaseDone()
	done, err := begin()
	if err != nil {
		t.Fatalf("resident inference should not block kit switch: %v", err)
	}
	if release := lib.AcquireUse(testPiModel); release != nil {
		release()
		t.Fatal("new lease entered during kit switch")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	if release, err := lib.toolHandle.reserveVoice(ctx); err == nil {
		release()
		t.Fatal("new voice CLI entered during kit switch")
	}
	done()
	if release := lib.AcquireUse(testPiModel); release == nil {
		t.Fatal("lease remained fenced")
	} else {
		release()
	}
}

func TestKitSwitchRejectsLiveVoiceDiskJobs(t *testing.T) {
	for _, kind := range []string{sidecarKindSpeech, sidecarKindTts} {
		t.Run(kind, func(t *testing.T) {
			fake := newFakeTool(t)
			lib := newLibrary(t, fake, &recorder{}, time.Millisecond)
			u := NewKitUpdater(KitUpdaterOptions{ToolHandle: lib.ToolHandle(), Library: lib, StateDirectory: fake.state})
			defer u.Close()
			pid := os.Getpid()
			writeDiskJobFiles(t, fake.state, kind, "voice-model", map[string]any{"kind": "download", "model": "voice-model", "pid": pid}, pid, currentTestProcessIdentity(t))
			lib.lifecycleMu.Lock()
			done, err := u.beginKitSwitchLocked(context.Background(), false)
			lib.lifecycleMu.Unlock()
			if err == nil {
				done()
				t.Fatal("live voice disk job did not fence kit switch")
			}
		})
	}
}

func TestBeginKitSwitchCancelsInflightRefresh(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "loaded")))
	gate := filepath.Join(fake.state, "status-wait")
	if err := os.WriteFile(gate, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(gate) })
	lib := newLibrary(t, fake, &recorder{}, time.Millisecond)
	u := NewKitUpdater(KitUpdaterOptions{ToolHandle: lib.ToolHandle(), Library: lib, StateDirectory: fake.state})
	defer u.Close()

	refreshDone := make(chan struct{})
	go func() {
		defer close(refreshDone)
		lib.Refresh(t.Context())
	}()
	waitFor(t, "inflight refresh entered tool", func() bool {
		_, err := os.Stat(filepath.Join(fake.state, "status-entered"))
		return err == nil
	})
	lib.lifecycleMu.Lock()
	releaseFence, err := u.beginKitSwitchLocked(t.Context(), false)
	lib.lifecycleMu.Unlock()
	if err != nil {
		t.Fatalf("beginKitSwitchLocked failed: %v", err)
	}
	defer releaseFence()

	select {
	case <-refreshDone:
	case <-time.After(3 * time.Second):
		t.Fatal("beginKitSwitchLocked did not cancel inflight old-tool Refresh")
	}
}

func TestKitUpdaterWaitsForTransientVoiceCLIBeforeActivation(t *testing.T) {
	fake := newFakeTool(t)
	lib := newLibrary(t, fake, &recorder{}, time.Millisecond)
	u := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:      lib.ToolHandle(),
		Library:         lib,
		StateDirectory:  fake.state,
		JobWaitTimeout:  2 * time.Second,
		JobPollInterval: 5 * time.Millisecond,
	})
	defer u.Close()

	cliDone, err := lib.toolHandle.reserveVoice(t.Context())
	if err != nil {
		t.Fatal(err)
	}

	deadline := u.now().Add(u.jobWaitTimeout)
	waitErr := make(chan error, 1)
	go func() {
		waitErr <- u.waitForActiveJobs(t.Context(), deadline)
	}()
	waitFor(t, "updater entered waiting_for_jobs on transient voice CLI", func() bool {
		return u.Status().State == KitUpdateStateWaitingForJobs
	})
	cliDone()
	if err := <-waitErr; err != nil {
		t.Fatalf("waitForActiveJobs failed on transient voice CLI: %v", err)
	}

	// Repeat for waitForUnifiedIdle with a fresh voice CLI reservation.
	cliDone2, err := lib.toolHandle.reserveVoice(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	u.updateStatus(func(s *KitUpdateStatus) { s.State = KitUpdateStateIdle })
	unifiedErr := make(chan error, 1)
	go func() {
		unifiedErr <- u.waitForUnifiedIdle(t.Context(), deadline)
	}()
	waitFor(t, "updater entered waiting_for_jobs in waitForUnifiedIdle", func() bool {
		return u.Status().State == KitUpdateStateWaitingForJobs
	})
	cliDone2()
	if err := <-unifiedErr; err != nil {
		t.Fatalf("waitForUnifiedIdle failed on transient voice CLI: %v", err)
	}
	lib.lifecycleMu.Lock()
	releaseFence, err := u.beginKitSwitchLocked(t.Context(), true)
	lib.lifecycleMu.Unlock()
	if err != nil {
		t.Fatalf("beginKitSwitchLocked after waitForActiveJobs returned busy: %v", err)
	}
	releaseFence()
}

func TestVoiceRunToolSnapshotMatchesPostFenceKit(t *testing.T) {
	kit1 := newFakeTool(t)
	kit2 := newFakeTool(t)
	kit2.write("speech-status.json", map[string]any{
		"schema":       "localmodels.speech-status/v1",
		"tool_version": "0.2.99",
		"runtime":      map[string]any{"state": "stopped"},
		"models":       []any{},
	})
	kit2.write("tts-status.json", map[string]any{
		"schema":       "localmodels.tts-status/v1",
		"tool_version": "0.2.99",
		"runtime":      map[string]any{"state": "stopped"},
		"models":       []any{},
	})
	env := map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "LOCALMODELS_STATE": kit2.state}
	handle := NewToolHandle(&kit1.tool)
	speech := NewSpeech(SpeechOptions{ToolHandle: handle, Environment: env})
	defer speech.Close()
	tts := NewTts(TtsOptions{ToolHandle: handle, Environment: env})
	defer tts.Close()

	resume, ok := handle.voice.pauseKitIfIdle()
	if !ok {
		t.Fatal("expected idle voice pause")
	}
	speechDone := make(chan struct{})
	ttsDone := make(chan struct{})
	go func() {
		defer close(speechDone)
		speech.Refresh(t.Context())
	}()
	go func() {
		defer close(ttsDone)
		tts.Refresh(t.Context())
	}()
	waitFor(t, "speech and tts blocked on voice fence", func() bool {
		return handle.voice.waiterCount() == 2
	})
	handle.Swap(&kit2.tool)
	resume()

	<-speechDone
	<-ttsDone

	if got := kit2.tool.CachedVersion(); got != "0.2.99" {
		t.Fatalf("kit2 CachedVersion = %q, want 0.2.99 (kit1=%q)", got, kit1.tool.CachedVersion())
	}
	if got := kit1.tool.CachedVersion(); got != "" {
		t.Fatalf("old kit1 erroneously cached version %q from post-swap kit2 run", got)
	}
	_, kit2Gen := handle.Snapshot()
	speech.mu.Lock()
	gotSpeechGen, gotSpeechSupport := speech.probedToolGen, speech.speechSupport
	speech.mu.Unlock()
	if gotSpeechGen != kit2Gen || gotSpeechSupport != speechSupportYes {
		t.Fatalf("speech support cache = (gen=%d, support=%v), want (gen=%d, yes)", gotSpeechGen, gotSpeechSupport, kit2Gen)
	}
	tts.mu.Lock()
	gotTtsGen, gotTtsSupport := tts.probedToolGen, tts.ttsSupport
	tts.mu.Unlock()
	if gotTtsGen != kit2Gen || gotTtsSupport != speechSupportYes {
		t.Fatalf("tts support cache = (gen=%d, support=%v), want (gen=%d, yes)", gotTtsGen, gotTtsSupport, kit2Gen)
	}
}
