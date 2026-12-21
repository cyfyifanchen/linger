package localmodels

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"math"
	"regexp"
	"strconv"
	"strings"
)

var (
	reDarwinPageSize     = regexp.MustCompile(`page size of (\d+) bytes`)
	reDarwinDeviceUtil   = regexp.MustCompile(`"Device Utilization %"\s*=\s*(\d+)`)
	reDarwinRendererUtil = regexp.MustCompile(`"Renderer Utilization %"\s*=\s*(\d+)`)
	reDarwinInUseMem     = regexp.MustCompile(`"In use system memory"\s*=\s*(\d+)`)
	reDarwinAllocMem     = regexp.MustCompile(`"Alloc system memory"\s*=\s*(\d+)`)
	reDarwinBytesRead    = regexp.MustCompile(`"Bytes \(Read\)"\s*=\s*(\d+)`)
	reDarwinBytesWrite   = regexp.MustCompile(`"Bytes \(Write\)"\s*=\s*(\d+)`)
)

// parseLinuxProcStat extracts aggregate CPU total and idle+iowait jiffies from
// /proc/stat.
func parseLinuxProcStat(raw []byte) (total uint64, idle uint64, ok bool) {
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "cpu ") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 5 {
			return 0, 0, false
		}
		var vals [10]uint64
		count := min(len(fields)-1, len(vals))
		for i := 0; i < count; i++ {
			v, err := strconv.ParseUint(fields[i+1], 10, 64)
			if err != nil {
				return 0, 0, false
			}
			vals[i] = v
			total += v
		}
		// idle (index 3) + iowait (index 4)
		idle = vals[3] + vals[4]
		return total, idle, total > 0
	}
	return 0, 0, false
}

// parseLinuxCPUInfo extracts the CPU model name and physical core count from
// /proc/cpuinfo.
func parseLinuxCPUInfo(raw []byte) (modelName string, physicalCores uint64) {
	type corePair struct {
		phys string
		core string
	}
	pairs := make(map[corePair]struct{})
	var curPhys, curCore string
	var fallbackCores uint64
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		line := scanner.Text()
		if strings.TrimSpace(line) == "" {
			if curPhys != "" && curCore != "" {
				pairs[corePair{phys: curPhys, core: curCore}] = struct{}{}
			}
			curPhys, curCore = "", ""
			continue
		}
		key, val, found := strings.Cut(line, ":")
		if !found {
			continue
		}
		key = strings.TrimSpace(key)
		val = strings.TrimSpace(val)
		switch key {
		case "model name", "Hardware", "Processor":
			if modelName == "" && val != "" {
				modelName = sanitizeShortTelemetryString(val, maxEngineTelemetryShortString)
			}
		case "physical id":
			curPhys = val
		case "core id":
			curCore = val
		case "cpu cores":
			if fallbackCores == 0 {
				if parsed, err := strconv.ParseUint(val, 10, 64); err == nil {
					fallbackCores = parsed
				}
			}
		}
	}
	if curPhys != "" && curCore != "" {
		pairs[corePair{phys: curPhys, core: curCore}] = struct{}{}
	}
	if len(pairs) > 0 {
		return modelName, uint64(len(pairs))
	}
	return modelName, fallbackCores
}

// parseLinuxMeminfo parses RAM and swap totals/usage from /proc/meminfo.
func parseLinuxMeminfo(raw []byte) HardwareMemorySample {
	sample := HardwareMemorySample{Pressure: "unknown"}
	var memTotalKB, memAvailKB, memFreeKB, buffersKB, cachedKB, swapTotalKB, swapFreeKB uint64
	var hasAvail, hasSwapTotal bool
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		key, rest, found := strings.Cut(scanner.Text(), ":")
		if !found {
			continue
		}
		fields := strings.Fields(rest)
		if len(fields) == 0 {
			continue
		}
		val, parseErr := strconv.ParseUint(fields[0], 10, 64)
		if parseErr != nil {
			continue
		}
		switch strings.TrimSpace(key) {
		case "MemTotal":
			memTotalKB = val
		case "MemAvailable":
			memAvailKB = val
			hasAvail = true
		case "MemFree":
			memFreeKB = val
		case "Buffers":
			buffersKB = val
		case "Cached":
			cachedKB = val
		case "SwapTotal":
			swapTotalKB = val
			hasSwapTotal = true
		case "SwapFree":
			swapFreeKB = val
		}
	}
	if memTotalKB > 0 {
		totalBytes := memTotalKB * 1024
		availKB := memAvailKB
		if !hasAvail {
			availKB = memFreeKB + buffersKB + cachedKB
		}
		usedBytes := uint64(0)
		if memTotalKB > availKB {
			usedBytes = (memTotalKB - availKB) * 1024
		}
		sample.RamTotalBytes = &totalBytes
		sample.RamUsedBytes = &usedBytes
	}
	if hasSwapTotal {
		swapTotalBytes := swapTotalKB * 1024
		swapUsedBytes := uint64(0)
		if swapTotalKB > swapFreeKB {
			swapUsedBytes = (swapTotalKB - swapFreeKB) * 1024
		}
		sample.SwapTotalBytes = &swapTotalBytes
		sample.SwapUsedBytes = &swapUsedBytes
	}
	return sample
}

