//go:build unix

package app

import (
	"crypto/rand"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pairedphone"
)

func TestLiveViewportBridgeExchange(t *testing.T) {
	dir, err := os.MkdirTemp("", "lv-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	path := filepath.Join(dir, "gateway")
	cfg := config.MobileConfig{
		BrowserTakeoverSocket: path,
		BrowserTakeoverSecret: rand.Text() + rand.Text(),
	}
	l, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}

	server := http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+cfg.BrowserTakeoverSecret {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		switch r.URL.Path {
		case "/live-viewport":
			var req liveViewportBridgeRequest
			if json.NewDecoder(r.Body).Decode(&req) != nil || len(req.Runs) != 1 || req.Runs[0].AgentActorID != "actor_agent_1" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"viewport":{"mode":"observing","sessionId":"vp_1","runId":"run_1","agentActorId":"actor_agent_1","source":"agent_browser","appName":"Google Chrome","paused":false,"pauseBudgetRemainingSec":600,"canPause":true,"canObserveFrame":true,"canTakeover":false}}`))
		case "/live-viewport/frame":
			var req liveViewportFrameBridgeRequest
			if json.NewDecoder(r.Body).Decode(&req) != nil || req.ViewportSessionID == "" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			switch req.ViewportSessionID {
			case "vp_gone":
				w.WriteHeader(http.StatusGone)
			case "vp_conflict":
				w.WriteHeader(http.StatusConflict)
			case "vp_not_modified":
				w.Header().Set("ETag", `"vp-1-abc"`)
				w.WriteHeader(http.StatusNotModified)
			default:
				w.Header().Set("Content-Type", "image/jpeg")
				w.Header().Set("ETag", `"vp-2-def"`)
				w.Header().Set("X-Frame-Width", "960")
				w.Header().Set("X-Frame-Height", "600")
				w.Header().Set("X-Frame-Version", "2")
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte{0xff, 0xd8, 0xff, 0xd9})
			}
		case "/live-viewport/control":
			var req liveViewportControlBridgeRequest
			if json.NewDecoder(r.Body).Decode(&req) != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if req.ViewportSessionID == "vp_exhausted" {
				w.WriteHeader(http.StatusConflict)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"paused":true,"pauseBudgetRemainingSec":595}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})}
	go func() { _ = server.Serve(l) }()
	t.Cleanup(func() { _ = server.Close() })

	runs := []pairedphone.TakeoverRun{{
		RunID:        "run_1",
		ContextKey:   "scope",
		TenantID:     "tenant",
		OwnerActorID: "owner",
		ComputerID:   "comp",
		AgentID:      "agent",
		AgentActorID: "actor_agent_1",
	}}

	state, status := callLiveViewportState(t.Context(), cfg, liveViewportBridgeRequest{
		PhoneID: "phone", SessionID: "conn", RoomID: "room", Runs: runs,
	})
	if status != http.StatusOK || state == nil || state.Viewport == nil || state.Viewport.SessionId != "vp_1" || state.Viewport.AgentActorId != "actor_agent_1" {
		t.Fatalf("unexpected live viewport state: (%d, %+v)", status, state)
	}

	frame, status := callLiveViewportFrame(t.Context(), cfg, liveViewportFrameBridgeRequest{
		PhoneID: "phone", SessionID: "conn", RoomID: "room", ViewportSessionID: "vp_1", Runs: runs, MaxWidth: 960, Quality: 70,
	})
	if status != http.StatusOK || frame == nil || len(frame.JPEG) != 4 || frame.ETag != `"vp-2-def"` || frame.Width != "960" || frame.Height != "600" || frame.Version != "2" {
		t.Fatalf("unexpected live viewport frame: (%d, %+v)", status, frame)
	}

	nm, status := callLiveViewportFrame(t.Context(), cfg, liveViewportFrameBridgeRequest{
		PhoneID: "phone", SessionID: "conn", RoomID: "room", ViewportSessionID: "vp_not_modified", Runs: runs, IfNoneMatch: `"vp-1-abc"`,
	})
	if status != http.StatusNotModified || nm == nil || nm.ETag != `"vp-1-abc"` {
		t.Fatalf("unexpected 304 response: (%d, %+v)", status, nm)
	}

	if _, status := callLiveViewportFrame(t.Context(), cfg, liveViewportFrameBridgeRequest{
		PhoneID: "phone", SessionID: "conn", RoomID: "room", ViewportSessionID: "vp_gone", Runs: runs,
	}); status != http.StatusGone {
		t.Fatalf("ended session status = %d, want 410", status)
	}
	if _, status := callLiveViewportFrame(t.Context(), cfg, liveViewportFrameBridgeRequest{
		PhoneID: "phone", SessionID: "conn", RoomID: "room", ViewportSessionID: "vp_conflict", Runs: runs,
	}); status != http.StatusConflict {
		t.Fatalf("conflict status = %d, want 409", status)
	}

	ctrl, status := callLiveViewportControl(t.Context(), cfg, liveViewportControlBridgeRequest{
		PhoneID: "phone", SessionID: "conn", RoomID: "room", ViewportSessionID: "vp_1", Runs: runs, Action: "pause",
	})
	if status != http.StatusOK || ctrl == nil || !ctrl.Paused || ctrl.PauseBudgetRemainingSec != 595 {
		t.Fatalf("unexpected control response: (%d, %+v)", status, ctrl)
	}

	if _, status := callLiveViewportControl(t.Context(), cfg, liveViewportControlBridgeRequest{
		PhoneID: "phone", SessionID: "conn", RoomID: "room", ViewportSessionID: "vp_exhausted", Runs: runs, Action: "pause",
	}); status != http.StatusConflict {
		t.Fatalf("exhausted control status = %d, want 409", status)
	}
}
