package localmodels

import (
	"context"
)

func (l *Library) waitForKitSwitch(ctx context.Context) error {
	l.mu.Lock()
	done := l.kitSwitchDone
	l.mu.Unlock()
	if done == nil {
		return ctx.Err()
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-l.ctx.Done():
		return l.ctx.Err()
	case <-done:
		return ctx.Err()
	}
}
