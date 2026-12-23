-- name: ListRunFollowUpOrigins :many
-- Attribute only the initial wake, but include every applied steer when
-- deciding whether a Run still has work. Assignment alone is provisional.
-- Resolve each input's Message IDs once. Human checks and wake matches
-- then use IDs without scanning the Room's conversation history.
WITH run_inputs AS MATERIALIZED (
  SELECT relation.relation, relation.context_key, relation.input_id,
         input.source_message_id, input.source_inbox_id,
         input.payload->'invocationMessageIds' AS invocation_ids,
         context.context_kind='meta' AND agent_runtime_input_is_chat(input.payload) AS is_chat
  FROM agent_local_run_inputs relation
  JOIN agent_runtime_inputs input USING (context_key,input_id)
  JOIN agent_execution_contexts context ON context.context_key=relation.context_key
  WHERE relation.run_id=sqlc.arg(run_id)::text
    -- Later steers can authorize new replies, never text already queued.
    AND (relation.relation='initial' OR
         (input.status='handled' AND input.steer_outcome='applied' AND input.local_run_id=relation.run_id))
    AND (sqlc.narg(admitted_at)::timestamptz IS NULL OR
         CASE WHEN relation.relation='initial' THEN relation.created_at ELSE input.updated_at END
           <=sqlc.narg(admitted_at))
),
message_refs AS MATERIALIZED (
  SELECT input_id, source_message_id AS message_id
  FROM run_inputs WHERE source_message_id IS NOT NULL
  UNION
  SELECT input_id, invocation.value #>> '{}' AS message_id
  FROM run_inputs
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(invocation_ids)='array' THEN invocation_ids ELSE '[]'::jsonb END
  ) AS invocation(value)
  WHERE jsonb_typeof(invocation.value)='string'
),
wakes AS (
  SELECT ref.input_id, w.*
  FROM message_refs ref
  JOIN proactive_pending_wakes w ON w.room_id=sqlc.arg(room_id)::text AND w.message_id=ref.message_id
  WHERE w.delivered_at IS NOT NULL
)
SELECT (input.relation='initial')::boolean AS initial,
       coalesce(wake.source, CASE WHEN callback.task_id IS NOT NULL THEN 'task' ELSE '' END)::text AS source,
       coalesce(wake.tracking_item_id,callback.tracking_item_id,'')::text AS tracking_item_id,
       wake.plan_item_ids, coalesce(wake.delivered_at,callback.created_at)::timestamptz AS origin_at
FROM run_inputs input
LEFT JOIN wakes wake ON wake.input_id=input.input_id
LEFT JOIN task_meta_callbacks callback ON input.source_inbox_id LIKE 'taskmeta:%'
 AND callback.task_id=substr(input.source_inbox_id,10)
 AND callback.coordinator_context_key=input.context_key
 AND callback.tracking_item_id IS NOT NULL
WHERE NOT EXISTS (SELECT 1 FROM run_inputs WHERE is_chat)
  AND NOT EXISTS (
    SELECT 1 FROM message_refs human_ref
    JOIN messages human_message ON human_message.id=human_ref.message_id
    JOIN actors human_author ON human_author.id=human_message.author_actor_id
    WHERE human_message.room_id=sqlc.arg(room_id)::text
      AND human_message.message_kind='conversation' AND human_author.kind='human'
  )
ORDER BY input.relation, wake.delivered_at, wake.id;

-- name: LockReplyTrackingItems :many
-- Explicit and inferred IDs must lock in the same order before any Room
-- sequence is allocated. A later notification append must not upgrade a
-- shared lock held by another sender.
SELECT id, revision, created_at FROM memory_index.tracking_items
WHERE tenant_id=sqlc.arg(tenant_id)::text AND owner_actor_id=sqlc.arg(owner_actor_id)::text
  AND id=ANY(sqlc.arg(ids)::text[]) AND status='open'
ORDER BY id FOR NO KEY UPDATE;

-- name: CreateProactiveOutput :exec
-- Only the first Message of a wake Run is its output.
INSERT INTO proactive_outputs(message_id,tenant_id,owner_actor_id,room_id,source,local_run_id)
VALUES (sqlc.arg(message_id)::text,sqlc.arg(tenant_id)::text,sqlc.arg(owner_actor_id)::text,
        sqlc.arg(room_id)::text,sqlc.arg(source)::text,sqlc.arg(local_run_id)::text)
