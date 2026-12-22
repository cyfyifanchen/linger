package documents_test

import (
	"context"
	"database/sql"
	"sync"
	"testing"
	"time"

	documentfixture "github.com/simplexai-labs/linger/apps/teamhub/tests/integration/documents/fixture"
	"github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
)

func placeRecentDocument(t *testing.T, db *sql.DB) {
	t.Helper()
	if _, err := db.ExecContext(t.Context(), `INSERT INTO document_placements(
		id,tenant_id,scope_kind,owner_human_actor_id,node_kind,document_id,sort_key
	) VALUES('recent_my_page','tenant_document_a','personal','actor_human_a','document','document_human_a','a')`); err != nil {
		t.Fatal(err)
	}
}

func TestDocumentGetSurvivesConcurrentRecentOpen(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	db, pool := newUnifiedDocumentDatabase(t, documentfixture.IdentitySQL)
	documentfixture.InsertContext(t, ctx, db)
	placeRecentDocument(t, db)
	tracedPool, tracer := database.TracedPool(t, pool, 8)
	service := document.New(tracedPool)
	original, err := service.Get(ctx, "account_document_a", "document_human_a")
	if err != nil {
		t.Fatal(err)
	}
	if err := service.RecordRecentOpen(ctx, "account_document_a", "document_human_a"); err != nil {
		t.Fatal(err)
	}
	writer, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Rollback(context.Background())
	var writtenAt time.Time
	if _, err := writer.Exec(ctx, `UPDATE documents SET title='concurrent title'
		WHERE id='document_human_a'`); err != nil {
		t.Fatal(err)
	}
	if err := writer.QueryRow(ctx, `UPDATE document_recent_opens
		SET last_opened_at=clock_timestamp()
		WHERE document_id='document_human_a'
		RETURNING last_opened_at`).Scan(&writtenAt); err != nil {
		t.Fatal(err)
	}
	// A metadata fetch must finish while the writer still owns both rows.
	got, err := service.Get(ctx, "account_document_a", "document_human_a")
	if err != nil || got.ID != "document_human_a" || !got.Capabilities.Read || got.Title != original.Title {
		t.Fatalf("metadata snapshot changed during open: id=%s title=%q error=%v", got.ID, got.Title, err)
	}
	if err := writer.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	var recordedAt time.Time
	if err := pool.QueryRow(ctx, `SELECT last_opened_at FROM document_recent_opens
		WHERE document_id='document_human_a'`).Scan(&recordedAt); err != nil {
		t.Fatal(err)
	}
	if !recordedAt.Equal(writtenAt) {
		t.Fatal("metadata read changed the open time")
	}
	latest, err := service.Get(ctx, "account_document_a", "document_human_a")
	if err != nil || latest.Title != "concurrent title" {
		t.Fatalf("subsequent read did not observe current Document: title=%s error=%v", latest.Title, err)
	}
	if failures := tracer.Failures(); failures != 0 {
		t.Fatalf("recent-open contention triggered %d serialization or deadlock failures", failures)
	}
}

func TestConcurrentDocumentGetAndOpenAvoidRecentOpenSerializationFailures(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	db, pool := newUnifiedDocumentDatabase(t, documentfixture.IdentitySQL)
	documentfixture.InsertContext(t, ctx, db)
	placeRecentDocument(t, db)
	tracedPool, tracer := database.TracedPool(t, pool, 16)
	service := document.New(tracedPool)

	const callers = 12
	runWave := func(phase string) {
		t.Helper()
		start := make(chan struct{})
		errs := make([]error, callers)
		var group sync.WaitGroup
		for index := range callers {
			group.Go(func() {
				<-start
				if index%2 == 0 {
					_, errs[index] = service.Get(ctx, "account_document_a", "document_human_a")
					return
				}
				_, errs[index] = service.Open(ctx, document.IssueCollaborationCredentialInput{
					AccountID:  "account_document_a",
					DocumentID: "document_human_a",
					ExpiresAt:  time.Now().Add(time.Hour),
				})
			})
		}
		close(start)
		group.Wait()
		for index, err := range errs {
			if err != nil {
				t.Fatalf("%s caller %d failed: %v", phase, index, err)
			}
		}
	}

	// Exercise both the cold insert path and the steady-state update path.
	runWave("cold")
	runWave("warm")

	var count int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM document_recent_opens
		WHERE document_id='document_human_a'`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("recent-open rows=%d err=%v, want 1", count, err)
	}
	if failures := tracer.Failures(); failures != 0 {
		t.Fatalf("concurrent Get/Open triggered %d serialization or deadlock failures", failures)
	}

	// Recent-open timestamps are monotonic under concurrent READ COMMITTED upserts.
	var futureOpen time.Time
	if err := pool.QueryRow(ctx, `UPDATE document_recent_opens
		SET last_opened_at=clock_timestamp()+interval '1 minute'
		WHERE document_id='document_human_a'
		RETURNING last_opened_at`).Scan(&futureOpen); err != nil {
		t.Fatal(err)
	}
	if _, err := service.Get(ctx, "account_document_a", "document_human_a"); err != nil {
		t.Fatal(err)
	}
	if _, err := service.Open(ctx, document.IssueCollaborationCredentialInput{
		AccountID:  "account_document_a",
		DocumentID: "document_human_a",
		ExpiresAt:  time.Now().Add(time.Hour),
	}); err != nil {
		t.Fatal(err)
	}
	var afterOpen time.Time
	if err := pool.QueryRow(ctx, `SELECT last_opened_at FROM document_recent_opens
		WHERE document_id='document_human_a'`).Scan(&afterOpen); err != nil {
		t.Fatal(err)
	}
	if afterOpen.Before(futureOpen) {
		t.Fatalf("recent-open timestamp moved backwards: got %s, want >= %s", afterOpen, futureOpen)
	}
}
