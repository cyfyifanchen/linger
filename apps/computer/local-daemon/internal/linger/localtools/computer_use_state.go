package localtools

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

const (
	lingerCursorThemeID   = "com.heylinger.cursor.purple"
	lingerCursorThemeFile = lingerCursorThemeID + ".cua-theme"
)

// ComputerUseApp describes one desktop application currently controlled by an
// active Computer Use Operation.
type ComputerUseApp struct {
	BundleID  string   `json:"bundle_id"`
	AppName   string   `json:"app_name"`
	PID       int      `json:"pid"`
	WindowIDs []uint32 `json:"window_ids"`
}

type activeComputerUseWindow struct {
	bundleID string
	appName  string
	pid      int
	windowID uint32
}

// cuaCursorThemeDir returns the directory holding the bundled Linger purple
// cursor theme beside cuaPath, or "" when the theme artifact is absent.
func cuaCursorThemeDir(cuaPath string) string {
	if !filepath.IsAbs(cuaPath) {
		return ""
	}
	themeDir := filepath.Join(filepath.Dir(cuaPath), "cursor-themes")
	info, err := os.Stat(filepath.Join(themeDir, lingerCursorThemeFile))
	if err != nil || info.IsDir() {
		return ""
	}
	return themeDir
}

func (m *Manager) recordComputerUseWindow(op *operation, pid int, bundleID, appName string, windowID uint32) {
	if m == nil || op == nil || windowID == 0 {
		return
	}
	bundleID = strings.TrimSpace(bundleID)
	appName = strings.TrimSpace(appName)
	m.computerUseMu.Lock()
	if m.computerUseWindows == nil {
		m.computerUseWindows = map[*operation]map[uint32]activeComputerUseWindow{}
	}
	windows := m.computerUseWindows[op]
	if windows == nil {
		windows = map[uint32]activeComputerUseWindow{}
		m.computerUseWindows[op] = windows
	}
	existing := windows[windowID]
	if pid > 0 {
		existing.pid = pid
	}
	if bundleID != "" {
		existing.bundleID = bundleID
	}
	if appName != "" {
		existing.appName = appName
	}
	existing.windowID = windowID
	windows[windowID] = existing
	m.computerUseMu.Unlock()
	op.recordViewportDesktopWindow(existing.pid, existing.bundleID, existing.appName, existing.windowID)
}

func (m *Manager) removeComputerUseWindow(op *operation, windowID uint32) {
	if m == nil || op == nil || windowID == 0 {
		return
	}
	var fallback *activeComputerUseWindow
	m.computerUseMu.Lock()
	windows := m.computerUseWindows[op]
	if windows != nil {
		delete(windows, windowID)
		if len(windows) == 0 {
			delete(m.computerUseWindows, op)
		} else {
			for _, candidate := range windows {
				if fallback == nil || candidate.windowID < fallback.windowID {
					entry := candidate
					fallback = &entry
				}
			}
		}
	}
	m.computerUseMu.Unlock()
	op.removeViewportDesktopWindow(windowID, fallback)
}

func (m *Manager) clearComputerUseOperation(op *operation) {
	if m == nil || op == nil {
		return
	}
	m.computerUseMu.Lock()
	delete(m.computerUseWindows, op)
	m.computerUseMu.Unlock()
	op.clearViewportDesktopWindow()
}

