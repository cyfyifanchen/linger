package localmodels

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestCrossOSHardwareParsersGoldenFixtures(t *testing.T) {
	t.Run("linux_proc_stat_normal_and_malformed", func(t *testing.T) {
		raw := []byte("cpu  1000 20 300 4000 50 10 20 0 0 0\ncpu0 500 10 150 2000 25 5 10 0 0 0\n")
		total, idle, ok := parseLinuxProcStat(raw)
		if !ok || total != 5400 || idle != 4050 {
			t.Fatalf("got total=%d idle=%d ok=%v, want 5400 4050 true", total, idle, ok)
		}
		if _, _, ok := parseLinuxProcStat([]byte("cpu  100 200\n")); ok {
			t.Fatal("expected truncated /proc/stat cpu line to fail")
		}
		if _, _, ok := parseLinuxProcStat([]byte("cpu  100 bad 300 400 50\n")); ok {
			t.Fatal("expected non-numeric /proc/stat line to fail")
		}
		if _, _, ok := parseLinuxProcStat([]byte("intr 12345\n")); ok {
			t.Fatal("expected missing aggregate cpu line to fail")
		}
	})

	t.Run("linux_cpuinfo_multisocket_and_fallback", func(t *testing.T) {
		dualSocket := []byte(strings.Join([]string{
			"processor\t: 0",
			"model name\t: Intel(R) Xeon(R) Platinum 8473C",
			"physical id\t: 0",
			"core id\t\t: 0",
			"",
			"processor\t: 1",
			"model name\t: Intel(R) Xeon(R) Platinum 8473C",
			"physical id\t: 0",
			"core id\t\t: 0",
			"",
			"processor\t: 2",
			"model name\t: Intel(R) Xeon(R) Platinum 8473C",
			"physical id\t: 1",
			"core id\t\t: 0",
			"",
		}, "\n"))
		name, cores := parseLinuxCPUInfo(dualSocket)
		if name != "Intel(R) Xeon(R) Platinum 8473C" || cores != 2 {
			t.Fatalf("dual socket got name=%q cores=%d, want 2 physical cores", name, cores)
		}

		armFallback := []byte("Processor\t: ARMv8 Neoverse-V2\ncpu cores\t: 16\n")
		name, cores = parseLinuxCPUInfo(armFallback)
		if name != "ARMv8 Neoverse-V2" || cores != 16 {
			t.Fatalf("fallback got name=%q cores=%d", name, cores)
		}
	})

	t.Run("linux_meminfo_available_and_legacy_fallback", func(t *testing.T) {
		modern := []byte("MemTotal:       65536000 kB\nMemFree:        10000000 kB\nMemAvailable:   25536000 kB\nSwapTotal:      16777216 kB\nSwapFree:       12582912 kB\n")
		mem := parseLinuxMeminfo(modern)
		if mem.RamTotalBytes == nil || *mem.RamTotalBytes != 65536000*1024 {
			t.Fatalf("unexpected RamTotalBytes: %v", mem.RamTotalBytes)
		}
		if mem.RamUsedBytes == nil || *mem.RamUsedBytes != 40000000*1024 {
			t.Fatalf("unexpected RamUsedBytes: %v", mem.RamUsedBytes)
		}
		if mem.SwapTotalBytes == nil || *mem.SwapTotalBytes != 16777216*1024 {
			t.Fatalf("unexpected SwapTotalBytes: %v", mem.SwapTotalBytes)
		}
		if mem.SwapUsedBytes == nil || *mem.SwapUsedBytes != 4194304*1024 {
			t.Fatalf("unexpected SwapUsedBytes: %v", mem.SwapUsedBytes)
		}

		// Legacy kernel without MemAvailable falls back to MemFree + Buffers + Cached.
		legacy := []byte("MemTotal: 10000 kB\nMemFree: 2000 kB\nBuffers: 1000 kB\nCached: 3000 kB\n")
		memLegacy := parseLinuxMeminfo(legacy)
		if memLegacy.RamUsedBytes == nil || *memLegacy.RamUsedBytes != 4000*1024 {
			t.Fatalf("expected legacy RamUsedBytes=4096000, got %v", memLegacy.RamUsedBytes)
		}
		if memLegacy.SwapTotalBytes != nil {
			t.Fatalf("expected nil SwapTotalBytes when absent, got %v", *memLegacy.SwapTotalBytes)
		}
	})

	t.Run("linux_psi_thresholds_and_sanitization", func(t *testing.T) {
		cases := []struct {
			raw  string
			want string
		}{
			{"some avg10=0.40 avg60=0.10 avg300=0.05 total=12\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n", "normal"},
			{"some avg10=10.00 avg60=2.00 avg300=1.00 total=100\nfull avg10=0.20 avg60=0.10 avg300=0.05 total=5\n", "warn"},
			{"some avg10=4.00 avg60=1.00 avg300=0.50 total=100\nfull avg10=1.00 avg60=0.50 avg300=0.20 total=10\n", "warn"},
			{"some avg10=25.00 avg60=5.00 avg300=2.00 total=500\nfull avg10=0.50 avg60=0.20 avg300=0.10 total=20\n", "critical"},
			{"some avg10=3.00 avg60=1.00 avg300=0.50 total=500\nfull avg10=5.00 avg60=2.00 avg300=1.00 total=50\n", "critical"},
			{"some avg10=NaN\nfull avg10=-1.0\n", ""},
			{"", ""},
		}
		for _, tc := range cases {
			if got := parseLinuxMemoryPressurePSI([]byte(tc.raw)); got != tc.want {
				t.Errorf("PSI(%q) = %q, want %q", tc.raw, got, tc.want)
			}
		}
	})

	t.Run("linux_diskstats_whole_devices_only", func(t *testing.T) {
		raw := strings.Join([]string{
			" 259       0 nvme0n1 100 0 2000 50 100 0 4000 80 0 0 0",
			" 259       1 nvme0n1p1 80 0 1500 40 80 0 3000 60 0 0 0",
			"   8       0 sda 50 0 1000 20 50 0 500 10 0 0 0",
			"   8       1 sda1 50 0 1000 20 50 0 500 10 0 0 0",
			"   7       0 loop0 10 0 9999 0 0 0 0 0 0 0 0",
			" 253       0 dm-0 10 0 8888 0 10 0 7777 0 0 0 0",
			" 252       0 zram0 10 0 6666 0 10 0 5555 0 0 0 0",
		}, "\n")
		r, w, ok := parseLinuxDiskStats([]byte(raw))
		if !ok || r != 3000 || w != 4500 {
			t.Fatalf("got read=%d write=%d ok=%v, want 3000 4500 true", r, w, ok)
		}
	})

	t.Run("nvidia_smi_csv_heterogeneous_multigpu_and_na_fields", func(t *testing.T) {
		csv := strings.Join([]string{
			"0, NVIDIA RTX PRO 6000 Blackwell Workstation Edition, 84, 26535, 97887, 68, 245.50, 500.00, 0, 5, 0, 16",
			"1, NVIDIA RTX PRO 6000 Blackwell Workstation Edition, [N/A], 23198, 97887, [Not Supported], [N/A], 500.00, 5, 5, 16, 16",
			"2, NVIDIA RTX PRO 6000 Blackwell Workstation Edition, 105, 88516, 97887, 74, 310.25, 500.00, 4, 5, 16, 16",
			"malformed,line",
		}, "\n")
		gpu, pcie := parseNvidiaSMICSV([]byte(csv))
		if gpu.Count != 3 || len(gpu.Devices) != 3 {
			t.Fatalf("expected 3 GPUs, got count=%d len=%d", gpu.Count, len(gpu.Devices))
		}
		// GPU 2 util 105 is clamped to 100; max across {84, nil, 100} = 100.
		if gpu.UtilPct == nil || *gpu.UtilPct != 100.0 {
			t.Fatalf("expected clamped max util 100.0, got %v", gpu.UtilPct)
		}
		if gpu.Devices[1].UtilPct != nil || gpu.Devices[1].TempC != nil || gpu.Devices[1].PowerW != nil {
			t.Fatalf("expected [N/A] and [Not Supported] fields to stay nil: %+v", gpu.Devices[1])
		}
		// Max temp across {68, nil, 74} = 74.
		if gpu.TempC == nil || *gpu.TempC != 74.0 {
			t.Fatalf("expected max temp 74.0, got %v", gpu.TempC)
		}
		// Power sum across {245.5, nil, 310.25} = 555.8 (rounded to 1 decimal).
		if gpu.PowerW == nil || *gpu.PowerW != 555.8 {
			t.Fatalf("expected power sum 555.8, got %v", gpu.PowerW)
		}
		if gpu.PowerLimitW == nil || *gpu.PowerLimitW != 1500.0 {
			t.Fatalf("expected power limit sum 1500.0, got %v", gpu.PowerLimitW)
		}
		// GPU 0 had PCIe Gen=0, Width=0 (treated as unavailable); PCIe should fall through to GPU 1 (Gen5 x16).
		if pcie == nil || pcie.Gen == nil || *pcie.Gen != 5 || pcie.Width == nil || *pcie.Width != 16 {
			t.Fatalf("expected PCIe Gen5 x16 from GPU 1 after skipping Gen0/x0 on GPU 0, got %+v", pcie)
		}
	})

	t.Run("pcie_speed_gt_s_mapping", func(t *testing.T) {
		cases := []struct {
			raw  string
			want uint64
			ok   bool
		}{
			{"32.0 GT/s PCIe", 5, true},
			{"16.0 GT/s PCIe", 4, true},
			{"8.0 GT/s PCIe", 3, true},
			{"5.0 GT/s PCIe", 2, true},
			{"2.5 GT/s PCIe", 1, true},
			{"Unknown", 0, false},
			{"0.0 GT/s", 0, false},
		}
		for _, tc := range cases {
			got := parsePCIeSpeedGen(tc.raw)
			if tc.ok && (got == nil || *got != tc.want) {
				t.Errorf("parsePCIeSpeedGen(%q) = %v, want %d", tc.raw, got, tc.want)
			}
			if !tc.ok && got != nil {
				t.Errorf("parsePCIeSpeedGen(%q) = %d, want nil", tc.raw, *got)
			}
		}
	})

	t.Run("darwin_vm_stat_ps_ioreg_and_swap", func(t *testing.T) {
		vmStat := []byte(strings.Join([]string{
			"Mach Virtual Memory Statistics: (page size of 16384 bytes)",
			"Pages free:                               120000.",
			"Pages active:                             400000.",
			"Pages inactive:                           250000.",
			"Pages wired down:                         150000.",
			"Pages occupied by compressor:              50000.",
		}, "\n"))
		used, ok := parseDarwinVMStat(vmStat)
		wantUsed := uint64(400000+150000+50000) * 16384
		if !ok || used != wantUsed {
			t.Fatalf("parseDarwinVMStat got %d ok=%v, want %d", used, ok, wantUsed)
		}
		if _, ok := parseDarwinVMStat([]byte("garbage\n")); ok {
			t.Fatal("expected malformed vm_stat to return false")
		}

		// ps %cpu sums across 10 logical cores and clamps above 100%.
		psOut := []byte("%CPU\n 350.5\n 249.5\n NaN\n -5.0\n")
		pct, ok := parseDarwinPSCPU(psOut, 10)
		if !ok || pct != 60.0 {
			t.Fatalf("parseDarwinPSCPU got %v ok=%v, want 60.0", pct, ok)
		}
		psOver := []byte("%CPU\n 900.0\n 400.0\n")
		pctOver, ok := parseDarwinPSCPU(psOver, 8)
		if !ok || pctOver != 100.0 {
			t.Fatalf("parseDarwinPSCPU overflow got %v ok=%v, want 100.0", pctOver, ok)
		}

		// IOAccelerator primary vs fallback keys.
		ioregPrimary := []byte(`"PerformanceStatistics" = {"Device Utilization %"=78,"Renderer Utilization %"=50,"In use system memory"=12884901888,"Alloc system memory"=16000000000}`)
		u, m := parseDarwinIOAccelerator(ioregPrimary)
		if u == nil || *u != 78.0 || m == nil || *m != 12884901888 {
			t.Fatalf("IOAccelerator primary got util=%v mem=%v", u, m)
		}
		ioregFallback := []byte(`"PerformanceStatistics" = {"Renderer Utilization %"=42,"Alloc system memory"=8589934592}`)
		u, m = parseDarwinIOAccelerator(ioregFallback)
		if u == nil || *u != 42.0 || m == nil || *m != 8589934592 {
			t.Fatalf("IOAccelerator fallback got util=%v mem=%v", u, m)
		}

		// IOBlockStorageDriver sums across multiple NVMe controllers.
		diskOut := []byte(`"Statistics" = {"Bytes (Read)"=104857600,"Bytes (Write)"=52428800} "Statistics" = {"Bytes (Read)"=104857600,"Bytes (Write)"=26214400}`)
		rb, wb, ok := parseDarwinIOBlockStorage(diskOut)
		if !ok || rb != 209715200 || wb != 78643200 {
			t.Fatalf("IOBlockStorageDriver got read=%d write=%d ok=%v", rb, wb, ok)
		}

		// vm.swapusage xsw_usage struct.
		rawSwap := make([]byte, 24)
		binary.LittleEndian.PutUint64(rawSwap[0:8], 4<<30)
		binary.LittleEndian.PutUint64(rawSwap[8:16], 3<<30)
		binary.LittleEndian.PutUint64(rawSwap[16:24], 1<<30)
		st, su, ok := parseDarwinSwapUsage(rawSwap)
		if !ok || st != 4<<30 || su != 1<<30 {
			t.Fatalf("parseDarwinSwapUsage got total=%d used=%d ok=%v", st, su, ok)
		}
		if _, _, ok := parseDarwinSwapUsage(rawSwap[:16]); ok {
			t.Fatal("expected truncated swap struct to fail")
		}

		// Metal budget helper (wired limit override, <=32 GiB 67%, >32 GiB 75%).
		if b := estimateDarwinMetalBudgetBytes(64<<30, 49152); b != 49152*1024*1024 {
			t.Fatalf("wired limit override got %d", b)
		}
		if b := estimateDarwinMetalBudgetBytes(32<<30, 0); b != uint64(math.Round(float64(32<<30)*0.67)) {
			t.Fatalf("32 GiB Metal budget got %d", b)
		}
		if b := estimateDarwinMetalBudgetBytes(64<<30, 0); b != uint64(math.Round(float64(64<<30)*0.75)) {
			t.Fatalf("64 GiB Metal budget got %d", b)
		}
	})

	t.Run("windows_cpu_monotonic_guard_and_memory_pressure", func(t *testing.T) {
		// Normal tick: kernel delta includes idle (GetSystemTimes semantics: total = dKernel + dUser).
		pct, ok := computeWindowsCPUUtilPct(1000, 2000, 500, 1250, 2600, 900)
		// dIdle=250, dKernel=600, dUser=400 -> total=1000, busy=750 -> 75.0%.
		if !ok || pct != 75.0 {
			t.Fatalf("Windows CPU normal got %v ok=%v, want 75.0 true", pct, ok)
		}
		// Zero delta.
		if _, ok := computeWindowsCPUUtilPct(1000, 2000, 500, 1000, 2000, 500); ok {
			t.Fatal("expected zero-delta Windows CPU tick to return false")
		}
		// Clock/VM tick regression must NOT underflow uint64.
		if _, ok := computeWindowsCPUUtilPct(1000, 2000, 500, 900, 2600, 900); ok {
			t.Fatal("expected idle rollback to return false instead of underflowing")
		}
		if _, ok := computeWindowsCPUUtilPct(1000, 2000, 500, 1200, 1900, 900); ok {
			t.Fatal("expected kernel rollback to return false instead of underflowing")
		}
		if _, ok := computeWindowsCPUUtilPct(1000, 2000, 500, 1200, 2600, 400); ok {
			t.Fatal("expected user rollback to return false instead of underflowing")
		}

		// Memory thresholds: 84 -> normal, 85 -> warn, 91 -> warn, 92 -> critical.
		memNormal := computeWindowsMemorySample(84, 32<<30, 8<<30, 48<<30, 20<<30)
		if memNormal.Pressure != "normal" || *memNormal.RamUsedBytes != 24<<30 || *memNormal.SwapTotalBytes != 16<<30 || *memNormal.SwapUsedBytes != 4<<30 {
			t.Fatalf("unexpected Windows normal memory: %+v", memNormal)
		}
		if got := computeWindowsMemorySample(85, 32<<30, 5<<30, 32<<30, 5<<30).Pressure; got != "warn" {
			t.Fatalf("memoryLoad=85 got %q, want warn", got)
		}
		if got := computeWindowsMemorySample(92, 32<<30, 2<<30, 48<<30, 2<<30).Pressure; got != "critical" {
			t.Fatalf("memoryLoad=92 got %q, want critical", got)
		}
	})
}

