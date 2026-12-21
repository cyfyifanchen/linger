package localmodels

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func buildRealisticPolyStrataJSON() []byte {
	requests := make([]map[string]any, 0, 20)
	for i := 0; i < 20; i++ {
		requests = append(requests, map[string]any{
			"id":                   "req-bench-" + string(rune('a'+(i%26))),
			"time":                 1734180000.0 + float64(i)*3.5,
			"duration_s":           4.2,
			"finish":               "stop",
			"gen":                  1,
			"prompt_tokens":        8192 + i*128,
			"reused":               6144 + i*64,
			"output_tokens":        280 + i*5,
			"first_engine_token_s": 0.42,
			"prompt_ms":            380.5,
			"decode_ms":            3600.0,
			"decode_tok_s":         77.8,
			"hit_rate":             0.92,
			"pcie_share":           0.08,
		})
	}
	hist60 := make([]float64, 60)
	for i := range hist60 {
		hist60[i] = 68.0 + float64(i%12)
	}
	doc := map[string]any{
		"time": 1734180120.5,
		"engine": map[string]any{
			"model":            "Qwen3-Coder-30B-A3B",
			"max_context":      131072,
			"gen":              1,
			"version":          "0.4.2",
			"expert_slots":     128,
			"expert_cache_mib": 14336.0,
			"batch_slots":      4,
		},
		"live": map[string]any{
			"state":              "generating",
			"phase":              "generating",
			"prompt_tokens":      16384,
			"prompt_read":        16384,
			"prompt_total":       16384,
			"reused":             14336,
			"generated":          312,
			"max_tokens":         4096,
			"elapsed_s":          4.1,
			"tok_s":              77.6,
			"prefill_tok_s_mean": 1820.4,
			"parallel":           4,
			"running":            1,
			"queued":             0,
			"waiting":            0,
		},
		"totals": map[string]any{
			"since":         1734176400.0,
			"requests":      42,
			"prompt_tokens": 512000,
			"reused":        410000,
			"output_tokens": 18500,
			"prompt_ms":     58200.0,
			"decode_ms":     245000.0,
		},
		"conversation_cache": map[string]any{
			"enabled":         true,
			"budget_mib":      8192.0,
			"slots":           8,
			"parked":          3,
			"bytes":           3221225472,
			"evictions":       1,
			"parks":           12,
			"restores":        9,
			"requests":        42,
			"requests_reused": 34,
		},
		"hardware_static": map[string]any{
			"gpu_name":           "NVIDIA RTX PRO 6000 Blackwell Workstation Edition",
			"gpu_vram_total_mib": 391548.0,
			"gpu_count":          4,
			"cpu_name":           "Intel(R) Xeon(R) Platinum 8473C",
			"cores":              104,
			"threads":            208,
		},
		"hardware": map[string]any{
			"gpu_util":           86.0,
			"gpu_mem_used":       211596000000.0,
			"gpu_mem_total":      410568000000.0,
			"gpu_temp":           64.0,
			"gpu_power":          482.5,
			"gpu_power_limit":    2000.0,
			"gpu_pcie_gen":       5,
			"gpu_pcie_gen_max":   5,
			"gpu_pcie_width":     16,
			"gpu_pcie_width_max": 16,
			"gpu_pcie_rx_mb":     412.5,
			"gpu_pcie_tx_mb":     64.2,
			"cpu":                14.2,
			"ram_used":           170000000000.0,
			"ram_total":          540000000000.0,
			"swap_used":          0.0,
			"swap_total":         102000000000.0,
			"memory_pressure":    "normal",
			"disk_read_mb":       12.4,
			"disk_write_mb":      4.1,
			"gpus": []map[string]any{
				{"index": 0, "name": "NVIDIA RTX PRO 6000 Blackwell", "util": 86, "mem_used": 52899000000.0, "mem_total": 102642000000.0, "temp": 64, "power": 135.2, "power_limit": 500.0},
				{"index": 1, "name": "NVIDIA RTX PRO 6000 Blackwell", "util": 82, "mem_used": 52899000000.0, "mem_total": 102642000000.0, "temp": 62, "power": 120.1, "power_limit": 500.0},
				{"index": 2, "name": "NVIDIA RTX PRO 6000 Blackwell", "util": 79, "mem_used": 52899000000.0, "mem_total": 102642000000.0, "temp": 60, "power": 115.0, "power_limit": 500.0},
				{"index": 3, "name": "NVIDIA RTX PRO 6000 Blackwell", "util": 77, "mem_used": 52899000000.0, "mem_total": 102642000000.0, "temp": 59, "power": 112.2, "power_limit": 500.0},
			},
		},
		"history": map[string]any{
			"tok_s":              hist60,
			"prefill_tok_s_mean": hist60,
			"gpu_util":           hist60,
			"gpu_mem_used":       hist60,
			"gpu_temp":           hist60,
			"gpu_power":          hist60,
			"gpu_pcie_rx_mb":     hist60,
			"cpu":                hist60,
			"disk_read_mb":       hist60,
			"ram_used":           hist60,
		},
		"requests": requests,
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		panic(err)
	}
	return raw
}

