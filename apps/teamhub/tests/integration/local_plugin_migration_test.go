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
	if _, err := provider.UpTo(ctx, 924); err != nil {
		t.Fatal(err)
	}
	if err := demodata.SeedIdentities(ctx, url); err != nil {
		t.Fatal(err)
	}
	if err := installLowCostIntegrationPasswordHashes(ctx, url); err != nil {
		t.Fatal(err)
	}
	env, _ := newTaskWorkerEnvWithDatabase(t, url, withAgentManagement(&recordingAgentManagement{}))
	const owner = "actor_acme_alice"
	id := connectAnotherMeComputer(t, env, acmeTenant, owner)
	if id == "" {
		t.Fatal("missing existing agent")
	}
	const change = `UPDATE agent_registrations SET local_runtime_type='acp' WHERE actor_id=$1`
	if _, err := db.ExecContext(ctx, change, id); err == nil {
		t.Fatal("unexpected ACP support before upgrade")
	}
	if err := migrations.UpFrom(ctx, url, dir); err != nil {
		t.Fatal(err)
	}
	if got := anotherMeActorID(t, env, acmeTenant, owner); got != id {
		t.Fatalf("agent changed from %q to %q", id, got)
	}
	if _, err := db.ExecContext(ctx, change, id); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `UPDATE agent_registrations SET local_runtime_type='unregistered' WHERE actor_id=$1`, id); err == nil {
		t.Fatal("accepted invalid runtime")
	}
}
