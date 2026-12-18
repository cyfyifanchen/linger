package voicemedia

import (
	"bytes"
	"context"
	"io"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicetranscription"
)

// A constant non-quiet signal forces the longest cuts without allocating a
// whole hour of PCM. The provider accounts for every byte, including overlap.
type benchmarkPCM []byte

func (pcm benchmarkPCM) ReadAt(p []byte, _ int64) (int, error) {
	n := copy(p, pcm)
	if n != len(p) {
		return n, io.EOF
	}
	return n, nil
}

// BenchmarkTranscriptRecovery measures planning, PCM reads and merging, without
// storage, decoding or network latency. Keep the same gap as the archive grows.
func BenchmarkTranscriptRecovery(b *testing.B) {
	const origin = 2949
	audio := benchmarkPCM(bytes.Repeat([]byte{4}, 57000*32))
	for _, fixture := range []struct {
		name  string
		total int64
		rows  int
	}{
		{"14m12s", 851754, 84},
		{"60m", 3600000, 360},
	} {
		media := []store.CaptureMediaRange{{Kind: "media", EndOffsetMs: fixture.total}}
		coverage := []store.CaptureTranscriptCoverage{
			{StartOffsetMs: origin, EndOffsetMs: 550425},
			{StartOffsetMs: 585638, EndOffsetMs: origin + fixture.total},
		}
		live := []store.VoiceTranscriptSegment{
			{StartOffsetMs: 541605, EndOffsetMs: 548805},
			{StartOffsetMs: 585818, EndOffsetMs: 591878},
		}
		for at := int64(origin); len(live) < fixture.rows; at += 9500 {
			if at < 592000 && at+6000 > 541605 {
				continue
			}
			live = append(live, store.VoiceTranscriptSegment{StartOffsetMs: at, EndOffsetMs: at + 6000})
		}
		fullCalls := (fixture.total + 54999) / 55000
		for _, mode := range []struct {
			name               string
			calls, submittedMS int64
		}{
			{"targeted", 1, 52273},
			{"crossing", 2, 102546},
			{"full", fullCalls, fixture.total + 2000*(fullCalls-1)},
		} {
			b.Run(fixture.name+"/"+mode.name, func(b *testing.B) {
				b.ReportAllocs()
				var calls, submittedMS int64
				asr := recoveryASRFunc(func(_ context.Context, pcm []byte) ([]voicetranscription.StreamingResult, error) {
					calls++
					submittedMS += int64(len(pcm)) / 32
					start := int64(2100)
					if mode.name == "crossing" && calls == 1 {
						start = 1500
					}
					return []voicetranscription.StreamingResult{{Text: "Confirmed", StartMS: start, EndMS: 3000, Final: true}}, nil
				})
				for b.Loop() {
					calls, submittedMS = 0, 0
					plan := planTranscriptRecovery(fixture.total, origin, media, coverage, nil, live, mode.name == "full")
					if len(plan) != 1 {
						b.Fatalf("unexpected plan: %v", plan)
					}
					span := plan[0]
					var blocks []recoveryBlock
					var merged []voicetranscription.StreamingResult
					read := func(ctx context.Context, cursor, _ int64) (recoveryBlock, error) {
						return transcribePlannedBlock(ctx, audio, asr, span.Start, cursor, span.End, defaultRecoveryBlockOptions)
					}
					commit := func(_ context.Context, block recoveryBlock) error {
						var err error
						blocks = append(blocks, block)
						merged, err = mergeRecoveryBlocks(merged, []recoveryBlock{block})
						return err
					}
					if err := runRecoveryBlockPipeline(b.Context(), audio, span.Start, span.End, 1, read, commit); err != nil {
						b.Fatal(err)
					}
					if err := validateRecoveryPlanBlocks(plan, blocks, fixture.total); err != nil {
						b.Fatal(err)
					}
					results, err := mergePlannedRecoveryBlocks(plan, blocks, nil)
					if err != nil || len(results) != len(blocks) || calls != mode.calls || submittedMS != mode.submittedMS {
						b.Fatalf("calls=%d submitted=%dms results=%d blocks=%d err=%v", calls, submittedMS, len(results), len(blocks), err)
					}
				}
				b.ReportMetric(float64(calls), "ASR-calls/op")
				b.ReportMetric(float64(submittedMS)/1000, "audio-s/op")
			})
		}
	}
}
