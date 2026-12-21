//go:build darwin

package localmodels

import (
	"context"
	"encoding/binary"
	"os/exec"
	"runtime"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

type darwinHardwareProbe struct {
	mu             sync.Mutex
	staticOnce     sync.Once
	cpuName        string
	physicalCores  uint64
	logicalThreads uint64
	memTotalBytes  uint64
	prevDiskRead   uint64
	prevDiskWrite  uint64
	prevDiskAt     time.Time
	hasPrevDisk    bool
	lastGPUAt      time.Time
	lastGPU        HardwareGpuSample
	hasLastGPU     bool
}

func newHardwareProbe() HardwareSampler {
	return &darwinHardwareProbe{}
}

func (p *darwinHardwareProbe) loadStatic() {
	p.staticOnce.Do(func() {
		if brand, err := unix.Sysctl("machdep.cpu.brand_string"); err == nil {
			p.cpuName = sanitizeShortTelemetryString(brand, maxEngineTelemetryShortString)
		}
		if phys, err := unix.SysctlUint32("hw.physicalcpu"); err == nil && phys > 0 {
			p.physicalCores = uint64(phys)
		}
		if logical, err := unix.SysctlUint32("hw.logicalcpu"); err == nil && logical > 0 {
			p.logicalThreads = uint64(logical)
		}
		if p.logicalThreads == 0 {
			p.logicalThreads = uint64(max(runtime.NumCPU(), 1))
		}
		if p.physicalCores == 0 {
			p.physicalCores = p.logicalThreads
		}
		if mem, err := unix.SysctlUint64("hw.memsize"); err == nil {
			p.memTotalBytes = mem
		}
	})
}

func (p *darwinHardwareProbe) Sample(ctx context.Context, includeGPU bool) HardwareSample {
	p.loadStatic()
	now := time.Now()
	sample := HardwareSample{
		UnifiedMemory: runtime.GOARCH == "arm64",
		PCIe:          nil,
		CPU: HardwareCpuSample{
			Name:           p.cpuName,
			PhysicalCores:  telemetryUint64Ptr(p.physicalCores),
			LogicalThreads: telemetryUint64Ptr(p.logicalThreads),
		},
		Memory: sampleDarwinMemory(ctx, p.memTotalBytes),
	}

	if cpuPct, ok := sampleDarwinCPU(ctx, p.logicalThreads); ok {
		sample.CPU.UtilPct = &cpuPct
	}

	readBytes, writeBytes, okDisk := sampleDarwinDiskCounters(ctx)
	p.mu.Lock()
	if okDisk {
		if p.hasPrevDisk {
			elapsed := now.Sub(p.prevDiskAt).Seconds()
			if elapsed > 0.05 {
				var dRead, dWrite uint64
				if readBytes >= p.prevDiskRead {
					dRead = readBytes - p.prevDiskRead
				}
				if writeBytes >= p.prevDiskWrite {
					dWrite = writeBytes - p.prevDiskWrite
				}
				rMB := roundTo(float64(dRead)/(elapsed*1024.0*1024.0), 2)
				wMB := roundTo(float64(dWrite)/(elapsed*1024.0*1024.0), 2)
				sample.Disk.ReadMbS = &rMB
				sample.Disk.WriteMbS = &wMB
			}
		}
		p.prevDiskRead = readBytes
		p.prevDiskWrite = writeBytes
		p.prevDiskAt = now
		p.hasPrevDisk = true
	}
	cachedGPU := p.lastGPU
	useCachedGPU := p.hasLastGPU && now.Sub(p.lastGPUAt) < 900*time.Millisecond
	p.mu.Unlock()

	if includeGPU {
		if useCachedGPU {
			sample.GPU = cachedGPU
		} else if ctx.Err() == nil {
			gpu := sampleDarwinIOAccelerator(ctx, p.cpuName, p.memTotalBytes)
			if ctx.Err() == nil {
				p.mu.Lock()
				p.lastGPU = gpu
				p.lastGPUAt = now
				p.hasLastGPU = true
				p.mu.Unlock()
			}
			sample.GPU = gpu
		}
	}
	return sample
}

func sampleDarwinMemory(ctx context.Context, memTotalBytes uint64) HardwareMemorySample {
	sample := HardwareMemorySample{Pressure: "unknown"}
	if memTotalBytes > 0 {
		total := memTotalBytes
		sample.RamTotalBytes = &total
	}
	if level, err := unix.SysctlUint32("kern.memorystatus_vm_pressure_level"); err == nil {
		switch level {
		case 1:
			sample.Pressure = "normal"
		case 2:
			sample.Pressure = "warn"
		case 4:
			sample.Pressure = "critical"
		}
	}
	if rawSwap, err := unix.SysctlRaw("vm.swapusage"); err == nil {
		if swapTotal, swapUsed, ok := parseDarwinSwapUsage(rawSwap); ok {
			sample.SwapTotalBytes = &swapTotal
			sample.SwapUsedBytes = &swapUsed
		}
	}
	if usedBytes, ok := sampleDarwinVMStatUsed(ctx); ok {
		if memTotalBytes > 0 && usedBytes > memTotalBytes {
			usedBytes = memTotalBytes
		}
		sample.RamUsedBytes = &usedBytes
	}
	return sample
}

func sampleDarwinVMStatUsed(ctx context.Context) (uint64, bool) {
	runCtx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(runCtx, "/usr/bin/vm_stat").Output()
	if err != nil {
		return 0, false
	}
	return parseDarwinVMStat(out)
}

func sampleDarwinCPU(ctx context.Context, logicalThreads uint64) (float64, bool) {
	runCtx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(runCtx, "/bin/ps", "-A", "-o", "%cpu").Output()
	if err != nil {
		return 0, false
	}
	return parseDarwinPSCPU(out, logicalThreads)
}

func sampleDarwinIOAccelerator(ctx context.Context, chipName string, memTotalBytes uint64) HardwareGpuSample {
	gpu := HardwareGpuSample{
		Name:  chipName,
		Count: 1,
	}
	if runtime.GOARCH == "arm64" {
		if budget := estimateDarwinMetalBudgetBytes(memTotalBytes, readDarwinIOGPUWiredLimitMB()); budget > 0 {
			gpu.MemTotalBytes = &budget
		}
	}
	runCtx, cancel := context.WithTimeout(ctx, 700*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(runCtx, "/usr/sbin/ioreg", "-r", "-c", "IOAccelerator", "-w", "0").Output()
	if err != nil {
		return gpu
	}
	gpu.UtilPct, gpu.MemUsedBytes = parseDarwinIOAccelerator(out)
	return gpu
}

func sampleDarwinDiskCounters(ctx context.Context) (readBytes uint64, writeBytes uint64, ok bool) {
	runCtx, cancel := context.WithTimeout(ctx, 700*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(runCtx, "/usr/sbin/ioreg", "-r", "-c", "IOBlockStorageDriver", "-w", "0").Output()
	if err != nil {
		return 0, 0, false
	}
	return parseDarwinIOBlockStorage(out)
}

func readDarwinIOGPUWiredLimitMB() uint64 {
	raw, err := unix.SysctlRaw("iogpu.wired_limit_mb")
	if err != nil {
		return 0
	}
	switch len(raw) {
	case 8:
		return binary.LittleEndian.Uint64(raw)
	case 4:
		return uint64(binary.LittleEndian.Uint32(raw))
	default:
		return 0
	}
}
