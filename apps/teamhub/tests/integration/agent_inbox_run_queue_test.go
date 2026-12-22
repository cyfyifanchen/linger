package integration_test

import (
	"encoding/json"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
)

// A Message's transaction decides how it reaches each Context: it joins the
// newest queued Run that holds only the same Inbox's notifications, starts a
// queued Run otherwise, and enters each Context once.
func TestInboxMessagesQueueRunsInTheirTransaction(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRuntimeStateTestEnv(t)
	useAllActionableRuntimeAgent(t, env)

	first := queueRuntimeInboxMessage(t, env, "queue-first", "1", "first", false)
	second := queueRuntimeInboxMessage(t, env, "queue-second", "2", "second", false)
	if first.RunID == "" || second.RunID != first.RunID || first.Status != "handled" {
		t.Fatalf("same-Inbox notifications did not share the queued Run: first=%+v second=%+v", first, second)
	}
	again := queueRuntimeInboxMessage(t, env, "queue-again", "3", "again", false)
	if _, err := env.pool.Exec(t.Context(), `SELECT queue_agent_inbox_notification($1,$2,'tenant_acme','queue-again',3,false)`,
		env.contextKey, "room:"+testRuntimeInboxRoom); err != nil {
		t.Fatal(err)
	}
	if got := countRuntimeInputs(t, env.pool, "queue-again"); got != 1 || again.RunID != first.RunID {
		t.Fatalf("repeated Message entered the Context %d times: %+v", got, again)
	}

	// A trusted turn in the queue keeps later notifications out of its Run.
	trusted, err := env.service.SubmitTrustedTurn(t.Context(), agentruntimestate.SubmitTrustedTurnInput{ContextKey: env.contextKey, Epoch: env.epoch,
		Inputs: []agentruntimestate.RuntimeInput{runtimeInput("queue-trusted-input", "trusted_turn", "", "trusted")},
	})
	if err != nil {
		t.Fatal(err)
	}
	after := queueRuntimeInboxMessage(t, env, "queue-after-trusted", "4", "after", false)
	if after.RunID == "" || after.RunID == first.RunID || after.RunID == trusted.RunID {
		t.Fatalf("notification after a trusted turn joined another Run: %+v trusted=%s", after, trusted.RunID)
	}

	// The first claim takes the oldest Run; it continues nothing.
	claimed, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "queue-claim-first", ContextKey: env.contextKey, Epoch: env.epoch,
	})
	if err != nil || claimed.Run == nil || claimed.Run.RunID != first.RunID || len(claimed.Run.Inputs) != 3 || claimed.Run.ContinuesContext {
		t.Fatalf("claim first Run=%+v err=%v", claimed, err)
	}

	// A targeted Message steers the running Run that reads its Inbox.
	steered := queueRuntimeInboxMessage(t, env, "queue-mention", "5", "mention", true)
	if steered.Status != "steering" || steered.SteerGroupID == "" || steered.RunID != "" {
		t.Fatalf("mention beside the reading Run did not steer: %+v", steered)
	}
	var payload json.RawMessage
	if err := env.pool.QueryRow(t.Context(), `SELECT payload FROM agent_runtime_inputs WHERE input_id=$1`, steered.InputID).Scan(&payload); err != nil {
		t.Fatal(err)
	}
	var notification struct {
		Accepted struct {
			Targeted bool `json:"targeted"`
			Messages []struct {
				ID           string `json:"id"`
				Mentioned    bool   `json:"mentioned"`
				MessageKind  string `json:"messageKind"`
				FiredRoutine *bool  `json:"firedRoutine"`
			} `json:"messages"`
		} `json:"acceptedNotification"`
	}
	if err := json.Unmarshal(payload, &notification); err != nil || !notification.Accepted.Targeted ||
		len(notification.Accepted.Messages) != 1 || notification.Accepted.Messages[0].ID != "queue-mention" || !notification.Accepted.Messages[0].Mentioned ||
		notification.Accepted.Messages[0].MessageKind != "conversation" || notification.Accepted.Messages[0].FiredRoutine != nil {
		t.Fatalf("steer payload=%s err=%v", payload, err)
	}
	if _, err := env.service.FinishLocalRun(t.Context(), agentruntimestate.FinishLocalRunInput{ContextKey: env.contextKey, Epoch: env.epoch,
		RunID: first.RunID, Terminal: json.RawMessage(`{"type":"succeeded"}`),
	}); err != nil {
		t.Fatal(err)
	}

	// A chat steers the running Run whatever Inbox it reads; other targeted
	// input steers only the Run that reads its Inbox.
	if _, err := env.service.CancelLocalRun(t.Context(), agentruntimestate.CancelLocalRunInput{ContextKey: env.contextKey, Epoch: env.epoch, RunID: after.RunID}); err != nil {
		t.Fatal(err)
	}
	other, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "queue-claim-trusted", ContextKey: env.contextKey, Epoch: env.epoch,
	})
	if err != nil || other.Run == nil || other.Run.RunID != trusted.RunID || !other.Run.ContinuesContext {
		t.Fatalf("claim trusted Run=%+v err=%v", other, err)
	}
	chat := queueRuntimeInboxMessage(t, env, "queue-chat-beside", "6", "beside", true)
	if chat.Status != "steering" || chat.SteerGroupID == "" {
		t.Fatalf("chat beside a Run that does not read the Inbox did not steer: %+v", chat)
	}
	wake := queueRuntimeWakeMessage(t, env, "queue-wake-beside", "7", false)
	if wake.Status != "handled" || wake.RunID == "" || wake.RunID == trusted.RunID {
		t.Fatalf("targeted wake beside a Run that does not read the Inbox: %+v", wake)
	}
}

