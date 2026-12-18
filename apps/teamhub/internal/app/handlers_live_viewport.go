package app

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pairedphone"
)

const (
	liveViewportDefaultMaxWidth = 960
	liveViewportMinMaxWidth     = 240
	liveViewportMaxMaxWidth     = 1280
	liveViewportDefaultQuality  = 70
	liveViewportMinQuality      = 30
	liveViewportMaxQuality      = 90
	liveViewportMaxFrameBytes   = 2 << 20
)

type liveViewportBridgeRequest struct {
	PhoneID   string                    `json:"phoneId"`
	SessionID string                    `json:"sessionId"`
	RoomID    string                    `json:"roomId"`
	Runs      []pairedphone.TakeoverRun `json:"runs"`
}

type liveViewportFrameBridgeRequest struct {
	PhoneID           string                    `json:"phoneId"`
	SessionID         string                    `json:"sessionId"`
	RoomID            string                    `json:"roomId"`
	ViewportSessionID string                    `json:"viewportSessionId"`
	Runs              []pairedphone.TakeoverRun `json:"runs"`
	MaxWidth          int                       `json:"maxWidth,omitempty"`
	Quality           int                       `json:"quality,omitempty"`
	IfNoneMatch       string                    `json:"ifNoneMatch,omitempty"`
	SinceVersion      uint64                    `json:"sinceVersion,omitempty"`
}

type liveViewportControlBridgeRequest struct {
	PhoneID           string                    `json:"phoneId"`
	SessionID         string                    `json:"sessionId"`
	RoomID            string                    `json:"roomId"`
	ViewportSessionID string                    `json:"viewportSessionId"`
	Runs              []pairedphone.TakeoverRun `json:"runs"`
	Action            string                    `json:"action"`
}

type liveViewportFrameBridgeResponse struct {
	JPEG    []byte
	ETag    string
	Width   string
	Height  string
	Version string
}

func liveViewportBridgeConfigured(cfg config.MobileConfig) bool {
	return cfg.BrowserTakeoverSocket != "" && len(cfg.BrowserTakeoverSecret) >= 32
}

func (a *App) requireLiveViewportContext(c *gin.Context) (phoneID, connectionID string, cfg config.MobileConfig, ok bool) {
	c.Header("Cache-Control", "no-store")
	ctx := c.Request.Context()
	phoneID, phone := mobilegateway.PhoneID(ctx)
	connectionID, connected := mobilegateway.ConnectionID(ctx)
	if !phone || !connected {
		a.writeError(c, http.StatusForbidden, "PHONE_ONLY", "Use a paired phone to observe this computer")
		return "", "", config.MobileConfig{}, false
	}
	cfg = a.cfg.Mobile
	if !liveViewportBridgeConfigured(cfg) {
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Live viewport is unavailable")
		return "", "", config.MobileConfig{}, false
	}
	return phoneID, connectionID, cfg, true
}

func (a *App) getLiveViewport(c *gin.Context) {
	phoneID, connectionID, cfg, ok := a.requireLiveViewportContext(c)
	if !ok {
		return
	}
	ctx := c.Request.Context()
	roomID := c.Param("roomId")
	session := currentPrincipal(c).Session
	runs, err := a.pairedPhones.BrowserTakeoverRuns(ctx, session.AccountID, session.ID, phoneID, roomID)
	if err != nil {
		a.internalError(c, "authorize live viewport", err)
		return
	}
	if len(runs) == 0 {
		c.JSON(http.StatusOK, httpapi.LiveViewportResponse{})
		return
	}
	result, status := callLiveViewportState(ctx, cfg, liveViewportBridgeRequest{
		PhoneID:   phoneID,
		SessionID: connectionID,
		RoomID:    roomID,
		Runs:      runs,
	})
	switch status {
	case http.StatusOK:
		c.JSON(http.StatusOK, result)
	case http.StatusBadRequest:
		a.writeError(c, status, "INVALID_REQUEST", "Invalid live viewport request")
	case http.StatusForbidden:
		a.writeError(c, status, "LIVE_VIEWPORT_DENIED", "Reopen the request on your paired phone")
	case http.StatusNotFound:
		a.writeError(c, status, "NOT_FOUND", "Live viewport is unavailable")
	default:
		a.writeError(c, http.StatusServiceUnavailable, "LIVE_VIEWPORT_UNAVAILABLE", "The live viewport is unavailable")
	}
}