// ActiveComputerUseApps returns the deduplicated list of desktop applications
// currently operated by active Computer Use Operations.
func (m *Manager) ActiveComputerUseApps() []ComputerUseApp {
	if m == nil {
		return nil
	}
	m.computerUseMu.Lock()
	defer m.computerUseMu.Unlock()
	if len(m.computerUseWindows) == 0 {
		return nil
	}
	type aggregated struct {
		app     ComputerUseApp
		windows map[uint32]bool
	}
	byKey := map[string]*aggregated{}
	for _, windows := range m.computerUseWindows {
		for _, entry := range windows {
			key := computerUseAppKey(entry.bundleID, entry.pid, entry.windowID)
			agg := byKey[key]
			if agg == nil {
				agg = &aggregated{
					app: ComputerUseApp{
						BundleID: entry.bundleID,
						AppName:  entry.appName,
						PID:      entry.pid,
					},
					windows: map[uint32]bool{},
				}
				byKey[key] = agg
			} else {
				if agg.app.BundleID == "" && entry.bundleID != "" {
					agg.app.BundleID = entry.bundleID
				}
				if agg.app.AppName == "" && entry.appName != "" {
					agg.app.AppName = entry.appName
				}
				if agg.app.PID == 0 && entry.pid > 0 {
					agg.app.PID = entry.pid
				}
			}
			agg.windows[entry.windowID] = true
		}
	}
	result := make([]ComputerUseApp, 0, len(byKey))
	for _, agg := range byKey {
		if agg.app.AppName == "" {
			if agg.app.BundleID != "" {
				agg.app.AppName = agg.app.BundleID
			} else if agg.app.PID > 0 {
				agg.app.AppName = fmt.Sprintf("PID %d", agg.app.PID)
			}
		}
		ids := make([]uint32, 0, len(agg.windows))
		for id := range agg.windows {
			ids = append(ids, id)
		}
		slices.Sort(ids)
		agg.app.WindowIDs = ids
		result = append(result, agg.app)
	}
	slices.SortFunc(result, func(a, b ComputerUseApp) int {
		if cmp := strings.Compare(strings.ToLower(a.AppName), strings.ToLower(b.AppName)); cmp != 0 {
			return cmp
		}
		if cmp := strings.Compare(strings.ToLower(a.BundleID), strings.ToLower(b.BundleID)); cmp != 0 {
			return cmp
		}
		return a.PID - b.PID
	})
	return result
}

func computerUseAppKey(bundleID string, pid int, windowID uint32) string {
	if normalized := strings.ToLower(strings.TrimSpace(bundleID)); normalized != "" {
		return "bundle:" + normalized
	}
	if pid > 0 {
		return fmt.Sprintf("pid:%d", pid)
	}
	return fmt.Sprintf("window:%d", windowID)
}

// StopComputerUseApp stops the ScreenCaptureKit stream and visual overlay for
// the matching application and cancels active Operations targeting it.
func (m *Manager) StopComputerUseApp(bundleID string, pid int) {
	if m == nil {
		return
	}
	normalizedBundle := strings.ToLower(strings.TrimSpace(bundleID))
	if normalizedBundle == "" && pid <= 0 {
		return
	}
	var matchedOps []*operation
	m.computerUseMu.Lock()
	for op, windows := range m.computerUseWindows {
		matched := false
		for id, entry := range windows {
			if (pid > 0 && entry.pid == pid) || (normalizedBundle != "" && strings.EqualFold(entry.bundleID, normalizedBundle)) {
				delete(windows, id)
				matched = true
			}
		}
		if len(windows) == 0 {
			delete(m.computerUseWindows, op)
		}
		if matched {
			matchedOps = append(matchedOps, op)
		}
	}
	m.computerUseMu.Unlock()
	if shared := m.sharedWindowShareIfStarted(); shared != nil {
		shared.stopApp(bundleID, pid)
	}
	for _, op := range matchedOps {
		var watcher *windowShareWatcher
		var shared bool
		op.cuaMu.Lock()
		if op.cua != nil {
			watcher = op.cua.windowShare
			shared = op.cua.windowShareShared
		}
		op.cuaMu.Unlock()
		if watcher != nil && !shared {
			watcher.stopApp(bundleID, pid)
		}
		if op.cancel != nil {
			op.cancel()
		}
	}
}

