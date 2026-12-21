//go:build linux

package localmodels

import (
	"bufio"
	"context"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const (
	nvidiaSMITimeout            = 2500 * time.Millisecond
	nvidiaSMICacheMinAge        = 900 * time.Millisecond
	nvidiaSMICacheMaxAge        = 10 * time.Second
	nvidiaSMIFailureCooldown    = 30 * time.Second
	nvidiaSMIFailureMaxCooldown = 5 * time.Minute
	nvidiaSMIStreamIntervalArg  = "1000"
	nvidiaSMIBatchQuietWindow   = 250 * time.Millisecond
	nvidiaSMIQueryFields        = "index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit,pcie.link.gen.current,pcie.link.gen.max,pcie.link.width.current,pcie.link.width.max"
)

type nvidiaSMIStreamStarter func(ctx context.Context, smiPath string) (io.ReadCloser, func() error, error)

type linuxHardwareProbe struct {
	mu                  sync.Mutex
	staticOnce          sync.Once
	cpuName             string
	physicalCores       uint64
	logicalThreads      uint64
	prevCPUTotal        uint64
	prevCPUIdle         uint64
	hasPrevCPU          bool
	prevDiskRead        uint64
	prevDiskWrite       uint64
	prevDiskAt          time.Time
	hasPrevDisk         bool
	nvidiaSmiPath       string
	nvidiaSmiLooked     bool
	gpuQueryFn          func(context.Context, string) (HardwareGpuSample, *HardwarePcieSample)
	gpuStreamStartFn    nvidiaSMIStreamStarter
	batchQuietWindow    time.Duration
	nowFn               func() time.Time
	cachedGPU           HardwareGpuSample
	cachedPCIe          *HardwarePcieSample
	cachedGPUAt         time.Time
	lastGPUAttemptAt    time.Time
	lastGPURequestAt    time.Time
	gpuFailureStreak    int
	gpuAttempted        bool
	hasCachedGPU        bool
	gpuInFlight         bool
	gpuDoneCh           chan struct{}
	streamActive        bool
	streamCancel        context.CancelFunc
	streamDone          chan struct{}
	gpuBatchCommittedCh chan struct{}
}

func newHardwareProbe() HardwareSampler {
	return &linuxHardwareProbe{}
}

func (p *linuxHardwareProbe) now() time.Time {
	if p.nowFn != nil {
		return p.nowFn()
	}
	return time.Now()
}

func (p *linuxHardwareProbe) loadStatic() {
	p.staticOnce.Do(func() {
		p.logicalThreads = uint64(max(runtime.NumCPU(), 1))
		p.cpuName, p.physicalCores = readLinuxCPUInfo()
		if p.physicalCores == 0 {
			p.physicalCores = p.logicalThreads
		}
	})
}

// Stop terminates any active persistent nvidia-smi streaming subprocess and
// waits for it to be reaped so idle 0 Hz periods retain zero child processes.
func (p *linuxHardwareProbe) Stop() {
	p.stopGPUStream()
}

func (p *linuxHardwareProbe) stopGPUStream() {
	p.mu.Lock()
	cancel := p.streamCancel
	done := p.streamDone
	p.streamCancel = nil
	p.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if done != nil {
		<-done
	}
}

func (p *linuxHardwareProbe) Sample(ctx context.Context, includeGPU bool) HardwareSample {
	p.loadStatic()
	now := p.now()
	sample := HardwareSample{
		UnifiedMemory: false,
		CPU: HardwareCpuSample{
			Name:           p.cpuName,
			PhysicalCores:  telemetryUint64Ptr(p.physicalCores),
			LogicalThreads: telemetryUint64Ptr(p.logicalThreads),
		},
		Memory: readLinuxMemory(),
	}

	p.mu.Lock()
	if cpuPct, ok := p.sampleCPULocked(); ok {
		sample.CPU.UtilPct = &cpuPct
	}
	readMB, writeMB := p.sampleDiskLocked(now)
	sample.Disk = HardwareDiskSample{
		ReadMbS:  readMB,
		WriteMbS: writeMB,
	}
	smiPath := p.resolveNvidiaSmiLocked()
	p.mu.Unlock()

	if !includeGPU {
		p.stopGPUStream()
		return sample
	}
	if smiPath != "" {
		gpu, pcie := p.sampleLinuxGPU(ctx, smiPath)
		sample.GPU = gpu
		sample.PCIe = pcie
	} else {
		if pcie := readLinuxSysfsNvidiaPCIe(); pcie != nil {
			sample.PCIe = pcie
		}
	}
	return sample
}

// sampleLinuxGPU uses a single on-demand persistent `nvidia-smi -lms 1000`
// subprocess while active to amortize NVML initialization across 1 Hz ticks
// (~20x lower CPU than spawning one-shot nvidia-smi per tick), falling back to
// injected gpuQueryFn in tests that exercise one-shot refresh/backoff logic.
func (p *linuxHardwareProbe) sampleLinuxGPU(ctx context.Context, smiPath string) (HardwareGpuSample, *HardwarePcieSample) {
	if p.gpuQueryFn != nil {
		return p.sampleLinuxGPUOneShot(ctx, smiPath, p.gpuQueryFn)
	}
	return p.sampleLinuxGPUStream(ctx, smiPath)
}

func (p *linuxHardwareProbe) sampleLinuxGPUStream(ctx context.Context, smiPath string) (HardwareGpuSample, *HardwarePcieSample) {
	now := p.now()
	p.mu.Lock()
	p.lastGPURequestAt = now
	cacheValid := p.hasCachedGPU && now.Sub(p.cachedGPUAt) <= nvidiaSMICacheMaxAge
	if p.streamActive {
		var gpu HardwareGpuSample
		var pcie *HardwarePcieSample
		if cacheValid {
			gpu = cloneHardwareGPUSample(p.cachedGPU)
			pcie = cloneHardwarePCIeSample(p.cachedPCIe)
		}
		p.mu.Unlock()
		return gpu, pcie
	}

	inCooldown := p.gpuFailureStreak > 0 && now.Sub(p.lastGPUAttemptAt) < linuxGPUFailureCooldown(p.gpuFailureStreak)
	if inCooldown || ctx.Err() != nil {
		var gpu HardwareGpuSample
		var pcie *HardwarePcieSample
		if cacheValid {
			gpu = cloneHardwareGPUSample(p.cachedGPU)
			pcie = cloneHardwarePCIeSample(p.cachedPCIe)
		}
		p.mu.Unlock()
		return gpu, pcie
	}

	streamCtx, streamCancel := context.WithCancel(context.Background())
	firstBatchCh := make(chan struct{})
	doneCh := make(chan struct{})
	waitForFirst := !cacheValid
	p.streamActive = true
	p.streamCancel = streamCancel
	p.streamDone = doneCh
	p.gpuInFlight = true
	p.gpuDoneCh = doneCh
	p.gpuAttempted = true
	p.lastGPUAttemptAt = now
	p.mu.Unlock()

	go p.runNvidiaSMIStream(streamCtx, streamCancel, smiPath, firstBatchCh, doneCh)

	if waitForFirst {
		timer := time.NewTimer(nvidiaSMITimeout)
		select {
		case <-firstBatchCh:
		case <-doneCh:
		case <-ctx.Done():
		case <-timer.C:
		}
		timer.Stop()
	}

	p.mu.Lock()
	nowAfter := p.now()
	var gpu HardwareGpuSample
	var pcie *HardwarePcieSample
	if p.hasCachedGPU && nowAfter.Sub(p.cachedGPUAt) <= nvidiaSMICacheMaxAge {
		gpu = cloneHardwareGPUSample(p.cachedGPU)
		pcie = cloneHardwarePCIeSample(p.cachedPCIe)
	}
	p.mu.Unlock()
	return gpu, pcie
}

func (p *linuxHardwareProbe) runNvidiaSMIStream(
	streamCtx context.Context,
	streamCancel context.CancelFunc,
	smiPath string,
	firstBatchCh chan struct{},
	doneCh chan struct{},
) {
	var firstOnce sync.Once
	signalFirst := func() { firstOnce.Do(func() { close(firstBatchCh) }) }

	starter := p.gpuStreamStartFn
	if starter == nil {
		starter = startLinuxNvidiaSMIStream
	}
	quietWindow := p.batchQuietWindow
	if quietWindow <= 0 {
		quietWindow = nvidiaSMIBatchQuietWindow
	}

	defer func() {
		signalFirst()
		p.mu.Lock()
		p.streamActive = false
		p.gpuInFlight = false
		if p.streamDone == doneCh {
			p.streamCancel = nil
		}
		p.mu.Unlock()
		close(doneCh)
	}()

	stdout, waitFn, err := starter(streamCtx, smiPath)
	if err != nil {
		finishedAt := p.now()
		p.mu.Lock()
		if streamCtx.Err() == nil {
			p.lastGPUAttemptAt = finishedAt
			p.gpuFailureStreak++
		}
		p.mu.Unlock()
		return
	}

	lineCh := make(chan string, 32)
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		defer close(lineCh)
		scanner := bufio.NewScanner(stdout)
		for scanner.Scan() {
			select {
			case lineCh <- scanner.Text():
			case <-streamCtx.Done():
				return
			}
		}
	}()

	var batch []parsedNvidiaSMIRow
	batchCommittedCount := 0
	expectedBatchSize := 0
	var flushTimer *time.Timer
	var flushC <-chan time.Time
	stopTimer := func() {
		if flushTimer != nil {
			if !flushTimer.Stop() {
				select {
				case <-flushTimer.C:
				default:
				}
			}
			flushC = nil
		}
	}
	armTimer := func() {
		if flushTimer == nil {
			flushTimer = time.NewTimer(quietWindow)
		} else {
			if !flushTimer.Stop() {
				select {
				case <-flushTimer.C:
				default:
				}
			}
			flushTimer.Reset(quietWindow)
		}
		flushC = flushTimer.C
	}

	commitBatch := func() {
		if len(batch) == 0 || len(batch) == batchCommittedCount {
			return
		}
		devices := make([]HardwareGpuDeviceSample, 0, len(batch))
		var pcie *HardwarePcieSample
		for _, row := range batch {
			if len(devices) < maxEngineTelemetryGpus {
				devices = append(devices, row.device)
			}
			if pcie == nil && row.pcie != nil {
				pcie = row.pcie
			}
		}
		gpu := aggregateGPUDevices(devices)
		if gpu.Count == 0 {
			return
		}
		batchCommittedCount = len(batch)
		finishedAt := p.now()
		p.mu.Lock()
		p.cachedGPU = cloneHardwareGPUSample(gpu)
		p.cachedPCIe = cloneHardwarePCIeSample(pcie)
		p.cachedGPUAt = finishedAt
		p.lastGPUAttemptAt = finishedAt
		p.hasCachedGPU = true
		p.gpuFailureStreak = 0
		idleExpired := !p.lastGPURequestAt.IsZero() && finishedAt.Sub(p.lastGPURequestAt) > nvidiaSMICacheMaxAge
		p.mu.Unlock()
		signalFirst()
		if p.gpuBatchCommittedCh != nil {
			select {
			case p.gpuBatchCommittedCh <- struct{}{}:
			default:
			}
		}
		if idleExpired {
			streamCancel()
		}
	}

	sawAnyBatch := false
	for {
		select {
		case <-streamCtx.Done():
			stopTimer()
			_ = stdout.Close()
			<-readDone
			if waitFn != nil {
				_ = waitFn()
			}
			return
		case line, ok := <-lineCh:
			if !ok {
				stopTimer()
				if len(batch) > batchCommittedCount {
					commitBatch()
					sawAnyBatch = true
				}
				_ = stdout.Close()
				<-readDone
				waitErr := error(nil)
				if waitFn != nil {
					waitErr = waitFn()
				}
				if streamCtx.Err() == nil && (waitErr != nil || !sawAnyBatch) {
					finishedAt := p.now()
					p.mu.Lock()
					p.lastGPUAttemptAt = finishedAt
					p.gpuFailureStreak++
					p.mu.Unlock()
				}
				return
			}
			row, parsed := parseNvidiaSMICSVLine(line)
			if !parsed {
				continue
			}
			// A non-increasing GPU index signals the start of the next tick's batch;
			// only this wrap locks expectedBatchSize so slow first-tick gaps never
			// split multi-GPU readings across ticks.
			if len(batch) > 0 && row.device.Index <= batch[len(batch)-1].device.Index {
				stopTimer()
				if len(batch) > expectedBatchSize {
					expectedBatchSize = len(batch)
				}
				commitBatch()
				sawAnyBatch = true
				batch = batch[:0]
				batchCommittedCount = 0
			}
			batch = append(batch, row)
			if expectedBatchSize > 0 && len(batch) >= expectedBatchSize {
				stopTimer()
				commitBatch()
				sawAnyBatch = true
			} else if expectedBatchSize == 0 {
				armTimer()
			}
		case <-flushC:
			flushC = nil
			if len(batch) > batchCommittedCount {
				commitBatch()
				sawAnyBatch = true
			}
		}
	}
}

