package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func actuatorCache(t *testing.T) string {
	t.Helper()
	// Darwin's temporary directory may start at the /var symlink.
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return root
}

func checkActuatorBusy(t *testing.T, cache string, busy bool) {
	t.Helper()
	lock, err := openDesktopActuator(cache)
	if lock != nil {
		if err := lock.Close(); err != nil {
			t.Fatal(err)
		}
	}
	if busy && !errors.Is(err, unix.EWOULDBLOCK) || !busy && err != nil {
		t.Fatalf("desktop busy=%v, lock error=%v", busy, err)
	}
}

func TestDesktopActuatorProcess(t *testing.T) {
	// Exercise the wire contract from a separate process using only flock.
	arg := os.Args[len(os.Args)-1]
	if arg == "locked" || arg == "released" {
		file, err := os.OpenFile(filepath.Join("com.simplexai.linger", "desktop-actuator.lock"), os.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer file.Close()
		err = unix.Flock(int(file.Fd()), unix.LOCK_EX|unix.LOCK_NB)
		if arg == "locked" && !errors.Is(err, unix.EWOULDBLOCK) || arg == "released" && err != nil {
			t.Fatalf("cross-process contention: %s, got %v", arg, err)
		}
		return
	}
	cache := actuatorCache(t)
	m, err := New(Options{StateDirectory: t.TempDir(), CuaPath: filepath.Join(cache, "driver")})
	if err != nil || m.actuator == nil {
		t.Fatalf("manager missing desktop lock: %v", err)
	}
	m.actuator.cacheDir = cache
	held, release, err := m.holdLane(t.Context(), desktopLane)
	if err != nil {
		t.Fatal(err)
	}
	_, nested, err := m.holdLane(held, desktopLane)
	if err != nil {
		t.Fatal(err)
	}
	nested()
	for _, state := range []string{"locked", "released"} {
		if state == "released" {
			release()
		}
		cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestDesktopActuatorProcess$", "--", state)
		cmd.Dir, cmd.Env = cache, []string{}
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%s: %v: %s", state, err, output)
		}
	}
}

func TestDesktopActuatorBeforeDriverAndAcrossBatch(t *testing.T) {
	cache := actuatorCache(t)
	marker := filepath.Join(t.TempDir(), "calls.jsonl")
	c := cuaFixtureSession(t, "window-view", marker)
	m := c.op.manager
	m.actuator = &desktopActuator{cacheDir: cache}
	other, err := openDesktopActuator(cache)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	flags, err := unix.FcntlInt(other.Fd(), unix.F_GETFD, 0)
	if err != nil || flags&unix.FD_CLOEXEC == 0 {
		t.Fatalf("lock may survive exec: flags=%v err=%v", flags, err)
	}
	batch := json.RawMessage(`{"actions":[{"tool":"scroll","pid":42,"window_id":7,"direction":"down"},{"tool":"scroll","pid":42,"window_id":7,"direction":"up"}]}`)
	if _, err := c.call(t.Context(), "run_actions", batch); !errors.Is(err, errNotSent) {
		t.Fatalf("busy desktop must reject the batch before dispatch: %v", err)
	}
	if len(m.lane(desktopLane)) != 0 || len(fixtureCalls(t, marker)) != 0 {
		t.Fatal("busy desktop leaked a local lane or reached the driver")
	}
	if rejected, _, err := m.holdLane(t.Context(), desktopLane); !errors.Is(err, errNotSent) || rejected.Value(laneHeld{desktopLane}) != nil {
		t.Fatalf("rejected call retained lane ownership: %v", err)
	}
	_, release, err := m.holdLane(t.Context(), browserLane("agent"))
	if err != nil {
		t.Fatal(err)
	}
	release()
	if err := other.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := c.call(t.Context(), "run_actions", batch); err != nil {
		t.Fatal(err)
	}
	checkActuatorBusy(t, cache, true)
	if _, err := c.call(t.Context(), "scroll", json.RawMessage(`{"pid":42,"window_id":7,"direction":"down"}`)); err != nil {
		t.Fatal(err)
	}
	checkActuatorBusy(t, cache, true)
	if err := c.drain(); err != nil {
		t.Fatal(err)
	}
	checkActuatorBusy(t, cache, false)
}

func TestDesktopActuatorWaitsForCancelledInput(t *testing.T) {
	cache := actuatorCache(t)
	marker := filepath.Join(t.TempDir(), "submitted")
	c := cuaFixtureSession(t, "delay", marker)
	c.op.manager.actuator = &desktopActuator{cacheDir: cache}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := c.call(ctx, "click", json.RawMessage(`{}`))
		done <- err
	}()
	for {
		if _, err := os.Stat(marker); err == nil {
			break
		}
		select {
		case err := <-done:
			t.Fatalf("fixture ended before dispatch: %v", err)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(time.Millisecond):
		}
	}
	cancel()
	if err := <-done; !errors.Is(err, errOutcomeUnknown) {
		t.Fatalf("cancelled action must be unresolved: %v", err)
	}
	checkActuatorBusy(t, cache, true)
	if err := c.drain(); err != nil {
		t.Fatal(err)
	}
	checkActuatorBusy(t, cache, false)
}

