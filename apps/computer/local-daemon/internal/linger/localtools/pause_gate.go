package localtools

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"time"
)

const defaultMaxPauseBudget = 10 * time.Minute

var (
	errPauseBudgetExceeded = codedError("COMPUTER_USER_TOOK_OVER", "user pause exceeded the maximum 10-minute takeover budget")
	errPauseUnavailable    = codedError("COMPUTER_PAUSE_UNAVAILABLE", "pause is unavailable for this operation")
)

// pauseGate coordinates lock-free tool-boundary suspension when the user clicks
// Pause in the macOS floating PiP panel. It uses only a leaf mutex that never
// calls external callbacks or acquires other daemon locks, and releases its
// mutex before blocking in Wait.
type pauseGate struct {
	mu          sync.Mutex
	paused      bool
	closed      bool
	resumedCh   chan struct{}
	stateCh     chan struct{}
	pausedAt    time.Time
	totalPaused time.Duration
	maxPause    time.Duration
	now         func() time.Time
	revision    atomic.Uint64
}

func newPauseGate(maxPause time.Duration) *pauseGate {
	if maxPause <= 0 {
		maxPause = defaultMaxPauseBudget
	}
	return &pauseGate{
		stateCh:  make(chan struct{}),
		maxPause: maxPause,
		now:      time.Now,
	}
}

func (g *pauseGate) IsPaused() bool {
	if g == nil {
		return false
	}
	g.mu.Lock()
	paused := g.paused && !g.closed
	g.mu.Unlock()
	return paused
}

// Revision increments every time the user resumes from a pause, allowing
// callers to detect that the window state may have changed during takeover.
func (g *pauseGate) Revision() uint64 {
	if g == nil {
		return 0
	}
	return g.revision.Load()
}

// State returns whether the gate is currently paused, the remaining cumulative
// pause budget, and whether the gate has been closed.
func (g *pauseGate) State() (paused bool, remaining time.Duration, closed bool) {
	if g == nil {
		return false, 0, true
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.closed {
		return false, 0, true
	}
	return g.paused, g.remainingLocked(g.now()), false
}

func (g *pauseGate) remainingLocked(now time.Time) time.Duration {
	elapsed := time.Duration(0)
	if g.paused && !g.pausedAt.IsZero() && now.After(g.pausedAt) {
		elapsed = now.Sub(g.pausedAt)
	}
	rem := g.maxPause - g.totalPaused - elapsed
	if rem < 0 {
		return 0
	}
	return rem
}

// TrySetPaused transitions the pause state and returns the resulting paused
// flag and remaining cumulative pause budget. Pausing when the gate is closed
// returns errPauseUnavailable; pausing with no remaining budget returns
// errPauseBudgetExceeded without entering the paused state.
func (g *pauseGate) TrySetPaused(paused bool) (bool, time.Duration, error) {
	if g == nil {
		return false, 0, errPauseUnavailable
	}
	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		return false, 0, errPauseUnavailable
	}
	now := g.now()
	if g.paused == paused {
		rem := g.remainingLocked(now)
		g.mu.Unlock()
		return paused, rem, nil
	}
	if paused {
		rem := g.remainingLocked(now)
		if rem <= 0 {
			g.mu.Unlock()
			return false, 0, errPauseBudgetExceeded
		}
		g.paused = true
		g.pausedAt = now
		g.resumedCh = make(chan struct{})
	} else {
		if !g.pausedAt.IsZero() && now.After(g.pausedAt) {
			g.totalPaused += now.Sub(g.pausedAt)
		}
		g.pausedAt = time.Time{}
		g.paused = false
		g.revision.Add(1)
		if g.resumedCh != nil {
			close(g.resumedCh)
			g.resumedCh = nil
		}
	}
	rem := g.remainingLocked(now)
	oldState := g.stateCh
	g.stateCh = make(chan struct{})
	g.mu.Unlock()
	if oldState != nil {
		close(oldState)
	}
	return paused, rem, nil
}