// parseLinuxMemoryPressurePSI maps /proc/pressure/memory avg10 stalls to
// normal, warn, or critical memory pressure.
func parseLinuxMemoryPressurePSI(raw []byte) string {
	var someAvg10, fullAvg10 float64
	var saw bool
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 2 {
			continue
		}
		kind := fields[0]
		for _, token := range fields[1:] {
			if valStr, ok := strings.CutPrefix(token, "avg10="); ok {
				if v, err := strconv.ParseFloat(valStr, 64); err == nil && !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0 {
					saw = true
					if kind == "some" {
						someAvg10 = v
					} else if kind == "full" {
						fullAvg10 = v
					}
				}
			}
		}
	}
	if !saw {
		return ""
	}
	if fullAvg10 >= 5.0 || someAvg10 >= 25.0 {
		return "critical"
	}
	if fullAvg10 >= 1.0 || someAvg10 >= 10.0 {
		return "warn"
	}
	return "normal"
}

// parseLinuxDiskStats sums 512-byte read and write sectors across whole block
// devices (excluding partitions and virtual/loop devices) from /proc/diskstats.
func parseLinuxDiskStats(raw []byte) (readSectors uint64, writeSectors uint64, ok bool) {
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 10 {
			continue
		}
		name := fields[2]
		if !isWholeBlockDevice(name) {
			continue
		}
		r, errR := strconv.ParseUint(fields[5], 10, 64)
		w, errW := strconv.ParseUint(fields[9], 10, 64)
		if errR != nil || errW != nil {
			continue
		}
		readSectors += r
		writeSectors += w
		ok = true
	}
	return readSectors, writeSectors, ok
}

func isWholeBlockDevice(name string) bool {
	if strings.HasPrefix(name, "loop") || strings.HasPrefix(name, "ram") ||
		strings.HasPrefix(name, "dm-") || strings.HasPrefix(name, "md") ||
		strings.HasPrefix(name, "zram") || strings.HasPrefix(name, "sr") {
		return false
	}
	if strings.HasPrefix(name, "nvme") {
		// Whole NVMe namespace is nvme0n1; partitions contain 'p' after 'n' (nvme0n1p1).
		idx := strings.IndexByte(name, 'n')
		if idx < 0 {
			return false
		}
		return !strings.ContainsRune(name[idx+1:], 'p')
	}
	if strings.HasPrefix(name, "sd") || strings.HasPrefix(name, "vd") ||
		strings.HasPrefix(name, "hd") || strings.HasPrefix(name, "xvd") {
		// Whole disks end in a letter; partitions end in digits (sda1).
		last := name[len(name)-1]
		return last < '0' || last > '9'
	}
	return false
}

