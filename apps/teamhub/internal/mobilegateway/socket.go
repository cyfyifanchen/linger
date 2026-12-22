package mobilegateway

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/gorilla/websocket"
)

type socketHead struct {
	Path string `json:"path"`
}

// voiceBridgePath is the only message stream a phone may open.
const voiceBridgePath = "/v1/voice-bridge"

func (s *session) dispatchSocket(st *stream, raw []byte) {
	defer st.finish()
	var head socketHead
	if err := json.Unmarshal(raw, &head); err != nil || head.Path != voiceBridgePath {
		_ = s.emitUrgentJSON(st.ctx, frameReset, st.id, resetPayload{Code: "NOT_FOUND"})
		return
	}
	if s.gateway.voiceBridgeURL == "" {
		_ = s.emitUrgentJSON(st.ctx, frameReset, st.id, resetPayload{Code: "VOICE_UNAVAILABLE"})
		return
	}
	header := http.Header{}
	header.Set("Authorization", "Bearer "+s.gateway.voiceBridgeToken)
	header.Set("X-Linger-Phone-Id", s.currentPhone().ID)
	dialer := websocket.Dialer{HandshakeTimeout: handshakeTimeout}
	conn, response, err := dialer.DialContext(st.ctx, s.gateway.voiceBridgeURL, header)
	if response != nil && response.Body != nil {
		_ = response.Body.Close()
	}
	if err != nil {
		s.logger.Warn("mobile.voice_bridge_unreachable", "error", err)
		_ = s.emitUrgentJSON(st.ctx, frameReset, st.id, resetPayload{Code: "VOICE_UNAVAILABLE"})
		return
	}
	defer conn.Close()
	conn.SetReadLimit(maxFramePayload)
	switched, _ := json.Marshal(responseHead{Status: http.StatusSwitchingProtocols, Headers: map[string][]string{}})
	if err := s.emitUrgent(st.ctx, frameResponse, st.id, switched); err != nil {
		return
	}

	ctx, cancel := context.WithCancel(st.ctx)
	defer cancel()

	bridgeDone := make(chan struct{})
	// Bridge to phone: forward every message until the bridge closes or the
	// stream is explicitly reset/aborted. The single exit path below emits
	// frameEnd once after this reader finishes.
	go func() {
		defer close(bridgeDone)
		defer cancel()
		for {
			kind, message, err := conn.ReadMessage()
			if err != nil {
				return
			}
			frameKind := frameData
			if kind == websocket.TextMessage {
				frameKind = frameText
			}
			if err := s.emitUrgent(st.ctx, frameKind, st.id, message); err != nil {
				return
			}
		}
	}()

	// Stop the bridge and wake st.next() on normal exit without calling
	// st.abort (which cancels st.ctx and purges queued outbound frames).
	closeDone := make(chan struct{})
	go func() {
		defer close(closeDone)
		<-ctx.Done()
		st.stopInput(context.Canceled)
		_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), deadline(writeTimeout))
		_ = conn.Close()
	}()

	// Phone to bridge.
	for {
		item, err := st.next()
		if err != nil {
			break
		}
		kind := websocket.BinaryMessage
		if item.kind == frameText {
			kind = websocket.TextMessage
		}
		_ = conn.SetWriteDeadline(deadline(writeTimeout))
		if err := conn.WriteMessage(kind, item.data); err != nil {
			break
		}
	}

	cancel()
	<-closeDone
	<-bridgeDone

	// Single exit path: emit exactly one frameEnd unless the stream was
	// explicitly reset or the session shut down (st.ctx cancelled). Waiting on
	// a full urgent queue observes st.ctx so a reset aborts immediately without
	// enqueuing a stale End after purgeStream.
	if st.ctx.Err() == nil {
		_ = s.emitUrgent(st.ctx, frameEnd, st.id, nil)
	}
}