// SetPaused toggles the pause state and wakes waiters or budget trackers.
func (g *pauseGate) SetPaused(paused bool) {
	if g == nil {
		return
	}
	_, _, _ = g.TrySetPaused(paused)
}

// Close releases all blocked waiters and stops future pauses.
func (g *pauseGate) Close() {
	if g == nil {
		return
	}
	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		return
	}
	g.closed = true
	g.paused = false
	resumedCh := g.resumedCh
	g.resumedCh = nil
	stateCh := g.stateCh
	g.stateCh = nil
	g.mu.Unlock()
	if resumedCh != nil {
		close(resumedCh)
	}
	if stateCh != nil {
		close(stateCh)
	}
}

func (g *pauseGate) snapshotState() (paused bool, closed bool, stateCh chan struct{}) {
	g.mu.Lock()
	paused = g.paused
	closed = g.closed
	stateCh = g.stateCh
	g.mu.Unlock()
	return paused, closed, stateCh
}

// Wait blocks without holding any locks while the gate is paused. It returns
// resumed=true when the user clicked Resume (so the caller can refresh window
// snapshots and invalidate pre-pause tokens), or an error if ctx cancels or
// the cumulative pause budget expires.
func (g *pauseGate) Wait(ctx context.Context) (time.Duration, bool, error) {
	if g == nil {
		return 0, false, nil
	}
	var waited time.Duration
	resumedAny := false
	for {
		g.mu.Lock()
		if g.closed || !g.paused {
			g.mu.Unlock()
			return waited, resumedAny, nil
		}
		ch := g.resumedCh
		now := g.now()
		elapsedInPause := time.Duration(0)
		if !g.pausedAt.IsZero() && now.After(g.pausedAt) {
			elapsedInPause = now.Sub(g.pausedAt)
		}
		remaining := g.maxPause - g.totalPaused - elapsedInPause
		g.mu.Unlock()

		if remaining <= 0 {
			return waited, false, errPauseBudgetExceeded
		}
		start := g.now()
		timer := time.NewTimer(remaining)
		select {
		case <-ch:
			timer.Stop()
			if d := g.now().Sub(start); d > 0 {
				waited += d
			}
			g.mu.Lock()
			closed := g.closed
			g.mu.Unlock()
			if closed {
				if err := ctx.Err(); err != nil {
					return waited, false, err
				}
				return waited, false, nil
			}
			resumedAny = true
		case <-ctx.Done():
			timer.Stop()
			if d := g.now().Sub(start); d > 0 {
				waited += d
			}
			return waited, false, ctx.Err()
		case <-timer.C:
			if d := g.now().Sub(start); d > 0 {
				waited += d
			}
			return waited, false, errPauseBudgetExceeded
		}
	}
}

type pauseBudgetTimer interface {
	Chan() <-chan time.Time
	Stop() bool
}

type realPauseBudgetTimer struct {
	t *time.Timer
}

func (r realPauseBudgetTimer) Chan() <-chan time.Time { return r.t.C }
func (r realPauseBudgetTimer) Stop() bool             { return r.t.Stop() }

type pauseBudgetClock struct {
	now         func() time.Time
	newTimer    func(time.Duration) pauseBudgetTimer
	onStepArmed func(paused bool, limit time.Duration)
}

func defaultPauseBudgetClock() pauseBudgetClock {
	return pauseBudgetClock{
		now: time.Now,
		newTimer: func(d time.Duration) pauseBudgetTimer {
			return realPauseBudgetTimer{t: time.NewTimer(d)}
		},
	}
}

type pauseBudgetContext struct {
	context.Context
	mu              sync.Mutex
	activeDeadline  time.Time
	activeRemaining time.Duration
	paused          bool
	now             func() time.Time
}