// aggregateGPUDevices combines per-GPU readings into an aggregate GPU summary
// (max utilization/temperature, summed VRAM and power/limit).
func aggregateGPUDevices(devices []HardwareGpuDeviceSample) HardwareGpuSample {
	if len(devices) == 0 {
		return HardwareGpuSample{}
	}
	if len(devices) > maxEngineTelemetryGpus {
		devices = devices[:maxEngineTelemetryGpus]
	}
	var gpu HardwareGpuSample
	var totalMemUsed, totalMemTotal uint64
	var hasMemUsed, hasMemTotal bool
	var maxUtil, maxTemp, totalPower, totalPowerLimit float64
	var hasUtil, hasTemp, hasPower, hasPowerLimit bool

	gpu.Devices = make([]HardwareGpuDeviceSample, 0, len(devices))
	for _, dev := range devices {
		if dev.MemUsedBytes != nil {
			totalMemUsed += *dev.MemUsedBytes
			hasMemUsed = true
		}
		if dev.MemTotalBytes != nil {
			totalMemTotal += *dev.MemTotalBytes
			hasMemTotal = true
		}
		if dev.UtilPct != nil && (!hasUtil || *dev.UtilPct > maxUtil) {
			maxUtil = *dev.UtilPct
			hasUtil = true
		}
		if dev.TempC != nil && (!hasTemp || *dev.TempC > maxTemp) {
			maxTemp = *dev.TempC
			hasTemp = true
		}
		if dev.PowerW != nil {
			totalPower += *dev.PowerW
			hasPower = true
		}
		if dev.PowerLimitW != nil {
			totalPowerLimit += *dev.PowerLimitW
			hasPowerLimit = true
		}
		if gpu.Name == "" && dev.Name != "" {
			gpu.Name = dev.Name
		}
		gpu.Devices = append(gpu.Devices, dev)
		gpu.Count++
	}
	if hasUtil {
		v := roundTo(maxUtil, 1)
		gpu.UtilPct = &v
	}
	if hasMemUsed {
		gpu.MemUsedBytes = &totalMemUsed
	}
	if hasMemTotal {
		gpu.MemTotalBytes = &totalMemTotal
	}
	if hasTemp {
		v := roundTo(maxTemp, 1)
		gpu.TempC = &v
	}
	if hasPower {
		v := roundTo(totalPower, 1)
		gpu.PowerW = &v
	}
	if hasPowerLimit {
		v := roundTo(totalPowerLimit, 1)
		gpu.PowerLimitW = &v
	}
	return gpu
}

type parsedNvidiaSMIRow struct {
	device HardwareGpuDeviceSample
	pcie   *HardwarePcieSample
}

func parseNvidiaSMICSVLine(line string) (parsedNvidiaSMIRow, bool) {
	trimmed := strings.TrimSpace(line)
	if trimmed == "" {
		return parsedNvidiaSMIRow{}, false
	}
	cols := strings.Split(trimmed, ",")
	if len(cols) < 8 {
		return parsedNvidiaSMIRow{}, false
	}
	idx, err := strconv.ParseUint(strings.TrimSpace(cols[0]), 10, 64)
	if err != nil {
		return parsedNvidiaSMIRow{}, false
	}
	name := sanitizeShortTelemetryString(cols[1], maxEngineTelemetryShortString)
	util := parseOptionalCSVFloat(cols[2])
	memUsedMiB := parseOptionalCSVFloat(cols[3])
	memTotalMiB := parseOptionalCSVFloat(cols[4])
	temp := parseOptionalCSVFloat(cols[5])
	power := parseOptionalCSVFloat(cols[6])
	powerLimit := parseOptionalCSVFloat(cols[7])

	dev := HardwareGpuDeviceSample{
		Index:       idx,
		Name:        name,
		UtilPct:     clampedPercentPtr(util),
		TempC:       finiteFloatPtr(temp),
		PowerW:      nonNegFiniteFloatPtr(power),
		PowerLimitW: nonNegFiniteFloatPtr(powerLimit),
	}
	if memUsedMiB != nil && *memUsedMiB >= 0 {
		bytesVal := *memUsedMiB * 1024 * 1024
		if bytesVal <= float64(math.MaxUint64/2) {
			b := uint64(math.Round(bytesVal))
			dev.MemUsedBytes = &b
		}
	}
	if memTotalMiB != nil && *memTotalMiB >= 0 {
		bytesVal := *memTotalMiB * 1024 * 1024
		if bytesVal <= float64(math.MaxUint64/2) {
			b := uint64(math.Round(bytesVal))
			dev.MemTotalBytes = &b
		}
	}

	var pcie *HardwarePcieSample
	if len(cols) >= 12 {
		gen := parsePositiveCSVUint64(cols[8])
		genMax := parsePositiveCSVUint64(cols[9])
		width := parsePositiveCSVUint64(cols[10])
		widthMax := parsePositiveCSVUint64(cols[11])
		if gen != nil || width != nil {
			pcie = &HardwarePcieSample{
				Gen:      gen,
				GenMax:   genMax,
				Width:    width,
				WidthMax: widthMax,
			}
		}
	}
	return parsedNvidiaSMIRow{device: dev, pcie: pcie}, true
}

