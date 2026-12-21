//go:build linux

package localmodels

import (
	"context"
	"errors"
	"io"
	"sync/atomic"
	"testing"
	"time"
)

func TestLinuxHardwareProbeCachesGPUWithoutFlickerOrOverlap(t *testing.T) {
	var nowUnixNano atomic.Int64
	nowUnixNano.Store(time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC).UnixNano())
	advance := func(d time.Duration) {
		nowUnixNano.Add(int64(d))
	}
	var calls atomic.Int32
	gate := make(chan struct{})
	secondStarted := make(chan struct{}, 1)

	util1 := 82.0
	util2 := 91.0
	gen4 := uint64(4)
	probe := &linuxHardwareProbe{
		nvidiaSmiPath:   "/usr/bin/nvidia-smi",
		nvidiaSmiLooked: true,
		nowFn:           func() time.Time { return time.Unix(0, nowUnixNano.Load()).UTC() },
		gpuQueryFn: func(ctx context.Context, _ string) (HardwareGpuSample, *HardwarePcieSample) {
			n := calls.Add(1)
			switch n {
			case 1:
				return HardwareGpuSample{
					Name:    "NVIDIA RTX PRO 6000",
					Count:   4,
					UtilPct: &util1,
				}, &HardwarePcieSample{Gen: &gen4}
			case 2:
				select {
				case secondStarted <- struct{}{}:
				default:
				}
				select {
				case <-gate:
				case <-ctx.Done():
					return HardwareGpuSample{}, nil
				}
				return HardwareGpuSample{
					Name:    "NVIDIA RTX PRO 6000",
					Count:   4,
					UtilPct: &util2,
				}, &HardwarePcieSample{Gen: &gen4}
			default:
				// Simulate a transient timeout/empty return on a later refresh.
				return HardwareGpuSample{}, nil
			}
		},
	}

	ctx := context.Background()

	// Tick 1: synchronous initial query returns GPU immediately.
	s1 := probe.Sample(ctx, true)
	if s1.GPU.Count != 4 || s1.GPU.UtilPct == nil || *s1.GPU.UtilPct != 82.0 {
		t.Fatalf("tick 1 expected 4 GPUs at 82%%, got %+v", s1.GPU)
	}
	if s1.PCIe == nil || s1.PCIe.Gen == nil || *s1.PCIe.Gen != 4 {
		t.Fatalf("tick 1 expected PCIe Gen4, got %+v", s1.PCIe)
	}

	// Tick 2 (1s later): starts async refresh #2 and immediately returns cached GPU.
	advance(1 * time.Second)
	s2 := probe.Sample(ctx, true)
	if s2.GPU.Count != 4 || s2.GPU.UtilPct == nil || *s2.GPU.UtilPct != 82.0 {
		t.Fatalf("tick 2 expected cached 4 GPUs at 82%%, got %+v", s2.GPU)
	}
	<-secondStarted

	// Tick 3 while refresh #2 is still in flight: must not overlap or flicker to 0.
	advance(1 * time.Second)
	s3 := probe.Sample(ctx, true)
	if s3.GPU.Count != 4 {
		t.Fatalf("tick 3 flickered during in-flight refresh: %+v", s3.GPU)
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("expected no overlapping nvidia-smi queries, got %d calls", got)
	}

	// Complete refresh #2 and wait deterministically for its completion channel.
	refresh2Done := probe.gpuRefreshDone()
	close(gate)
	select {
	case <-refresh2Done:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for async GPU refresh #2 to finish")
	}

	s4 := probe.Sample(ctx, true)
	if s4.GPU.Count != 4 || s4.GPU.UtilPct == nil || *s4.GPU.UtilPct != 91.0 {
		t.Fatalf("tick 4 expected refreshed 91%% util, got %+v", s4.GPU)
	}

	// Transient empty refresh within max age holds last valid GPU.
	advance(2 * time.Second)
	s5 := probe.Sample(ctx, true)
	if s5.GPU.Count != 4 || s5.GPU.UtilPct == nil || *s5.GPU.UtilPct != 91.0 {
		t.Fatalf("tick 5 expected held GPU on transient miss, got %+v", s5.GPU)
	}
	if refresh3Done := probe.gpuRefreshDone(); refresh3Done != nil {
		select {
		case <-refresh3Done:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for async GPU refresh #3 to finish")
		}
	}

	// Beyond max age without a fresh sample, stale GPU clears cleanly.
	advance(nvidiaSMICacheMaxAge + time.Second)
	s6 := probe.Sample(ctx, true)
	if s6.GPU.Count != 0 {
		t.Fatalf("tick 6 expected expired GPU cache to clear, got %+v", s6.GPU)
	}
}

