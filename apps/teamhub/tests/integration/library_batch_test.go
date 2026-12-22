package integration_test

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestLibraryBatchPublicHTTP(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	ctx := context.Background()
	if _, err := env.pool.Exec(ctx, `
 INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
 SELECT id,'tenant_acme',id,'blocknote','actor_acme_alice','human','actor_acme_alice','human','active'
 FROM (VALUES ('batch_one'),('batch_two')) d(id);
 INSERT INTO document_placements(id,tenant_id,scope_kind,owner_human_actor_id,node_kind,document_id,sort_key)
 SELECT 'placement_'||id,tenant_id,'personal','actor_acme_alice','document',id,id FROM documents WHERE id IN ('batch_one','batch_two');
 INSERT INTO document_placements(id,tenant_id,scope_kind,owner_human_actor_id,node_kind,name,sort_key)
 VALUES ('batch_folder','tenant_acme','personal','actor_acme_alice','folder','Batch','Batch');
 -- The very first placement event must already hold the full lock set,
 -- independent of the order in which UPDATE returns the rows.
 CREATE FUNCTION check_batch_event_locks() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN
   IF (SELECT count(*) FROM pg_locks
       WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database())
         AND pid=pg_backend_pid() AND locktype='advisory' AND granted AND objsubid=1
         AND ((classid::bigint << 32) | objid::bigint) IN
           (hashtextextended('batch_one',0), hashtextextended('batch_two',0))) <> 2 THEN
     RAISE EXCEPTION 'missing batch document event locks';
   END IF;
   RETURN NEW;
 END $$;
 CREATE TRIGGER check_batch_event_locks BEFORE INSERT ON document_events
 FOR EACH ROW WHEN (NEW.event_type='document.placement_updated') EXECUTE FUNCTION check_batch_event_locks();
 `); err != nil {
		t.Fatal(err)
	}
	post := func(action string, input map[string]any, want int) {
		t.Helper()
		code, _, body := env.request(alice, http.MethodPost, "/v0/tenants/tenant_acme/me/library/documents/"+action, input, "")
		if code != want {
			t.Fatalf("%s status=%d want %d body=%s", action, code, want, body)
		}
	}
	selection := map[string]any{"view": "owned", "document_ids": []string{"batch_one", "batch_two"}}
	post("trash", map[string]any{"view": "owned", "document_ids": []string{"batch_one", "batch_one"}}, http.StatusBadRequest)
	post("trash", map[string]any{"view": "shared", "document_ids": []string{"batch_one"}}, http.StatusNotFound)
	post("move", map[string]any{"selection": selection, "destination": map[string]any{"parent_id": "batch_folder"}}, http.StatusNoContent)
	post("trash", selection, http.StatusConflict)
	selection["source_folder_id"] = "batch_folder"
	post("trash", selection, http.StatusNoContent)
	post("trash", selection, http.StatusNotFound)
	for _, id := range []string{"batch_one", "batch_two"} {
		var status, parent string
		var jobs, events int
		err := env.pool.QueryRow(ctx, `SELECT d.status,p.parent_id,
  (SELECT count(*) FROM river_job WHERE kind='document.runtime_disconnect' AND args->>'document_id'=$1),
  (SELECT count(*) FROM document_events WHERE document_id=$1 AND event_type='document.access_invalidated')
  FROM documents d JOIN document_placements p ON d.id=p.document_id WHERE d.id=$1`, id).Scan(&status, &parent, &jobs, &events)
		if err != nil || status != "trashed" || parent != "batch_folder" || jobs != 1 || events != 1 {
			t.Fatalf("%s status=%s parent=%s jobs=%d events=%d err=%v", id, status, parent, jobs, events, err)
		}
	}
}

