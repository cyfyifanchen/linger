-- +goose Up
ALTER TABLE memory_index.tracking_items
    ADD COLUMN notified_message_ids text[] NOT NULL DEFAULT '{}';

-- +goose Down
ALTER TABLE memory_index.tracking_items DROP COLUMN notified_message_ids;