func TestLinuxHardwareProbeFailingNvidiaSmiDoesNotBlockSubsequentTicks(t *testing.T) {
	var nowUnixNano atomic.Int64
	nowUnixNano.Store(time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC).UnixNano())
	advance := func(d time.Duration) {
		nowUnixNano.Add(int64(d))
	}

	var calls atomic.Int32
	retryStarted := make(chan struct{}, 1)
	retryRelease := make(chan struct{})
	recoveredUtil := 47.0

	probe := &linuxHardwareProbe{
		nvidiaSmiPath:   "/usr/bin/nvidia-smi",
		nvidiaSmiLooked: true,
		nowFn:           func() time.Time { return time.Unix(0, nowUnixNano.Load()).UTC() },
		gpuQueryFn: func(ctx context.Context, _ string) (HardwareGpuSample, *HardwarePcieSample) {
			n := calls.Add(1)
			if n == 1 {
				// Simulate initial failure / 0 GPUs returned.
				return HardwareGpuSample{}, nil
			}
			select {
			case retryStarted <- struct{}{}:
			default:
			}
			select {
			case <-retryRelease:
			case <-ctx.Done():
				return HardwareGpuSample{}, nil
			}
			return HardwareGpuSample{
				Name:    "NVIDIA RTX 4090",
				Count:   1,
				UtilPct: &recoveredUtil,
			}, nil
		},
	}

	ctx := context.Background()

	// Tick 1: first attempt fails synchronously and records gpuAttempted.
	s1 := probe.Sample(ctx, true)
	if s1.GPU.Count != 0 {
		t.Fatalf("tick 1 expected 0 GPUs on failed nvidia-smi, got %+v", s1.GPU)
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("tick 1 expected 1 call, got %d", got)
	}

	// Ticks during failure cooldown must return immediately without re-running nvidia-smi.
	for i := 0; i < 5; i++ {
		advance(1 * time.Second)
		s := probe.Sample(ctx, true)
		if s.GPU.Count != 0 {
			t.Fatalf("cooldown tick %d expected 0 GPUs, got %+v", i+2, s.GPU)
		}
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected no retries during failure cooldown, got %d calls", got)
	}

	// After failure cooldown elapses, retry runs asynchronously (never blocks Sample).
	advance(nvidiaSMIFailureCooldown)
	sampleDone := make(chan HardwareSample, 1)
	go func() {
		sampleDone <- probe.Sample(ctx, true)
	}()

	select {
	case sRetry := <-sampleDone:
		if sRetry.GPU.Count != 0 {
			t.Fatalf("async retry trigger tick expected empty immediate GPU, got %+v", sRetry.GPU)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("Sample blocked synchronously on retry after initial nvidia-smi failure")
	}

	select {
	case <-retryStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("expected asynchronous retry to start after failure cooldown")
	}

	doneCh := probe.gpuRefreshDone()
	close(retryRelease)
	select {
	case <-doneCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for async recovery retry to finish")
	}

	// Next tick immediately observes the recovered GPU cache.
	sRecovered := probe.Sample(ctx, true)
	if sRecovered.GPU.Count != 1 || sRecovered.GPU.UtilPct == nil || *sRecovered.GPU.UtilPct != 47.0 {
		t.Fatalf("expected recovered GPU after async retry, got %+v", sRecovered.GPU)
	}
}

