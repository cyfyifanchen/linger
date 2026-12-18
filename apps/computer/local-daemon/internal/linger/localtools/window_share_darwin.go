//go:build darwin

package localtools

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
)

type windowShareFrameResult struct {
	jpeg   []byte
	width  int
	height int
	err    error
}

type windowShareStoppedEvent struct {
	TaskID        string
	WindowID      uint32
	PID           int
	BundleID      string
	StoppedByUser bool
}

type watchedWindow struct {
	taskID   string
	windowID uint32
	pid      int
	appName  string
	bundleID string
}

// windowShareWatcher runs the optional macOS ScreenCaptureKit helper bundle
// (`LingerWindowShare.app/Contents/MacOS/linger-window-share`, falling back to
// a sibling `linger-window-share`) so every active captured window displays
// macOS's native ScreenCaptureKit sharing indicator and menu-bar popover, and
// clicking "Stop Sharing" cancels the active operation immediately. Multiple
// windows and concurrent tasks can be watched in one shared helper process so
// their floating previews stack cleanly. When the helper is not installed, all
// operations gracefully no-op.
type windowShareWatcher struct {
	mu             sync.Mutex
	helperPath     string
	pipEnabled     bool
	onStopped      func(windowShareStoppedEvent)
	onPauseToggled func(bool)
	cmd            *exec.Cmd
	stdin          io.WriteCloser
	done           chan struct{}
	watched        map[uint32]watchedWindow
	watchedByTask  map[string]map[uint32]watchedWindow
	lastTaskWindow map[string]uint32
	pendingFrames  map[string]chan windowShareFrameResult
	closed         bool
	startFailed    bool
}

func newWindowShareWatcher(helperPath string, onStopped func(windowShareStoppedEvent)) *windowShareWatcher {
	if helperPath == "" {
		helperPath = discoverWindowShareHelper()
	}
	return &windowShareWatcher{
		helperPath:     helperPath,
		onStopped:      onStopped,
		watched:        map[uint32]watchedWindow{},
		watchedByTask:  map[string]map[uint32]watchedWindow{},
		lastTaskWindow: map[string]uint32{},
		pendingFrames:  map[string]chan windowShareFrameResult{},
	}
}

