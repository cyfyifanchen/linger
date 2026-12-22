-- name: LockLibraryDocuments :many
-- Unfiled shared documents have no mapping yet. Only a personal document
-- requires a real placement to be a member of the tree.
SELECT d.id, coalesce(p.parent_id, '')::text AS parent_id
FROM documents d
LEFT JOIN document_placements p
  ON p.tenant_id = d.tenant_id AND p.document_id = d.id
 AND p.scope_kind = sqlc.arg(scope_kind)::text
 AND p.owner_human_actor_id = sqlc.arg(actor_id)::text
 AND p.deleted_at IS NULL
WHERE d.tenant_id = sqlc.arg(tenant_id)::text
  AND d.id = ANY(sqlc.arg(document_ids)::text[])
  AND d.status = 'active'
  AND (
    (sqlc.arg(scope_kind)::text = 'personal'
      AND d.owner_actor_id = sqlc.arg(actor_id)::text AND p.id IS NOT NULL)
    OR (sqlc.arg(scope_kind)::text = 'shared'
      AND d.owner_actor_id <> sqlc.arg(actor_id)::text
      AND EXISTS (
        SELECT 1 FROM resolve_human_document_access_v2(sqlc.arg(account_id)::text,d.id) a
        WHERE a.can_read AND (NOT sqlc.arg(require_delete)::boolean OR a.can_manage)
      )
      -- Match GetSharedTree: meeting recordings and active Wiki pages
      -- cannot be targeted through a forged root selection.
      AND NOT EXISTS (
        SELECT 1 FROM document_context_bindings b
        WHERE b.tenant_id = d.tenant_id AND b.document_id = d.id
          AND b.binding_kind = 'wiki_page' AND b.status = 'active'
      )
      AND NOT EXISTS (
        SELECT 1 FROM capture_sessions c
        WHERE c.tenant_id = d.tenant_id AND c.source_audio_document_id = d.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM capture_sessions c
        JOIN rooms r ON r.id=c.room_id AND r.tenant_id=c.tenant_id AND r.deleted_at IS NULL
        JOIN document_versions av ON av.id=c.document_version_id AND av.document_id=c.document_id AND av.tenant_id=c.tenant_id
        JOIN documents ad ON ad.id=av.document_id AND ad.status='active'
        JOIN document_versions tv ON tv.id=c.transcript_document_version_id AND tv.document_id=c.transcript_document_id AND tv.tenant_id=c.tenant_id
        JOIN documents td ON td.id=tv.document_id AND td.status='active'
        WHERE c.tenant_id=d.tenant_id AND c.status='finalized'
          AND d.id IN (c.document_id,c.transcript_document_id)
      ))
  )
ORDER BY d.id
FOR UPDATE OF d;

-- name: MovePersonalLibraryDocuments :many
UPDATE document_placements
SET parent_id = nullif(sqlc.arg(destination)::text, ''), updated_at = clock_timestamp()
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_human_actor_id = sqlc.arg(actor_id)::text
  AND scope_kind = 'personal' AND node_kind = 'document' AND deleted_at IS NULL
  AND document_id = ANY(sqlc.arg(document_ids)::text[])
RETURNING id, document_id::text AS document_id;

-- name: MoveSharedLibraryDocuments :execrows
INSERT INTO document_placements (
    id, tenant_id, scope_kind, owner_human_actor_id, node_kind, document_id, parent_id, sort_key
)
SELECT u.mapping_id, sqlc.arg(tenant_id)::text, 'shared', sqlc.arg(actor_id)::text,
       'document', u.doc_id, nullif(sqlc.arg(destination)::text, ''), u.doc_id
FROM (
    SELECT unnest(sqlc.arg(mapping_ids)::text[]) AS mapping_id,
           unnest(sqlc.arg(document_ids)::text[]) AS doc_id
) u
ON CONFLICT (owner_human_actor_id, document_id) WHERE scope_kind='shared' AND node_kind='document'
DO UPDATE SET parent_id=excluded.parent_id, updated_at=clock_timestamp();
