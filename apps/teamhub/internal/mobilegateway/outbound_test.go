package mobilegateway

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/flynn/noise"
	"github.com/gorilla/websocket"
)

func startSessionOnRoute(t *testing.T, g *Gateway, route string, hello helloPayload) (*testPhone, *pipeWire) {
	t.Helper()
	gatewayEnd, phoneEnd := newPipe()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go g.serve(ctx, gatewayEnd, route)
	return dialPhone(t, phoneEnd, g.PublicKey(), phoneKey(t), hello), phoneEnd
}

type gatedWire struct {
	inner      *pipeWire
	mu         sync.Mutex
	gateWrite  bool
	gateAfter  int
	writeCount int
	writeHit   chan struct{}
	allowOne   chan struct{}
}

func newGatedPipe() (*gatedWire, *pipeWire) {
	gw, phone := newPipe()
	return &gatedWire{
		inner:    gw,
		writeHit: make(chan struct{}, 64),
		allowOne: make(chan struct{}, 64),
	}, phone
}

func (g *gatedWire) setGated(on bool) {
	g.mu.Lock()
	g.gateWrite = on
	g.gateAfter = 0
	g.mu.Unlock()
}

// armGateAfter automatically engages the write gate after n more writes complete.
func (g *gatedWire) armGateAfter(n int) {
	g.mu.Lock()
	g.writeCount = 0
	g.gateAfter = n
	g.gateWrite = false
	g.mu.Unlock()
}

func (g *gatedWire) Read(ctx context.Context) ([]byte, error) {
	return g.inner.Read(ctx)
}

func (g *gatedWire) Write(ctx context.Context, m []byte) error {
	g.mu.Lock()
	if g.gateAfter > 0 {
		g.writeCount++
		if g.writeCount > g.gateAfter {
			g.gateWrite = true
			g.gateAfter = 0
		}
	}
	gated := g.gateWrite
	g.mu.Unlock()
	if gated {
		select {
		case g.writeHit <- struct{}{}:
		default:
		}
		select {
		case <-g.allowOne:
		case <-ctx.Done():
			return context.Cause(ctx)
		}
	}
	return g.inner.Write(ctx, m)
}

func (g *gatedWire) Close(code int, reason string) {
	g.inner.Close(code, reason)
}

func TestDownlinkWindowNegotiationAndClamping(t *testing.T) {
	const payloadSize = 512 * 1024
	wantBody := bytes.Repeat([]byte("A"), payloadSize)
	handler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write(wantBody)
	})

	t.Run("legacy phone omits downlink window and downloads without sending window frames", func(t *testing.T) {
		g := newTestGateway(t, handler, &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"i": true}})
		phone, _ := startSession(t, g, helloPayload{Type: "pair", Invite: "i"}, phoneKey(t))
		if phone.hello.DownlinkWindow != 0 {
			t.Fatalf("legacy welcome downlink_window = %d, want 0", phone.hello.DownlinkWindow)
		}
		head, _ := json.Marshal(requestHead{Method: "GET", Path: "/v0/document-versions/v1/content"})
		phone.write(frameRequest, 1, head)
		phone.write(frameEnd, 1, nil)
		resp, body := phone.response(1)
		if resp.Status != http.StatusOK || len(body) != payloadSize {
			t.Fatalf("legacy download status=%d len=%d, want 200/%d", resp.Status, len(body), payloadSize)
		}
	})

	t.Run("requested window clamps to supported bounds", func(t *testing.T) {
		g := newTestGateway(t, handler, &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"low": true, "high": true, "ok": true}})
		low, _ := startSession(t, g, helloPayload{Type: "pair", Invite: "low", DownlinkWindow: 1024}, phoneKey(t))
		if low.hello.DownlinkWindow != minDownlinkWindow {
			t.Fatalf("low downlink_window = %d, want %d", low.hello.DownlinkWindow, minDownlinkWindow)
		}
		high, _ := startSession(t, g, helloPayload{Type: "pair", Invite: "high", DownlinkWindow: 100 * 1024 * 1024}, phoneKey(t))
		if high.hello.DownlinkWindow != maxDownlinkWindow {
			t.Fatalf("high downlink_window = %d, want %d", high.hello.DownlinkWindow, maxDownlinkWindow)
		}
		ok, _ := startSession(t, g, helloPayload{Type: "pair", Invite: "ok", DownlinkWindow: 256 * 1024}, phoneKey(t))
		if ok.hello.DownlinkWindow != 256*1024 {
			t.Fatalf("ok downlink_window = %d, want %d", ok.hello.DownlinkWindow, 256*1024)
		}
	})

	t.Run("pending phone preserves negotiated downlink window across approval", func(t *testing.T) {
		g := newTestGateway(t, handler, &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"p": true}, pending: true})
		phone, _ := startSession(t, g, helloPayload{Type: "pair", Invite: "p", DownlinkWindow: 128 * 1024}, phoneKey(t))
		if phone.hello.Type != "pending" || phone.hello.DownlinkWindow != 128*1024 {
			t.Fatalf("pending welcome = %+v", phone.hello)
		}
		_ = onlySession(t, g)
		g.Approve("phone_1", []byte("digest"))
		if f := phone.next(); f.kind != frameControl || !strings.Contains(string(f.payload), "approved") {
			t.Fatalf("expected approved frame, got %v %s", f.kind, f.payload)
		}
		head, _ := json.Marshal(requestHead{Method: "GET", Path: "/v0/document-versions/v1/content"})
		phone.write(frameRequest, 1, head)
		phone.write(frameEnd, 1, nil)
		// Drain initial 128 KiB window; no further data should arrive until granted.
		received := 0
		for received < 128*1024 {
			f := phone.next()
			if f.stream == 1 && f.kind == frameData {
				received += len(f.payload)
			}
		}
		if received != 128*1024 {
			t.Fatalf("initial window received %d bytes, want %d", received, 128*1024)
		}
		select {
		case extra := <-phone.frames:
			t.Fatalf("unexpected frame beyond downlink window: kind=%v stream=%d len=%d", extra.kind, extra.stream, len(extra.payload))
		case <-time.After(60 * time.Millisecond):
		}
	})

	t.Run("refused handshake omits downlink window", func(t *testing.T) {
		g := newTestGateway(t, handler, &fakePhones{known: map[string]Phone{}, invites: map[string]bool{}})
		refused, _ := startSession(t, g, helloPayload{Type: "pair", Invite: "bad", DownlinkWindow: 256 * 1024}, phoneKey(t))
		if refused.hello.Type != "error" || refused.hello.DownlinkWindow != 0 {
			t.Fatalf("refused welcome = %+v", refused.hello)
		}
	})
}

func TestDownlinkWindowFlowControlBoundsInFlightAndPreservesHeartbeat(t *testing.T) {
	const (
		winSize   = 128 * 1024
		totalSize = 512 * 1024
	)
	wantBody := make([]byte, totalSize)
	for i := range wantBody {
		wantBody[i] = byte(i%251 + 1)
	}
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v0/document-versions/v1/content":
			w.Header().Set("Content-Type", "application/octet-stream")
			_, _ = w.Write(wantBody)
		case "/v0/me":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			http.NotFound(w, r)
		}
	})
	g := newTestGateway(t, handler, &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"i": true}})
	phone, _ := startSession(t, g, helloPayload{Type: "pair", Invite: "i", DownlinkWindow: winSize}, phoneKey(t))

	// Open a large download on stream 1.
	dlHead, _ := json.Marshal(requestHead{Method: "GET", Path: "/v0/document-versions/v1/content"})
	phone.write(frameRequest, 1, dlHead)
	phone.write(frameEnd, 1, nil)

	var got bytes.Buffer
	gotHead := false
	for got.Len() < winSize {
		f := phone.next()
		if f.stream != 1 {
			t.Fatalf("unexpected stream %d", f.stream)
		}
		switch f.kind {
		case frameResponse:
			gotHead = true
		case frameData:
			got.Write(f.payload)
		default:
			t.Fatalf("unexpected frame %v during initial window", f.kind)
		}
	}
	if !gotHead || got.Len() != winSize {
		t.Fatalf("gotHead=%v received=%d, want true/%d", gotHead, got.Len(), winSize)
	}
	// Stream 1 must now be paused waiting for credit.
	select {
	case extra := <-phone.frames:
		t.Fatalf("stream exceeded negotiated window: kind=%v len=%d", extra.kind, len(extra.payload))
	case <-time.After(60 * time.Millisecond):
	}

	// While stream 1 is paused on flow control, ping/pong and interactive RPCs work immediately.
	pingPayload, _ := json.Marshal(controlMessage{Type: "ping"})
	phone.write(frameControl, controlStream, pingPayload)
	if f := phone.next(); f.stream != controlStream || f.kind != frameControl || !strings.Contains(string(f.payload), "pong") {
		t.Fatalf("expected pong while download paused, got %+v %s", f, f.payload)
	}

	rpcHead, _ := json.Marshal(requestHead{Method: "GET", Path: "/v0/me"})
	phone.write(frameRequest, 3, rpcHead)
	phone.write(frameEnd, 3, nil)
	rpcResp, rpcBody := phone.response(3)
	if rpcResp.Status != http.StatusOK || rpcBody != `{"ok":true}` {
		t.Fatalf("interactive RPC while download paused: %+v %q", rpcResp, rpcBody)
	}

	// Grant credit incrementally until stream 1 finishes.
	finished := false
	for !finished {
		phone.write(frameWindow, 1, windowPayload(64*1024))
		target := min(got.Len()+64*1024, totalSize)
		for got.Len() < target || (got.Len() == totalSize && !finished) {
			f := phone.next()
			if f.stream != 1 {
				t.Fatalf("unexpected stream %d", f.stream)
			}
			switch f.kind {
			case frameData:
				got.Write(f.payload)
			case frameEnd:
				finished = true
			default:
				t.Fatalf("unexpected frame %v", f.kind)
			}
		}
	}
	if !bytes.Equal(got.Bytes(), wantBody) {
		t.Fatalf("downloaded payload mismatch: len=%d", got.Len())
	}

	// A late frameWindow for the finished stream must be ignored without closing the session.
	phone.write(frameWindow, 1, windowPayload(32*1024))
	phone.write(frameControl, controlStream, pingPayload)
	if f := phone.next(); f.stream != controlStream || f.kind != frameControl || !strings.Contains(string(f.payload), "pong") {
		t.Fatalf("expected pong after late window frame, got %+v", f)
	}
}