func (c *pauseBudgetContext) Err() error {
	err := c.Context.Err()
	if err == nil {
		return nil
	}
	if errors.Is(context.Cause(c.Context), context.DeadlineExceeded) {
		return context.DeadlineExceeded
	}
	return err
}

func (c *pauseBudgetContext) Deadline() (time.Time, bool) {
	c.mu.Lock()
	paused := c.paused
	rem := c.activeRemaining
	activeDL := c.activeDeadline
	nowFn := c.now
	c.mu.Unlock()

	if nowFn == nil {
		nowFn = time.Now
	}
	var computed time.Time
	if paused {
		computed = nowFn().Add(rem)
	} else {
		computed = activeDL
	}
	if parentDL, ok := c.Context.Deadline(); ok && parentDL.Before(computed) {
		return parentDL, true
	}
	return computed, true
}

// pauseAwareBudgetContext enforces activeBudget only while gate is unpaused and
// allows cumulative pauses up to maxPause (default 10 minutes) without killing
// an in-flight ui_exec sandbox. When gate is nil it falls back to
// context.WithTimeout with zero extra goroutines.
func pauseAwareBudgetContext(parent context.Context, activeBudget, maxPause time.Duration, gate *pauseGate) (context.Context, context.CancelFunc) {
	return pauseAwareBudgetContextWithClock(parent, activeBudget, maxPause, gate, defaultPauseBudgetClock())
}

func pauseAwareBudgetContextWithClock(parent context.Context, activeBudget, maxPause time.Duration, gate *pauseGate, clk pauseBudgetClock) (context.Context, context.CancelFunc) {
	if gate == nil {
		return context.WithTimeout(parent, activeBudget)
	}
	if maxPause <= 0 {
		maxPause = defaultMaxPauseBudget
	}
	if clk.now == nil {
		clk.now = time.Now
	}
	if clk.newTimer == nil {
		clk.newTimer = defaultPauseBudgetClock().newTimer
	}
	base, cancelCause := context.WithCancelCause(parent)
	now := clk.now()
	pctx := &pauseBudgetContext{
		Context:         base,
		activeDeadline:  now.Add(activeBudget),
		activeRemaining: activeBudget,
		now:             clk.now,
	}
	done := make(chan struct{})
	var stopOnce sync.Once
	cancel := func() {
		stopOnce.Do(func() {
			cancelCause(context.Canceled)
			close(done)
		})
	}
	go func() {
		remActive := activeBudget
		remPause := maxPause
		for {
			paused, closed, stateCh := gate.snapshotState()
			if closed {
				paused = false
			}
			stepStart := clk.now()
			pctx.mu.Lock()
			pctx.paused = paused
			pctx.activeRemaining = remActive
			if !paused {
				pctx.activeDeadline = stepStart.Add(remActive)
			}
			pctx.mu.Unlock()

			limit := remActive
			timeoutErr := context.DeadlineExceeded
			if paused {
				limit = remPause
				timeoutErr = errPauseBudgetExceeded
			}
			if limit <= 0 {
				cancelCause(timeoutErr)
				return
			}
			timer := clk.newTimer(limit)
			if clk.onStepArmed != nil {
				clk.onStepArmed(paused, limit)
			}
			if stateCh == nil {
				select {
				case <-timer.Chan():
					cancelCause(timeoutErr)
					return
				case <-done:
					timer.Stop()
					return
				case <-base.Done():
					timer.Stop()
					return
				}
			}
			select {
			case <-timer.Chan():
				cancelCause(timeoutErr)
				return
			case <-done:
				timer.Stop()
				return
			case <-base.Done():
				timer.Stop()
				return
			case <-stateCh:
				timer.Stop()
				elapsed := clk.now().Sub(stepStart)
				if elapsed > 0 {
					if paused {
						remPause -= elapsed
					} else {
						remActive -= elapsed
					}
				}
			}
		}
	}()
	return pctx, cancel
}
