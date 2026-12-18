package voicemedia

import (
	"context"
	"errors"
	"io"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicetranscription"
)

type recoveryBlockOptions struct {
	maxBlockMS   int64
	overlapMS    int64
	quietAfterMS int64
	quietSamples int
}

var (
	defaultRecoveryBlockOptions = recoveryBlockOptions{
		maxBlockMS:   55_000,
		overlapMS:    2_000,
		quietAfterMS: 30_000,
		quietSamples: 4800,
	}
	localRecoveryBlockOptions = recoveryBlockOptions{
		maxBlockMS:   25_000,
		overlapMS:    0,
		quietAfterMS: 12_000,
		quietSamples: 2400,
	}
)

// recoveryBlock is one provider read of the source audio. A recovery keeps
// its blocks in memory until it publishes; a run that stops starts over. The
// JSON names are the shape of the recorded repair fixtures.
type recoveryBlock struct {
	Start    int64                                `json:"start_offset_ms"`
	End      int64                                `json:"end_offset_ms"`
	Read     int64                                `json:"read_start_ms"`
	Segments []voicetranscription.StreamingResult `json:"segments"`
}

func mergeRecoveryBlocks(prefix []voicetranscription.StreamingResult, blocks []recoveryBlock) ([]voicetranscription.StreamingResult, error) {
	result := prefix
	for _, block := range blocks {
		var err error
		result, err = mergeRecoverySegments(result, block.Segments, block.Start)
		if err != nil {
			return nil, err
		}
	}
	return result, nil
}

func transcribeRecoveryRangeWithOptions(ctx context.Context, reader io.ReaderAt, asr voicetranscription.ArchiveTranscriber, start, end int64, opts recoveryBlockOptions) (recoveryBlock, error) {
	pcm, read, actualEnd, err := readRecoveryBlockWithOptions(reader, start, end, opts)
	if err != nil {
		return recoveryBlock{}, err
	}
	if actualEnd != end {
		return recoveryBlock{}, voicetranscription.ErrInvalidInput
	}
	segments, err := asr.TranscribeArchivePCM(ctx, pcm)
	if err != nil {
		return recoveryBlock{}, err
	}
	offsetRecoverySegments(segments, read, end)
	if segments == nil {
		segments = []voicetranscription.StreamingResult{}
	}
	return recoveryBlock{Start: start, End: end, Read: read, Segments: segments}, nil
}

// A crossing utterance proves there was speech at this boundary. Re-read
// just the new audio, without guessing which words belong to the overlap.
func transcribeRecoveryWithoutOverlap(ctx context.Context, reader io.ReaderAt, asr voicetranscription.ArchiveTranscriber, block recoveryBlock, opts recoveryBlockOptions) (recoveryBlock, error) {
	opts.overlapMS = 0
	exact, err := transcribeRecoveryRangeWithOptions(ctx, reader, asr, block.Start, block.End, opts)
	if err != nil {
		return recoveryBlock{}, err
	}
	if !recoveryHasSpeechAfter(exact.Segments, block.Start) {
		return recoveryBlock{}, voicetranscription.ErrInvalidProviderResponse
	}
	return exact, nil
}

func recoveryHasSpeechAfter(segments []voicetranscription.StreamingResult, boundary int64) bool {
	for _, segment := range segments {
		if segment.EndMS > max(segment.StartMS, boundary) && len(recoveryNormalized(segment.Text)) > 0 {
			return true
		}
	}
	return false
}

// transcribeRecoveryShortBlockWithOptions deliberately accepts a quiet-point end
// chosen by readRecoveryBlockWithOptions. A provider can reject the requested
// window after the full block was already shortened at a quiet boundary;
// rejecting that useful prefix would strand recovery at the same cursor forever.
func transcribeRecoveryShortBlockWithOptions(ctx context.Context, reader io.ReaderAt, asr voicetranscription.ArchiveTranscriber, start, requestedEnd, total int64, opts recoveryBlockOptions) (recoveryBlock, error) {
	pcm, read, actualEnd, err := readRecoveryBlockWithOptions(reader, start, min(requestedEnd, total), opts)
	if err != nil {
		return recoveryBlock{}, err
	}
	if actualEnd <= start {
		return recoveryBlock{}, voicetranscription.ErrInvalidInput
	}
	segments, err := asr.TranscribeArchivePCM(ctx, pcm)
	if err != nil {
		return recoveryBlock{}, err
	}
	offsetRecoverySegments(segments, read, actualEnd)
	if segments == nil {
		segments = []voicetranscription.StreamingResult{}
	}
	return recoveryBlock{Start: start, End: actualEnd, Read: read, Segments: segments}, nil
}

// An utterance can contain inconsistent provider text/word normalization even
// before stitching. Shorten only this uncommitted block; the next iteration
// still reads all remaining source audio with the normal overlap.
func transcribeNextRecoveryBlock(ctx context.Context, reader io.ReaderAt, asr voicetranscription.ArchiveTranscriber, cursor, total int64) (recoveryBlock, error) {
	return transcribeNextRecoveryBlockWithOptions(ctx, reader, asr, cursor, total, defaultRecoveryBlockOptions)
}

