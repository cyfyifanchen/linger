package localmodels

import (
	"context"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type snapshotDelivery struct {
	snapshot wire.LocalModelsSnapshot
	publish  func(wire.LocalModelsSnapshot)
	done     chan struct{}
}

// Callers hold publishMu and pass an independent copy of the catalog.
// A stalled Gateway writer retains at most one in-flight and one pending
// snapshot. It cannot hold up a status commit or Library.Close.
func (l *Library) queueSnapshotLocked(snapshot wire.LocalModelsSnapshot) {
	if l.pendingSnapshot != nil {
		l.pendingSnapshot.snapshot = snapshot
		return
	}
	next := &snapshotDelivery{snapshot: snapshot, publish: l.publish, done: make(chan struct{})}
	if l.delivering == nil {
		l.delivering = next.done
		go l.deliverSnapshots(next)
	} else {
		l.pendingSnapshot = next
	}
}

func (l *Library) deliverSnapshots(next *snapshotDelivery) {
	for next != nil {
		if l.ctx.Err() == nil {
			next.publish(next.snapshot)
		}
		l.publishMu.Lock()
		close(next.done)
		next = l.pendingSnapshot
		l.pendingSnapshot = nil
		l.delivering = nil
		if next != nil {
			l.delivering = next.done
		}
		l.publishMu.Unlock()
	}
}

// Explicit command replies follow delivery of their refreshed catalog.
// Wait outside refresh and publication locks so other models can progress.
func (l *Library) waitForSnapshotDelivery(ctx context.Context) {
	l.publishMu.Lock()
	done := l.delivering
	if l.pendingSnapshot != nil {
		done = l.pendingSnapshot.done
	}
	l.publishMu.Unlock()
	if done != nil {
		if ctx == nil {
			ctx = l.ctx
		}
		timer := time.NewTimer(2 * time.Second)
		defer timer.Stop()
		select {
		case <-ctx.Done():
		case <-timer.C:
		case <-done:
		}
	}
}