// In a Meta Context a chat does not wait behind other queued work: it does
// not join a queued Run that serves no chat, and the claim takes the Run that
// serves a chat before older queued Runs.
func TestMetaChatIsClaimedBeforeOlderQueuedWork(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRuntimeStateTestEnv(t)
	useAllActionableRuntimeAgent(t, env)

	routine := queueRuntimeWakeMessage(t, env, "chat-first-routine", "1", false)
	ambient := queueRuntimeInboxMessage(t, env, "chat-first-ambient", "2", "talk among Humans", false)
	if routine.RunID == "" || ambient.RunID != routine.RunID {
		t.Fatalf("same-Inbox non-chat input did not share its queued Run: routine=%+v ambient=%+v", routine, ambient)
	}
	chat := queueRuntimeInboxMessage(t, env, "chat-first-chat", "3", "a question", true)
	if chat.Status != "handled" || chat.RunID == "" || chat.RunID == routine.RunID {
		t.Fatalf("chat joined the queued Run that serves no chat: chat=%+v routine=%+v", chat, routine)
	}
	cardAnswer := queueRuntimeWakeMessage(t, env, "chat-first-card-answer", "4", true)
	if cardAnswer.RunID != chat.RunID {
		t.Fatalf("a hidden Message a Human waits on did not join the chat Run: %+v chat=%+v", cardAnswer, chat)
	}

	claimed, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "chat-first-claim", ContextKey: env.contextKey, Epoch: env.epoch,
	})
	if err != nil || claimed.Run == nil || claimed.Run.RunID != chat.RunID {
		t.Fatalf("claim=%+v err=%v, want the chat Run %s before the older Run %s", claimed, err, chat.RunID, routine.RunID)
	}
}

// queueRuntimeWakeMessage writes a hidden agent_runtime Message in the test
// Room, a proactive wake or, when humanWaiting, a Human's card answer, and
// queues it as targeting the Agent.
func queueRuntimeWakeMessage(t *testing.T, env runtimeStateTestEnv, messageID, sequence string, humanWaiting bool) queuedRuntimeInboxInput {
	t.Helper()
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,human_waiting)
		VALUES($1,'tenant_acme',$2,'actor_acme_alice','wake','[{"type":"text","content":"wake"}]'::jsonb,'agent_runtime',$3)`,
		messageID, testRuntimeInboxRoom, humanWaiting); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `SELECT queue_agent_inbox_notification($1,$2,'tenant_acme',$3,$4::bigint,true)`,
		env.contextKey, "room:"+testRuntimeInboxRoom, messageID, sequence); err != nil {
		t.Fatalf("queue wake %s: %v", messageID, err)
	}
	return queuedRuntimeInbox(t, env.pool, env.contextKey, messageID)
}

// An Inbox input names each Message's kind, whether a Routine fired it and
// whether a Human waits on it, so the Agent Service can tell a Routine from a
// proactive wake and a Human's card answer from both.
func TestInboxInputNamesWhatQueuedIt(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRuntimeStateTestEnv(t)
	payload := func(messageID string, firedRoutine, humanWaiting bool) json.RawMessage {
		t.Helper()
		if _, err := env.pool.Exec(t.Context(), `
			INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,fired_routine_id,fired_routine_instruction,human_waiting)
			VALUES($1,'tenant_acme',$2,'actor_acme_alice','wake','[{"type":"text","content":"wake"}]'::jsonb,'agent_runtime',
				CASE WHEN $3 THEN 'routine-1' END,CASE WHEN $3 THEN 'check in' END,$4)`,
			messageID, testRuntimeInboxRoom, firedRoutine, humanWaiting); err != nil {
			t.Fatal(err)
		}
		var payload json.RawMessage
		if err := env.pool.QueryRow(t.Context(), `
			SELECT agent_inbox_notification_payload('input-'||$1,'tenant_acme',agent_actor_id,$2,$1,1,false,false)
			FROM agent_execution_contexts WHERE context_key=$3`,
			messageID, "room:"+testRuntimeInboxRoom, env.contextKey).Scan(&payload); err != nil {
			t.Fatal(err)
		}
		return payload
	}
	type origin struct {
		Accepted struct {
			Messages []struct {
				MessageKind  string `json:"messageKind"`
				FiredRoutine *bool  `json:"firedRoutine"`
				HumanWaiting *bool  `json:"humanWaiting"`
			} `json:"messages"`
		} `json:"acceptedNotification"`
	}
	for _, test := range []struct {
		messageID                  string
		firedRoutine, humanWaiting bool
	}{{"wake-routine", true, false}, {"wake-proactive", false, false}, {"wake-card-answer", false, true}} {
		var got origin
		raw := payload(test.messageID, test.firedRoutine, test.humanWaiting)
		if err := json.Unmarshal(raw, &got); err != nil || len(got.Accepted.Messages) != 1 ||
			got.Accepted.Messages[0].MessageKind != "agent_runtime" ||
			(got.Accepted.Messages[0].FiredRoutine != nil) != test.firedRoutine ||
			(got.Accepted.Messages[0].HumanWaiting != nil) != test.humanWaiting {
			t.Fatalf("%s payload=%s err=%v", test.messageID, raw, err)
		}
	}
	// Only a hidden agent_runtime Message carries the flag.
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,human_waiting)
		VALUES('chat-waiting','tenant_acme',$1,'actor_acme_alice','hi','[{"type":"text","content":"hi"}]'::jsonb,'conversation',true)`,
		testRuntimeInboxRoom); err == nil {
		t.Fatal("a conversation Message carried human_waiting")
	}
}