func parseLiveViewportFrameParams(c *gin.Context) (maxWidth, quality int, sinceVersion uint64, ok bool) {
	maxWidth = liveViewportDefaultMaxWidth
	if raw := strings.TrimSpace(c.Query("maxWidth")); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed < liveViewportMinMaxWidth || parsed > liveViewportMaxMaxWidth {
			return 0, 0, 0, false
		}
		maxWidth = parsed
	}
	quality = liveViewportDefaultQuality
	if raw := strings.TrimSpace(c.Query("quality")); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed < liveViewportMinQuality || parsed > liveViewportMaxQuality {
			return 0, 0, 0, false
		}
		quality = parsed
	}
	if raw := strings.TrimSpace(c.Query("sinceVersion")); raw != "" {
		parsed, err := strconv.ParseUint(raw, 10, 64)
		if err != nil || parsed == 0 {
			return 0, 0, 0, false
		}
		sinceVersion = parsed
	}
	return maxWidth, quality, sinceVersion, true
}

func (a *App) getLiveViewportFrame(c *gin.Context) {
	phoneID, connectionID, cfg, ok := a.requireLiveViewportContext(c)
	if !ok {
		return
	}
	sessionID := c.Param("sessionId")
	maxWidth, quality, sinceVersion, validParams := parseLiveViewportFrameParams(c)
	if sessionID == "" || len(sessionID) > 128 || !validParams {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid live viewport frame parameters")
		return
	}
	ctx := c.Request.Context()
	roomID := c.Param("roomId")
	session := currentPrincipal(c).Session
	runs, err := a.pairedPhones.BrowserTakeoverRuns(ctx, session.AccountID, session.ID, phoneID, roomID)
	if err != nil {
		a.internalError(c, "authorize live viewport frame", err)
		return
	}
	if len(runs) == 0 {
		a.writeError(c, http.StatusGone, "LIVE_VIEWPORT_GONE", "This live viewport session is no longer active")
		return
	}
	frame, status := callLiveViewportFrame(ctx, cfg, liveViewportFrameBridgeRequest{
		PhoneID:           phoneID,
		SessionID:         connectionID,
		RoomID:            roomID,
		ViewportSessionID: sessionID,
		Runs:              runs,
		MaxWidth:          maxWidth,
		Quality:           quality,
		IfNoneMatch:       strings.TrimSpace(c.GetHeader("If-None-Match")),
		SinceVersion:      sinceVersion,
	})
	switch status {
	case http.StatusOK:
		if frame.ETag != "" {
			c.Header("ETag", frame.ETag)
		}
		if frame.Width != "" {
			c.Header("X-Frame-Width", frame.Width)
		}
		if frame.Height != "" {
			c.Header("X-Frame-Height", frame.Height)
		}
		if frame.Version != "" {
			c.Header("X-Frame-Version", frame.Version)
		}
		c.Data(http.StatusOK, "image/jpeg", frame.JPEG)
	case http.StatusNotModified:
		if frame.ETag != "" {
			c.Header("ETag", frame.ETag)
		}
		c.Status(http.StatusNotModified)
	case http.StatusBadRequest:
		a.writeError(c, status, "INVALID_REQUEST", "Invalid live viewport frame request")
	case http.StatusForbidden:
		a.writeError(c, status, "LIVE_VIEWPORT_DENIED", "Reopen the request on your paired phone")
	case http.StatusNotFound:
		a.writeError(c, status, "NOT_FOUND", "Live viewport is unavailable")
	case http.StatusConflict:
		a.writeError(c, status, "LIVE_VIEWPORT_FRAME_UNAVAILABLE", "Live viewport frame is temporarily unavailable")
	case http.StatusGone:
		a.writeError(c, status, "LIVE_VIEWPORT_GONE", "This live viewport session is no longer active")
	default:
		a.writeError(c, http.StatusServiceUnavailable, "LIVE_VIEWPORT_UNAVAILABLE", "The live viewport is unavailable")
	}
}

func decodeLiveViewportControlRequest(r io.Reader) (httpapi.LiveViewportControlRequest, bool) {
	var reqBody httpapi.LiveViewportControlRequest
	if decodeStrictJSON(r, &reqBody, "invalid control request") != nil || !reqBody.Action.Valid() {
		return httpapi.LiveViewportControlRequest{}, false
	}
	return reqBody, true
}

