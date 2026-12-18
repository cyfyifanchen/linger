-- name: ListBrowserTakeoverRuns :many
-- Recheck the paired Session, Computer ownership, Room participation and
-- running generation on every frame and input. The phone never names a Run.
SELECT run.run_id,ctx.context_key,ctx.tenant_id,owner.id AS owner_actor_id,
       computer.computer_id,ctx.agent_management_id,ctx.agent_actor_id,COALESCE(ctx.task_id,'')::text AS task_id
FROM paired_phones phone
JOIN auth_sessions device ON device.id=phone.session_id AND device.account_id=phone.account_id
 AND device.revoked_at IS NULL AND device.expires_at>now()
JOIN actors owner ON owner.account_id=phone.account_id AND owner.kind='human'
JOIN local_computers computer
  ON computer.owner_tenant_id=owner.tenant_id AND computer.owner_actor_id=owner.id
 AND computer.removed_at IS NULL AND computer.status='online'
JOIN agent_registrations registration
  ON registration.tenant_id=owner.tenant_id AND registration.created_by_actor_id=owner.id
 AND registration.computer_id=computer.computer_id AND registration.status='active'
JOIN agent_execution_contexts ctx
  ON ctx.tenant_id=registration.tenant_id AND ctx.agent_actor_id=registration.actor_id
 AND ctx.agent_management_id=registration.agent_management_id AND ctx.terminal_reason IS NULL
JOIN agent_local_runs run
  ON run.context_key=ctx.context_key AND run.status='running' AND NOT run.cancellation_requested
JOIN rooms room ON room.id=sqlc.arg(room_id)::text AND room.tenant_id=owner.tenant_id
 AND room.deleted_at IS NULL AND room.deletion_started_at IS NULL
JOIN active_room_members membership
  ON membership.room_id=collaboration_membership_room_id(room.id) AND membership.actor_id=owner.id
WHERE phone.id=sqlc.arg(phone_id)::text AND phone.session_id=sqlc.arg(session_id)::text
  AND phone.account_id=sqlc.arg(account_id)::text AND phone.approved_at IS NOT NULL AND phone.removed_at IS NULL
  AND room_actor_participating(room.id,owner.id)
  AND (
    (ctx.context_kind='meta' AND ctx.room_id=membership.room_id AND run.status_room_id=room.id
       AND EXISTS (
         SELECT 1 FROM active_room_members member
         WHERE member.room_id=ctx.room_id AND member.actor_id=ctx.agent_actor_id
           AND member.membership_epoch_id=ctx.membership_epoch_id
       ))
    OR (ctx.context_kind='alter_ego' AND EXISTS (
      SELECT 1 FROM work_items item
      JOIN task_execution_generations generation
        ON generation.task_id=item.id AND generation.tenant_id=item.tenant_id
       AND generation.generation=item.task_execution_generation AND generation.terminal_at IS NULL
      JOIN task_execution_participants participant
        ON participant.task_id=item.id AND participant.tenant_id=item.tenant_id
       AND participant.generation=generation.generation AND participant.actor_id=ctx.agent_actor_id
       AND participant.agent_management_id=ctx.agent_management_id
      JOIN work_item_room_links work
        ON work.work_item_id=item.id AND work.tenant_id=item.tenant_id AND work.link_type='work'
       AND work.room_id=run.status_room_id
      JOIN rooms work_room ON work_room.id=work.room_id AND work_room.tenant_id=work.tenant_id
       AND work_room.deleted_at IS NULL AND work_room.deletion_started_at IS NULL
      JOIN active_room_members work_member
        ON work_member.room_id=collaboration_membership_room_id(work.room_id) AND work_member.actor_id=owner.id
       AND room_actor_participating(work.room_id,owner.id)
      WHERE item.id=ctx.task_id AND item.tenant_id=ctx.tenant_id AND item.kind='task' AND item.archived_at IS NULL
        AND (work.room_id=room.id OR EXISTS (
          SELECT 1 FROM work_item_room_links origin WHERE origin.work_item_id=item.id
          AND origin.tenant_id=item.tenant_id AND origin.link_type='origin' AND origin.room_id=room.id
        ) OR EXISTS (
          SELECT 1 FROM voice_live_tasks live WHERE live.work_item_id=item.id AND live.home_room_id=room.id
        ))
    ))
  )
ORDER BY run.started_at DESC,run.run_id;

-- name: GetBrowserTakeoverAlertRoom :one
-- A notification opens the original chat. Work without an origin is still
-- reachable in its work Room. Each target must pass ListBrowserTakeoverRuns.
SELECT ctx.tenant_id, registration.created_by_actor_id AS owner_actor_id,
       COALESCE(origin.room_id,live.home_room_id,run.status_room_id)::text AS room_id
FROM agent_local_runs run
JOIN agent_execution_contexts ctx ON ctx.context_key=run.context_key
JOIN agent_registrations registration ON registration.actor_id=ctx.agent_actor_id AND registration.tenant_id=ctx.tenant_id
LEFT JOIN work_item_room_links origin
  ON origin.work_item_id=ctx.task_id AND origin.tenant_id=ctx.tenant_id AND origin.link_type='origin'
LEFT JOIN voice_live_tasks live ON live.work_item_id=ctx.task_id
WHERE run.run_id=$1 AND run.status='running' AND NOT run.cancellation_requested
  AND run.status_room_id IS NOT NULL AND ctx.terminal_reason IS NULL;
