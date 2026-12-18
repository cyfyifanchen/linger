package voicemedia

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomevent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicetranscription"
)

// A recovery keeps its provider blocks in memory until it publishes, so an
// attempt that runs out of time or stops starts over from the source audio.
// Each attempt may take the base plus the source duration; after the failure
// budget the live transcript is delivered with its gaps disclosed.
const (
	transcriptRecoveryBaseTimeout     = 10 * time.Minute
	transcriptRecoveryFailureBudget   = 3
	transcriptRecoveryUnavailableCode = "asr_recovery_unavailable"
	localRecoveryForegroundYieldDelay = 15 * time.Second
)

func transcriptRecoveryTimeout(sourceDurationMS int64) time.Duration {
	return transcriptRecoveryBaseTimeout + time.Duration(sourceDurationMS)*time.Millisecond
}

var errRecoveryWordTimingRequired = errors.New("archive overlap needs word timing")
var errRecoveryBlockDiscontinuous = errors.New("recovery block does not continue the source cursor")
var errRecoverySpliceConflict = errors.New("archive overlap cannot be aligned")
var errLocalSpeechYieldForeground = errors.New("local speech recovery yielded to foreground voice activity")

func (s *Service) queueTranscriptRecovery(ctx context.Context, job store.GetVoiceMediaMaterializationContextRow, duration int64) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	q := s.queries.WithTx(tx)
	if _, err = q.QueueVoiceTranscriptRecovery(ctx, store.QueueVoiceTranscriptRecoveryParams{CaptureSessionID: job.CaptureSessionID, SourceDurationMs: duration}); err != nil {
		return err
	}
	if err = roomevent.AppendCaptureSessionChanged(ctx, q, job.TenantID, job.RoomID, job.CreatedByActorID, job.CaptureSessionID, "recovering"); err != nil {
		return err
	}
	if err = enqueue(ctx, tx,
		CaptureCompletionArgs{CaptureSessionID: job.CaptureSessionID},
		TranscriptRecoveryArgs{CaptureSessionID: job.CaptureSessionID},
	); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// A stopped worker spends an attempt just like a provider failure. Local
// boundary repairs within a running attempt share its deadline and budget.
func (s *Service) recoverTranscriptStep(ctx context.Context, captureID string) (time.Duration, error) {
	audioProvider := s.materializer.(recoveryAudioProvider)
	job, err := s.queries.ClaimVoiceTranscriptRecovery(ctx, captureID)
	if errors.Is(err, pgx.ErrNoRows) {
		seconds, dueErr := s.queries.VoiceTranscriptRecoveryDueIn(ctx, captureID)
		return dueWait(seconds), dueErr
	}
	if err != nil {
		return jobErrorWait, err
	}
	if job.TranscriptRecoveryFailures >= transcriptRecoveryFailureBudget {
		return s.releaseRecovery(ctx, job, transcriptRecoveryUnavailableCode)
	}
	total := job.TranscriptRecoveryTotalMs.Int64
	ctx, cancel := context.WithTimeout(ctx, transcriptRecoveryTimeout(total))
	defer cancel()
	err = s.recoverTranscript(ctx, audioProvider, job.ID, total, nil)
	if errors.Is(err, errRecoveryLocalizedBoundary) {
		// A targeted plan whose boundary cannot be clipped falls back to the
		// whole archive; the cursor restarts at the beginning.
		if _, err = s.queries.RestartVoiceRecoveryFromBeginning(ctx, captureID); err == nil {
			err = s.recoverTranscript(ctx, audioProvider, job.ID, total, []recoveryRange{{0, total}})
		}
	}
	if err == nil {
		return JobDone, nil
	}
	if errors.Is(err, errLocalSpeechYieldForeground) {
		cleanupCtx, stop := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer stop()
		if deferErr := s.queries.DeferVoiceTranscriptRecovery(cleanupCtx, store.DeferVoiceTranscriptRecoveryParams{
			CaptureSessionID: job.ID,
			RetryDelay:       durationInterval(localRecoveryForegroundYieldDelay),
		}); deferErr != nil {
			return jobErrorWait, deferErr
		}
		return localRecoveryForegroundYieldDelay, nil
	}
	code := transcriptRecoveryUnavailableCode
	var constraint *pgconn.PgError
	switch {
	case errors.Is(err, errRecoverySpliceConflict):
		code = "asr_recovery_splice_conflict"
	case errors.Is(err, voicetranscription.ErrProviderRejected):
		code = "asr_recovery_provider_rejected"
	case errors.Is(err, voicetranscription.ErrInvalidProviderResponse):
		code = "asr_recovery_invalid_timing"
	case errors.Is(err, voicetranscription.ErrInvalidProviderPayload), errors.Is(err, voicetranscription.ErrInvalidInput), errors.Is(err, pgx.ErrNoRows), errors.As(err, &constraint) && constraint.Code == "23505":
		code = "asr_recovery_rejected"
	}
	return s.releaseRecovery(ctx, job, code)
}

