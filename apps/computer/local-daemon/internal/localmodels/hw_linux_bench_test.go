//go:build linux

package localmodels

import (
	"context"
	"testing"
	"time"
)

func BenchmarkLinuxProcAndSysSample(b *testing.B) {
	probe := &linuxHardwareProbe{
		nvidiaSmiLooked: true,
		nvidiaSmiPath:   "",
	}
	ctx := context.Background()
	// Prime static cpuinfo + baseline CPU/disk deltas.
	probe.Sample(ctx, false)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		sample := probe.Sample(ctx, false)
		if sample.Memory.RamTotalBytes == nil {
			b.Fatal("expected /proc/meminfo RamTotalBytes")
		}
	}
}

func BenchmarkCollectSnapshotRealLinuxProcAndCachedGPU(b *testing.B) {
	gpu, pcie := parseNvidiaSMICSV(benchNvidiaSMICSV)
	now := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	probe := &linuxHardwareProbe{
		nvidiaSmiLooked: true,
		nvidiaSmiPath:   "/usr/bin/nvidia-smi",
		nowFn:           func() time.Time { return now },
		cachedGPU:       gpu,
		cachedPCIe:      pcie,
		cachedGPUAt:     now,
		hasCachedGPU:    true,
		streamActive:    true, // Simulates warm persistent nvidia-smi -lms stream delivering cached GPU without subprocess fork per tick.
	}
	slots, _ := parseSlotsBody(benchLlamaSlotsBody)
	tick := 0.0
	collector := NewTelemetryCollector(TelemetryOptions{
		ComputerID:   "bench-linux-live",
		ComputerName: "Host 118",
		Now:          func() time.Time { return now },
		Hardware:     probe,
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
		if snap.Hardware.Gpu.Count != 4 || snap.Hardware.Memory.RamTotalBytes == nil {
			b.Fatal("unexpected snapshot")
		}
	}
}