func (w *windowShareWatcher) setPaused(paused bool) {
	if w == nil {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.stdin == nil {
		return
	}
	w.sendLocked(map[string]any{"paused": paused})
}

func (w *windowShareWatcher) canCaptureFrame() bool {
	if w == nil {
		return false
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	return !w.closed && !w.startFailed && w.helperPath != ""
}

func (w *windowShareWatcher) captureFrame(ctx context.Context, windowID uint32, bundleID string, maxWidth, quality int) ([]byte, int, int, error) {
	if w == nil || (windowID == 0 && strings.TrimSpace(bundleID) == "") {
		return nil, 0, 0, errors.New("window capture target is unavailable")
	}
	reqID := rand.Text()
	resCh := make(chan windowShareFrameResult, 1)
	w.mu.Lock()
	if w.closed || w.startFailed || w.helperPath == "" {
		w.mu.Unlock()
		return nil, 0, 0, errors.New("window capture helper is unavailable")
	}
	if w.cmd == nil && !w.startLocked() {
		w.mu.Unlock()
		return nil, 0, 0, errors.New("window capture helper failed to start")
	}
	if w.pendingFrames == nil {
		w.pendingFrames = map[string]chan windowShareFrameResult{}
	}
	w.pendingFrames[reqID] = resCh
	done := w.done
	payload := map[string]any{
		"id":        reqID,
		"max_width": maxWidth,
		"quality":   quality,
	}
	if windowID > 0 {
		payload["window_id"] = windowID
	}
	if trimmed := strings.TrimSpace(bundleID); trimmed != "" {
		payload["bundle_id"] = trimmed
	}
	ok := w.sendLocked(map[string]any{"capture_frame": payload})
	if !ok {
		delete(w.pendingFrames, reqID)
		w.mu.Unlock()
		return nil, 0, 0, errors.New("window capture helper write failed")
	}
	w.mu.Unlock()

	defer func() {
		w.mu.Lock()
		delete(w.pendingFrames, reqID)
		w.mu.Unlock()
	}()

	select {
	case res := <-resCh:
		if res.err != nil {
			return nil, 0, 0, res.err
		}
		return res.jpeg, res.width, res.height, nil
	case <-done:
		return nil, 0, 0, errors.New("window capture helper exited")
	case <-ctx.Done():
		return nil, 0, 0, ctx.Err()
	}
}

func (w *windowShareWatcher) failPendingFramesLocked(err error) {
	for id, ch := range w.pendingFrames {
		select {
		case ch <- windowShareFrameResult{err: err}:
		default:
		}
		delete(w.pendingFrames, id)
	}
}

func (w *windowShareWatcher) setPiPEnabled(enabled bool) {
	if w == nil {
		return
	}
	w.mu.Lock()
	w.pipEnabled = enabled
	w.mu.Unlock()
}

func (w *windowShareWatcher) setOnPauseToggled(fn func(bool)) {
	if w == nil {
		return
	}
	w.mu.Lock()
	w.onPauseToggled = fn
	w.mu.Unlock()
}

func (w *windowShareWatcher) helperPID() int {
	if w == nil {
		return 0
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.cmd == nil || w.cmd.Process == nil {
		return 0
	}
	return w.cmd.Process.Pid
}

func (w *windowShareWatcher) sendActivity(windowID uint32, kind string, nx, ny, sx, sy float64, hasScreen bool) {
	w.sendActivityForTask("", windowID, kind, nx, ny, sx, sy, hasScreen)
}

func (w *windowShareWatcher) sendActivityForTask(taskID string, windowID uint32, kind string, nx, ny, sx, sy float64, hasScreen bool) {
	if w == nil || windowID == 0 {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || !w.pipEnabled || w.stdin == nil {
		return
	}
	if taskID != "" {
		if windows := w.watchedByTask[taskID]; windows == nil || windows[windowID].windowID == 0 {
			if _, ok := w.watched[windowID]; !ok {
				return
			}
		}
	} else if _, ok := w.watched[windowID]; !ok {
		return
	}
	activity := map[string]any{
		"window_id": windowID,
		"kind":      kind,
		"nx":        nx,
		"ny":        ny,
	}
	if taskID != "" {
		activity["task_id"] = taskID
	}
	if hasScreen {
		activity["sx"] = sx
		activity["sy"] = sy
	}
	w.sendLocked(map[string]any{"activity": activity})
}

func discoverWindowShareHelper() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	return discoverWindowShareHelperForExecutable(exe)
}

func discoverWindowShareHelperForExecutable(exe string) string {
	exeDir := filepath.Dir(exe)
	if helper := discoverWindowShareHelperInDir(exeDir); helper != "" {
		return helper
	}
	// When the daemon runs from an externalized V2 store directory and
	// LINGER_COMPUTER_TOOLS_DIR points back to resources/cli/computer-tools,
	// keep resolving the Shell-bundled LingerWindowShare.app under
	// resources/computer/.
	if tools := ToolsDirectory(exe); tools != "" {
		shellComputerDir := filepath.Join(filepath.Dir(filepath.Dir(tools)), "computer")
		if shellComputerDir != exeDir {
			return discoverWindowShareHelperInDir(shellComputerDir)
		}
	}
	return ""
}

func discoverWindowShareHelperInDir(dir string) string {
	candidates := []string{
		filepath.Join(dir, "LingerWindowShare.app", "Contents", "MacOS", "linger-window-share"),
		filepath.Join(dir, "linger-window-share"),
	}
	for _, candidate := range candidates {
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			return candidate
		}
	}
	return ""
}

func (w *windowShareWatcher) watchWindow(windowID uint32, pid int, appName, bundleID string) {
	w.watchWindowForTask("", windowID, pid, appName, bundleID)
}

func (w *windowShareWatcher) watchWindowForTask(taskID string, windowID uint32, pid int, appName, bundleID string) {
	if w == nil || windowID == 0 {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.startFailed || w.helperPath == "" {
		return
	}
	if w.watched == nil {
		w.watched = map[uint32]watchedWindow{}
	}
	if w.watchedByTask == nil {
		w.watchedByTask = map[string]map[uint32]watchedWindow{}
	}
	if w.lastTaskWindow == nil {
		w.lastTaskWindow = map[string]uint32{}
	}
	taskWindows := w.watchedByTask[taskID]
	if existing, ok := taskWindows[windowID]; ok {
		changed := false
		if pid > 0 && existing.pid == 0 {
			existing.pid = pid
			changed = true
		}
		if appName != "" && existing.appName == "" {
			existing.appName = appName
			changed = true
		}
		if bundleID != "" && existing.bundleID == "" {
			existing.bundleID = bundleID
			changed = true
		}
		switchedWindow := w.lastTaskWindow[taskID] != windowID
		if !changed && !switchedWindow {
			return
		}
		taskWindows[windowID] = existing
		w.watched[windowID] = existing
		w.lastTaskWindow[taskID] = windowID
		if w.stdin != nil {
			w.sendLocked(watchCommandPayload(existing))
		}
		return
	}
	if w.cmd == nil {
		if !w.startLocked() {
			return
		}
	}
	entry := watchedWindow{
		taskID:   taskID,
		windowID: windowID,
		pid:      pid,
		appName:  appName,
		bundleID: bundleID,
	}
	if w.sendLocked(watchCommandPayload(entry)) {
		if taskWindows == nil {
			taskWindows = map[uint32]watchedWindow{}
			w.watchedByTask[taskID] = taskWindows
		}
		taskWindows[windowID] = entry
		w.watched[windowID] = entry
		w.lastTaskWindow[taskID] = windowID
	}
}

func watchCommandPayload(entry watchedWindow) map[string]any {
	payload := map[string]any{"watch": entry.windowID}
	if entry.taskID != "" {
		payload["task_id"] = entry.taskID
	}
	if entry.pid > 0 {
		payload["pid"] = entry.pid
	}
	if entry.appName != "" {
		payload["app_name"] = entry.appName
	}
	if entry.bundleID != "" {
		payload["bundle_id"] = entry.bundleID
	}
	return payload
}

func (w *windowShareWatcher) rebuildWatchedLocked() {
	clear(w.watched)
	for _, windows := range w.watchedByTask {
		for id, entry := range windows {
			w.watched[id] = entry
		}
	}
}

func (w *windowShareWatcher) stopWindow(windowID uint32) {
	if w == nil || windowID == 0 {
		return
	}
	var unpauseCB func(bool)
	w.mu.Lock()
	if !w.closed {
		if _, ok := w.watched[windowID]; ok {
			for tid, windows := range w.watchedByTask {
				delete(windows, windowID)
				if len(windows) == 0 {
					delete(w.watchedByTask, tid)
					delete(w.lastTaskWindow, tid)
				}
			}
			delete(w.watched, windowID)
			if w.stdin != nil {
				w.sendLocked(map[string]any{"stop": windowID})
			}
			if len(w.watched) == 0 {
				unpauseCB = w.onPauseToggled
			}
		}
	}
	w.mu.Unlock()
	if unpauseCB != nil {
		unpauseCB(false)
	}
}

func (w *windowShareWatcher) stopTask(taskID string) {
	if w == nil {
		return
	}
	var unpauseCB func(bool)
	w.mu.Lock()
	if !w.closed {
		if windows, ok := w.watchedByTask[taskID]; ok && len(windows) > 0 {
			delete(w.watchedByTask, taskID)
			delete(w.lastTaskWindow, taskID)
			w.rebuildWatchedLocked()
			if w.stdin != nil {
				if taskID != "" {
					w.sendLocked(map[string]any{"stop_task": taskID})
				}
				// Also send per-window stop for windows no longer watched by any
				// other task so older Shell-bundled helpers that ignore stop_task
				// still release their ScreenCaptureKit streams and indicators.
				unshared := make([]uint32, 0, len(windows))
				for id := range windows {
					if _, stillShared := w.watched[id]; !stillShared {
						unshared = append(unshared, id)
					}
				}
				slices.Sort(unshared)
				for _, id := range unshared {
					w.sendLocked(map[string]any{"stop": id})
				}
			}
			if len(w.watched) == 0 {
				unpauseCB = w.onPauseToggled
			}
		}
	}
	w.mu.Unlock()
	if unpauseCB != nil {
		unpauseCB(false)
	}
}

func (w *windowShareWatcher) stopApp(bundleID string, pid int) {
	if w == nil {
		return
	}
	normalizedBundle := strings.ToLower(strings.TrimSpace(bundleID))
	if normalizedBundle == "" && pid <= 0 {
		return
	}
	var unpauseCB func(bool)
	w.mu.Lock()
	if !w.closed {
		matched := false
		for tid, windows := range w.watchedByTask {
			for id, entry := range windows {
				if (pid > 0 && entry.pid == pid) || (normalizedBundle != "" && strings.EqualFold(entry.bundleID, normalizedBundle)) {
					delete(windows, id)
					matched = true
				}
			}
			if len(windows) == 0 {
				delete(w.watchedByTask, tid)
				delete(w.lastTaskWindow, tid)
			}
		}
		if matched {
			w.rebuildWatchedLocked()
			if w.stdin != nil {
				payload := map[string]any{}
				if pid > 0 {
					payload["pid"] = pid
				}
				if normalizedBundle != "" {
					payload["bundle_id"] = strings.TrimSpace(bundleID)
				}
				w.sendLocked(map[string]any{"stop_app": payload})
			}
			if len(w.watched) == 0 {
				unpauseCB = w.onPauseToggled
			}
		}
	}
	w.mu.Unlock()
	if unpauseCB != nil {
		unpauseCB(false)
	}
}

func (w *windowShareWatcher) stopAll() {
	if w == nil {
		return
	}
	var unpauseCB func(bool)
	w.mu.Lock()
	if !w.closed && len(w.watched) > 0 {
		clear(w.watched)
		clear(w.watchedByTask)
		clear(w.lastTaskWindow)
		if w.stdin != nil {
			w.sendLocked(map[string]any{"stop_all": true})
		}
		unpauseCB = w.onPauseToggled
	}
	w.mu.Unlock()
	if unpauseCB != nil {
		unpauseCB(false)
	}
}

func (w *windowShareWatcher) close() {
	if w == nil {
		return
	}
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return
	}
	w.closed = true
	stdin := w.stdin
	cmd := w.cmd
	done := w.done
	unpauseCB := w.onPauseToggled
	w.stdin, w.cmd, w.done = nil, nil, nil
	clear(w.watched)
	clear(w.watchedByTask)
	clear(w.lastTaskWindow)
	w.failPendingFramesLocked(errors.New("window capture helper closed"))
	w.mu.Unlock()
	if unpauseCB != nil {
		unpauseCB(false)
	}
	if stdin != nil {
		_ = stdin.Close()
	}
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
	if done != nil {
		<-done
	}
}

func (w *windowShareWatcher) startLocked() bool {
	var args []string
	if w.pipEnabled {
		args = append(args, "--pip")
	}
	cmd := exec.CommandContext(context.Background(), w.helperPath, args...)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		w.startFailed = true
		return false
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		w.startFailed = true
		return false
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		w.startFailed = true
		slog.Debug("computer.window_share.start_skipped", "helper", w.helperPath, "error", err)
		return false
	}
	done := make(chan struct{})
	w.cmd = cmd
	w.stdin = stdin
	w.done = done
	go w.readLoop(stdout, cmd, done)
	return true
}

func (w *windowShareWatcher) sendLocked(msg map[string]any) bool {
	if w.stdin == nil {
		return false
	}
	line, err := json.Marshal(msg)
	if err != nil {
		return false
	}
	line = append(line, '\n')
	if _, err := w.stdin.Write(line); err != nil {
		slog.Warn("computer.window_share.write_failed", "error", err)
		return false
	}
	return true
}

func (w *windowShareWatcher) readLoop(stdout io.Reader, cmd *exec.Cmd, done chan struct{}) {
	defer close(done)
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		var event struct {
			TaskID        string `json:"task_id"`
			StoppedByUser uint32 `json:"stopped_by_user"`
			Stopped       uint32 `json:"stopped"`
			PID           int    `json:"pid"`
			BundleID      string `json:"bundle_id"`
			PauseToggled  bool   `json:"pause_toggled"`
			Paused        bool   `json:"paused"`
			FrameResult   *struct {
				ID         string `json:"id"`
				Width      int    `json:"width"`
				Height     int    `json:"height"`
				JPEGBase64 string `json:"jpeg_base64"`
				Error      string `json:"error"`
			} `json:"frame_result"`
		}
		if json.Unmarshal(scanner.Bytes(), &event) != nil {
			continue
		}
		if event.FrameResult != nil && event.FrameResult.ID != "" {
			var res windowShareFrameResult
			if event.FrameResult.Error != "" {
				res.err = errors.New(event.FrameResult.Error)
			} else if event.FrameResult.JPEGBase64 == "" || event.FrameResult.Width < 1 || event.FrameResult.Height < 1 {
				res.err = errors.New("invalid captured frame")
			} else if decoded, err := base64.StdEncoding.DecodeString(event.FrameResult.JPEGBase64); err != nil {
				res.err = err
			} else {
				res.jpeg = decoded
				res.width = event.FrameResult.Width
				res.height = event.FrameResult.Height
			}
			w.mu.Lock()
			ch := w.pendingFrames[event.FrameResult.ID]
			delete(w.pendingFrames, event.FrameResult.ID)
			w.mu.Unlock()
			if ch != nil {
				select {
				case ch <- res:
				default:
				}
			}
			continue
		}
		if event.PauseToggled {
			w.mu.Lock()
			pauseCB := w.onPauseToggled
			w.mu.Unlock()
			if pauseCB != nil {
				pauseCB(event.Paused)
			}
			continue
		}
		windowID := event.StoppedByUser
		stoppedByUser := true
		if windowID == 0 {
			windowID = event.Stopped
			stoppedByUser = false
		}
		if windowID == 0 {
			continue
		}
		w.mu.Lock()
		stored, hadStored := w.watched[windowID]
		for tid, windows := range w.watchedByTask {
			delete(windows, windowID)
			if len(windows) == 0 {
				delete(w.watchedByTask, tid)
				delete(w.lastTaskWindow, tid)
			}
		}
		delete(w.watched, windowID)
		cb := w.onStopped
		var unpauseCB func(bool)
		if len(w.watched) == 0 {
			unpauseCB = w.onPauseToggled
		}
		w.mu.Unlock()
		pid := event.PID
		bundleID := event.BundleID
		if hadStored {
			if pid == 0 {
				pid = stored.pid
			}
			if bundleID == "" {
				bundleID = stored.bundleID
			}
		}
		if stoppedByUser {
			slog.Info("computer.window_share.stopped_by_user", "window_id", windowID, "pid", pid, "bundle_id", bundleID, "task_id", event.TaskID)
		} else {
			slog.Debug("computer.window_share.stopped", "window_id", windowID, "pid", pid, "bundle_id", bundleID, "task_id", event.TaskID)
		}
		// Invoke onStopped (cancelling the Operation on stopped_by_user) BEFORE
		// unpausing pauseGate so a paused waiter cannot dispatch another action
		// into the window after the user clicked Stop.
		if cb != nil {
			cb(windowShareStoppedEvent{
				TaskID:        event.TaskID,
				WindowID:      windowID,
				PID:           pid,
				BundleID:      bundleID,
				StoppedByUser: stoppedByUser,
			})
		}
		if unpauseCB != nil {
			unpauseCB(false)
		}
	}
	_ = cmd.Wait()
	w.mu.Lock()
	var orphaned []watchedWindow
	var cb func(windowShareStoppedEvent)
	var unpauseCB func(bool)
	if w.cmd == cmd {
		w.cmd, w.stdin, w.done = nil, nil, nil
		unpauseCB = w.onPauseToggled
		if !w.closed {
			cb = w.onStopped
			for _, windows := range w.watchedByTask {
				for _, entry := range windows {
					orphaned = append(orphaned, entry)
				}
			}
		}
		clear(w.watched)
		clear(w.watchedByTask)
		clear(w.lastTaskWindow)
		w.failPendingFramesLocked(errors.New("window capture helper exited"))
	}
	w.mu.Unlock()
	if cb != nil {
		for _, entry := range orphaned {
			cb(windowShareStoppedEvent{
				TaskID:        entry.taskID,
				WindowID:      entry.windowID,
				PID:           entry.pid,
				BundleID:      entry.bundleID,
				StoppedByUser: false,
			})
		}
	}
	if unpauseCB != nil {
		unpauseCB(false)
	}
}
