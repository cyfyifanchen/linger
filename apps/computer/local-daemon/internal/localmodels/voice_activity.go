package localmodels

import (
	"context"
	"errors"
	"sync"
)

// Engine switches fence all voice work; kit switches fence only kit CLI work.
type voiceActivity struct {
	mu        sync.Mutex
	active    int
	cli       int
	waiters   int
	resume    chan struct{}
	kitResume chan struct{}
}

func (h *ToolHandle) reserveVoice(ctx context.Context) (func(), error) {
	return h.reserveVoiceWork(ctx, true)
}

func (h *ToolHandle) reserveVoiceRequest(ctx context.Context) (func(), error) {
	return h.reserveVoiceWork(ctx, false)
}

func (h *ToolHandle) reserveVoiceWork(ctx context.Context, cli bool) (func(), error) {
	if h == nil {
		return func() {}, nil
	}
	v := &h.voice
	for {
		v.mu.Lock()
		resume := v.resume
		if resume == nil && cli {
			resume = v.kitResume
		}
		if resume == nil {
			v.active++
			if cli {
				v.cli++
			}
			v.mu.Unlock()
			return func() { v.release(cli) }, nil
		}
		v.waiters++
		v.mu.Unlock()
		select {
		case <-ctx.Done():
			v.mu.Lock()
			v.waiters--
			v.mu.Unlock()
			return nil, ctx.Err()
		case <-resume:
			v.mu.Lock()
			v.waiters--
			v.mu.Unlock()
		}
	}
}

// The action already owns a reservation when it hands off a child.
func (v *voiceActivity) retainChild() {
	v.mu.Lock()
	v.active++
	v.cli++
	v.mu.Unlock()
}

func (v *voiceActivity) release(cli bool) {
	v.mu.Lock()
	v.active--
	if cli {
		v.cli--
	}
	v.mu.Unlock()
}

func (v *voiceActivity) count() int {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.active
}

func (v *voiceActivity) cliCount() int {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.cli
}

func (v *voiceActivity) waiterCount() int {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.waiters
}

func (v *voiceActivity) pauseIfIdle() (func(), bool) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.active > 0 || v.resume != nil || v.kitResume != nil {
		return nil, false
	}
	v.resume = make(chan struct{})
	return func() {
		v.mu.Lock()
		close(v.resume)
		v.resume = nil
		v.mu.Unlock()
	}, true
}

func (v *voiceActivity) pauseKitIfIdle() (func(), bool) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.cli > 0 || v.resume != nil || v.kitResume != nil {
		return nil, false
	}
	v.kitResume = make(chan struct{})
	return func() {
		v.mu.Lock()
		close(v.kitResume)
		v.kitResume = nil
		v.mu.Unlock()
	}, true
}

// beginKitSwitchLocked fences new tool jobs while the caller owns lifecycleMu.
func (u *KitUpdater) beginKitSwitchLocked(ctx context.Context, drainInference bool) (func(), error) {
	if err := ctx.Err(); err != nil {
		return nil, &liveVerifyAbortError{code: "canceled", err: err}
	}
	resume, idle := u.toolHandle.voice.pauseKitIfIdle()
	if !idle || u.speech.ActiveJobCount()+u.tts.ActiveJobCount() != 0 ||
		hasAnyLiveSidecarDiskJob(u.stateDir, sidecarKindSpeech) || hasAnyLiveSidecarDiskJob(u.stateDir, sidecarKindTts) {
		if idle {
			resume()
		}
		return nil, &liveVerifyAbortError{code: "library_busy", err: errors.New("voice work started before activation")}
	}
	l := u.library
	if l == nil {
		return resume, nil
	}
	l.mu.Lock()
	busy := l.closed || l.stoppingCount > 0 || l.kitSwitchDone != nil || l.activeJobCountLocked() > 0
	if drainInference {
		for _, activity := range l.activity {
			busy = busy || activity != nil && activity.activeLeases > 0
		}
	}
	if busy {
		l.mu.Unlock()
		resume()
		return nil, &liveVerifyAbortError{code: "library_busy", err: errors.New("local model work started before activation")}
	}
	done := make(chan struct{})
	l.kitSwitchDone = done
	if l.cancelRefresh != nil {
		l.cancelRefresh()
	}
	l.wakeChangedLocked()
	l.mu.Unlock()
	return func() {
		l.mu.Lock()
		l.kitSwitchDone = nil
		close(done)
		l.wakeChangedLocked()
		l.mu.Unlock()
		resume()
	}, nil
}
