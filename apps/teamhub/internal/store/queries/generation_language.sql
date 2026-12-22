-- name: SetAccountGenerationLanguage :exec
UPDATE accounts
SET generation_language = sqlc.arg(language)::text
WHERE id = sqlc.arg(account_id)
  AND (generation_language IS NULL OR NOT sqlc.arg(only_if_unset)::boolean)
  AND generation_language IS DISTINCT FROM sqlc.arg(language)::text;

-- name: GetProfileOutputLanguage :one
SELECT coalesce(a.generation_language, 'en')::text AS output_language
FROM actors h
LEFT JOIN accounts a ON a.id = h.account_id
WHERE h.tenant_id = $1 AND h.id = $2 AND h.kind = 'human';

-- name: GetWikiRefreshForDispatch :one
SELECT r.id, r.tenant_id, r.generator_agent_actor_id, r.status, r.created_at,
       coalesce(a.generation_language, '')::text AS output_language
FROM document_wiki_refreshes r
JOIN personal_wikis w ON w.id = r.wiki_id AND w.tenant_id = r.tenant_id
JOIN actors h ON h.id = w.owner_actor_id AND h.tenant_id = r.tenant_id
LEFT JOIN accounts a ON a.id = h.account_id
WHERE r.id = $1;
