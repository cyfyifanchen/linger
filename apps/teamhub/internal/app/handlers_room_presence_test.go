package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestRoomPresenceThrottle(t *testing.T) {
	var throttle roomPresenceThrottle
	start := time.Unix(1_700_000_000, 0)
	if !throttle.allow("account\x00room", start) {
		t.Fatal("first hint was throttled")
	}
	if throttle.allow("account\x00room", start.Add(roomPresenceInterval-time.Millisecond)) {
		t.Fatal("repeat inside the interval was allowed")
	}
	if !throttle.allow("account\x00other-room", start) {
		t.Fatal("another Room shared the throttle key")
	}
	if !throttle.allow("account\x00room", start.Add(roomPresenceInterval)) {
		t.Fatal("hint after the interval was throttled")
	}
	throttle.forget("account\x00room")
	if !throttle.allow("account\x00room", start.Add(roomPresenceInterval)) {
		t.Fatal("an undelivered hint kept its throttle window")
	}
}

func TestRoomPresenceThrottleStaysBounded(t *testing.T) {
	var throttle roomPresenceThrottle
	now := time.Unix(1_700_000_000, 0)
	for i := 0; i < roomPresenceCapacity*2; i++ {
		throttle.allow(strconv.Itoa(i), now)
	}
	if len(throttle.seen) > roomPresenceCapacity {
		t.Fatalf("throttle kept %d keys", len(throttle.seen))
	}
}

func TestRoomPresenceRecentlyPresent(t *testing.T) {
	var throttle roomPresenceThrottle
	start := time.Unix(1_700_000_000, 0)
	if throttle.recentlyPresent("room", start) {
		t.Fatal("unknown Room was present")
	}
	throttle.allow("account\x00room", start)
	if !throttle.recentlyPresent("room", start.Add(roomPresenceRecentWindow-time.Millisecond)) {
		t.Fatal("Room was not present inside the window")
	}
	if throttle.recentlyPresent("room", start.Add(roomPresenceRecentWindow)) {
		t.Fatal("Room stayed present after the window")
	}
	if throttle.recentlyPresent("other-room", start) || throttle.recentlyPresent("oom", start) {
		t.Fatal("another Room shared presence")
	}
}

func TestRoomPresenceIsPerAccount(t *testing.T) {
	var throttle roomPresenceThrottle
	start := time.Unix(1_700_000_000, 0)
	throttle.allow("alice\x00room", start)
	if !throttle.presentFor("alice", "room", start.Add(time.Second)) {
		t.Fatal("Alice looking at the Room was not present")
	}
	if throttle.presentFor("bob", "room", start.Add(time.Second)) {
		t.Fatal("Alice's presence held back Bob's alerts")
	}
	if throttle.presentFor("alice", "room", start.Add(roomPresenceRecentWindow)) {
		t.Fatal("presence outlived the window")
	}
}

func TestRoomPresencePresentRoomIDsForAccount(t *testing.T) {
	var throttle roomPresenceThrottle
	start := time.Unix(1_700_000_000, 0)

	if got := throttle.presentRoomIDsForAccount("alice", start); len(got) != 0 {
		t.Fatalf("empty throttle returned %v, want empty", got)
	}
	if got := throttle.presentRoomIDsForAccount("", start); len(got) != 0 {
		t.Fatalf("empty account returned %v, want empty", got)
	}

	// Seed rooms across multiple accounts; bob's rooms must never appear for alice.
	throttle.allow("alice\x00room-oldest", start)
	throttle.allow("bob\x00room-bob-only", start.Add(12*time.Second))
	throttle.allow("alice\x00room-tie-b", start.Add(10*time.Second))
	throttle.allow("alice\x00room-tie-a", start.Add(10*time.Second))
	throttle.allow("alice\x00room-newest", start.Add(14*time.Second))

	got := throttle.presentRoomIDsForAccount("alice", start.Add(15*time.Second))
	want := []string{"room-newest", "room-tie-a", "room-tie-b", "room-oldest"}
	if !slices.Equal(got, want) {
		t.Fatalf("presentRoomIDsForAccount(alice) = %v, want %v", got, want)
	}

	gotBob := throttle.presentRoomIDsForAccount("bob", start.Add(15*time.Second))
	if !slices.Equal(gotBob, []string{"room-bob-only"}) {
		t.Fatalf("presentRoomIDsForAccount(bob) = %v, want [room-bob-only]", gotBob)
	}

	// Expiry drops rooms at or past roomPresenceRecentWindow.
	gotAfterExpiry := throttle.presentRoomIDsForAccount("alice", start.Add(roomPresenceRecentWindow))
	wantAfterExpiry := []string{"room-newest", "room-tie-a", "room-tie-b"}
	if !slices.Equal(gotAfterExpiry, wantAfterExpiry) {
		t.Fatalf("presentRoomIDsForAccount after partial expiry = %v, want %v", gotAfterExpiry, wantAfterExpiry)
	}

	// Cap enforces maxAccountUpdatedRoomPrepares keeping the most recent rooms.
	var capped roomPresenceThrottle
	for i := 0; i < maxAccountUpdatedRoomPrepares+5; i++ {
		capped.allow("alice\x00room-"+strconv.Itoa(i), start.Add(time.Duration(i)*time.Millisecond))
	}
	gotCapped := capped.presentRoomIDsForAccount("alice", start.Add(time.Second))
	if len(gotCapped) != maxAccountUpdatedRoomPrepares {
		t.Fatalf("capped len = %d, want %d", len(gotCapped), maxAccountUpdatedRoomPrepares)
	}
	if gotCapped[0] != "room-"+strconv.Itoa(maxAccountUpdatedRoomPrepares+4) {
		t.Fatalf("capped first room = %q, want most recent room", gotCapped[0])
	}
}

