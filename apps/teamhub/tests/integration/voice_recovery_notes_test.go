package integration_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicetranscription"
)

func TestVoiceRecoveryNotesBeforeArchiveAndFinalMeetingSource(t *testing.T) {
	serialIntegrationTest(t, serialSubprocess)
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg required")
	}
	input := filepath.Join(t.TempDir(), "source.m4a")
	if output, err := exec.CommandContext(t.Context(), ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "12", "-c:a", "aac", input).CombinedOutput(); err != nil {
		t.Fatalf("fixture: %v %s", err, output)
	}
	for _, scenario := range []string{"succeeded", "failed", "offline", "late_notes", "empty_recognition"} {
		t.Run(scenario, func(t *testing.T) {
			verifyRecoveryNotes(t, input, scenario)
		})
	}
}

func verifyRecoveryNotes(t *testing.T, input, scenario string) {
	t.Helper()
	ctx := t.Context()
	outcome := "failed"
	if scenario == "succeeded" || scenario == "late_notes" {
		outcome = "succeeded"
	}
	var notesCalls atomic.Int32
	releaseTitle := make(chan struct{})
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/model-calls" {
			http.NotFound(w, r)
			return
		}
		var req struct {
			Input string `json:"input"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || !strings.Contains(req.Input, "Original words") || !strings.Contains(req.Input, "After gap") || strings.Contains(req.Input, "Private") || strings.Contains(req.Input, "Corrected") {
			t.Errorf("unexpected quick notes input: %q err=%v", req.Input, err)
		}
		if scenario == "late_notes" {
			select {
			case <-releaseTitle:
			case <-ctx.Done():
				return
			}
		}
		notesCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"model":"test","output":{"title":"Live notes","sections":[{"heading":"Plan","bullets":["Original words"]}]}}`)
	}))
	t.Cleanup(model.Close)
	env, alice, root := newHardwareVoiceCaptureEnvWithStorageAndLimitsAndConfig(t, 16<<20, 1<<30, func(cfg *config.Config) { cfg.NodeServicesURL = model.URL }, starting(app.JobQueue), skipping(app.VoiceJobs))
	if _, err := env.pool.Exec(ctx, "UPDATE agent_registrations SET agent_type='anotherme',receives_all_messages=true,represented_human_actor_id='actor_acme_alice' WHERE actor_id='actor_acme_official'"); err != nil {
		t.Fatal(err)
	}
	q := store.New(env.pool)
	direct := requestDirectRoom(alice, env.server.URL, "actor_acme_official")
	if direct.err != nil || direct.roomID == "" {
		t.Fatalf("direct room: %v", direct.err)
	}
	session, err := q.CreateVoiceSession(ctx, store.CreateVoiceSessionParams{Client: "web", ID: "voice_notes", AccountID: "account_alice", RoomID: direct.roomID, ProviderRoomName: "notes", ParticipantIdentity: "speaker", Purpose: "hardware_control"})
	if err != nil {
		t.Fatal(err)
	}
	capture, err := q.CreateLiveKitCaptureSession(ctx, store.CreateLiveKitCaptureSessionParams{ID: "capture_notes", AccountID: "account_alice", RoomID: direct.roomID, VoiceSessionID: session.ID, StartOffsetMs: 5000})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = env.pool.Exec(ctx, "UPDATE capture_sessions SET status='finalizing' WHERE id=$1", capture.ID); err != nil {
		t.Fatal(err)
	}
	for _, speech := range []captureSpeech{
		{ID: "private", Text: "Private", StartOffsetMs: 2000, EndOffsetMs: 3000},
		{ID: "original", Text: "Original words", StartOffsetMs: 8000, EndOffsetMs: 9000},
		{ID: "after_gap", Text: "After gap", StartOffsetMs: 14000, EndOffsetMs: 15000},
	} {
		speech.SessionID, speech.AccountID, speech.RoomID, speech.Kind, speech.NormalizedText = capture.ID, "account_alice", direct.roomID, "speech", speech.Text
		if _, err := createCaptureSpeech(ctx, q, speech); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = env.pool.Exec(ctx, "INSERT INTO capture_transcript_coverage(session_id,stream_id,lane,start_offset_ms,end_offset_ms) VALUES($1,'before','live',5000,8000),($1,'after','live',10000,17000)", capture.ID); err != nil {
		t.Fatal(err)
	}
	if err = q.RecordVoiceTranscriptUncertainty(ctx, store.RecordVoiceTranscriptUncertaintyParams{CaptureSessionID: capture.ID, EventID: "lost", StartOffsetMs: 8000, EndOffsetMs: 10000}); err != nil {
		t.Fatal(err)
	}
	epoch, err := q.CreateVoiceMediaEpoch(ctx, store.CreateVoiceMediaEpochParams{ID: "epoch_notes", VoiceSessionID: session.ID, CaptureSessionID: capture.ID, StagingPrefix: "voice-staging/capture_notes/epoch-0"})
	if err != nil {
		t.Fatal(err)
	}
	recorder := newVoiceRecorderRoom(t, env.pool)
	recorder.record(epoch.StagingPrefix, input, true)
	end := pgtype.Int8{Int64: 12000, Valid: true}
	if _, err = q.SealVoiceMediaEpochAtBoundary(ctx, store.SealVoiceMediaEpochAtBoundaryParams{ID: epoch.ID, PlaylistObjectKey: textForVoiceTest(epoch.StagingPrefix + ".m3u8"), ArchivedThroughMs: end, FinalEndMs: end}); err != nil {
		t.Fatal(err)
	}
	if _, err = q.CreateCaptureMediaRange(ctx, store.CreateCaptureMediaRangeParams{ID: "notes_media", CaptureSessionID: capture.ID, EpochID: textForVoiceTest(epoch.ID), Kind: "media", EndOffsetMs: end.Int64, Reason: "test"}); err != nil {
		t.Fatal(err)
	}
	if err = q.RequestVoiceCaptureMaterialization(ctx, capture.ID); err != nil {
		t.Fatal(err)
	}
	objects, err := artifactstore.NewLocalStore(root, 16<<20)
	if err != nil {
		t.Fatal(err)
	}
	materializer, err := voicemedia.NewHLSMaterializer(env.pool, objects, recorder.staging)
	if err != nil {
		t.Fatal(err)
	}
	documents := document.NewWithObjectStore(env.pool, objects)
	media := voicemedia.NewWithDocuments(env.pool, nil, materializer, documents)
	calls := 0
	media.SetArchiveTranscriber(targetedRecoveryASR(func(context.Context, []byte) ([]voicetranscription.StreamingResult, error) {
		calls++
		if scenario == "empty_recognition" {
			return nil, nil
		}
		if outcome == "failed" || calls < 3 {
			return nil, voicetranscription.ErrProviderTimeout
		}
		return []voicetranscription.StreamingResult{{Text: "Corrected words", StartMS: 3000, EndMS: 4000, Final: true}}, nil
	}), nil) // Local-only services can publish recovered speech without a normalizer.
	wantCalls := 3
	if scenario == "offline" {
		wantCalls = 0
		media.SetArchiveTranscriber(voicetranscription.NewKeyedSonioxTranscriber(func(context.Context) (string, error) {
			return "", nil
		}, voicetranscription.SonioxConfig{}), strings.TrimSpace)
	}
	materialize := voicemedia.CaptureMaterializeArgs{CaptureSessionID: capture.ID}
	completion := voicemedia.CaptureCompletionArgs{CaptureSessionID: capture.ID}
	recoverJob := voicemedia.TranscriptRecoveryArgs{CaptureSessionID: capture.ID}
	if _, err := media.RunJobStepForTest(ctx, materialize); err != nil {
		t.Fatal(err)
	}
	requireVoiceJobQueued(t, env.pool, completion, "starting live notes")
	requireVoiceJobQueued(t, env.pool, recoverJob, "scheduling recovery")
	complete := func() {
		t.Helper()
		if next, err := env.application.CompleteCaptureForTest(ctx, capture.ID); err != nil || next != voicemedia.JobDone {
			t.Fatalf("completion: next=%v err=%v", next, err)
		}
	}
	waitForNotes := func() {
		t.Helper()
		complete()
		complete()
		deadline := time.Now().Add(10 * time.Second)
		for liveKitCaptureForTest(t, q, capture.ID).QuickNotesState.String != "ready" {
			if time.Now().After(deadline) {
				t.Fatal("quick notes did not arrive")
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
	if scenario != "late_notes" {
		waitForNotes()
	}
	if row := liveKitCaptureForTest(t, q, capture.ID); row.Status != "recovering" || row.TranscriptDocumentID.Valid || calls != 0 {
		t.Fatal("premature archive publication")
	}
	for attempt := 1; attempt <= 3; attempt++ {
		next, err := media.RunJobStepForTest(ctx, recoverJob)
		if attempt < 3 {
			if err == nil || next != []time.Duration{5 * time.Second, 15 * time.Second}[attempt-1] {
				t.Fatalf("attempt %d did not schedule another run", attempt)
			}
			if _, err = media.RunJobStepForTest(ctx, materialize); err != nil {
				t.Fatal(err)
			}
			if row := liveKitCaptureForTest(t, q, capture.ID); row.Status != "recovering" || row.TranscriptRecoveryFailures != int32(attempt) {
				t.Fatal("premature delivery or lost budget")
			}
			makeRecoveryDue(t, env, capture.ID)
		} else if next != voicemedia.JobDone || (err == nil) != (outcome == "succeeded") {
			t.Fatalf("outcome=%s next=%v err=%v", outcome, next, err)
		}
	}
	if _, err = q.RetryVoiceTranscriptRecovery(ctx, store.RetryVoiceTranscriptRecoveryParams{CaptureSessionID: capture.ID, AccountID: "account_alice"}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatal("legacy retry reset a settled recovery")
	}
	if _, err = media.RunJobStepForTest(ctx, recoverJob); err != nil || calls != wantCalls {
		t.Fatalf("calls=%d err=%v", calls, err)
	}
	requireVoiceJobQueued(t, env.pool, materialize, "settling recovery")
	if _, err = media.RunJobStepForTest(ctx, materialize); err != nil {
		t.Fatal(err)
	}
	if current, err := media.GetCapture(ctx, "account_alice", capture.ID); err != nil || current.Status != "recovering" {
		t.Fatalf("file delivery blocked the next recording: status=%s err=%v", current.Status, err)
	}
	// Memory may already have scanned the finalized transcript without its title.
	var scannedAt time.Time
	if scenario == "late_notes" {
		complete()
		if err := env.pool.QueryRow(ctx, "SELECT clock_timestamp() FROM memory_source.subject_recordings WHERE capture_id=$1 AND title IS NULL", capture.ID).Scan(&scannedAt); err != nil {
			t.Fatal(err)
		}
		close(releaseTitle)
	}
	waitForNotes()
	if scenario == "late_notes" {
		if n := countRows(t, env, "SELECT count(*) FROM memory_source.subject_recordings WHERE capture_id=$1 AND title='Live notes' AND ready_at >= $2", capture.ID, scannedAt); n != 1 {
			t.Fatalf("incremental title updates=%d", n)
		}
	} else if n := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id=$1 AND segments @> '[{"type":"document","presentation":"card","capture_id":"capture_notes"}]'`, direct.roomID); n != 1 {
		t.Fatalf("separate recording deliveries=%d", n)
	}
	row := liveKitCaptureForTest(t, q, capture.ID)
	if row.Status != "finalized" || row.TranscriptRecoveryStatus.String != outcome || (outcome == "failed" && row.TranscriptRecoveryFailures != 3) || row.TranscriptRecoveredAt.Valid != (outcome == "succeeded") || row.QuickNotesState.String != "ready" || notesCalls.Load() != 1 {
		t.Fatalf("inconsistent delivery: %s %s calls=%d", row.Status, row.TranscriptRecoveryStatus.String, notesCalls.Load())
	}
	if n := countRows(t, env, `SELECT count(*) FROM messages WHERE room_id=$1 AND segments @> '[{"type":"meeting_notes","capture_id":"capture_notes"}]'`, direct.roomID); n != 1 {
		t.Fatalf("quick notes cards=%d", n)
	}
	var versionID string
	if err = env.pool.QueryRow(ctx, "SELECT transcript_version_id FROM memory_source.finalized_meetings WHERE id=$1", capture.ID).Scan(&versionID); err != nil {
		t.Fatal(err)
	}
	content, err := documents.GetVersionContent(ctx, "account_alice", versionID)
	if err != nil {
		t.Fatal(err)
	}
	file, err := objects.Open(ctx, content.ObjectKey)
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(file)
	if closeErr := file.Close(); closeErr != nil {
		t.Fatal(closeErr)
	}
	text := string(body)
	if err != nil || !strings.Contains(text, "After gap") || strings.Contains(text, "Private") ||
		strings.Contains(text, "Corrected words") != (outcome == "succeeded") || strings.Contains(text, "Original words") != (outcome == "failed") ||
		strings.Contains(text, "[00:00:03 - 00:00:05]") != (outcome == "failed") {
		t.Fatalf("meeting source=%q err=%v", text, err)
	}
}