func (a *App) controlLiveViewport(c *gin.Context) {
	phoneID, connectionID, cfg, ok := a.requireLiveViewportContext(c)
	if !ok {
		return
	}
	sessionID := c.Param("sessionId")
	reqBody, validBody := decodeLiveViewportControlRequest(http.MaxBytesReader(c.Writer, c.Request.Body, 4096))
	if sessionID == "" || len(sessionID) > 128 || !validBody {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid live viewport control request")
		return
	}
	ctx := c.Request.Context()
	roomID := c.Param("roomId")
	session := currentPrincipal(c).Session
	runs, err := a.pairedPhones.BrowserTakeoverRuns(ctx, session.AccountID, session.ID, phoneID, roomID)
	if err != nil {
		a.internalError(c, "authorize live viewport control", err)
		return
	}
	if len(runs) == 0 {
		a.writeError(c, http.StatusGone, "LIVE_VIEWPORT_GONE", "This live viewport session is no longer active")
		return
	}
	result, status := callLiveViewportControl(ctx, cfg, liveViewportControlBridgeRequest{
		PhoneID:           phoneID,
		SessionID:         connectionID,
		RoomID:            roomID,
		ViewportSessionID: sessionID,
		Runs:              runs,
		Action:            string(reqBody.Action),
	})
	switch status {
	case http.StatusOK:
		c.JSON(http.StatusOK, result)
	case http.StatusBadRequest:
		a.writeError(c, status, "INVALID_REQUEST", "Invalid live viewport control request")
	case http.StatusForbidden:
		a.writeError(c, status, "LIVE_VIEWPORT_DENIED", "Reopen the request on your paired phone")
	case http.StatusNotFound:
		a.writeError(c, status, "NOT_FOUND", "Live viewport is unavailable")
	case http.StatusConflict:
		a.writeError(c, status, "LIVE_VIEWPORT_CONTROL_CONFLICT", "Cannot change pause state right now")
	case http.StatusGone:
		a.writeError(c, status, "LIVE_VIEWPORT_GONE", "This live viewport session is no longer active")
	default:
		a.writeError(c, http.StatusServiceUnavailable, "LIVE_VIEWPORT_UNAVAILABLE", "The live viewport is unavailable")
	}
}

func callLiveViewportState(ctx context.Context, cfg config.MobileConfig, req liveViewportBridgeRequest) (*httpapi.LiveViewportResponse, int) {
	payload, err := json.Marshal(req)
	if err != nil {
		return nil, http.StatusBadRequest
	}
	var result httpapi.LiveViewportResponse
	status := takeoverExchange(ctx, cfg, http.MethodPost, "/live-viewport", bytes.NewReader(payload), &result, "")
	if status != http.StatusOK {
		return nil, status
	}
	return &result, status
}

func callLiveViewportControl(ctx context.Context, cfg config.MobileConfig, req liveViewportControlBridgeRequest) (*httpapi.LiveViewportControlResult, int) {
	payload, err := json.Marshal(req)
	if err != nil {
		return nil, http.StatusBadRequest
	}
	var result httpapi.LiveViewportControlResult
	status := takeoverExchange(ctx, cfg, http.MethodPost, "/live-viewport/control", bytes.NewReader(payload), &result, "")
	if status != http.StatusOK {
		return nil, status
	}
	return &result, status
}

func callLiveViewportFrame(ctx context.Context, cfg config.MobileConfig, req liveViewportFrameBridgeRequest) (*liveViewportFrameBridgeResponse, int) {
	if len(cfg.BrowserTakeoverSecret) < 32 || !privateTakeoverSocket(cfg.BrowserTakeoverSocket) {
		return nil, http.StatusServiceUnavailable
	}
	payload, err := json.Marshal(req)
	if err != nil {
		return nil, http.StatusBadRequest
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://computer.invalid/live-viewport/frame", bytes.NewReader(payload))
	if err != nil {
		return nil, http.StatusServiceUnavailable
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", "Bearer "+cfg.BrowserTakeoverSecret)
	transport := http.Transport{
		DisableKeepAlives:  true,
		DisableCompression: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", cfg.BrowserTakeoverSocket)
		},
	}
	response, err := transport.RoundTrip(request)
	if err != nil {
		return nil, http.StatusServiceUnavailable
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusNotModified {
		return &liveViewportFrameBridgeResponse{
			ETag: strings.TrimSpace(response.Header.Get("ETag")),
		}, http.StatusNotModified
	}
	if response.StatusCode != http.StatusOK {
		return nil, response.StatusCode
	}
	contentType := strings.ToLower(strings.TrimSpace(strings.Split(response.Header.Get("Content-Type"), ";")[0]))
	if contentType != "image/jpeg" {
		return nil, http.StatusServiceUnavailable
	}
	raw, err := io.ReadAll(io.LimitReader(response.Body, liveViewportMaxFrameBytes+1))
	if err != nil || len(raw) == 0 || len(raw) > liveViewportMaxFrameBytes {
		return nil, http.StatusServiceUnavailable
	}
	return &liveViewportFrameBridgeResponse{
		JPEG:    raw,
		ETag:    strings.TrimSpace(response.Header.Get("ETag")),
		Width:   strings.TrimSpace(response.Header.Get("X-Frame-Width")),
		Height:  strings.TrimSpace(response.Header.Get("X-Frame-Height")),
		Version: strings.TrimSpace(response.Header.Get("X-Frame-Version")),
	}, http.StatusOK
}
