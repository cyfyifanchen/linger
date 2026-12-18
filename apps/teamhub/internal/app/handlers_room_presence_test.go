package app

import (
	"slices"
	"strconv"
	"testing"
	"time"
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