func TestDecodeRoomPresenceIntent(t *testing.T) {
	gin.SetMode(gin.TestMode)
	validCases := []struct {
		name string
		body string
		want collaboration.RoomPresenceIntent
	}{
		{name: "empty body", body: "", want: collaboration.RoomPresenceIntentBrowse},
		{name: "whitespace body", body: "   \n\t ", want: collaboration.RoomPresenceIntentBrowse},
		{name: "empty object", body: `{}`, want: collaboration.RoomPresenceIntentBrowse},
		{name: "browse intent", body: `{"intent":"browse"}`, want: collaboration.RoomPresenceIntentBrowse},
		{name: "compose intent", body: `{"intent":"compose"}`, want: collaboration.RoomPresenceIntentCompose},
	}
	for _, tc := range validCases {
		t.Run(tc.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			if tc.body == "" {
				c.Request = httptest.NewRequest(http.MethodPost, "/v0/rooms/room-1/presence", nil)
			} else {
				c.Request = httptest.NewRequest(http.MethodPost, "/v0/rooms/room-1/presence", strings.NewReader(tc.body))
				c.Request.Header.Set("Content-Type", "application/json")
			}
			got, err := decodeRoomPresenceIntent(c)
			if err != nil {
				t.Fatalf("decodeRoomPresenceIntent(%q) err=%v", tc.body, err)
			}
			if got != tc.want {
				t.Fatalf("decodeRoomPresenceIntent(%q)=%q, want %q", tc.body, got, tc.want)
			}
		})
	}

	invalidCases := map[string]string{
		"empty intent":     `{"intent":""}`,
		"unknown intent":   `{"intent":"warmup"}`,
		"null intent":      `{"intent":null}`,
		"numeric intent":   `{"intent":123}`,
		"unknown field":    `{"intent":"compose","extra":true}`,
		"malformed json":   `{"intent":`,
		"json null":        `null`,
		"json array":       `[]`,
		"multiple objects": `{"intent":"compose"}{}`,
		"oversized body":   `{"intent":"` + strings.Repeat("a", roomPresenceMaxBodyBytes+16) + `"}`,
	}
	app := &App{}
	for name, body := range invalidCases {
		t.Run(name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Set("request_id", "req-test-1")
			c.Request = httptest.NewRequest(http.MethodPost, "/v0/rooms/room-1/presence", strings.NewReader(body))
			c.Request.Header.Set("Content-Type", "application/json")
			app.notifyRoomPresence(c)
			if recorder.Code != http.StatusBadRequest {
				t.Fatalf("status=%d, want 400 body=%s", recorder.Code, recorder.Body.String())
			}
			var errResp httpapi.ErrorResponse
			if err := json.Unmarshal(recorder.Body.Bytes(), &errResp); err != nil {
				t.Fatalf("decode error envelope: %v", err)
			}
			if errResp.Error.Code != "INVALID_REQUEST" || errResp.Error.RequestId != "req-test-1" || errResp.Error.Message == "" {
				t.Fatalf("error envelope=%+v", errResp)
			}
		})
	}
}

type fakeRoomPresencePreparer struct {
	authorizedCalls int
	preparedIntents []collaboration.RoomPresenceIntent
}

func (f *fakeRoomPresencePreparer) AuthorizedRoom(_ context.Context, _, roomID string) (store.Room, error) {
	f.authorizedCalls++
	return store.Room{ID: roomID}, nil
}

func (f *fakeRoomPresencePreparer) PrepareRoomPresenceContexts(_ context.Context, _ string, _ []string) (int, error) {
	f.preparedIntents = append(f.preparedIntents, collaboration.RoomPresenceIntentBrowse)
	return 1, nil
}

