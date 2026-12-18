package agentsendmessage

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
)

func TestComputerProgressScreenshotPostgreSQLBehavior(t *testing.T) {
	databaseURL := os.Getenv("TEAMHUB_AGENT_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("TEAMHUB_AGENT_TEST_DATABASE_URL is not set")
	}
	connectionConfig, err := pgx.ParseConfig(databaseURL)
	if err != nil {
		t.Fatalf("parse database URL: %v", err)
	}
	if connectionConfig.Database != "teamhub_mcp_context_test" {
		t.Fatalf("integration database must be named teamhub_mcp_context_test, got %q", connectionConfig.Database)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	poolConfig, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		t.Fatalf("parse pool config: %v", err)
	}
	poolConfig.MaxConns = 12
	pool, err := pgxpool.NewWithConfig(ctx, poolConfig)
	if err != nil {
		t.Fatalf("open pool: %v", err)
	}
	defer pool.Close()

	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
	tenantID := "tenant_cs_" + suffix
	ownerAccountID := "account_cs_owner_" + suffix
	ownerActorID := "actor_cs_owner_" + suffix
	agentActorID := "actor_cs_agent_" + suffix
	agentManagementID := "agent_cs_" + suffix
	groupRoomID := "room_cs_group_" + suffix
	directRoomID := "room_cs_direct_" + suffix
	taskID := "task.cs." + suffix

	objects, err := artifactstore.NewLocalStore(t.TempDir(), 8<<20)
	if err != nil {
		t.Fatalf("create object store: %v", err)
	}
	authSvc := agentauth.New(pool)
	docSvc := document.NewWithObjectStore(pool, objects)
	svc := New(pool, authSvc, docSvc, objects)

	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin seed tx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	mustExec := func(query string, args ...any) {
		t.Helper()
		if _, execErr := tx.Exec(ctx, query, args...); execErr != nil {
			t.Fatalf("seed query failed: %v\nSQL: %s", execErr, query)
		}
	}

	mustExec(`INSERT INTO accounts(id,email,password_hash) VALUES($1,$2,'x')`, ownerAccountID, "cs-owner-"+suffix+"@example.com")
	mustExec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id) VALUES($1,$2,'human','Owner',$3)`, ownerActorID, tenantID, ownerAccountID)
	mustExec(`INSERT INTO actors(id,tenant_id,kind,display_name,handle) VALUES($1,$2,'agent','Agent',$3)`, agentActorID, tenantID, "@cs-agent-"+suffix)
	mustExec(`INSERT INTO agent_registrations(
		actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,
		created_by_actor_id,agent_type,computer_id,local_runtime_type,workspace_grant_id
	) VALUES($1,$2,$3,'active','Instructions','test-model',$4,'general','computer_1','pi','grant_1')`,
		agentActorID, tenantID, agentManagementID, ownerActorID)

	// Group Room (direct_human_actor_id IS NULL)
	mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES($1,$2,'Group Room',$3)`, groupRoomID, tenantID, ownerActorID)
	mustExec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES($1,$2,$3,'owner',$3),($1,$2,$4,'member',$3)`, groupRoomID, tenantID, ownerActorID, agentActorID)

	// Owner's Direct Room with Agent
	mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,direct_human_actor_id,direct_agent_actor_id)
		VALUES($1,$2,'Direct Room',$3,$3,$4)`, directRoomID, tenantID, ownerActorID, agentActorID)
	mustExec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES($1,$2,$3,'owner',$3),($1,$2,$4,'member',$3)`, directRoomID, tenantID, ownerActorID, agentActorID)

	// Delegated Task whose work Room is the owner's direct chat
	specHash := sha256.Sum256([]byte("spec:" + taskID))
	mustExec(`INSERT INTO work_items(id,tenant_id,number,kind,title,created_by_actor_id,updated_by_actor_id)
		VALUES($1,$2,1,'task','Computer Use Task',$3,$3)`, taskID, tenantID, agentActorID)
	mustExec(`INSERT INTO task_execution_generations(task_id,tenant_id,generation,result_agent_actor_id,spec,spec_hash)
		VALUES($1,$2,1,$3,'{}'::jsonb,$4)`, taskID, tenantID, agentActorID, specHash[:])
	mustExec(`INSERT INTO work_item_room_links(work_item_id,tenant_id,link_type,room_id,linked_by_actor_id)
		VALUES($1,$2,'work',$3,$4)`, taskID, tenantID, directRoomID, ownerActorID)
	mustExec(`INSERT INTO task_execution_participants(task_id,tenant_id,generation,actor_id,agent_management_id,execution_context_ref)
		VALUES($1,$2,1,$3,$4,$5::jsonb)`, taskID, tenantID, agentActorID, agentManagementID,
		fmt.Sprintf(`{"kind":"alter_ego","agentId":%q,"taskId":%q}`, agentManagementID, taskID))

	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("commit seed: %v", err)
	}

	credSvc := agentcredential.New(pool)
	issued, err := credSvc.IssueManaged(ctx, agentManagementID, "computer-screenshot-test")
	if err != nil {
		t.Fatalf("issue agent credential: %v", err)
	}
	token := issued.AccessToken

	stageImage := func(tag string) (ComputerScreenshotInput, []byte) {
		payload := append([]byte{0xff, 0xd8, 0xff, 0xe0}, []byte("frame-"+tag+"-"+suffix)...)
		object, putErr := objects.Put(ctx, bytes.NewReader(payload))
		if putErr != nil {
			t.Fatalf("stage image %s: %v", tag, putErr)
		}
		digest := hex.EncodeToString(object.SHA256[:])
		invSum := sha256.Sum256([]byte("computer-screenshot-pg-test:" + tag + ":" + suffix))
		return ComputerScreenshotInput{
			InvocationID: "agent-invocation-sha256:" + hex.EncodeToString(invSum[:]),
			MediaType:    "image/jpeg",
			SizeBytes:    object.Size,
			SHA256:       digest,
			ObjectKey:    object.Key,
		}, payload
	}

	// 1. Group Room is rejected with ErrForbidden (prevents leaking desktop pixels or waking group agents).
	t.Run("rejects group Room", func(t *testing.T) {
		in, _ := stageImage("group-room")
		roomCtx := agentauth.WithTarget(ctx, "room", groupRoomID)
		_, postErr := svc.PostComputerScreenshot(roomCtx, token, in)
		if !errors.Is(postErr, ErrForbidden) {
			t.Fatalf("group room PostComputerScreenshot err=%v want ErrForbidden", postErr)
		}
	})

	// 2. Delegated Task whose work Room is the owner's direct chat succeeds,
	// creates no Task-bound document, leaves local_run_id NULL, and replays cleanly.
	t.Run("task context posts to owner direct chat and replays", func(t *testing.T) {
		in, payload := stageImage("task-first")
		in.Summary = "Checking release dashboard status"
		taskCtx := agentauth.WithTarget(messagecreation.WithRunClaim(ctx, "run_should_be_ignored"), "task", taskID)
		first, postErr := svc.PostComputerScreenshot(taskCtx, token, in)
		if postErr != nil {
			t.Fatalf("task PostComputerScreenshot failed: %v", postErr)
		}
		if !first.Accepted || first.Replay || first.RoomID != directRoomID || first.MessageID == "" || first.DocumentID == "" {
			t.Fatalf("unexpected first result: %+v", first)
		}

		var taskBindings int64
		if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM document_context_bindings WHERE document_id=$1 AND binding_kind='task'`, first.DocumentID).Scan(&taskBindings); err != nil || taskBindings != 0 {
			t.Fatalf("task document bindings=%d err=%v, want 0", taskBindings, err)
		}
		var hasLocalRunID, continues bool
		var body string
		if err := pool.QueryRow(ctx, `SELECT local_run_id IS NOT NULL, continues, body FROM messages WHERE id=$1`, first.MessageID).Scan(&hasLocalRunID, &continues, &body); err != nil {
			t.Fatalf("read screenshot message: %v", err)
		}
		if hasLocalRunID || !continues {
			t.Fatalf("message hasLocalRunID=%v continues=%v, want false/true", hasLocalRunID, continues)
		}
		if !strings.HasPrefix(body, "Checking release dashboard status") {
			t.Fatalf("expected sanitized progress summary in body, got %q", body)
		}

		// Replay with the same invocation_id succeeds even within the 10s throttle window.
		replayObj, putErr := objects.Put(ctx, bytes.NewReader(payload))
		if putErr != nil {
			t.Fatalf("stage replay object: %v", putErr)
		}
		inReplay := in
		inReplay.ObjectKey = replayObj.Key
		replayed, replayErr := svc.PostComputerScreenshot(taskCtx, token, inReplay)
		if replayErr != nil {
			t.Fatalf("replay PostComputerScreenshot failed: %v", replayErr)
		}
		if !replayed.Replay || replayed.MessageID != first.MessageID {
			t.Fatalf("unexpected replay result: %+v want message %s", replayed, first.MessageID)
		}
	})

	// 3. Second distinct screenshot within the 10s interval hits ErrRateLimited.
	t.Run("enforces server-side minimum interval rate limit", func(t *testing.T) {
		in, _ := stageImage("too-soon")
		roomCtx := agentauth.WithTarget(ctx, "room", directRoomID)
		_, postErr := svc.PostComputerScreenshot(roomCtx, token, in)
		if !errors.Is(postErr, ErrRateLimited) {
			t.Fatalf("expected ErrRateLimited within 10s window, got %v", postErr)
		}
	})

	// 4. Concurrent Send (with attachment) + PostComputerScreenshot (Meta) +
	// PostComputerScreenshot (Task) never deadlock on agent_registrations (40P01).
	t.Run("concurrent Send and PostComputerScreenshot never deadlock", func(t *testing.T) {
		const rounds = 6
		for round := range rounds {
			if _, err := pool.Exec(ctx, `UPDATE command_replays SET created_at = created_at - interval '1 minute' WHERE operation = $1`, computerScreenshotIdempotencyOp); err != nil {
				t.Fatalf("backdate replays round %d: %v", round, err)
			}

			sendPayload := []byte(fmt.Sprintf("report-round-%d-%s", round, suffix))
			sendObj, putErr := objects.Put(ctx, bytes.NewReader(sendPayload))
			if putErr != nil {
				t.Fatalf("stage send upload: %v", putErr)
			}
			sendInvSum := sha256.Sum256([]byte(fmt.Sprintf("send-round-%d-%s", round, suffix)))
			sendInput := Input{
				InvocationID: "agent-invocation-sha256:" + hex.EncodeToString(sendInvSum[:]),
				InboxID:      "room:" + directRoomID,
				Atomic: &AtomicInput{
					Segments: []PreparedSegment{
						{Type: "text", Content: fmt.Sprintf("Round %d update", round)},
						{Type: "document", UploadID: "upload_1", Mode: "file"},
					},
					Uploads: []PreparedUpload{{
						UploadID:             "upload_1",
						Filename:             fmt.Sprintf("round-%d.bin", round),
						RepresentationFormat: "binary",
						MediaType:            "application/octet-stream",
						SizeBytes:            sendObj.Size,
						SHA256:               hex.EncodeToString(sendObj.SHA256[:]),
						ObjectKey:            sendObj.Key,
					}},
				},
			}

			shotA, _ := stageImage(fmt.Sprintf("conc-a-%d", round))
			shotB, _ := stageImage(fmt.Sprintf("conc-b-%d", round))

			start := make(chan struct{})
			var wg sync.WaitGroup
			errs := make([]error, 3)

			wg.Add(3)
			go func() {
				defer wg.Done()
				<-start
				sendCtx := agentauth.WithTarget(ctx, "room", directRoomID)
				_, errs[0] = svc.Send(sendCtx, token, sendInput)
			}()
			go func() {
				defer wg.Done()
				<-start
				roomCtx := agentauth.WithTarget(ctx, "room", directRoomID)
				_, errs[1] = svc.PostComputerScreenshot(roomCtx, token, shotA)
			}()
			go func() {
				defer wg.Done()
				<-start
				taskCtx := agentauth.WithTarget(ctx, "task", taskID)
				_, errs[2] = svc.PostComputerScreenshot(taskCtx, token, shotB)
			}()

			close(start)
			wg.Wait()

			if errs[0] != nil {
				t.Fatalf("round %d concurrent Send failed (possible deadlock): %v", round, errs[0])
			}
			okCount := 0
			rateLimitedCount := 0
			for _, shotErr := range errs[1:] {
				switch {
				case shotErr == nil:
					okCount++
				case errors.Is(shotErr, ErrRateLimited):
					rateLimitedCount++
				default:
					t.Fatalf("round %d unexpected screenshot error (possible deadlock): %v", round, shotErr)
				}
			}
			if okCount != 1 || rateLimitedCount != 1 {
				t.Fatalf("round %d expected 1 success + 1 rate-limited, got ok=%d rateLimited=%d errs=%v", round, okCount, rateLimitedCount, errs[1:])
			}
		}
	})
}
