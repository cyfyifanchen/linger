package integration_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

// A write that needs confirmation is stored exactly instead of run when the
// Agent executes it, runs once after approval even when decided twice at once,
// ends unknown when its run stopped midway, and the Agent is told how it ended
// in every case.
func TestConnectorConfirmationRunsStoredCallOnceAfterApproval(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newTaskWorkerEnv(t)
	roomID := createPrivateRoom(t, env, alice, "Connector confirmation", "connector-confirmation")
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add Agent: %d %s", code, body)
	}
	issued, err := agentcredential.New(env.pool).IssueManaged(t.Context(), acmeOfficialAgentManagementID, "Connector confirmation")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
 INSERT INTO external_connections(id,account_id,provider,upstream_connection_id,status,identity_label,toolkit_slug) VALUES('connection_confirm_gmail','account_alice','gmail','upstream_confirm_gmail','active','alice@example.test','gmail');
 INSERT INTO external_connection_agent_grants(id,connection_id,tenant_id,agent_actor_id,represented_human_actor_id,status) VALUES('grant_confirm_gmail','connection_confirm_gmail','tenant_acme','actor_acme_official','actor_acme_alice','active')`); err != nil {
		t.Fatal(err)
	}
	provider := &confirmationToolProvider{draftBody: "Draft body"}
	service := agentconnectedapps.New(env.pool, agentauth.New(env.pool), newFakeComposio(t).externalSources(t, env.pool, nil), provider)
	cards := typedcard.New(env.pool)
	cards.RegisterDecisionExecutor(typedcard.DecisionKindConnectorWrite, typedcard.DecisionExecutor{
		Run: func(ctx context.Context, decision typedcard.ClaimedDecision) (typedcard.DecisionResult, error) {
			var request typedcard.ConnectorWriteRequest
			if err := json.Unmarshal(decision.Request, &request); err != nil {
				return typedcard.DecisionResult{}, err
			}
			status, outcome, data := service.ExecuteConfirmed(ctx, decision.ID, decision.TenantID, decision.RequestedByActorID, request.ConnectionID, request.Action)
			return typedcard.DecisionResult{Status: status, Outcome: outcome, Data: data}, nil
		},
	})
	ctx := agentauth.WithTarget(t.Context(), "room", roomID)
	send := agentconnectedapps.ExecuteInput{
		ConnectionID: "connection_confirm_gmail", ToolSlug: "GMAIL_SEND_EMAIL", ToolVersion: "20261015_00",
		Arguments: map[string]any{"recipient_email": "bob@example.test", "subject": "Plan", "body": "<p>Hello</p>", "is_html": true},
	}
	submit := func(input agentconnectedapps.ExecuteInput, key string) typedcard.CreateResult {
		t.Helper()
		held, err := service.Execute(ctx, issued.AccessToken, input)
		if err != nil || held.Confirmation == nil {
			t.Fatalf("execute %s: result=%+v err=%v", input.ToolSlug, held, err)
		}
		prepared := *held.Confirmation
		hash := sha256.Sum256([]byte(roomID + prepared.Digest))
		result, err := cards.CreateDecision(t.Context(), roomID, acmeOfficialAgentManagementID, key, hash[:], typedcard.DecisionCommand{
			DeciderActorID: "actor_acme_alice",
			ConnectorWrite: &typedcard.ConnectorWriteDecision{
				Request: typedcard.ConnectorWriteRequest{ConnectionID: prepared.Connection.ID, ActionDigest: prepared.Digest, Action: prepared.Action},
				View:    prepared.Card,
			},
		})
		if err != nil {
			t.Fatalf("create %s: %v", input.ToolSlug, err)
		}
		return result
	}
	cardVersion := func(result typedcard.CreateResult) int64 {
		t.Helper()
		var version int64
		if err := env.pool.QueryRow(t.Context(), `SELECT version FROM message_cards WHERE message_id=$1`, result.MessageID).Scan(&version); err != nil {
			t.Fatal(err)
		}
		return version
	}
	decideWith := func(result typedcard.CreateResult, decision, comment string) error {
		_, err := cards.DecideDecision(t.Context(), "account_alice", result.DecisionID,
			typedcard.DecisionAnswerCommand{ExpectedVersion: cardVersion(result), Decision: decision, Comment: comment})
		return err
	}
	decide := func(result typedcard.CreateResult, decision, comment string) {
		t.Helper()
		if err := decideWith(result, decision, comment); err != nil {
			t.Fatalf("decide %s: %v", decision, err)
		}
	}
	// run runs what the decision.run job runs.
	run := func(id string) typedcard.DecisionNotice {
		t.Helper()
		notice, err := cards.RunDecision(t.Context(), id)
		if err != nil {
			t.Fatal(err)
		}
		return notice
	}
	status := func(id string) string {
		var value string
		if err := env.pool.QueryRow(t.Context(), `SELECT status FROM decisions WHERE id=$1`, id).Scan(&value); err != nil {
			t.Fatal(err)
		}
		return value
	}
	notices := func() []string {
		rows, err := env.pool.Query(t.Context(), `SELECT body FROM messages WHERE room_id=$1 AND message_kind='agent_runtime' ORDER BY created_at`, roomID)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		var bodies []string
		for rows.Next() {
			var body string
			if err := rows.Scan(&body); err != nil {
				t.Fatal(err)
			}
			bodies = append(bodies, body)
		}
		return bodies
	}

	first := submit(send, "operation-1")
	if provider.sends != 0 {
		t.Fatalf("submitting ran the call %d times", provider.sends)
	}
	// An identical call reuses the pending card; a retried operation replays it.
	if again := submit(send, "operation-2"); again.DecisionID != first.DecisionID {
		t.Fatalf("identical call opened a second card: %s vs %s", again.DecisionID, first.DecisionID)
	}
	if replay := submit(send, "operation-1"); replay.MessageID != first.MessageID || replay.DecisionID != first.DecisionID {
		t.Fatalf("replayed operation opened a second card")
	}
	var title, format string
	if err := env.pool.QueryRow(t.Context(), `SELECT view->>'title', view->'message'->>'format' FROM decisions WHERE id=$1`, first.DecisionID).Scan(&title, &format); err != nil {
		t.Fatal(err)
	}
	if title != "Send an email to bob@example.test" || format != "html" {
		t.Fatalf("card title=%q format=%q", title, format)
	}

	// Two concurrent decisions on one card version: one is recorded, the
	// other conflicts, and the call runs once.
	errs := make(chan error, 2)
	for range 2 {
		go func() { errs <- decideWith(first, "approve", "") }()
	}
	var conflicts int
	for range 2 {
		if err := <-errs; errors.Is(err, typedcard.ErrConflict) {
			conflicts++
		} else if err != nil {
			t.Fatal(err)
		}
	}
	if conflicts != 1 {
		t.Fatalf("concurrent decisions: %d conflicts, want 1", conflicts)
	}
	if bodies := notices(); len(bodies) != 0 {
		t.Fatalf("approval told the Agent before the call ran: %v", bodies)
	}
	if notice := run(first.DecisionID); provider.sends != 1 || !strings.Contains(notice.Text, "TeamHub ran it") || status(first.DecisionID) != "succeeded" {
		t.Fatalf("approved call sends=%d status=%s notice=%q", provider.sends, status(first.DecisionID), notice.Text)
	}
	if bodies := notices(); len(bodies) != 1 || !strings.Contains(bodies[0], "TeamHub ran it") {
		t.Fatalf("Agent notices %v", bodies)
	}
	// A retried run job repeats at most the notice, never the call.
	if run(first.DecisionID); provider.sends != 1 || status(first.DecisionID) != "succeeded" {
		t.Fatalf("retried run sends=%d status=%s", provider.sends, status(first.DecisionID))
	}

	// A denial carries the reason to the Agent and never runs the call.
	send.Arguments["subject"] = "Second plan"
	denied := submit(send, "operation-3")
	decide(denied, "deny", "Wrong recipient")
	run(denied.DecisionID)
	if bodies := notices(); provider.sends != 1 || !strings.Contains(bodies[len(bodies)-1], "Reason: Wrong recipient") {
		t.Fatalf("denied call sends=%d notices=%v", provider.sends, bodies)
	}

	// An undecided card expires without running and can no longer be approved.
	send.Arguments["subject"] = "Third plan"
	stale := submit(send, "operation-4")
	if _, err := env.pool.Exec(t.Context(), `UPDATE decisions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`, stale.DecisionID); err != nil {
		t.Fatal(err)
	}
	if err := decideWith(stale, "approve", ""); !errors.Is(err, typedcard.ErrConflict) {
		t.Fatalf("approving an expired card: %v", err)
	}
	if expired, _, err := cards.ExpireDecision(t.Context(), stale.DecisionID); err != nil || !expired {
		t.Fatalf("expire=%t err=%v", expired, err)
	}
	bodies := notices()
	if !strings.Contains(bodies[len(bodies)-1], "before the card expired") {
		t.Fatalf("expiry notices=%v", bodies)
	}
	// A retried expiry job finds the card already handed off and tells nobody again.
	if expired, _, err := cards.ExpireDecision(t.Context(), stale.DecisionID); err != nil || expired {
		t.Fatalf("retried expire=%t err=%v", expired, err)
	}
	if again := notices(); len(again) != len(bodies) {
		t.Fatalf("a retried expiry notified again: %v", again)
	}

	// A run that stopped midway ends unknown and is not run again: a connector
	// write may already have reached the provider.
	send.Arguments["subject"] = "Fourth plan"
	crashed := submit(send, "operation-5")
	decide(crashed, "approve", "")
	if _, err := env.pool.Exec(t.Context(), `UPDATE decisions SET status='executing' WHERE id=$1`, crashed.DecisionID); err != nil {
		t.Fatal(err)
	}
	if run(crashed.DecisionID); status(crashed.DecisionID) != "unknown" || provider.sends != 1 {
		t.Fatalf("interrupted run status=%s sends=%d", status(crashed.DecisionID), provider.sends)
	}

	// A draft send shows the draft TeamHub read and refuses a changed draft.
	draft := submit(agentconnectedapps.ExecuteInput{
		ConnectionID: "connection_confirm_gmail", ToolSlug: "GMAIL_SEND_DRAFT", ToolVersion: "20261015_00",
		Arguments: map[string]any{"draft_id": "draft-1"},
	}, "operation-6")
	var body string
	if err := env.pool.QueryRow(t.Context(), `SELECT view->'message'->>'body' FROM decisions WHERE id=$1`, draft.DecisionID).Scan(&body); err != nil {
		t.Fatal(err)
	}
	if body != "Draft body" {
		t.Fatalf("draft card body %q", body)
	}
	decide(draft, "approve", "")
	provider.draftBody = "Edited after the card"
	run(draft.DecisionID)
	if bodies := notices(); provider.sends != 1 || status(draft.DecisionID) != "failed" || !strings.Contains(bodies[len(bodies)-1], "draft changed") {
		t.Fatalf("changed draft sends=%d status=%s notices=%v", provider.sends, status(draft.DecisionID), bodies)
	}
	// A canvas edit must invalidate an unchanged remote draft, including after restart.
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status) VALUES('document_mail_guard','tenant_acme','Mail','blocknote','actor_acme_alice','human','actor_acme_alice','human','active')`); err != nil {
		t.Fatal(err)
	}
	source := &confirmationCanvasSource{digest: "sha256:" + strings.Repeat("a", 64)}
	service.SetCanvasReader(source)
	built := agentconnectedapps.CanvasDraft{Raw: "raw-draft", DocumentID: "document_mail_guard", SourceDigest: source.digest}
	if _, err := service.SaveGmailCanvasDraft(ctx, issued.AccessToken, "connection_confirm_gmail", "draft-1", built); err != nil {
		t.Fatal(err)
	}
	provider.draftBody = "Draft body"
	draftInput := agentconnectedapps.ExecuteInput{ConnectionID: "connection_confirm_gmail", ToolSlug: "GMAIL_SEND_DRAFT", ToolVersion: "20261015_00", Arguments: map[string]any{"draft_id": "draft-1"}}
	canvasStale := submit(draftInput, "canvas-stale")
	source.digest = "sha256:" + strings.Repeat("b", 64)
	service = agentconnectedapps.New(env.pool, agentauth.New(env.pool), newFakeComposio(t).externalSources(t, env.pool, nil), provider)
	service.SetCanvasReader(source)
	decide(canvasStale, "approve", "")
	run(canvasStale.DecisionID)
	if status(canvasStale.DecisionID) != "failed" || provider.sends != 1 {
		t.Fatalf("stale canvas was sent: status=%s sends=%d", status(canvasStale.DecisionID), provider.sends)
	}
	if _, err := service.Execute(ctx, issued.AccessToken, draftInput); err == nil {
		t.Fatal("stale canvas accepted a new confirmation")
	}
	built.SourceDigest = source.digest
	if _, err := service.SaveGmailCanvasDraft(ctx, issued.AccessToken, "connection_confirm_gmail", "draft-1", built); err != nil {
		t.Fatal(err)
	}
	fresh := submit(draftInput, "canvas-fresh")
	decide(fresh, "approve", "")
	run(fresh.DecisionID)
	if status(fresh.DecisionID) != "succeeded" || provider.sends != 2 {
		t.Fatalf("updated canvas was not sent: status=%s sends=%d", status(fresh.DecisionID), provider.sends)
	}
	// The confirmed send is recorded on the canvas, so its chat card cannot
	// send the same email again.
	if countRows(t, env, `SELECT count(*) FROM mail_canvas_deliveries WHERE document_id='document_mail_guard' AND status='sent' AND connection_id='connection_confirm_gmail'`) != 1 {
		t.Fatal("the Agent's canvas send was not recorded")
	}

	// Draft saves of one connection take turns through a lease that holds
	// no database connection during the upload.
	exec := func(query string, arguments ...any) {
		t.Helper()
		if _, err := env.pool.Exec(t.Context(), query, arguments...); err != nil {
			t.Fatal(err)
		}
	}
	binding := func() string {
		t.Helper()
		var digest string
		if err := env.pool.QueryRow(t.Context(), `SELECT source_digest FROM gmail_canvas_drafts WHERE connection_id='connection_confirm_gmail' AND draft_id='draft-1'`).Scan(&digest); err != nil {
			t.Fatal(err)
		}
		return digest
	}
	edited := built
	edited.SourceDigest = "sha256:" + strings.Repeat("c", 64)
	// Another save holds the lease: this one waits and gives up retryable
	// without uploading.
	exec(`INSERT INTO gmail_canvas_draft_leases(connection_id,holder,expires_at) VALUES('connection_confirm_gmail','other_save',clock_timestamp()+interval '1 minute')`)
	waiting, cancel := context.WithTimeout(ctx, time.Second)
	_, err = service.SaveGmailCanvasDraft(waiting, issued.AccessToken, "connection_confirm_gmail", "draft-1", edited)
	cancel()
	var busy *agentconnectedapps.Error
	if !errors.As(err, &busy) || busy.Code != "provider_unavailable" || !busy.Retryable || provider.saves != 2 || binding() != built.SourceDigest {
		t.Fatalf("save under another lease err=%v saves=%d binding=%s", err, provider.saves, binding())
	}
	// A lease a crashed save left is taken over once it expires.
	exec(`UPDATE gmail_canvas_draft_leases SET expires_at=clock_timestamp()-interval '1 second'`)
	if _, err := service.SaveGmailCanvasDraft(ctx, issued.AccessToken, "connection_confirm_gmail", "draft-1", edited); err != nil || binding() != edited.SourceDigest {
		t.Fatalf("save after an expired lease err=%v binding=%s", err, binding())
	}
	if countRows(t, env, `SELECT count(*) FROM gmail_canvas_draft_leases`) != 0 {
		t.Fatal("a finished save kept its lease")
	}
	// A save whose lease was taken over mid-upload leaves the draft unbound
	// to its content, so no send trusts it.
	provider.onSave = func() {
		exec(`UPDATE gmail_canvas_draft_leases SET holder='other_save'`)
	}
	lost := built
	lost.SourceDigest = "sha256:" + strings.Repeat("d", 64)
	_, err = service.SaveGmailCanvasDraft(ctx, issued.AccessToken, "connection_confirm_gmail", "draft-1", lost)
	provider.onSave = nil
	var uncertain *agentconnectedapps.Error
	if !errors.As(err, &uncertain) || uncertain.Code != "tool_execution_failed" || binding() != edited.SourceDigest {
		t.Fatalf("save that lost its lease err=%v binding=%s", err, binding())
	}

}