ON CONFLICT DO NOTHING;

-- name: UpsertProactivePotentialItem :execrows
-- A source item enters once a day, tracked or reminded; a repeat judgment is
-- ignored.
INSERT INTO proactive_potential_items(id,tenant_id,owner_actor_id,content,source,source_key,reminded)
VALUES (sqlc.arg(id)::text,sqlc.arg(tenant_id)::text,sqlc.arg(owner_actor_id)::text,
        sqlc.arg(content)::text,sqlc.arg(source)::text,sqlc.arg(source_key)::text,sqlc.arg(reminded)::boolean)
ON CONFLICT (tenant_id,owner_actor_id,source,source_key) DO NOTHING;

-- name: HasProactiveSignalForSource :one
-- Whether this source item was already judged today: a candidate is judged
-- once a day.
SELECT EXISTS(
  SELECT 1 FROM proactive_potential_items
  WHERE tenant_id=sqlc.arg(tenant_id)::text AND owner_actor_id=sqlc.arg(owner_actor_id)::text
    AND source=sqlc.arg(source)::text AND source_key=sqlc.arg(source_key)::text
)::boolean;

-- name: GetLatestProactiveGuideline :one
SELECT version,specific FROM proactive_guidelines
WHERE tenant_id=sqlc.arg(tenant_id)::text AND owner_actor_id=sqlc.arg(owner_actor_id)::text
ORDER BY version DESC
LIMIT 1;

-- name: ListProactiveTrackingItems :many
-- Use the nearest deadlines on both sides of now. One lookahead row lets
-- the Agent distinguish a complete list from a bounded prompt preview.
SELECT id,kind,content,due_at FROM memory_index.tracking_items
WHERE tenant_id=sqlc.arg(tenant_id)::text AND owner_actor_id=sqlc.arg(owner_actor_id)::text AND status='open'
ORDER BY abs(extract(epoch FROM (due_at - now()))) NULLS LAST, updated_at DESC, id
LIMIT 101;

-- name: LockConnectionAutoReminders :one
-- Share-locks a connection against its auto reminders switch and reads the
-- switch, for the listener sweep's install.
SELECT auto_reminders FROM external_connections WHERE id=sqlc.arg(id)::text FOR SHARE;

-- name: ListAnotherMeConnectionsWithoutListener :many
-- The Human's own active connections of a listenable provider with auto
-- reminders on, granted to their active AnotherMe, with no listener Routine
-- for that connection yet. A connection ID narrows it to that connection.
SELECT registration.tenant_id, registration.represented_human_actor_id::text AS represented_human_actor_id,
       registration.actor_id AS agent_actor_id, room.id AS room_id,
       c.id AS connection_id, c.provider, c.identity_label
FROM agent_registrations registration
JOIN rooms room ON room.tenant_id=registration.tenant_id
  AND room.direct_human_actor_id=registration.represented_human_actor_id
  AND room.direct_agent_actor_id=registration.actor_id
  AND room.deletion_started_at IS NULL
JOIN external_connection_agent_grants d ON d.agent_actor_id=registration.actor_id AND d.tenant_id=registration.tenant_id
  AND d.represented_human_actor_id=registration.represented_human_actor_id AND d.status='active'
JOIN external_connections c ON c.id=d.connection_id AND c.status='active'
  AND c.provider=ANY(sqlc.arg(providers)::text[]) AND c.auto_reminders
  AND (sqlc.narg(connection_id)::text IS NULL OR c.id=sqlc.narg(connection_id)::text)
WHERE registration.agent_type='anotherme' AND registration.status='active'
  AND NOT EXISTS (
    SELECT 1 FROM room_reminders r
    WHERE r.template_agent_actor_id=registration.actor_id
      AND r.template_routine_key=sqlc.arg(routine_key_prefix)::text || c.id
  )
ORDER BY registration.tenant_id, registration.represented_human_actor_id, c.created_at, c.id
LIMIT 200;

-- name: GetAnotherMeHuman :one
SELECT represented_human_actor_id::text
FROM agent_registrations
WHERE actor_id=sqlc.arg(agent_actor_id)::text AND tenant_id=sqlc.arg(tenant_id)::text AND agent_type='anotherme';

-- name: GetExternalConnectionIdentityLabel :one
-- The account label a proactive event names for its granted connection.
SELECT coalesce(identity_label,'')::text FROM external_connections WHERE id=sqlc.arg(id)::text;
