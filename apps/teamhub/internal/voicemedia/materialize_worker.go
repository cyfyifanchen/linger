package voicemedia

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"log/slog"
	"math"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomevent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const voiceTranscriptFinalizeTimeout = time.Minute

// A long recording's final audio is cut and uploaded within one attempt.
const materializationTimeout = 30 * time.Minute

var errTranscriptRecoveryQueued = errors.New("voice transcript recovery queued")

// errNoSpeechWithoutAudio ends a Capture that has neither audio nor speech.
var errNoSpeechWithoutAudio = errors.New("voice capture has no audio and no speech")

// epochFailureAudioUnavailable marks the epoch of a stopped Capture whose
// recorder saved no audio; the Capture finalizes from its live transcript.
const epochFailureAudioUnavailable = "audio_unavailable"

const (
	voiceMaterializationFailureDocumentNotFound = "document_not_found"
	voiceMaterializationFailureRetryExhausted   = "retry_exhausted"
)

// materializeStep saves a stopped Capture's final audio once its transcript
// covers the recording, and settles the materialization when that cannot
// happen.
func (s *Service) materializeStep(ctx context.Context, captureID string) (time.Duration, error) {
	claim, err := s.queries.ClaimVoiceMediaMaterialization(ctx, captureID)
	if errors.Is(err, pgx.ErrNoRows) {
		seconds, dueErr := s.queries.VoiceMediaMaterializationDueIn(ctx, captureID)
		return dueWait(seconds), dueErr
	}
	if err != nil {
		return jobErrorWait, err
	}
	processErr := s.processMaterialization(ctx, captureID)
	if processErr == nil {
		return JobDone, nil
	}
	// A transcript wait returns its attempt and holds nothing back, so the
	// next transcript progress wakes the job at once; a failure backs off.
	release := func(delay time.Duration, refund bool) error {
		return s.queries.ReleaseVoiceMediaMaterialization(context.WithoutCancel(ctx), store.ReleaseVoiceMediaMaterializationParams{
			ID: captureID, RetryDelay: durationInterval(delay), RefundAttempt: refund,
		})
	}
	switch {
	case errors.Is(processErr, errTranscriptRecoveryQueued):
		return time.Second, release(0, true)
	case errors.Is(processErr, ErrTranscriptIntegrityLost), errors.Is(processErr, errNoSpeechWithoutAudio):
		return settled(s.failTranscriptFinalization(context.WithoutCancel(ctx), captureID))
	case errors.Is(processErr, ErrTranscriptIncomplete):
		if transcriptWaitExpired(claim.MaterializeRequestedAt.Time, time.Now()) {
			return settled(s.failTranscriptFinalization(context.WithoutCancel(ctx), captureID))
		}
		_ = release(0, true)
		return time.Second, nil
	case ctx.Err() != nil:
		_ = release(voiceRetryBase, true)
		return voiceRetryBase, processErr
	}
	if code := voiceMaterializationTerminalCode(processErr, claim.MaterializeAttempts); code != "" {
		return settled(s.failMaterialization(context.WithoutCancel(ctx), captureID, code))
	}
	delay := voiceRetryDelay(claim.MaterializeAttempts)
	_ = release(delay, false)
	return delay, processErr
}

// settled ends a job whose work reached a terminal state; a failed settlement
// write retries the step.
func settled(err error) (time.Duration, error) {
	if err != nil {
		return jobErrorWait, err
	}
	return JobDone, nil
}

// A Document or Room ownership that no longer resolves cannot recover by
// retrying; every other failure retries with backoff until the budget runs out.
func voiceMaterializationTerminalCode(err error, attempts int32) string {
	switch {
	case errors.Is(err, document.ErrNotFound):
		return voiceMaterializationFailureDocumentNotFound
	case attempts >= voiceRetryMaxAttempts:
		return voiceMaterializationFailureRetryExhausted
	default:
		return ""
	}
}