// An idempotent kind declares Rerun: a run that stopped midway runs again on
// retry instead of ending unknown, and the result is recorded once.
func TestDecisionRerunsAnIdempotentKindAfterAnInterruptedRun(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newTaskWorkerEnv(t)
	roomID := createPrivateRoom(t, env, alice, "Agent change rerun", "agent-change-rerun")
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add Agent: %d %s", code, body)
	}
	cards := typedcard.New(env.pool)
	runs := 0
	cards.RegisterDecisionExecutor(typedcard.DecisionKindAgentChange, typedcard.DecisionExecutor{
		Rerun: true,
		Run: func(context.Context, typedcard.ClaimedDecision) (typedcard.DecisionResult, error) {
			runs++
			return typedcard.DecisionResult{Status: "succeeded", Data: map[string]string{"actor_id": "actor_acme_official"}}, nil
		},
	})
	hash := sha256.Sum256([]byte("rename"))
	created, err := cards.CreateDecision(t.Context(), roomID, acmeOfficialAgentManagementID, "rename", hash[:], typedcard.DecisionCommand{
		DeciderActorID: "actor_acme_alice",
		AgentChange: &typedcard.AgentChangeDecision{
			Request: typedcard.AgentChangeRequest{TargetActorID: "actor_acme_official", ExpectedRevision: 1, Change: map[string]string{"name": "Official Prime"}},
			View: typedcard.AgentChangeView{Action: "update", TargetActorID: "actor_acme_official", AgentName: "Official",
				Changes: []typedcard.AgentChange{{Field: "name", After: "Official Prime"}}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	var version int64
	if err := env.pool.QueryRow(t.Context(), `SELECT version FROM message_cards WHERE message_id=$1`, created.MessageID).Scan(&version); err != nil {
		t.Fatal(err)
	}
	if _, err := cards.DecideDecision(t.Context(), "account_alice", created.DecisionID,
		typedcard.DecisionAnswerCommand{ExpectedVersion: version, Decision: "approve"}); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `UPDATE decisions SET status='executing' WHERE id=$1`, created.DecisionID); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := cards.RunDecision(t.Context(), created.DecisionID); err != nil {
			t.Fatal(err)
		}
	}
	var status string
	if err := env.pool.QueryRow(t.Context(), `SELECT status FROM decisions WHERE id=$1`, created.DecisionID).Scan(&status); err != nil {
		t.Fatal(err)
	}
	if runs != 1 || status != "succeeded" {
		t.Fatalf("interrupted idempotent run: runs=%d status=%s", runs, status)
	}
}

// Approving a rememberable connector write with remember=true updates the
// agent's persisted write_policy to always_allow inside the decision
// transaction, allowing subsequent workspace writes directly while strict
// and unlisted tools still require explicit confirmation.
func TestConnectorConfirmationRememberUpdatesWritePolicy(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newTaskWorkerEnv(t)
	roomID := createPrivateRoom(t, env, alice, "Connector remember", "connector-remember")
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add Agent: %d %s", code, body)
	}
	issued, err := agentcredential.New(env.pool).IssueManaged(t.Context(), acmeOfficialAgentManagementID, "Connector remember")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
INSERT INTO external_connections(id,account_id,provider,upstream_connection_id,status,identity_label,toolkit_slug)
VALUES('connection_remember_linear','account_alice','linear','upstream_remember_linear','active','alice@linear.test','linear');
INSERT INTO external_connection_agent_grants(id,connection_id,tenant_id,agent_actor_id,represented_human_actor_id,status)
VALUES('grant_remember_linear','connection_remember_linear','tenant_acme','actor_acme_official','actor_acme_alice','active')`); err != nil {
		t.Fatal(err)
	}
	provider := &confirmationToolProvider{}
	externalSources := newFakeComposio(t).externalSources(t, env.pool, nil)
	service := agentconnectedapps.New(env.pool, agentauth.New(env.pool), externalSources, provider)
	cards := typedcard.New(env.pool)
	cards.SetConnectionAuthorizer(externalSources)
	cards.RegisterDecisionExecutor(typedcard.DecisionKindConnectorWrite, typedcard.DecisionExecutor{
		Run: func(ctx context.Context, decision typedcard.ClaimedDecision) (typedcard.DecisionResult, error) {
			var request typedcard.ConnectorWriteRequest
			if err := json.Unmarshal(decision.Request, &request); err != nil {
				return typedcard.DecisionResult{}, err
			}
			status, outcome, data := service.ExecuteConfirmed(ctx, decision.ID, decision.TenantID, decision.RequestedByActorID, request.ConnectionID, request.Action)
			return typedcard.DecisionResult{Status: status, Outcome: outcome, Data: data}, nil
		},
	})
	ctx := agentauth.WithTarget(t.Context(), "room", roomID)
	createIssue := agentconnectedapps.ExecuteInput{
		ConnectionID: "connection_remember_linear",
		ToolSlug:     "LINEAR_CREATE_ISSUE",
		ToolVersion:  "20261015_00",
		Arguments:    map[string]any{"team_id": "ENG", "title": "Track bug"},
	}

	// On default write_policy="auto", workspace write is held with can_remember=true.
	held, err := service.Execute(ctx, issued.AccessToken, createIssue)
	if err != nil || held.Confirmation == nil || !held.Confirmation.Card.CanRemember || provider.sends != 0 {
		t.Fatalf("auto workspace write: result=%+v err=%v sends=%d", held, err, provider.sends)
	}
	prepared := *held.Confirmation
	hash := sha256.Sum256([]byte(roomID + prepared.Digest))
	created, err := cards.CreateDecision(t.Context(), roomID, acmeOfficialAgentManagementID, "remember-op-1", hash[:], typedcard.DecisionCommand{
		DeciderActorID: "actor_acme_alice",
		ConnectorWrite: &typedcard.ConnectorWriteDecision{
			Request: typedcard.ConnectorWriteRequest{
				ConnectionID: prepared.Connection.ID,
				ActionDigest: prepared.Digest,
				Action:       prepared.Action,
			},
			View: prepared.Card,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	var version int64
	if err := env.pool.QueryRow(t.Context(), `SELECT version FROM message_cards WHERE message_id=$1`, created.MessageID).Scan(&version); err != nil {
		t.Fatal(err)
	}
	var revisionBefore int
	if err := env.pool.QueryRow(t.Context(), `SELECT revision FROM external_connection_agent_grants WHERE id='grant_remember_linear'`).Scan(&revisionBefore); err != nil {
		t.Fatal(err)
	}
	if _, err := cards.DecideDecision(t.Context(), "account_alice", created.DecisionID, typedcard.DecisionAnswerCommand{
		ExpectedVersion: version,
		Decision:        "approve",
		Remember:        true,
	}); err != nil {
		t.Fatalf("approve with remember: %v", err)
	}
	var policy string
	var revisionAfter int
	if err := env.pool.QueryRow(t.Context(), `SELECT write_policy, revision FROM external_connection_agent_grants WHERE id='grant_remember_linear'`).Scan(&policy, &revisionAfter); err != nil {
		t.Fatal(err)
	}
	if policy != "always_allow" {
		t.Fatalf("write_policy after remember=%q, want always_allow", policy)
	}
	if revisionAfter != revisionBefore {
		t.Fatalf("write_policy update unexpectedly bumped grant revision from %d to %d", revisionBefore, revisionAfter)
	}
	if _, err := cards.RunDecision(t.Context(), created.DecisionID); err != nil {
		t.Fatal(err)
	}
	if provider.sends != 1 {
		t.Fatalf("confirmed run sends=%d, want 1", provider.sends)
	}

	// Subsequent workspace writes now run immediately without a confirmation card.
	direct, err := service.Execute(ctx, issued.AccessToken, createIssue)
	if err != nil || direct.Confirmation != nil || provider.sends != 2 {
		t.Fatalf("workspace write under always_allow: result=%+v err=%v sends=%d", direct, err, provider.sends)
	}

	// Destructive and unlisted tools remain strictly confirmed even under always_allow.
	for _, slug := range []string{"LINEAR_DELETE_ISSUE", "LINEAR_TEST_THE_WEBHOOK"} {
		strict, err := service.Execute(ctx, issued.AccessToken, agentconnectedapps.ExecuteInput{
			ConnectionID: "connection_remember_linear",
			ToolSlug:     slug,
			ToolVersion:  "20261015_00",
			Arguments:    map[string]any{"id": "issue-1"},
		})
		if err != nil || strict.Confirmation == nil || strict.Confirmation.Card.CanRemember || provider.sends != 2 {
			t.Fatalf("%s under always_allow: result=%+v err=%v sends=%d", slug, strict, err, provider.sends)
		}
	}
}

// Multi-step CLI commands sharing one X-TeamHub-Operation-Id must never collide
// across direct writes or bloat command_replays on reads, while an existing
// connector_write decision card still replays or conflicts via HTTP after
// write_policy flips to always_allow (including pre-upgrade legacy request
// hashes).
func TestConnectorConfirmationMultiStepAndCrossPolicyReplayPostgreSQL(t *testing.T) {
	allowParallelIntegrationTest(t)
	composioFake := newFakeComposio(t)
	var providerExecutions atomic.Int32
	composioFake.setIntercept(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/api/v3/tools/") {
			slug := strings.TrimPrefix(r.URL.Path, "/api/v3/tools/")
			version := r.URL.Query().Get("version")
			toolkit := strings.ToLower(strings.SplitN(slug, "_", 2)[0])
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"slug":    slug,
				"version": version,
				"toolkit": map[string]any{"slug": toolkit},
			})
			return true
		}
		if r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/api/v3.1/tools/execute/") {
			providerExecutions.Add(1)
			slug := strings.TrimPrefix(r.URL.Path, "/api/v3.1/tools/execute/")
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"successful": true,
				"data":       map[string]any{"ok": true, "tool": slug},
			})
			return true
		}
		return false
	})
	env, alice := newAgentRunEnvWithConfig(t, "http://127.0.0.1:1", composioFake.configure)
	roomID := createPrivateRoom(t, env, alice, "Connector replay", "connector-replay")
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add Agent: %d %s", code, body)
	}
	issued, err := agentcredential.New(env.pool).IssueManaged(t.Context(), acmeOfficialAgentManagementID, "Connector replay")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
 INSERT INTO external_connections(id,account_id,provider,upstream_connection_id,status,identity_label,toolkit_slug) VALUES('connection_replay_slack','account_alice','slack','upstream_replay_slack','active','Acme Slack','slack');
 INSERT INTO external_connection_agent_grants(id,connection_id,tenant_id,agent_actor_id,represented_human_actor_id,status,write_policy) VALUES('grant_replay_slack','connection_replay_slack','tenant_acme','actor_acme_official','actor_acme_alice','active','auto')`); err != nil {
		t.Fatal(err)
	}
	composioFake.seedAccount(t, env.pool, "upstream_replay_slack", "account_alice", "slack", composio.ConnectionActive)

	postExecute := func(opID, slug string, arguments map[string]any) (int, []byte) {
		t.Helper()
		payload, err := json.Marshal(map[string]any{
			"connection_id": "connection_replay_slack",
			"tool_slug":     slug,
			"tool_version":  "20261015_00",
			"arguments":     arguments,
		})
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequest(http.MethodPost, env.server.URL+"/api/agent/v1/apps/tools/execute", bytes.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+issued.AccessToken)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-TeamHub-Context-Kind", "room")
		req.Header.Set("X-TeamHub-Context-Id", roomID)
		if opID != "" {
			req.Header.Set("X-TeamHub-Operation-Id", opID)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, raw
	}

	// 1. Read-only tool and multi-step direct writes sharing ONE X-TeamHub-Operation-Id
	// must all succeed without 409 conflict and must not write command_replays rows.
	if status, body := postExecute("read-op-1", "SLACK_LIST_ALL_CHANNELS", map[string]any{}); status != http.StatusOK {
		t.Fatalf("read execute status=%d body=%s", status, body)
	}
	if status, body := postExecute("multistep-op-1", "SLACK_OPEN_DM", map[string]any{"users": "U123"}); status != http.StatusOK {
		t.Fatalf("step 1 SLACK_OPEN_DM status=%d body=%s", status, body)
	}
	if status, body := postExecute("multistep-op-1", "SLACK_REMOVE_REACTION_FROM_ITEM", map[string]any{"channel": "D123", "name": "thumbsup", "timestamp": "1700.1"}); status != http.StatusOK {
		t.Fatalf("step 2 direct write sharing opID status=%d body=%s", status, body)
	}
	if got := countRows(t, env, `SELECT count(*) FROM command_replays WHERE scope='agent:actor_acme_official'`); got != 0 {
		t.Fatalf("read/direct calls wrote %d command_replays rows, want 0", got)
	}

	// 2. Terminal held write on the SAME multistep-op-1 creates a confirmation card.
	reactArgs := map[string]any{"channel": "C123", "name": "rocket", "timestamp": "1700.2"}
	status, body := postExecute("multistep-op-1", "SLACK_ADD_REACTION_TO_AN_ITEM", reactArgs)
	if status != http.StatusOK {
		t.Fatalf("held write status=%d body=%s", status, body)
	}
	var heldResp struct {
		Status        string `json:"status"`
		InteractionID string `json:"interaction_id"`
		MessageID     string `json:"message_id"`
	}
	decode(t, body, &heldResp)
	if heldResp.Status != "confirmation_pending" || heldResp.InteractionID == "" {
		t.Fatalf("held response=%+v", heldResp)
	}
	execsBeforeFlip := providerExecutions.Load()

	// 3. Flip write_policy to always_allow; retrying multistep-op-1 via HTTP
	// must replay the recorded confirmation card without executing again, and
	// mismatched arguments must return 409 idempotency_conflict.
	if _, err := env.pool.Exec(t.Context(), `UPDATE external_connection_agent_grants SET write_policy='always_allow' WHERE id='grant_replay_slack'`); err != nil {
		t.Fatal(err)
	}
	status, body = postExecute("multistep-op-1", "SLACK_ADD_REACTION_TO_AN_ITEM", reactArgs)
	if status != http.StatusOK {
		t.Fatalf("cross-policy replay status=%d body=%s", status, body)
	}
	var replayResp struct {
		Status        string `json:"status"`
		InteractionID string `json:"interaction_id"`
	}
	decode(t, body, &replayResp)
	if replayResp.Status != "confirmation_pending" || replayResp.InteractionID != heldResp.InteractionID || providerExecutions.Load() != execsBeforeFlip {
		t.Fatalf("cross-policy replay=%+v want %s, execs=%d vs %d", replayResp, heldResp.InteractionID, providerExecutions.Load(), execsBeforeFlip)
	}

	// Legacy pre-upgrade hash in command_replays still replays cleanly via stored request matching.
	legacyHash := sha256.Sum256([]byte("legacy-hash-format"))
	if _, err := env.pool.Exec(t.Context(), `UPDATE command_replays SET request_hash=$1 WHERE scope='agent:actor_acme_official' AND key='multistep-op-1'`, legacyHash[:]); err != nil {
		t.Fatal(err)
	}
	status, body = postExecute("multistep-op-1", "SLACK_ADD_REACTION_TO_AN_ITEM", reactArgs)
	if status != http.StatusOK || providerExecutions.Load() != execsBeforeFlip {
		t.Fatalf("legacy hash replay status=%d body=%s execs=%d", status, body, providerExecutions.Load())
	}

	// Mismatched arguments under multistep-op-1 return 409 idempotency_conflict.
	status, body = postExecute("multistep-op-1", "SLACK_ADD_REACTION_TO_AN_ITEM", map[string]any{"channel": "C123", "name": "fire", "timestamp": "1700.2"})
	if status != http.StatusConflict || !strings.Contains(string(body), "idempotency_conflict") || providerExecutions.Load() != execsBeforeFlip {
		t.Fatalf("mismatched cross-policy retry status=%d body=%s execs=%d", status, body, providerExecutions.Load())
	}

	// A fresh operation ID runs directly under always_allow (including multiple steps sharing it).
	if status, body := postExecute("fresh-always-allow-op", "SLACK_OPEN_DM", map[string]any{"users": "U999"}); status != http.StatusOK {
		t.Fatalf("fresh always_allow step 1 status=%d body=%s", status, body)
	}
	if status, body := postExecute("fresh-always-allow-op", "SLACK_ADD_REACTION_TO_AN_ITEM", reactArgs); status != http.StatusOK {
		t.Fatalf("fresh always_allow step 2 status=%d body=%s", status, body)
	}
	if providerExecutions.Load() != execsBeforeFlip+2 {
		t.Fatalf("expected 2 direct executions under always_allow, got delta=%d", providerExecutions.Load()-execsBeforeFlip)
	}
}