func startLinuxNvidiaSMIStream(ctx context.Context, smiPath string) (io.ReadCloser, func() error, error) {
	cmd := exec.CommandContext(
		ctx,
		smiPath,
		"--query-gpu="+nvidiaSMIQueryFields,
		"--format=csv,noheader,nounits",
		"-lms", nvidiaSMIStreamIntervalArg,
	)
	cmd.WaitDelay = 500 * time.Millisecond
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, nil, err
	}
	return stdout, cmd.Wait, nil
}

func (p *linuxHardwareProbe) sampleLinuxGPUOneShot(
	ctx context.Context,
	smiPath string,
	queryFn func(context.Context, string) (HardwareGpuSample, *HardwarePcieSample),
) (HardwareGpuSample, *HardwarePcieSample) {
	p.mu.Lock()
	if !p.gpuAttempted && !p.gpuInFlight && ctx.Err() == nil {
		p.gpuInFlight = true
		p.mu.Unlock()

		gpu, pcie := queryFn(ctx, smiPath)
		finishedAt := p.now()

		p.mu.Lock()
		p.gpuInFlight = false
		if gpu.Count > 0 {
			p.gpuAttempted = true
			p.lastGPUAttemptAt = finishedAt
			p.cachedGPU = cloneHardwareGPUSample(gpu)
			p.cachedPCIe = cloneHardwarePCIeSample(pcie)
			p.cachedGPUAt = finishedAt
			p.hasCachedGPU = true
			p.gpuFailureStreak = 0
		} else if ctx.Err() == nil {
			p.gpuAttempted = true
			p.lastGPUAttemptAt = finishedAt
			p.gpuFailureStreak = 1
		}
		p.mu.Unlock()
		return gpu, pcie
	}

	now := p.now()
	cacheValid := p.hasCachedGPU && now.Sub(p.cachedGPUAt) <= nvidiaSMICacheMaxAge
	if !p.gpuInFlight && ctx.Err() == nil && p.shouldScheduleAsyncGPURefreshLocked(now, cacheValid) {
		p.gpuInFlight = true
		done := make(chan struct{})
		p.gpuDoneCh = done
		go func() {
			defer close(done)
			gpu, pcie := queryFn(ctx, smiPath)
			finishedAt := p.now()
			p.mu.Lock()
			p.gpuInFlight = false
			if gpu.Count > 0 {
				p.gpuAttempted = true
				p.lastGPUAttemptAt = finishedAt
				p.cachedGPU = cloneHardwareGPUSample(gpu)
				p.cachedPCIe = cloneHardwarePCIeSample(pcie)
				p.cachedGPUAt = finishedAt
				p.hasCachedGPU = true
				p.gpuFailureStreak = 0
			} else if ctx.Err() == nil {
				p.gpuAttempted = true
				p.lastGPUAttemptAt = finishedAt
				p.gpuFailureStreak++
			}
			p.mu.Unlock()
		}()
	}

	var gpu HardwareGpuSample
	var pcie *HardwarePcieSample
	if cacheValid {
		gpu = cloneHardwareGPUSample(p.cachedGPU)
		pcie = cloneHardwarePCIeSample(p.cachedPCIe)
	}
	p.mu.Unlock()
	return gpu, pcie
}

