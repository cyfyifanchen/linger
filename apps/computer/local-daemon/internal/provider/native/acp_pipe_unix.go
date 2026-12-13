//go:build unix

package native

import (
	"context"
	"io"
	"os"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const antigravityPipeSyncTimeout = 250 * time.Millisecond

// acpPipeReader wraps the ACP stdout pipe so out-of-band HTTP hooks can wait
// until every frame already written to the pipe has been read and dispatched
// before inspecting or resetting turn state.
type acpPipeReader struct {
	file        *os.File
	raw         syscall.RawConn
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
	raw, err := file.SyscallConn()
	if err != nil {
		return &acpPipeReader{file: file, changed: make(chan struct{})}
	}
	return &acpPipeReader{file: file, raw: raw, changed: make(chan struct{})}
}

func (r *acpPipeReader) Read(p []byte) (int, error) {
	r.setIdle()
	if r.raw == nil {
		n, err := r.file.Read(p)
		if n > 0 {
			r.setBusy()
		}
		if err != nil && n == 0 {
			r.markClosed()
		}
		return n, err
	}
	var (
		n       int
		readErr error
	)
	ctrlErr := r.raw.Read(func(fd uintptr) bool {
		r.mu.Lock()
		for {
			n, readErr = unix.Read(int(fd), p)
			if readErr != unix.EINTR {
				break
			}
		}
		if readErr == unix.EAGAIN || readErr == unix.EWOULDBLOCK {
			r.mu.Unlock()
			return false
		}
		if n > 0 {
			r.busy = true
		}
		r.mu.Unlock()
		return true
	})
	if ctrlErr != nil {
		r.markClosed()
		return 0, ctrlErr
	}
	if n == 0 && readErr == nil {
		r.markClosed()
		return 0, io.EOF
	}
	if readErr != nil {
		if n < 0 {
			n = 0
		}
		r.markClosed()
		return n, readErr
	}
	return n, nil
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

func (r *acpPipeReader) hasPendingBytesLocked() (bool, bool) {
	if r.raw == nil {
		return false, false
	}
	var (
		hasPending bool
		pollErr    error
	)
	ctrlErr := r.raw.Control(func(fd uintptr) {
		fds := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
		for {
			var n int
			n, pollErr = unix.Poll(fds, 0)
			if pollErr != unix.EINTR {
				hasPending = n > 0 && fds[0].Revents&unix.POLLIN != 0
				break
			}
		}
	})
	if ctrlErr != nil || pollErr != nil {
		return false, false
	}
	return hasPending, true
}

// Drain waits until the ACP reader is idle and the kernel pipe buffer holds no
// unread bytes, bounded by ctx and antigravityPipeSyncTimeout.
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
	for {
		r.mu.Lock()
		if r.closed {
			r.mu.Unlock()
			return
		}
		if !r.busy {
			hasPending, ok := r.hasPendingBytesLocked()
			if !ok || !hasPending {
				r.mu.Unlock()
				return
			}
		}
		waitCh := r.changed
		busy := r.busy
		r.mu.Unlock()

		if busy {
			select {
			case <-waitCh:
			case <-ctx.Done():
				return
			case <-deadline.C:
				return
			}
			continue
		}

		// The kernel pipe has unread bytes waiting for the netpoller to wake
		// the reader goroutine; wait for its dispatch cycle to finish.
		timer := time.NewTimer(time.Millisecond)
		select {
		case <-waitCh:
			timer.Stop()
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return
		case <-deadline.C:
			timer.Stop()
			return
		}
	}
}