func transcribeNextRecoveryBlockWithOptions(ctx context.Context, reader io.ReaderAt, asr voicetranscription.ArchiveTranscriber, cursor, total int64, opts recoveryBlockOptions) (recoveryBlock, error) {
	pcm, read, end, err := readRecoveryBlockWithOptions(reader, cursor, total, opts)
	if err != nil {
		return recoveryBlock{}, err
	}
	segments, err := asr.TranscribeArchivePCM(ctx, pcm)
	if err == nil {
		offsetRecoverySegments(segments, read, end)
		if segments == nil {
			segments = []voicetranscription.StreamingResult{}
		}
		return recoveryBlock{Start: cursor, End: end, Read: read, Segments: segments}, nil
	}
	if !errors.Is(err, voicetranscription.ErrInvalidProviderResponse) {
		return recoveryBlock{}, err
	}
	// Keep halving until the provider's minimum useful window. The previous
	// fixed 2/4/8 candidates stopped at roughly 6.8 seconds and could still
	// strand a real recording when one provider response was malformed in that
	// interval. Each accepted prefix is committed and the next iteration keeps
	// the source cursor contiguous.
	previousEnd := end
	for window := (end - cursor) / 2; ; window /= 2 {
		if window < 5000 {
			window = 5000
		}
		shortEnd := cursor + window
		if shortEnd >= previousEnd {
			if window == 5000 {
				break
			}
			continue
		}
		block, err := transcribeRecoveryShortBlockWithOptions(ctx, reader, asr, cursor, shortEnd, total, opts)
		if err == nil {
			return block, nil
		}
		if !errors.Is(err, voicetranscription.ErrInvalidProviderResponse) {
			return recoveryBlock{}, err
		}
		previousEnd = shortEnd
		if window == 5000 {
			break
		}
	}
	// The trailing audio of a range, often silence after the last utterance, can
	// keep failing the provider's timing evidence at every window. Leave its
	// first window without text instead of pausing the whole recording on it;
	// the next iteration still tries the rest. Earlier windows stay strict.
	if end == total {
		return recoveryBlock{Start: cursor, End: min(total, cursor+5000), Read: max(int64(0), cursor-opts.overlapMS), Segments: []voicetranscription.StreamingResult{}}, nil
	}
	return recoveryBlock{}, voicetranscription.ErrInvalidProviderResponse
}

// Re-read only the two conflicting blocks. Each candidate preserves the outer
// audio boundaries and must pass the same strict word evidence rules.
// No character timing interpolation, text clipping, or whole-recording reset.
func repairRecoveryBoundary(ctx context.Context, reader io.ReaderAt, asr voicetranscription.ArchiveTranscriber, prefix []voicetranscription.StreamingResult, left, right recoveryBlock, legacy bool) ([]recoveryBlock, error) {
	return repairRecoveryBoundaryWithOptions(ctx, reader, asr, prefix, left, right, legacy, defaultRecoveryBlockOptions)
}

func repairRecoveryBoundaryWithOptions(ctx context.Context, reader io.ReaderAt, asr voicetranscription.ArchiveTranscriber, prefix []voicetranscription.StreamingResult, left, right recoveryBlock, legacy bool, opts recoveryBlockOptions) ([]recoveryBlock, error) {
	for _, ends := range recoveryRepairPlans(left.Start, left.End, right.End, legacy, opts.maxBlockMS) {
		var blocks []recoveryBlock
		start := left.Start
		for _, end := range ends {
			block, err := transcribeRecoveryRangeWithOptions(ctx, reader, asr, start, end, opts)
			if err != nil {
				if errors.Is(err, voicetranscription.ErrInvalidProviderResponse) {
					break
				}
				return nil, err
			}
			blocks = append(blocks, block)
			start = end
		}
		if len(blocks) != len(ends) {
			continue
		}
		if merged, err := mergeRecoveryBlocks(prefix, blocks); err == nil && recoveryHasSpeechAfter(merged, right.Start) {
			return blocks, nil
		}
	}
	// Keep the accepted left block, including its splice with the prefix.
	// Only the conflicting right block loses its leading context.
	if right.Read < right.Start && opts.overlapMS > 0 {
		exact, err := transcribeRecoveryWithoutOverlap(ctx, reader, asr, right, opts)
		if err == nil {
			blocks := []recoveryBlock{left, exact}
			if _, err := mergeRecoveryBlocks(prefix, blocks); err == nil {
				return blocks, nil
			}
		} else if !errors.Is(err, voicetranscription.ErrInvalidProviderResponse) {
			return nil, err
		}
	}
	return nil, errors.Join(voicetranscription.ErrInvalidProviderResponse, errRecoverySpliceConflict)
}

func recoveryRepairPlans(start, boundary, end int64, legacy bool, maxBlockMS int64) [][]int64 {
	if maxBlockMS <= 0 {
		maxBlockMS = defaultRecoveryBlockOptions.maxBlockMS
	}
	minBlockMS := min(int64(15000), max(int64(5000), maxBlockMS/3))
	threeWayMinSpanMS := min(int64(45000), maxBlockMS*3/2)
	var plans [][]int64
	if legacy && boundary-start <= maxBlockMS && end-boundary <= maxBlockMS {
		plans = append(plans, []int64{boundary, end})
	}
	for _, delta := range []int64{5000, -5000, 10000, -10000} {
		cut := boundary + delta
		if cut-start >= minBlockMS && end-cut >= minBlockMS && cut-start <= maxBlockMS && end-cut <= maxBlockMS {
			plans = append(plans, []int64{cut, end})
		}
	}
	// Two full blocks cannot move their shared boundary without exceeding the
	// provider limit. Three smaller blocks keep all audio and leave room to move.
	if end-start >= threeWayMinSpanMS && (end-start+2)/3 <= maxBlockMS {
		plans = append(plans, []int64{start + (end-start)/3, start + 2*(end-start)/3, end})
	}
	return plans
}