func (p *linuxHardwareProbe) shouldScheduleAsyncGPURefreshLocked(now time.Time, cacheValid bool) bool {
	if p.gpuFailureStreak == 0 {
		return !p.hasCachedGPU || now.Sub(p.cachedGPUAt) >= nvidiaSMICacheMinAge
	}
	if cacheValid {
		// Brief backoff while a recent valid sample is still within max age.
		return now.Sub(p.lastGPUAttemptAt) >= nvidiaSMICacheMinAge
	}
	return now.Sub(p.lastGPUAttemptAt) >= linuxGPUFailureCooldown(p.gpuFailureStreak)
}

func linuxGPUFailureCooldown(streak int) time.Duration {
	if streak <= 1 {
		return nvidiaSMIFailureCooldown
	}
	shift := min(streak-1, 4)
	cooldown := nvidiaSMIFailureCooldown << shift
	if cooldown > nvidiaSMIFailureMaxCooldown {
		return nvidiaSMIFailureMaxCooldown
	}
	return cooldown
}

func (p *linuxHardwareProbe) gpuRefreshDone() <-chan struct{} {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.gpuDoneCh
}

func cloneHardwareGPUSample(src HardwareGpuSample) HardwareGpuSample {
	out := src
	if len(src.Devices) > 0 {
		out.Devices = make([]HardwareGpuDeviceSample, len(src.Devices))
		copy(out.Devices, src.Devices)
	}
	return out
}