func (s *Service) releaseRecovery(ctx context.Context, job store.CaptureSession, code string) (time.Duration, error) {
	failures := min(job.TranscriptRecoveryFailures+1, transcriptRecoveryFailureBudget)
	status, delay := "pending", 5*time.Second
	if failures == transcriptRecoveryFailureBudget {
		status, delay = "failed", JobDone
	} else if failures == 2 {
		delay = 15 * time.Second
	}
	cleanupCtx, stop := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer stop()
	// Publish exhaustion and wake finalization in the same commit. No archive
	// block from an unsuccessful attempt has replaced the original live rows.
	err := pgx.BeginFunc(cleanupCtx, s.pool, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		if _, err := q.ReleaseVoiceTranscriptRecovery(cleanupCtx, store.ReleaseVoiceTranscriptRecoveryParams{
			CaptureSessionID: job.ID, Status: status, Failures: failures, FailureCode: code, RetryDelay: durationInterval(delay),
		}); err != nil {
			return err
		}
		if status == "failed" {
			return enqueue(cleanupCtx, tx, CaptureMaterializeArgs{CaptureSessionID: job.ID})
		}
		return nil
	})
	if err != nil {
		return jobErrorWait, err
	}
	// Expose a stable class rather than provider response bodies or transcript text.
	return delay, errors.New(code)
}

// recoverTranscript transcribes the planned spans of the Capture's source
// audio from its beginning and publishes them. A nil plan is computed from
// the Capture's recording and transcript.
func (s *Service) recoverTranscript(ctx context.Context, provider recoveryAudioProvider, captureID string, total int64, plan []recoveryRange) error {
	source, err := s.queries.GetVoiceSourceAudio(ctx, captureID)
	if err != nil {
		return err
	}
	var accountID string
	if err = s.pool.QueryRow(ctx, "SELECT actor.account_id FROM capture_sessions capture JOIN actors actor ON actor.id=capture.created_by_actor_id WHERE capture.id=$1", captureID).Scan(&accountID); err != nil {
		return err
	}
	capture, err := s.queries.GetCaptureSessionForAccount(ctx, store.GetCaptureSessionForAccountParams{ID: captureID, AccountID: pgtype.Text{String: accountID, Valid: true}})
	if err != nil {
		return err
	}
	speechCfg, err := s.captureSpeechConfig(ctx, captureID)
	if err != nil {
		return err
	}
	asr, blockOpts, concurrency, ready, err := s.resolveArchiveRecoveryForSpeech(ctx, speechCfg)
	if err != nil {
		return err
	}
	if !ready || asr == nil {
		return voicetranscription.ErrProviderNotConfigured
	}
	var shouldYield func(context.Context) error
	if speechCfg.Provider == "local" && s.pool != nil {
		shouldYield = func(checkCtx context.Context) error {
			busy, busyErr := s.queries.HasForegroundLocalSpeechActivity(checkCtx, store.HasForegroundLocalSpeechActivityParams{
				ComputerID:       speechCfg.ComputerID,
				ExcludeCaptureID: captureID,
			})
			if busyErr == nil && busy {
				return errLocalSpeechYieldForeground
			}
			return nil
		}
		if err := shouldYield(ctx); err != nil {
			return err
		}
	}
	if plan == nil {
		if plan, err = s.planCaptureRecovery(ctx, capture, total); err != nil {
			return err
		}
	}
	audio, err := provider.openRecoveryAudio(ctx, source)
	if err != nil {
		return err
	}
	defer audio.close()
	var blocks []recoveryBlock
	var cursor int64
	// Skipping audio outside the plan moves the progress the Capture shows;
	// the skipped interval must not reach into a planned span.
	skip := func(end int64) error {
		if end <= cursor {
			return nil
		}
		for _, span := range plan {
			if span.Start < end && span.End > cursor {
				return errRecoveryBlockDiscontinuous
			}
		}
		err := s.advanceRecoveryCursor(ctx, captureID, cursor, end)
		if err == nil {
			cursor = end
		}
		return err
	}
	for _, span := range plan {
		if span.End <= cursor {
			continue
		}
		if err := skip(span.Start); err != nil {
			return err
		}
		local, err := s.transcribeRecoveryBlocks(ctx, audio.file, captureID, cursor, span.End, accountID, asr, blockOpts, concurrency, shouldYield)
		if err != nil {
			return err
		}
		blocks = append(blocks, local...)
		cursor = span.End
	}
	if err := skip(total); err != nil {
		return err
	}
	return s.publishRecoveredTranscript(ctx, captureID, accountID, plan, blocks)
}

