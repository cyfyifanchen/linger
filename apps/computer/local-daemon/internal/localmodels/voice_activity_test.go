package localmodels

import (
	"context"
	"os"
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