func cloneHardwarePCIeSample(src *HardwarePcieSample) *HardwarePcieSample {
	if src == nil {
		return nil
	}
	copied := *src
	return &copied
}

func (p *linuxHardwareProbe) resolveNvidiaSmiLocked() string {
	if !p.nvidiaSmiLooked {
		p.nvidiaSmiLooked = true
		if path, err := exec.LookPath("nvidia-smi"); err == nil {
			p.nvidiaSmiPath = path
		}
	}
	return p.nvidiaSmiPath
}

func (p *linuxHardwareProbe) sampleCPULocked() (float64, bool) {
	total, idle, ok := readLinuxProcStat()
	if !ok {
		return 0, false
	}
	if !p.hasPrevCPU {
		p.prevCPUTotal = total
		p.prevCPUIdle = idle
		p.hasPrevCPU = true
		return 0, false
	}
	if total <= p.prevCPUTotal || idle < p.prevCPUIdle {
		p.prevCPUTotal = total
		p.prevCPUIdle = idle
		return 0, false
	}
	deltaTotal := total - p.prevCPUTotal
	deltaIdle := idle - p.prevCPUIdle
	p.prevCPUTotal = total
	p.prevCPUIdle = idle
	if deltaTotal == 0 {
		return 0, false
	}
	busy := float64(0)
	if deltaTotal > deltaIdle {
		busy = float64(deltaTotal - deltaIdle)
	}
	pct := math.Min(100, math.Max(0, 100.0*busy/float64(deltaTotal)))
	return roundTo(pct, 1), true
}