func TestDownlinkWindowResetWakesBlockedHandler(t *testing.T) {
	handlerDone := make(chan error, 1)
	handler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		_, err := w.Write(bytes.Repeat([]byte("Z"), 512*1024))
		handlerDone <- err
	})
	g := newTestGateway(t, handler, &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"i": true}})
	phone, _ := startSession(t, g, helloPayload{Type: "pair", Invite: "i", DownlinkWindow: 64 * 1024}, phoneKey(t))

	head, _ := json.Marshal(requestHead{Method: "GET", Path: "/v0/document-versions/v1/content"})
	phone.write(frameRequest, 1, head)
	phone.write(frameEnd, 1, nil)

	received := 0
	for received < 64*1024 {
		f := phone.next()
		if f.kind == frameData {
			received += len(f.payload)
		}
	}
	reset, _ := json.Marshal(resetPayload{Code: "CANCELLED"})
	phone.write(frameReset, 1, reset)

	select {
	case err := <-handlerDone:
		if err == nil {
			t.Fatal("expected blocked handler Write to fail after stream reset")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("handler remained blocked in reserveSendWindow after stream reset")
	}

	// Session must remain healthy after resetting the stalled stream.
	pingPayload, _ := json.Marshal(controlMessage{Type: "ping"})
	phone.write(frameControl, controlStream, pingPayload)
	if f := phone.next(); f.stream != controlStream || !strings.Contains(string(f.payload), "pong") {
		t.Fatalf("expected pong after stream reset, got %+v", f)
	}
}

func TestInvalidDownlinkWindowFramesCloseSession(t *testing.T) {
	t.Run("window frame on unnegotiated session closes session", func(t *testing.T) {
		g := newTestGateway(t, http.NotFoundHandler(), &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"i": true}})
		phone, phoneEnd := startSession(t, g, helloPayload{Type: "pair", Invite: "i"}, phoneKey(t))
		phone.write(frameWindow, 1, windowPayload(32*1024))
		select {
		case <-phoneEnd.closed:
		case <-time.After(3 * time.Second):
			t.Fatal("session stayed open after unexpected frameWindow")
		}
	})

	t.Run("zero-increment window frame closes negotiated session", func(t *testing.T) {
		g := newTestGateway(t, http.NotFoundHandler(), &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"i": true}})
		phone, phoneEnd := startSession(t, g, helloPayload{Type: "pair", Invite: "i", DownlinkWindow: 64 * 1024}, phoneKey(t))
		phone.write(frameWindow, 1, windowPayload(0))
		select {
		case <-phoneEnd.closed:
		case <-time.After(3 * time.Second):
			t.Fatal("session stayed open after zero-increment frameWindow")
		}
	})
}

