-- name: GetPersonalProfileRevision :one
SELECT * FROM personal_profile_revisions
WHERE id = $1 AND tenant_id = $2 AND owner_actor_id = $3;

-- name: ListPersonalProfileRevisions :many
SELECT sqlc.embed(r), coalesce(c.revision_id = r.id, false)::boolean AS is_current
FROM personal_profile_revisions r
LEFT JOIN personal_profile_currents c
    ON c.tenant_id = r.tenant_id AND c.owner_actor_id = r.owner_actor_id
WHERE r.tenant_id = $1 AND r.owner_actor_id = $2
ORDER BY (c.revision_id = r.id) DESC NULLS LAST, r.created_at DESC, r.id DESC
LIMIT 21;

-- name: InsertPersonalProfileRevision :exec
INSERT INTO personal_profile_revisions (
    id, tenant_id, owner_actor_id, prompt_version, markdown, profile,
    source_profile_generation_id, source_apps, language
) VALUES (
    sqlc.arg(id), sqlc.arg(tenant_id), sqlc.arg(owner_actor_id), sqlc.arg(prompt_version),
    sqlc.arg(markdown), sqlc.arg(profile), nullif(sqlc.arg(generation_id)::text, ''), sqlc.arg(source_apps),
    nullif(sqlc.arg(language)::text, '')
);