// A queued Run lists its Context in the fallback scan once it has waited past
// the grace period, and in the work a new epoch takes up regardless of age,
// without any wake hint reaching the Agent Service.
func TestQueuedInboxRunIsDurableWork(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRuntimeStateTestEnv(t)
	useAllActionableRuntimeAgent(t, env)
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_execution_contexts SET target_residency='suspended' WHERE context_key=$1`, env.contextKey); err != nil {
		t.Fatal(err)
	}
	waiting := func() []string {
		t.Helper()
		keys, err := env.service.ListWaitingContexts(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		return keys
	}
	if keys := waiting(); len(keys) != 0 {
		t.Fatalf("idle Context waits: %v", keys)
	}
	queueRuntimeInboxMessage(t, env, "durable-queued", "1", "queued", false)
	// The fallback scan only reports Runs that waited past its grace period.
	if keys := waiting(); len(keys) != 0 {
		t.Fatalf("fresh queued Run waits: %v", keys)
	}
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_local_runs SET created_at=clock_timestamp()-interval '31 seconds' WHERE context_key=$1 AND status='queued'`, env.contextKey); err != nil {
		t.Fatal(err)
	}
	if keys := waiting(); len(keys) != 1 || keys[0] != env.contextKey {
		t.Fatalf("waiting Contexts=%v, want the queued one", keys)
	}
	started, err := env.service.StartEpoch(t.Context(), "durable-queued-epoch")
	if err != nil || len(started.WaitingContextKeys) != 1 || started.WaitingContextKeys[0] != env.contextKey {
		t.Fatalf("queued Run was not taken up by a new epoch: %+v %v", started, err)
	}
}