func TestPrometheusAndJSONSanitizationEdgeCases(t *testing.T) {
	body := strings.Join([]string{
		`# HELP llamacpp:prompt_tokens_total Prompt tokens`,
		`# TYPE llamacpp:prompt_tokens_total counter`,
		`llamacpp:prompt_tokens_total{model="qwen}3\"coder",slot="0"} 1.25e+04 1734180000000`,
		`llamacpp:prompt_tokens_cached_total{slot="0",model="a}b"} 7.5e+03`,
		`llamacpp:tokens_predicted_total 2.5e+03`,
		`llamacpp:prompt_seconds_total 4.5e+00`,
		`llamacpp:tokens_predicted_seconds_total 3.125e+01`,
		`llamacpp:kv_cache_usage_ratio NaN`,
		`llamacpp:requests_processing +Inf`,
		`llamacpp:requests_deferred -Inf`,
		`llamacpp:n_busy_slots_per_decode{broken="unterminated 1`,
	}, "\n")

	m, ok := parseLlamaMetrics([]byte(body))
	if !ok {
		t.Fatal("expected valid metrics despite quoted braces and scientific notation")
	}
	assertFloat(t, m.PromptTokensTotal, 12500)
	assertFloat(t, m.PromptTokensCachedTotal, 7500)
	assertFloat(t, m.TokensPredictedTotal, 2500)
	assertFloat(t, m.PromptSecondsTotal, 4.5)
	assertFloat(t, m.TokensPredictedSecondsTotal, 31.25)
	if m.KVCacheUsageRatio != nil || m.RequestsProcessing != nil || m.RequestsDeferred != nil || m.NBusySlotsPerDecode != nil {
		t.Fatalf("expected NaN/+Inf/-Inf/unterminated label lines to be dropped: %+v", m)
	}

	// Huge float must not overflow signed int in floatToIntPtr.
	huge := 1e30
	if got := floatToIntPtr(&huge); got != nil {
		t.Fatalf("expected huge float to return nil, got %d", *got)
	}
	neg := -5.0
	if got := floatToIntPtr(&neg); got != nil {
		t.Fatalf("expected negative float to return nil, got %d", *got)
	}
	nan := math.NaN()
	if got := floatToIntPtr(&nan); got != nil {
		t.Fatalf("expected NaN to return nil, got %d", *got)
	}

	// Effective bandwidth ignores +Inf / NaN ceilings instead of returning bogus 0%.
	tokS := 80.0
	infCeil := math.Inf(1)
	eff, util := EstimateEffectiveBandwidth(&tokS, 20_000_000_000, &infCeil)
	if eff == nil || *eff != 1600.0 {
		t.Fatalf("expected effective bandwidth 1600.0 GB/s, got %v", eff)
	}
	if util != nil {
		t.Fatalf("expected nil utilization for +Inf ceiling, got %v", *util)
	}
	nanTokS := math.NaN()
	eff, util = EstimateEffectiveBandwidth(&nanTokS, 20_000_000_000, nil)
	if eff != nil || util != nil {
		t.Fatalf("expected nil bandwidth for NaN decode tok/s, got eff=%v util=%v", eff, util)
	}
}