// Provider round trips dominate recovery time: the remaining source audio is
// planned in bounded blocks and up to the configured number of provider calls
// run at once, while blocks are accepted strictly in order so the recovery
// cursor stays contiguous. Source PCM in memory stays bounded to about one
// block per worker; accepted blocks keep only their words. Every candidate is checked against the merged projection before
// commitment; a splice conflict repairs only the two neighbouring blocks instead of
// re-reading the whole recording.
func (s *Service) transcribeRecoveryBlocks(
	ctx context.Context,
	audio io.ReaderAt,
	captureID string,
	start, end int64,
	accountID string,
	asr voicetranscription.ArchiveTranscriber,
	blockOpts recoveryBlockOptions,
	concurrency int,
	shouldYield func(context.Context) error,
) ([]recoveryBlock, error) {
	var blocks []recoveryBlock
	var merged []voicetranscription.StreamingResult
	transcribe := func(ctx context.Context, cursor, _ int64) (recoveryBlock, error) {
		if shouldYield != nil {
			if err := shouldYield(ctx); err != nil {
				return recoveryBlock{}, err
			}
		}
		if _, err := s.queries.GetCaptureSessionForAccount(ctx, store.GetCaptureSessionForAccountParams{ID: captureID, AccountID: pgtype.Text{String: accountID, Valid: true}}); err != nil {
			return recoveryBlock{}, err
		}
		return transcribePlannedBlock(ctx, audio, asr, start, cursor, end, blockOpts)
	}
	commit := func(ctx context.Context, block recoveryBlock) error {
		next, err := mergeRecoveryBlocks(merged, []recoveryBlock{block})
		if err != nil {
			if !errors.Is(err, errRecoverySpliceConflict) || len(blocks) == 0 || blocks[len(blocks)-1].End != block.Start {
				return err
			}
			prefix, prefixErr := mergeRecoveryBlocks(nil, blocks[:len(blocks)-1])
			if prefixErr != nil {
				return prefixErr
			}
			left := blocks[len(blocks)-1]
			replacement, repairErr := repairRecoveryBoundaryWithOptions(ctx, audio, asr, prefix, left, block, errors.Is(err, errRecoveryWordTimingRequired), blockOpts)
			if repairErr != nil {
				return repairErr
			}
			if err := s.advanceRecoveryCursor(ctx, captureID, block.Start, replacement[len(replacement)-1].End); err != nil {
				return err
			}
			blocks = append(blocks[:len(blocks)-1], replacement...)
			merged, err = mergeRecoveryBlocks(nil, blocks)
			return err
		}
		if err := s.advanceRecoveryCursor(ctx, captureID, block.Start, block.End); err != nil {
			return err
		}
		blocks = append(blocks, block)
		merged = next
		return nil
	}
	err := runRecoveryBlockPipelineWithOptions(ctx, audio, start, end, concurrency, blockOpts, transcribe, commit)
	return blocks, err
}

func transcribePlannedBlock(ctx context.Context, audio io.ReaderAt, asr voicetranscription.ArchiveTranscriber, start, cursor, end int64, blockOpts recoveryBlockOptions) (recoveryBlock, error) {
	// The worker re-reads its planned block from the source file; an
	// inconsistent provider response shortens only this block and the
	// pipeline replans the remaining audio from the actual end.
	block, err := transcribeNextRecoveryBlockWithOptions(ctx, audio, asr, cursor, end, blockOpts)
	if err != nil || cursor != start || block.Read >= start {
		return block, err
	}
	// The first block of a localized repair overlaps verified live speech.
	// Try the exact interval before escalating to a full archive replay.
	if _, err := clipLocalizedRecovery(block.Segments, start); err == nil {
		return block, nil
	}
	exact, err := transcribeRecoveryWithoutOverlap(ctx, audio, asr, block, blockOpts)
	if errors.Is(err, voicetranscription.ErrInvalidProviderResponse) {
		return recoveryBlock{}, errRecoveryLocalizedBoundary
	}
	return exact, err
}