// StopAllComputerUse stops all active ScreenCaptureKit overlays and cancels all
// active Computer Use Operations.
func (m *Manager) StopAllComputerUse() {
	if m == nil {
		return
	}
	m.takeover.revoke()
	m.computerUseMu.Lock()
	matchedOps := make([]*operation, 0, len(m.computerUseWindows))
	for op := range m.computerUseWindows {
		matchedOps = append(matchedOps, op)
	}
	clear(m.computerUseWindows)
	m.computerUseMu.Unlock()
	if shared := m.sharedWindowShareIfStarted(); shared != nil {
		shared.stopAll()
	}
	for _, op := range matchedOps {
		var watcher *windowShareWatcher
		var shared bool
		op.cuaMu.Lock()
		if op.cua != nil {
			watcher = op.cua.windowShare
			shared = op.cua.windowShareShared
		}
		op.cuaMu.Unlock()
		if watcher != nil && !shared {
			watcher.stopAll()
		}
		if op.cancel != nil {
			op.cancel()
		}
	}
}

func (m *Manager) sharedWindowShare() *windowShareWatcher {
	if m == nil {
		return nil
	}
	m.windowShareMu.Lock()
	defer m.windowShareMu.Unlock()
	if m.windowShare != nil {
		return m.windowShare
	}
	watcher := newWindowShareWatcher(m.options.WindowShareHelperPath, m.handleWindowShareStopped)
	if watcher == nil {
		return nil
	}
	if m.features().PiP {
		watcher.setPiPEnabled(true)
		watcher.setOnPauseToggled(m.handleWindowSharePauseToggled)
	}
	m.windowShare = watcher
	return watcher
}

func (m *Manager) sharedWindowShareIfStarted() *windowShareWatcher {
	if m == nil {
		return nil
	}
	m.windowShareMu.Lock()
	defer m.windowShareMu.Unlock()
	return m.windowShare
}

func (m *Manager) closeSharedWindowShare() {
	if m == nil {
		return
	}
	m.windowShareMu.Lock()
	watcher := m.windowShare
	m.windowShare = nil
	m.windowShareMu.Unlock()
	if watcher != nil {
		watcher.close()
	}
}

func (m *Manager) handleWindowShareStopped(event windowShareStoppedEvent) {
	if m == nil || event.WindowID == 0 {
		return
	}
	type removedWindow struct {
		op       *operation
		fallback *activeComputerUseWindow
	}
	var removed []removedWindow
	var canceledOps []*operation
	m.computerUseMu.Lock()
	for op, windows := range m.computerUseWindows {
		if event.TaskID != "" && op.label != "" && op.label != event.TaskID {
			continue
		}
		if _, ok := windows[event.WindowID]; !ok {
			continue
		}
		delete(windows, event.WindowID)
		var fallback *activeComputerUseWindow
		if len(windows) == 0 {
			delete(m.computerUseWindows, op)
		} else {
			for _, candidate := range windows {
				if fallback == nil || candidate.windowID < fallback.windowID {
					entry := candidate
					fallback = &entry
				}
			}
		}
		removed = append(removed, removedWindow{op: op, fallback: fallback})
		if event.StoppedByUser {
			canceledOps = append(canceledOps, op)
		}
	}
	m.computerUseMu.Unlock()
	for _, entry := range removed {
		entry.op.removeViewportDesktopWindow(event.WindowID, entry.fallback)
	}
	for _, op := range canceledOps {
		if op.cancel != nil {
			op.cancel()
		}
	}
}

func (m *Manager) handleWindowSharePauseToggled(paused bool) {
	if m == nil {
		return
	}
	var gates []*pauseGate
	m.computerUseMu.Lock()
	for op := range m.computerUseWindows {
		if op.pauseGate != nil {
			gates = append(gates, op.pauseGate)
		}
	}
	m.computerUseMu.Unlock()
	for _, gate := range gates {
		gate.SetPaused(paused)
	}
}

func (op *operation) syncWindowSharePaused(paused bool) {
	if op == nil || op.manager == nil {
		return
	}
	if shared := op.manager.sharedWindowShareIfStarted(); shared != nil {
		shared.setPaused(paused)
	}
	var watcher *windowShareWatcher
	var isShared bool
	op.cuaMu.Lock()
	if op.cua != nil {
		watcher = op.cua.windowShare
		isShared = op.cua.windowShareShared
	}
	op.cuaMu.Unlock()
	if watcher != nil && !isShared {
		watcher.setPaused(paused)
	}
}