func (f *fakeRoomPresencePreparer) PrepareRoomPresenceContextsWithIntent(_ context.Context, _ string, _ []string, intent collaboration.RoomPresenceIntent) (int, error) {
	f.preparedIntents = append(f.preparedIntents, intent)
	return 1, nil
}

func TestNotifyRoomPresenceHTTPStatusAndIntentRouting(t *testing.T) {
	gin.SetMode(gin.TestMode)

	cases := []struct {
		name       string
		body       string
		wantStatus int
		wantCode   string
		wantIntent collaboration.RoomPresenceIntent
	}{
		{name: "empty body defaults to browse 204", body: "", wantStatus: http.StatusNoContent, wantIntent: collaboration.RoomPresenceIntentBrowse},
		{name: "empty object defaults to browse 204", body: `{}`, wantStatus: http.StatusNoContent, wantIntent: collaboration.RoomPresenceIntentBrowse},
		{name: "compose returns 204", body: `{"intent":"compose"}`, wantStatus: http.StatusNoContent, wantIntent: collaboration.RoomPresenceIntentCompose},
		{name: "explicit empty intent returns 400", body: `{"intent":""}`, wantStatus: http.StatusBadRequest, wantCode: "INVALID_REQUEST"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			app := &App{}
			preparer := &fakeRoomPresencePreparer{}
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Set("request_id", "req-presence-1")
			c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "acct-1"}})
			c.Params = gin.Params{{Key: "roomId", Value: "room-1"}}
			if tc.body == "" {
				c.Request = httptest.NewRequest(http.MethodPost, "/v0/rooms/room-1/presence", nil)
			} else {
				c.Request = httptest.NewRequest(http.MethodPost, "/v0/rooms/room-1/presence", strings.NewReader(tc.body))
				c.Request.Header.Set("Content-Type", "application/json")
			}

			app.notifyRoomPresenceWith(c, preparer)
			c.Writer.WriteHeaderNow()
			if recorder.Code != tc.wantStatus {
				t.Fatalf("status=%d, want %d body=%s", recorder.Code, tc.wantStatus, recorder.Body.String())
			}
			if tc.wantCode != "" {
				var errResp httpapi.ErrorResponse
				if err := json.Unmarshal(recorder.Body.Bytes(), &errResp); err != nil {
					t.Fatalf("decode error envelope: %v", err)
				}
				if errResp.Error.Code != tc.wantCode {
					t.Fatalf("error code=%q, want %q", errResp.Error.Code, tc.wantCode)
				}
				if preparer.authorizedCalls != 0 || len(preparer.preparedIntents) != 0 {
					t.Fatalf("invalid request called preparer: authorized=%d intents=%v", preparer.authorizedCalls, preparer.preparedIntents)
				}
				return
			}
			if preparer.authorizedCalls != 1 || len(preparer.preparedIntents) != 1 || preparer.preparedIntents[0] != tc.wantIntent {
				t.Fatalf("authorized=%d intents=%v, want 1 and [%q]", preparer.authorizedCalls, preparer.preparedIntents, tc.wantIntent)
			}
		})
	}
}

func TestRoomComposePresenceThrottleIsIndependentFromBrowse(t *testing.T) {
	var app App
	start := time.Unix(1_700_000_000, 0)
	key := "account\x00room"
	// Browse dwell admits on roomPresence and blocks a browse repeat within 15s.
	if !app.roomPresence.allow(key, start) {
		t.Fatal("initial browse hint was throttled")
	}
	if app.roomPresence.allow(key, start.Add(2*time.Second)) {
		t.Fatal("repeated browse hint inside interval was allowed")
	}
	// Compose intent shortly after browse penetrates the browse throttle.
	if !app.roomComposePresence.allow(key, start.Add(2*time.Second)) {
		t.Fatal("compose hint was blocked by browse throttle")
	}
	// Repeated compose within 15s is bounded by roomComposePresence.
	if app.roomComposePresence.allow(key, start.Add(5*time.Second)) {
		t.Fatal("repeated compose hint inside interval was allowed")
	}
	// Compose throttle does not fabricate browse presence on another room.
	if !app.roomComposePresence.allow("account\x00other-room", start.Add(2*time.Second)) {
		t.Fatal("compose hint on other-room was throttled")
	}
	if app.roomPresence.recentlyPresent("other-room", start.Add(3*time.Second)) {
		t.Fatal("compose throttle polluted roomPresence.recentlyPresent")
	}
	if app.roomPresence.presentFor("account", "other-room", start.Add(3*time.Second)) {
		t.Fatal("compose throttle polluted roomPresence.presentFor")
	}
}