func TestLlamaCounterResetAndUnloadReloadAndPolyGenReset(t *testing.T) {
	t.Run("llama_counter_reset_same_model_restart", func(t *testing.T) {
		now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
		tick := 0
		temp := 70.0
		power := 280.0

		var scrapeSnap EngineTelemetrySnapshot
		c := NewTelemetryCollector(TelemetryOptions{
			ComputerID:   "comp-llama",
			ComputerName: "Llama Box",
			Now:          func() time.Time { return now },
			Hardware: &stubHardwareSampler{sample: HardwareSample{
				GPU: HardwareGpuSample{Name: "NVIDIA RTX 4090", Count: 1, TempC: &temp, PowerW: &power},
			}},
			Scrape: func(context.Context) (EngineTelemetrySnapshot, error) {
				tick++
				return scrapeSnap, nil
			},
		})

		// Tick 1 & 2: process #1 generating at 100 tok/s, GPU 70C / 280W.
		scrapeSnap = EngineTelemetrySnapshot{
			Available: true,
			Models: []EngineModelTelemetry{{
				ID:               "qwen3-30b",
				Engine:           "llama.cpp",
				MetricsAvailable: true,
				Metrics: &EngineMetricsSnapshot{
					RequestsProcessing:          float64Ptr(1),
					PromptTokensTotal:           float64Ptr(1000),
					PromptSecondsTotal:          float64Ptr(2.0),
					TokensPredictedTotal:        float64Ptr(500),
					TokensPredictedSecondsTotal: float64Ptr(5.0),
				},
			}},
		}
		c.CollectSnapshot(context.Background())

		now = now.Add(time.Second)
		scrapeSnap.Models[0].Metrics = &EngineMetricsSnapshot{
			RequestsProcessing:          float64Ptr(1),
			PromptTokensTotal:           float64Ptr(1500),
			PromptSecondsTotal:          float64Ptr(2.5),
			TokensPredictedTotal:        float64Ptr(600),
			TokensPredictedSecondsTotal: float64Ptr(6.0),
		}
		s2 := c.CollectSnapshot(context.Background())
		if s2.Speed.DecodeMaxTokS == nil || *s2.Speed.DecodeMaxTokS != 100.0 {
			t.Fatalf("expected decode max 100.0 before restart, got %v", s2.Speed.DecodeMaxTokS)
		}
		if s2.Hardware.Gpu.TempWorkingAvgC == nil || *s2.Hardware.Gpu.TempWorkingAvgC != 70.0 {
			t.Fatalf("expected working temp avg 70.0, got %v", s2.Hardware.Gpu.TempWorkingAvgC)
		}

		// Tick 3: llama-server restarted with SAME model ID; counters dropped from 600 -> 20.
		now = now.Add(2 * time.Second)
		temp = 50.0
		power = 160.0
		scrapeSnap.Models[0].Metrics = &EngineMetricsSnapshot{
			RequestsProcessing:          float64Ptr(1),
			PromptTokensTotal:           float64Ptr(200),
			PromptSecondsTotal:          float64Ptr(0.5),
			TokensPredictedTotal:        float64Ptr(20),
			TokensPredictedSecondsTotal: float64Ptr(0.5),
		}
		s3 := c.CollectSnapshot(context.Background())
		if s3.Speed.DecodeMinTokS != nil || s3.Speed.DecodeMaxTokS != nil {
			t.Fatalf("expected min/max reset after counter regression, got min=%v max=%v", s3.Speed.DecodeMinTokS, s3.Speed.DecodeMaxTokS)
		}
		if s3.Hardware.Gpu.TempWorkingAvgC == nil || *s3.Hardware.Gpu.TempWorkingAvgC != 50.0 {
			t.Fatalf("expected working temp reset to 50.0 after restart, got %v", s3.Hardware.Gpu.TempWorkingAvgC)
		}
		if s3.SessionTotals.SinceUnixMs == nil || *s3.SessionTotals.SinceUnixMs != uint64(now.UnixMilli()) {
			t.Fatalf("expected session since reset to %d, got %v", now.UnixMilli(), s3.SessionTotals.SinceUnixMs)
		}

		// Tick 4: next tick after restart produces clean 40 tok/s delta without negative spike.
		now = now.Add(time.Second)
		scrapeSnap.Models[0].Metrics = &EngineMetricsSnapshot{
			RequestsProcessing:          float64Ptr(1),
			PromptTokensTotal:           float64Ptr(200),
			PromptSecondsTotal:          float64Ptr(0.5),
			TokensPredictedTotal:        float64Ptr(60),
			TokensPredictedSecondsTotal: float64Ptr(1.5),
		}
		s4 := c.CollectSnapshot(context.Background())
		if s4.Speed.DecodeNowTokS == nil || *s4.Speed.DecodeNowTokS != 40.0 {
			t.Fatalf("expected clean post-restart decode delta 40.0, got %v", s4.Speed.DecodeNowTokS)
		}
	})

	t.Run("unload_then_reload_same_model_resets_working_averages", func(t *testing.T) {
		now := time.Date(2026, 12, 21, 10, 5, 0, 0, time.UTC)
		temp := 80.0
		var scrapeSnap EngineTelemetrySnapshot
		c := NewTelemetryCollector(TelemetryOptions{
			ComputerID: "comp-unload",
			Now:        func() time.Time { return now },
			Hardware: &stubHardwareSampler{sample: HardwareSample{
				GPU: HardwareGpuSample{Name: "NVIDIA RTX 4090", Count: 1, TempC: &temp},
			}},
			Scrape: func(context.Context) (EngineTelemetrySnapshot, error) { return scrapeSnap, nil },
		})

		scrapeSnap = EngineTelemetrySnapshot{
			Available: true,
			Models: []EngineModelTelemetry{{
				ID:               "model-a",
				Engine:           "llama.cpp",
				MetricsAvailable: true,
				Metrics:          &EngineMetricsSnapshot{RequestsProcessing: float64Ptr(1)},
			}},
		}
		s1 := c.CollectSnapshot(context.Background())
		if s1.Hardware.Gpu.TempWorkingAvgC == nil || *s1.Hardware.Gpu.TempWorkingAvgC != 80.0 {
			t.Fatalf("expected 80.0 working temp, got %v", s1.Hardware.Gpu.TempWorkingAvgC)
		}

		// Model unloads -> empty scrape.
		scrapeSnap = EngineTelemetrySnapshot{}
		sUnloaded := c.CollectSnapshot(context.Background())
		if sUnloaded.EngineState != "unloaded" {
			t.Fatalf("expected unloaded state, got %q", sUnloaded.EngineState)
		}

		// Same model reloads at cooler temperature 52C.
		temp = 52.0
		scrapeSnap = EngineTelemetrySnapshot{
			Available: true,
			Models: []EngineModelTelemetry{{
				ID:               "model-a",
				Engine:           "llama.cpp",
				MetricsAvailable: true,
				Metrics:          &EngineMetricsSnapshot{RequestsProcessing: float64Ptr(1)},
			}},
		}
		sReloaded := c.CollectSnapshot(context.Background())
		if sReloaded.Hardware.Gpu.TempWorkingAvgC == nil || *sReloaded.Hardware.Gpu.TempWorkingAvgC != 52.0 {
			t.Fatalf("expected reset working temp 52.0 after unload->reload, got %v", sReloaded.Hardware.Gpu.TempWorkingAvgC)
		}
	})

	t.Run("polystrata_gen_change_resets_working_averages", func(t *testing.T) {
		now := time.Date(2026, 12, 21, 10, 10, 0, 0, time.UTC)
		gen := int64(1)
		temp := 76.0
		c := NewTelemetryCollector(TelemetryOptions{
			ComputerID: "comp-poly",
			Now:        func() time.Time { return now },
			Hardware:   &stubHardwareSampler{sample: HardwareSample{}},
			Scrape: func(context.Context) (EngineTelemetrySnapshot, error) {
				g := gen
				tVal := temp
				return EngineTelemetrySnapshot{
					Available: true,
					Models: []EngineModelTelemetry{{
						ID:               "qwen3-coder",
						Engine:           "polystrata",
						MetricsAvailable: true,
						PolyStrata: &PolyStrataMetricsSnapshot{
							Engine:   &PolyStrataEngineInfo{Model: "Qwen3 Coder", Gen: &g},
							Live:     &PolyStrataLiveInfo{State: "generating"},
							Hardware: &PolyStrataHardwareInfo{GpuTemp: &tVal, GpuUtil: float64Ptr(80)},
						},
					}},
				}, nil
			},
		})
		s1 := c.CollectSnapshot(context.Background())
		if s1.Hardware.Gpu.TempWorkingAvgC == nil || *s1.Hardware.Gpu.TempWorkingAvgC != 76.0 {
			t.Fatalf("gen 1 working temp got %v, want 76.0", s1.Hardware.Gpu.TempWorkingAvgC)
		}
		gen = 2
		temp = 54.0
		s2 := c.CollectSnapshot(context.Background())
		if s2.Hardware.Gpu.TempWorkingAvgC == nil || *s2.Hardware.Gpu.TempWorkingAvgC != 54.0 {
			t.Fatalf("gen 2 working temp got %v, want 54.0 (reset on gen bump)", s2.Hardware.Gpu.TempWorkingAvgC)
		}
	})
}