func TestPriorityPreemptionControlAndInteractiveBeatBulkDownload(t *testing.T) {
	sseSend := make(chan struct{})
	bulkSize := 1024 * 1024 // 1 MiB -> demotes to bulk after 128 KiB
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v0/document-versions/v1/content":
			w.Header().Set("Content-Type", "application/octet-stream")
			_, _ = w.Write(bytes.Repeat([]byte("B"), bulkSize))
		case "/v0/me":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"interactive":true}`))
		case "/v0/events":
			w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("event: ready\n\n"))
			<-sseSend
			_, _ = w.Write([]byte("event: live\n\n"))
		default:
			http.NotFound(w, r)
		}
	})
	g := newTestGateway(t, handler, &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"i": true}})
	gwWire, phoneEnd := newGatedPipe()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go g.serve(ctx, gwWire, "lan")
	phone := dialPhone(t, phoneEnd, g.PublicKey(), phoneKey(t), helloPayload{Type: "pair", Invite: "i"})

	// Open SSE stream 3 first and read its initial ready event.
	sseHead, _ := json.Marshal(requestHead{Method: "GET", Path: "/v0/events"})
	phone.write(frameRequest, 3, sseHead)
	phone.write(frameEnd, 3, nil)
	if f := phone.next(); f.stream != 3 || f.kind != frameResponse {
		t.Fatalf("expected SSE head, got %+v", f)
	}
	if f := phone.next(); f.stream != 3 || f.kind != frameData {
		t.Fatalf("expected SSE ready event, got %+v", f)
	}

	// Arm the wire gate deterministically right after the first 5 frames of
	// stream 1 (response head + 4 data frames = 240 KiB, past bulkStreamThreshold).
	gwWire.armGateAfter(5)

	// Start bulk download on stream 1 (1 MiB = ~18 frames total).
	dlHead, _ := json.Marshal(requestHead{Method: "GET", Path: "/v0/document-versions/v1/content"})
	phone.write(frameRequest, 1, dlHead)
	phone.write(frameEnd, 1, nil)

	select {
	case <-gwWire.writeHit:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for bulk frame to hit write gate")
	}

	// Enqueue control (ping), interactive RPC (stream 5), and SSE event (stream 3)
	// while stream 1 still has hundreds of KiB left to send.
	pingPayload, _ := json.Marshal(controlMessage{Type: "ping"})
	phone.write(frameControl, controlStream, pingPayload)
	rpcHead, _ := json.Marshal(requestHead{Method: "GET", Path: "/v0/me"})
	phone.write(frameRequest, 5, rpcHead)
	phone.write(frameEnd, 5, nil)
	close(sseSend)

	// Wait deterministically until pong, SSE live event (stream 3), and
	// interactive RPC (stream 5) are all queued in outbound before releasing the
	// write gate.
	sess := onlySession(t, g)
	waitCondition(t, 3*time.Second, "control/SSE/RPC frames queued", func() bool {
		sess.outbound.mu.Lock()
		defer sess.outbound.mu.Unlock()
		sq3 := sess.outbound.streams[3]
		sq5 := sess.outbound.streams[5]
		return len(sess.outbound.control) >= 1 &&
			sq3 != nil && len(sq3.frames) >= 1 &&
			sq5 != nil && sq5.finished && len(sq5.frames) >= 1
	})

	// Allow the already-in-flight frame plus remaining frames: pong, SSE, and
	// interactive RPC must all arrive well before stream 1 finishes.
	gwWire.setGated(false)
	gwWire.allowOne <- struct{}{}

	sawPong := false
	sawSSE := false
	sawRPC := false
	sawBulkEnd := false
	for !(sawPong && sawSSE && sawRPC) {
		f := phone.next()
		switch {
		case f.stream == controlStream && f.kind == frameControl && strings.Contains(string(f.payload), "pong"):
			sawPong = true
		case f.stream == 3 && f.kind == frameData && strings.Contains(string(f.payload), "live"):
			sawSSE = true
		case f.stream == 5 && f.kind == frameEnd:
			sawRPC = true
		case f.stream == 1 && f.kind == frameEnd:
			sawBulkEnd = true
		}
	}
	if sawBulkEnd {
		t.Fatal("control/interactive/SSE waited behind the entire bulk download instead of preempting it")
	}
}

func TestStreamResetPurgesQueuedBulkFramesImmediately(t *testing.T) {
	handlerDone := make(chan struct{})
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v0/me" {
			_, _ = w.Write([]byte("ok"))
			return
		}
		defer close(handlerDone)
		chunk := bytes.Repeat([]byte("D"), 32*1024)
		for range 128 { // 4 MiB
			if _, err := w.Write(chunk); err != nil {
				return
			}
		}
	})
	g := newTestGateway(t, handler, &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"i": true}})
	gwWire, phoneEnd := newGatedPipe()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go g.serve(ctx, gwWire, "lan")
	phone := dialPhone(t, phoneEnd, g.PublicKey(), phoneKey(t), helloPayload{Type: "pair", Invite: "i"})

	// Arm the wire gate deterministically after 6 frames (response head + 5 data
	// frames of 32 KiB = 160 KiB, firmly in streamBulk).
	gwWire.armGateAfter(6)

	dlHead, _ := json.Marshal(requestHead{Method: "GET", Path: "/v0/document-versions/v1/content"})
	phone.write(frameRequest, 1, dlHead)
	phone.write(frameEnd, 1, nil)

	select {
	case <-gwWire.writeHit:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for gated bulk write")
	}

	// Drain the exact 6 pre-gate frames that were already written to the wire.
	for range 6 {
		f := phone.next()
		if f.stream != 1 {
			t.Fatalf("expected pre-gate stream 1 frame, got stream %d", f.stream)
		}
	}

	// Reset stream 1 while wire is stalled; queued bulk frames must be purged.
	sess := onlySession(t, g)
	reset, _ := json.Marshal(resetPayload{Code: "CANCELLED"})
	phone.write(frameReset, 1, reset)
	select {
	case <-handlerDone:
	case <-time.After(3 * time.Second):
		t.Fatal("download handler did not exit after stream reset")
	}
	waitCondition(t, 3*time.Second, "stream 1 outbound queue purged", func() bool {
		sess.outbound.mu.Lock()
		defer sess.outbound.mu.Unlock()
		sq := sess.outbound.streams[1]
		return sq == nil || (sq.purged && len(sq.frames) == 0)
	})

	// Send a follow-up interactive request, then release the wire.
	rpcHead, _ := json.Marshal(requestHead{Method: "GET", Path: "/v0/me"})
	phone.write(frameRequest, 3, rpcHead)
	phone.write(frameEnd, 3, nil)

	gwWire.setGated(false)
	gwWire.allowOne <- struct{}{}

	staleFrames := 0
	for {
		f := phone.next()
		if f.stream == 1 {
			staleFrames++
			continue
		}
		if f.stream == 3 && f.kind == frameEnd {
			break
		}
	}
	// Only the single frame already popped into writeLoop before reset may
	// leave the wire — never the remaining ~120 frames of the 4 MiB download.
	if staleFrames > 1 {
		t.Fatalf("received %d stale frames from reset stream after gate release, want <= 1", staleFrames)
	}
}

func TestRelayBulkChunkingLimitsFrameSizeAndPreservesPayload(t *testing.T) {
	const totalSize = 256 * 1024
	wantBody := make([]byte, totalSize)
	for i := range wantBody {
		wantBody[i] = byte(i % 239)
	}
	handler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write(wantBody)
	})
	g := newTestGateway(t, handler, &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"i": true}})
	phone, _ := startSessionOnRoute(t, g, "relay", helloPayload{Type: "pair", Invite: "i"})

	head, _ := json.Marshal(requestHead{Method: "GET", Path: "/v0/document-versions/v1/content"})
	phone.write(frameRequest, 1, head)
	phone.write(frameEnd, 1, nil)

	var got bytes.Buffer
	sawBulkChunk := false
	for {
		f := phone.next()
		if f.stream != 1 {
			continue
		}
		switch f.kind {
		case frameResponse:
		case frameData:
			if got.Len() >= bulkStreamThreshold {
				sawBulkChunk = true
				if len(f.payload) > relayBulkDataChunk {
					t.Fatalf("relay bulk frame payload = %d bytes, want <= %d", len(f.payload), relayBulkDataChunk)
				}
			}
			got.Write(f.payload)
		case frameEnd:
			if !sawBulkChunk {
				t.Fatal("expected at least one bulk frame past bulkStreamThreshold")
			}
			if !bytes.Equal(got.Bytes(), wantBody) {
				t.Fatalf("relay download payload mismatch: got %d bytes, want %d", got.Len(), len(wantBody))
			}
			return
		case frameReset:
			t.Fatalf("unexpected stream reset: %s", f.payload)
		}
	}
}

func TestBulkPacerAIMDAndCongestionBackoff(t *testing.T) {
	t.Run("legacy relay paces smoothly, halves on slow writes, and recovers on fast writes", func(t *testing.T) {
		now := time.Unix(1000, 0)
		p := newBulkPacer(true, func() time.Time { return now })
		if got := p.delay(now); got != 0 {
			t.Fatalf("initial delay = %v, want 0", got)
		}

		// Fast 16 KiB write at 1 MiB/s -> ~15.625ms pacing delay.
		p.recordBulkWrite(now, relayBulkDataChunk, 2*time.Millisecond)
		wantPace := pacingDuration(relayBulkDataChunk, legacyRelayMaxBulkRate)
		if got := p.delay(now); got != wantPace {
			t.Fatalf("fast relay delay = %v, want %v", got, wantPace)
		}

		// Slow write (200ms >= slowWriteThreshold) halves rate and backs off by 200ms.
		now = now.Add(wantPace)
		p.recordBulkWrite(now, relayBulkDataChunk, 200*time.Millisecond)
		if p.rateBytesPerSec != legacyRelayMaxBulkRate/2 {
			t.Fatalf("rate after slow write = %d, want %d", p.rateBytesPerSec, legacyRelayMaxBulkRate/2)
		}
		if got := p.delay(now); got != 200*time.Millisecond {
			t.Fatalf("backoff delay = %v, want 200ms", got)
		}

		// Repeated congestion floors at legacyRelayMinBulkRate and caps backoff at maxBulkBackoff.
		for range 10 {
			now = now.Add(3 * time.Second)
			p.recordBulkWrite(now, relayBulkDataChunk, 5*time.Second)
		}
		if p.rateBytesPerSec != legacyRelayMinBulkRate {
			t.Fatalf("floored rate = %d, want %d", p.rateBytesPerSec, legacyRelayMinBulkRate)
		}
		if got := p.delay(now); got != maxBulkBackoff {
			t.Fatalf("capped backoff = %v, want %v", got, maxBulkBackoff)
		}

		// Fast writes recover additively once per second.
		now = now.Add(maxBulkBackoff + bulkRateIncreaseInterval)
		p.recordBulkWrite(now, relayBulkDataChunk, 2*time.Millisecond)
		if p.rateBytesPerSec != legacyRelayMinBulkRate+legacyRelayRateStep {
			t.Fatalf("recovered rate = %d, want %d", p.rateBytesPerSec, legacyRelayMinBulkRate+legacyRelayRateStep)
		}
	})

	t.Run("LAN or windowed session has zero fast-path delay but still backs off on congestion", func(t *testing.T) {
		now := time.Unix(2000, 0)
		p := newBulkPacer(false, func() time.Time { return now })
		p.recordBulkWrite(now, dataChunk, 5*time.Millisecond)
		if got := p.delay(now); got != 0 {
			t.Fatalf("LAN fast write delay = %v, want 0", got)
		}
		p.recordBulkWrite(now, dataChunk, 120*time.Millisecond)
		if got := p.delay(now); got != 120*time.Millisecond {
			t.Fatalf("LAN congested delay = %v, want 120ms", got)
		}
		now = now.Add(120 * time.Millisecond)
		p.recordBulkWrite(now, dataChunk, 3*time.Millisecond)
		if got := p.delay(now); got != 0 {
			t.Fatalf("LAN recovered delay = %v, want 0", got)
		}
		// Non-bulk slow write also pauses subsequent bulk frames.
		p.recordCongestion(now, 90*time.Millisecond)
		if got := p.delay(now); got != 90*time.Millisecond {
			t.Fatalf("non-bulk congestion delay = %v, want 90ms", got)
		}
	})
}

func TestOutboundQueueCleanupLeavesNoStreamEntries(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	q := newOutboundQueue(ctx)
	p := newBulkPacer(false, time.Now)

	for i := uint32(1); i <= 20; i += 2 {
		if err := q.enqueueStream(ctx, i, []byte("head"), 0, streamInteractive); err != nil {
			t.Fatal(err)
		}
		if err := q.enqueueStream(ctx, i, []byte("end"), 0, streamInteractive); err != nil {
			t.Fatal(err)
		}
		q.finishStream(i)
	}
	for {
		_, _, ok := q.next(time.Now(), p)
		if !ok {
			break
		}
	}
	q.mu.Lock()
	remaining := len(q.streams)
	q.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("outboundQueue retained %d finished stream entries, want 0", remaining)
	}
}

func TestWSWireSurvivesWebSocketPingUnderBackpressureAndCancelsWrite(t *testing.T) {
	serverReady := make(chan *websocket.Conn, 1)
	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		serverReady <- conn
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	payload := bytes.Repeat([]byte{0x5a}, 60*1024)

	// Part A:
	// (1) start a Write that blocks in the kernel for >1.2s while serverConn
	//     sends a WebSocket Ping;
	// (2) resume serverConn reading -> verify Pong arrives and a follow-up Write
	//     succeeds (proving gorilla's 1s writeWait did NOT fatally poison the wire).
	clientConn2, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial loopback ws: %v", err)
	}
	serverConn2 := <-serverReady
	defer serverConn2.Close()

	pongCh2 := make(chan string, 2)
	serverConn2.SetPongHandler(func(data string) error {
		pongCh2 <- data
		return nil
	})

	w2 := newWSWire(clientConn2)
	defer w2.Close(closeNormal, "")

	readCtx2, readCancel2 := context.WithCancel(context.Background())
	defer readCancel2()
	go func() {
		for {
			if _, err := w2.Read(readCtx2); err != nil {
				return
			}
		}
	}()

	// Pump frames until a write takes >120ms (blocking in kernel TCP sndbuf).
	pumpStop := make(chan struct{})
	pumpDone := make(chan error, 1)
	stalled := make(chan struct{})
	var stallOnce sync.Once
	go func() {
		for {
			select {
			case <-pumpStop:
				pumpDone <- nil
				return
			default:
			}
			t0 := time.Now()
			timer := time.AfterFunc(120*time.Millisecond, func() {
				stallOnce.Do(func() { close(stalled) })
			})
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			err := w2.Write(ctx, payload)
			timer.Stop()
			cancel()
			if err != nil {
				pumpDone <- fmt.Errorf("write after %v: %w", time.Since(t0), err)
				return
			}
		}
	}()

	select {
	case <-stalled:
	case err := <-pumpDone:
		t.Fatalf("pump ended before TCP backpressure stalled: %v", err)
	case <-time.After(5 * time.Second):
		close(pumpStop)
		t.Skip("loopback socket did not stall within 5s")
	}

	// Send a WebSocket Ping from the server while the client's TCP send buffer
	// is full, and hold back reading for 1.25s (> gorilla's default 1s writeWait).
	if err := serverConn2.WriteControl(websocket.PingMessage, []byte("keepalive"), time.Now().Add(2*time.Second)); err != nil {
		t.Fatalf("server send ping: %v", err)
	}
	time.Sleep(1250 * time.Millisecond)

	// Now stop pumping new frames and drain serverConn2 so the blocked Write
	// and Pong complete.
	close(pumpStop)
	serverReadDone := make(chan struct{})
	go func() {
		defer close(serverReadDone)
		for {
			_ = serverConn2.SetReadDeadline(time.Now().Add(5 * time.Second))
			if _, _, err := serverConn2.ReadMessage(); err != nil {
				return
			}
		}
	}()

	select {
	case err := <-pumpDone:
		if err != nil {
			t.Fatalf("wsWire failed during >1s backpressure + WebSocket ping (possible 1s PingHandler poisoning): %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("blocked wsWire.Write did not complete after peer resumed reading")
	}

	// Verify Pong arrived and wire is still healthy for a new binary Write.
	select {
	case got := <-pongCh2:
		if got != "keepalive" {
			t.Fatalf("pong payload = %q, want keepalive", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("did not receive WebSocket Pong after backpressure cleared")
	}
	if err := w2.Write(context.Background(), []byte("still-alive")); err != nil {
		t.Fatalf("follow-up wsWire.Write failed after ping under backpressure: %v", err)
	}

	// Part B: Verify wsWire.Write honors ctx cancellation promptly when blocked.
	clientConn3, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial second loopback ws: %v", err)
	}
	serverConn3 := <-serverReady
	defer serverConn3.Close()

	w3 := newWSWire(clientConn3)
	defer w3.Close(closeNormal, "")

	writeCtx3, writeCancel3 := context.WithTimeout(context.Background(), 30*time.Second)
	defer writeCancel3()
	stalled3 := make(chan struct{})
	var stallOnce3 sync.Once
	cancelDone := make(chan error, 1)
	go func() {
		for {
			timer := time.AfterFunc(120*time.Millisecond, func() {
				stallOnce3.Do(func() { close(stalled3) })
			})
			err := w3.Write(writeCtx3, payload)
			timer.Stop()
			if err != nil {
				cancelDone <- err
				return
			}
		}
	}()
	select {
	case <-stalled3:
	case err := <-cancelDone:
		t.Fatalf("write loop ended before TCP backpressure stalled: %v", err)
	case <-time.After(5 * time.Second):
		writeCancel3()
		t.Skip("loopback socket did not stall within 5s")
	}
	cancelledAt := time.Now()
	writeCancel3()
	select {
	case err := <-cancelDone:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("cancelled wsWire.Write error = %v, want context.Canceled", err)
		}
		if elapsed := time.Since(cancelledAt); elapsed > time.Second {
			t.Fatalf("cancelled wsWire.Write took %v, want < 1s", elapsed)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("wsWire.Write hung after context cancellation")
	}
}

func TestConcurrentBulkDownloadsRoundRobinFairly(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	q := newOutboundQueue(ctx)
	p := newBulkPacer(false, time.Now)

	for _, id := range []uint32{1, 3} {
		for seq := range 2 {
			payload := []byte(fmt.Sprintf("%d-%d", id, seq))
			if err := q.enqueueStream(ctx, id, payload, len(payload), streamBulk); err != nil {
				t.Fatal(err)
			}
		}
		q.finishStream(id)
	}

	var order []string
	for {
		f, _, ok := q.next(time.Now(), p)
		if !ok {
			break
		}
		order = append(order, string(f.plaintext))
	}
	want := []string{"1-0", "3-0", "1-1", "3-1"}
	if strings.Join(order, ",") != strings.Join(want, ",") {
		t.Fatalf("bulk round-robin order = %v, want %v", order, want)
	}
}

func TestBinaryWindowPayloadEncoding(t *testing.T) {
	got := windowPayload(0x01020304)
	if len(got) != 4 || binary.BigEndian.Uint32(got) != 0x01020304 {
		t.Fatalf("windowPayload = %x", got)
	}
}

func onlySession(t *testing.T, g *Gateway) *session {
	t.Helper()
	var found *session
	waitCondition(t, 3*time.Second, "tracked session", func() bool {
		g.mu.Lock()
		defer g.mu.Unlock()
		for s := range g.sessions {
			found = s
			return true
		}
		return false
	})
	return found
}

func waitCondition(t *testing.T, timeout time.Duration, desc string, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		if check() {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", desc)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

func TestEnqueueUrgentBroadcastWakesAllWaitersWhenSiblingCancels(t *testing.T) {
	// Park two waiters with independent contexts on a full urgent queue inside
	// a synctest bubble so both are guaranteed blocked in select. Free exactly
	// one slot and cancel whichever waiter wakes first before it re-acquires
	// q.mu: a cap-1 token channel loses the single wakeup token and strands the
	// surviving waiter permanently, whereas close-and-replace broadcasts to both.
	synctest.Test(t, func(t *testing.T) {
		sessionCtx, sessionCancel := context.WithCancel(context.Background())
		defer sessionCancel()
		q := newOutboundQueue(sessionCtx)
		p := newBulkPacer(false, time.Now)

		for range urgentQueueDepth {
			if err := q.enqueueUrgent(sessionCtx, []byte("fill")); err != nil {
				t.Fatalf("fill urgent queue: %v", err)
			}
		}

		ctxA, cancelA := context.WithCancel(sessionCtx)
		defer cancelA()
		ctxB, cancelB := context.WithCancel(sessionCtx)
		defer cancelB()

		var cancelFirstOnce sync.Once
		q.afterBoundedWake = func(ctx context.Context) {
			cancelFirstOnce.Do(func() {
				if ctx == ctxA {
					cancelA()
				} else {
					cancelB()
				}
			})
		}

		errA := make(chan error, 1)
		go func() {
			errA <- q.enqueueUrgent(ctxA, []byte("waiter-a"))
		}()
		errB := make(chan error, 1)
		go func() {
			errB <- q.enqueueUrgent(ctxB, []byte("waiter-b"))
		}()

		// Guarantee both waiters are durably blocked in enqueueBounded's select.
		synctest.Wait()

		// Free exactly one slot.
		if _, _, ok := q.next(time.Now(), p); !ok {
			t.Fatal("expected queued urgent frame")
		}
		synctest.Wait()

		var gotA, gotB error
		select {
		case gotA = <-errA:
		default:
			t.Fatal("waiter A stranded after sibling cancelled (lost wakeup)")
		}
		select {
		case gotB = <-errB:
		default:
			t.Fatal("waiter B stranded after sibling cancelled (lost wakeup)")
		}
		if !((errors.Is(gotA, context.Canceled) && gotB == nil) ||
			(errors.Is(gotB, context.Canceled) && gotA == nil)) {
			t.Fatalf("waiter results = (%v, %v), want one context.Canceled and one nil", gotA, gotB)
		}
	})
}

func TestEnqueueStreamChecksContextUnderLockAfterPurge(t *testing.T) {
	sessionCtx, sessionCancel := context.WithCancel(context.Background())
	defer sessionCancel()
	q := newOutboundQueue(sessionCtx)

	arrived := make(chan struct{})
	proceed := make(chan struct{})
	var once sync.Once
	q.beforeStreamLock = func() {
		once.Do(func() {
			close(arrived)
			<-proceed
		})
	}

	streamCtx, streamCancel := context.WithCancelCause(sessionCtx)
	errCh := make(chan error, 1)
	go func() {
		errCh <- q.enqueueStream(streamCtx, 7, []byte("late-first-frame"), 16, streamInteractive)
	}()

	// Pause producer after it has entered enqueueStream with a live streamCtx
	// (past any pre-lock ctx.Err() check) and right before acquiring q.mu.
	<-arrived
	streamCancel(errStreamReset)
	q.purgeStream(7)
	close(proceed)

	select {
	case err := <-errCh:
		if !errors.Is(err, errStreamReset) {
			t.Fatalf("enqueueStream err = %v, want errStreamReset", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("enqueueStream did not return")
	}
	q.mu.Lock()
	_, exists := q.streams[7]
	streamFrames := q.streamFrames
	streamBytes := q.streamBytes
	q.mu.Unlock()
	if exists || streamFrames != 0 || streamBytes != 0 {
		t.Fatalf("cancelled stream leaked queue state: exists=%v frames=%d bytes=%d", exists, streamFrames, streamBytes)
	}
}

func TestOutboundQueueBoundsFinishedHTTPResponsesAndReclaimsBudget(t *testing.T) {
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("ok"))
	})
	g := newTestGateway(t, handler, &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"i": true}})
	gw, phoneEnd := newGatedPipe()

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go g.serve(ctx, gw, "lan")
	phone := dialPhone(t, phoneEnd, g.PublicKey(), phoneKey(t), helloPayload{Type: "pair", Invite: "i"})
	sess := onlySession(t, g)

	// Stall outbound writes before sending bursts of short HTTP requests.
	gw.setGated(true)

	// Send short HTTP requests (each producing response + data + end = 3 frames)
	// in batches below maxOpenStreams (64). The first two batches finish their
	// handlers and leave s.streams completely while their responses remain queued;
	// the third batch saturates maxStreamQueuedFrames (256) and triggers
	// backpressure without ever hitting maxOpenStreams.
	const (
		batch1        = 40
		batch2        = 40
		batch3        = 15
		totalRequests = batch1 + batch2 + batch3
	)
	sendBatch := func(start, count int) {
		for i := start; i < start+count; i++ {
			streamID := uint32(1 + i*2)
			reqHead, _ := json.Marshal(requestHead{Method: http.MethodGet, Path: "/v0/rooms"})
			phone.write(frameRequest, streamID, reqHead)
			phone.write(frameEnd, streamID, nil)
		}
	}

	sendBatch(0, batch1)
	waitCondition(t, 3*time.Second, "batch 1 finished handlers queued", func() bool {
		sess.mu.Lock()
		openStreams := len(sess.streams)
		sess.mu.Unlock()
		sess.outbound.mu.Lock()
		frames := sess.outbound.streamFrames
		sess.outbound.mu.Unlock()
		// One frame is popped by writeLoop and blocked on the gated wire.
		return openStreams == 0 && frames == batch1*3-1
	})

	sendBatch(batch1, batch2)
	waitCondition(t, 3*time.Second, "batch 2 finished handlers queued", func() bool {
		sess.mu.Lock()
		openStreams := len(sess.streams)
		sess.mu.Unlock()
		sess.outbound.mu.Lock()
		frames := sess.outbound.streamFrames
		sess.outbound.mu.Unlock()
		return openStreams == 0 && frames == (batch1+batch2)*3-1
	})

	sendBatch(batch1+batch2, batch3)

	// Wait until the outbound session budget saturates.
	waitCondition(t, 3*time.Second, "session stream frame budget saturated", func() bool {
		sess.outbound.mu.Lock()
		defer sess.outbound.mu.Unlock()
		return sess.outbound.streamFrames == maxStreamQueuedFrames
	})

	// Before unblocking writes, verify session backlog is strictly bounded AND
	// readLoop still accepts control pings into the control queue.
	sess.outbound.mu.Lock()
	queuedFrames := sess.outbound.streamFrames
	queuedBytes := sess.outbound.streamBytes
	sess.outbound.mu.Unlock()
	if queuedFrames > maxStreamQueuedFrames {
		t.Fatalf("queued stream frames = %d, exceeds cap %d", queuedFrames, maxStreamQueuedFrames)
	}
	if queuedBytes > maxStreamQueuedBytes {
		t.Fatalf("queued stream bytes = %d, exceeds cap %d", queuedBytes, maxStreamQueuedBytes)
	}

	ping, _ := json.Marshal(controlMessage{Type: "ping"})
	phone.write(frameControl, controlStream, ping)
	waitCondition(t, 2*time.Second, "control pong enqueued while stream budget full", func() bool {
		sess.outbound.mu.Lock()
		defer sess.outbound.mu.Unlock()
		return len(sess.outbound.control) > 0
	})

	// Unblock writes and verify control pong preempts and all queued responses drain,
	// reclaiming the session stream budget completely.
	gw.setGated(false)
	gw.allowOne <- struct{}{}
	gotPong := false
	ended := 0
	deadline := time.After(5 * time.Second)
	for !gotPong || ended < totalRequests {
		select {
		case f := <-phone.frames:
			if f.stream == controlStream && f.kind == frameControl {
				var msg controlMessage
				if json.Unmarshal(f.payload, &msg) == nil && msg.Type == "pong" {
					gotPong = true
				}
			}
			if f.kind == frameEnd {
				ended++
			}
		case <-deadline:
			t.Fatalf("drain timed out: gotPong=%v ended=%d/%d", gotPong, ended, totalRequests)
		}
	}
	waitCondition(t, 2*time.Second, "stream budget reclaimed to zero", func() bool {
		sess.outbound.mu.Lock()
		defer sess.outbound.mu.Unlock()
		return sess.outbound.streamFrames == 0 && sess.outbound.streamBytes == 0 && len(sess.outbound.streams) == 0
	})

	// Verify purge and close also reclaim stream budget and wake blocked producers.
	qCtx, qCancel := context.WithCancel(context.Background())
	defer qCancel()
	q := newOutboundQueue(qCtx)
	for i := range maxStreamQueuedFrames {
		streamID := uint32(1 + (i/interactiveStreamQueueDepth)*2)
		if err := q.enqueueStream(qCtx, streamID, []byte("x"), 1, streamInteractive); err != nil {
			t.Fatalf("fill stream budget %d: %v", i, err)
		}
	}
	blocked := make(chan error, 1)
	go func() {
		blocked <- q.enqueueStream(qCtx, 999, []byte("after-purge"), 11, streamInteractive)
	}()
	q.purgeStream(1)
	select {
	case err := <-blocked:
		if err != nil {
			t.Fatalf("producer blocked on session budget failed after purge: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("producer blocked on session budget did not wake after purgeStream")
	}
	q.close()

	// Verify byte budget (maxStreamQueuedBytes) caps large frames BEFORE the
	// frame count cap is hit, and purgeStream reclaims bytes and wakes blocked producers.
	bCtx, bCancel := context.WithCancel(context.Background())
	defer bCancel()
	bq := newOutboundQueue(bCtx)
	bigPayload := make([]byte, 512*1024)
	chunksToFillBytes := maxStreamQueuedBytes / len(bigPayload) // 16 frames << 256 frame cap
	for i := range chunksToFillBytes {
		streamID := uint32(1 + (i/interactiveStreamQueueDepth)*2)
		if err := bq.enqueueStream(bCtx, streamID, bigPayload, len(bigPayload), streamInteractive); err != nil {
			t.Fatalf("fill byte budget %d: %v", i, err)
		}
	}
	bq.mu.Lock()
	gotFrames, gotBytes := bq.streamFrames, bq.streamBytes
	bq.mu.Unlock()
	if gotFrames != chunksToFillBytes || gotBytes != maxStreamQueuedBytes {
		t.Fatalf("byte-saturated queue = (%d frames, %d bytes), want (%d, %d)", gotFrames, gotBytes, chunksToFillBytes, maxStreamQueuedBytes)
	}
	byteBlocked := make(chan error, 1)
	go func() {
		byteBlocked <- bq.enqueueStream(bCtx, 999, bigPayload, len(bigPayload), streamInteractive)
	}()
	// Confirm producer stays blocked while byte budget is full, then wakes on purgeStream.
	select {
	case err := <-byteBlocked:
		t.Fatalf("producer exceeded byte budget before purge: %v", err)
	case <-time.After(30 * time.Millisecond):
	}
	bq.purgeStream(1)
	select {
	case err := <-byteBlocked:
		if err != nil {
			t.Fatalf("byte-blocked producer failed after purge: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("byte-blocked producer did not wake after purgeStream")
	}
	bq.close()
	q.mu.Lock()
	closedFrames, closedBytes := q.streamFrames, q.streamBytes
	q.mu.Unlock()
	if closedFrames != 0 || closedBytes != 0 {
		t.Fatalf("after close: frames=%d bytes=%d, want 0, 0", closedFrames, closedBytes)
	}
}

// gateWriteNetConn wraps a real loopback net.Conn so WebSocket tests can stall
// or fail kernel writes deterministically while honoring SetWriteDeadline.
type gateWriteNetConn struct {
	net.Conn
	mu          sync.Mutex
	block       bool
	writeErr    error
	deadline    time.Time
	writeSignal chan struct{}
	unblock     chan struct{}
}

func newGateWriteNetConn(inner net.Conn) *gateWriteNetConn {
	return &gateWriteNetConn{
		Conn:        inner,
		writeSignal: make(chan struct{}, 4),
		unblock:     make(chan struct{}),
	}
}

func (c *gateWriteNetConn) setBlocked(blocked bool) {
	c.mu.Lock()
	if c.block == blocked {
		c.mu.Unlock()
		return
	}
	c.block = blocked
	if !blocked {
		close(c.unblock)
		c.unblock = make(chan struct{})
	}
	c.mu.Unlock()
}

func (c *gateWriteNetConn) setWriteErr(err error) {
	c.mu.Lock()
	c.writeErr = err
	close(c.unblock)
	c.unblock = make(chan struct{})
	c.mu.Unlock()
}

func (c *gateWriteNetConn) SetWriteDeadline(t time.Time) error {
	c.mu.Lock()
	c.deadline = t
	if !t.IsZero() && !t.After(time.Now()) {
		close(c.unblock)
		c.unblock = make(chan struct{})
	}
	c.mu.Unlock()
	return c.Conn.SetWriteDeadline(t)
}

func (c *gateWriteNetConn) Write(p []byte) (int, error) {
	for {
		c.mu.Lock()
		if c.writeErr != nil {
			err := c.writeErr
			c.mu.Unlock()
			return 0, err
		}
		if !c.block {
			c.mu.Unlock()
			return c.Conn.Write(p)
		}
		if !c.deadline.IsZero() && !c.deadline.After(time.Now()) {
			c.mu.Unlock()
			return 0, &net.OpError{Op: "write", Net: "tcp", Err: context.DeadlineExceeded}
		}
		wait := c.unblock
		deadline := c.deadline
		c.mu.Unlock()

		select {
		case c.writeSignal <- struct{}{}:
		default:
		}
		if !deadline.IsZero() {
			timer := time.NewTimer(time.Until(deadline))
			select {
			case <-wait:
				timer.Stop()
			case <-timer.C:
			}
		} else {
			<-wait
		}
	}
}

func TestWSWireNonBlockingPongUnderBackpressureAndShutdown(t *testing.T) {
	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	serverConns := make(chan *websocket.Conn, 4)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		serverConns <- conn
	}))
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

	dialGated := func() (*wsWire, *websocket.Conn, *gateWriteNetConn) {
		var gated *gateWriteNetConn
		dialer := websocket.Dialer{
			NetDialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				raw, err := (&net.Dialer{}).DialContext(ctx, network, addr)
				if err != nil {
					return nil, err
				}
				gated = newGateWriteNetConn(raw)
				return gated, nil
			},
		}
		clientConn, _, err := dialer.Dial(wsURL, nil)
		if err != nil {
			t.Fatalf("dial gated ws: %v", err)
		}
		serverConn := <-serverConns
		return newWSWire(clientConn), serverConn, gated
	}

	// Case 1: Business write is stalled; server sends Ping followed by a binary
	// frame. Read must deliver the binary frame immediately WITHOUT unblocking
	// writes, and cancelling Write + Close must finish promptly.
	w1, s1, gate1 := dialGated()
	defer s1.Close()
	gate1.setBlocked(true)

	writeCtx1, writeCancel1 := context.WithCancel(context.Background())
	defer writeCancel1()
	writeDone1 := make(chan error, 1)
	go func() {
		writeDone1 <- w1.Write(writeCtx1, []byte("stalled-business-write"))
	}()
	select {
	case <-gate1.writeSignal:
	case <-time.After(2 * time.Second):
		t.Fatal("case 1 business write did not enter blocked net.Conn.Write")
	}

	if err := s1.WriteControl(websocket.PingMessage, []byte("ka-1"), time.Now().Add(time.Second)); err != nil {
		t.Fatalf("server ping 1: %v", err)
	}
	if err := s1.WriteMessage(websocket.BinaryMessage, []byte("control-while-stalled")); err != nil {
		t.Fatalf("server binary 1: %v", err)
	}
	readCtx1, readCancel1 := context.WithTimeout(context.Background(), 2*time.Second)
	defer readCancel1()
	got1, err := w1.Read(readCtx1)
	if err != nil {
		t.Fatalf("w1.Read blocked or failed while write stalled + ping arrived: %v", err)
	}
	if string(got1) != "control-while-stalled" {
		t.Fatalf("w1.Read = %q, want control-while-stalled", got1)
	}

	shutdownAt1 := time.Now()
	writeCancel1()
	select {
	case err := <-writeDone1:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("cancelled w1.Write err = %v, want context.Canceled", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("w1.Write hung on cancellation")
	}
	w1.Close(closeNormal, "")
	if elapsed := time.Since(shutdownAt1); elapsed > 2*time.Second {
		t.Fatalf("case 1 shutdown took %v, want < 2s", elapsed)
	}

	// Case 2: Only Pong write is blocked (no active or failed business write).
	// Read must deliver subsequent binary frames while Pong is blocked AND
	// cancelling Read + Close must finish promptly without waiting 60s.
	w2, s2, gate2 := dialGated()
	defer s2.Close()
	gate2.setBlocked(true)

	if err := s2.WriteControl(websocket.PingMessage, []byte("ka-pong-only"), time.Now().Add(time.Second)); err != nil {
		t.Fatalf("server ping 2: %v", err)
	}
	if err := s2.WriteMessage(websocket.BinaryMessage, []byte("control-while-pong-blocked")); err != nil {
		t.Fatalf("server binary 2: %v", err)
	}
	readCtx2, readCancel2 := context.WithTimeout(context.Background(), 2*time.Second)
	defer readCancel2()
	got2, err := w2.Read(readCtx2)
	if err != nil {
		t.Fatalf("w2.Read blocked while only Pong write was blocked: %v", err)
	}
	if string(got2) != "control-while-pong-blocked" {
		t.Fatalf("w2.Read = %q, want control-while-pong-blocked", got2)
	}
	// Confirm pongLoop actually entered the blocked socket write.
	select {
	case <-gate2.writeSignal:
	case <-time.After(2 * time.Second):
		t.Fatal("pongLoop did not enter blocked Pong write")
	}

	readCtx3, readCancel3 := context.WithCancel(context.Background())
	readDone3 := make(chan error, 1)
	go func() {
		_, err := w2.Read(readCtx3)
		readDone3 <- err
	}()
	_ = s2.WriteControl(websocket.PingMessage, []byte("ka-burst"), time.Now().Add(time.Second))
	shutdownAt2 := time.Now()
	readCancel3()
	select {
	case err := <-readDone3:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("cancelled w2.Read err = %v, want context.Canceled", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("w2.Read hung on cancellation while Pong write was blocked")
	}
	w2.Close(closeNormal, "")
	if elapsed := time.Since(shutdownAt2); elapsed > 2*time.Second {
		t.Fatalf("case 2 shutdown took %v, want < 2s", elapsed)
	}

	// Case 3: Pong write failures are surfaced to Read instead of silently dropped.
	w3, s3, gate3 := dialGated()
	defer s3.Close()
	defer w3.Close(closeNormal, "")
	pongFail := errors.New("broken pong pipe")
	gate3.setWriteErr(pongFail)

	readDone4 := make(chan error, 1)
	readCtx4, readCancel4 := context.WithTimeout(context.Background(), 2*time.Second)
	defer readCancel4()
	go func() {
		_, err := w3.Read(readCtx4)
		readDone4 <- err
	}()
	if err := s3.WriteControl(websocket.PingMessage, []byte("ka-fail"), time.Now().Add(time.Second)); err != nil {
		t.Fatalf("server ping 3: %v", err)
	}
	select {
	case err := <-readDone4:
		if !errors.Is(err, pongFail) {
			t.Fatalf("w3.Read err after Pong write failure = %v, want %v", err, pongFail)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("w3.Read did not surface Pong write failure")
	}
}

func TestPurgeStreamRemovesUrgentFramesForResetStreamOnly(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	q := newOutboundQueue(ctx)
	p := newBulkPacer(false, time.Now)

	// Interleave urgent frames from stream 1 (to be reset) and stream 3 (healthy,
	// ending normally with frameEnd).
	if err := q.enqueueUrgentStream(ctx, 1, false, []byte("s1-voice-1")); err != nil {
		t.Fatal(err)
	}
	if err := q.enqueueUrgentStream(ctx, 3, false, []byte("s3-voice-1")); err != nil {
		t.Fatal(err)
	}
	if err := q.enqueueUrgentStream(ctx, 1, false, []byte("s1-window")); err != nil {
		t.Fatal(err)
	}
	if err := q.enqueueUrgentStream(ctx, 3, false, []byte("s3-voice-2")); err != nil {
		t.Fatal(err)
	}
	if err := q.enqueueUrgentStream(ctx, 3, false, []byte("s3-end")); err != nil {
		t.Fatal(err)
	}
	if err := q.enqueueUrgentStream(ctx, 1, true, []byte("s1-reset")); err != nil {
		t.Fatal(err)
	}

	q.purgeStream(1)

	var got []string
	for {
		f, _, ok := q.next(time.Now(), p)
		if !ok {
			break
		}
		got = append(got, string(f.plaintext))
	}
	want := []string{"s3-voice-1", "s3-voice-2", "s3-end", "s1-reset"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("remaining urgent frames = %v, want %v", got, want)
	}
}

func TestStreamSendWindowCapsGrantsAtNegotiatedWindow(t *testing.T) {
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	const negotiated = 512 * 1024 // strictly smaller than maxDownlinkWindow (4 MiB)
	s := &session{
		ctx:            ctx,
		cancel:         cancel,
		downlinkWindow: negotiated,
		outbound:       newOutboundQueue(ctx),
	}
	st := newStream(s, 1)

	got, err := st.reserveSendWindow(ctx, 128*1024)
	if err != nil || got != 128*1024 {
		t.Fatalf("reserveSendWindow(128KiB) = (%d, %v), want (128KiB, nil)", got, err)
	}
	// Partial credit grant stays below negotiated cap.
	st.grantSendWindow(64 * 1024)
	st.mu.Lock()
	afterPartial := st.sendWindow
	st.mu.Unlock()
	if afterPartial != negotiated-64*1024 {
		t.Fatalf("after partial grant sendWindow = %d, want %d", afterPartial, negotiated-64*1024)
	}
	// Over-granting must cap at the session's negotiated window, never expanding to maxDownlinkWindow.
	st.grantSendWindow(uint32(maxDownlinkWindow))
	st.mu.Lock()
	afterCap := st.sendWindow
	st.mu.Unlock()
	if afterCap != negotiated {
		t.Fatalf("after over-grant sendWindow = %d, want negotiated cap %d (not %d)", afterCap, negotiated, maxDownlinkWindow)
	}
}

type idleCloseContendedWire struct {
	writeStarted chan struct{}
	writeMu      sync.Mutex
	readCh       chan error
	closeCode    int
	closeReason  string
	closeCalled  chan struct{}
	closeOnce    sync.Once
}

func (w *idleCloseContendedWire) Read(ctx context.Context) ([]byte, error) {
	select {
	case err := <-w.readCh:
		return nil, err
	case <-ctx.Done():
		return nil, context.Cause(ctx)
	}
}

func (w *idleCloseContendedWire) Write(ctx context.Context, _ []byte) error {
	w.writeMu.Lock()
	defer w.writeMu.Unlock()
	select {
	case <-w.writeStarted:
	default:
		close(w.writeStarted)
	}
	<-ctx.Done()
	return context.Cause(ctx)
}

func (w *idleCloseContendedWire) Close(code int, reason string) {
	w.closeOnce.Do(func() {
		// Mirror wsWire.Close acquiring writeMu: if Close were called before
		// shutdown cancelled the blocked Write, this would deadlock.
		w.writeMu.Lock()
		w.closeCode = code
		w.closeReason = reason
		w.writeMu.Unlock()
		close(w.closeCalled)
	})
}

func TestIdleTimeoutCancelsBlockedWriteBeforeClosingWire(t *testing.T) {
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)

	w := &idleCloseContendedWire{
		writeStarted: make(chan struct{}),
		readCh:       make(chan error, 1),
		closeCalled:  make(chan struct{}),
	}
	_, send, err := handshakePair(t)
	if err != nil {
		t.Fatalf("handshakePair: %v", err)
	}
	s := &session{
		wire:     w,
		send:     send,
		ctx:      ctx,
		cancel:   cancel,
		outbound: newOutboundQueue(ctx),
		pacer:    newBulkPacer(false, time.Now),
		streams:  map[uint32]*stream{},
	}
	if err := s.outbound.enqueueControl(ctx, []byte("block-write")); err != nil {
		t.Fatalf("enqueueControl: %v", err)
	}

	runDone := make(chan struct{})
	go func() {
		defer close(runDone)
		s.run()
	}()

	select {
	case <-w.writeStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("writeLoop did not enter blocked Write")
	}

	// Simulate readLoop hitting idleTimeout while writeLoop holds writeMu.
	w.readCh <- context.DeadlineExceeded

	select {
	case <-runDone:
	case <-time.After(2 * time.Second):
		t.Fatal("session.run deadlocked on idle timeout while writeLoop held writeMu")
	}
	if w.closeCode != closeIdle || w.closeReason != "idle" {
		t.Fatalf("wire.Close = (%d, %q), want (%d, %q)", w.closeCode, w.closeReason, closeIdle, "idle")
	}
}

func handshakePair(t *testing.T) (*noise.CipherState, *noise.CipherState, error) {
	t.Helper()
	hostKey, err := NewStaticKey(bytes.Repeat([]byte{7}, 32))
	if err != nil {
		return nil, nil, err
	}
	clientKey := phoneKey(t)
	r, err := newResponder(hostKey)
	if err != nil {
		return nil, nil, err
	}
	initState, err := noise.NewHandshakeState(noise.Config{
		CipherSuite:   cipherSuite,
		Pattern:       noise.HandshakeXK,
		Initiator:     true,
		Prologue:      prologue(hostKey.pair.Public),
		StaticKeypair: clientKey,
		PeerStatic:    hostKey.pair.Public,
	})
	if err != nil {
		return nil, nil, err
	}
	msg1, _, _, err := initState.WriteMessage(nil, nil)
	if err != nil {
		return nil, nil, err
	}
	if err := r.readFirst(msg1); err != nil {
		return nil, nil, err
	}
	msg2, err := r.writeSecond()
	if err != nil {
		return nil, nil, err
	}
	if _, _, _, err := initState.ReadMessage(nil, msg2); err != nil {
		return nil, nil, err
	}
	msg3, _, _, err := initState.WriteMessage(nil, []byte(`{"type":"resume"}`))
	if err != nil {
		return nil, nil, err
	}
	_, _, recv, send, err := r.readThird(msg3)
	return recv, send, err
}

func TestVoiceBridgeNormalCloseAndResetOrdering(t *testing.T) {
	openVoiceSession := func(t *testing.T, onBridge func(conn *websocket.Conn)) (*session, *testPhone, *gatedWire) {
		t.Helper()
		up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		bridgeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn, err := up.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				onBridge(conn)
			}()
		}))
		t.Cleanup(bridgeSrv.Close)

		g := newTestGateway(t, http.NewServeMux(), &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"i": true}})
		g.voiceBridgeURL = "ws" + strings.TrimPrefix(bridgeSrv.URL, "http")
		gw, phoneEnd := newGatedPipe()

		ctx, cancel := context.WithCancel(context.Background())
		t.Cleanup(cancel)
		go g.serve(ctx, gw, "lan")
		phone := dialPhone(t, phoneEnd, g.PublicKey(), phoneKey(t), helloPayload{Type: "pair", Invite: "i"})
		sess := onlySession(t, g)

		head, _ := json.Marshal(socketHead{Path: voiceBridgePath})
		phone.write(frameSocket, 1, head)
		resp := phone.next()
		if resp.stream != 1 || resp.kind != frameResponse {
			t.Fatalf("expected 101 frameResponse for voice socket, got stream=%d kind=%v", resp.stream, resp.kind)
		}
		return sess, phone, gw
	}

	t.Run("bridge sends final error then closes while downlink paused", func(t *testing.T) {
		bridgeReady := make(chan struct{})
		sendAndClose := make(chan struct{})
		sess, phone, gw := openVoiceSession(t, func(conn *websocket.Conn) {
			close(bridgeReady)
			<-sendAndClose
			_ = conn.WriteMessage(websocket.TextMessage, []byte(`{"type":"error","code":"VOICE_FATAL"}`))
			_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, "done"), time.Now().Add(time.Second))
		})
		<-bridgeReady

		// Pause downlink before the bridge sends its terminal error and closes.
		gw.setGated(true)
		close(sendAndClose)

		// Wait until dispatchSocket finishes completely (including st.finish) while
		// downlink is still paused, proving normal exit does NOT purge urgent frames.
		waitCondition(t, 3*time.Second, "voice stream finished while downlink paused", func() bool {
			sess.mu.Lock()
			defer sess.mu.Unlock()
			return len(sess.streams) == 0
		})

		// Resume downlink and verify the phone receives the final error message
		// followed by exactly one End frame.
		gw.setGated(false)
		gw.allowOne <- struct{}{}

		first := phone.next()
		if first.stream != 1 || first.kind != frameText || string(first.payload) != `{"type":"error","code":"VOICE_FATAL"}` {
			t.Fatalf("first frame after resume = (stream=%d kind=%v payload=%q), want final error text", first.stream, first.kind, first.payload)
		}
		second := phone.next()
		if second.stream != 1 || second.kind != frameEnd {
			t.Fatalf("second frame after resume = (stream=%d kind=%v), want frameEnd", second.stream, second.kind)
		}
		select {
		case extra := <-phone.frames:
			t.Fatalf("unexpected extra frame after voice End: stream=%d kind=%v payload=%q", extra.stream, extra.kind, extra.payload)
		case <-time.After(60 * time.Millisecond):
		}
	})

	t.Run("phone sends stop and End first and receives unique End to release socket", func(t *testing.T) {
		gotStop := make(chan string, 1)
		sess, phone, _ := openVoiceSession(t, func(conn *websocket.Conn) {
			for {
				kind, msg, err := conn.ReadMessage()
				if err != nil {
					return
				}
				if kind == websocket.TextMessage {
					select {
					case gotStop <- string(msg):
					default:
					}
				}
			}
		})

		phone.write(frameText, 1, []byte(`{"type":"stop"}`))
		phone.write(frameEnd, 1, nil)

		select {
		case msg := <-gotStop:
			if msg != `{"type":"stop"}` {
				t.Fatalf("bridge received %q, want stop message", msg)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("bridge did not receive phone stop message")
		}

		// Ignore any upload-window credit returned for the stop frame itself; the
		// gateway must emit a unique frameEnd on stream 1.
		var endFrame frame
		for {
			f := phone.next()
			if f.stream == 1 && f.kind == frameWindow {
				continue
			}
			endFrame = f
			break
		}
		if endFrame.stream != 1 || endFrame.kind != frameEnd {
			t.Fatalf("expected unique frameEnd on stream 1, got stream=%d kind=%v", endFrame.stream, endFrame.kind)
		}
		waitCondition(t, 2*time.Second, "voice stream released after normal phone stop", func() bool {
			sess.mu.Lock()
			defer sess.mu.Unlock()
			return len(sess.streams) == 0
		})
		select {
		case extra := <-phone.frames:
			t.Fatalf("unexpected extra frame after phone-initiated stop: stream=%d kind=%v", extra.stream, extra.kind)
		case <-time.After(60 * time.Millisecond):
		}
	})

	t.Run("phone reset while End waits on full urgent queue drops stale frames without affecting other streams", func(t *testing.T) {
		bridgeReady := make(chan struct{})
		fillAndClose := make(chan struct{})
		sess, phone, gw := openVoiceSession(t, func(conn *websocket.Conn) {
			close(bridgeReady)
			<-fillAndClose
			// Fill the remaining urgentQueueDepth-1 slots with stream 1 messages,
			// then close so dispatchSocket blocks trying to enqueue frameEnd.
			for i := range urgentQueueDepth - 1 {
				if err := conn.WriteMessage(websocket.TextMessage, []byte(fmt.Sprintf("msg-%d", i))); err != nil {
					return
				}
			}
			_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, "done"), time.Now().Add(time.Second))
		})
		<-bridgeReady

		// Pause downlink and seed two urgent frames for another stream (99):
		// the first is popped by writeLoop onto the gated wire, the second stays
		// inside sess.outbound.urgent to verify purgeStream(1) preserves it.
		gw.setGated(true)
		if err := sess.emitUrgent(sess.ctx, frameText, 99, []byte("other-inflight")); err != nil {
			t.Fatalf("emit other stream inflight frame: %v", err)
		}
		if err := sess.emitUrgent(sess.ctx, frameText, 99, []byte("other-queued")); err != nil {
			t.Fatalf("emit other stream queued frame: %v", err)
		}
		// Ensure writeLoop popped the first frame so the second occupies 1 urgent slot.
		waitCondition(t, 2*time.Second, "other stream frame occupies 1 urgent slot", func() bool {
			sess.outbound.mu.Lock()
			defer sess.outbound.mu.Unlock()
			return len(sess.outbound.urgent) == 1
		})

		close(fillAndClose)

		// Wait deterministically until urgent is full and dispatchSocket's final
		// frameEnd is blocked waiting for urgent queue space.
		waitCondition(t, 3*time.Second, "frameEnd blocked waiting on full urgent queue", func() bool {
			sess.outbound.mu.Lock()
			defer sess.outbound.mu.Unlock()
			return len(sess.outbound.urgent) == urgentQueueDepth && sess.outbound.urgentWaiters == 1
		})

		// Phone explicitly resets stream 1 while End is waiting.
		phone.write(frameReset, 1, nil)

		waitCondition(t, 3*time.Second, "reset stream released and urgent waiter unwound", func() bool {
			sess.mu.Lock()
			openStreams := len(sess.streams)
			sess.mu.Unlock()
			sess.outbound.mu.Lock()
			waiters := sess.outbound.urgentWaiters
			sess.outbound.mu.Unlock()
			return openStreams == 0 && waiters == 0
		})

		// Only stream 99's queued frame may remain; zero stream 1 frames or End.
		sess.outbound.mu.Lock()
		remaining := append([]outboundFrame(nil), sess.outbound.urgent...)
		sess.outbound.mu.Unlock()
		if len(remaining) != 1 || remaining[0].streamID != 99 {
			t.Fatalf("remaining urgent frames after reset = %d (first stream=%d), want 1 frame for stream 99", len(remaining), func() uint32 {
				if len(remaining) > 0 {
					return remaining[0].streamID
				}
				return 0
			}())
		}

		// Resume downlink: stream 99 receives both frames; stream 1 receives nothing.
		gw.setGated(false)
		gw.allowOne <- struct{}{}

		f1 := phone.next()
		f2 := phone.next()
		if f1.stream != 99 || string(f1.payload) != "other-inflight" || f2.stream != 99 || string(f2.payload) != "other-queued" {
			t.Fatalf("other stream frames = (%d:%q, %d:%q), want stream 99 markers", f1.stream, f1.payload, f2.stream, f2.payload)
		}
		select {
		case extra := <-phone.frames:
			t.Fatalf("unexpected stale frame after reset: stream=%d kind=%v payload=%q", extra.stream, extra.kind, extra.payload)
		case <-time.After(60 * time.Millisecond):
		}
	})
}
