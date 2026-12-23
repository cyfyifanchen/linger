-- +goose Up
-- The Meetings list can show the files immediately. Only processing waits
-- for a promised Quick Notes card, bounded by the card's pending window.
CREATE VIEW memory_source.meeting_summary_inputs AS
SELECT recording.*, account.generation_language AS output_language
FROM memory_source.subject_recordings recording
JOIN public.capture_sessions capture
  ON capture.id = recording.capture_id AND capture.tenant_id = recording.tenant_id
JOIN memory_source.another_me_subjects subject
  ON subject.agent_management_id = recording.agent_management_id AND subject.tenant_id = recording.tenant_id
LEFT JOIN public.accounts account ON account.id = subject.represented_human_account_id
WHERE capture.quick_notes_state IS DISTINCT FROM 'pending'
   OR recording.ready_at <= now() - interval '12 minutes';

-- Notifications are delivered after commit. An empty wake-up carries no
-- tenant data; Memory always rechecks visibility and readiness in the view.
-- +goose StatementBegin
CREATE FUNCTION memory_source.wake_meeting_summary() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('memory_meeting_ready', '');
  RETURN NEW;
END;
$$;
-- +goose StatementEnd

CREATE TRIGGER wake_meeting_summary
AFTER INSERT OR UPDATE OF quick_notes_state, status, transcript_document_version_id
ON public.capture_sessions
FOR EACH ROW WHEN (
  NEW.status = 'finalized'
  AND NEW.transcript_document_version_id IS NOT NULL
  AND NEW.quick_notes_state IS DISTINCT FROM 'pending'
)
EXECUTE FUNCTION memory_source.wake_meeting_summary();

-- Keep the routing account inside TeamHub. The stream forwards only a
-- collection invalidation to that account, never the recording identifier.
-- +goose StatementBegin
CREATE FUNCTION memory_source.notify_meeting_summary_ready(p_agent text, p_capture text)
RETURNS void LANGUAGE sql AS $$
  SELECT public.publish_teamhub_realtime_wake(
    'tenant:' || r.tenant_id, 'invalidate.meetings', s.represented_human_account_id, 0, 0
  )
  FROM memory_source.subject_recordings r
  JOIN memory_source.another_me_subjects s
    ON s.tenant_id = r.tenant_id AND s.agent_management_id = r.agent_management_id
  WHERE r.agent_management_id = p_agent AND r.capture_id = p_capture
    AND s.represented_human_account_id IS NOT NULL;
$$;
-- +goose StatementEnd

-- +goose Down
DROP FUNCTION memory_source.notify_meeting_summary_ready(text, text);
DROP TRIGGER wake_meeting_summary ON public.capture_sessions;
DROP FUNCTION memory_source.wake_meeting_summary();
DROP VIEW memory_source.meeting_summary_inputs;