// advanceRecoveryCursor moves the progress the Capture shows from start to
// end of the source audio.
func (s *Service) advanceRecoveryCursor(ctx context.Context, captureID string, start, end int64) error {
	_, err := s.queries.AdvanceVoiceTranscriptRecoveryProgress(ctx, store.AdvanceVoiceTranscriptRecoveryProgressParams{
		CaptureSessionID: captureID, StartOffsetMs: start, EndOffsetMs: end,
	})
	return err
}

// A block planned ahead of its provider call. The planner only needs the quiet
// boundary; the worker reads the PCM itself so memory stays with the workers.
type pipelineBlock struct {
	cursor, end int64
	result      recoveryBlock
	err         error
	done        chan struct{}
}

func runRecoveryBlockPipeline(
	ctx context.Context,
	audio io.ReaderAt,
	cursor, total int64,
	concurrency int,
	transcribe func(ctx context.Context, cursor, end int64) (recoveryBlock, error),
	commit func(context.Context, recoveryBlock) error,
) error {
	return runRecoveryBlockPipelineWithOptions(ctx, audio, cursor, total, concurrency, defaultRecoveryBlockOptions, transcribe, commit)
}

func runRecoveryBlockPipelineWithOptions(
	ctx context.Context,
	audio io.ReaderAt,
	cursor, total int64,
	concurrency int,
	blockOpts recoveryBlockOptions,
	transcribe func(ctx context.Context, cursor, end int64) (recoveryBlock, error),
	commit func(context.Context, recoveryBlock) error,
) error {
	for cursor < total {
		next, err := runRecoveryBlockPass(ctx, audio, cursor, total, concurrency, blockOpts, transcribe, commit)
		if err != nil {
			return err
		}
		cursor = next
	}
	return nil
}

// One pass plans blocks ahead from cursor and commits them in planning order.
// It ends when the source is exhausted or when a committed block ends before
// its planned boundary: the blocks planned after it no longer start at the
// persisted cursor, so they are discarded and planning resumes from the
// shortened end.
func runRecoveryBlockPass(
	ctx context.Context,
	audio io.ReaderAt,
	cursor, total int64,
	concurrency int,
	blockOpts recoveryBlockOptions,
	transcribe func(ctx context.Context, cursor, end int64) (recoveryBlock, error),
	commit func(context.Context, recoveryBlock) error,
) (int64, error) {
	limit := max(1, concurrency)
	// Serial recovery has no overlap to gain from dispatching ahead. Keeping it
	// synchronous also prevents a failed block from starting another provider call.
	if limit == 1 {
		_, _, end, err := readRecoveryBlockWithOptions(audio, cursor, total, blockOpts)
		if err != nil {
			return cursor, err
		}
		block, err := transcribe(ctx, cursor, end)
		if err != nil {
			return cursor, err
		}
		if block.Start != cursor || block.End <= cursor || block.End > end {
			return cursor, errRecoveryBlockDiscontinuous
		}
		if err := commit(ctx, block); err != nil {
			return cursor, err
		}
		return block.End, nil
	}
	ctx, cancel := context.WithCancel(ctx)
	ordered := make(chan *pipelineBlock, limit+1)
	work := make(chan *pipelineBlock)
	var workers sync.WaitGroup
	defer func() {
		cancel()
		workers.Wait()
	}()
	for range limit {
		workers.Go(func() {
			for block := range work {
				block.result, block.err = transcribe(ctx, block.cursor, block.end)
				close(block.done)
			}
		})
	}
	planned := make(chan error, 1)
	go func() {
		defer close(work)
		defer close(ordered)
		for at := cursor; at < total && ctx.Err() == nil; {
			_, _, end, err := readRecoveryBlockWithOptions(audio, at, total, blockOpts)
			if err != nil {
				planned <- err
				return
			}
			block := &pipelineBlock{cursor: at, end: end, done: make(chan struct{})}
			select {
			case ordered <- block:
			case <-ctx.Done():
				return
			}
			select {
			case work <- block:
			case <-ctx.Done():
				return
			}
			at = end
		}
		planned <- nil
	}()
	for block := range ordered {
		select {
		case <-block.done:
		case <-ctx.Done():
			return cursor, ctx.Err()
		}
		if block.err != nil {
			return cursor, block.err
		}
		if block.result.Start != block.cursor || block.result.End <= block.cursor || block.result.End > block.end {
			return cursor, errRecoveryBlockDiscontinuous
		}
		if err := commit(ctx, block.result); err != nil {
			return cursor, err
		}
		cursor = block.result.End
		if cursor != block.end {
			return cursor, nil
		}
	}
	select {
	case err := <-planned:
		return cursor, err
	case <-ctx.Done():
		return cursor, ctx.Err()
	}
}

