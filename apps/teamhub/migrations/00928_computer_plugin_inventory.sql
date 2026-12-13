-- +goose Up
-- NULL means this connection has not advertised plugin support.
ALTER TABLE local_computers ADD COLUMN IF NOT EXISTS plugin_inventory jsonb;

CREATE OR REPLACE VIEW runtime_local_computers WITH (security_invoker = true) AS
SELECT
    computer_id,
    display_name,
    status,
    credential_generation,
    active_operations,
    runtime_inventory,
    workspace_grants,
    runtime_diagnostics,
    last_seen_at,
    removed_at,
    created_at,
    updated_at,
    daemon_id,
    daemon_public_key,
    daemon_identity_version,
    platform,
    daemon_version,
    recommended_version,
    owner_tenant_id,
    owner_actor_id,
    plugin_inventory
FROM local_computers;

-- +goose Down
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'the Computer plugin inventory is forward-only'; END $$;
-- +goose StatementEnd
