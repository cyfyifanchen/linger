-- +goose Up
-- An Agent may run on an external ACP 1.0 CLI plugin on a Local Computer.
ALTER TABLE agent_registrations DROP CONSTRAINT agent_registrations_placement_check;
ALTER TABLE agent_registrations ADD CONSTRAINT agent_registrations_placement_check CHECK (
    status = 'revoked'
    OR (
        computer_id IS NOT NULL
        AND computer_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'
        AND local_runtime_type IS NOT NULL
        AND local_runtime_type = ANY (ARRAY['codex', 'claude', 'pi', 'antigravity', 'acp'])
        AND workspace_grant_id IS NOT NULL
        AND workspace_grant_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'
    )
);

-- Local previews recorded ACP at 925 and would skip the phone constraint
-- migration. Repair only those databases without changing their Goose history.
-- +goose StatementBegin
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'paired_phones'::regclass AND conname = 'paired_phones_check') THEN
        ALTER TABLE paired_phones
            DROP CONSTRAINT paired_phones_check,
            ADD CONSTRAINT paired_phones_session_requires_approval
                CHECK (session_id IS NULL OR approved_at IS NOT NULL);
    END IF;
END $$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'the ACP local runtime is forward-only'; END $$;
-- +goose StatementEnd
