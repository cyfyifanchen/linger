//go:build !unix

package native

import (
	"context"
	"os"
	"runtime"
	"sync"
	"time"
)

const antigravityPipeSyncTimeout = 250 * time.Millisecond

// acpPipeReader tracks active ACP stdout frame dispatch so out-of-band HTTP
// hooks can wait for in-flight frame handling before mutating turn state.
type acpPipeReader struct {
	file        *os.File
	syncTimeout time.Duration

	mu      sync.Mutex
	busy    bool
	closed  bool
	changed chan struct{}
}

func newACPPipeReader(file *os.File) *acpPipeReader {
	if file == nil {
		return nil
	}
	return &acpPipeReader{file: file, changed: make(chan struct{})}
}

func (r *acpPipeReader) Read(p []byte) (int, error) {
	r.setIdle()
	n, err := r.file.Read(p)
	if n > 0 {
		r.setBusy()
	}
	if err != nil && n == 0 {
		r.markClosed()
	}
	return n, err
}

func (r *acpPipeReader) setBusy() {
	r.mu.Lock()
	r.busy = true
	r.mu.Unlock()
}

func (r *acpPipeReader) setIdle() {
	r.mu.Lock()
	if r.busy {
		r.busy = false
		close(r.changed)
		r.changed = make(chan struct{})
	}
	r.mu.Unlock()
}

func (r *acpPipeReader) markClosed() {
	if r == nil {
		return
	}
	r.mu.Lock()
	if !r.closed {
		r.closed = true
		r.busy = false
		close(r.changed)
		r.changed = make(chan struct{})
	}
	r.mu.Unlock()
}

// Drain waits for any in-flight ACP frame dispatch to finish, bounded by ctx
// and antigravityPipeSyncTimeout.
func (r *acpPipeReader) Drain(ctx context.Context) {
	if r == nil {
		return
	}
	timeout := r.syncTimeout
	if timeout <= 0 {
		timeout = antigravityPipeSyncTimeout
	}
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	runtime.Gosched()
	for {
		r.mu.Lock()
		if r.closed || !r.busy {
			r.mu.Unlock()
			return
		}
		waitCh := r.changed
		r.mu.Unlock()
		select {
		case <-waitCh:
		case <-ctx.Done():
			return
		case <-deadline.C:
			return
		}
	}
}