func TestDiagnoseBottleneckAllSevenStatesAndBoundaries(t *testing.T) {
	gib := func(g float64) *uint64 {
		v := uint64(math.Round(g * 1024 * 1024 * 1024))
		return &v
	}
	u64 := func(v uint64) *uint64 { return &v }

	cases := []struct {
		name         string
		in           BottleneckInput
		wantCode     string
		wantSeverity string
	}{
		{
			name:         "unloaded_beats_swap_pressure",
			in:           BottleneckInput{EngineState: "unloaded", SwapUsedBytes: gib(8), RamUsedBytes: u64(95), RamTotalBytes: u64(100), MemoryPressure: "critical"},
			wantCode:     "unloaded",
			wantSeverity: "ok",
		},
		{
			name:         "swap_critical_exact_4gib_85pct_active",
			in:           BottleneckInput{EngineState: "generating", SwapUsedBytes: gib(4.0), RamUsedBytes: u64(85), RamTotalBytes: u64(100)},
			wantCode:     "swap_pressure",
			wantSeverity: "critical",
		},
		{
			name:         "swap_critical_idle_downgrades_severity_to_warn",
			in:           BottleneckInput{EngineState: "idle", SwapUsedBytes: gib(4.0), RamUsedBytes: u64(85), RamTotalBytes: u64(100)},
			wantCode:     "swap_pressure",
			wantSeverity: "warn",
		},
		{
			name:         "swap_warn_exact_2gib_80pct_generating",
			in:           BottleneckInput{EngineState: "generating", SwapUsedBytes: gib(2.0), RamUsedBytes: u64(80), RamTotalBytes: u64(100), DecodeTokS: float64Ptr(25)},
			wantCode:     "swap_pressure",
			wantSeverity: "warn",
		},
		{
			name:         "swap_warn_escalates_to_critical_when_slow_generating",
			in:           BottleneckInput{EngineState: "generating", SwapUsedBytes: gib(2.0), RamUsedBytes: u64(80), RamTotalBytes: u64(100), DecodeTokS: float64Ptr(5.9)},
			wantCode:     "swap_pressure",
			wantSeverity: "critical",
		},
		{
			name:         "just_below_swap_warn_1_99gib_is_healthy",
			in:           BottleneckInput{EngineState: "generating", SwapUsedBytes: gib(1.99), RamUsedBytes: u64(84), RamTotalBytes: u64(100), DecodeTokS: float64Ptr(60), GpuUtilPct: float64Ptr(90)},
			wantCode:     "healthy",
			wantSeverity: "ok",
		},
		{
			name:         "queue_wait_when_waiting_slot_positive",
			in:           BottleneckInput{EngineState: "generating", WaitingOnly: 1, Parallel: 4},
			wantCode:     "queue_wait",
			wantSeverity: "warn",
		},
		{
			name:         "idle_when_no_pressure_or_queue",
			in:           BottleneckInput{EngineState: "idle"},
			wantCode:     "idle",
			wantSeverity: "ok",
		},
		{
			name:         "ssd_cold_experts_boundary_met",
			in:           BottleneckInput{EngineState: "generating", DiskReadMbS: float64Ptr(150.0), GpuUtilPct: float64Ptr(64.9), DecodeTokS: float64Ptr(9.9)},
			wantCode:     "ssd_cold_experts",
			wantSeverity: "warn",
		},
		{
			name:         "ssd_cold_experts_not_triggered_at_gpu_65",
			in:           BottleneckInput{EngineState: "generating", DiskReadMbS: float64Ptr(200.0), GpuUtilPct: float64Ptr(65.0), DecodeTokS: float64Ptr(9.9)},
			wantCode:     "healthy",
			wantSeverity: "ok",
		},
		{
			name:         "cold_prefill_boundary_4096_under_50pct_cached",
			in:           BottleneckInput{EngineState: "reading", PromptRead: 1024, PromptTotal: 8192, ReusedTokens: 4095, PrefillTokS: float64Ptr(600)},
			wantCode:     "cold_prefill",
			wantSeverity: "warn",
		},
		{
			name:         "warm_prefill_50pct_cached_is_healthy",
			in:           BottleneckInput{EngineState: "reading", PromptRead: 4096, PromptTotal: 8192, ReusedTokens: 4096, PrefillTokS: float64Ptr(600)},
			wantCode:     "healthy",
			wantSeverity: "ok",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := DiagnoseBottleneck(tc.in)
			if got.Code != tc.wantCode || got.Severity != tc.wantSeverity {
				t.Fatalf("DiagnoseBottleneck(%s) = (%q, %q), want (%q, %q); summary=%q",
					tc.name, got.Code, got.Severity, tc.wantCode, tc.wantSeverity, got.Summary)
			}
		})
	}
}