func TestLibraryBatchSharedVisibilityAndDeleteAccess(t *testing.T) {
	allowParallelIntegrationTest(t)
	ctx := t.Context()
	_, pool := newUnifiedDocumentFixture(t, `
		INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
		SELECT id,'tenant_document_a',id,'markdown','actor_agent_a','agent','actor_agent_a','agent','active'
		FROM (VALUES ('source'),('audio'),('transcript'),('wiki'),('readonly'),('ordinary')) d(id);
		INSERT INTO document_versions(id,tenant_id,document_id,version_number,filename,representation_format,media_type,
			size_bytes,sha256,content_object_id,source,created_by_actor_id)
		SELECT 'v_'||id,tenant_id,id,1,id||'.md','markdown','text/markdown',1,repeat('a',64),'object_'||id,
			'ordinary_upload','actor_agent_a' FROM documents WHERE id IN ('source','audio','transcript');
		INSERT INTO voice_sessions(id,tenant_id,room_id,created_by_actor_id,status,purpose,provider_room_name,participant_identity,closed_at)
		VALUES ('voice_batch','tenant_document_a','room_document_a','actor_human_a','closed','hardware_control','batch','batch',now());
		INSERT INTO capture_sessions(id,tenant_id,room_id,created_by_actor_id,status,voice_session_id,
			source_audio_document_id,source_audio_document_version_id,document_id,document_version_id,
			transcript_document_id,transcript_document_version_id,transcript_start_offset_ms,transcript_end_offset_ms,requested_transcript_start_offset_ms)
		VALUES ('capture_batch','tenant_document_a','room_document_a','actor_human_a','finalized','voice_batch',
			'source','v_source','audio','v_audio','transcript','v_transcript',0,1000,0);
		-- A suspended Wiki binding keeps its Document read-only but no longer hides it from Shared.
		INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,wiki_id,status,role) VALUES
			('page_live','tenant_document_a','wiki','wiki_page','wiki_document_a','active','viewer'),
			('page_paused','tenant_document_a','readonly','wiki_page','wiki_document_a','suspended','viewer');
	`)
	svc := document.New(pool)
	input := document.LibrarySelection{AccountID: "account_document_a", TenantID: "tenant_document_a", View: document.ViewShared}
	tree, err := svc.GetSharedTree(ctx, input.AccountID, input.TenantID)
	if err != nil || len(tree) != 2 {
		t.Fatalf("shared tree=%+v err=%v", tree, err)
	}
	for _, item := range tree {
		if item.Document == nil || (item.DocumentID != "ordinary" && item.DocumentID != "readonly") ||
			!item.Document.Capabilities.Read || item.Document.Capabilities.Delete != (item.DocumentID == "ordinary") {
			t.Fatalf("unexpected visible document: %+v", item.Document)
		}
	}
	folder, err := svc.CreateSharedFolder(ctx, document.SharedFolderInput{AccountID: input.AccountID, TenantID: input.TenantID, Name: "Archive"})
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"source", "audio", "transcript", "wiki"} {
		input.DocumentIDs = []string{"ordinary", id}
		if err := svc.MoveLibraryDocuments(ctx, input, &folder.ID, false); !errors.Is(err, document.ErrNotFound) {
			t.Fatalf("move hidden %s: %v", id, err)
		}
		if err := svc.TrashLibraryDocuments(ctx, input); !errors.Is(err, document.ErrNotFound) {
			t.Fatalf("trash hidden %s: %v", id, err)
		}
	}
	input.DocumentIDs = []string{"ordinary", "readonly"}
	// Check the batch guard independently of the single-file lifecycle's second permission check.
	deletable, err := store.New(pool).LockLibraryDocuments(ctx, store.LockLibraryDocumentsParams{
		TenantID: input.TenantID, AccountID: input.AccountID, ActorID: "actor_human_a",
		DocumentIds: input.DocumentIDs, ScopeKind: "shared", RequireDelete: true,
	})
	if err != nil || len(deletable) != 1 || deletable[0].ID != "ordinary" {
		t.Fatalf("deletable=%+v err=%v", deletable, err)
	}
	if err := svc.TrashLibraryDocuments(ctx, input); !errors.Is(err, document.ErrNotFound) {
		t.Fatalf("trash with a read-only document: %v", err)
	}
	// Moving both from the root also proves no earlier rejection moved or trashed the ordinary file.
	if err := svc.MoveLibraryDocuments(ctx, input, &folder.ID, false); err != nil {
		t.Fatal(err)
	}
	input.SourceFolderID = &folder.ID
	if err := svc.MoveLibraryDocuments(ctx, input, nil, true); err != nil {
		t.Fatal(err)
	}
}

