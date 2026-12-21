-- +goose Up
-- NULL distinguishes a device that has never selected a language from an
-- explicit choice of English. A restored device may only fill an unset choice.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS generation_language text
    CHECK (generation_language IN ('en', 'zh-CN'));

-- +goose Down
ALTER TABLE accounts DROP COLUMN generation_language;
