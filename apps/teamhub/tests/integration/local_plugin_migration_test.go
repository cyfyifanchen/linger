//go:build integration_migration_history

package integration_test

import (
	"os"
	"testing"

	"github.com/pressly/goose/v3"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/demodata"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
)

func TestLocalPluginMigrationUpgrade(t *testing.T) {
	ctx := t.Context()
	url := newEmptyDatabase(t, "plugin_upgrade")
	db := openMigrationTestDatabase(t, url)
	dir := teamHubMigrationDirectory(t)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(dir))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 930); err != nil {
		t.Fatal(err)
	}
	if err := demodata.SeedIdentities(ctx, url); err != nil {
		t.Fatal(err)
	}
	// Seed the previous schema without running the new Computer queries against it.
	const id = "actor_acme_official"
	if _, err := db.ExecContext(ctx, `INSERT INTO local_computers(computer_id,display_name,owner_tenant_id,owner_actor_id,runtime_diagnostics) VALUES('computer_acme_alice','Existing','tenant_acme','actor_acme_alice','[{"type":"codex","status":"ready"}]')`); err != nil {
		t.Fatal(err)
	}
	const change = `UPDATE agent_registrations SET local_runtime_type='acp' WHERE actor_id=$1`
	if _, err := db.ExecContext(ctx, change, id); err == nil {
		t.Fatal("unexpected ACP support before upgrade")
	}
	if err := migrations.UpFrom(ctx, url, dir); err != nil {
		t.Fatal(err)
	}
	var preserved bool
	if err := db.QueryRowContext(ctx, `SELECT c.plugin_inventory IS NULL AND c.runtime_diagnostics->0->>'type'='codex' AND a.local_runtime_type='codex' FROM runtime_local_computers c JOIN agent_registrations a USING(computer_id) WHERE a.actor_id=$1`, id).Scan(&preserved); err != nil || !preserved {
		t.Fatalf("previous placement or Computer changed: %v", err)
	}
	if _, err := db.ExecContext(ctx, change, id); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `UPDATE agent_registrations SET local_runtime_type='unregistered' WHERE actor_id=$1`, id); err == nil {
		t.Fatal("accepted invalid runtime")
	}
}

func TestLocalPluginPreviewMigrationUpgrade(t *testing.T) {
	ctx := t.Context()
	url := newEmptyDatabase(t, "plugin_preview")
	db := openMigrationTestDatabase(t, url)
	dir := teamHubMigrationDirectory(t)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(dir))
	if err != nil {
		t.Fatal(err)
	}
	if _, err = provider.UpTo(ctx, 930); err != nil {
		t.Fatal(err)
	}
	// A local preview could have inventory and the original phone constraint.
	if _, err = db.ExecContext(ctx, `ALTER TABLE local_computers ADD COLUMN plugin_inventory jsonb`); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, `ALTER TABLE paired_phones DROP CONSTRAINT paired_phones_session_requires_approval, ADD CONSTRAINT paired_phones_check CHECK ((approved_at IS NULL) = (session_id IS NULL))`); err != nil {
		t.Fatal(err)
	}
	if err = migrations.UpFrom(ctx, url, dir); err != nil {
		t.Fatal(err)
	}
	var restored bool
	if err = db.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='paired_phones'::regclass AND conname='paired_phones_session_requires_approval')`).Scan(&restored); err != nil || !restored {
		t.Fatalf("missing phone constraint after upgrade: %v", err)
	}
}
