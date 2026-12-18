-- +goose Up
CREATE INDEX IF NOT EXISTS idx_command_replays_completed_scope_op_created_at
    ON command_replays (scope, operation, created_at DESC)
    WHERE state = 'completed';

-- +goose Down
DROP INDEX IF EXISTS idx_command_replays_completed_scope_op_created_at;