// Covers Agent confirmation withdrawal, source_room_id isolation, and explicit
// user Stop expiry/guards across both running and requeued-queued Runs.
func TestConnectorConfirmationWithdrawAndStoppedRunPostgreSQL(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRunEnv(t, "http://127.0.0.1:1")
	roomA := createPrivateRoom(t, env, alice, "Stop room A", "stop-room-a")
	roomB := createPrivateRoom(t, env, alice, "Stop room B", "stop-room-b")
	for _, r := range []string{roomA, roomB} {
		if code, body := putRoomMember(t, env, alice, r, "actor_acme_official", "member"); code != http.StatusOK {
			t.Fatalf("add Agent to %s: %d %s", r, code, body)
		}
	}
	if _, err := env.pool.Exec(t.Context(), `
 INSERT INTO external_connections(id,account_id,provider,upstream_connection_id,status,identity_label,toolkit_slug) VALUES('connection_stop_linear','account_alice','linear','upstream_stop_linear','active','Acme Linear','linear');
 INSERT INTO external_connection_agent_grants(id,connection_id,tenant_id,agent_actor_id,represented_human_actor_id,status) VALUES('grant_stop_linear','connection_stop_linear','tenant_acme','actor_acme_official','actor_acme_alice','active')`); err != nil {
		t.Fatal(err)
	}
	cards := typedcard.New(env.pool)
	runtimeSvc := agentruntimestate.New(env.pool)
	ensured, err := runtimeSvc.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
		Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: acmeOfficialAgentManagementID, RoomID: roomA}, TargetResidency: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	startRuntimeEpoch(t, runtimeSvc, "stop-instance")
	fence := "stop-instance"
	contextKey := ensured.Context.ContextKey

	makeCard := func(opKey, sourceRoom, runID, claimedRunID, digest string) (typedcard.CreateResult, error) {
		hash := sha256.Sum256([]byte(opKey))
		return cards.CreateDecision(t.Context(), roomA, acmeOfficialAgentManagementID, opKey, hash[:], typedcard.DecisionCommand{
			DeciderActorID: "actor_acme_alice",
			RunID:          runID,
			ClaimedRunID:   claimedRunID,
			ConnectorWrite: &typedcard.ConnectorWriteDecision{
				Request: typedcard.ConnectorWriteRequest{
					ConnectionID: "connection_stop_linear",
					ActionDigest: digest,
					Action:       json.RawMessage(`{"tool_slug":"LINEAR_CREATE_ISSUE","tool_version":"20261015_00","arguments":{"title":"x"}}`),
					SourceRoomID: sourceRoom,
				},
				View: typedcard.ConnectorWriteView{Kind: "change", App: "linear", Title: "Create Linear issue", Tool: "LINEAR_CREATE_ISSUE"},
			},
		})
	}

	// 1. Source room isolation: same digest from roomB does not reuse roomA's card.
	cardA, err := makeCard("iso-a", roomA, "", "", "sha256:same-digest")
	if err != nil {
		t.Fatal(err)
	}
	cardB, err := makeCard("iso-b", roomB, "", "", "sha256:same-digest")
	if err != nil {
		t.Fatal(err)
	}
	if cardA.DecisionID == cardB.DecisionID {
		t.Fatalf("distinct source rooms reused the same pending card: %s", cardA.DecisionID)
	}

	// 2. Agent withdrawal enforces source room & actor ownership, sets outcome_code, and is idempotent.
	if err := cards.WithdrawDecision(t.Context(), typedcard.WithdrawDecisionCommand{
		AgentActorID: "actor_acme_official", TenantID: acmeTenant, SourceRoomID: roomB, DecisionID: cardA.DecisionID,
	}); !errors.Is(err, typedcard.ErrForbidden) {
		t.Fatalf("wrong source room withdraw err=%v, want ErrForbidden", err)
	}
	if err := cards.WithdrawDecision(t.Context(), typedcard.WithdrawDecisionCommand{
		AgentActorID: "actor_acme_official", TenantID: acmeTenant, SourceRoomID: roomA, DecisionID: cardA.DecisionID,
	}); err != nil {
		t.Fatalf("withdraw cardA: %v", err)
	}
	if err := cards.WithdrawDecision(t.Context(), typedcard.WithdrawDecisionCommand{
		AgentActorID: "actor_acme_official", TenantID: acmeTenant, SourceRoomID: roomA, DecisionID: cardA.DecisionID,
	}); err != nil {
		t.Fatalf("idempotent repeat withdraw cardA: %v", err)
	}
	var withdrawnStatus, withdrawnCode string
	if err := env.pool.QueryRow(t.Context(), `SELECT status, coalesce(result->>'outcome_code','') FROM decisions WHERE id=$1`, cardA.DecisionID).Scan(&withdrawnStatus, &withdrawnCode); err != nil {
		t.Fatal(err)
	}
	if withdrawnStatus != "expired" || withdrawnCode != typedcard.OutcomeCodeWithdrawnByAgent {
		t.Fatalf("withdrawn card=(%q,%q) want expired/%s", withdrawnStatus, withdrawnCode, typedcard.OutcomeCodeWithdrawnByAgent)
	}

	// 3. Explicit user Stop on a requeued (queued) Run sets cancellation_requested=true,
	// blocking synchronous approval, expiring pending cards, and blocking late card creation.
	submitted, err := runtimeSvc.SubmitTrustedTurn(t.Context(), agentruntimestate.SubmitTrustedTurnInput{
		ContextKey: contextKey, Epoch: fence, Inputs: []agentruntimestate.RuntimeInput{runtimeInput("stop-in-1", "trusted_turn", "", "Do it")},
	})
	if err != nil {
		t.Fatal(err)
	}
	if claimed, err := runtimeSvc.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{ClaimID: "claim-stop-1", ContextKey: contextKey, Epoch: fence}); err != nil || claimed.Run == nil {
		t.Fatalf("claim run: %+v %v", claimed, err)
	}
	stopCard1, err := makeCard("stop-card-1", roomA, submitted.RunID, submitted.RunID, "sha256:stop-1")
	if err != nil {
		t.Fatal(err)
	}
	stopCard2, err := makeCard("stop-card-2", roomA, submitted.RunID, submitted.RunID, "sha256:stop-2")
	if err != nil {
		t.Fatal(err)
	}
	if err := runtimeSvc.RequeueLocalRun(t.Context(), agentruntimestate.RequeueLocalRunInput{ContextKey: contextKey, Epoch: fence, RunID: submitted.RunID}); err != nil {
		t.Fatalf("requeue run: %v", err)
	}
	cancelRes, err := runtimeSvc.CancelLocalRun(t.Context(), agentruntimestate.CancelLocalRunInput{ContextKey: contextKey, Epoch: fence, RunID: submitted.RunID})
	if err != nil || cancelRes.Status != "canceled" {
		t.Fatalf("cancel requeued run: %+v %v", cancelRes, err)
	}
	// Synchronous DecideDecision on stopCard1 must refuse approval and expire with stopped_by_user.
	if _, err := cards.DecideDecision(t.Context(), "account_alice", stopCard1.DecisionID, typedcard.DecisionAnswerCommand{
		ExpectedVersion: 1, Decision: "approve",
	}); !errors.Is(err, typedcard.ErrConflict) {
		t.Fatalf("approve stopped-run card err=%v, want ErrConflict", err)
	}
	var st1, code1 string
	if err := env.pool.QueryRow(t.Context(), `SELECT status, coalesce(result->>'outcome_code','') FROM decisions WHERE id=$1`, stopCard1.DecisionID).Scan(&st1, &code1); err != nil {
		t.Fatal(err)
	}
	if st1 != "expired" || code1 != typedcard.OutcomeCodeStoppedByUser {
		t.Fatalf("stopCard1=(%q,%q) want expired/%s", st1, code1, typedcard.OutcomeCodeStoppedByUser)
	}
	// Background sweep expires remaining stopCard2 with stopped_by_user.
	if err := cards.ExpireStoppedRunApprovals(t.Context(), submitted.RunID); err != nil {
		t.Fatalf("ExpireStoppedRunApprovals: %v", err)
	}
	var st2, code2 string
	if err := env.pool.QueryRow(t.Context(), `SELECT status, coalesce(result->>'outcome_code','') FROM decisions WHERE id=$1`, stopCard2.DecisionID).Scan(&st2, &code2); err != nil {
		t.Fatal(err)
	}
	if st2 != "expired" || code2 != typedcard.OutcomeCodeStoppedByUser {
		t.Fatalf("stopCard2=(%q,%q) want expired/%s", st2, code2, typedcard.OutcomeCodeStoppedByUser)
	}
	// Late confirmation-card creation carrying ClaimedRunID for the already-canceled stopped Run is rejected.
	if _, err := makeCard("stop-card-late", roomA, "", submitted.RunID, "sha256:stop-late"); !errors.Is(err, typedcard.ErrRunStopped) {
		t.Fatalf("late card for stopped run err=%v, want ErrRunStopped", err)
	}

	// 4. Normally completed Run's pending card is NOT expired by ExpireStoppedRunApprovals.
	normalSub, err := runtimeSvc.SubmitTrustedTurn(t.Context(), agentruntimestate.SubmitTrustedTurnInput{
		ContextKey: contextKey, Epoch: fence, Inputs: []agentruntimestate.RuntimeInput{runtimeInput("normal-in-1", "trusted_turn", "", "Normal")},
	})
	if err != nil {
		t.Fatal(err)
	}
	if claimed, err := runtimeSvc.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{ClaimID: "claim-normal-1", ContextKey: contextKey, Epoch: fence}); err != nil || claimed.Run == nil {
		t.Fatalf("claim normal run: %+v %v", claimed, err)
	}
	normalCard, err := makeCard("normal-card-1", roomA, normalSub.RunID, normalSub.RunID, "sha256:normal-1")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := runtimeSvc.FinishLocalRun(t.Context(), agentruntimestate.FinishLocalRunInput{
		ContextKey: contextKey, Epoch: fence, RunID: normalSub.RunID, Terminal: json.RawMessage(`{"type":"succeeded"}`),
	}); err != nil {
		t.Fatal(err)
	}
	if err := cards.ExpireStoppedRunApprovals(t.Context(), normalSub.RunID); err != nil {
		t.Fatal(err)
	}
	var normalStatus string
	if err := env.pool.QueryRow(t.Context(), `SELECT status FROM decisions WHERE id=$1`, normalCard.DecisionID).Scan(&normalStatus); err != nil {
		t.Fatal(err)
	}
	if normalStatus != "pending" {
		t.Fatalf("normally completed run card status=%q, want pending", normalStatus)
	}
}

