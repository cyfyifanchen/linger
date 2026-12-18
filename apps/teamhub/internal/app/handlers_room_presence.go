package app

import (
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
)

const (
	roomPresenceInterval = 15 * time.Second
	roomPresenceCapacity = 4096
	// roomPresenceRecentWindow covers one 20s Web heartbeat plus slack and
	// matches the Agent's 30s unused preparation window.
	roomPresenceRecentWindow = 30 * time.Second
	// maxAccountUpdatedRoomPrepares bounds synchronous per-Room presence
	// preparation fan-out on an Agent Runtime PATCH.
	maxAccountUpdatedRoomPrepares = 16
)

// roomPresenceThrottle bounds repeated presence hints per Account and Room in
// this process. It is best effort: another TeamHub process or an evicted key
// only allows one more hint, and a repeated hint is harmless to the Agent.
type roomPresenceThrottle struct {
	mu   sync.Mutex
	seen map[string]time.Time
}

// recentlyPresent reports whether any Account sent an admitted hint for the
// Room within the window. The Web heartbeat refreshes seen at least every 20s
// while someone is in the Room.
func (t *roomPresenceThrottle) recentlyPresent(roomID string, now time.Time) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	suffix := "\x00" + roomID
	for key, last := range t.seen {
		if strings.HasSuffix(key, suffix) && now.Sub(last) < roomPresenceRecentWindow {
			return true
		}
	}
	return false
}

// presentRoomIDsForAccount returns up to maxAccountUpdatedRoomPrepares Room IDs
// where accountID sent an admitted presence hint within roomPresenceRecentWindow,
// ordered from most recent to oldest (tie-broken by Room ID ascending).
func (t *roomPresenceThrottle) presentRoomIDsForAccount(accountID string, now time.Time) []string {
	t.mu.Lock()
	defer t.mu.Unlock()
	if accountID == "" || len(t.seen) == 0 {
		return nil
	}
	prefix := accountID + "\x00"
	type candidate struct {
		roomID string
		last   time.Time
	}
	var candidates []candidate
	for key, last := range t.seen {
		if now.Sub(last) >= roomPresenceRecentWindow {
			continue
		}
		if roomID, ok := strings.CutPrefix(key, prefix); ok && roomID != "" {
			candidates = append(candidates, candidate{roomID: roomID, last: last})
		}
	}
	if len(candidates) == 0 {
		return nil
	}
	slices.SortFunc(candidates, func(a, b candidate) int {
		if a.last.After(b.last) {
			return -1
		}
		if a.last.Before(b.last) {
			return 1
		}
		return strings.Compare(a.roomID, b.roomID)
	})
	if len(candidates) > maxAccountUpdatedRoomPrepares {
		candidates = candidates[:maxAccountUpdatedRoomPrepares]
	}
	roomIDs := make([]string, len(candidates))
	for i, c := range candidates {
		roomIDs[i] = c.roomID
	}
	return roomIDs
}

// presentFor reports whether this Account sent an admitted hint for the Room
// within the window, from any of its devices.
func (t *roomPresenceThrottle) presentFor(accountID, roomID string, now time.Time) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	last, ok := t.seen[accountID+"\x00"+roomID]
	return ok && now.Sub(last) < roomPresenceRecentWindow
}

func (t *roomPresenceThrottle) allow(key string, now time.Time) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	if last, ok := t.seen[key]; ok && now.Sub(last) < roomPresenceInterval {
		return false
	}
	if t.seen == nil {
		t.seen = make(map[string]time.Time)
	}
	if len(t.seen) >= roomPresenceCapacity {
		for candidate, last := range t.seen {
			if now.Sub(last) >= roomPresenceInterval {
				delete(t.seen, candidate)
			}
		}
		if len(t.seen) >= roomPresenceCapacity {
			clear(t.seen)
		}
	}
	t.seen[key] = now
	return true
}

// forget lets the next hint through after this one could not be delivered.
func (t *roomPresenceThrottle) forget(key string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	delete(t.seen, key)
}

// notifyRoomPresence asks the Agent Service to pre-activate, on their Local
// Computers, the Contexts that would receive this Room's next message.
// Nothing is persisted.
func (a *App) notifyRoomPresence(c *gin.Context) {
	ctx := c.Request.Context()
	accountID := currentPrincipal(c).Session.AccountID
	roomID := c.Param("roomId")
	_, err := a.collaboration.AuthorizedRoom(ctx, accountID, roomID)
	if a.notFoundOrError(c, "authorize Room presence", err) {
		return
	}
	// A desktop can keep sending hints after its Human walks away. Track the
	// phone separately, before the shared throttle can discard its heartbeat.
	if phoneID, ok := mobilegateway.PhoneID(ctx); ok {
		a.phoneRoomPresence.allow(phoneID+"\x00"+roomID, time.Now())
	}
	throttleKey := accountID + "\x00" + roomID
	if !a.roomPresence.allow(throttleKey, time.Now()) {
		c.Status(http.StatusNoContent)
		return
	}
	if _, err := a.collaboration.PrepareRoomPresenceContexts(ctx, roomID, nil); err != nil {
		a.roomPresence.forget(throttleKey)
		a.internalError(c, "prepare Room presence Contexts", err)
		return
	}
	c.Status(http.StatusNoContent)
}

// prepareUpdatedRoomAgents prepares Agents whose Runtime changed in any Room
// where accountID has an active presence window instead of waiting for the next
// heartbeat.
func (a *App) prepareUpdatedRoomAgents(c *gin.Context, accountID string, agentActorIDs []string) {
	if len(agentActorIDs) == 0 {
		return
	}
	for _, roomID := range a.roomPresence.presentRoomIDsForAccount(accountID, time.Now()) {
		sent, err := a.collaboration.PrepareRoomPresenceContexts(c.Request.Context(), roomID, agentActorIDs)
		if err != nil {
			a.logger.Warn("Agent update presence prepare failed", "room_id", roomID, "error", err)
		} else if sent > 0 {
			a.logger.Info("Agent update sent presence prepares", "room_id", roomID, "count", sent)
		}
	}
}
