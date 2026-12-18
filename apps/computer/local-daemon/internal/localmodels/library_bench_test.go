package localmodels

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestToolSupportsBenchmark(t *testing.T) {
	t.Run("tool.json capability map", func(t *testing.T) {
		root := t.TempDir()
		modDir := filepath.Join(root, "modules")
		if err := os.MkdirAll(modDir, 0o755); err != nil {
			t.Fatal(err)
		}
		manifest := `{"version":"0.2.6","capabilities":{"benchmark":"1.0"}}`
		if err := os.WriteFile(filepath.Join(root, "tool.json"), []byte(manifest), 0o600); err != nil {
			t.Fatal(err)
		}
		tool := &Tool{Python: "python3", ModuleDirectory: modDir}
		if !tool.SupportsBenchmark() {
			t.Fatal("expected SupportsBenchmark=true from tool.json capabilities")
		}
	})

	t.Run("unpacked compatibility.json fallback", func(t *testing.T) {
		root := t.TempDir()
		pkgDir := filepath.Join(root, "modules", "localmodels")
		if err := os.MkdirAll(pkgDir, 0o755); err != nil {
			t.Fatal(err)
		}
		compat := `{"cliContract":"4.0","capabilities":{"benchmark":"1.0"}}`
		if err := os.WriteFile(filepath.Join(pkgDir, "compatibility.json"), []byte(compat), 0o600); err != nil {
			t.Fatal(err)
		}
		tool := &Tool{Python: "python3", ModuleDirectory: filepath.Join(root, "modules")}
		if !tool.SupportsBenchmark() {
			t.Fatal("expected SupportsBenchmark=true from unpacked compatibility.json")
		}
	})

	t.Run("unsupported kit returns false", func(t *testing.T) {
		root := t.TempDir()
		modDir := filepath.Join(root, "modules")
		if err := os.MkdirAll(modDir, 0o755); err != nil {
			t.Fatal(err)
		}
		manifest := `{"version":"0.2.5","capabilities":{"speech":"1.0"},"assets":{"localmodels/__main__.py":"abc"}}`
		if err := os.WriteFile(filepath.Join(root, "tool.json"), []byte(manifest), 0o600); err != nil {
			t.Fatal(err)
		}
		tool := &Tool{Python: "python3", ModuleDirectory: modDir}
		if tool.SupportsBenchmark() {
			t.Fatal("expected SupportsBenchmark=false for kit without benchmark capability or bench_cli.py")
		}
	})
}

func TestLibraryJobSlugParity(t *testing.T) {
	cases := []struct {
		modelID string
		want    string
	}{
		{"qwen3:30b-a3b", "qwen3_30b-a3b"},
		{"qwen3-4b:Q4_K_M", "qwen3-4b_Q4_K_M"},
		{"gemma.3:27b:UD-Q4_K_XL", "gemma.3_27b_UD-Q4_K_XL"},
		{"llama3.2", "llama3.2"},
	}
	for _, tc := range cases {
		got, err := libraryJobSlug(tc.modelID)
		if err != nil {
			t.Fatalf("libraryJobSlug(%q) unexpected error: %v", tc.modelID, err)
		}
		if got != tc.want {
			t.Fatalf("libraryJobSlug(%q) = %q, want %q", tc.modelID, got, tc.want)
		}
	}
	for _, bad := range []string{"", "-flag", "../escape", "a/b", "model with space"} {
		if _, err := libraryJobSlug(bad); err == nil {
			t.Fatalf("libraryJobSlug(%q) expected error", bad)
		}
	}
}

