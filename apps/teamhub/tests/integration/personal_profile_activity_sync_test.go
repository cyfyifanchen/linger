package integration_test

import (
	"context"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/personalprofile"
)

type fakeActivitySyncer func(context.Context, personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error)

func (f fakeActivitySyncer) SyncFromActivity(ctx context.Context, input personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error) {
	return f(ctx, input)
}

func seedOnlineAnotherMeForActivitySync(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	ctx := t.Context()
	for _, stmt := range []string{
		`INSERT INTO local_computers(computer_id,display_name,status,owner_tenant_id,owner_actor_id,runtime_inventory,workspace_grants,runtime_diagnostics,last_seen_at)
		 VALUES('computer_activity_sync','Activity Mac','online','tenant_acme','actor_acme_alice','["codex"]','[]','[]',now() - interval '5 seconds')
		 ON CONFLICT (computer_id) DO UPDATE SET status='online', removed_at=NULL, last_seen_at=excluded.last_seen_at`,
		`INSERT INTO actors(id,tenant_id,kind,display_name,handle)
		 VALUES('actor_acme_alice_anotherme','tenant_acme','agent','Alice AnotherMe','@alice-anotherme')
		 ON CONFLICT (id) DO NOTHING`,
		`INSERT INTO agent_registrations(
			actor_id,tenant_id,agent_management_id,status,description,instructions,
			runtime_model,created_by_actor_id,visibility_scope,agent_type,represented_human_actor_id,
			computer_id,local_runtime_type,workspace_grant_id
		) VALUES(
			'actor_acme_alice_anotherme','tenant_acme','mgmt_alice_anotherme','active','Delegate','Help Alice',
			'openai/gpt-5.4','actor_acme_alice','sponsor','anotherme','actor_acme_alice',
			'computer_activity_sync','codex','grant_files'
		)`,
	} {
		if _, err := pool.Exec(ctx, stmt); err != nil {
			t.Fatal(err)
		}
	}
}