// parseNvidiaSMICSV parses nvidia-smi --format=csv,noheader,nounits output into
// an aggregated GPU sample and the first valid discrete PCIe link reading.
func parseNvidiaSMICSV(raw []byte) (HardwareGpuSample, *HardwarePcieSample) {
	var devices []HardwareGpuDeviceSample
	var pcie *HardwarePcieSample

	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		row, ok := parseNvidiaSMICSVLine(scanner.Text())
		if !ok {
			continue
		}
		if len(devices) < maxEngineTelemetryGpus {
			devices = append(devices, row.device)
		}
		if pcie == nil && row.pcie != nil {
			pcie = row.pcie
		}
	}
	if len(devices) == 0 {
		return HardwareGpuSample{}, nil
	}
	return aggregateGPUDevices(devices), pcie
}

func parseOptionalCSVFloat(raw string) *float64 {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" ||
		strings.EqualFold(trimmed, "n/a") ||
		strings.EqualFold(trimmed, "[n/a]") ||
		strings.Contains(trimmed, "Not Supported") ||
		strings.Contains(trimmed, "Unknown Error") {
		return nil
	}
	v, err := strconv.ParseFloat(trimmed, 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
		return nil
	}
	return &v
}

func parseOptionalCSVUint64(raw string) *uint64 {
	v := parseOptionalCSVFloat(raw)
	if v == nil || *v < 0 || *v > float64(math.MaxUint64/2) {
		return nil
	}
	u := uint64(math.Round(*v))
	return &u
}

func parsePositiveCSVUint64(raw string) *uint64 {
	u := parseOptionalCSVUint64(raw)
	if u == nil || *u == 0 {
		return nil
	}
	return u
}

func parsePCIeSpeedGen(raw string) *uint64 {
	fields := strings.Fields(raw)
	if len(fields) == 0 {
		return nil
	}
	speed, err := strconv.ParseFloat(fields[0], 64)
	if err != nil || math.IsNaN(speed) || math.IsInf(speed, 0) {
		return nil
	}
	var gen uint64
	switch {
	case speed >= 30:
		gen = 5
	case speed >= 15:
		gen = 4
	case speed >= 7.5:
		gen = 3
	case speed >= 4.5:
		gen = 2
	case speed >= 2.0:
		gen = 1
	default:
		return nil
	}
	return &gen
}

// parseDarwinVMStat parses active + wired + compressed memory bytes from macOS
// /usr/bin/vm_stat output.
func parseDarwinVMStat(raw []byte) (uint64, bool) {
	var pageSize uint64 = 16384
	var active, wired, compressed uint64
	var saw bool
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		line := scanner.Text()
		if strings.Contains(line, "page size of") {
			if m := reDarwinPageSize.FindStringSubmatch(line); len(m) == 2 {
				if parsed, parseErr := strconv.ParseUint(m[1], 10, 64); parseErr == nil && parsed > 0 {
					pageSize = parsed
				}
			}
			continue
		}
		key, val, found := strings.Cut(line, ":")
		if !found {
			continue
		}
		numStr := strings.TrimSuffix(strings.TrimSpace(val), ".")
		pages, parseErr := strconv.ParseUint(numStr, 10, 64)
		if parseErr != nil {
			continue
		}
		switch strings.TrimSpace(key) {
		case "Pages active":
			active = pages
			saw = true
		case "Pages wired down":
			wired = pages
			saw = true
		case "Pages occupied by compressor":
			compressed = pages
			saw = true
		}
	}
	if !saw {
		return 0, false
	}
	return (active + wired + compressed) * pageSize, true
}

// parseDarwinPSCPU sums per-process %CPU output from macOS /bin/ps -A -o %cpu
// and normalizes by logical thread count into [0, 100].
func parseDarwinPSCPU(raw []byte, logicalThreads uint64) (float64, bool) {
	if logicalThreads == 0 {
		return 0, false
	}
	var sum float64
	var saw bool
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.EqualFold(line, "%CPU") {
			continue
		}
		v, parseErr := strconv.ParseFloat(line, 64)
		if parseErr == nil && !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0 {
			sum += v
			saw = true
		}
	}
	if !saw {
		return 0, false
	}
	pct := math.Min(100, math.Max(0, sum/float64(logicalThreads)))
	return roundTo(pct, 1), true
}