func (p *linuxHardwareProbe) sampleDiskLocked(now time.Time) (*float64, *float64) {
	readSectors, writeSectors, ok := readLinuxDiskStats()
	if !ok {
		return nil, nil
	}
	if !p.hasPrevDisk {
		p.prevDiskRead = readSectors
		p.prevDiskWrite = writeSectors
		p.prevDiskAt = now
		p.hasPrevDisk = true
		return nil, nil
	}
	elapsed := now.Sub(p.prevDiskAt).Seconds()
	dRead := uint64(0)
	if readSectors >= p.prevDiskRead {
		dRead = readSectors - p.prevDiskRead
	}
	dWrite := uint64(0)
	if writeSectors >= p.prevDiskWrite {
		dWrite = writeSectors - p.prevDiskWrite
	}
	p.prevDiskRead = readSectors
	p.prevDiskWrite = writeSectors
	p.prevDiskAt = now
	if elapsed <= 0.05 {
		return nil, nil
	}
	readMB := roundTo((float64(dRead)*512.0)/(elapsed*1024.0*1024.0), 2)
	writeMB := roundTo((float64(dWrite)*512.0)/(elapsed*1024.0*1024.0), 2)
	return &readMB, &writeMB
}

func readLinuxProcStat() (total uint64, idle uint64, ok bool) {
	raw, err := os.ReadFile("/proc/stat")
	if err != nil {
		return 0, 0, false
	}
	return parseLinuxProcStat(raw)
}