func insertUserMemoryRevision(t *testing.T, pool *pgxpool.Pool, version int, source, sectionsJSON, markdown string, baseProfileRevisionID *string) {
	t.Helper()
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO user_memory_revisions(tenant_id,owner_actor_id,version,sections,markdown,base_profile_revision_id,change_note,source,evidence)
		VALUES('tenant_acme','actor_acme_alice',$1,$2::jsonb,$3,$4,'sync test',$5,'[]'::jsonb)
	`, version, sectionsJSON, markdown, baseProfileRevisionID, source); err != nil {
		t.Fatal(err)
	}
}

func clearActivitySyncCooldown(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	if _, err := pool.Exec(t.Context(), `
		UPDATE river_job
		SET finalized_at = now() - interval '2 hours'
		WHERE kind = 'personal_profile.activity_sync'
		  AND finalized_at IS NOT NULL
	`); err != nil {
		t.Fatal(err)
	}
}

func TestPersonalProfileActivitySyncColdStartAndDurableWatermarks(t *testing.T) {
	allowParallelIntegrationTest(t)
	ctx := t.Context()
	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	seedOnlineAnotherMeForActivitySync(t, pool)

	var calls atomic.Int32
	var handler func(personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error)
	service := personalprofile.New(pool, nil, nil, personalprofile.Options{
		ActivitySyncer: fakeActivitySyncer(func(_ context.Context, req personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error) {
			calls.Add(1)
			return handler(req)
		}),
	})
	register := func(workers *river.Workers) {
		personalprofile.AddActivitySyncWorker(workers, service)
	}

	// 1. Cold-start daily revision seeding only the display name (initialUserMemory)
	// advances durable watermark without calling the model or looping.
	insertUserMemoryRevision(t, pool, 1, "daily", `{"profile":[{"text":"alice","date":"2026-12-01"}]}`, "# Memory\n\n## Profile\n- alice [2026-12-01]\n", nil)
	if err := service.EnqueuePendingActivitySyncs(ctx); err != nil {
		t.Fatal(err)
	}
	if err := runJobsOnce(ctx, pool, register, "personal_profile.activity_sync"); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 0 {
		t.Fatalf("expected 0 model calls for name-only cold-start daily revision, got %d", calls.Load())
	}
	var syncedVersion int
	if err := pool.QueryRow(ctx, `SELECT synced_memory_version FROM personal_profile_activity_sync_state WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice'`).Scan(&syncedVersion); err != nil {
		t.Fatal(err)
	}
	if syncedVersion != 1 {
		t.Fatalf("synced_memory_version = %d, want 1", syncedVersion)
	}
	clearActivitySyncCooldown(t, pool)
	if err := service.EnqueuePendingActivitySyncs(ctx); err != nil {
		t.Fatal(err)
	}
	var available int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM river_job WHERE kind='personal_profile.activity_sync' AND state='available'`).Scan(&available); err != nil {
		t.Fatal(err)
	}
	if available != 0 {
		t.Fatalf("expected 0 jobs enqueued after advancing cold-start watermark, got %d", available)
	}

	if _, err := pool.Exec(ctx, `UPDATE accounts SET generation_language='zh-CN' WHERE id='account_alice'`); err != nil {
		t.Fatal(err)
	}
	// 2. Cold-start tentative daily edit with changed=false advances watermark
	// without creating a Profile Revision or spinning on the next sweep.
	insertUserMemoryRevision(t, pool, 2, "daily",
		`{"profile":[{"text":"alice","date":"2026-12-01"}],"interests":[{"text":"Mentions hiking","date":"2026-12-02"}]}`,
		"# Memory\n\n## Interests\n- Mentions hiking [2026-12-02]\n", nil)
	handler = func(req personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error) {
		if req.OutputLanguage != "zh-CN" || req.RevisionID != "" || len(req.MemoryDelta) != 1 || req.MemoryDelta[0].Text != "Mentions hiking" {
			t.Fatalf("unexpected cold-start request: revision=%q delta=%+v", req.RevisionID, req.MemoryDelta)
		}
		return personalprofile.ActivitySyncResult{Changed: false, Profile: req.BaselineProfile}, nil
	}
	if err := service.EnqueuePendingActivitySyncs(ctx); err != nil {
		t.Fatal(err)
	}
	if err := runJobsOnce(ctx, pool, register, "personal_profile.activity_sync"); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 1 {
		t.Fatalf("expected 1 model call, got %d", calls.Load())
	}
	if err := pool.QueryRow(ctx, `SELECT synced_memory_version FROM personal_profile_activity_sync_state WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice'`).Scan(&syncedVersion); err != nil {
		t.Fatal(err)
	}
	if syncedVersion != 2 {
		t.Fatalf("synced_memory_version = %d, want 2", syncedVersion)
	}
	var currents int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM personal_profile_currents WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice'`).Scan(&currents); err != nil {
		t.Fatal(err)
	}
	if currents != 0 {
		t.Fatalf("expected no personal_profile_currents row after changed=false, got %d", currents)
	}
	clearActivitySyncCooldown(t, pool)
	if err := service.EnqueuePendingActivitySyncs(ctx); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM river_job WHERE kind='personal_profile.activity_sync' AND state='available'`).Scan(&available); err != nil {
		t.Fatal(err)
	}
	if available != 0 {
		t.Fatalf("expected 0 jobs enqueued after cold-start changed=false, got %d", available)
	}

	// 3. Cold-start durable edit publishes a partial Profile with syncMemory=false
	// and advances v3.base_profile_revision_id from NULL to the new revision.
	insertUserMemoryRevision(t, pool, 3, "daily",
		`{"profile":[{"text":"alice","date":"2026-12-01"}],"interests":[{"text":"Mentions hiking","date":"2026-12-02"}],"career":[{"text":"Staff engineer at Acme","date":"2026-12-03"}]}`,
		"# Memory\n\n## Career\n- Staff engineer at Acme [2026-12-03]\n", nil)
	handler = func(req personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error) {
		doc := req.BaselineProfile
		doc.Background.Overview = "Alice is a staff engineer at Acme."
		return personalprofile.ActivitySyncResult{Changed: true, ChangeSummary: "Initial chat profile.", Profile: doc}, nil
	}
	if err := service.EnqueuePendingActivitySyncs(ctx); err != nil {
		t.Fatal(err)
	}
	if err := runJobsOnce(ctx, pool, register, "personal_profile.activity_sync"); err != nil {
		t.Fatal(err)
	}
	var newRevID, promptVersion, language string
	if err := pool.QueryRow(ctx, `
		SELECT c.revision_id, r.prompt_version, r.language
		FROM personal_profile_currents c
		JOIN personal_profile_revisions r ON r.id = c.revision_id
		WHERE c.tenant_id='tenant_acme' AND c.owner_actor_id='actor_acme_alice'
	`).Scan(&newRevID, &promptVersion, &language); err != nil {
		t.Fatal(err)
	}
	if language != "zh-CN" {
		t.Fatalf("cold-start revision language = %q", language)
	}
	if promptVersion != personalprofile.ActivitySyncPromptVersion {
		t.Fatalf("prompt_version = %q, want %q", promptVersion, personalprofile.ActivitySyncPromptVersion)
	}
	var echoJobs int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM river_job WHERE kind='personal_profile.memory_sync'`).Scan(&echoJobs); err != nil {
		t.Fatal(err)
	}
	if echoJobs != 0 {
		t.Fatalf("expected 0 memory_sync echo jobs for activity sync publish, got %d", echoJobs)
	}
	var baseProfileRev *string
	if err := pool.QueryRow(ctx, `SELECT base_profile_revision_id FROM user_memory_revisions WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice' AND version=3`).Scan(&baseProfileRev); err != nil {
		t.Fatal(err)
	}
	if baseProfileRev == nil || *baseProfileRev != newRevID {
		t.Fatalf("v3 base_profile_revision_id = %v, want %q", baseProfileRev, newRevID)
	}
}

