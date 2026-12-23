//go:build integration_migration_history

package integration_test

import (
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pressly/goose/v3"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
)

func TestTrackingItemsUpgradePreservesExistingWork(t *testing.T) {
	ctx := t.Context()
	url := newEmptyDatabase(t, "tracking_upgrade")
	db := openMigrationTestDatabase(t, url)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 933); err != nil {
		t.Fatal(err)
	}
	insertUnifiedDocumentIdentityFixture(t, ctx, db)
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if _, err := pool.Exec(ctx, `
INSERT INTO rooms(id,tenant_id,name,created_by_actor_id)
VALUES('room_upgrade','tenant_document_a','Direct','actor_human_a');
INSERT INTO memory_index.tracking_items
(id,tenant_id,owner_actor_id,kind,content,due_at,source_ref,source_timezone,created_at,revision)
VALUES ('ti_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','tenant_document_a','actor_human_a','question',
 'Wait for deposit',now()-interval '1 day','message:receipt','UTC',now()-interval '5 months',4);
INSERT INTO room_reminders
(id,tenant_id,room_id,created_by_actor_id,name,instruction,mention_actor_id,cadence_kind,timezone,run_at,enabled,next_run_at,tracking_item_id,tracking_purpose)
VALUES ('routine_upgrade','tenant_document_a','room_upgrade','actor_agent_a','Check','Check deposit','actor_agent_a','once','UTC',
 now()+interval '1 day',true,now()+interval '1 day','ti_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','Check again');
INSERT INTO proactive_pending_wakes(id,tenant_id,room_id,author_actor_id,agent_actor_id,body,source)
VALUES ('plan_upgrade','tenant_document_a','room_upgrade','actor_human_a','actor_agent_a','Existing nightly plan','plan');
`); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.Up(ctx); err != nil {
		t.Fatal(err)
	}
	svc := reminder.NewTrackingService(pool)
	owner := reminder.TrackingOwner{TenantID: "tenant_document_a", ActorID: "actor_human_a"}
	if _, err := svc.Apply(ctx, owner, reminder.TrackingChanges{Prune: true}); err != nil {
		t.Fatal(err)
	}
	page, err := svc.List(ctx, owner, "", 100, false)
	if err != nil || len(page.Items) != 1 {
		t.Fatalf("overdue item lost on upgrade: %+v %v", page, err)
	}
	item := page.Items[0]
	if item.ID != "ti_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" || item.Revision != 4 || item.SourceRef != "message:receipt" || item.Content != "Wait for deposit" ||
		item.NotifiedMessageIDs == nil || len(item.NotifiedMessageIDs) != 0 || len(item.Routines) != 1 || item.Routines[0].ID != "routine_upgrade" {
		t.Fatalf("legacy state changed on upgrade: %+v", item)
	}
	var kept bool
	if err := pool.QueryRow(ctx, `SELECT plan_item_ids IS NULL AND delivered_at IS NULL AND body='Existing nightly plan'
 FROM proactive_pending_wakes WHERE id='plan_upgrade'`).Scan(&kept); err != nil || !kept {
		t.Fatalf("legacy plan changed: %v", err)
	}
	if _, err := svc.Done(ctx, owner, reminder.TrackingVersion{ID: item.ID, ExpectedRevision: item.Revision}); err != nil {
		t.Fatal(err)
	}
	if wait, err := reminder.Deliver(ctx, pool, "plan_upgrade", time.Now().Add(5*time.Minute), reminder.Window); err != nil || wait != 0 {
		t.Fatalf("legacy delivery: %v %v", wait, err)
	}
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM proactive_pending_wakes WHERE id='plan_upgrade')
 OR EXISTS(SELECT FROM messages WHERE room_id='room_upgrade')`).Scan(&kept); err != nil || kept {
		t.Fatalf("legacy plan survived closure: %v", err)
	}
}
