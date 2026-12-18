package voicemedia

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicetranscription"
)

func TestCaptureProjectionWaitsForTranscriptAndMessageTransaction(t *testing.T) {
	record := store.CaptureSession{Status: "finalized", DocumentVersionID: pgtype.Text{String: "audio-version", Valid: true}}
	if got := captureModel(record, store.VoiceMediaEpoch{}); got.Status != "finalizing" {
		t.Fatalf("status=%s", got.Status)
	}
	record.TranscriptDocumentVersionID = pgtype.Text{String: "transcript-version", Valid: true}
	if got := captureModel(record, store.VoiceMediaEpoch{}); got.Status != "finalized" || got.TranscriptDocumentVersionID != "transcript-version" {
		t.Fatalf("completion projection=%+v", got)
	}
}

func TestCaptureProjectionReportsTranscriptRecoveryAttempt(t *testing.T) {
	for _, tc := range []struct {
		status   string
		failures int32
		want     int64
	}{
		{"pending", 0, 1},
		{"running", 1, 2},
		{"pending", 2, 3},
		{"succeeded", 2, 3},
		{"failed", 1, 1},
		{"failed", 8, 3},
	} {
		record := store.CaptureSession{
			Status:                     "recovering",
			TranscriptRecoveryStatus:   pgtype.Text{String: tc.status, Valid: true},
			TranscriptRecoveryFailures: tc.failures,
			TranscriptRecoveryTotalMs:  pgtype.Int8{Int64: 1000, Valid: true},
		}
		model := captureModel(record, store.VoiceMediaEpoch{})
		if model.TranscriptRecoveryAttempt != tc.want || model.TranscriptRecoveryMaxAttempts != transcriptRecoveryFailureBudget {
			t.Fatalf("%s after %d failures: attempt=%d of %d, want %d of %d", tc.status, tc.failures, model.TranscriptRecoveryAttempt, model.TranscriptRecoveryMaxAttempts, tc.want, transcriptRecoveryFailureBudget)
		}
	}
}

func TestCaptureProjectionPreservesRequestedStartBeforeMediaAlignment(t *testing.T) {
	for _, requested := range []int64{0, 2000} {
		record := store.CaptureSession{
			Status:                           "recording",
			CreatedAt:                        pgtype.Timestamptz{Time: time.UnixMilli(9000), Valid: true},
			TranscriptStartOffsetMs:          pgtype.Int8{Int64: 9000, Valid: true},
			RequestedTranscriptStartOffsetMs: requested,
		}
		model := captureModel(record, store.VoiceMediaEpoch{})
		if model.RequestedStartOffsetMS != requested {
			t.Fatalf("requested start was replaced by the media start: want=%d", requested)
		}
		if model.CreatedAt != record.CreatedAt.Time {
			t.Fatal("media-aligned creation time changed")
		}
	}
}

func TestIssuePublisherGrantRecreatesSessionBeforeMintingCredential(t *testing.T) {
	provider := &publisherGrantProvider{}
	var activatedID string
	service := &Service{
		provider: provider,
		activateSession: func(_ context.Context, id string) (store.VoiceSession, error) {
			activatedID = id
			provider.calls = append(provider.calls, "activate")
			return store.VoiceSession{ID: id, Status: "connected"}, nil
		},
	}
	record := store.VoiceSession{
		ID:                  "voice-session-1",
		Status:              "reconnecting",
		LastFailureCode:     pgtype.Text{String: "provider_unavailable", Valid: true},
		ProviderRoomName:    "voice-voice-session-1",
		ParticipantIdentity: "publisher-voice-session-1",
	}

	grant, err := service.issuePublisherGrant(t.Context(), record, 4)
	if err != nil {
		t.Fatal(err)
	}
	if grant.Generation != 4 {
		t.Fatalf("grant generation=%d want=4", grant.Generation)
	}
	if activatedID != record.ID {
		t.Fatalf("activated session=%q want=%q", activatedID, record.ID)
	}
	if !reflect.DeepEqual(provider.calls, []string{"ensure", "activate", "grant"}) {
		t.Fatalf("provider calls=%v want=[ensure activate grant]", provider.calls)
	}
}

func TestIssuePublisherGrantAllowsAlreadyConnectedSessionOnActivateNoRows(t *testing.T) {
	provider := &publisherGrantProvider{}
	service := &Service{
		provider: provider,
		activateSession: func(context.Context, string) (store.VoiceSession, error) {
			provider.calls = append(provider.calls, "activate")
			return store.VoiceSession{}, pgx.ErrNoRows
		},
	}
	record := store.VoiceSession{
		ID:                  "voice-session-connected",
		Status:              "connected",
		ProviderRoomName:    "voice-voice-session-connected",
		ParticipantIdentity: "publisher-voice-session-connected",
	}

	grant, err := service.issuePublisherGrant(t.Context(), record, 2)
	if err != nil {
		t.Fatal(err)
	}
	if grant.Generation != 2 {
		t.Fatalf("grant generation=%d want=2", grant.Generation)
	}
	if !reflect.DeepEqual(provider.calls, []string{"ensure", "activate", "grant"}) {
		t.Fatalf("provider calls=%v want=[ensure activate grant]", provider.calls)
	}
}