// queueRuntimeRoutineMessage writes a hidden fired-Routine agent_runtime
// Message in the test Room and queues it as targeting the Agent.
func queueRuntimeRoutineMessage(t *testing.T, env runtimeStateTestEnv, messageID, sequence string) queuedRuntimeInboxInput {
	t.Helper()
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,fired_routine_id,fired_routine_instruction,human_waiting)
		VALUES($1,'tenant_acme',$2,'actor_acme_alice','wake','[{"type":"text","content":"wake"}]'::jsonb,'agent_runtime','routine-1','check in',false)`,
		messageID, testRuntimeInboxRoom); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `SELECT queue_agent_inbox_notification($1,$2,'tenant_acme',$3,$4::bigint,true)`,
		env.contextKey, "room:"+testRuntimeInboxRoom, messageID, sequence); err != nil {
		t.Fatalf("queue routine wake %s: %v", messageID, err)
	}
	return queuedRuntimeInbox(t, env.pool, env.contextKey, messageID)
}

func readRunClaimNotBefore(t *testing.T, env runtimeStateTestEnv, runID string) (*time.Time, float64) {
	t.Helper()
	var claimNotBefore *time.Time
	var delaySeconds *float64
	if err := env.pool.QueryRow(t.Context(), `
		SELECT claim_not_before,
		       CASE WHEN claim_not_before IS NOT NULL THEN EXTRACT(EPOCH FROM (claim_not_before - updated_at)) END
		FROM agent_local_runs
		WHERE run_id=$1`, runID).Scan(&claimNotBefore, &delaySeconds); err != nil {
		t.Fatalf("read claim_not_before for %s: %v", runID, err)
	}
	if delaySeconds == nil {
		return claimNotBefore, 0
	}
	return claimNotBefore, *delaySeconds
}

// Requeued background routine and proactive wakes take exponential
// claim_not_before backoff capped at 300 seconds, hide from claim/work-state/
// wake queries until due, become immediately discoverable once due, and remain
// cancelable while backed off.
func TestBackgroundWakeRequeueBackoffAndClaimability(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRuntimeStateTestEnv(t)
	useAllActionableRuntimeAgent(t, env)

	routine := queueRuntimeRoutineMessage(t, env, "backoff-routine", "1")
	expectedDelays := []float64{30, 60, 120, 240, 300}
	for index, expectedSeconds := range expectedDelays {
		attempt := index + 1
		if attempt > 1 {
			if _, err := env.pool.Exec(t.Context(), `
				UPDATE agent_local_runs
				SET claim_not_before=clock_timestamp()-interval '1 second'
				WHERE run_id=$1`, routine.RunID); err != nil {
				t.Fatal(err)
			}
		}
		claimed, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
			ClaimID:    fmt.Sprintf("backoff-routine-claim-%d", attempt),
			ContextKey: env.contextKey,
			Epoch:      env.epoch,
		})
		if err != nil || claimed.Run == nil || claimed.Run.RunID != routine.RunID || claimed.Run.AttemptCount != attempt {
			t.Fatalf("attempt %d claim=%+v err=%v", attempt, claimed, err)
		}
		if claimed.Run.ServesChat {
			t.Fatalf("pure routine attempt %d unexpectedly reported ServesChat=true", attempt)
		}
		if wantBackgroundOnly := attempt > 1; claimed.Run.BackgroundOnly != wantBackgroundOnly {
			t.Fatalf("pure routine attempt %d BackgroundOnly=%v, want %v", attempt, claimed.Run.BackgroundOnly, wantBackgroundOnly)
		}
		if notBefore, _ := readRunClaimNotBefore(t, env, routine.RunID); notBefore != nil {
			t.Fatalf("attempt %d claim did not clear claim_not_before: %v", attempt, *notBefore)
		}

		if err := env.service.RequeueLocalRun(t.Context(), agentruntimestate.RequeueLocalRunInput{
			ContextKey: env.contextKey, Epoch: env.epoch, RunID: routine.RunID,
		}); err != nil {
			t.Fatalf("attempt %d requeue: %v", attempt, err)
		}
		notBefore, delaySeconds := readRunClaimNotBefore(t, env, routine.RunID)
		if notBefore == nil || delaySeconds < expectedSeconds-5 || delaySeconds > expectedSeconds+5 {
			t.Fatalf("attempt %d claim_not_before=%v delay=%.2fs, want ~%.0fs", attempt, notBefore, delaySeconds, expectedSeconds)
		}

		if attempt == 1 {
			// Repeated requeue is idempotent and must not shift claim_not_before.
			if err := env.service.RequeueLocalRun(t.Context(), agentruntimestate.RequeueLocalRunInput{
				ContextKey: env.contextKey, Epoch: env.epoch, RunID: routine.RunID,
			}); err != nil {
				t.Fatalf("repeated requeue: %v", err)
			}
			againNotBefore, _ := readRunClaimNotBefore(t, env, routine.RunID)
			if againNotBefore == nil || !againNotBefore.Equal(*notBefore) {
				t.Fatalf("repeated requeue shifted claim_not_before from %v to %v", *notBefore, againNotBefore)
			}

			// While backed off, every claim/work-state/wake query treats the Run as not claimable.
			if blockedClaim, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
				ClaimID: "backoff-blocked-claim", ContextKey: env.contextKey, Epoch: env.epoch,
			}); err != nil || blockedClaim.Run != nil {
				t.Fatalf("backed-off Run was claimed: %+v err=%v", blockedClaim, err)
			}
			if preview, err := env.service.NextClaimableRun(t.Context(), env.contextKey); err != nil || preview != nil {
				t.Fatalf("backed-off NextClaimableRun=%+v err=%v, want nil", preview, err)
			}
			if hasClaimable, err := env.service.HasClaimableRun(t.Context(), env.contextKey); err != nil || hasClaimable {
				t.Fatalf("backed-off HasClaimableRun=%v err=%v, want false", hasClaimable, err)
			}
			if pending, err := env.service.ContextHasPendingWork(t.Context(), env.contextKey); err != nil || pending {
				t.Fatalf("backed-off ContextHasPendingWork=%v err=%v, want false", pending, err)
			}
			if waiting, err := env.service.ListWaitingContexts(t.Context()); err != nil || slices.Contains(waiting, env.contextKey) {
				t.Fatalf("backed-off ListWaitingContexts=%v err=%v, want omitted", waiting, err)
			}
			nextEpoch := "backoff-epoch-while-deferred"
			started, err := env.service.StartEpoch(t.Context(), nextEpoch)
			if err != nil || slices.Contains(started.WaitingContextKeys, env.contextKey) {
				t.Fatalf("backed-off StartEpoch=%+v err=%v, want Context omitted", started, err)
			}
			env.epoch = nextEpoch

			// Once claim_not_before expires, every query exposes the Run immediately
			// even while created_at is still recent.
			if _, err := env.pool.Exec(t.Context(), `
				UPDATE agent_local_runs
				SET created_at=clock_timestamp(), claim_not_before=clock_timestamp()-interval '1 second'
				WHERE run_id=$1`, routine.RunID); err != nil {
				t.Fatal(err)
			}
			if waiting, err := env.service.ListWaitingContexts(t.Context()); err != nil || !slices.Contains(waiting, env.contextKey) {
				t.Fatalf("due backed-off Run missing from ListWaitingContexts=%v err=%v", waiting, err)
			}
			if preview, err := env.service.NextClaimableRun(t.Context(), env.contextKey); err != nil || preview == nil || preview.RunID != routine.RunID {
				t.Fatalf("due backed-off NextClaimableRun=%+v err=%v, want %s", preview, err, routine.RunID)
			}
			if hasClaimable, err := env.service.HasClaimableRun(t.Context(), env.contextKey); err != nil || !hasClaimable {
				t.Fatalf("due backed-off HasClaimableRun=%v err=%v, want true", hasClaimable, err)
			}
			if pending, err := env.service.ContextHasPendingWork(t.Context(), env.contextKey); err != nil || !pending {
				t.Fatalf("due backed-off ContextHasPendingWork=%v err=%v, want true", pending, err)
			}
			dueEpoch := "backoff-epoch-when-due"
			startedDue, err := env.service.StartEpoch(t.Context(), dueEpoch)
			if err != nil || !slices.Contains(startedDue.WaitingContextKeys, env.contextKey) {
				t.Fatalf("due backed-off StartEpoch=%+v err=%v, want Context included", startedDue, err)
			}
			env.epoch = dueEpoch
		}
	}

	// Very large historical attempt counts clamp cleanly to 300s without float8 overflow.
	if _, err := env.pool.Exec(t.Context(), `
		UPDATE agent_local_runs
		SET claim_not_before=clock_timestamp()-interval '1 second'
		WHERE run_id=$1`, routine.RunID); err != nil {
		t.Fatal(err)
	}
	if claimed, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "backoff-routine-claim-overflow", ContextKey: env.contextKey, Epoch: env.epoch,
	}); err != nil || claimed.Run == nil {
		t.Fatalf("claim before overflow test: %+v err=%v", claimed, err)
	}
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_local_runs SET attempt_count=2000 WHERE run_id=$1`, routine.RunID); err != nil {
		t.Fatal(err)
	}
	if err := env.service.RequeueLocalRun(t.Context(), agentruntimestate.RequeueLocalRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, RunID: routine.RunID,
	}); err != nil {
		t.Fatalf("requeue with huge attempt_count failed: %v", err)
	}
	notBeforeHuge, delayHuge := readRunClaimNotBefore(t, env, routine.RunID)
	if notBeforeHuge == nil || delayHuge < 295 || delayHuge > 305 {
		t.Fatalf("huge attempt_count claim_not_before=%v delay=%.2fs, want ~300s", notBeforeHuge, delayHuge)
	}

	// Canceling a backed-off queued Run succeeds immediately.
	canceled, err := env.service.CancelLocalRun(t.Context(), agentruntimestate.CancelLocalRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, RunID: routine.RunID,
	})
	if err != nil || canceled.Status != "canceled" {
		t.Fatalf("cancel backed-off Run=%+v err=%v, want canceled", canceled, err)
	}

	// Proactive wakes take the same backoff when requeued.
	proactive := queueRuntimeWakeMessage(t, env, "backoff-proactive", "2", false)
	if claimed, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "backoff-proactive-claim-1", ContextKey: env.contextKey, Epoch: env.epoch,
	}); err != nil || claimed.Run == nil || claimed.Run.RunID != proactive.RunID {
		t.Fatalf("claim proactive Run=%+v err=%v", claimed, err)
	}
	if err := env.service.RequeueLocalRun(t.Context(), agentruntimestate.RequeueLocalRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, RunID: proactive.RunID,
	}); err != nil {
		t.Fatalf("requeue proactive Run: %v", err)
	}
	proactiveNotBefore, proactiveDelay := readRunClaimNotBefore(t, env, proactive.RunID)
	if proactiveNotBefore == nil || proactiveDelay < 25 || proactiveDelay > 35 {
		t.Fatalf("proactive claim_not_before=%v delay=%.2fs, want ~30s", proactiveNotBefore, proactiveDelay)
	}
	if blocked, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "backoff-proactive-blocked", ContextKey: env.contextKey, Epoch: env.epoch,
	}); err != nil || blocked.Run != nil {
		t.Fatalf("backed-off proactive Run was claimed: %+v err=%v", blocked, err)
	}
}

