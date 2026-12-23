-- +goose Up
-- A plan can outlive the snapshot it was queued with. Task callbacks must
-- still know their origin after a Routine or its wake has been removed.
ALTER TABLE proactive_pending_wakes ADD COLUMN plan_item_ids text[];
ALTER TABLE task_meta_callbacks ADD COLUMN tracking_item_id text;

-- +goose Down
ALTER TABLE task_meta_callbacks DROP COLUMN tracking_item_id;
ALTER TABLE proactive_pending_wakes DROP COLUMN plan_item_ids;
