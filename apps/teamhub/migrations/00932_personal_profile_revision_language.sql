-- +goose Up
-- The owner's current choice cannot tell us the language of older revisions.
ALTER TABLE personal_profile_revisions ADD COLUMN language text
    CHECK (language IN ('en', 'zh-CN'));

-- +goose Down
ALTER TABLE personal_profile_revisions DROP COLUMN language;