// While a background wake is backed off, new non-chat messages start fresh Runs
// instead of coalescing into it, human chats claim immediately and keep pending
// work true while running or steering, and a Routine Run that received an
// applied human chat steer requeues without backoff and reports ServesChat on
// reclaim even when the native Runtime Session is not fresh.
func TestBackgroundWakeChatBypassCoalescingAndSteerPromotion(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRuntimeStateTestEnv(t)
	useAllActionableRuntimeAgent(t, env)

	backedOff := queueRuntimeRoutineMessage(t, env, "bypass-routine-1", "1")
	if claimed, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "bypass-routine-claim-1", ContextKey: env.contextKey, Epoch: env.epoch,
	}); err != nil || claimed.Run == nil || claimed.Run.RunID != backedOff.RunID {
		t.Fatalf("claim backedOff routine=%+v err=%v", claimed, err)
	}
	if err := env.service.RequeueLocalRun(t.Context(), agentruntimestate.RequeueLocalRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, RunID: backedOff.RunID,
	}); err != nil {
		t.Fatalf("requeue backedOff routine: %v", err)
	}

	// A new non-chat inbox message must not coalesce into the attempted/backed-off Run.
	freshAmbient := queueRuntimeInboxMessage(t, env, "bypass-ambient", "2", "ambient talk", false)
	if freshAmbient.RunID == "" || freshAmbient.RunID == backedOff.RunID {
		t.Fatalf("non-chat message coalesced into backed-off Run: fresh=%+v backedOff=%+v", freshAmbient, backedOff)
	}
	freshRun, err := env.service.GetLocalRun(t.Context(), env.contextKey, freshAmbient.RunID)
	if err != nil || freshRun.AttemptCount != 0 {
		t.Fatalf("fresh non-chat Run=%+v err=%v, want attempt_count=0", freshRun, err)
	}
	if freshNotBefore, _ := readRunClaimNotBefore(t, env, freshAmbient.RunID); freshNotBefore != nil {
		t.Fatalf("fresh non-chat Run inherited claim_not_before=%v", *freshNotBefore)
	}
	if _, err := env.service.CancelLocalRun(t.Context(), agentruntimestate.CancelLocalRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, RunID: freshAmbient.RunID,
	}); err != nil {
		t.Fatal(err)
	}

	// Another routine wake also starts a fresh unattempted Run instead of coalescing.
	freshRoutine := queueRuntimeRoutineMessage(t, env, "bypass-routine-2", "3")
	if freshRoutine.RunID == "" || freshRoutine.RunID == backedOff.RunID {
		t.Fatalf("new routine coalesced into backed-off Run: fresh=%+v backedOff=%+v", freshRoutine, backedOff)
	}
	if _, err := env.service.CancelLocalRun(t.Context(), agentruntimestate.CancelLocalRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, RunID: freshRoutine.RunID,
	}); err != nil {
		t.Fatal(err)
	}

	// While only backedOff remains, a new human chat gets its own Run, claims
	// immediately, and keeps ContextHasPendingWork true while running and steering.
	chat := queueRuntimeInboxMessage(t, env, "bypass-human-chat", "4", "please check now", true)
	if chat.RunID == "" || chat.RunID == backedOff.RunID {
		t.Fatalf("human chat joined backed-off Run: chat=%+v backedOff=%+v", chat, backedOff)
	}
	if chatNotBefore, _ := readRunClaimNotBefore(t, env, chat.RunID); chatNotBefore != nil {
		t.Fatalf("human chat Run got claim_not_before=%v", *chatNotBefore)
	}
	claimedChat, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "bypass-chat-claim", ContextKey: env.contextKey, Epoch: env.epoch,
	})
	if err != nil || claimedChat.Run == nil || claimedChat.Run.RunID != chat.RunID {
		t.Fatalf("human chat did not claim immediately: %+v err=%v", claimedChat, err)
	}
	if claimedChat.Run.ServesChat {
		t.Fatalf("first claim of chat unexpectedly set ServesChat=true")
	}
	if pending, err := env.service.ContextHasPendingWork(t.Context(), env.contextKey); err != nil || !pending {
		t.Fatalf("running chat ContextHasPendingWork=%v err=%v, want true", pending, err)
	}
	steerWhileRunning := queueRuntimeInboxMessage(t, env, "bypass-chat-steer", "5", "follow up", true)
	if steerWhileRunning.Status != "steering" || steerWhileRunning.SteerGroupID == "" {
		t.Fatalf("expected steering input while chat running: %+v", steerWhileRunning)
	}
	// Finish chat (preserving a persisted Runtime Session so the session is NOT fresh),
	// and verify the unsettled steering input still keeps ContextHasPendingWork true.
	configRev := activeRuntimeConfigurationRevision(t, env.pool)
	if _, err := env.service.FinishLocalRun(t.Context(), agentruntimestate.FinishLocalRunInput{
		ContextKey: env.contextKey,
		Epoch:      env.epoch,
		RunID:      chat.RunID,
		Terminal:   json.RawMessage(`{"type":"succeeded"}`),
		Session: &agentruntimestate.RuntimeSessionCheckpoint{
			ExpectedRevision:      0,
			ProviderKind:          "codex",
			SchemaVersion:         1,
			Session:               json.RawMessage(`{"threadId":"thread-existing"}`),
			ThreadID:              "thread-existing",
			ConfigurationRevision: configRev,
		},
	}); err != nil {
		t.Fatalf("finish chat with session: %v", err)
	}
	if pending, err := env.service.ContextHasPendingWork(t.Context(), env.contextKey); err != nil || !pending {
		t.Fatalf("steering input ContextHasPendingWork=%v err=%v, want true", pending, err)
	}
	enqueuedSteer, err := env.service.EnqueueSteer(t.Context(), agentruntimestate.EnqueueSteerInput{
		ContextKey: env.contextKey, Epoch: env.epoch, GroupID: steerWhileRunning.SteerGroupID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.service.CancelLocalRun(t.Context(), agentruntimestate.CancelLocalRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, RunID: enqueuedSteer.RunID,
	}); err != nil {
		t.Fatal(err)
	}

	// A Routine Run that receives an applied human chat steer requeues without
	// backoff, claims immediately, and reports ServesChat=true on reclaim even
	// though the persisted Runtime Session is not fresh.
	promoted := queueRuntimeRoutineMessage(t, env, "bypass-promoted-routine", "6")
	claimedPromoted, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "bypass-promoted-claim-1", ContextKey: env.contextKey, Epoch: env.epoch,
	})
	if err != nil || claimedPromoted.Run == nil || claimedPromoted.Run.RunID != promoted.RunID {
		t.Fatalf("claim promoted routine=%+v err=%v", claimedPromoted, err)
	}
	chatSteer := queueRuntimeInboxMessage(t, env, "bypass-promoted-chat-steer", "7", "jump in", true)
	if chatSteer.Status != "steering" || chatSteer.SteerGroupID == "" {
		t.Fatalf("expected chat steer into running routine: %+v", chatSteer)
	}
	if err := env.service.AssignSteerRun(t.Context(), agentruntimestate.AssignSteerRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, GroupID: chatSteer.SteerGroupID, RunID: promoted.RunID,
	}); err != nil {
		t.Fatalf("assign chat steer: %v", err)
	}
	if err := env.service.CompleteSteer(t.Context(), agentruntimestate.CompleteSteerInput{
		ContextKey: env.contextKey, Epoch: env.epoch, GroupID: chatSteer.SteerGroupID, RunID: promoted.RunID, Outcome: "applied",
	}); err != nil {
		t.Fatalf("complete chat steer: %v", err)
	}
	if err := env.service.RequeueLocalRun(t.Context(), agentruntimestate.RequeueLocalRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, RunID: promoted.RunID,
	}); err != nil {
		t.Fatalf("requeue promoted routine: %v", err)
	}
	if promotedNotBefore, _ := readRunClaimNotBefore(t, env, promoted.RunID); promotedNotBefore != nil {
		t.Fatalf("routine with applied chat steer got claim_not_before=%v, want nil", *promotedNotBefore)
	}
	reclaimedPromoted, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "bypass-promoted-claim-2", ContextKey: env.contextKey, Epoch: env.epoch,
	})
	if err != nil || reclaimedPromoted.Run == nil || reclaimedPromoted.Run.RunID != promoted.RunID || reclaimedPromoted.Run.AttemptCount != 2 {
		t.Fatalf("reclaim promoted routine=%+v err=%v", reclaimedPromoted, err)
	}
	if !reclaimedPromoted.Run.ServesChat {
		t.Fatalf("reclaimed routine with applied chat steer did not report ServesChat=true: %+v", reclaimedPromoted.Run)
	}
	if reclaimedPromoted.Run.BackgroundOnly {
		t.Fatalf("reclaimed routine with applied chat steer reported BackgroundOnly=true: %+v", reclaimedPromoted.Run)
	}
	if len(reclaimedPromoted.Run.Inputs) != 1 {
		t.Fatalf("non-fresh session reclaim unexpectedly replayed steer inputs: %+v", reclaimedPromoted.Run.Inputs)
	}
}