// At most 57 seconds of PCM is resident, including two seconds of overlap.
// Prefer a sustained quiet interval so an utterance is not cut in the middle.
func readRecoveryBlock(reader io.ReaderAt, cursor, total int64) ([]byte, int64, int64, error) {
	return readRecoveryBlockWithOptions(reader, cursor, total, defaultRecoveryBlockOptions)
}

func readRecoveryBlockWithOptions(reader io.ReaderAt, cursor, total int64, opts recoveryBlockOptions) ([]byte, int64, int64, error) {
	if opts.maxBlockMS <= 0 {
		opts = defaultRecoveryBlockOptions
	}
	readStart := max(int64(0), cursor-opts.overlapMS)
	end := min(total, cursor+opts.maxBlockMS)
	pcm := make([]byte, (end-readStart)*32)
	n, err := reader.ReadAt(pcm, readStart*32)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, 0, 0, err
	}
	if n == 0 || n%2 != 0 || int64(n)+64*32 < int64(len(pcm)) {
		return nil, 0, 0, errors.New("recovery audio duration mismatch")
	}
	pcm = pcm[:n]
	if end < total && opts.quietSamples > 0 {
		quiet := 0
		for offset := int((cursor + opts.quietAfterMS - readStart) * 32); offset+1 < len(pcm); offset += 2 {
			sample := int16(binary.LittleEndian.Uint16(pcm[offset : offset+2]))
			if sample >= -192 && sample <= 192 {
				quiet++
			} else {
				quiet = 0
			}
			if quiet >= opts.quietSamples {
				end = readStart + int64(offset+2)/32
				pcm = pcm[:(end-readStart)*32]
				break
			}
		}
	}
	return pcm, readStart, end, nil
}