func readLinuxCPUInfo() (modelName string, physicalCores uint64) {
	raw, err := os.ReadFile("/proc/cpuinfo")
	if err != nil {
		return "", 0
	}
	return parseLinuxCPUInfo(raw)
}

func readLinuxMemory() HardwareMemorySample {
	sample := HardwareMemorySample{Pressure: "unknown"}
	if raw, err := os.ReadFile("/proc/meminfo"); err == nil {
		sample = parseLinuxMeminfo(raw)
	}
	if psi := readLinuxMemoryPressurePSI(); psi != "" {
		sample.Pressure = psi
	}
	return sample
}

func readLinuxMemoryPressurePSI() string {
	raw, err := os.ReadFile("/proc/pressure/memory")
	if err != nil {
		return ""
	}
	return parseLinuxMemoryPressurePSI(raw)
}

func readLinuxDiskStats() (readSectors uint64, writeSectors uint64, ok bool) {
	raw, err := os.ReadFile("/proc/diskstats")
	if err != nil {
		return 0, 0, false
	}
	return parseLinuxDiskStats(raw)
}

func sampleLinuxNvidiaSMI(ctx context.Context, smiPath string) (HardwareGpuSample, *HardwarePcieSample) {
	queryCtx, cancel := context.WithTimeout(ctx, nvidiaSMITimeout)
	defer cancel()
	cmd := exec.CommandContext(
		queryCtx,
		smiPath,
		"--query-gpu="+nvidiaSMIQueryFields,
		"--format=csv,noheader,nounits",
	)
	out, err := cmd.Output()
	if err != nil {
		return HardwareGpuSample{}, nil
	}
	return parseNvidiaSMICSV(out)
}

func readLinuxSysfsNvidiaPCIe() *HardwarePcieSample {
	entries, err := os.ReadDir("/sys/bus/pci/devices")
	if err != nil {
		return nil
	}
	for _, entry := range entries {
		dir := filepath.Join("/sys/bus/pci/devices", entry.Name())
		vendor, err := os.ReadFile(filepath.Join(dir, "vendor"))
		if err != nil || !strings.EqualFold(strings.TrimSpace(string(vendor)), "0x10de") {
			continue
		}
		gen := parsePCIeSpeedGen(readTrimmedSysfs(filepath.Join(dir, "current_link_speed")))
		genMax := parsePCIeSpeedGen(readTrimmedSysfs(filepath.Join(dir, "max_link_speed")))
		width := parsePositiveCSVUint64(readTrimmedSysfs(filepath.Join(dir, "current_link_width")))
		widthMax := parsePositiveCSVUint64(readTrimmedSysfs(filepath.Join(dir, "max_link_width")))
		if gen != nil || width != nil {
			return &HardwarePcieSample{
				Gen:      gen,
				GenMax:   genMax,
				Width:    width,
				WidthMax: widthMax,
			}
		}
	}
	return nil
}

func readTrimmedSysfs(path string) string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}