func TestDesktopActuatorRechecksPinnedInode(t *testing.T) {
	cache := actuatorCache(t)
	m := &Manager{actuator: &desktopActuator{cacheDir: cache}}
	if err := m.actuator.acquire(); err != nil {
		t.Fatal(err)
	}
	defer m.actuator.release()
	batch, finish, err := m.holdLane(t.Context(), desktopLane)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(cache, actuatorDirectory, actuatorFilename)
	if err := os.Rename(path, path+".old"); err != nil {
		t.Fatal(err)
	}
	checkActuatorBusy(t, cache, false)
	if _, release, err := m.holdLane(batch, desktopLane); !errors.Is(err, errNotSent) {
		if release != nil {
			release()
		}
		t.Errorf("obsolete lock allowed another batch step: %v", err)
	}
	finish()
	if _, release, err := m.holdLane(t.Context(), desktopLane); !errors.Is(err, errNotSent) {
		if release != nil {
			release()
		}
		t.Fatalf("obsolete lock allowed a new input: %v", err)
	}
}

func TestDesktopActuatorPhoneControl(t *testing.T) {
	cache := actuatorCache(t)
	b, page, r := testHandoff(t)
	h := b.current
	h.desktop = make(chan struct{}, 1)
	h.actuator = &desktopActuator{cacheDir: cache}
	other, err := openDesktopActuator(cache)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	if _, code := b.handle(t.Context(), r); code != 409 || h.hasDesktop || len(h.desktop) != 0 {
		t.Fatalf("busy claim: code=%d desktop=%t", code, h.hasDesktop)
	}
	if err := other.Close(); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, code := b.handle(t.Context(), r); code != 200 {
			t.Fatalf("claim failed: %d", code)
		}
	}
	checkActuatorBusy(t, cache, true)
	h.releaseInactive(time.Now().Add(phoneIdleLimit))
	checkActuatorBusy(t, cache, false)
	if _, code := b.handle(t.Context(), r); code != 200 {
		t.Fatalf("reclaim failed: %d", code)
	}
	checkActuatorBusy(t, cache, true)
	closed := false
	page.onClose = func() {
		checkActuatorBusy(t, cache, true)
		closed = true
	}
	b.revoke()
	if !closed {
		t.Fatal("released the desktop without ending the phone session")
	}
	checkActuatorBusy(t, cache, false)
}

func TestDesktopActuatorPhoneLosesReplacedLock(t *testing.T) {
	cache := actuatorCache(t)
	b, page, r := testHandoff(t)
	h := b.current
	h.desktop = make(chan struct{}, 1)
	h.actuator = &desktopActuator{cacheDir: cache}
	if _, code := b.handle(t.Context(), r); code != 200 {
		t.Fatalf("claim failed: %d", code)
	}
	r.Command = &takeoverCommand{Action: "frame", Lease: h.lease}
	if _, code := b.handle(t.Context(), r); code != 200 {
		t.Fatalf("frame failed: %d", code)
	}
	path := filepath.Join(cache, actuatorDirectory, actuatorFilename)
	if err := os.Rename(path, path+".old"); err != nil {
		t.Fatal(err)
	}
	r.Command = &takeoverCommand{Action: "text", Text: "test", Lease: h.lease, Version: h.version}
	if _, code := b.handle(t.Context(), r); code != 410 || page.writes != 0 || h.hasDesktop {
		t.Fatalf("obsolete phone lease: code=%d writes=%d desktop=%t", code, page.writes, h.hasDesktop)
	}
}

func TestDesktopActuatorRefusesUnsafePaths(t *testing.T) {
	for _, shape := range []string{"ancestor-link", "directory-link", "file-link", "hardlink", "public-dir", "public-file", "fifo"} {
		t.Run(shape, func(t *testing.T) {
			cache := actuatorCache(t)
			dir := filepath.Join(cache, actuatorDirectory)
			path := filepath.Join(dir, actuatorFilename)
			if err := os.Mkdir(dir, 0700); err != nil {
				t.Fatal(err)
			}
			var err error
			switch shape {
			case "ancestor-link":
				alias := filepath.Join(actuatorCache(t), "alias")
				err = os.Symlink(filepath.Dir(cache), alias)
				cache = filepath.Join(alias, filepath.Base(cache))
			case "directory-link":
				if err := os.Remove(dir); err != nil {
					t.Fatal(err)
				}
				err = os.Symlink(actuatorCache(t), dir)
			case "file-link", "hardlink":
				target := filepath.Join(cache, "other")
				if err := os.WriteFile(target, nil, 0600); err != nil {
					t.Fatal(err)
				}
				if shape == "file-link" {
					err = os.Symlink(target, path)
				} else {
					err = os.Link(target, path)
				}
			case "public-dir":
				err = os.Chmod(dir, 0755)
			case "public-file":
				if err := os.WriteFile(path, nil, 0600); err != nil {
					t.Fatal(err)
				}
				err = os.Chmod(path, 0644)
			case "fifo":
				err = unix.Mkfifo(path, 0600)
			}
			if err != nil {
				t.Fatal(err)
			}
			if lock, err := openDesktopActuator(cache); err == nil {
				if err := lock.Close(); err != nil {
					t.Fatal(err)
				}
				t.Fatal("accepted unsafe desktop control path")
			}
		})
	}
}