func (s *Service) publishRecoveredTranscript(ctx context.Context, captureID, accountID string, plan []recoveryRange, blocks []recoveryBlock) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	q := s.queries.WithTx(tx)
	capture, err := q.GetCaptureSessionForAccount(ctx, store.GetCaptureSessionForAccountParams{ID: captureID, AccountID: pgtype.Text{String: accountID, Valid: true}})
	if err != nil {
		return err
	}
	if _, err = q.LockVoiceSession(ctx, capture.VoiceSessionID.String); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, "SELECT id FROM capture_sessions WHERE id=$1 FOR UPDATE", captureID); err != nil {
		return err
	}
	// MarkVoiceTranscriptRecovered below requires the progress to have reached
	// the source duration, which is fixed once the recovery is queued.
	total := capture.TranscriptRecoveryTotalMs.Int64
	cursor := total
	if err := validateRecoveryPlanBlocks(plan, blocks, cursor); err != nil {
		return err
	}
	ranges, err := q.ListCaptureMediaRangesForCapture(ctx, captureID)
	if err != nil {
		return err
	}

	old, err := q.ListCaptureTranscriptSegments(ctx, store.ListCaptureTranscriptSegmentsParams{CaptureSessionID: captureID, StartOffsetMs: 0, EndOffsetMs: 1 << 62})
	if err != nil {
		return err
	}
	var anchors []voicetranscription.StreamingResult
	if !(len(plan) == 1 && plan[0].Start == 0 && plan[0].End == total) {
		for _, segment := range old {
			for _, window := range sourceRecoveryRanges([]recoveryRange{{segment.StartOffsetMs, segment.EndOffsetMs}}, ranges, capture.TranscriptStartOffsetMs.Int64) {
				anchors = append(anchors, voicetranscription.StreamingResult{Text: segment.Text, StartMS: window.Start, EndMS: window.End, SpeakerID: segment.SpeakerID.String})
			}
		}
	}
	recovered, err := mergePlannedRecoveryBlocks(plan, blocks, anchors)
	if err != nil {
		return err
	}
	// Touched segments are superseded by the recovered ones; the rest stay.
	var preservedSpeech []string
	replaced := make([]bool, len(plan))
	for _, segment := range old {
		windows := sourceRecoveryRanges([]recoveryRange{{segment.StartOffsetMs, segment.EndOffsetMs}}, ranges, capture.TranscriptStartOffsetMs.Int64)
		touched := false
		for _, window := range windows {
			for i, span := range plan {
				if window.Start < span.End && window.End > span.Start {
					touched = true
					replaced[i] = true
				}
			}
		}
		if !touched {
			preservedSpeech = append(preservedSpeech, segment.ID)
		}
	}
	normalize := s.normalizeTranscript
	if normalize == nil {
		normalize = strings.TrimSpace
	}
	// An empty recognition of an interval that already contained speech
	// cannot replace that speech, even if the provider acknowledged silence.
	for i, span := range plan {
		if replaced[i] && !slices.ContainsFunc(recovered, func(segment voicetranscription.StreamingResult) bool {
			return segment.StartMS >= span.Start && segment.EndMS <= span.End &&
				recoveredTranscriptInsertable(segment.Text, normalize(segment.Text), segment.StartMS, segment.EndMS)
		}) {
			return voicetranscription.ErrInvalidProviderResponse
		}
	}
	if err = q.SupersedeVoiceRecoverySpeech(ctx, store.SupersedeVoiceRecoverySpeechParams{CaptureSessionID: captureID, PreservedIds: preservedSpeech}); err != nil {
		return err
	}
	for index, segment := range recovered {
		start := recoveryWallOffset(ranges, capture.TranscriptStartOffsetMs.Int64, segment.StartMS, true)
		end := recoveryWallOffset(ranges, capture.TranscriptStartOffsetMs.Int64, segment.EndMS, false)
		normalized := normalize(segment.Text)
		if !recoveredTranscriptInsertable(segment.Text, normalized, start, end) {
			continue
		}
		id := stableID("recovered_voice", captureID, fmt.Sprint(index))
		if err = q.InsertRecoveredVoiceTranscriptSegment(ctx, store.InsertRecoveredVoiceTranscriptSegmentParams{ID: id, CaptureSessionID: captureID, StartOffsetMs: start, EndOffsetMs: end, Text: segment.Text, NormalizedText: normalized, SpeakerID: pgtype.Text{String: segment.SpeakerID, Valid: strings.TrimSpace(segment.SpeakerID) != ""}}); err != nil {
			return err
		}
	}
	end := recoveryWallOffset(ranges, capture.TranscriptStartOffsetMs.Int64, cursor, false)
	// A stopped recovery may end with missing media. Keep accepted speech in
	// that disclosed gap visible even though archive audio ends before it.
	for _, span := range ranges {
		if span.Kind == "gap" {
			end = max(end, capture.TranscriptStartOffsetMs.Int64+span.EndOffsetMs)
		}
	}
	if _, err = q.MarkVoiceTranscriptRecovered(ctx, store.MarkVoiceTranscriptRecoveredParams{CaptureSessionID: captureID, EndOffsetMs: end}); err != nil {
		return err
	}
	if err = q.SetVoiceRecoveredCoverage(ctx, store.SetVoiceRecoveredCoverageParams{SessionID: captureID, StartOffsetMs: capture.TranscriptStartOffsetMs.Int64, EndOffsetMs: end}); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, "UPDATE voice_transcript_uncertainties SET recovered_at=clock_timestamp() WHERE capture_session_id=$1 AND recovered_at IS NULL", captureID); err != nil {
		return err
	}
	if err = roomevent.AppendCaptureSessionChanged(ctx, q, capture.TenantID, capture.RoomID, capture.CreatedByActorID, captureID, "recovering"); err != nil {
		return err
	}
	// The recovered capture can materialize.
	if err = enqueue(ctx, tx, CaptureMaterializeArgs{CaptureSessionID: captureID}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// Live ingest also refuses punctuation-only windows. Inserting them fails the
// CHECK on normalized_text and rolls the whole recovered publish back.
func recoveredTranscriptInsertable(text, normalized string, start, end int64) bool {
	return end > start && strings.TrimSpace(text) != "" && normalized != ""
}

// Archive audio omits media gaps. At a splice, a start belongs to the next
// media range while an end belongs to the previous range. Using the same side
// for both moves post-gap speech ahead of speech accepted inside the gap.
func recoveryWallOffset(ranges []store.CaptureMediaRange, origin, offset int64, isStart bool) int64 {
	remaining, last := offset, int64(0)
	for _, span := range ranges {
		if span.Kind != "media" {
			continue
		}
		length := span.EndOffsetMs - span.StartOffsetMs
		last = span.EndOffsetMs
		if remaining < length || (!isStart && remaining == length) {
			return origin + span.StartOffsetMs + remaining
		}
		remaining -= length
	}
	return origin + last
}

func mergeRecoverySegments(existing, incoming []voicetranscription.StreamingResult, boundary int64) ([]voicetranscription.StreamingResult, error) {
	existing = slices.Clone(existing)
	incoming = remapRecoverySpeakers(existing, incoming, boundary)
	for _, next := range incoming {
		if len(next.Words) > 0 {
			if _, valid := recoveryWordCharacters(next); !valid {
				return nil, voicetranscription.ErrInvalidProviderResponse
			}
		}
		nextStart, nextEnd := recoverySegmentBounds(next)
		if nextEnd <= boundary {
			continue
		}
		if len(existing) > 0 && nextStart < boundary {
			first := len(existing)
			for first > 0 {
				_, previousEnd := recoverySegmentBounds(existing[first-1])
				if previousEnd <= nextStart {
					break
				}
				first--
			}
			if first < len(existing) {
				if recoveryOverlapHasSpeakerConflict(existing[first:], next.SpeakerID) {
					last := existing[len(existing)-1]
					_, lastEnd := recoverySegmentBounds(last)
					if nextStart < lastEnd && recoverySpeakerConflict(last.SpeakerID, next.SpeakerID) {
						clipped, ok := clipRecoverySegmentStart(next, lastEnd)
						if !ok {
							continue
						}
						next = clipped
					}
					existing = append(existing, next)
					continue
				}
				prior := joinRecoverySegments(existing[first:])
				if len(prior.Words) > 0 && len(next.Words) > 0 {
					// Sentence envelopes include trailing/leading silence. Complete,
					// strictly disjoint word ranges need no shared speech anchor.
					if _, valid := recoveryWordCharacters(prior); valid && prior.Words[len(prior.Words)-1].EndMS < next.Words[0].StartMS {
						existing[len(existing)-1].EndMS = prior.Words[len(prior.Words)-1].EndMS
						next.StartMS = next.Words[0].StartMS
						existing = append(existing, next)
						continue
					}
					merged, ok := mergeRecoveryWords(prior, next, boundary)
					if !ok {
						return nil, errors.Join(voicetranscription.ErrInvalidProviderResponse, errRecoverySpliceConflict)
					}
					existing = append(existing[:first], merged)
					continue
				}
				text, ok := trimRecoveryLegacyText(prior.Text, next.Text)
				if !ok {
					return nil, errors.Join(voicetranscription.ErrInvalidProviderResponse, errRecoveryWordTimingRequired, errRecoverySpliceConflict)
				}
				prior.Text, prior.EndMS, prior.Words = text, max(prior.EndMS, next.EndMS), nil
				prior.SpeakerID = coalesceRecoverySpeaker(prior.SpeakerID, next.SpeakerID)
				existing = append(existing[:first], prior)
				continue
			}
		}
		existing = append(existing, next)
	}
	return existing, nil
}

func recoverySegmentBounds(segment voicetranscription.StreamingResult) (int64, int64) {
	start, end := segment.StartMS, segment.EndMS
	if len(segment.Words) > 0 {
		start = min(start, segment.Words[0].StartMS)
		end = max(end, segment.Words[len(segment.Words)-1].EndMS)
	}
	return start, end
}

func offsetRecoverySegments(segments []voicetranscription.StreamingResult, readStart, end int64) {
	for i := range segments {
		segments[i].StartMS += readStart
		segments[i].EndMS = min(end, segments[i].EndMS+readStart)
		for j := range segments[i].Words {
			segments[i].Words[j].StartMS += readStart
			segments[i].Words[j].EndMS += readStart
		}
	}
}