// Requeue backoff derives background eligibility from the Run's actual inputs
// and cancellation flag rather than the mutable visibility_kind column:
// unapplied chat steers and NULL visibility_kind still back off, while a
// cancellation-requested Run stays immediately claimable so it can settle.
func TestBackgroundWakeBackoffEdgeCases(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRuntimeStateTestEnv(t)
	useAllActionableRuntimeAgent(t, env)

	// 1. An unapplied chat steer (AssignSteerRun promoted visibility_kind, then
	// EnqueueSteer moved the chat to a new Run) must not disable backoff.
	unappliedRoutine := queueRuntimeRoutineMessage(t, env, "edge-unapplied-routine", "1")
	if claimed, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "edge-unapplied-claim-1", ContextKey: env.contextKey, Epoch: env.epoch,
	}); err != nil || claimed.Run == nil || claimed.Run.RunID != unappliedRoutine.RunID {
		t.Fatalf("claim unappliedRoutine=%+v err=%v", claimed, err)
	}
	chatSteer := queueRuntimeInboxMessage(t, env, "edge-unapplied-chat", "2", "never applied", true)
	if chatSteer.Status != "steering" || chatSteer.SteerGroupID == "" {
		t.Fatalf("expected steering chat input: %+v", chatSteer)
	}
	if err := env.service.AssignSteerRun(t.Context(), agentruntimestate.AssignSteerRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, GroupID: chatSteer.SteerGroupID, RunID: unappliedRoutine.RunID,
	}); err != nil {
		t.Fatalf("assign chat steer: %v", err)
	}
	var promotedVisibility string
	if err := env.pool.QueryRow(t.Context(), `SELECT coalesce(visibility_kind,'') FROM agent_local_runs WHERE run_id=$1`, unappliedRoutine.RunID).Scan(&promotedVisibility); err != nil {
		t.Fatal(err)
	}
	if promotedVisibility == "background_routine" || promotedVisibility == "background_proactive" {
		t.Fatalf("expected AssignSteerRun to promote visibility_kind off background, got %q", promotedVisibility)
	}
	movedChat, err := env.service.EnqueueSteer(t.Context(), agentruntimestate.EnqueueSteerInput{
		ContextKey: env.contextKey, Epoch: env.epoch, GroupID: chatSteer.SteerGroupID,
	})
	if err != nil {
		t.Fatalf("enqueue unapplied chat steer: %v", err)
	}
	if _, err := env.service.CancelLocalRun(t.Context(), agentruntimestate.CancelLocalRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, RunID: movedChat.RunID,
	}); err != nil {
		t.Fatal(err)
	}
	if err := env.service.RequeueLocalRun(t.Context(), agentruntimestate.RequeueLocalRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, RunID: unappliedRoutine.RunID,
	}); err != nil {
		t.Fatalf("requeue routine after unapplied chat steer: %v", err)
	}
	notBeforeUnapplied, delayUnapplied := readRunClaimNotBefore(t, env, unappliedRoutine.RunID)
	if notBeforeUnapplied == nil || delayUnapplied < 25 || delayUnapplied > 35 {
		t.Fatalf("routine after unapplied chat steer claim_not_before=%v delay=%.2fs, want ~30s", notBeforeUnapplied, delayUnapplied)
	}
	if _, err := env.pool.Exec(t.Context(), `
		UPDATE agent_local_runs
		SET claim_not_before=clock_timestamp()-interval '1 second'
		WHERE run_id=$1`, unappliedRoutine.RunID); err != nil {
		t.Fatal(err)
	}
	reclaimedUnapplied, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "edge-unapplied-claim-2", ContextKey: env.contextKey, Epoch: env.epoch,
	})
	if err != nil || reclaimedUnapplied.Run == nil || reclaimedUnapplied.Run.RunID != unappliedRoutine.RunID || reclaimedUnapplied.Run.AttemptCount != 2 {
		t.Fatalf("reclaim unappliedRoutine=%+v err=%v", reclaimedUnapplied, err)
	}
	if reclaimedUnapplied.Run.ServesChat || !reclaimedUnapplied.Run.BackgroundOnly {
		t.Fatalf("reclaimed routine after unapplied chat steer ServesChat=%v BackgroundOnly=%v, want false/true", reclaimedUnapplied.Run.ServesChat, reclaimedUnapplied.Run.BackgroundOnly)
	}
	if _, err := env.service.FinishLocalRun(t.Context(), agentruntimestate.FinishLocalRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, RunID: unappliedRoutine.RunID,
		Terminal: json.RawMessage(`{"type":"canceled"}`),
	}); err != nil {
		t.Fatal(err)
	}

	// 2. A Routine Run whose visibility_kind is NULL still takes backoff on requeue.
	nullVisRoutine := queueRuntimeRoutineMessage(t, env, "edge-null-vis-routine", "3")
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_local_runs SET visibility_kind=NULL WHERE run_id=$1`, nullVisRoutine.RunID); err != nil {
		t.Fatal(err)
	}
	if claimed, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "edge-null-vis-claim-1", ContextKey: env.contextKey, Epoch: env.epoch,
	}); err != nil || claimed.Run == nil || claimed.Run.RunID != nullVisRoutine.RunID {
		t.Fatalf("claim nullVisRoutine=%+v err=%v", claimed, err)
	}
	if err := env.service.RequeueLocalRun(t.Context(), agentruntimestate.RequeueLocalRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, RunID: nullVisRoutine.RunID,
	}); err != nil {
		t.Fatalf("requeue nullVisRoutine: %v", err)
	}
	notBeforeNullVis, delayNullVis := readRunClaimNotBefore(t, env, nullVisRoutine.RunID)
	if notBeforeNullVis == nil || delayNullVis < 25 || delayNullVis > 35 {
		t.Fatalf("NULL visibility_kind routine claim_not_before=%v delay=%.2fs, want ~30s", notBeforeNullVis, delayNullVis)
	}
	if _, err := env.service.CancelLocalRun(t.Context(), agentruntimestate.CancelLocalRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, RunID: nullVisRoutine.RunID,
	}); err != nil {
		t.Fatal(err)
	}

	// 3. A cancellation-requested running Routine requeues with claim_not_before=NULL
	// so it can be claimed immediately and settled as canceled.
	cancelingRoutine := queueRuntimeRoutineMessage(t, env, "edge-canceling-routine", "4")
	if claimed, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "edge-canceling-claim-1", ContextKey: env.contextKey, Epoch: env.epoch,
	}); err != nil || claimed.Run == nil || claimed.Run.RunID != cancelingRoutine.RunID {
		t.Fatalf("claim cancelingRoutine=%+v err=%v", claimed, err)
	}
	cancelResult, err := env.service.CancelLocalRun(t.Context(), agentruntimestate.CancelLocalRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, RunID: cancelingRoutine.RunID,
	})
	if err != nil || cancelResult.Status != "cancel_requested" {
		t.Fatalf("cancel running routine=%+v err=%v, want cancel_requested", cancelResult, err)
	}
	if err := env.service.RequeueLocalRun(t.Context(), agentruntimestate.RequeueLocalRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, RunID: cancelingRoutine.RunID,
	}); err != nil {
		t.Fatalf("requeue cancelingRoutine: %v", err)
	}
	if notBeforeCanceled, _ := readRunClaimNotBefore(t, env, cancelingRoutine.RunID); notBeforeCanceled != nil {
		t.Fatalf("cancellation-requested routine got claim_not_before=%v, want nil", *notBeforeCanceled)
	}
	reclaimedCanceled, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "edge-canceling-claim-2", ContextKey: env.contextKey, Epoch: env.epoch,
	})
	if err != nil || reclaimedCanceled.Run == nil || reclaimedCanceled.Run.RunID != cancelingRoutine.RunID ||
		reclaimedCanceled.Run.AttemptCount != 2 || !reclaimedCanceled.Run.CancellationRequested || reclaimedCanceled.Run.ServesChat || !reclaimedCanceled.Run.BackgroundOnly {
		t.Fatalf("reclaim cancelingRoutine=%+v err=%v", reclaimedCanceled, err)
	}
	if _, err := env.service.FinishLocalRun(t.Context(), agentruntimestate.FinishLocalRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, RunID: cancelingRoutine.RunID,
		Terminal: json.RawMessage(`{"type":"canceled"}`),
	}); err != nil {
		t.Fatal(err)
	}

	// 4. A Routine Run with an applied non-chat agent_message steer requeues
	// without backoff and reports ServesChat=false, BackgroundOnly=false on
	// non-fresh reclaim.
	configRev := activeRuntimeConfigurationRevision(t, env.pool)
	if _, err := env.service.CheckpointRuntimeSession(t.Context(), agentruntimestate.CheckpointSessionInput{
		ContextKey: env.contextKey,
		Epoch:      env.epoch,
		Checkpoint: agentruntimestate.RuntimeSessionCheckpoint{
			ExpectedRevision:      0,
			ProviderKind:          "codex",
			SchemaVersion:         1,
			Session:               json.RawMessage(`{"threadId":"thread-agent-steer"}`),
			ThreadID:              "thread-agent-steer",
			ConfigurationRevision: configRev,
		},
	}); err != nil {
		t.Fatalf("checkpoint non-fresh session: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO actors(id,tenant_id,kind,display_name,handle)
		VALUES('actor_acme_peer_agent','tenant_acme','agent','Peer Agent','peer-agent')
		ON CONFLICT DO NOTHING`); err != nil {
		t.Fatal(err)
	}
	agentSteeredRoutine := queueRuntimeRoutineMessage(t, env, "edge-agent-steered-routine", "5")
	if claimed, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "edge-agent-steered-claim-1", ContextKey: env.contextKey, Epoch: env.epoch,
	}); err != nil || claimed.Run == nil || claimed.Run.RunID != agentSteeredRoutine.RunID {
		t.Fatalf("claim agentSteeredRoutine=%+v err=%v", claimed, err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments)
		VALUES('edge-agent-steer-msg','tenant_acme',$1,'actor_acme_peer_agent','peer update','[{"type":"text","content":"peer update"}]'::jsonb)`,
		testRuntimeInboxRoom); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `SELECT queue_agent_inbox_notification($1,$2,'tenant_acme','edge-agent-steer-msg',6,true)`,
		env.contextKey, "room:"+testRuntimeInboxRoom); err != nil {
		t.Fatalf("queue agent_message steer: %v", err)
	}
	agentSteer := queuedRuntimeInbox(t, env.pool, env.contextKey, "edge-agent-steer-msg")
	if agentSteer.Status != "steering" || agentSteer.SteerGroupID == "" {
		t.Fatalf("expected steering agent_message input: %+v", agentSteer)
	}
	if err := env.service.AssignSteerRun(t.Context(), agentruntimestate.AssignSteerRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, GroupID: agentSteer.SteerGroupID, RunID: agentSteeredRoutine.RunID,
	}); err != nil {
		t.Fatalf("assign agent_message steer: %v", err)
	}
	if err := env.service.CompleteSteer(t.Context(), agentruntimestate.CompleteSteerInput{
		ContextKey: env.contextKey, Epoch: env.epoch, GroupID: agentSteer.SteerGroupID, RunID: agentSteeredRoutine.RunID, Outcome: "applied",
	}); err != nil {
		t.Fatalf("complete agent_message steer: %v", err)
	}
	if err := env.service.RequeueLocalRun(t.Context(), agentruntimestate.RequeueLocalRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, RunID: agentSteeredRoutine.RunID,
	}); err != nil {
		t.Fatalf("requeue agentSteeredRoutine: %v", err)
	}
	if notBeforeAgentSteered, _ := readRunClaimNotBefore(t, env, agentSteeredRoutine.RunID); notBeforeAgentSteered != nil {
		t.Fatalf("routine with applied agent_message steer got claim_not_before=%v, want nil", *notBeforeAgentSteered)
	}
	reclaimedAgentSteered, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "edge-agent-steered-claim-2", ContextKey: env.contextKey, Epoch: env.epoch,
	})
	if err != nil || reclaimedAgentSteered.Run == nil || reclaimedAgentSteered.Run.RunID != agentSteeredRoutine.RunID ||
		reclaimedAgentSteered.Run.AttemptCount != 2 || reclaimedAgentSteered.Run.ServesChat || reclaimedAgentSteered.Run.BackgroundOnly {
		t.Fatalf("reclaim agentSteeredRoutine=%+v err=%v, want ServesChat=false and BackgroundOnly=false", reclaimedAgentSteered, err)
	}
	if len(reclaimedAgentSteered.Run.Inputs) != 1 {
		t.Fatalf("non-fresh session reclaim unexpectedly replayed steer inputs: %+v", reclaimedAgentSteered.Run.Inputs)
	}
}