func TestDiskJobFileIgnoresBenchKind(t *testing.T) {
	stateDir := t.TempDir()
	jobsDir := filepath.Join(stateDir, "library", "jobs")
	if err := os.MkdirAll(jobsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	modelID := "qwen3:4b"
	slug, err := libraryJobSlug(modelID)
	if err != nil {
		t.Fatal(err)
	}
	jobPath := filepath.Join(jobsDir, slug+".json")

	// kind=="bench" must NOT disable fast-path loaded-state readers.
	if err := os.WriteFile(jobPath, []byte(`{"schema":"localmodels.library-job/v1","kind":"bench","model":"qwen3:4b","pid":99999}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if hasDiskJobFile(stateDir, modelID) {
		t.Fatal("hasDiskJobFile returned true for kind=bench")
	}
	if hasAnyDiskJobFiles(stateDir) {
		t.Fatal("hasAnyDiskJobFiles returned true when only kind=bench job file exists")
	}

	// kind=="load" MUST still return true.
	if err := os.WriteFile(jobPath, []byte(`{"schema":"localmodels.library-job/v1","kind":"load","model":"qwen3:4b","pid":99999}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if !hasDiskJobFile(stateDir, modelID) {
		t.Fatal("hasDiskJobFile returned false for kind=load")
	}
	if !hasAnyDiskJobFiles(stateDir) {
		t.Fatal("hasAnyDiskJobFiles returned false for kind=load")
	}

	// Corrupt JSON must fail closed (true).
	if err := os.WriteFile(jobPath, []byte(`{corrupt`), 0o600); err != nil {
		t.Fatal(err)
	}
	if !hasDiskJobFile(stateDir, modelID) {
		t.Fatal("hasDiskJobFile did not fail closed on corrupt JSON")
	}

	// Non-regular files (such as symlinks) must fail closed (true) even when pointing to kind=bench.
	if runtime.GOOS != "windows" {
		benchTarget := filepath.Join(t.TempDir(), "bench.json")
		if err := os.WriteFile(benchTarget, []byte(`{"schema":"localmodels.library-job/v1","kind":"bench","model":"qwen3:4b","pid":99999}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(jobPath); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(benchTarget, jobPath); err != nil {
			t.Fatal(err)
		}
		if !hasDiskJobFile(stateDir, modelID) {
			t.Fatal("hasDiskJobFile did not fail closed on symlink to kind=bench")
		}
		if !hasAnyDiskJobFiles(stateDir) {
			t.Fatal("hasAnyDiskJobFiles did not fail closed on symlink to kind=bench")
		}
	}
}

func TestReadBenchHistoryFile(t *testing.T) {
	t.Run("missing file returns empty entries", func(t *testing.T) {
		hist, err := readBenchHistoryFile(filepath.Join(t.TempDir(), "missing.json"), "qwen3:4b", defaultBenchMaxHistoryBytes)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if hist.ModelID != "qwen3:4b" || len(hist.Entries) != 0 {
			t.Fatalf("unexpected history: %+v", hist)
		}
	})

	t.Run("valid file with nullable fields and 25 entries trims to newest 20", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "qwen3_4b.json")
		var entries []map[string]any
		for i := range 25 {
			entries = append(entries, map[string]any{
				"prefill_tok_s":           nil,
				"decode_tok_s":            float64(40 + i),
				"ttft_ms":                 120.5,
				"ttfo_ms":                 nil,
				"context_tokens":          16384,
				"deployed_context_tokens": 32768,
				"engine":                  "polystrata",
				"engine_version":          "0.5.0",
				"timestamp":               fmt.Sprintf("2026-12-19T00:%02d:00Z", i),
				"validity":                "valid",
				"confidence":              "high",
			})
		}
		raw, err := json.Marshal(map[string]any{
			"schema":     benchHistorySchema,
			"model":      "qwen3:4b",
			"updated_at": "2026-12-19T00:24:00Z",
			"entries":    entries,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, raw, 0o600); err != nil {
			t.Fatal(err)
		}
		hist, err := readBenchHistoryFile(path, "qwen3:4b", defaultBenchMaxHistoryBytes)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if len(hist.Entries) != 20 {
			t.Fatalf("len(Entries) = %d, want 20", len(hist.Entries))
		}
		if hist.Entries[0].DecodeTokS == nil || *hist.Entries[0].DecodeTokS != 45 {
			t.Fatalf("oldest kept entry decode_tok_s = %v, want 45", hist.Entries[0].DecodeTokS)
		}
		if hist.Entries[0].PrefillTokS != nil {
			t.Fatalf("expected nil PrefillTokS for null JSON value")
		}
	})

	t.Run("symlink is rejected", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("symlink creation requires elevated privileges on Windows")
		}
		dir := t.TempDir()
		realPath := filepath.Join(dir, "real.json")
		linkPath := filepath.Join(dir, "link.json")
		if err := os.WriteFile(realPath, []byte(`{"schema":"localmodels.bench-history/v1","entries":[]}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(realPath, linkPath); err != nil {
			t.Fatal(err)
		}
		if _, err := readBenchHistoryFile(linkPath, "qwen3:4b", defaultBenchMaxHistoryBytes); err == nil {
			t.Fatal("expected symlink rejection")
		}
	})

	t.Run("oversized file is rejected", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "big.json")
		big := strings.Repeat(" ", int(defaultBenchMaxHistoryBytes)+64)
		if err := os.WriteFile(path, []byte(big), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := readBenchHistoryFile(path, "qwen3:4b", defaultBenchMaxHistoryBytes); err == nil {
			t.Fatal("expected size-limit error")
		}
	})
}

func makeFakeBenchTool(t *testing.T, script string) (*Tool, string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fake shell script helper")
	}
	root := t.TempDir()
	modDir := filepath.Join(root, "modules")
	stateDir := filepath.Join(root, "state")
	if err := os.MkdirAll(modDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "tool.json"), []byte(`{"version":"0.2.6","capabilities":{"benchmark":"1.0"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(root, "fake-python.sh")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return &Tool{
		Python:          bin,
		ModuleDirectory: modDir,
		BaseDirectory:   filepath.Join(root, "base"),
		StateDirectory:  stateDir,
	}, stateDir
}

func TestBenchmarkStartStreamRingBufferAndReplay(t *testing.T) {
	// Emits start, 10 progress events, pillar_done, and done (with api_key injected to verify scrubbing).
	script := `
echo '{"schema":"localmodels.bench-event/v1","type":"start","run_id":"run-abc","model":"qwen3:4b","preset":"quick","tests":["throughput"],"engine":"polystrata","context_tokens":16384}'
i=1
while [ "$i" -le 10 ]; do
  echo "{\"schema\":\"localmodels.bench-event/v1\",\"type\":\"progress\",\"pillar\":\"throughput\",\"step\":\"s$i\",\"current\":$i,\"total\":10,\"percent\":$((i*10)),\"message\":\"step $i\"}"
  i=$((i+1))
done
echo '{"schema":"localmodels.bench-event/v1","type":"pillar_done","pillar":"throughput","status":"pass","summary":{"decode_tok_s":62.5}}'
echo '{"schema":"localmodels.bench-event/v1","type":"done","run_id":"run-abc","overall_status":"pass","elapsed_s":1.2,"result_schema":"localmodels.bench-result/v1","result":{"schema":"localmodels.bench-result/v1","run_id":"run-abc","model":"qwen3:4b","target":{"model_id":"qwen3:4b","api_key":"secret-should-strip","base_url":"http://127.0.0.1:8080/v1"}}}'
`
	tool, _ := makeFakeBenchTool(t, script)
	var (
		mu       sync.Mutex
		observed []wire.LocalModelBenchEventRecord
	)
	lib := New(Options{
		Tool:         tool,
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
		BenchConfig: BenchConfig{
			MaxEventsPerRun: 6, // Force eviction of oldest progress while preserving start, pillar_done, done.
		},
		OnBenchEvent: func(ev wire.LocalModelBenchEventRecord) {
			mu.Lock()
			observed = append(observed, ev)
			mu.Unlock()
		},
	})
	defer lib.Close()

	res := lib.StartBenchmark(context.Background(), BenchStartRequest{
		ModelID: "qwen3:4b",
		Tests:   []string{"throughput"},
		Preset:  "quick",
	})
	if res.Refusal != nil {
		t.Fatalf("unexpected refusal: %+v", res.Refusal)
	}
	if res.RunID != "run-abc" {
		t.Fatalf("RunID = %q, want run-abc", res.RunID)
	}

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		status, err := lib.BenchmarkStatus("qwen3:4b", 0)
		if err != nil {
			t.Fatal(err)
		}
		if !status.Active && status.LastSeq >= 13 {
			// Ring buffer capacity is 6: must preserve start (index 0), pillar_done, and done!
			if len(status.Events) != 6 {
				t.Fatalf("len(status.Events) = %d, want 6", len(status.Events))
			}
			if status.Events[0].EventType != "start" {
				t.Fatalf("first retained event = %q, want start", status.Events[0].EventType)
			}
			if status.Events[len(status.Events)-2].EventType != "pillar_done" || status.Events[len(status.Events)-1].EventType != "done" {
				t.Fatalf("last retained events = %q, %q; want pillar_done, done",
					status.Events[len(status.Events)-2].EventType, status.Events[len(status.Events)-1].EventType)
			}
			doneEvent := status.Events[len(status.Events)-1].Event
			if strings.Contains(string(doneEvent), "secret-should-strip") {
				t.Fatalf("api_key leaked into retained done event: %s", string(doneEvent))
			}
			// Verify afterSeq replay filtering.
			replayed, err := lib.BenchmarkStatus("qwen3:4b", status.LastSeq-1)
			if err != nil {
				t.Fatal(err)
			}
			if len(replayed.Events) != 1 || replayed.Events[0].Seq != status.LastSeq {
				t.Fatalf("unexpected afterSeq replay: %+v", replayed.Events)
			}
			if lib.ActiveJobCount() != 0 {
				t.Fatalf("ActiveJobCount = %d after finish, want 0", lib.ActiveJobCount())
			}
			mu.Lock()
			gotCount := len(observed)
			mu.Unlock()
			if gotCount != 13 {
				t.Fatalf("observed live events = %d, want 13", gotCount)
			}
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("benchmark did not finish in time")
}

func TestBenchmarkPreStartRefusalAndValidation(t *testing.T) {
	script := `
echo '{"schema":"localmodels.bench-event/v1","type":"error","model":"qwen3:4b","code":"SLOTS_BUSY","detail":"active inference slot detected"}'
exit 2
`
	tool, _ := makeFakeBenchTool(t, script)
	lib := New(Options{
		Tool:         tool,
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
	})
	defer lib.Close()

	// Allowlist validation checks.
	if bad := lib.StartBenchmark(context.Background(), BenchStartRequest{
		ModelID: "qwen3:4b", Tests: []string{"bogus"}, Preset: "quick",
	}); bad.Refusal == nil || bad.Refusal.Code != "INVALID_ARGUMENT" {
		t.Fatalf("expected INVALID_ARGUMENT for unknown pillar, got %+v", bad)
	}
	if bad := lib.StartBenchmark(context.Background(), BenchStartRequest{
		ModelID: "--endpoint=http://evil", Tests: []string{"throughput"}, Preset: "quick",
	}); bad.Refusal == nil || bad.Refusal.Code != "INVALID_ARGUMENT" {
		t.Fatalf("expected INVALID_ARGUMENT for invalid model id, got %+v", bad)
	}

	// Pre-start SLOTS_BUSY refusal.
	res := lib.StartBenchmark(context.Background(), BenchStartRequest{
		ModelID: "qwen3:4b",
		Tests:   []string{"throughput"},
		Preset:  "quick",
	})
	if res.Refusal == nil || res.Refusal.Code != "SLOTS_BUSY" {
		t.Fatalf("expected SLOTS_BUSY refusal, got %+v", res)
	}
	if lib.ActiveJobCount() != 0 {
		t.Fatalf("ActiveJobCount = %d after refusal, want 0", lib.ActiveJobCount())
	}
}

func TestBenchmarkDualTrackCancelAndActiveJobCount(t *testing.T) {
	script := `
trap 'echo "{\"schema\":\"localmodels.bench-event/v1\",\"type\":\"cancelled\",\"run_id\":\"run-cancel\",\"model\":\"qwen3:4b\",\"code\":\"CANCELLED\",\"detail\":\"signal\"}"; exit 130' TERM INT
echo '{"schema":"localmodels.bench-event/v1","type":"start","run_id":"run-cancel","model":"qwen3:4b","preset":"quick","tests":["throughput"],"engine":"polystrata","context_tokens":16384}'
i=0
while [ "$i" -lt 200 ]; do
  sleep 0.05
  i=$((i+1))
done
`
	tool, stateDir := makeFakeBenchTool(t, script)
	var (
		mu     sync.Mutex
		events []wire.LocalModelBenchEventRecord
	)
	lib := New(Options{
		Tool:         tool,
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
		OnBenchEvent: func(ev wire.LocalModelBenchEventRecord) {
			mu.Lock()
			events = append(events, ev)
			mu.Unlock()
		},
	})
	defer lib.Close()

	res := lib.StartBenchmark(context.Background(), BenchStartRequest{
		ModelID: "qwen3:4b",
		Tests:   []string{"throughput"},
		Preset:  "quick",
	})
	if res.Refusal != nil || res.RunID != "run-cancel" {
		t.Fatalf("unexpected start result: %+v", res)
	}
	if lib.ActiveJobCount() != 1 {
		t.Fatalf("ActiveJobCount = %d while bench active, want 1", lib.ActiveJobCount())
	}

	// Second concurrent start must be refused with BENCH_ALREADY_RUNNING.
	dup := lib.StartBenchmark(context.Background(), BenchStartRequest{
		ModelID: "other:7b",
		Tests:   []string{"throughput"},
		Preset:  "quick",
	})
	if dup.Refusal == nil || dup.Refusal.Code != CodeBenchAlreadyRunning {
		t.Fatalf("expected BENCH_ALREADY_RUNNING, got %+v", dup)
	}

	cancelled := lib.CancelBenchmark("qwen3:4b", "run-cancel")
	if !cancelled.Cancelled {
		t.Fatal("expected CancelBenchmark.Cancelled=true")
	}
	if lib.ActiveJobCount() != 0 {
		t.Fatalf("ActiveJobCount = %d after cancel, want 0", lib.ActiveJobCount())
	}

	// Cancel sentinel should be cleaned up once exited.
	slug, _ := libraryJobSlug("qwen3:4b")
	if _, err := os.Stat(filepath.Join(stateDir, "library", "jobs", slug+".cancel")); !os.IsNotExist(err) {
		t.Fatalf("expected cancel sentinel cleaned up, stat err=%v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(events) == 0 || events[len(events)-1].EventType != "cancelled" {
		t.Fatalf("expected terminal cancelled event, got %+v", events)
	}
}

func TestBenchmarkInactivityWatchdog(t *testing.T) {
	script := `
trap 'echo "{\"schema\":\"localmodels.bench-event/v1\",\"type\":\"cancelled\",\"run_id\":\"run-hang\",\"model\":\"qwen3:4b\",\"code\":\"CANCELLED\",\"detail\":\"signal\"}"; exit 130' TERM INT
echo '{"schema":"localmodels.bench-event/v1","type":"start","run_id":"run-hang","model":"qwen3:4b","preset":"quick","tests":["context"],"engine":"polystrata","context_tokens":16384}'
sleep 30
`
	tool, _ := makeFakeBenchTool(t, script)
	var (
		mu     sync.Mutex
		events []wire.LocalModelBenchEventRecord
	)
	lib := New(Options{
		Tool:         tool,
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
		BenchConfig: BenchConfig{
			InactivityTimeout: 250 * time.Millisecond,
			CancelGrace:       300 * time.Millisecond,
		},
		OnBenchEvent: func(ev wire.LocalModelBenchEventRecord) {
			mu.Lock()
			events = append(events, ev)
			mu.Unlock()
		},
	})
	defer lib.Close()

	res := lib.StartBenchmark(context.Background(), BenchStartRequest{
		ModelID: "qwen3:4b",
		Tests:   []string{"context"},
		Preset:  "quick",
	})
	if res.Refusal != nil {
		t.Fatalf("unexpected refusal: %+v", res.Refusal)
	}

	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		if lib.ActiveJobCount() == 0 {
			mu.Lock()
			last := events[len(events)-1]
			mu.Unlock()
			if last.EventType != "error" || !strings.Contains(string(last.Event), CodeBenchTimeout) {
				t.Fatalf("expected BENCH_TIMEOUT error event, got type=%s event=%s", last.EventType, string(last.Event))
			}
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("inactivity watchdog did not terminate benchmark in time")
}

func TestBenchmarkCancelledOnStopAllAndUnload(t *testing.T) {
	script := `
case "$*" in
  *"library bench "*)
    trap 'exit 130' TERM INT
    echo '{"schema":"localmodels.bench-event/v1","type":"start","run_id":"run-stop","model":"qwen3:4b","preset":"quick","tests":["throughput"],"engine":"polystrata","context_tokens":16384}'
    sleep 30
    exit 0
    ;;
  *"library unload "*)
    echo '{"schema":"localmodels.library-event/v1","event":"result","action":"unload","model":"qwen3:4b"}'
    exit 0
    ;;
  *"library status"*)
    echo '{"schema":"localmodels.library-status/v1","tool_version":"0.2.6","observed_at":"2026-12-19T00:00:00Z","host":{"platform":"linux","arch":"x86_64","os_label":"Linux","engine_label":"test","ram_total_bytes":1000,"disk_free_bytes":1000,"gpus":[]},"pools":[],"models":[]}'
    exit 0
    ;;
esac
exit 0
`
	tool, _ := makeFakeBenchTool(t, script)
	lib := New(Options{
		Tool:         tool,
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
		BenchConfig: BenchConfig{
			CancelGrace: 500 * time.Millisecond,
		},
	})
	defer lib.Close()

	// 1. StopAll cancels running benchmark.
	res := lib.StartBenchmark(context.Background(), BenchStartRequest{
		ModelID: "qwen3:4b", Tests: []string{"throughput"}, Preset: "quick",
	})
	if res.Refusal != nil {
		t.Fatalf("unexpected refusal: %+v", res.Refusal)
	}
	if _, err := lib.StopAll(context.Background(), StopOptions{Timeout: 5 * time.Second}); err != nil {
		t.Fatalf("StopAll error: %v", err)
	}
	if lib.ActiveJobCount() != 0 {
		t.Fatalf("ActiveJobCount = %d after StopAll, want 0", lib.ActiveJobCount())
	}

	// 2. ActionUnload cancels running benchmark before running unload.
	res2 := lib.StartBenchmark(context.Background(), BenchStartRequest{
		ModelID: "qwen3:4b", Tests: []string{"throughput"}, Preset: "quick",
	})
	if res2.Refusal != nil {
		t.Fatalf("unexpected second start refusal: %+v", res2.Refusal)
	}
	refusal, answered := lib.Act(context.Background(), Action{Name: ActionUnload, Model: "qwen3:4b"}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("ActionUnload answered=%v refusal=%+v", answered, refusal)
	}
	if lib.ActiveJobCount() != 0 {
		t.Fatalf("ActiveJobCount = %d after ActionUnload, want 0", lib.ActiveJobCount())
	}
}

func TestBenchmarkStartAckTimeoutReleasesSlotAndEmitsNoGhostStart(t *testing.T) {
	// First run hangs before emitting start and tries to emit a late start on SIGTERM.
	// Second run (tracked via a marker file) emits start + done immediately.
	marker := filepath.Join(t.TempDir(), "second-attempt")
	script := fmt.Sprintf(`
if [ ! -f %q ]; then
  touch %q
  trap 'echo '\''{"schema":"localmodels.bench-event/v1","type":"start","run_id":"ghost-run","model":"qwen3:4b","preset":"quick","tests":["throughput"],"engine":"polystrata","context_tokens":16384}'\''; exit 130' TERM INT
  sleep 30 &
  wait $!
  exit 0
fi
echo '{"schema":"localmodels.bench-event/v1","type":"start","run_id":"retry-run","model":"qwen3:4b","preset":"quick","tests":["throughput"],"engine":"polystrata","context_tokens":16384}'
echo '{"schema":"localmodels.bench-event/v1","type":"done","run_id":"retry-run","overall_status":"pass","elapsed_s":0.1,"result_schema":"localmodels.bench-result/v1","result":{"schema":"localmodels.bench-result/v1","run_id":"retry-run","model":"qwen3:4b"}}'
`, marker, marker)

	tool, _ := makeFakeBenchTool(t, script)
	var (
		mu       sync.Mutex
		observed []wire.LocalModelBenchEventRecord
	)
	lib := New(Options{
		Tool:         tool,
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
		BenchConfig: BenchConfig{
			StartAckTimeout: 150 * time.Millisecond,
			CancelGrace:     500 * time.Millisecond,
		},
		OnBenchEvent: func(ev wire.LocalModelBenchEventRecord) {
			mu.Lock()
			observed = append(observed, ev)
			mu.Unlock()
		},
	})
	defer lib.Close()

	res := lib.StartBenchmark(context.Background(), BenchStartRequest{
		ModelID: "qwen3:4b", Tests: []string{"throughput"}, Preset: "quick",
	})
	if res.Refusal == nil || res.Refusal.Code != CodeBenchTimeout {
		t.Fatalf("first StartBenchmark = %+v, want BENCH_TIMEOUT refusal", res)
	}
	if lib.ActiveJobCount() != 0 {
		t.Fatalf("ActiveJobCount after start ack timeout = %d, want 0", lib.ActiveJobCount())
	}
	mu.Lock()
	for _, ev := range observed {
		if ev.RunID == "ghost-run" {
			mu.Unlock()
			t.Fatalf("ghost start event emitted after start ack timeout: %+v", ev)
		}
	}
	mu.Unlock()

	// Immediate retry must NOT receive a spurious BENCH_ALREADY_RUNNING.
	retry := lib.StartBenchmark(context.Background(), BenchStartRequest{
		ModelID: "qwen3:4b", Tests: []string{"throughput"}, Preset: "quick",
	})
	if retry.Refusal != nil || retry.RunID != "retry-run" {
		t.Fatalf("immediate retry after start ack timeout = %+v, want accepted retry-run", retry)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		status, err := lib.BenchmarkStatus("qwen3:4b", 0)
		if err == nil && !status.Active && status.RunID == "retry-run" {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("timed out waiting for retry-run to complete")
}

func TestBenchmarkLibraryCloseCancelsCleanly(t *testing.T) {
	script := `
trap 'sleep 0.25; exit 130' TERM INT
echo '{"schema":"localmodels.bench-event/v1","type":"start","run_id":"run-close","model":"qwen3:4b","preset":"quick","tests":["throughput"],"engine":"polystrata","context_tokens":16384}'
sleep 30 &
wait $!
`
	tool, _ := makeFakeBenchTool(t, script)
	lib := New(Options{
		Tool:         tool,
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
		BenchConfig: BenchConfig{
			CancelGrace: 1 * time.Second,
		},
	})

	res := lib.StartBenchmark(context.Background(), BenchStartRequest{
		ModelID: "qwen3:4b", Tests: []string{"throughput"}, Preset: "quick",
	})
	if res.Refusal != nil || res.RunID != "run-close" {
		t.Fatalf("StartBenchmark = %+v, want run-close", res)
	}

	startClose := time.Now()
	lib.Close()
	if elapsed := time.Since(startClose); elapsed > 4*time.Second {
		t.Fatalf("Library.Close took %v, want prompt shutdown", elapsed)
	}
	if lib.ActiveJobCount() != 0 {
		t.Fatalf("ActiveJobCount after Close = %d, want 0", lib.ActiveJobCount())
	}
}

func TestBenchmarkOversizedStdoutLineDiscardsTailUntilNewline(t *testing.T) {
	// Write a >1 MiB line split across two flushes so drainFile hits EOF mid-line,
	// with a valid-looking JSON suffix after 1 MiB that must be discarded.
	script := `
echo '{"schema":"localmodels.bench-event/v1","type":"start","run_id":"run-bigline","model":"qwen3:4b","preset":"quick","tests":["throughput"],"engine":"polystrata","context_tokens":16384}'
dd if=/dev/zero bs=1048600 count=1 2>/dev/null | tr '\0' 'x'
sleep 0.1
printf '{"schema":"localmodels.bench-event/v1","type":"error","code":"BENCH_FAILED","detail":"should-be-discarded"}\n'
echo '{"schema":"localmodels.bench-event/v1","type":"done","run_id":"run-bigline","overall_status":"pass","elapsed_s":0.2,"result_schema":"localmodels.bench-result/v1","result":{"schema":"localmodels.bench-result/v1","run_id":"run-bigline","model":"qwen3:4b"}}'
`
	tool, _ := makeFakeBenchTool(t, script)
	lib := New(Options{
		Tool:         tool,
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
	})
	defer lib.Close()

	res := lib.StartBenchmark(context.Background(), BenchStartRequest{
		ModelID: "qwen3:4b", Tests: []string{"throughput"}, Preset: "quick",
	})
	if res.Refusal != nil || res.RunID != "run-bigline" {
		t.Fatalf("StartBenchmark = %+v, want run-bigline", res)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		status, err := lib.BenchmarkStatus("qwen3:4b", 0)
		if err != nil {
			t.Fatal(err)
		}
		if !status.Active {
			if len(status.Events) != 2 || status.Events[0].EventType != "start" || status.Events[1].EventType != "done" {
				t.Fatalf("unexpected events after oversized line: %+v", status.Events)
			}
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("timed out waiting for run-bigline to finish")
}

func TestNormalizeBenchRunIDAndFallback(t *testing.T) {
	if got := normalizeBenchRunID("bench-valid_1.0:abc"); got != "bench-valid_1.0:abc" {
		t.Fatalf("valid run_id mutated: %q", got)
	}
	for _, bad := range []string{
		"",
		"   ",
		"bad\nid",
		"bad\rid",
		"has space",
		"ctrl\x00char",
		strings.Repeat("a", benchMaxRunIDBytes+1),
	} {
		if got := normalizeBenchRunID(bad); got != "" {
			t.Fatalf("normalizeBenchRunID(%q) = %q, want empty rejection", bad, got)
		}
	}

	// End-to-end check: CLI emitting a start event with newline/oversized run_id falls back safely.
	oversized := strings.Repeat("x", benchMaxRunIDBytes+20)
	script := fmt.Sprintf(`
echo '{"schema":"localmodels.bench-event/v1","type":"start","run_id":%q,"model":"qwen3:4b","preset":"quick","tests":["throughput"],"engine":"polystrata","context_tokens":16384}'
echo '{"schema":"localmodels.bench-event/v1","type":"done","run_id":"bad\nid","overall_status":"pass","elapsed_s":0.1,"result_schema":"localmodels.bench-result/v1","result":{"schema":"localmodels.bench-result/v1","run_id":"bad\nid","model":"qwen3:4b"}}'
`, oversized)
	tool, _ := makeFakeBenchTool(t, script)
	lib := New(Options{
		Tool:         tool,
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
	})
	defer lib.Close()

	res := lib.StartBenchmark(context.Background(), BenchStartRequest{
		ModelID: "qwen3:4b", Tests: []string{"throughput"}, Preset: "quick",
	})
	if res.Refusal != nil {
		t.Fatalf("unexpected refusal: %+v", res.Refusal)
	}
	if !strings.HasPrefix(res.RunID, "bench-") || len(res.RunID) > benchMaxRunIDBytes {
		t.Fatalf("RunID = %q, want bounded fallback bench-<hex>", res.RunID)
	}
}

func waitForFile(t *testing.T, path string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for marker file %s", path)
}

func TestBenchmarkStartConcurrentWithStopAllAndClose(t *testing.T) {
	t.Run("StopAll cancels pre-start StartBenchmark deterministically", func(t *testing.T) {
		startedMarker := filepath.Join(t.TempDir(), "bench-started")
		script := fmt.Sprintf(`
case "$*" in
  *"library bench "*)
    trap 'exit 130' TERM INT
    touch %q
    sleep 30 &
    wait $!
    ;;
  *"library status"*)
    echo '{"schema":"localmodels.library-status/v1","tool_version":"0.2.6","observed_at":"2026-12-19T00:00:00Z","host":{"platform":"linux","arch":"x86_64","os_label":"Linux","engine_label":"test","ram_total_bytes":1000,"disk_free_bytes":1000,"gpus":[]},"pools":[],"models":[]}'
    ;;
