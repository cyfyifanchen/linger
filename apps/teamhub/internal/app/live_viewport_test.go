package app

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
)

func TestLiveViewportRejectsCookieAndSpoofedHeaders(t *testing.T) {
	for _, tc := range []struct {
		name    string
		method  string
		path    string
		handler func(*App, *gin.Context)
	}{
		{"discovery", http.MethodGet, "/v0/rooms/r/live-viewport", (*App).getLiveViewport},
		{"frame", http.MethodGet, "/v0/rooms/r/live-viewport/vp_1/frame", (*App).getLiveViewportFrame},
		{"control", http.MethodPost, "/v0/rooms/r/live-viewport/vp_1/control", (*App).controlLiveViewport},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(w)
			c.Set("request_id", "test")
			c.Request = httptest.NewRequest(tc.method, tc.path, nil)
			c.Request.Header.Set("X-Phone-Id", "phone")
			c.Request.Header.Set("X-Session-Id", "session")
			tc.handler(&App{}, c)
			if w.Code != http.StatusForbidden || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("unexpected response: %d, cache control %q", w.Code, w.Header().Get("Cache-Control"))
			}
		})
	}
}

func TestLiveViewportRejectsPhoneWithoutConnectionID(t *testing.T) {
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Set("request_id", "test")
	ctx := mobilegateway.WithPhoneID(mobilegateway.WithPhoneSession(t.Context(), []byte("digest")), "phone_1")
	c.Request = httptest.NewRequest(http.MethodGet, "/v0/rooms/r/live-viewport", nil).WithContext(ctx)
	(&App{}).getLiveViewport(c)
	if w.Code != http.StatusForbidden || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("unexpected response without Noise connection ID: %d", w.Code)
	}
}

func TestLiveViewportBridgeConfigured(t *testing.T) {
	if liveViewportBridgeConfigured(config.MobileConfig{}) {
		t.Fatal("empty config must not be configured")
	}
	if liveViewportBridgeConfigured(config.MobileConfig{BrowserTakeoverSocket: "/tmp/s", BrowserTakeoverSecret: "short"}) {
		t.Fatal("short secret must not be configured")
	}
	if !liveViewportBridgeConfigured(config.MobileConfig{
		BrowserTakeoverSocket: "/tmp/s",
		BrowserTakeoverSecret: "0123456789abcdef0123456789abcdef",
	}) {
		t.Fatal("valid socket and secret must be configured")
	}
}

func TestLiveViewportFrameParamValidation(t *testing.T) {
	for _, tc := range []struct {
		query string
		want  bool
	}{
		{"", true},
		{"maxWidth=960&quality=70", true},
		{"maxWidth=240&quality=30&sinceVersion=1", true},
		{"maxWidth=1280&quality=90&sinceVersion=42", true},
		{"maxWidth=100", false},
		{"maxWidth=4096", false},
		{"quality=10", false},
		{"quality=100", false},
		{"sinceVersion=0", false},
		{"sinceVersion=-1", false},
		{"maxWidth=abc", false},
	} {
		w := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(w)
		c.Request = httptest.NewRequest(http.MethodGet, "/v0/rooms/r/live-viewport/vp_1/frame?"+tc.query, nil)
		_, _, _, ok := parseLiveViewportFrameParams(c)
		if ok != tc.want {
			t.Errorf("parseLiveViewportFrameParams(%q) = %v, want %v", tc.query, ok, tc.want)
		}
	}
}

func TestLiveViewportControlRequestValidation(t *testing.T) {
	for _, tc := range []struct {
		body string
		want bool
	}{
		{`{"action":"pause"}`, true},
		{`{"action":"resume"}`, true},
		{`{"action":"stop"}`, false},
		{`{}`, false},
		{`{"action":"pause","extra":1}`, false},
	} {
		_, ok := decodeLiveViewportControlRequest(strings.NewReader(tc.body))
		if ok != tc.want {
			t.Errorf("decodeLiveViewportControlRequest(%s) = %v, want %v", tc.body, ok, tc.want)
		}
	}
}
