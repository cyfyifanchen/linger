package integration_test

import (
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestTrackingItemsMixedMemoryCleanup(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, pool := newConnectedAnotherMeEnv(t, nil)
	for _, legacy := range []bool{true, false} {
		// Each protocol must actually prune an old completion, while
		// retaining both a recent completion and an overdue open item.
		if _, err := pool.Exec(t.Context(), `INSERT INTO memory_index.tracking_items
 (id,tenant_id,owner_actor_id,kind,content,source_ref,source_timezone,status,created_at,updated_at,due_at)
 SELECT 'ti_'||repeat(key,32),'tenant_acme','actor_acme_alice','todo','Check status','message:origin','UTC',state,
 now()-interval '5 months',updated,now()-interval '1 day'
 FROM (VALUES ('a','open',now()-interval '4 months'),('b','done',now()),('c','done',now()-interval '4 months')) AS v(key,state,updated)
 ON CONFLICT DO NOTHING`); err != nil {
			t.Fatal(err)
		}
		headers := http.Header{}
		if !legacy {
			headers.Set("X-TeamHub-Prune-Closed", "true")
		}
		code, _, body := taskWorkerJSONRequest(t, env, http.MethodPost, "/v0/tracking-items/actor_acme_alice/apply", teamHubInternalToken,
			reminder.TrackingChanges{Prune: legacy}, headers)
		var result reminder.TrackingResult
		decode(t, body, &result)
		if code != http.StatusOK || len(result.Deleted) != 1 || result.Deleted[0] != "ti_"+strings.Repeat("c", 32) ||
			countRows(t, env, "SELECT count(*) FROM memory_index.tracking_items WHERE owner_actor_id='actor_acme_alice'") != 2 {
			t.Fatalf("legacy=%v retention: %d %s", legacy, code, body)
		}
	}
}

func TestTrackingItemsPlanFailureRollsBackDeadline(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, pool := newConnectedAnotherMeEnv(t, nil)
	ctx := t.Context()
	owner := reminder.TrackingOwner{TenantID: acmeTenant, ActorID: "actor_acme_alice"}
	svc := reminder.NewTrackingService(pool)
	fields := reminder.TrackingFields{Kind: "todo", Content: "Submit report", SourceRef: "message:report", SourceDate: "2026-12-22", SourceTimezone: "UTC"}
	created, err := svc.Apply(ctx, owner, reminder.TrackingChanges{Create: []reminder.TrackingCreate{{TrackingFields: fields, IdempotencyKey: "report"}}})
	if err != nil {
		t.Fatal(err)
	}
	item := created.Items[0]
	due := time.Now().Add(48 * time.Hour)
	fields.DueAt = &due
	changes := reminder.TrackingChanges{Plan: true, Update: []reminder.TrackingUpdate{{
		TrackingFields: fields, TrackingVersion: reminder.TrackingVersion{ID: item.ID, ExpectedRevision: item.Revision}, Status: "open",
	}}}
	// Fail only the plan insert, after the deadline update has executed.
	if _, err := pool.Exec(ctx, "ALTER TABLE proactive_pending_wakes ADD CONSTRAINT reject_plan CHECK (source <> 'plan') NOT VALID"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Apply(ctx, owner, changes); err == nil {
		t.Fatal("accepted a deadline without its plan")
	}
	if countRows(t, env, "SELECT count(*) FROM memory_index.tracking_items WHERE id=$1 AND revision=$2 AND due_at IS NULL", item.ID, item.Revision) != 1 {
		t.Fatal("failed planning committed the deadline")
	}
	if _, err := pool.Exec(ctx, "ALTER TABLE proactive_pending_wakes DROP CONSTRAINT reject_plan"); err != nil {
		t.Fatal(err)
	}
	code, _, body := taskWorkerJSONRequest(t, env, http.MethodPost, "/v0/tracking-items/actor_acme_alice/apply", teamHubInternalToken, changes, http.Header{"X-Teamhub-Plan-On-Apply": {"true"}})
	var result reminder.TrackingResult
	decode(t, body, &result)
	if code != http.StatusOK || !result.Planned || len(result.Items) != 1 || result.Items[0].DueAt == nil ||
		countRows(t, env, "SELECT count(*) FROM proactive_pending_wakes WHERE source='plan' AND plan_item_ids=ARRAY[$1]::text[]", item.ID) != 1 {
		t.Fatalf("retry lost the plan: %d %s", code, body)
	}
}

func TestTrackingItemsVersionedOwnerCommands(t *testing.T) {
	allowParallelIntegrationTest(t)
	pool, err := pgxpool.New(t.Context(), newIntegrationDatabase(t))
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	svc := reminder.NewTrackingService(pool)
	owner := reminder.TrackingOwner{TenantID: acmeTenant, ActorID: "actor_acme_alice"}
	vague := "next week"
	fields := reminder.TrackingFields{Kind: "todo", Content: "submit the report", DueText: &vague, SourceRef: "message:one", SourceDate: "2026-10-23", SourceTimezone: "Asia/Shanghai"}
	create := reminder.TrackingCreate{TrackingFields: fields, IdempotencyKey: "report"}
	result, err := svc.Apply(t.Context(), owner, reminder.TrackingChanges{Create: []reminder.TrackingCreate{create}})
	if err != nil {
		t.Fatal(err)
	}
	original := result.Items[0]
	replay, err := svc.Apply(t.Context(), owner, reminder.TrackingChanges{Create: []reminder.TrackingCreate{create}})
	if err != nil || replay.Items[0].ID != original.ID {
		t.Fatalf("replay: %+v %v", replay, err)
	}
	update := reminder.TrackingUpdate{TrackingFields: fields, TrackingVersion: reminder.TrackingVersion{ID: original.ID, ExpectedRevision: 1}, Status: "open"}
	update.Content = "submit the updated report"
	updated, err := svc.Apply(t.Context(), owner, reminder.TrackingChanges{Update: []reminder.TrackingUpdate{update}})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Items[0].ID != original.ID || !updated.Items[0].CreatedAt.Equal(original.CreatedAt) || updated.Items[0].Revision != 2 {
		t.Fatal("edit replaced identity or creation time")
	}
	_, err = svc.Apply(t.Context(), owner, reminder.TrackingChanges{Create: []reminder.TrackingCreate{{TrackingFields: fields, IdempotencyKey: "rolled-back"}}, Update: []reminder.TrackingUpdate{update}})
	if !errors.Is(err, reminder.ErrTrackingConflict) {
		t.Fatalf("stale revision: %v", err)
	}
	page, err := svc.List(t.Context(), owner, "", 100, true)
	if err != nil || len(page.Items) != 1 {
		t.Fatalf("batch was not atomic: %+v %v", page, err)
	}
	_, err = svc.Done(t.Context(), owner, reminder.TrackingVersion{ID: original.ID, ExpectedRevision: 2})
	if err != nil {
		t.Fatal(err)
	}
	closed, _ := svc.List(t.Context(), owner, "", 100, true)
	if len(closed.Items) != 1 || closed.Items[0].Status != "done" {
		t.Fatal("completed evidence unavailable before cleanup")
	}
	if _, err := pool.Exec(t.Context(), `UPDATE memory_index.tracking_items
 SET updated_at=now()-interval '3 months'+interval '1 day' WHERE id=$1`, original.ID); err != nil {
		t.Fatal(err)
	}
	pruned, err := svc.Apply(t.Context(), owner, reminder.TrackingChanges{Prune: true})
	if err != nil || len(pruned.Deleted) != 0 {
		t.Fatalf("lost recent completion: %+v %v", pruned, err)
	}
	// A repeated completion must not extend retention.
	if _, err := pool.Exec(t.Context(), `UPDATE memory_index.tracking_items
 SET updated_at=now()-interval '3 months' WHERE id=$1`, original.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Done(t.Context(), owner, reminder.TrackingVersion{ID: original.ID, ExpectedRevision: 3}); err != nil {
		t.Fatal(err)
	}
	pruned, err = svc.Apply(t.Context(), owner, reminder.TrackingChanges{Prune: true})
	if err != nil || len(pruned.Deleted) != 1 || pruned.Deleted[0] != original.ID {
		t.Fatalf("old completion cleanup: %+v %v", pruned, err)
	}
}

func TestTrackingItemsPagesAndOpenRetention(t *testing.T) {
	allowParallelIntegrationTest(t)
	pool, err := pgxpool.New(t.Context(), newIntegrationDatabase(t))
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	svc := reminder.NewTrackingService(pool)
	owner := reminder.TrackingOwner{TenantID: acmeTenant, ActorID: "actor_acme_alice"}
	future := time.Now().AddDate(0, 6, 0)
	changes := reminder.TrackingChanges{}
	for i := 0; i < 151; i++ {
		changes.Create = append(changes.Create, reminder.TrackingCreate{TrackingFields: reminder.TrackingFields{Kind: "todo", Content: fmt.Sprint("item ", i), DueAt: &future, SourceRef: "message:one", SourceDate: "2026-10-23", SourceTimezone: "UTC"}, IdempotencyKey: fmt.Sprint(i)})
	}
	if _, err := svc.Apply(t.Context(), owner, changes); err != nil {
		t.Fatal(err)
	}
	first, err := svc.List(t.Context(), owner, "", 100, false)
	if err != nil || len(first.Items) != 100 || first.NextCursor == "" {
		t.Fatalf("first: %+v %v", first, err)
	}
	second, err := svc.List(t.Context(), owner, first.NextCursor, 100, false)
	if err != nil || len(second.Items) != 51 || second.NextCursor != "" {
		t.Fatalf("second: %+v %v", second, err)
	}
	refundID := second.Items[0].ID
	if _, err = pool.Exec(t.Context(), `UPDATE memory_index.tracking_items
 SET created_at=now()-interval '4 months',updated_at=now()-interval '4 months',
 content=CASE WHEN id=$1 THEN 'Waiting for the refund to arrive' ELSE content END,
 due_at=CASE id WHEN $1 THEN now()-interval '1 day' WHEN $2 THEN NULL WHEN $3 THEN now()+interval '2 days' ELSE due_at END
 WHERE owner_actor_id=$4`, refundID, first.Items[0].ID, first.Items[1].ID, owner.ActorID); err != nil {
		t.Fatal(err)
	}
	pruned, err := svc.Apply(t.Context(), owner, reminder.TrackingChanges{Prune: true})
	if err != nil || len(pruned.Deleted) != 0 {
		t.Fatalf("open items lost during pruning: %+v %v", pruned, err)
	}
	// Recreate the reader to check that continuity does not depend on a Run.
	svc = reminder.NewTrackingService(pool)
	page, err := svc.List(t.Context(), owner, first.NextCursor, 100, false)
	if err != nil || len(page.Items) != 51 || page.Items[0].ID != refundID || page.Items[1].DueAt == nil || !page.Items[1].DueAt.After(time.Now()) {
		t.Fatalf("missing overdue or future item on page two: %d %v", len(page.Items), err)
	}
	byID, err := store.New(pool).ListOpenTrackingItemsByID(t.Context(), store.ListOpenTrackingItemsByIDParams{
		TenantID: owner.TenantID, OwnerActorID: owner.ActorID, Ids: []string{refundID, page.Items[1].ID},
	})
	if err != nil || len(byID) != 2 || byID[0].ID != refundID {
		t.Fatalf("open items by ID: %v %v", byID, err)
	}
	preview, err := store.New(pool).ListProactiveTrackingItems(t.Context(), store.ListProactiveTrackingItemsParams{
		TenantID: owner.TenantID, OwnerActorID: owner.ActorID,
	})
	if err != nil || len(preview) != 101 || preview[0].ID != refundID || preview[1].ID != first.Items[1].ID {
		t.Fatalf("missing nearest dates or lookahead: %d %v", len(preview), err)
	}
	check := page.Items[0]
	edit := reminder.TrackingUpdate{
		TrackingFields:  check.TrackingFields,
		TrackingVersion: reminder.TrackingVersion{ID: check.ID, ExpectedRevision: check.Revision},
		Status:          "open",
	}
	edit.SourceRef = "message:another-check"
	same, err := svc.Apply(t.Context(), owner, reminder.TrackingChanges{Update: []reminder.TrackingUpdate{edit}})
	if err != nil || !same.Items[0].UpdatedAt.Equal(check.UpdatedAt) {
		t.Fatalf("a check refreshed the progress clock: %v", err)
	}
	edit.ExpectedRevision = same.Items[0].Revision
	edit.Content = "The supplier has approved the request"
	progress, err := svc.Apply(t.Context(), owner, reminder.TrackingChanges{Update: []reminder.TrackingUpdate{edit}})
	if err != nil || !progress.Items[0].UpdatedAt.After(check.UpdatedAt) {
		t.Fatalf("new progress did not refresh the clock: %v", err)
	}
	review, err := svc.Apply(t.Context(), owner, reminder.TrackingChanges{CloseIfIdle: []reminder.TrackingVersion{
		{ID: first.Items[0].ID, ExpectedRevision: first.Items[0].Revision},
		{ID: first.Items[1].ID, ExpectedRevision: first.Items[1].Revision},
		{ID: refundID, ExpectedRevision: check.Revision},
	}})
	if err != nil || len(review.Items) != 1 || review.Items[0].ID != first.Items[0].ID || review.Items[0].Status != "done" {
		t.Fatalf("idle review must skip future deadlines and revised matters: %+v %v", review, err)
	}
}

func TestTrackingItemsLongPlansKeepEveryOpenID(t *testing.T) {
	allowParallelIntegrationTest(t)
	_, pool := newConnectedAnotherMeEnv(t, nil)
	owner := reminder.TrackingOwner{TenantID: acmeTenant, ActorID: "actor_acme_alice"}
	roomID := anotherMeRoomID(t, pool, owner.ActorID)
	changes := reminder.TrackingChanges{}
	for i := 0; i < 200; i++ {
		changes.Create = append(changes.Create, reminder.TrackingCreate{
			TrackingFields: reminder.TrackingFields{Kind: "todo", Content: fmt.Sprintf("%03d %s", i, strings.Repeat("a", 196)),
				SourceRef: "message:one", SourceDate: "2026-10-23", SourceTimezone: "UTC"},
			IdempotencyKey: fmt.Sprint(i),
		})
	}
	items, err := reminder.NewTrackingService(pool).Apply(t.Context(), owner, changes)
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, item := range items.Items {
		ids = append(ids, item.ID)
	}
	if err := proactive.New(pool, nil, nil).QueuePlanWake(t.Context(), proactive.Owner{TenantID: owner.TenantID, ActorID: owner.ActorID}, ids); err != nil {
		t.Fatal(err)
	}
	var bodies string
	if err := pool.QueryRow(t.Context(), `SELECT string_agg(body, ' ') FROM proactive_pending_wakes
 WHERE room_id=$1 AND source='plan'`, roomID).Scan(&bodies); err != nil {
		t.Fatal(err)
	}
	for _, item := range items.Items {
		if strings.Count(bodies, item.ID+" (todo) "+item.Content) != 1 {
			t.Fatalf("expected exactly one intact copy of %s", item.ID)
		}
	}
}

func TestTrackingItemsStopImmediately(t *testing.T) {
	allowParallelIntegrationTest(t)
	t.Run("Agent done", func(t *testing.T) { checkTrackingStop(t, false) })
	t.Run("Memory update", func(t *testing.T) { checkTrackingStop(t, true) })
}

func checkTrackingStop(t *testing.T, viaUpdate bool) {
	env, pool := newConnectedAnotherMeEnv(t, nil)
	owner := reminder.TrackingOwner{TenantID: acmeTenant, ActorID: "actor_acme_alice"}
	roomID := anotherMeRoomID(t, pool, owner.ActorID)
	var agentID string
	if err := pool.QueryRow(t.Context(), `SELECT actor_id FROM agent_registrations
 WHERE represented_human_actor_id=$1 AND agent_type='anotherme'`, owner.ActorID).Scan(&agentID); err != nil {
		t.Fatal(err)
	}
	svc := reminder.NewTrackingService(pool)
	result, err := svc.Apply(t.Context(), owner, reminder.TrackingChanges{Create: []reminder.TrackingCreate{{
		TrackingFields: reminder.TrackingFields{Kind: "question", Content: "Waiting for the refund", SourceRef: "message:one", SourceDate: "2026-10-23", SourceTimezone: "UTC"},
		IdempotencyKey: "refund",
	}}})
	if err != nil {
		t.Fatal(err)
	}
	item := result.Items[0]
	if _, err := pool.Exec(t.Context(), `INSERT INTO room_reminders
 (id,tenant_id,room_id,created_by_actor_id,name,instruction,mention_actor_id,cadence_kind,timezone,run_at,enabled,next_run_at,tracking_item_id,tracking_purpose)
 VALUES ('refund_next',$1,$2,$3,'Refund','check status',$3,'once','UTC',now()+interval '1 day',true,now()+interval '1 day',$4,'check again'),
        ('refund_past',$1,$2,$3,'Refund','check status',$3,'once','UTC',now()-interval '1 day',false,NULL,$4,'first check')`,
		owner.TenantID, roomID, agentID, item.ID); err != nil {
		t.Fatal(err)
	}
	page, err := svc.List(t.Context(), owner, "", 100, false)
	if err != nil || len(page.Items) != 1 || len(page.Items[0].Routines) != 1 {
		t.Fatalf("expected only the active check: %+v %v", page, err)
	}
	if _, err := pool.Exec(t.Context(), `INSERT INTO proactive_pending_wakes
 (id,tenant_id,room_id,author_actor_id,agent_actor_id,body,tracking_item_id,source,delivered_at)
 VALUES ('refund_pending',$1,$2,$3,$4,'Check refund',$5,'routine',NULL),
        ('refund_sent',$1,$2,$3,$4,'Check refund',$5,'routine',now())`,
		owner.TenantID, roomID, owner.ActorID, agentID, item.ID); err != nil {
		t.Fatal(err)
	}
	version := reminder.TrackingVersion{ID: item.ID, ExpectedRevision: item.Revision}
	// The review snapshot predates the new Routine. Scheduling it did not
	// change the item's revision, so the server must check again.
	review, err := svc.Apply(t.Context(), owner, reminder.TrackingChanges{CloseIfIdle: []reminder.TrackingVersion{version}})
	if err != nil || len(review.Items) != 0 || countRows(t, env, "SELECT count(*) FROM room_reminders WHERE id='refund_next' AND enabled") != 1 {
		t.Fatalf("review removed a new Routine: %+v %v", review, err)
	}
	if viaUpdate {
		_, err = svc.Apply(t.Context(), owner, reminder.TrackingChanges{Update: []reminder.TrackingUpdate{{
			TrackingVersion: version, TrackingFields: item.TrackingFields, Status: "done",
		}}})
	} else {
		_, err = svc.Done(t.Context(), owner, version)
	}
	if err != nil {
		t.Fatal(err)
	}
	if countRows(t, env, "SELECT count(*) FROM room_reminders WHERE tracking_item_id=$1", item.ID) != 0 ||
		countRows(t, env, "SELECT count(*) FROM proactive_pending_wakes WHERE id='refund_pending'") != 0 ||
		countRows(t, env, "SELECT count(*) FROM proactive_pending_wakes WHERE id='refund_sent'") != 1 {
		t.Fatal("retaining completion evidence must preserve only delivered wakes")
	}
	page, err = svc.List(t.Context(), owner, "", 100, false)
	if err != nil || len(page.Items) != 0 {
		t.Fatalf("closed item appeared on open list: %+v %v", page, err)
	}

	// A delayed client cannot reopen the same ID, even with the latest revision.
	version.ExpectedRevision++
	_, err = svc.Apply(t.Context(), owner, reminder.TrackingChanges{Update: []reminder.TrackingUpdate{{
		TrackingVersion: version, TrackingFields: item.TrackingFields, Status: "open",
	}}})
	if !errors.Is(err, reminder.ErrTrackingConflict) {
		t.Fatalf("reopened a closed matter: %v", err)
	}
	// Simulate a late writer from a previous version after the close committed.
	if _, err := pool.Exec(t.Context(), `INSERT INTO proactive_pending_wakes
     (id,tenant_id,room_id,author_actor_id,agent_actor_id,body,tracking_item_id,source)
     VALUES ('late_refund',$1,$2,$3,$4,'Late refund wake',$5,'routine')`, owner.TenantID, roomID, owner.ActorID, agentID, item.ID); err != nil {
		t.Fatal(err)
	}
	if wait, err := reminder.Deliver(t.Context(), pool, "late_refund", time.Now().Add(reminder.Window+time.Minute), reminder.Window); err != nil || wait != 0 {
		t.Fatalf("quiet delay: wait=%s err=%v", wait, err)
	}
	if countRows(t, env, "SELECT count(*) FROM proactive_pending_wakes WHERE id='late_refund'") != 0 ||
		countRows(t, env, "SELECT count(*) FROM messages WHERE room_id=$1 AND body LIKE '%Late refund wake%'", roomID) != 0 {
		t.Fatal("late wake survived closure")
	}
	if _, err := pool.Exec(t.Context(), `INSERT INTO room_reminders
    (id,tenant_id,room_id,created_by_actor_id,name,instruction,mention_actor_id,cadence_kind,timezone,run_at,enabled,next_run_at,tracking_item_id,tracking_purpose)
    VALUES ('late_routine',$1,$2,$3,'Refund','check status',$3,'once','UTC',now()+interval '1 day',true,now()+interval '1 day',$4,'check again')`,
		owner.TenantID, roomID, agentID, item.ID); err != nil {
		t.Fatal(err)
	}
	caller := reminder.AgentCaller(reminder.Authority{TenantID: owner.TenantID, RoomID: roomID, ActorID: agentID})
	next := time.Now().Add(24 * time.Hour)
	if _, err := reminder.New(pool).Create(t.Context(), caller, roomID, "restart-closed", make([]byte, 32), reminder.CreateInput{
		Name: "Refund", Instruction: "Check whether the refund arrived", MentionActorID: &agentID,
		Cadence: reminder.Cadence{Kind: "once", Timezone: "UTC", RunAt: &next}, TrackingItemID: item.ID, TrackingPurpose: "Check again",
	}); !errors.Is(err, reminder.ErrNotFound) {
		t.Fatalf("created Routine for a closed matter: %v", err)
	}
	if _, err := reminder.New(pool).RunNow(t.Context(), caller, "late_routine", "manual-after-stop", make([]byte, 32)); !errors.Is(err, reminder.ErrNotFound) {
		t.Fatalf("manual run on closed item: %v", err)
	}
	if _, err := svc.Apply(t.Context(), owner, reminder.TrackingChanges{Prune: true}); err != nil {
		t.Fatal(err)
	}
	if countRows(t, env, "SELECT count(*) FROM room_reminders WHERE tracking_item_id=$1", item.ID) != 0 {
		t.Fatal("legacy Routine survived nightly cleanup")
	}
}

func TestTrackingItemsPlanRechecksEachIDAfterRestart(t *testing.T) {
	allowParallelIntegrationTest(t)
	t.Run("linked", func(t *testing.T) { checkTrackingPlanRestart(t, false) })
	t.Run("legacy", func(t *testing.T) { checkTrackingPlanRestart(t, true) })
}

func checkTrackingPlanRestart(t *testing.T, legacy bool) {
	env, pool := newConnectedAnotherMeEnv(t, nil)
	owner := reminder.TrackingOwner{TenantID: acmeTenant, ActorID: "actor_acme_alice"}
	roomID := anotherMeRoomID(t, pool, owner.ActorID)
	svc := reminder.NewTrackingService(pool)
	fields := reminder.TrackingFields{Kind: "question", Content: "Wait for refund", SourceRef: "message:refund", SourceDate: "2026-12-22", SourceTimezone: "UTC"}
	changes := reminder.TrackingChanges{Create: []reminder.TrackingCreate{{TrackingFields: fields, IdempotencyKey: "refund"}}}
	fields.Content = "Awaiting the original delivery"
	changes.Create = append(changes.Create, reminder.TrackingCreate{TrackingFields: fields, IdempotencyKey: "delivery"})
	result, err := svc.Apply(t.Context(), owner, changes)
	if err != nil {
		t.Fatal(err)
	}
	first, second := result.Items[0], result.Items[1]
	plan := proactive.New(pool, nil, nil)
	human := proactive.Owner{TenantID: owner.TenantID, ActorID: owner.ActorID}
	if err := plan.QueuePlanWake(t.Context(), human, []string{first.ID, second.ID}); err != nil {
		t.Fatal(err)
	}
	wake := pendingWakeID(t, pool, roomID)
	if err := plan.QueuePlanWake(t.Context(), human, []string{first.ID}); err != nil {
		t.Fatal(err)
	}
	if legacy {
		if _, err := pool.Exec(t.Context(), "UPDATE proactive_pending_wakes SET plan_item_ids=NULL,body='Stale snapshot' WHERE id=$1", wake); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := svc.Done(t.Context(), owner, reminder.TrackingVersion{ID: first.ID, ExpectedRevision: 1}); err != nil {
		t.Fatal(err)
	}
	revised := time.Now().Add(48 * time.Hour)
	fields.Content = "Delivery postponed to the confirmed date"
	fields.DueAt = &revised
	if _, err := svc.Apply(t.Context(), owner, reminder.TrackingChanges{Update: []reminder.TrackingUpdate{{
		TrackingVersion: reminder.TrackingVersion{ID: second.ID, ExpectedRevision: 1}, TrackingFields: fields, Status: "open",
	}}}); err != nil {
		t.Fatal(err)
	}
	// Redeliver using only persisted state, including a retry of the same job.
	for range 2 {
		if wait, err := reminder.Deliver(t.Context(), pool, wake, time.Now().Add(reminder.Window+time.Minute), reminder.Window); err != nil || wait != 0 {
			t.Fatalf("plan quiet delay: wait=%s err=%v", wait, err)
		}
	}
	var body string
	if err := pool.QueryRow(t.Context(), `SELECT m.body FROM messages m JOIN proactive_pending_wakes w ON m.id=w.message_id WHERE w.room_id=$1 AND w.plan_item_ids=ARRAY[$2]::text[]`, roomID, second.ID).Scan(&body); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(body, first.ID) || strings.Contains(body, "original delivery") || !strings.Contains(body, second.ID) || !strings.Contains(body, fields.Content) || !strings.Contains(body, revised.In(time.Local).Format("2006-01-02 15:04")) {
		t.Fatalf("stale plan: %s", body)
	}
	if countRows(t, env, "SELECT count(*) FROM proactive_pending_wakes WHERE room_id=$1 AND source='plan'", roomID) != 1 ||
		countRows(t, env, "SELECT count(*) FROM messages WHERE room_id=$1 AND body LIKE '%Proactive plan%'", roomID) != 1 {
		t.Fatal("empty or replayed plan delivered")
	}
}
