package integration_test

import (
	"errors"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentsendmessage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestTrackingItemsNotificationHistory(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, pool := newConnectedAnotherMeEnv(t, nil)
	ctx := t.Context()
	owner := reminder.TrackingOwner{TenantID: acmeTenant, ActorID: "actor_acme_alice"}
	room := anotherMeRoomID(t, pool, owner.ActorID)
	var managementID string
	if err := pool.QueryRow(ctx, `SELECT agent_management_id FROM agent_registrations WHERE actor_id=$1`, anotherMeActorID(t, env, acmeTenant, owner.ActorID)).Scan(&managementID); err != nil {
		t.Fatal(err)
	}
	credentials := agentcredential.New(pool)
	issued, err := credentials.IssueManaged(ctx, managementID, "Tracking notifications")
	if err != nil {
		t.Fatal(err)
	}
	svc := reminder.NewTrackingService(pool)
	create := func(person reminder.TrackingOwner, key string) reminder.TrackingItem {
		t.Helper()
		result, err := svc.Apply(ctx, person, reminder.TrackingChanges{Create: []reminder.TrackingCreate{{
			TrackingFields: reminder.TrackingFields{Kind: "question", Content: key, SourceRef: "message:initial", SourceDate: "2026-10-23", SourceTimezone: "UTC"}, IdempotencyKey: key,
		}}})
		if err != nil {
			t.Fatal(err)
		}
		return result.Items[0]
	}
	a, b := create(owner, "Refund"), create(owner, "Interview")
	if a.ID > b.ID {
		a, b = b, a
	}
	foreign := create(reminder.TrackingOwner{TenantID: acmeTenant, ActorID: "actor_acme_bob"}, "Other")
	version := func(item reminder.TrackingItem) reminder.TrackingVersion {
		return reminder.TrackingVersion{ID: item.ID, ExpectedRevision: item.Revision}
	}
	first, second := version(a), version(b)
	list := func() []reminder.TrackingItem {
		t.Helper()
		code, _, body := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/tracking-items/list", issued.AccessToken, map[string]any{"include_closed": true})
		var page reminder.TrackingPage
		decode(t, body, &page)
		if code != 200 || len(page.Items) != 2 || page.Items[0].ID != a.ID || page.Items[1].ID != b.ID {
			t.Fatalf("list: %d %s", code, body)
		}
		return page.Items
	}
	if ids := list()[0].NotifiedMessageIDs; ids == nil || len(ids) != 0 {
		t.Fatalf("missing empty history: %#v", ids)
	}
	send := func(seed string, want int, refs ...reminder.TrackingVersion) string {
		t.Helper()
		metadata := agentTextMessage("room:"+room, seed, seed)
		if len(refs) > 0 {
			metadata["tracking_items"] = refs
		}
		code, body := commitAgentMessage(t, env, issued.AccessToken, "room", room, metadata)
		if code != want {
			t.Fatalf("%s: %d %s", seed, code, body)
		}
		if want != 200 {
			if want == 409 && !strings.Contains(string(body), "tracking_item_conflict") {
				t.Fatalf("conflict: %s", body)
			}
			return ""
		}
		var receipt struct {
			MessageID string `json:"message_id"`
		}
		decode(t, body, &receipt)
		if receipt.MessageID == "" {
			t.Fatalf("receipt: %s", body)
		}
		return receipt.MessageID
	}
	count := func() int { return countRows(t, env, `SELECT count(*) FROM messages WHERE room_id=$1`, room) }
	before := count()
	stale := second
	stale.ExpectedRevision++
	send("stale", 409, first, stale)
	send("foreign", 409, version(foreign))
	send("duplicate", 400, first, first)
	if count() != before || len(list()[0].NotifiedMessageIDs) != 0 {
		t.Fatal("failed send left a message or partial history")
	}
	send("unrelated", 200)
	shared := send("shared", 200, second, first)
	if send("shared", 200, first, second) != shared {
		t.Fatal("replay returned another message")
	}
	changed := agentTextMessage("room:"+room, "shared", "shared")
	changed["tracking_items"] = []reminder.TrackingVersion{first}
	if code, body := commitAgentMessage(t, env, issued.AccessToken, "room", room, changed); code != 409 || !strings.Contains(string(body), "idempotency_conflict") {
		t.Fatalf("reused operation with different items: %d %s", code, body)
	}
	if _, err := pool.Exec(ctx, `UPDATE messages SET created_at=now()-interval '25 hours' WHERE id=$1`, shared); err != nil {
		t.Fatal(err)
	}
	latest := send("progress", 200, first)
	items := list()
	if count() != before+3 || !slices.Equal(items[0].NotifiedMessageIDs, []string{shared, latest}) || !slices.Equal(items[1].NotifiedMessageIDs, []string{shared}) ||
		items[0].Revision != a.Revision || !items[0].UpdatedAt.Equal(a.UpdatedAt) || items[0].SourceRef != a.SourceRef || items[0].Status != "open" {
		t.Fatalf("unexpected send effects: %+v", items)
	}
	update := reminder.TrackingUpdate{TrackingFields: a.TrackingFields, TrackingVersion: first, Status: "open"}
	update.Content += " pending confirmation"
	written, err := svc.Apply(ctx, owner, reminder.TrackingChanges{Update: []reminder.TrackingUpdate{update}})
	if err != nil || !slices.Equal(written.Items[0].NotifiedMessageIDs, items[0].NotifiedMessageIDs) {
		t.Fatalf("update lost history: %+v %v", written, err)
	}
	send("outdated", 409, first)
	if _, err := svc.Done(ctx, owner, second); err != nil {
		t.Fatal(err)
	}
	closed := list()[1]
	send("closed", 409, version(closed))
	if send("shared", 200, first, second) != shared || count() != before+3 || !slices.Equal(closed.NotifiedMessageIDs, []string{shared}) {
		t.Fatal("replay changed history after closure")
	}
	other, err := credentials.IssueManaged(ctx, acmeOfficialAgentManagementID, "Outside reader")
	if err != nil {
		t.Fatal(err)
	}
	read := func(token string, want int) {
		t.Helper()
		code, _, body := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/messages/read", token, map[string]any{"message_ids": items[0].NotifiedMessageIDs[:1]})
		if code != want || strings.Contains(string(body), "shared") != (want == 200) || strings.Contains(string(body), "progress") {
			t.Fatalf("read earlier message: %d %s", code, body)
		}
	}
	read(issued.AccessToken, 200)
	read(other.AccessToken, 404)

	// Distinct sends based on the same business revision must both survive.
	service := newAgentSendService(t, pool, agentauth.New(pool))
	target := agentauth.WithTarget(ctx, "room", room)
	var wg sync.WaitGroup
	var results [2]agentsendmessage.Result
	for i, seed := range []string{"c", "d"} {
		wg.Go(func() {
			input := agentSendInput("room:"+room, "agent-invocation-sha256:"+strings.Repeat(seed, 64),
				agentsendmessage.PreparedSegment{Type: "text", Content: seed})
			input.Atomic.TrackingItems = []reminder.TrackingVersion{version(written.Items[0])}
			result, err := service.Send(target, issued.AccessToken, input)
			if err != nil {
				t.Errorf("concurrent send: %v", err)
				return
			}
			results[i] = result
		})
	}
	wg.Wait()
	history := list()[0].NotifiedMessageIDs
	if len(history) != 4 || !slices.Equal(history[:2], []string{shared, latest}) ||
		!slices.Contains(history[2:], results[0].MessageID) || !slices.Contains(history[2:], results[1].MessageID) {
		t.Fatalf("concurrent sends lost history: %v", history)
	}

	// Hold the closure's item lock until the sender blocks. Deleting the
	// Routine must still be able to allocate its Room sequence immediately.
	agent := anotherMeActorID(t, env, acmeTenant, owner.ActorID)
	if _, err := pool.Exec(ctx, `INSERT INTO room_reminders
 (id,tenant_id,room_id,created_by_actor_id,name,instruction,mention_actor_id,cadence_kind,timezone,run_at,enabled,next_run_at,tracking_item_id,tracking_purpose)
 VALUES ('closing',$1,$2,$3,'Status','Check status',$3,'once','UTC',now()+interval '1 day',true,now()+interval '1 day',$4,'check again')`, acmeTenant, room, agent, a.ID); err != nil {
		t.Fatal(err)
	}
	before = count()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, "SELECT id FROM memory_index.tracking_items WHERE id=$1 FOR UPDATE", a.ID); err != nil {
		t.Fatal(err)
	}
	sent := make(chan error, 1)
	go func() {
		input := agentSendInput("room:"+room, "agent-invocation-sha256:"+strings.Repeat("e", 64), agentsendmessage.PreparedSegment{Type: "text", Content: "late"})
		input.Atomic.TrackingItems = []reminder.TrackingVersion{version(written.Items[0])}
		_, err := service.Send(target, issued.AccessToken, input)
		sent <- err
	}()
	for deadline := time.Now().Add(10 * time.Second); ; {
		var waiting bool
		if err := pool.QueryRow(ctx, "SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid)))", tx.Conn().PgConn().PID()).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("sender never waited for the item")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, err := tx.Exec(ctx, "SELECT id FROM rooms WHERE id=$1 FOR NO KEY UPDATE NOWAIT", room); err != nil {
		t.Fatalf("sender locked the Room before its item: %v", err)
	}
	if n, err := store.New(tx).CompleteTrackingItem(ctx, store.CompleteTrackingItemParams{TenantID: acmeTenant, OwnerActorID: owner.ActorID, ID: a.ID, ExpectedRevision: written.Items[0].Revision}); err != nil || n != 1 {
		t.Fatalf("close: %d %v", n, err)
	}
	if err := reminder.DeleteTrackingItemRoutinesTx(ctx, tx, acmeTenant, []string{a.ID}); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-sent; !errors.Is(err, reminder.ErrTrackingConflict) || count() != before {
		t.Fatalf("late send: %v", err)
	}
}