var (
	benchLlamaMetricsBody = []byte(strings.Join([]string{
		"# HELP llamacpp:prompt_tokens_total Number of prompt tokens processed.",
		"# TYPE llamacpp:prompt_tokens_total counter",
		"llamacpp:prompt_tokens_total 248320",
		"llamacpp:prompt_tokens_cached_total 194560",
		"llamacpp:tokens_predicted_total 18420",
		"llamacpp:prompt_seconds_total 142.35",
		"llamacpp:tokens_predicted_seconds_total 248.92",
		"llamacpp:prompt_tokens_seconds 1744.4",
		"llamacpp:predicted_tokens_seconds 74.0",
		"llamacpp:kv_cache_usage_ratio 0.3125",
		"llamacpp:requests_processing 1",
		"llamacpp:requests_deferred 0",
		"llamacpp:n_busy_slots_per_decode 1",
	}, "\n"))
	benchLlamaSlotsBody = []byte(`[
		{"id":0,"is_processing":true,"state":"processing","n_ctx":131072,"n_past":18432,"n_decoded":320,"n_prompt":18112,"n_cached":14336,"timings":{"prompt_n":3776,"prompt_ms":1920.5,"prompt_per_second":1966.1,"predicted_n":320,"predicted_ms":4120.2,"predicted_per_second":77.67,"cache_n":14336}},
		{"id":1,"is_processing":false,"state":"idle","n_ctx":131072,"n_past":0,"n_decoded":0},
		{"id":2,"is_processing":false,"state":"idle","n_ctx":131072,"n_past":0,"n_decoded":0},
		{"id":3,"is_processing":false,"state":"idle","n_ctx":131072,"n_past":0,"n_decoded":0}
	]`)
	benchNvidiaSMICSV = []byte(strings.Join([]string{
		"0, NVIDIA RTX PRO 6000 Blackwell Workstation Edition, 84, 26535, 97887, 62, 135.10, 500.00, 5, 5, 16, 16",
		"1, NVIDIA RTX PRO 6000 Blackwell Workstation Edition, 79, 23198, 97887, 60, 121.24, 500.00, 5, 5, 16, 16",
		"2, NVIDIA RTX PRO 6000 Blackwell Workstation Edition, 81, 88516, 97887, 64, 142.95, 500.00, 5, 5, 16, 16",
		"3, NVIDIA RTX PRO 6000 Blackwell Workstation Edition, 76, 73347, 97887, 58, 115.63, 500.00, 5, 5, 16, 16",
	}, "\n"))
)

func BenchmarkParsePolyStrataMetrics(b *testing.B) {
	payload := buildRealisticPolyStrataJSON()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		parsed, ok := parsePolyStrataMetrics(payload)
		if !ok || parsed.Engine == nil {
			b.Fatal("parse failed")
		}
	}
}

func BenchmarkParseLlamaMetricsAndSlots(b *testing.B) {
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		m, okM := parseLlamaMetrics(benchLlamaMetricsBody)
		s, okS := parseSlotsBody(benchLlamaSlotsBody)
		if !okM || !okS || m.PromptTokensTotal == nil || s.TotalSlots != 4 {
			b.Fatal("parse failed")
		}
	}
}

func BenchmarkParseNvidiaSMICSV4GPU(b *testing.B) {
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		gpu, pcie := parseNvidiaSMICSV(benchNvidiaSMICSV)
		if gpu.Count != 4 || pcie == nil {
			b.Fatal("parse failed")
		}
	}
}

func BenchmarkCollectSnapshotPolyStrata(b *testing.B) {
	poly, ok := parsePolyStrataMetrics(buildRealisticPolyStrataJSON())
	if !ok {
		b.Fatal("fixture parse failed")
	}
	now := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	collector := NewTelemetryCollector(TelemetryOptions{
		ComputerID:   "bench-poly",
		ComputerName: "Workstation",
		Now:          func() time.Time { now = now.Add(time.Second); return now },
		Hardware:     &stubHardwareSampler{sample: HardwareSample{}},
		Scrape: func(context.Context) (EngineTelemetrySnapshot, error) {
			return EngineTelemetrySnapshot{
				Available: true,
				Models: []EngineModelTelemetry{{
					ID:               "qwen3-coder-30b",
					Engine:           "polystrata",
					MetricsAvailable: true,
					PolyStrata:       &poly,
				}},
			}, nil
		},
	})
	ctx := context.Background()
	// Warm history ring to steady-state 60 ticks.
	for i := 0; i < telemetryHistoryCapacity; i++ {
		collector.CollectSnapshot(ctx)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		snap := collector.CollectSnapshot(ctx)
		if snap.SchemaVersion != "2.0" {
			b.Fatal("unexpected schema version")
		}
	}
}