func TestLinuxHardwareProbeCanceledContextDoesNotTriggerFailureCooldown(t *testing.T) {
	var nowUnixNano atomic.Int64
	nowUnixNano.Store(time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC).UnixNano())
	advance := func(d time.Duration) {
		nowUnixNano.Add(int64(d))
	}

	var calls atomic.Int32
	syncStarted := make(chan struct{}, 1)
	asyncStarted := make(chan struct{}, 1)
	utilInitial := 64.0
	utilResumed := 79.0

	probe := &linuxHardwareProbe{
		nvidiaSmiPath:   "/usr/bin/nvidia-smi",
		nvidiaSmiLooked: true,
		nowFn:           func() time.Time { return time.Unix(0, nowUnixNano.Load()).UTC() },
		gpuQueryFn: func(ctx context.Context, _ string) (HardwareGpuSample, *HardwarePcieSample) {
			n := calls.Add(1)
			switch n {
			case 1:
				// Initial synchronous probe canceled mid-flight (e.g. Unsubscribe).
				select {
				case syncStarted <- struct{}{}:
				default:
				}
				<-ctx.Done()
				return HardwareGpuSample{}, nil
			case 2:
				return HardwareGpuSample{
					Name:    "NVIDIA RTX 4090",
					Count:   1,
					UtilPct: &utilInitial,
				}, nil
			case 3:
				// Subsequent async refresh canceled mid-flight.
				select {
				case asyncStarted <- struct{}{}:
				default:
				}
				<-ctx.Done()
				return HardwareGpuSample{}, nil
			default:
				return HardwareGpuSample{
					Name:    "NVIDIA RTX 4090",
					Count:   1,
					UtilPct: &utilResumed,
				}, nil
			}
		},
	}

	// Already-canceled context before first attempt must not invoke nvidia-smi or set cooldown.
	preCanceledCtx, preCancel := context.WithCancel(context.Background())
	preCancel()
	s0 := probe.Sample(preCanceledCtx, true)
	if s0.GPU.Count != 0 || calls.Load() != 0 {
		t.Fatalf("pre-canceled context must skip nvidia-smi, got count=%d calls=%d", s0.GPU.Count, calls.Load())
	}

	// Cancel mid-flight during the first synchronous probe.
	ctx1, cancel1 := context.WithCancel(context.Background())
	syncDone := make(chan HardwareSample, 1)
	go func() {
		syncDone <- probe.Sample(ctx1, true)
	}()
	select {
	case <-syncStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for initial probe to start")
	}
	cancel1()
	s1 := <-syncDone
	if s1.GPU.Count != 0 {
		t.Fatalf("canceled initial probe expected 0 GPUs, got %+v", s1.GPU)
	}

	// Immediate resume with a fresh context must NOT hit the 30s failure cooldown.
	s2 := probe.Sample(context.Background(), true)
	if s2.GPU.Count != 1 || s2.GPU.UtilPct == nil || *s2.GPU.UtilPct != 64.0 {
		t.Fatalf("resume after canceled initial probe expected immediate GPU 64%%, got %+v", s2.GPU)
	}

	// Trigger an async refresh and cancel its context mid-flight.
	advance(1 * time.Second)
	ctx3, cancel3 := context.WithCancel(context.Background())
	_ = probe.Sample(ctx3, true)
	select {
	case <-asyncStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for async refresh #3 to start")
	}
	done3 := probe.gpuRefreshDone()
	cancel3()
	select {
	case <-done3:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for canceled async refresh #3 to exit")
	}

	// Advance past cache expiry (11s) but well below the 30s failure cooldown;
	// a fresh-context resume must still refresh immediately without cooldown suppression.
	advance(nvidiaSMICacheMaxAge + time.Second)
	_ = probe.Sample(context.Background(), true)
	done4 := probe.gpuRefreshDone()
	if done4 == nil || done4 == done3 {
		t.Fatal("expected immediate async refresh after cache expiry when prior miss was context cancellation")
	}
	select {
	case <-done4:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for resumed async refresh #4 to finish")
	}

	s5 := probe.Sample(context.Background(), true)
	if s5.GPU.Count != 1 || s5.GPU.UtilPct == nil || *s5.GPU.UtilPct != 79.0 {
		t.Fatalf("expected resumed GPU 79%% without cooldown suppression, got %+v", s5.GPU)
	}
}

