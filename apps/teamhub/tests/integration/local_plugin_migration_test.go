//go:build integration_migration_history

package integration_test

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
	"testing/fstest"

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
	dir := teamHubMigrationDirectory(t)
	repair, err := exec.Command("bash", filepath.Join(dir, "../scripts/plugin-preview-repair.sh")).Output()
	if err != nil {
		t.Fatal(err)
	}
	for first := 924; first <= 930; first++ {
		t.Run(fmt.Sprint(first), func(t *testing.T) {
			url := newEmptyDatabase(t, "plugin_preview")
			db := openMigrationTestDatabase(t, url)
			// Run the preview's own numbered history, including both collisions.
			files, err := filepath.Glob(filepath.Join(dir, "*.sql"))
			if err != nil {
				t.Fatal(err)
			}
			preview := fstest.MapFS{}
			for _, path := range files {
				name := filepath.Base(path)
				version, err := strconv.Atoi(name[:5])
				if err != nil {
					t.Fatal(err)
				}
				switch version {
				case 931, 932:
					name = fmt.Sprintf("%05d%s", first+version-931, name[5:])
				default:
					if version >= first {
						continue
					}
				}
				data, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				preview[name] = &fstest.MapFile{Data: data}
			}
			provider, err := goose.NewProvider(goose.DialectPostgres, db, preview)
			if err != nil {
				t.Fatal(err)
			}
			if _, err = provider.Up(ctx); err != nil {
				t.Fatal(err)
			}
			for range 2 {
				if _, err = db.ExecContext(ctx, string(repair)); err != nil {
					t.Fatal(err)
				}
			}
			if err = migrations.UpFrom(ctx, url, dir); err != nil {
				t.Fatal(err)
			}
			var restored bool
			if err = db.QueryRowContext(ctx, `SELECT
				EXISTS (SELECT FROM pg_constraint WHERE conrelid='paired_phones'::regclass AND conname='paired_phones_session_requires_approval')
				AND EXISTS (SELECT FROM pg_constraint WHERE conname='voice_provider_keys_provider_check' AND pg_get_constraintdef(oid) LIKE '%openai%')
				AND EXISTS (SELECT FROM information_schema.columns WHERE table_name='web_search_settings' AND column_name='allow_provider_open')
				AND to_regclass('web_local_search_preferences') IS NOT NULL
				AND to_regclass('idx_command_replays_completed_scope_op_created_at') IS NOT NULL
				AND to_regclass('web_site_authorizations') IS NOT NULL
				AND EXISTS (SELECT FROM information_schema.columns WHERE table_name='runtime_local_computers' AND column_name='plugin_inventory')
				AND EXISTS (SELECT FROM pg_constraint WHERE conname='agent_registrations_placement_check' AND pg_get_constraintdef(oid) LIKE '%acp%')`).Scan(&restored); err != nil || !restored {
				t.Fatalf("incomplete upgrade: %v", err)
			}
		})
	}
}