func BenchmarkCollectSnapshotLlamaSteadyState(b *testing.B) {
	gpu, pcie := parseNvidiaSMICSV(benchNvidiaSMICSV)
	cpuUtil := 18.4
	ramUsed := uint64(170 << 30)
	ramTotal := uint64(503 << 30)
	diskRead := 12.5
	hwSample := HardwareSample{
		GPU:    gpu,
		PCIe:   pcie,
		CPU:    HardwareCpuSample{Name: "Intel Xeon Platinum 8473C", UtilPct: &cpuUtil},
		Memory: HardwareMemorySample{RamUsedBytes: &ramUsed, RamTotalBytes: &ramTotal, Pressure: "normal"},
		Disk:   HardwareDiskSample{ReadMbS: &diskRead},
	}
	slots, _ := parseSlotsBody(benchLlamaSlotsBody)
	now := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	tick := 0.0
	collector := NewTelemetryCollector(TelemetryOptions{
		ComputerID:   "bench-llama",
		ComputerName: "Workstation",
		Now:          func() time.Time { now = now.Add(time.Second); return now },
		Hardware:     &stubHardwareSampler{sample: hwSample},
		Scrape: func(context.Context) (EngineTelemetrySnapshot, error) {
			tick++
			return EngineTelemetrySnapshot{
				Available: true,
				Models: []EngineModelTelemetry{{
					ID:               "qwen3-coder-30b",
					Engine:           "llama.cpp",
					ContextTokens:    131072,
					MetricsAvailable: true,
					SlotsAvailable:   true,
					Slots:            &slots,
					Metrics: &EngineMetricsSnapshot{
						RequestsProcessing:          float64Ptr(1),
						PromptTokensTotal:           float64Ptr(248320 + tick*100),
						PromptTokensCachedTotal:     float64Ptr(194560 + tick*400),
						TokensPredictedTotal:        float64Ptr(18420 + tick*75),
						PromptSecondsTotal:          float64Ptr(142.35 + tick*0.05),
						TokensPredictedSecondsTotal: float64Ptr(248.92 + tick*1.0),
						KVCacheUsageRatio:           float64Ptr(0.3125),
					},
				}},
			}, nil
		},
	})
	ctx := context.Background()
	for i := 0; i < telemetryHistoryCapacity; i++ {
		collector.CollectSnapshot(ctx)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		snap := collector.CollectSnapshot(ctx)
		if snap.EngineState != "generating" {
			b.Fatalf("expected generating, got %q", snap.EngineState)
		}
	}
}

func BenchmarkMarshalRunnerSystemTelemetryFrame(b *testing.B) {
	poly, _ := parsePolyStrataMetrics(buildRealisticPolyStrataJSON())
	collector := NewTelemetryCollector(TelemetryOptions{
		ComputerID:   "bench-wire",
		ComputerName: "Workstation",
		Hardware:     &stubHardwareSampler{sample: HardwareSample{}},
		Scrape: func(context.Context) (EngineTelemetrySnapshot, error) {
			return EngineTelemetrySnapshot{
				Available: true,
				Models: []EngineModelTelemetry{{
					ID:               "qwen3-coder-30b",
					Engine:           "polystrata",
					MetricsAvailable: true,
					PolyStrata:       &poly,
				}},
			}, nil
		},
	})
	snap := collector.CollectSnapshot(context.Background())
	frame := wire.RunnerSystemTelemetry{
		Type:            wire.TypeRunnerSystemTelemetry,
		ProtocolVersion: "2",
		RunnerID:        "bench-wire",
		ConnectionEpoch: 1,
		SentAt:          "2026-12-21T12:00:00Z",
		Revision:        42,
		Status:          TelemetryStatusOk,
		Snapshot:        &snap,
	}
	b.ReportAllocs()
	b.ResetTimer()
	var totalBytes int64
	for i := 0; i < b.N; i++ {
		raw, err := json.Marshal(frame)
		if err != nil {
			b.Fatal(err)
		}
		totalBytes = int64(len(raw))
	}
	b.ReportMetric(float64(totalBytes), "frame_bytes")
}