func TestEngineTelemetrySSRFRejectionMatrix(t *testing.T) {
	cases := []struct {
		name       string
		baseURL    string
		healthURL  string
		slotsURL   string
		metricsURL string
		wantSkip   string
	}{
		{"ipv4_non_loopback", "http://192.168.1.50:8080/v1", "", "", "", "non_loopback"},
		{"public_hostname", "http://example.com:8080/v1", "", "", "", "non_loopback"},
		{"ipv6_non_loopback", "http://[2001:db8::1]:8080/v1", "", "", "", "non_loopback"},
		{"file_scheme", "file:///etc/passwd", "", "", "", "non_loopback"},
		{"malformed_url", "http://[::1", "", "", "", "non_loopback"},
		{"health_host_mismatch", "http://127.0.0.1:8080/v1", "http://127.0.0.1:9090/health", "", "", "host_mismatch"},
		{"metrics_host_mismatch", "http://127.0.0.1:8080/v1", "", "", "http://127.0.0.1:9999/metrics", "host_mismatch"},
		{"metrics_non_loopback", "http://127.0.0.1:8080/v1", "", "", "http://10.0.0.5:8080/metrics", "non_loopback"},
		{"ipv6_loopback_accepted", "http://[::1]:8080/v1", "", "/slots", "/metrics", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			target := buildEngineTelemetryTarget("m1", "llama.cpp", "gpu:0", EngineTelemetryBasisRuntimeIndex, tc.baseURL, tc.healthURL, tc.slotsURL, tc.metricsURL, "")
			if target.skipReason != tc.wantSkip {
				t.Fatalf("skipReason = %q, want %q (target=%+v)", target.skipReason, tc.wantSkip, target)
			}
		})
	}

	// Redirect from loopback to external target must be refused (ErrUseLastResponse -> http_error).
	redirectServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://169.254.169.254/latest/meta-data/", http.StatusFound)
	}))
	defer redirectServer.Close()
	client := newEngineTelemetryClient()
	defer client.CloseIdleConnections()
	_, _, reason := scrapeLoopback(context.Background(), client, redirectServer.URL+"/metrics", engineTelemetryTarget{})
	if reason != "http_error" {
		t.Fatalf("expected redirect to fail with http_error, got %q", reason)
	}
}