// parseDarwinIOAccelerator extracts GPU utilization percentage and Metal memory
// usage from macOS ioreg -r -c IOAccelerator -w 0 output.
func parseDarwinIOAccelerator(raw []byte) (utilPct *float64, memUsedBytes *uint64) {
	text := string(raw)
	if m := reDarwinDeviceUtil.FindStringSubmatch(text); len(m) == 2 {
		if v, parseErr := strconv.ParseFloat(m[1], 64); parseErr == nil {
			clamped := roundTo(math.Min(100, math.Max(0, v)), 1)
			utilPct = &clamped
		}
	} else if m := reDarwinRendererUtil.FindStringSubmatch(text); len(m) == 2 {
		if v, parseErr := strconv.ParseFloat(m[1], 64); parseErr == nil {
			clamped := roundTo(math.Min(100, math.Max(0, v)), 1)
			utilPct = &clamped
		}
	}
	if m := reDarwinInUseMem.FindStringSubmatch(text); len(m) == 2 {
		if v, parseErr := strconv.ParseUint(m[1], 10, 64); parseErr == nil {
			memUsedBytes = &v
		}
	} else if m := reDarwinAllocMem.FindStringSubmatch(text); len(m) == 2 {
		if v, parseErr := strconv.ParseUint(m[1], 10, 64); parseErr == nil {
			memUsedBytes = &v
		}
	}
	return utilPct, memUsedBytes
}

// parseDarwinIOBlockStorage sums cumulative read and write bytes from macOS
// ioreg -r -c IOBlockStorageDriver -w 0 output.
func parseDarwinIOBlockStorage(raw []byte) (readBytes uint64, writeBytes uint64, ok bool) {
	text := string(raw)
	for _, m := range reDarwinBytesRead.FindAllStringSubmatch(text, -1) {
		if len(m) == 2 {
			if v, parseErr := strconv.ParseUint(m[1], 10, 64); parseErr == nil {
				readBytes += v
				ok = true
			}
		}
	}
	for _, m := range reDarwinBytesWrite.FindAllStringSubmatch(text, -1) {
		if len(m) == 2 {
			if v, parseErr := strconv.ParseUint(m[1], 10, 64); parseErr == nil {
				writeBytes += v
				ok = true
			}
		}
	}
	return readBytes, writeBytes, ok
}

// parseDarwinSwapUsage decodes the little-endian xsw_usage sysctl struct
// (xsu_total at offset 0, xsu_avail at offset 8, xsu_used at offset 16).
func parseDarwinSwapUsage(raw []byte) (total uint64, used uint64, ok bool) {
	if len(raw) < 24 {
		return 0, 0, false
	}
	return binary.LittleEndian.Uint64(raw[0:8]), binary.LittleEndian.Uint64(raw[16:24]), true
}

// computeWindowsCPUUtilPct computes host CPU utilization percentage from
// consecutive GetSystemTimes 100ns counters, guarding against unsigned
// underflow if counters move backward across VM clock adjustments.
func computeWindowsCPUUtilPct(prevIdle, prevKernel, prevUser, idle, kernel, user uint64) (float64, bool) {
	if idle < prevIdle || kernel < prevKernel || user < prevUser {
		return 0, false
	}
	dIdle := idle - prevIdle
	dKernel := kernel - prevKernel
	dUser := user - prevUser
	total := dKernel + dUser
	if total == 0 {
		return 0, false
	}
	busy := uint64(0)
	if total > dIdle {
		busy = total - dIdle
	}
	pct := math.Min(100, math.Max(0, 100.0*float64(busy)/float64(total)))
	return roundTo(pct, 1), true
}

// computeWindowsMemorySample maps Windows GlobalMemoryStatusEx fields to
// RAM, pagefile-backed swap, and OS memory pressure levels.
func computeWindowsMemorySample(memoryLoad uint32, totalPhys, availPhys, totalPageFile, availPageFile uint64) HardwareMemorySample {
	sample := HardwareMemorySample{Pressure: "unknown"}
	if totalPhys > 0 {
		total := totalPhys
		used := uint64(0)
		if totalPhys > availPhys {
			used = totalPhys - availPhys
		}
		sample.RamTotalBytes = &total
		sample.RamUsedBytes = &used
	}
	if totalPageFile > totalPhys {
		swapTotal := totalPageFile - totalPhys
		commitUsed := uint64(0)
		if totalPageFile > availPageFile {
			commitUsed = totalPageFile - availPageFile
		}
		physUsed := uint64(0)
		if totalPhys > availPhys {
			physUsed = totalPhys - availPhys
		}
		swapUsed := uint64(0)
		if commitUsed > physUsed {
			swapUsed = commitUsed - physUsed
		}
		if swapUsed > swapTotal {
			swapUsed = swapTotal
		}
		sample.SwapTotalBytes = &swapTotal
		sample.SwapUsedBytes = &swapUsed
	}
	switch {
	case memoryLoad >= 92:
		sample.Pressure = "critical"
	case memoryLoad >= 85:
		sample.Pressure = "warn"
	default:
		sample.Pressure = "normal"
	}
	return sample
}
