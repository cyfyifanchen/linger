package localtools

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func extractSharedMacQueryBlock(t *testing.T, src, name string) string {
	t.Helper()
	const beginMarker = "// BEGIN LINGER_MAC_CG_QUERY"
	const endMarker = "// END LINGER_MAC_CG_QUERY"
	start := strings.Index(src, beginMarker)
	end := strings.Index(src, endMarker)
	if start < 0 || end < 0 || end <= start {
		t.Fatalf("%s missing shared query markers", name)
	}
	return src[start : end+len(endMarker)]
}

func TestMacCGQueryEmbeddedSwiftMatchesWindowShareQueryHandler(t *testing.T) {
	windowShareSwiftPath := filepath.Join("..", "..", "..", "..", "..", "desktop", "packaging", "mac", "linger-window-share.swift")
	wsRaw, err := os.ReadFile(windowShareSwiftPath)
	if err != nil {
		t.Fatalf("read %s: %v", windowShareSwiftPath, err)
	}
	embeddedSwiftPath := "mac_cg_query_darwin.swift"
	embeddedRaw, err := os.ReadFile(embeddedSwiftPath)
	if err != nil {
		t.Fatalf("read %s: %v", embeddedSwiftPath, err)
	}
	wsSrc := string(wsRaw)
	embeddedSrc := string(embeddedRaw)

	wsBlock := extractSharedMacQueryBlock(t, wsSrc, "linger-window-share.swift")
	embeddedBlock := extractSharedMacQueryBlock(t, embeddedSrc, "mac_cg_query_darwin.swift")
	if wsBlock != embeddedBlock {
		t.Fatal("shared query-daemon block drifted between linger-window-share.swift and mac_cg_query_darwin.swift")
	}

	for _, forbidden := range []string{"ScreenCaptureKit", "SCStream", "NSApplication.shared"} {
		if strings.Contains(embeddedSrc, forbidden) {
			t.Fatalf("mac_cg_query_darwin.swift must not reference %q", forbidden)
		}
	}
	if !strings.Contains(embeddedSrc, "(w[kCGWindowIsOnscreen as String] as? Bool) == true") {
		t.Fatal("queryWindowDisplayInfo must treat omitted kCGWindowIsOnscreen as off-screen")
	}

	queryIdx := strings.Index(wsSrc, `CommandLine.arguments.dropFirst().contains("--query-daemon")`)
	appIdx := strings.Index(wsSrc, "NSApplication.shared")
	if queryIdx < 0 || appIdx < 0 || queryIdx > appIdx {
		t.Fatalf("linger-window-share.swift must handle --query-daemon via dropFirst() before NSApplication.shared (queryIdx=%d appIdx=%d)", queryIdx, appIdx)
	}

	// Verify Stop-while-paused emits stopped_by_user before tearing down the PiP controller,
	// and FloatingPIP.swift does not emit pause_toggled on teardown.
	stopFnIdx := strings.Index(wsSrc, "func stopByUser(")
	if stopFnIdx < 0 {
		t.Fatal("linger-window-share.swift missing stopByUser")
	}
	stopFnBody := wsSrc[stopFnIdx:]
	if nextFn := strings.Index(stopFnBody[1:], "\n    func "); nextFn > 0 {
		stopFnBody = stopFnBody[:nextFn+1]
	}
	emitIdx := strings.Index(stopFnBody, `"stopped_by_user": windowID`)
	removeIdx := strings.Index(stopFnBody, "pipController?.removeWindow")
	if emitIdx < 0 || removeIdx < 0 || emitIdx > removeIdx {
		t.Fatalf("stopByUser must emit stopped_by_user before removing window from FloatingPIPController (emitIdx=%d removeIdx=%d)", emitIdx, removeIdx)
	}

	pipSwiftPath := filepath.Join("..", "..", "..", "..", "..", "desktop", "packaging", "mac", "FloatingPIP.swift")
	pipRaw, err := os.ReadFile(pipSwiftPath)
	if err != nil {
		t.Fatalf("read %s: %v", pipSwiftPath, err)
	}
	pipSrc := string(pipRaw)
	if strings.Contains(pipSrc, `"paused": false`) && strings.Contains(pipSrc, "func removeWindow") {
		removeIdx := strings.Index(pipSrc, "func removeWindow")
		if strings.Contains(pipSrc[removeIdx:], `"pause_toggled": true`) {
			t.Fatal("FloatingPIP.swift teardown must not emit pause_toggled after stop")
		}
	}
	for _, forbidden := range []string{"NSButton", "tabsStack", "collapseButton", "pauseButton", "stopButton", "collapsedSize"} {
		if strings.Contains(pipSrc, forbidden) {
			t.Fatalf("FloatingPIP.swift must stay a single-window buttonless preview without %q", forbidden)
		}
	}

	// Verify AX background type/press safety invariants in the shared query block.
	for _, want := range []string{`"window_mismatch"`, `"tree_truncated"`, "insetBy(dx: -4, dy: -4).contains(pt)"} {
		if !strings.Contains(embeddedSrc, want) {
			t.Fatalf("mac_cg_query_darwin.swift missing AX safety invariant %q", want)
		}
	}
}