// confirmationToolProvider counts sends and serves one Gmail draft.
type confirmationToolProvider struct {
	sends     int
	draftBody string
	// saves counts draft uploads; onSave, when set, runs during one.
	saves  int
	onSave func()
}

func (p *confirmationToolProvider) SearchTools(context.Context, composio.ToolSearchRequest) ([]composio.Tool, error) {
	return nil, nil
}
func (p *confirmationToolProvider) GetDiscordChannelGuild(context.Context, string, string) (string, error) {
	return "", errors.New("unexpected Discord channel lookup")
}
func (p *confirmationToolProvider) GetConnectionStatusForToolkit(context.Context, string, string) (composio.ConnectionStatus, error) {
	return composio.ConnectionActive, nil
}
func (p *confirmationToolProvider) GetTool(_ context.Context, slug, version string) (composio.Tool, error) {
	var tool composio.Tool
	tool.Slug, tool.Version = slug, version
	tool.Toolkit.Slug = strings.ToLower(strings.SplitN(slug, "_", 2)[0])
	return tool, nil
}
func (p *confirmationToolProvider) ExecuteTool(_ context.Context, _, _, slug, _ string, _ map[string]any) (composio.ToolExecution, error) {
	if slug == "GMAIL_GET_DRAFT" {
		return composio.ToolExecution{Successful: true, Data: map[string]any{"id": "draft-1", "message": map[string]any{
			"payload": map[string]any{
				"mimeType": "text/plain",
				"headers":  []any{map[string]any{"name": "To", "value": "bob@example.test"}, map[string]any{"name": "Subject", "value": "Draft"}},
				"body":     map[string]any{"data": base64.RawURLEncoding.EncodeToString([]byte(p.draftBody))},
			},
		}}}, nil
	}
	p.sends++
	return composio.ToolExecution{Successful: true, Data: map[string]any{"id": "sent-1"}}, nil
}

type confirmationCanvasSource struct{ digest string }

func (s *confirmationCanvasSource) SourceDigest(context.Context, string, string, string) (string, error) {
	return s.digest, nil
}
func (p *confirmationToolProvider) SaveGmailDraft(context.Context, string, string, string) (composio.GmailDraft, error) {
	p.saves++
	if p.onSave != nil {
		p.onSave()
	}
	return composio.GmailDraft{DraftID: "draft-1"}, nil
}