func TestLibraryBatchSharedMappingsAndRollback(t *testing.T) {
	allowParallelIntegrationTest(t)
	ctx := context.Background()
	db, pool := newUnifiedDocumentFixture(t, "")
	if _, err := db.ExecContext(ctx, `
 INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
 SELECT 'batch_agent_'||n,'tenant_document_a','Draft '||n,'blocknote','actor_agent_a','agent','actor_agent_a','agent','active'
 FROM generate_series(1,30) n;
 INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,status)
 SELECT 'binding_'||id,tenant_id,id,'room','room_document_a','active' FROM documents WHERE id LIKE 'batch_agent_%';
 `); err != nil {
		t.Fatal(err)
	}
	svc := document.New(pool)
	input := document.LibrarySelection{AccountID: "account_document_a", TenantID: "tenant_document_a", View: document.ViewShared}
	for i := 1; i <= 30; i++ {
		input.DocumentIDs = append(input.DocumentIDs, fmt.Sprintf("batch_agent_%d", i))
	}
	folder, err := svc.CreateSharedFolder(ctx, document.SharedFolderInput{AccountID: input.AccountID, TenantID: input.TenantID, Name: "Archive"})
	if err != nil {
		t.Fatal(err)
	}
	other, err := svc.CreateFolder(ctx, document.CreateFolderInput{AccountID: input.AccountID, TenantID: input.TenantID, Name: "Personal"})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.MoveLibraryDocuments(ctx, input, &other.ID, false); !errors.Is(err, document.ErrNotFound) {
		t.Fatalf("cross-tree move: %v", err)
	}
	bad := input
	bad.DocumentIDs = []string{input.DocumentIDs[0], "document_human_a"}
	if err := svc.TrashLibraryDocuments(ctx, bad); !errors.Is(err, document.ErrNotFound) {
		t.Fatalf("mixed selection: %v", err)
	}
	if err := svc.MoveLibraryDocuments(ctx, input, &folder.ID, false); err != nil {
		t.Fatal(err)
	}
	if err := svc.TrashLibraryDocuments(ctx, input); !errors.Is(err, document.ErrConflict) {
		t.Fatalf("stale selection: %v", err)
	}
	input.SourceFolderID = &folder.ID
	if err := svc.MoveLibraryDocuments(ctx, input, nil, true); err != nil {
		t.Fatal(err)
	}
	input.SourceFolderID = nil
	// Fail after earlier documents have already changed inside the transaction.
	if _, err := db.ExecContext(ctx, `ALTER TABLE documents ADD CONSTRAINT reject_batch_trash CHECK (id <> 'batch_agent_9' OR status <> 'trashed')`); err != nil {
		t.Fatal(err)
	}
	if err := svc.TrashLibraryDocuments(ctx, input); err == nil {
		t.Fatal("expected the forced write failure")
	}
	var active, jobs int
	err = db.QueryRowContext(ctx, `SELECT count(*), (SELECT count(*) FROM river_job WHERE kind='document.runtime_disconnect' AND args->>'document_id' LIKE 'batch_agent_%')
 FROM documents d JOIN document_placements p ON p.document_id=d.id
 JOIN document_context_bindings b ON b.document_id=d.id
 WHERE d.id LIKE 'batch_agent_%' AND d.status='active' AND d.owner_actor_id='actor_agent_a'
 AND p.scope_kind='shared' AND p.owner_human_actor_id='actor_human_a' AND p.parent_id IS NULL AND b.status='active'`).Scan(&active, &jobs)
	if err != nil || active != 30 || jobs != 0 {
		t.Fatalf("active=%d jobs=%d err=%v", active, jobs, err)
	}
	if _, err := db.ExecContext(ctx, `ALTER TABLE documents DROP CONSTRAINT reject_batch_trash`); err != nil {
		t.Fatal(err)
	}
	if err := svc.TrashLibraryDocuments(ctx, input); err != nil {
		t.Fatal(err)
	}
}