func (s *Service) failMaterialization(ctx context.Context, captureID string, failureCode string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	failed, err := queries.FailVoiceMediaMaterialization(ctx, captureID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	err = roomevent.AppendCaptureSessionChanged(
		ctx, queries, failed.TenantID, failed.RoomID, failed.CreatedByActorID, failed.ID, "failed",
	)
	// A Room under deletion accepts no events but must still stop the retry.
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if err = enqueue(ctx, tx, StagingCleanupArgs{CaptureSessionID: failed.ID}); err != nil {
		return err
	}
	if err = tx.Commit(ctx); err != nil {
		return err
	}
	slog.ErrorContext(ctx, "Voice materialization failed", "capture_session_id", failed.ID, "failure_code", failureCode)
	return nil
}

func transcriptWaitExpired(requestedAt, now time.Time) bool {
	return !requestedAt.IsZero() && now.Sub(requestedAt) >= voiceTranscriptFinalizeTimeout
}

func (s *Service) failTranscriptFinalization(ctx context.Context, captureID string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	capture, err := queries.FailLiveKitCaptureTranscriptFinalization(ctx, captureID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if err = roomevent.AppendCaptureSessionChanged(
		ctx, queries, capture.TenantID, capture.RoomID, capture.CreatedByActorID,
		capture.ID, "failed",
	); err != nil {
		return err
	}
	if err = enqueue(ctx, tx, StagingCleanupArgs{CaptureSessionID: capture.ID}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (s *Service) processMaterialization(ctx context.Context, captureID string) error {
	job, err := s.queries.GetVoiceMediaMaterializationContext(ctx, captureID)
	if err != nil {
		return err
	}
	if !job.AccountID.Valid {
		return ErrCaptureConflict
	}
	latest, err := s.queries.GetLatestVoiceMediaEpochForCapture(ctx, captureID)
	if err != nil {
		return err
	}
	if latest.ObservedState == "failed" && latest.LastFailureCode.String == epochFailureAudioUnavailable {
		return s.finalizeWithoutAudio(ctx, job)
	}
	if job.EndOffsetMs <= job.StartOffsetMs {
		return ErrCaptureConflict
	}
	if job.Status == "finalizing" {
		if err = s.prepareTranscript(ctx, job); err != nil {
			return err
		}
	}
	const purpose = "final"
	materialized, err := s.Materialize(ctx, MaterializeRequest{
		AccountID: job.AccountID.String, CaptureSessionID: job.CaptureSessionID,
		FromMS: job.StartOffsetMs, ThroughMS: job.EndOffsetMs,
		Purpose: purpose,
	})
	if err != nil {
		return err
	}
	output, err := s.queries.GetCaptureMediaOutput(ctx, store.GetCaptureMediaOutputParams{
		CaptureSessionID: job.CaptureSessionID, Purpose: purpose,
		RangeDigest: mediaRangeDigest(job.CaptureSessionID, purpose, job.StartOffsetMs, job.EndOffsetMs),
	})
	if err != nil {
		return err
	}
	digest, err := hex.DecodeString(materialized.SHA256)
	if err != nil || len(digest) != sha256.Size {
		return errors.New("materialized voice media SHA-256 is invalid")
	}
	var objectSHA [sha256.Size]byte
	copy(objectSHA[:], digest)
	object := artifactstore.Object{Key: materialized.ObjectKey, Size: materialized.SizeBytes, SHA256: objectSHA}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	version, err := s.documents.CreateStoredRoomUploadTx(ctx, tx, document.StoredRoomUploadInput{
		AccountID: job.AccountID.String, RoomID: job.RoomID,
		CommandID: "voice-capture-finalize:" + job.CaptureSessionID,
		Filename:  materialized.Filename, RepresentationFormat: "m4a",
		MediaType: materialized.MediaType, Object: object,
	})
	if err != nil {
		return err
	}
	if _, err = queries.AttachCaptureMediaOutputDocument(ctx, store.AttachCaptureMediaOutputDocumentParams{
		ID: output.ID, DocumentID: pgtype.Text{String: version.DocumentID, Valid: true},
		DocumentVersionID: pgtype.Text{String: version.ID, Valid: true},
	}); err != nil {
		return err
	}
	if _, err = queries.FinalizeLiveKitCapture(ctx, store.FinalizeLiveKitCaptureParams{
		ID: job.CaptureSessionID, DocumentID: pgtype.Text{String: version.DocumentID, Valid: true},
		DocumentVersionID: pgtype.Text{String: version.ID, Valid: true},
	}); err != nil {
		return err
	}
	if err = roomevent.AppendCaptureSessionChanged(
		ctx, queries, job.TenantID, job.RoomID, job.CreatedByActorID,
		job.CaptureSessionID, "finalized",
	); err != nil {
		return err
	}
	if err = enqueue(ctx, tx,
		CaptureCompletionArgs{CaptureSessionID: job.CaptureSessionID},
		StagingCleanupArgs{CaptureSessionID: job.CaptureSessionID},
	); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// A recovering Capture is claimed for materialization only after recovery
// succeeds or exhausts its budget. Neither path needs the ASR provider again.
func (s *Service) prepareTranscript(ctx context.Context, job store.GetVoiceMediaMaterializationContextRow) error {
	_, _, _, ready, err := s.resolveArchiveRecovery(ctx, job.CaptureSessionID)
	if err != nil {
		return err
	}
	var source store.CaptureMediaOutput
	if ready {
		source, err = s.saveSourceAudio(ctx, job)
		if err != nil {
			return err
		}
	}
	capture, err := s.queries.GetCaptureSessionForAccount(ctx, store.GetCaptureSessionForAccountParams{
		ID: job.CaptureSessionID, AccountID: job.AccountID,
	})
	if err == nil && !capture.TranscriptEndOffsetMs.Valid {
		// The transcript end freezes once the input track and the final media
		// epoch have both ended; the Runtime's track_ended freezes it too.
		if err = s.queries.FreezeReadyVoiceTranscripts(ctx); err == nil {
			capture, err = s.queries.GetCaptureSessionForAccount(ctx, store.GetCaptureSessionForAccountParams{
				ID: job.CaptureSessionID, AccountID: job.AccountID,
			})
		}
	}
	if err != nil {
		return err
	}
	accepted, err := s.queries.GetCaptureTranscriptAcceptedOffset(ctx, capture.ID)
	if err != nil {
		return err
	}
	incomplete := !voiceTranscriptCoversCapture(capture.TranscriptStartOffsetMs.Valid, capture.TranscriptEndOffsetMs, accepted)
	needsRecovery := capture.TranscriptIntegrityLost || (incomplete && time.Since(job.MaterializeRequestedAt.Time) >= 5*time.Second)
	if needsRecovery && s.recoversTranscripts() {
		// If the provider went offline during recording, let the recovery
		// job recheck it and deliver live notes while it waits.
		if !ready {
			source, err = s.saveSourceAudio(ctx, job)
			if err != nil {
				return err
			}
		}
		if err = s.queueTranscriptRecovery(ctx, job, source.DurationMs); err != nil {
			return err
		}
		return errTranscriptRecoveryQueued
	}
	if capture.TranscriptIntegrityLost {
		return ErrTranscriptIntegrityLost
	}
	if incomplete {
		return ErrTranscriptIncomplete
	}
	return nil
}

// finalizeWithoutAudio finalizes a Capture whose recorder saved no audio from
// its live transcript, once that transcript provably covers the Capture.
func (s *Service) finalizeWithoutAudio(ctx context.Context, job store.GetVoiceMediaMaterializationContextRow) error {
	params := store.GetCaptureSessionForAccountParams{ID: job.CaptureSessionID, AccountID: job.AccountID}
	capture, err := s.queries.GetCaptureSessionForAccount(ctx, params)
	if err != nil {
		return err
	}
	if capture.TranscriptIntegrityLost {
		return ErrTranscriptIntegrityLost
	}
	// Without any speech there is nothing to keep; fail now rather than wait
	// for coverage that may never come.
	speech, err := s.queries.ListCaptureTranscriptSegments(ctx, store.ListCaptureTranscriptSegmentsParams{
		CaptureSessionID: capture.ID, StartOffsetMs: capture.RequestedTranscriptStartOffsetMs, EndOffsetMs: math.MaxInt64,
	})
	if err != nil {
		return err
	}
	if len(speech) == 0 {
		return errNoSpeechWithoutAudio
	}
	if !capture.TranscriptEndOffsetMs.Valid {
		if err = s.queries.FreezeTranscriptOnlyVoiceTranscript(ctx, capture.ID); err != nil {
			return err
		}
		if capture, err = s.queries.GetCaptureSessionForAccount(ctx, params); err != nil {
			return err
		}
	}
	acceptedOffsetMS, err := s.queries.GetCaptureTranscriptAcceptedOffset(ctx, capture.ID)
	if err != nil {
		return err
	}
	if !voiceTranscriptCoversCapture(capture.TranscriptStartOffsetMs.Valid, capture.TranscriptEndOffsetMs, acceptedOffsetMS) {
		return ErrTranscriptIncomplete
	}
	segments, err := s.queries.ListLiveKitCaptureCompletionSegments(ctx, capture.ID)
	if err != nil {
		return err
	}
	if len(segments) == 0 {
		return errNoSpeechWithoutAudio
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	if _, err = queries.FinalizeLiveKitCapture(ctx, store.FinalizeLiveKitCaptureParams{ID: capture.ID}); err != nil {
		return err
	}
	if err = roomevent.AppendCaptureSessionChanged(
		ctx, queries, job.TenantID, job.RoomID, job.CreatedByActorID, capture.ID, "finalized",
	); err != nil {
		return err
	}
	if err = enqueue(ctx, tx,
		CaptureCompletionArgs{CaptureSessionID: capture.ID},
		StagingCleanupArgs{CaptureSessionID: capture.ID},
	); err != nil {
		return err
	}
	if err = tx.Commit(ctx); err != nil {
		return err
	}
	slog.InfoContext(ctx, "voice capture finalized without audio", "capture_session_id", capture.ID)
	return nil
}

func voiceTranscriptCoversCapture(
	hasStart bool,
	end pgtype.Int8,
	acceptedOffsetMS int64,
) bool {
	return hasStart && end.Valid && acceptedOffsetMS >= end.Int64
}

func durationInterval(duration time.Duration) pgtype.Interval {
	return pgtype.Interval{Microseconds: int64(duration / time.Microsecond), Valid: true}
}
