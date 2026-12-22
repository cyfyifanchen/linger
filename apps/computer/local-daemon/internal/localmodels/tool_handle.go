package localmodels

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
)

// KitOrigin identifies where the active localmodels kit originated.
type KitOrigin string

const (
	// KitOriginBundled indicates the kit came from the bundled or configured baseline.
	KitOriginBundled KitOrigin = "bundled"
	// KitOriginActive indicates the kit came from a verified signed active.json override.
	KitOriginActive KitOrigin = "active"
	// KitOriginDev indicates the kit came from a developer checkout override.
	KitOriginDev KitOrigin = "dev"
)

type toolHandleState struct {
	tool       *Tool
	origin     KitOrigin
	generation uint64
}

// ToolHandle provides concurrency-safe atomic reads and swaps of the active
// *Tool and its origin across Library, ModelSource, SpeechLibrary, and
// TtsLibrary so kit upgrades can activate in-process without restarting the
// Daemon.
type ToolHandle struct {
	state      atomic.Pointer[toolHandleState]
	activation sync.Mutex
	pending    *toolHandleState
	updater    *KitUpdater
}

// NewToolHandle creates a ToolHandle initialized with tool and KitOriginBundled.
func NewToolHandle(tool *Tool) *ToolHandle {
	return NewToolHandleWithOrigin(tool, KitOriginBundled)
}

// NewToolHandleWithOrigin creates a ToolHandle initialized with tool and origin.
func NewToolHandleWithOrigin(tool *Tool, origin KitOrigin) *ToolHandle {
	if origin == "" {
		origin = KitOriginBundled
	}
	h := &ToolHandle{}
	h.state.Store(&toolHandleState{
		tool:       cloneTool(tool),
		origin:     origin,
		generation: 1,
	})
	return h
}

// Current returns an immutable snapshot of the currently active *Tool, or nil
// when no tool is configured.
func (h *ToolHandle) Current() *Tool {
	tool, _ := h.Snapshot()
	return tool
}

// Snapshot atomically reads both an immutable snapshot of the active *Tool and
// its monotonically increasing generation in one pointer load.
func (h *ToolHandle) Snapshot() (*Tool, uint64) {
	if h == nil {
		return nil, 0
	}
	cur := h.state.Load()
	if cur == nil {
		return nil, 0
	}
	return cloneTool(cur.tool), cur.generation
}

// ActiveOrigin returns the origin of the currently active kit.
func (h *ToolHandle) ActiveOrigin() KitOrigin {
	if h == nil {
		return KitOriginBundled
	}
	cur := h.state.Load()
	if cur == nil || cur.origin == "" {
		return KitOriginBundled
	}
	return cur.origin
}

// Generation returns a monotonically increasing counter bumped on every swap.
func (h *ToolHandle) Generation() uint64 {
	if h == nil {
		return 0
	}
	cur := h.state.Load()
	if cur == nil {
		return 0
	}
	return cur.generation
}

// Swap atomically replaces the active *Tool while preserving the current origin
// and returns the previous *Tool.
func (h *ToolHandle) Swap(next *Tool) *Tool {
	if h == nil {
		return nil
	}
	return h.SwapWithOrigin(next, h.ActiveOrigin())
}

// SwapWithOrigin atomically replaces both the active *Tool and its origin,
// returning the previous *Tool.
func (h *ToolHandle) SwapWithOrigin(next *Tool, origin KitOrigin) *Tool {
	if h == nil {
		return nil
	}
	if origin == "" {
		origin = KitOriginBundled
	}
	copied := cloneTool(next)
	for {
		prev := h.state.Load()
		var prevGen uint64
		var prevTool *Tool
		if prev != nil {
			prevGen = prev.generation
			prevTool = prev.tool
		}
		candidate := &toolHandleState{
			tool:       copied,
			origin:     origin,
			generation: prevGen + 1,
		}
		if h.state.CompareAndSwap(prev, candidate) {
			return cloneTool(prevTool)
		}
	}
}

func cloneTool(tool *Tool) *Tool {
	if tool == nil {
		return nil
	}
	copied := *tool
	return &copied
}

// DeferInference parks an installed Kit before the daemon starts background
// inventory. A local action can activate it without a download or restart.
func (h *ToolHandle) DeferInference() {
	if installed := h.state.Load(); installed != nil && installed.tool != nil {
		h.pending = installed
		h.SwapWithOrigin(nil, installed.origin)
	}
}

// activate serializes local actions across all libraries. Only an explicit
// local selection or library setup may download a previously absent Kit.
// A concurrent signed update takes precedence over the startup candidate.
func (h *ToolHandle) activate(ctx context.Context, allowInstall bool) error {
	if h == nil {
		return nil
	}
	h.activation.Lock()
	defer h.activation.Unlock()
	candidate := h.pending
	// A failed live swap advances the generation even when it rolls back to
	// nil. Only an active replacement supersedes the parked installation.
	if h.Current() != nil {
		h.pending = nil
		return nil
	}
	u := h.updater
	canUpdate := u != nil && !u.disabled
	if candidate == nil && (!allowInstall || !canUpdate) {
		return nil
	}
	if canUpdate {
		if err := u.lockOp(ctx, true); err != nil {
			return err
		}
		defer u.releaseOp()
		if h.Current() != nil {
			h.pending = nil
			return nil
		}
	}
	if canUpdate && (candidate == nil || !supportsInferenceKit(candidate.tool.VersionFromDisk())) {
		// First install and upgrade share the signed verification and rollback path.
		if _, err := u.applyLocked(ctx, KitApplyOptions{}); err != nil {
			return err
		}
		if h.Current() == nil {
			return errors.New("no compatible localmodels Kit available")
		}
		h.pending = nil
		u.Start(u.ctx)
		return nil
	}
	use, err := PrepareInferenceKit(ctx, candidate.tool.Python, candidate.tool.ModuleDirectory)
	if err != nil {
		return err
	}
	use.Activate()
	h.SwapWithOrigin(candidate.tool, candidate.origin)
	h.pending = nil
	if u != nil {
		u.Start(u.ctx)
		u.refreshVoiceLibrariesAsync()
		if u.library != nil {
			u.library.RefreshAsync()
		}
	}
	return nil
}