func TestIssuePublisherGrantDoesNotMintCredentialWhenActivateFails(t *testing.T) {
	provider := &publisherGrantProvider{}
	service := &Service{
		provider: provider,
		activateSession: func(context.Context, string) (store.VoiceSession, error) {
			provider.calls = append(provider.calls, "activate")
			return store.VoiceSession{}, pgx.ErrNoRows
		},
	}
	record := store.VoiceSession{
		ID:                  "voice-session-closing",
		Status:              "reconnecting",
		LastFailureCode:     pgtype.Text{String: "runtime_dispatch_unavailable", Valid: true},
		ProviderRoomName:    "voice-voice-session-closing",
		ParticipantIdentity: "publisher-voice-session-closing",
	}

	_, err := service.issuePublisherGrant(t.Context(), record, 3)
	if !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("issuePublisherGrant() error=%v want pgx.ErrNoRows", err)
	}
	if !reflect.DeepEqual(provider.calls, []string{"ensure", "activate"}) {
		t.Fatalf("provider calls=%v want=[ensure activate]", provider.calls)
	}
}

func TestIssuePublisherGrantDoesNotMintCredentialWhenSessionRestoreFails(t *testing.T) {
	provider := &publisherGrantProvider{ensureErr: errors.New("restore failed")}
	service := &Service{
		provider: provider,
		activateSession: func(context.Context, string) (store.VoiceSession, error) {
			provider.calls = append(provider.calls, "activate")
			return store.VoiceSession{}, nil
		},
	}

	_, err := service.issuePublisherGrant(t.Context(), store.VoiceSession{}, 1)
	if !errors.Is(err, ErrProviderUnavailable) {
		t.Fatalf("issuePublisherGrant() error=%v want ErrProviderUnavailable", err)
	}
	if !reflect.DeepEqual(provider.calls, []string{"ensure"}) {
		t.Fatalf("provider calls=%v want=[ensure]", provider.calls)
	}
}

func TestActiveVoiceSessionConstraintIsAProductConflict(t *testing.T) {
	authSessionConflict := &pgconn.PgError{
		Code: "23505", ConstraintName: "voice_sessions_active_auth_session_idx",
	}
	if !isActiveVoiceSessionConflict(authSessionConflict) {
		t.Fatal("active VoiceSession unique violation was not classified")
	}
	if isLiveSessionActiveConflict(authSessionConflict) {
		t.Fatal("auth session conflict was misclassified as a Live room conflict")
	}

	liveRoomConflict := &pgconn.PgError{
		Code: "23505", ConstraintName: "voice_sessions_live_foreground_idx",
	}
	if !isLiveSessionActiveConflict(liveRoomConflict) {
		t.Fatal("Live foreground unique violation was not classified")
	}
	if isActiveVoiceSessionConflict(liveRoomConflict) {
		t.Fatal("Live foreground conflict was misclassified as an auth session conflict")
	}

	unrelated := &pgconn.PgError{
		Code: "23505", ConstraintName: "voice_sessions_pkey",
	}
	if isActiveVoiceSessionConflict(unrelated) || isLiveSessionActiveConflict(unrelated) {
		t.Fatal("unrelated unique violation was classified as an active VoiceSession conflict")
	}
}

func TestInitialMediaStartNormalizesRecorderClock(t *testing.T) {
	requested := time.Date(2026, 9, 10, 12, 0, 0, 500_000, time.UTC)
	if _, err := initialMediaStart(requested, time.Time{}); !errors.Is(err, ErrProviderUnavailable) {
		t.Fatalf("missing media start accepted: %v", err)
	}
	for _, offset := range []time.Duration{-5 * time.Second, -time.Millisecond, -500 * time.Microsecond, 0, 5 * time.Second} {
		t.Run(offset.String(), func(t *testing.T) {
			started := requested.Add(offset)
			want := requested
			if offset > 0 {
				want = started
			}
			if got, err := initialMediaStart(requested, started); err != nil || !got.Equal(want) {
				t.Fatalf("media start=%v want=%v err=%v", got, want, err)
			}
		})
	}
}

func TestCaptureStartUsesServerVoiceSessionEpoch(t *testing.T) {
	created := time.Date(2026, 9, 3, 12, 0, 0, 0, time.UTC)
	if got := captureStartOffset(created, created.Add(37*time.Second+420*time.Millisecond)); got != 37_420 {
		t.Fatalf("captureStartOffset()=%d want=37420", got)
	}
	if got := captureStartOffset(created, created.Add(-time.Second)); got != 0 {
		t.Fatalf("negative captureStartOffset()=%d want=0", got)
	}
}

type publisherGrantProvider struct {
	calls     []string
	ensureErr error
}

func (p *publisherGrantProvider) EnsureSession(context.Context, providerSession) error {
	p.calls = append(p.calls, "ensure")
	return p.ensureErr
}

func (p *publisherGrantProvider) IssuePublisherGrant(_ context.Context, _ providerSession, generation int64) (PublisherGrant, error) {
	p.calls = append(p.calls, "grant")
	return PublisherGrant{Generation: generation}, nil
}

func (*publisherGrantProvider) RevokePublisher(context.Context, providerSession) error {
	return nil
}

func (*publisherGrantProvider) StartCapture(context.Context, providerCapture) (providerObservation, error) {
	return providerObservation{}, nil
}

func (*publisherGrantProvider) ObserveCapture(context.Context, providerCapture) (providerObservation, error) {
	return providerObservation{}, nil
}

func (*publisherGrantProvider) StopCapture(context.Context, providerCapture) (providerObservation, error) {
	return providerObservation{}, nil
}

type recoveryASR struct{}

func (recoveryASR) TranscribeArchivePCM(context.Context, []byte) ([]voicetranscription.StreamingResult, error) {
	return nil, nil
}

func TestTranscriptRecoveryRunsWithArchiveASRAndAudioOnly(t *testing.T) {
	service := &Service{materializer: &HLSMaterializer{}}
	if service.recoversTranscripts() {
		t.Fatal("transcript recovery ran without archive ASR")
	}
	service.SetArchiveTranscriber(recoveryASR{}, strings.TrimSpace)
	if !service.recoversTranscripts() {
		t.Fatal("transcript recovery did not run with archive ASR and recovery audio")
	}
}