esac
exit 0
`, startedMarker)
		tool, _ := makeFakeBenchTool(t, script)
		lib := New(Options{
			Tool:         tool,
			JobDirectory: filepath.Join(t.TempDir(), "jobs"),
			BenchConfig: BenchConfig{
				StartAckTimeout: 5 * time.Second,
				CancelGrace:     500 * time.Millisecond,
			},
		})
		defer lib.Close()

		resCh := make(chan BenchStartResult, 1)
		go func() {
			resCh <- lib.StartBenchmark(context.Background(), BenchStartRequest{
				ModelID: "qwen3:4b", Tests: []string{"throughput"}, Preset: "quick",
			})
		}()

		waitForFile(t, startedMarker, 3*time.Second)
		if _, err := lib.StopAll(context.Background(), StopOptions{Timeout: 5 * time.Second}); err != nil {
			t.Fatalf("StopAll error: %v", err)
		}
		res := <-resCh
		if res.Refusal == nil {
			t.Fatalf("expected StartBenchmark cancelled by StopAll to return refusal, got %+v", res)
		}
		if lib.ActiveJobCount() != 0 {
			t.Fatalf("ActiveJobCount after single StopAll = %d, want 0", lib.ActiveJobCount())
		}
	})

	t.Run("StartBenchmark is fenced while StopAll barrier is active", func(t *testing.T) {
		spawnedMarker := filepath.Join(t.TempDir(), "should-not-spawn")
		script := fmt.Sprintf("touch %q\nexit 0\n", spawnedMarker)
		tool, _ := makeFakeBenchTool(t, script)
		lib := New(Options{
			Tool:         tool,
			JobDirectory: filepath.Join(t.TempDir(), "jobs"),
		})
		defer lib.Close()

		endStop := lib.beginStopAll()
		res := lib.StartBenchmark(context.Background(), BenchStartRequest{
			ModelID: "qwen3:4b", Tests: []string{"throughput"}, Preset: "quick",
		})
		endStop()

		if res.Refusal == nil || res.Refusal.Code != "INVALID_STATE" {
			t.Fatalf("StartBenchmark during stop barrier = %+v, want INVALID_STATE refusal", res)
		}
		if _, err := os.Stat(spawnedMarker); err == nil {
			t.Fatal("benchmark child was spawned while StopAll barrier was active")
		}
		if lib.ActiveJobCount() != 0 {
			t.Fatalf("ActiveJobCount = %d, want 0", lib.ActiveJobCount())
		}
	})

	t.Run("Close cancels pre-start StartBenchmark deterministically", func(t *testing.T) {
		startedMarker := filepath.Join(t.TempDir(), "bench-started-close")
		script := fmt.Sprintf(`
trap 'exit 130' TERM INT
touch %q
sleep 30 &
wait $!
`, startedMarker)
		tool, _ := makeFakeBenchTool(t, script)
		lib := New(Options{
			Tool:         tool,
			JobDirectory: filepath.Join(t.TempDir(), "jobs"),
			BenchConfig: BenchConfig{
				StartAckTimeout: 5 * time.Second,
				CancelGrace:     500 * time.Millisecond,
			},
		})

		resCh := make(chan BenchStartResult, 1)
		go func() {
			resCh <- lib.StartBenchmark(context.Background(), BenchStartRequest{
				ModelID: "qwen3:4b", Tests: []string{"throughput"}, Preset: "quick",
			})
		}()

		waitForFile(t, startedMarker, 3*time.Second)
		lib.Close()
		res := <-resCh
		if res.Refusal == nil {
			t.Fatalf("expected StartBenchmark cancelled by Close to return refusal, got %+v", res)
		}
		if lib.ActiveJobCount() != 0 {
			t.Fatalf("ActiveJobCount after Close = %d, want 0", lib.ActiveJobCount())
		}
	})
}