func TestTelemetryCollectorRapidBurstsAndSlowScrapeCancellation(t *testing.T) {
	var stopCount atomic.Int32
	stopper := &countingHardwareStopper{onStop: func() { stopCount.Add(1) }}

	var activeScrapes atomic.Int32
	var maxConcurrentScrapes atomic.Int32
	updates := make(chan TelemetryUpdate, 64)

	scrapeEntered := make(chan struct{}, 4)
	releaseHandoffScrape := make(chan struct{})
	var scrapeMode atomic.Int32 // 1 = block until ctx.Done, 2 = block until releaseHandoffScrape, 0 = fast
	scrapeMode.Store(1)

	collector := NewTelemetryCollector(TelemetryOptions{
		ComputerID: "comp-burst",
		Hardware:   stopper,
		Publish: func(u TelemetryUpdate) {
			select {
			case updates <- u:
			default:
			}
		},
		Scrape: func(ctx context.Context) (EngineTelemetrySnapshot, error) {
			inFlight := activeScrapes.Add(1)
			for {
				prev := maxConcurrentScrapes.Load()
				if inFlight <= prev || maxConcurrentScrapes.CompareAndSwap(prev, inFlight) {
					break
				}
			}
			defer activeScrapes.Add(-1)

			switch scrapeMode.Load() {
			case 1:
				scrapeMode.Store(0)
				select {
				case scrapeEntered <- struct{}{}:
				default:
				}
				<-ctx.Done()
				return EngineTelemetrySnapshot{}, ctx.Err()
			case 2:
				scrapeMode.Store(0)
				select {
				case scrapeEntered <- struct{}{}:
				default:
				}
				// Simulate a scrape that takes a moment to unwind even after ctx cancels.
				<-releaseHandoffScrape
				return EngineTelemetrySnapshot{}, ctx.Err()
			default:
				return EngineTelemetrySnapshot{}, nil
			}
		},
	})
	defer collector.Close()

	// 1. Slow scrape cancellation: loop exits promptly via ctx.Done() and invokes hardware.Stop().
	collector.Subscribe(10*time.Second, 500*time.Millisecond)
	done1 := collector.loopDone()
	select {
	case <-scrapeEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("slow scrape never started")
	}
	collector.Unsubscribe()
	select {
	case <-done1:
	case <-time.After(2 * time.Second):
		t.Fatal("collector loop did not exit promptly when slow scrape was canceled")
	}
	if stopCount.Load() == 0 {
		t.Fatal("expected hardware.Stop() to be invoked on unsubscribe")
	}

	// 2. Unsubscribe + immediate re-Subscribe while an earlier scrape is still unwinding:
	// the single existing loop must adopt the new lease without spawning a concurrent loop.
	scrapeMode.Store(2)
	collector.Subscribe(10*time.Second, 500*time.Millisecond)
	doneHandoff := collector.loopDone()
	select {
	case <-scrapeEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("handoff scrape never started")
	}
	collector.Unsubscribe()
	collector.Subscribe(10*time.Second, 500*time.Millisecond)
	if collector.loopDone() != doneHandoff {
		t.Fatal("expected re-subscribe during unwinding scrape to reuse the existing single loop")
	}
	close(releaseHandoffScrape)
	select {
	case u := <-updates:
		if u.Status != TelemetryStatusOk || u.Snapshot == nil {
			t.Fatalf("unexpected update after lease handoff: %+v", u)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("re-subscribed lease did not emit initial snapshot after handoff")
	}
	collector.Unsubscribe()
	select {
	case <-doneHandoff:
	case <-time.After(2 * time.Second):
		t.Fatal("handoff loop did not exit after unsubscribe")
	}

	// 3. Rapid sequential subscribe/unsubscribe burst must keep at most one loop
	// goroutine alive at a time and leave zero leaked goroutines when idle.
	runtime.GC()
	beforeGoroutines := runtime.NumGoroutine()
	for i := 0; i < 40; i++ {
		collector.Subscribe(5*time.Second, 500*time.Millisecond)
		if i%2 == 0 {
			collector.Unsubscribe()
		}
	}
	doneSeq := collector.loopDone()
	collector.Unsubscribe()
	if doneSeq != nil {
		select {
		case <-doneSeq:
		case <-time.After(2 * time.Second):
			t.Fatal("collector loop did not exit after sequential burst unsubscribe")
		}
	}
	collector.waitAllLoops()
	if collector.Active() || collector.loopDone() != nil {
		t.Fatalf("collector must be completely idle after sequential burst: active=%v doneCh=%v", collector.Active(), collector.loopDone())
	}
	if after := runtime.NumGoroutine(); after > beforeGoroutines+4 {
		t.Fatalf("unexpected goroutine growth after sequential burst: before=%d after=%d", beforeGoroutines, after)
	}

	// 4. Concurrent subscribe/unsubscribe storm across multiple callers must preserve
	// the single-loop invariant (max concurrent scrapes == 1) and drain cleanly.
	var burstWG sync.WaitGroup
	for g := 0; g < 4; g++ {
		burstWG.Add(1)
		go func(id int) {
			defer burstWG.Done()
			for i := 0; i < 25; i++ {
				collector.Subscribe(5*time.Second, time.Duration(500+(id*100))*time.Millisecond)
				if i%2 == 0 {
					collector.Unsubscribe()
				}
			}
		}(g)
	}
	burstWG.Wait()

	doneLast := collector.loopDone()
	collector.Unsubscribe()
	if doneLast != nil {
		select {
		case <-doneLast:
		case <-time.After(2 * time.Second):
			t.Fatal("final collector loop did not exit after concurrent burst unsubscribe")
		}
	}
	collector.waitAllLoops()
	if collector.Active() || collector.loopDone() != nil {
		t.Fatalf("collector must be completely idle after concurrent burst: active=%v doneCh=%v", collector.Active(), collector.loopDone())
	}
	if peak := maxConcurrentScrapes.Load(); peak != 1 {
		t.Fatalf("expected single-loop invariant (max concurrent scrapes = 1), got %d", peak)
	}
}

func TestTelemetryCollectorSubscribeDuringStopHardwareAdoptsLease(t *testing.T) {
	stopEntered := make(chan struct{}, 2)
	releaseStop := make(chan struct{})
	var blockStop atomic.Bool
	blockStop.Store(true)
	var sampleWhileStopping atomic.Bool
	var inStop atomic.Bool

	stopper := &blockingHardwareStopper{
		onSample: func() {
			if inStop.Load() {
				sampleWhileStopping.Store(true)
			}
		},
		onStop: func() {
			inStop.Store(true)
			defer inStop.Store(false)
			if blockStop.CompareAndSwap(true, false) {
				stopEntered <- struct{}{}
				<-releaseStop
			}
		},
	}

	updates := make(chan TelemetryUpdate, 16)
	collector := NewTelemetryCollector(TelemetryOptions{
		ComputerID: "comp-stop-handoff",
		Hardware:   stopper,
		Publish:    func(u TelemetryUpdate) { updates <- u },
		Scrape:     func(context.Context) (EngineTelemetrySnapshot, error) { return EngineTelemetrySnapshot{}, nil },
	})
	defer collector.Close()

	collector.Subscribe(10*time.Second, 500*time.Millisecond)
	doneCh := collector.loopDone()
	select {
	case <-updates:
	case <-time.After(2 * time.Second):
		t.Fatal("initial snapshot never arrived")
	}

	collector.Unsubscribe()
	select {
	case <-stopEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("hardware.Stop() was not called after unsubscribe")
	}

	// Re-subscribe while hardware.Stop() is still running. The existing loop must
	// finish Stop() first, never call Sample() concurrently with Stop(), and adopt
	// the new lease on the same loop goroutine.
	collector.Subscribe(10*time.Second, 500*time.Millisecond)
	if collector.loopDone() != doneCh {
		t.Fatal("expected re-subscribe during hardware.Stop() to reuse existing loop")
	}
	close(releaseStop)

	select {
	case u := <-updates:
		if u.Status != TelemetryStatusOk || u.Snapshot == nil {
			t.Fatalf("unexpected snapshot after stop handoff: %+v", u)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("adopted lease did not emit snapshot after hardware.Stop() finished")
	}
	if sampleWhileStopping.Load() {
		t.Fatal("hardware.Sample() ran concurrently with hardware.Stop()")
	}

	collector.Unsubscribe()
	select {
	case <-doneCh:
	case <-time.After(2 * time.Second):
		t.Fatal("loop did not exit after final unsubscribe")
	}
	collector.waitAllLoops()
}

type blockingHardwareStopper struct {
	onSample func()
	onStop   func()
}

func (s *blockingHardwareStopper) Sample(context.Context, bool) HardwareSample {
	if s.onSample != nil {
		s.onSample()
	}
	return HardwareSample{}
}

func (s *blockingHardwareStopper) Stop() {
	if s.onStop != nil {
		s.onStop()
	}
}

type countingHardwareStopper struct {
	onStop func()
}

func (s *countingHardwareStopper) Sample(context.Context, bool) HardwareSample {
	return HardwareSample{}
}

func (s *countingHardwareStopper) Stop() {
	if s.onStop != nil {
		s.onStop()
	}
}

func TestTelemetryCollectorHistoryRingEncodesValidJSON(t *testing.T) {
	var ring telemetryHistoryRing
	for i := 0; i < 75; i++ {
		var dec *float64
		if i%3 != 0 {
			v := float64(40 + i)
			dec = &v
		}
		nan := math.NaN()
		ring.push(dec, &nan, nil, nil, nil, nil, nil, nil, nil, nil)
	}
	wireHist := ringToWireHistory(&ring)
	if len(wireHist.DecodeTokS) != telemetryHistoryCapacity {
		t.Fatalf("expected capped 60 history entries, got %d", len(wireHist.DecodeTokS))
	}
	raw, err := json.Marshal(wireHist)
	if err != nil {
		t.Fatalf("marshal wire history failed: %v", err)
	}
	if strings.Contains(string(raw), "NaN") || strings.Contains(string(raw), "Inf") {
		t.Fatalf("history JSON contained non-finite token: %s", raw)
	}
}
