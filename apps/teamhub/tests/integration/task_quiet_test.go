package integration_test

import (
	"encoding/json"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentsendmessage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
)

// A Task AnotherMe starts in a Run that a delivered proactive wake started is
// quiet: it keeps its origin link, so task check, send and stop still reach
// it, but the running-Task indicator leaves it out. A Task started by the Human or by a
// plain Routine they set up is ordinary.
func TestTaskStartedByProactiveWakeIsQuiet(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, pool := newConnectedAnotherMeEnv(t, nil)
	alice := env.login("alice", alicePassword)
	roomID := anotherMeRoomID(t, pool, "actor_acme_alice")
	var managementID string
	if err := pool.QueryRow(t.Context(), `SELECT agent_management_id FROM agent_registrations
		WHERE represented_human_actor_id='actor_acme_alice' AND agent_type='anotherme'`).Scan(&managementID); err != nil {
		t.Fatal(err)
	}
	runtime := agentruntimestate.New(pool)
	const epoch = "tracking-follow-up"
	startRuntimeEpoch(t, runtime, epoch)
	ensured, err := runtime.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{TargetResidency: "active",
		Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: managementID, RoomID: roomID},
	})
	if err != nil {
		t.Fatal(err)
	}
	// wakeRun delivers a wake, gives it this source and makes a running Run
	// whose initial input carries it, as an accepted Room Inbox notification does.
	sequence := int64(1000)
	wakeRun := func(runID, source string) string {
		t.Helper()
		sequence += 1000
		if err := proactive.New(pool, nil, nil).QueueWake(t.Context(), managementID, roomID, "[Proactive review] "+runID); err != nil {
			t.Fatal(err)
		}
		wakeID := pendingWakeID(t, pool, roomID)
		if wait, err := reminder.Deliver(t.Context(), pool, wakeID, time.Now().Add(reminder.Window+time.Minute), reminder.Window); err != nil || wait != 0 {
			t.Fatalf("wake not delivered: wait=%v err=%v", wait, err)
		}
		var wakeMessageID string
		if err := pool.QueryRow(t.Context(), `UPDATE proactive_pending_wakes SET source=$2 WHERE id=$1 RETURNING message_id`, wakeID, source).Scan(&wakeMessageID); err != nil {
			t.Fatal(err)
		}
		payload, _ := json.Marshal(map[string]any{"invocationMessageIds": []string{wakeMessageID}})
		if _, err := pool.Exec(t.Context(), `INSERT INTO agent_local_runs(run_id,context_key,status,status_room_id,started_at,epoch) VALUES($1,$2,'running',$3,now(),$4)`,
			runID, ensured.Context.ContextKey, roomID, epoch); err != nil {
			t.Fatal(err)
		}
		inputID := runID + "-input"
		if _, err := pool.Exec(t.Context(), `INSERT INTO agent_runtime_inputs(context_key,input_id,input_sequence,payload,payload_hash,source_kind,source_inbox_id,status,local_run_id)
			VALUES($1,$2,$6,$3,decode(repeat('a',64),'hex'),'inbox',$4,'handled',$5)`,
			ensured.Context.ContextKey, inputID, payload, "room:"+roomID, runID, sequence); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(t.Context(), `INSERT INTO agent_local_run_inputs(run_id,context_key,input_id,relation,ordinal)
			VALUES($1,$2,$3,'initial',0)`, runID, ensured.Context.ContextKey, inputID); err != nil {
			t.Fatal(err)
		}
		return runID
	}
	issued, err := agentcredential.New(pool).IssueManaged(t.Context(), managementID, "quiet task")
	if err != nil {
		t.Fatal(err)
	}
	create := func(invocation, name string, headers http.Header) string {
		t.Helper()
		code, body := postDelegatedTask(t, env, issued, invocation, name, name+".", headers)
		var created delegatedTaskResponse
		if code != http.StatusOK || json.Unmarshal(body, &created) != nil || created.TaskID == "" {
			t.Fatalf("create %s=%d %s", name, code, body)
		}
		return created.TaskID
	}
	inRun := func(runID string) http.Header {
		headers := taskDelegationRoomContext(roomID)
		headers.Set("X-TeamHub-Run-Id", runID)
		return headers
	}
	quietTask := create("quiet-task", "Prepare the pitch deck", inRun(wakeRun("review-wake-run", "review")))
	// A Context runs one Run at a time.
	if _, err := pool.Exec(t.Context(), `UPDATE agent_local_runs SET status='succeeded', terminal='{"type":"succeeded"}', finished_at=now() WHERE run_id='review-wake-run'`); err != nil {
		t.Fatal(err)
	}
	// A plain Routine the Human set up is their own request.
	scheduledTask := create("scheduled-task", "Research the market", inRun(wakeRun("scheduled-wake-run", "scheduled")))
	ordinaryTask := create("ordinary-task", "Draft the reply", taskDelegationRoomContext(roomID))

	quiet := func(taskID string) bool {
		t.Helper()
		var value bool
		if err := pool.QueryRow(t.Context(), `SELECT quiet FROM work_items WHERE id=$1`, taskID).Scan(&value); err != nil {
			t.Fatal(err)
		}
		return value
	}
	if !quiet(quietTask) || quiet(scheduledTask) || quiet(ordinaryTask) {
		t.Fatalf("quiet: review Task=%v scheduled Task=%v ordinary Task=%v", quiet(quietTask), quiet(scheduledTask), quiet(ordinaryTask))
	}
	if titles := roomBackgroundTaskTitles(t, env, alice, roomID); len(titles) != 2 || titles[0] != "Research the market" || titles[1] != "Draft the reply" {
		t.Fatalf("indicator=%v", titles)
	}
	if got := countRows(t, env, `SELECT count(*) FROM work_item_room_links WHERE work_item_id=$1 AND room_id=$2 AND link_type='origin'`, quietTask, roomID); got != 1 {
		t.Fatalf("quiet Task origin links=%d", got)
	}

	if _, err := pool.Exec(t.Context(), `UPDATE agent_local_runs SET status='succeeded',terminal='{"type":"succeeded"}',finished_at=now() WHERE run_id='scheduled-wake-run'`); err != nil {
		t.Fatal(err)
	}
	owner := reminder.TrackingOwner{TenantID: acmeTenant, ActorID: "actor_acme_alice"}
	svc := reminder.NewTrackingService(pool)
	items, err := svc.Apply(t.Context(), owner, reminder.TrackingChanges{Create: []reminder.TrackingCreate{{
		IdempotencyKey: "task-refund",
		TrackingFields: reminder.TrackingFields{Kind: "question", Content: "Wait until refund arrives", SourceRef: "message:refund", SourceDate: "2026-12-22", SourceTimezone: "UTC"},
	}}})
	if err != nil {
		t.Fatal(err)
	}
	item := items.Items[0]
	runID := wakeRun("refund-run", "routine")
	if _, err := pool.Exec(t.Context(), `UPDATE proactive_pending_wakes SET tracking_item_id=$1 WHERE source='routine' AND room_id=$2`, item.ID, roomID); err != nil {
		t.Fatal(err)
	}
	linked := create("linked-task", "Check the refund", inRun(runID))
	explicit := func(id, invocation string) int {
		code, _, _ := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/tasks", issued.AccessToken,
			map[string]any{"name": "Review refund", "requirement": "Check the refund.", "invocation_id": mcpCreationInvocationID(invocation), "tracking_item_id": id}, taskDelegationRoomContext(roomID))
		return code
	}
	if code := explicit(item.ID, "explicit-item"); code != http.StatusOK {
		t.Fatalf("explicit linked Task: %d", code)
	}
	if countRows(t, env, "SELECT count(*) FROM task_meta_callbacks WHERE tracking_item_id=$1", item.ID) != 2 || !quiet(linked) {
		t.Fatal("Task did not retain its Tracking Item")
	}
	var agentID string
	var generation int64
	if err := pool.QueryRow(t.Context(), "SELECT coordinator_actor_id,generation FROM task_meta_callbacks WHERE task_id=$1", linked).Scan(&agentID, &generation); err != nil {
		t.Fatal(err)
	}
	report := func() string {
		t.Helper()
		tx, err := pool.Begin(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback(t.Context())
		message, err := taskexecution.AppendMetaCallback(t.Context(), store.New(tx), taskexecution.MetaCallbackAppendInput{
			TaskID: linked, TenantID: acmeTenant, Generation: generation, AuthorActorID: agentID, Body: "Refund update", Segments: []byte(`[{"type":"text","content":"Refund update"}]`),
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := tx.Commit(t.Context()); err != nil {
			t.Fatal(err)
		}
		return message.ID
	}
	direct := func(key string, headers http.Header, want int) {
		t.Helper()
		code, _, body := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/direct-messages", issued.AccessToken,
			map[string]any{"invocation_id": mcpCreationInvocationID(key), "messages": []string{key + " first", key + " second"}}, headers)
		if code != want {
			t.Fatalf("direct %s: %d %s", key, code, body)
		}
	}
	direct("receipt", inRun(runID), http.StatusOK)
	if report() == "" {
		t.Fatal("open matter lost its callback")
	}
	closed, err := svc.Done(t.Context(), owner, reminder.TrackingVersion{ID: item.ID, ExpectedRevision: item.Revision})
	if err != nil {
		t.Fatal(err)
	}
	if report() != "" || countRows(t, env, "SELECT count(*) FROM task_meta_callback_messages WHERE task_id=$1", linked) != 1 {
		t.Fatal("late callback woke the coordinator")
	}
	if code := explicit(item.ID, "late-item"); code != http.StatusForbidden {
		t.Fatalf("closed item delegated again: %d", code)
	}
	direct("closed", inRun(runID), http.StatusForbidden)
	direct("ordinary", taskDelegationRoomContext(roomID), http.StatusOK)
	// Restoring the same source with a new deadline must not transfer work.
	restore := func(t *testing.T, key string, old reminder.TrackingItem) reminder.TrackingItem {
		t.Helper()
		if _, err := svc.Apply(t.Context(), owner, reminder.TrackingChanges{Delete: []reminder.TrackingVersion{{ID: old.ID, ExpectedRevision: old.Revision}}}); err != nil {
			t.Fatal(err)
		}
		fields := old.TrackingFields
		due := time.Now().UTC().Add(48 * time.Hour)
		fields.DueAt = &due
		change := reminder.TrackingChanges{Create: []reminder.TrackingCreate{{IdempotencyKey: key, TrackingFields: fields}}}
		result, err := svc.Apply(t.Context(), owner, change)
		if err != nil {
			t.Fatal(err)
		}
		fresh := result.Items[0]
		retry, err := svc.Apply(t.Context(), owner, change)
		if err != nil || fresh.ID != old.ID || !fresh.CreatedAt.After(old.CreatedAt) || !retry.Items[0].CreatedAt.Equal(fresh.CreatedAt) {
			t.Fatalf("restored item or retry: %+v %v", fresh, err)
		}
		return fresh
	}
	restored := restore(t, "task-refund", closed)
	if report() != "" {
		t.Fatal("a replacement item revived a withdrawn Task")
	}
	// An accepted callback can already be in a Run when the Human stops it.
	q := store.New(pool)
	author, err := q.GetActor(t.Context(), store.GetActorParams{ID: agentID, TenantID: acmeTenant})
	if err != nil {
		t.Fatal(err)
	}
	for _, source := range []string{"room:" + roomID, "taskmeta:" + linked} {
		if _, err := pool.Exec(t.Context(), `UPDATE agent_runtime_inputs SET source_inbox_id=$2,payload=CASE WHEN $3 THEN '{}'::jsonb ELSE payload END WHERE local_run_id=$1`, runID, source, source == "taskmeta:"+linked); err != nil {
			t.Fatal(err)
		}
		if _, err := proactive.PrepareWakeAnswer(t.Context(), q, acmeTenant, roomID, runID, author.ID, nil); !errors.Is(err, proactive.ErrFollowUpEnded) {
			t.Fatalf("late %s reply: %v", source, err)
		}
	}

	// A legacy CLI cannot select a single matter from a batch. The
	// remaining open item need not be the one the Task was intended for.
	if _, err := pool.Exec(t.Context(), `UPDATE agent_local_runs SET status='succeeded',terminal='{"type":"succeeded"}',finished_at=now() WHERE run_id=$1`, runID); err != nil {
		t.Fatal(err)
	}
	direct("receipt", inRun(runID), http.StatusOK)
	direct("after-finish", inRun(runID), http.StatusForbidden)
	if countRows(t, env, "SELECT count(*) FROM messages WHERE room_id=$1 AND body='receipt first'", roomID) != 1 {
		t.Fatal("direct replay sent twice")
	}
	sender := newAgentSendService(t, pool, agentauth.New(pool))
	sendCtx := messagecreation.WithRunClaim(agentauth.WithTarget(t.Context(), "room", roomID), runID)
	sendInput := agentSendInput("room:"+roomID, mcpCreationInvocationID("finished"), agentsendmessage.PreparedSegment{Type: "text", Content: "Delayed refund response"})
	if _, err := sender.Send(sendCtx, issued.AccessToken, sendInput); !errors.Is(err, agentsendmessage.ErrReplySourceUnavailable) {
		t.Fatalf("finished Run sent a late reply: %v", err)
	}
	if _, err := svc.Done(t.Context(), owner, reminder.TrackingVersion{ID: restored.ID, ExpectedRevision: restored.Revision}); err != nil {
		t.Fatal(err)
	}
	more, err := svc.Apply(t.Context(), owner, reminder.TrackingChanges{Create: []reminder.TrackingCreate{{
		IdempotencyKey: "task-interview",
		TrackingFields: reminder.TrackingFields{Kind: "meeting", Content: "Interview", SourceRef: "message:interview", SourceDate: "2026-12-22", SourceTimezone: "UTC"},
	}}})
	if err != nil {
		t.Fatal(err)
	}
	other := more.Items[0]
	planRun := wakeRun("batch-plan", "plan")
	if _, err := pool.Exec(t.Context(), "UPDATE proactive_pending_wakes SET plan_item_ids=$1 WHERE source='plan' AND room_id=$2", []string{item.ID, other.ID}, roomID); err != nil {
		t.Fatal(err)
	}
	legacy := create("legacy-batch", "Check the plan", inRun(planRun))
	if !quiet(legacy) || countRows(t, env, "SELECT count(*) FROM task_meta_callbacks WHERE task_id=$1 AND tracking_item_id IS NULL", legacy) != 1 {
		t.Fatal("legacy batch was made visible or guessed a single matter")
	}
	if _, err := svc.Done(t.Context(), owner, reminder.TrackingVersion{ID: other.ID, ExpectedRevision: other.Revision}); err != nil {
		t.Fatal(err)
	}
	if code, body := postDelegatedTask(t, env, issued, "late-batch", "Check the plan", "Check the plan.", inRun(planRun)); code != http.StatusForbidden {
		t.Fatalf("all-closed legacy batch: %d %s", code, body)
	}

	t.Run("applied steers and queued replies", func(t *testing.T) {
		ctx := t.Context()
		// A second matter arrives after a plan for already closed items.
		steer, err := svc.Apply(ctx, owner, reminder.TrackingChanges{Create: []reminder.TrackingCreate{{
			IdempotencyKey: "extra-check", TrackingFields: reminder.TrackingFields{Kind: "todo", Content: "Check delivery", SourceRef: "message:parcel", SourceDate: "2026-12-22", SourceTimezone: "UTC"},
		}}})
		if err != nil {
			t.Fatal(err)
		}
		active := steer.Items[0]
		contextKey := ensured.Context.ContextKey
		// The synthetic running Run also needs the active residency of a claimed Run.
		if _, err := pool.Exec(ctx, "UPDATE agent_execution_contexts SET target_residency='active' WHERE context_key=$1", contextKey); err != nil {
			t.Fatal(err)
		}
		assign := func(id string, fields map[string]any) string {
			t.Helper()
			fields["messageId"] = id
			payload, err := json.Marshal(fields)
			if err != nil {
				t.Fatal(err)
			}
			accepted, err := runtime.AcceptTrustedNotification(ctx, agentruntimestate.AcceptTrustedNotificationInput{ContextKey: contextKey, Epoch: epoch, ExecutionRunRef: planRun, Input: agentruntimestate.RuntimeInput{InputID: id, SourceKind: "internal", Payload: payload}})
			if err != nil {
				t.Fatalf("accept %s: %v", id, err)
			}
			group := accepted.SteerGroupID
			if err := runtime.AssignSteerRun(ctx, agentruntimestate.AssignSteerRunInput{ContextKey: contextKey, Epoch: epoch, RunID: planRun, GroupID: group}); err != nil {
				t.Fatalf("assign %s: %v", id, err)
			}
			return group
		}
		complete := func(group, outcome string) {
			t.Helper()
			if err := runtime.CompleteSteer(ctx, agentruntimestate.CompleteSteerInput{ContextKey: contextKey, Epoch: epoch, RunID: planRun, GroupID: group, Outcome: outcome}); err != nil {
				t.Fatalf("complete %s: %v", outcome, err)
			}
		}
		blocked := func(phase string) {
			t.Helper()
			if _, err := proactive.PrepareWakeAnswer(ctx, q, acmeTenant, roomID, planRun, agentID, nil); !errors.Is(err, proactive.ErrFollowUpEnded) {
				t.Fatalf("%s allowed a late reply: %v", phase, err)
			}
		}
		human := map[string]any{"acceptedNotification": map[string]any{"messages": []any{map[string]any{"messageKind": "agent_runtime", "humanWaiting": true}}}}
		failed := assign("failed", human)
		blocked("pending Human input")
		if _, err := runtime.EnqueueSteer(ctx, agentruntimestate.EnqueueSteerInput{ContextKey: contextKey, Epoch: epoch, GroupID: failed}); err != nil {
			t.Fatal(err)
		}
		blocked("failed application")
		complete(assign("unconfirmed", human), "uncertain")
		blocked("uncertain application")
		manual := func(key, id string) {
			t.Helper()
			caller := reminder.AgentCaller(reminder.Authority{TenantID: acmeTenant, RoomID: roomID, ActorID: agentID})
			routines := reminder.New(pool)
			next := time.Now().Add(24 * time.Hour)
			created, err := routines.Create(ctx, caller, roomID, "create-"+key, make([]byte, 32), reminder.CreateInput{Name: key, Instruction: "Check the status", MentionActorID: &agentID, Cadence: reminder.Cadence{Kind: "once", Timezone: "UTC", RunAt: &next}, TrackingItemID: id, TrackingPurpose: "Check again"})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := routines.RunNow(ctx, caller, created.Value.ID, "run-"+key, make([]byte, 32)); err != nil {
				t.Fatal(err)
			}
			var msg string
			if err := pool.QueryRow(ctx, `SELECT message_id FROM proactive_pending_wakes WHERE room_id=$1 AND tracking_item_id=$2 AND source='routine' AND delivered_at IS NOT NULL`, roomID, id).Scan(&msg); err != nil {
				t.Fatalf("manual wake missing: %v", err)
			}
			group := assign(key, map[string]any{"invocationMessageIds": []string{msg}})
			blocked("pending Routine input")
			complete(group, "applied")
		}
		manual("parcel", active.ID)
		if out, err := proactive.PrepareWakeAnswer(ctx, q, acmeTenant, roomID, planRun, agentID, nil); err != nil || out == nil || out.Source != "plan" {
			t.Fatalf("steered reply lost its initial attribution: %+v %v", out, err)
		}

		service := agentsendmessage.NewPresentationSequenceService(pool)
		admit := func(key, run string) (string, error) {
			tx, err := pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback(ctx)
			result, err := service.CreateAuthorizedInTx(messagecreation.WithRunClaim(ctx, run), tx, agentsendmessage.AuthorizedPresentationSequenceInput{
				RoomID: roomID, TenantID: acmeTenant, AgentActorID: agentID, AgentManagementID: managementID, IdempotencyKey: key,
				Items: []agentsendmessage.PresentationItem{{Content: key + " first", PauseBefore: agentsendmessage.PresentationPauseNone}, {Content: key + " second", PauseBefore: agentsendmessage.PresentationPauseNone}},
			})
			if err != nil {
				return "", err
			}
			if _, err := tx.Exec(ctx, "UPDATE agent_presentation_sequence_items SET not_before=now()+interval '1 hour' WHERE sequence_id=$1 AND position=2", result.SequenceID); err != nil {
				t.Fatal(err)
			}
			return result.SequenceID, tx.Commit(ctx)
		}
		if _, err := admit("finished", runID); !errors.Is(err, agentsendmessage.ErrPresentationSequenceReplySourceUnavailable) {
			t.Fatalf("finished Run queued a late reply: %v", err)
		}
		queued, err := admit("follow-up", planRun)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := service.RunOnce(ctx, 10); err != nil {
			t.Fatal(err)
		}
		if countRows(t, env, "SELECT count(*) FROM agent_presentation_sequence_items WHERE sequence_id=$1 AND delivered_at IS NOT NULL", queued) != 1 {
			t.Fatal("open steer did not deliver")
		}
		restore(t, "extra-check", active)
		blocked("recreated item")
		if _, err := admit("late", planRun); !errors.Is(err, agentsendmessage.ErrPresentationSequenceReplySourceUnavailable) {
			t.Fatalf("accepted a closed sequence: %v", err)
		}
		checkNext := func(old, key string) string {
			t.Helper()
			if _, err := pool.Exec(ctx, "UPDATE agent_presentation_sequence_items SET not_before=now() WHERE sequence_id=$1", old); err != nil {
				t.Fatal(err)
			}
			fresh, err := admit(key, planRun)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := service.RunOnce(ctx, 10); err != nil {
				t.Fatal(err)
			}
			if countRows(t, env, "SELECT count(*) FROM agent_presentation_sequences WHERE id=$1 AND status='canceled'", old) != 1 ||
				countRows(t, env, "SELECT count(*) FROM agent_presentation_sequence_items WHERE sequence_id=$1 AND delivered_at IS NOT NULL", old) != 1 ||
				countRows(t, env, "SELECT count(*) FROM agent_presentation_sequence_items WHERE sequence_id=$1 AND delivered_at IS NOT NULL", fresh) != 1 {
				t.Fatal("a later steer revived queued text or blocked its own reply")
			}
			return fresh
		}
		// The next open Routine is legitimate work for a new reply only.
		next, err := svc.Apply(ctx, owner, reminder.TrackingChanges{Create: []reminder.TrackingCreate{{
			IdempotencyKey: "travel", TrackingFields: reminder.TrackingFields{Kind: "todo", Content: "Check the flight", SourceRef: "message:flight", SourceDate: "2026-12-22", SourceTimezone: "UTC"},
		}}})
		if err != nil {
			t.Fatal(err)
		}
		flight := next.Items[0]
		manual("travel", flight.ID)
		// Assignment precedes admission, but application follows the first bubble.
		pending := assign("human", human)
		second := checkNext(queued, "flight")
		if _, err := svc.Done(ctx, owner, reminder.TrackingVersion{ID: flight.ID, ExpectedRevision: flight.Revision}); err != nil {
			t.Fatal(err)
		}
		blocked("closed manual Routine")
		complete(pending, "applied")
		checkNext(second, "human")
		if out, err := proactive.PrepareWakeAnswer(ctx, q, acmeTenant, roomID, planRun, agentID, nil); err != nil || out != nil {
			t.Fatalf("Human card decision treated as an autonomous follow-up: %+v %v", out, err)
		}
	})
}