func TestPersonalProfileActivitySyncGuardsSnapshotDiffAndConcurrentChain(t *testing.T) {
	allowParallelIntegrationTest(t)
	ctx := t.Context()
	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	seedOnlineAnotherMeForActivitySync(t, pool)

	seedDoc := func(overview string) string {
		return fmt.Sprintf(`{"name":"Alice","background":{"overview":%q,"points":[],"timeline":[]},"communication_style":{"overview":"Direct.","points":[]},"working_style":{"overview":"","points":[]},"preferences":{"overview":"","points":[]},"writing_style":{"overview":"","points":[]}}`, overview)
	}
	t0 := time.Now().UTC().Add(-2 * time.Hour)
	for _, row := range []struct {
		id, prompt, overview string
		createdAt            time.Time
	}{
		{"rev_1", "user-profile-v1", "Initial.", t0},
		{"rev_2", "human-edit-v1", "Manual edit.", t0.Add(time.Minute)},
	} {
		if _, err := pool.Exec(ctx, `
			INSERT INTO personal_profile_revisions(id,tenant_id,owner_actor_id,prompt_version,markdown,profile,created_at)
			VALUES($1,'tenant_acme','actor_acme_alice',$2,'# Alice',$3::jsonb,$4)
		`, row.id, row.prompt, seedDoc(row.overview), row.createdAt); err != nil {
			t.Fatal(err)
		}
	}
	for _, stmt := range []string{
		`INSERT INTO personal_profile_currents(tenant_id,owner_actor_id,revision_id) VALUES('tenant_acme','actor_acme_alice','rev_2')`,
		`INSERT INTO personal_profile_activity_sync_state(tenant_id,owner_actor_id,synced_memory_version) VALUES('tenant_acme','actor_acme_alice',1)`,
	} {
		if _, err := pool.Exec(ctx, stmt); err != nil {
			t.Fatal(err)
		}
	}
	rev1 := "rev_1"
	insertUserMemoryRevision(t, pool, 1, "profile", `{}`, "# Memory\n", &rev1)
	insertUserMemoryRevision(t, pool, 2, "daily", `{"career":[{"text":"Joined Acme","date":"2026-12-03"}]}`, "# Memory\n\n## Career\n- Joined Acme [2026-12-03]\n", &rev1)
	// v3 is an unrelated source='profile' write: snapshot diff MUST preserve v2's Joined Acme while subtracting v3's writing preference.
	insertUserMemoryRevision(t, pool, 3, "profile",
		`{"career":[{"text":"Joined Acme","date":"2026-12-03"}],"communication_and_working_style":[{"text":"Prefers bullets","date":"2026-12-03"}]}`,
		"# Memory\n\n## Career\n- Joined Acme [2026-12-03]\n", &rev1)

	var handler func(personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error)
	service := personalprofile.New(pool, nil, nil, personalprofile.Options{
		ActivitySyncer: fakeActivitySyncer(func(_ context.Context, req personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error) {
			return handler(req)
		}),
	})
	register := func(workers *river.Workers) {
		personalprofile.AddActivitySyncWorker(workers, service)
	}

	// 1. Pending Profile-to-memory sync guard + unrelated profile echo preservation:
	// - Model receives ONLY "Joined Acme" (not "Prefers bullets").
	// - Because rev_2 (human-edit-v1) exists after rev_1, v3.base_profile_revision_id
	//   MUST remain rev_1 (never swallow pending rev_2 memory_sync).
	handler = func(req personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error) {
		if req.BaselineLanguage != "" || req.OutputLanguage != "en" {
			t.Fatalf("legacy baseline %q -> %q", req.BaselineLanguage, req.OutputLanguage)
		}
		if len(req.MemoryDelta) != 1 || req.MemoryDelta[0].Text != "Joined Acme" {
			t.Fatalf("expected only Joined Acme after subtracting profile echo, got %+v", req.MemoryDelta)
		}
		doc := req.BaselineProfile
		doc.Background.Overview = "Manual edit. Alice joined Acme."
		return personalprofile.ActivitySyncResult{Changed: true, ChangeSummary: "Added Acme.", Profile: doc}, nil
	}
	if err := service.EnqueuePendingActivitySyncs(ctx); err != nil {
		t.Fatal(err)
	}
	if err := runJobsOnce(ctx, pool, register, "personal_profile.activity_sync"); err != nil {
		t.Fatal(err)
	}
	var rev3 string
	if err := pool.QueryRow(ctx, `SELECT revision_id FROM personal_profile_currents WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice'`).Scan(&rev3); err != nil {
		t.Fatal(err)
	}
	var v3Base string
	if err := pool.QueryRow(ctx, `SELECT base_profile_revision_id FROM user_memory_revisions WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice' AND version=3`).Scan(&v3Base); err != nil {
		t.Fatal(err)
	}
	if v3Base != "rev_1" {
		t.Fatalf("v3 base_profile_revision_id = %q, want rev_1 so pending rev_2 human edit is not swallowed", v3Base)
	}

	// 2. Channel 2 style-only run + concurrent daily memory revision v4:
	// - synced_memory_version stays at 3 (v4 is NOT skipped).
	// - Set v3 and v4's base_profile_revision_id to rev_2 (human-edit-v1,
	//   immediately preceding rev3 which is activity-sync-v1) so baseMatches
	//   (rev_2 == rev3) is false and commitActivitySync must exercise
	//   HasPendingNonActivityProfileRevisionsSince("rev_2") == false to catch up
	//   across rev3 to rev4.
	rev2 := "rev_2"
	if _, err := pool.Exec(ctx, `UPDATE user_memory_revisions SET base_profile_revision_id=$1 WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice' AND version=3`, rev2); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,direct_human_actor_id,direct_agent_actor_id)
		VALUES('room_activity_style_direct','tenant_acme','Alice Direct','actor_acme_alice','actor_acme_alice','actor_acme_alice_anotherme')
	`); err != nil {
		t.Fatal(err)
	}
	longMsg := strings.Repeat("Please keep the architecture summary crisp and actionable. ", 3)
	for i := 0; i < personalprofile.StyleWeeklyMinCount; i++ {
		if _, err := pool.Exec(ctx, `
			INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,created_at)
			VALUES($1,'tenant_acme','room_activity_style_direct','actor_acme_alice',$2,jsonb_build_array(jsonb_build_object('type','text','content',$2::text)),'conversation',$3)
		`, fmt.Sprintf("msg_style_%d", i), longMsg, time.Now().UTC().Add(-time.Duration(20-i)*time.Minute)); err != nil {
			t.Fatal(err)
		}
	}
	clearActivitySyncCooldown(t, pool)
	handler = func(req personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error) {
		if req.BaselineLanguage != "en" || req.OutputLanguage != "en" {
			t.Fatalf("tagged baseline %q -> %q", req.BaselineLanguage, req.OutputLanguage)
		}
		if len(req.MemoryDelta) != 0 || len(req.HumanMessages) != personalprofile.StyleWeeklyMinCount {
			t.Fatalf("expected style-only run with %d messages, got delta=%d msgs=%d",
				personalprofile.StyleWeeklyMinCount, len(req.MemoryDelta), len(req.HumanMessages))
		}
		// Simulate nightly dreaming committing v4 concurrently while model runs.
		insertUserMemoryRevision(t, pool, 4, "daily",
			`{"career":[{"text":"Joined Acme","date":"2026-12-03"}],"communication_and_working_style":[{"text":"Prefers bullets","date":"2026-12-03"}],"interests":[{"text":"Likes bouldering","date":"2026-12-04"}]}`,
			"# Memory\n\n## Interests\n- Likes bouldering [2026-12-04]\n", &rev2)
		doc := req.BaselineProfile
		doc.WritingStyle.Overview = "Alice writes concise, action-oriented messages."
		return personalprofile.ActivitySyncResult{Changed: true, ChangeSummary: "Added writing style.", Profile: doc}, nil
	}
	if err := service.EnqueuePendingActivitySyncs(ctx); err != nil {
		t.Fatal(err)
	}
	if err := runJobsOnce(ctx, pool, register, "personal_profile.activity_sync"); err != nil {
		t.Fatal(err)
	}
	if rev3 == rev2 {
		t.Fatalf("expected rev3 to differ from rev_2")
	}
	var rev4 string
	if err := pool.QueryRow(ctx, `SELECT revision_id FROM personal_profile_currents WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice'`).Scan(&rev4); err != nil {
		t.Fatal(err)
	}
	var syncedMem int
	var syncedStyle *time.Time
	if err := pool.QueryRow(ctx, `SELECT synced_memory_version, synced_style_at FROM personal_profile_activity_sync_state WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice'`).Scan(&syncedMem, &syncedStyle); err != nil {
		t.Fatal(err)
	}
	if syncedMem != 3 || syncedStyle == nil {
		t.Fatalf("after concurrent v4 style sync: synced_memory_version=%d (want 3) synced_style_at=%v (want non-nil)", syncedMem, syncedStyle)
	}
	var v4Base string
	if err := pool.QueryRow(ctx, `SELECT base_profile_revision_id FROM user_memory_revisions WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice' AND version=4`).Scan(&v4Base); err != nil {
		t.Fatal(err)
	}
	if v4Base != rev4 {
		t.Fatalf("v4 base_profile_revision_id = %q, want %q (caught up across activity-sync-v1)", v4Base, rev4)
	}

	// 3. Partial rollback across v4 (+bouldering), v5 (+pottery), v6 (rollback to v4):
	// net diff MUST emit ONLY +bouldering (surviving fact) and omit +pottery.
	insertUserMemoryRevision(t, pool, 5, "daily",
		`{"career":[{"text":"Joined Acme","date":"2026-12-03"}],"communication_and_working_style":[{"text":"Prefers bullets","date":"2026-12-03"}],"interests":[{"text":"Likes bouldering","date":"2026-12-04"},{"text":"Tried pottery","date":"2026-12-04"}]}`,
		"# Memory\n", &rev4)
	insertUserMemoryRevision(t, pool, 6, "rollback",
		`{"career":[{"text":"Joined Acme","date":"2026-12-03"}],"communication_and_working_style":[{"text":"Prefers bullets","date":"2026-12-03"}],"interests":[{"text":"Likes bouldering","date":"2026-12-04"}]}`,
		"# Memory\n", &rev4)
	clearActivitySyncCooldown(t, pool)
	handler = func(req personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error) {
		if len(req.MemoryDelta) != 1 || req.MemoryDelta[0].Text != "Likes bouldering" {
			t.Fatalf("expected partial rollback to preserve Likes bouldering and drop Tried pottery, got %+v", req.MemoryDelta)
		}
		doc := req.BaselineProfile
		doc.Preferences.Overview = "Alice enjoys bouldering."
		return personalprofile.ActivitySyncResult{Changed: true, ChangeSummary: "Added bouldering.", Profile: doc}, nil
	}
	if err := service.EnqueuePendingActivitySyncs(ctx); err != nil {
		t.Fatal(err)
	}
	if err := runJobsOnce(ctx, pool, register, "personal_profile.activity_sync"); err != nil {
		t.Fatal(err)
	}
	var rev5 string
	if err := pool.QueryRow(ctx, `SELECT revision_id FROM personal_profile_currents WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice'`).Scan(&rev5); err != nil {
		t.Fatal(err)
	}
	var v6Base string
	if err := pool.QueryRow(ctx, `SELECT base_profile_revision_id FROM user_memory_revisions WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice' AND version=6`).Scan(&v6Base); err != nil {
		t.Fatal(err)
	}
	if v6Base != rev5 {
		t.Fatalf("v6 base_profile_revision_id = %q, want %q", v6Base, rev5)
	}

	// 4. CAS conflict snooze: a concurrent Profile revision while the model runs
	// snoozes the job instead of overwriting the concurrent edit.
	insertUserMemoryRevision(t, pool, 7, "daily",
		`{"career":[{"text":"Joined Acme","date":"2026-12-03"}],"communication_and_working_style":[{"text":"Prefers bullets","date":"2026-12-03"}],"interests":[{"text":"Likes bouldering","date":"2026-12-04"},{"text":"Enjoys running","date":"2026-12-05"}]}`,
		"# Memory\n", &rev5)
	clearActivitySyncCooldown(t, pool)
	handler = func(req personalprofile.ActivitySyncRequest) (personalprofile.ActivitySyncResult, error) {
		if _, execErr := pool.Exec(ctx, `
			INSERT INTO personal_profile_revisions(id,tenant_id,owner_actor_id,prompt_version,markdown,profile)
			VALUES('rev_concurrent','tenant_acme','actor_acme_alice','human-edit-v1','# Alice',`+"'"+seedDoc("Concurrent edit.")+"'"+`::jsonb)
		`); execErr != nil {
			t.Fatal(execErr)
		}
		if _, execErr := pool.Exec(ctx, `UPDATE personal_profile_currents SET revision_id='rev_concurrent' WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice'`); execErr != nil {
			t.Fatal(execErr)
		}
		doc := req.BaselineProfile
		doc.Preferences.Overview = "Alice enjoys bouldering and running."
		return personalprofile.ActivitySyncResult{Changed: true, ChangeSummary: "Added running.", Profile: doc}, nil
	}
	if err := service.EnqueuePendingActivitySyncs(ctx); err != nil {
		t.Fatal(err)
	}
	if err := runJobsOnce(ctx, pool, register, "personal_profile.activity_sync"); err != nil {
		t.Fatal(err)
	}
	var currentAfterCAS string
	if err := pool.QueryRow(ctx, `SELECT revision_id FROM personal_profile_currents WHERE tenant_id='tenant_acme' AND owner_actor_id='actor_acme_alice'`).Scan(&currentAfterCAS); err != nil {
		t.Fatal(err)
	}
	if currentAfterCAS != "rev_concurrent" {
		t.Fatalf("current revision = %q, want rev_concurrent preserved on CAS conflict", currentAfterCAS)
	}
	var snoozed int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM river_job WHERE kind='personal_profile.activity_sync' AND state='scheduled'`).Scan(&snoozed); err != nil {
		t.Fatal(err)
	}
	if snoozed != 1 {
		t.Fatalf("expected 1 snoozed (scheduled) job after CAS conflict, got %d", snoozed)
	}
}