func TestLinuxHardwareProbePersistentNvidiaSMIStreamLifecycle(t *testing.T) {
	var nowUnixNano atomic.Int64
	nowUnixNano.Store(time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC).UnixNano())
	advance := func(d time.Duration) {
		nowUnixNano.Add(int64(d))
	}

	var starts atomic.Int32
	var waits atomic.Int32
	pr1, pw1 := io.Pipe()
	pr2, pw2 := io.Pipe()
	var failStream atomic.Bool
	batchCommitted := make(chan struct{}, 8)

	probe := &linuxHardwareProbe{
		nvidiaSmiPath:       "/usr/bin/nvidia-smi",
		nvidiaSmiLooked:     true,
		batchQuietWindow:    15 * time.Millisecond,
		gpuBatchCommittedCh: batchCommitted,
		nowFn:               func() time.Time { return time.Unix(0, nowUnixNano.Load()).UTC() },
		gpuStreamStartFn: func(ctx context.Context, _ string) (io.ReadCloser, func() error, error) {
			n := starts.Add(1)
			if failStream.Load() {
				return nil, nil, errors.New("nvidia-smi unavailable")
			}
			var pr *io.PipeReader
			var pw *io.PipeWriter
			if n == 1 {
				pr, pw = pr1, pw1
			} else {
				pr, pw = pr2, pw2
			}
			go func() {
				<-ctx.Done()
				_ = pw.Close()
			}()
			return pr, func() error {
				waits.Add(1)
				return nil
			}, nil
		},
	}

	// Stream batch 1 (2 GPUs) asynchronously while Sample waits for first batch.
	go func() {
		_, _ = io.WriteString(pw1, "0, NVIDIA RTX PRO 6000, 62, 20000, 97887, 55, 180.0, 500.0, 5, 5, 16, 16\n")
		_, _ = io.WriteString(pw1, "1, NVIDIA RTX PRO 6000, 74, 30000, 97887, 61, 220.0, 500.0, 5, 5, 16, 16\n")
	}()

	s1 := probe.Sample(context.Background(), true)
	if s1.GPU.Count != 2 || s1.GPU.UtilPct == nil || *s1.GPU.UtilPct != 74.0 {
		t.Fatalf("batch 1 expected 2 GPUs at max util 74%%, got %+v", s1.GPU)
	}
	if s1.GPU.PowerW == nil || *s1.GPU.PowerW != 400.0 {
		t.Fatalf("batch 1 expected power sum 400.0W, got %v", s1.GPU.PowerW)
	}
	select {
	case <-batchCommitted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out draining batch 1 commit signal")
	}

	// Emit batch 2 (index wraps 0 -> 1); stream must update cache without spawning a second process.
	advance(1 * time.Second)
	_, _ = io.WriteString(pw1, "0, NVIDIA RTX PRO 6000, 88, 25000, 97887, 65, 250.0, 500.0, 5, 5, 16, 16\n")
	_, _ = io.WriteString(pw1, "1, NVIDIA RTX PRO 6000, 82, 35000, 97887, 63, 240.0, 500.0, 5, 5, 16, 16\n")

	select {
	case <-batchCommitted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for batch 2 commit signal")
	}
	s2 := probe.Sample(context.Background(), true)
	if s2.GPU.UtilPct == nil || *s2.GPU.UtilPct != 88.0 {
		t.Fatalf("expected batch 2 cache update to 88.0%%, got %v", s2.GPU.UtilPct)
	}
	if starts.Load() != 1 {
		t.Fatalf("expected exactly 1 persistent stream start, got %d", starts.Load())
	}

	// Stop() must terminate and reap the stream without triggering failure cooldown.
	probe.Stop()
	if waits.Load() != 1 {
		t.Fatalf("expected waitFn to reap stream #1, got %d", waits.Load())
	}
	probe.mu.Lock()
	streakAfterStop := probe.gpuFailureStreak
	probe.mu.Unlock()
	if streakAfterStop != 0 {
		t.Fatalf("expected 0 failure streak after Stop(), got %d", streakAfterStop)
	}

	// Resuming immediately after Stop() must start stream #2 (no 30s cooldown).
	go func() {
		_, _ = io.WriteString(pw2, "0, NVIDIA RTX PRO 6000, 91, 26000, 97887, 66, 260.0, 500.0, 5, 5, 16, 16\n")
	}()
	advance(nvidiaSMICacheMaxAge + time.Second)
	s3 := probe.Sample(context.Background(), true)
	if starts.Load() != 2 || s3.GPU.UtilPct == nil || *s3.GPU.UtilPct != 91.0 {
		t.Fatalf("expected immediate stream #2 resume with 91%% util, starts=%d gpu=%+v", starts.Load(), s3.GPU)
	}

	// Switching to includeGPU=false (e.g. PolyStrata provides GPU directly) must stop the stream.
	_ = probe.Sample(context.Background(), false)
	if waits.Load() != 2 {
		t.Fatalf("expected Sample(includeGPU=false) to reap stream #2, got waits=%d", waits.Load())
	}

	// Failing stream start must trigger exponential cooldown backoff.
	failStream.Store(true)
	advance(nvidiaSMICacheMaxAge + time.Second)
	_ = probe.Sample(context.Background(), true)
	if starts.Load() != 3 {
		t.Fatalf("expected start attempt #3, got %d", starts.Load())
	}
	// Within 30s cooldown, no new spawn is attempted.
	advance(10 * time.Second)
	_ = probe.Sample(context.Background(), true)
	if starts.Load() != 3 {
		t.Fatalf("expected cooldown to suppress start #4, got %d", starts.Load())
	}
}

func TestLinuxHardwareProbePersistentStreamSlowFirstTickDoesNotSplitMultiGPU(t *testing.T) {
	pr, pw := io.Pipe()
	batchCommitted := make(chan struct{}, 8)
	probe := &linuxHardwareProbe{
		nvidiaSmiPath:       "/usr/bin/nvidia-smi",
		nvidiaSmiLooked:     true,
		batchQuietWindow:    15 * time.Millisecond,
		gpuBatchCommittedCh: batchCommitted,
		gpuStreamStartFn: func(ctx context.Context, _ string) (io.ReadCloser, func() error, error) {
			go func() {
				<-ctx.Done()
				_ = pw.Close()
			}()
			return pr, func() error { return nil }, nil
		},
	}
	defer probe.Stop()

	// Emit GPU 0, let the provisional quiet window fire before GPU 1 arrives.
	go func() {
		_, _ = io.WriteString(pw, "0, NVIDIA RTX PRO 6000, 40, 20000, 97887, 50, 100.0, 500.0, 5, 5, 16, 16\n")
	}()
	sProvisional := probe.Sample(context.Background(), true)
	if sProvisional.GPU.Count != 1 {
		t.Fatalf("expected provisional GPU count 1, got %d", sProvisional.GPU.Count)
	}
	<-batchCommitted

	// GPU 1 arrives late for tick 1; must merge into 2-GPU batch rather than splitting.
	_, _ = io.WriteString(pw, "1, NVIDIA RTX PRO 6000, 70, 30000, 97887, 60, 150.0, 500.0, 5, 5, 16, 16\n")
	select {
	case <-batchCommitted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for merged 2-GPU tick 1 commit")
	}
	sMerged := probe.Sample(context.Background(), true)
	if sMerged.GPU.Count != 2 || sMerged.GPU.PowerW == nil || *sMerged.GPU.PowerW != 250.0 {
		t.Fatalf("expected merged 2-GPU batch (250W), got count=%d power=%v", sMerged.GPU.Count, sMerged.GPU.PowerW)
	}

	// Tick 2 wraps GPU 0 -> GPU 1 and locks expectedBatchSize=2, committing full 2-GPU batch immediately.
	_, _ = io.WriteString(pw, "0, NVIDIA RTX PRO 6000, 80, 22000, 97887, 55, 180.0, 500.0, 5, 5, 16, 16\n")
	_, _ = io.WriteString(pw, "1, NVIDIA RTX PRO 6000, 90, 32000, 97887, 65, 220.0, 500.0, 5, 5, 16, 16\n")
	select {
	case <-batchCommitted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for tick 2 2-GPU commit")
	}
	sTick2 := probe.Sample(context.Background(), true)
	if sTick2.GPU.Count != 2 || sTick2.GPU.UtilPct == nil || *sTick2.GPU.UtilPct != 90.0 {
		t.Fatalf("expected tick 2 full 2-GPU batch at 90%%, got count=%d util=%v", sTick2.GPU.Count, sTick2.GPU.UtilPct)
	}
}
