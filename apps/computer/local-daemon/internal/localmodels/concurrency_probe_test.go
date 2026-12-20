package localmodels

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func uint64Ptr(v uint64) *uint64 { return &v }

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestKitProbeOverlayDeduplicatesAndDefersWarmup(t *testing.T) {
	fake := newFakeTool(t)
	lib := newLibrary(t, fake, &recorder{}, time.Second)
	warmed := make(chan string, 2)
	lib.warmupPrefix = func(ctx context.Context, target PrefixWarmupTarget) (bool, error) {
		warmed <- target.ModelID
		return true, nil
	}
	row := model(testModel, "loaded")
	withWarmup(row)
	row["concurrency"] = 2
	after, _ := json.Marshal(status(row))
	key := strings.Repeat("d", 64)
	row["runtime"].(map[string]any)["probe_key"] = key
	fake.write("status.json", status(row))
	fake.write("hold", true)
	fake.script("probe-concurrency", fakeScript{Lines: []fakeLine{{WaitFile: "hold", Line: json.RawMessage(`{"detected":2}`)}}, StatusAfter: after})
	for range 2 {
		got := modelState(lib.Refresh(t.Context()), testModel)
		if got == nil || got.State != "loading" || got.Endpoint != nil || got.Concurrency != nil || got.ConcurrencyProbing == nil || !*got.ConcurrencyProbing || len(warmed) > 0 {
			t.Fatalf("bad pending state %+v", got)
		}
	}
	if err := os.Remove(filepath.Join(fake.state, "hold")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "probe refresh and prefill", func() bool { return len(warmed) == 1 })
	got := modelState(lib.Refresh(t.Context()), testModel)
	if got == nil || got.State != "loaded" || got.Endpoint == nil || got.Concurrency == nil || *got.Concurrency != 2 || got.ConcurrencyProbing != nil {
		t.Fatalf("measured state %+v", got)
	}
	count := 0
	for _, call := range fake.calls() {
		if strings.HasPrefix(call, "probe-concurrency ") {
			count++
			if !strings.HasPrefix(call, "probe-concurrency "+testModel+" --instance-id "+testLoadID+" --probe-key "+key+" --json|") {
				t.Fatalf("unexpected arguments: %s", call)
			}
		}
	}
	if count != 1 {
		t.Fatalf("got %d probes", count)
	}
}

func TestKitProbeUnknownAndReload(t *testing.T) {
	fake := newFakeTool(t)
	published := &recorder{}
	lib := newLibrary(t, fake, published, time.Second)
	fake.script("probe-concurrency", fakeScript{Lines: []fakeLine{{WaitFile: "hold"}}, Exit: 1})
	row := model(testModel, "loaded")
	row["concurrency"] = 4
	servingFixture(row)["probe_key"] = strings.Repeat("f", 64)
	for _, id := range []string{testLoadID, strings.Repeat("b", 32)} {
		fake.write("hold", true)
		row["instance_id"] = id
		fake.write("status.json", status(row))
		if got := modelState(lib.Refresh(t.Context()), testModel); got == nil || got.State != "loading" {
			t.Fatalf("not pending %+v", got)
		}
		if err := os.Remove(filepath.Join(fake.state, "hold")); err != nil {
			t.Fatal(err)
		}
		// Wait for publication, not just process exit. The completion refresh
		// must consume the old row before we replace it with the next load.
		waitFor(t, "inconclusive probe refresh", func() bool {
			got := modelState(published.last(), testModel)
			return got != nil && got.State == "loaded" && got.Concurrency == nil
		})
		if got := modelState(lib.Refresh(t.Context()), testModel); got == nil || got.State != "loaded" || got.Concurrency != nil {
			t.Fatalf("not unknown %+v", got)
		}
	}
}

func TestKitProbeCancelledOnUnload(t *testing.T) {
	fake := newFakeTool(t)
	lib := newLibrary(t, fake, &recorder{}, time.Second)
	row := model(testModel, "loaded")
	servingFixture(row)["probe_key"] = strings.Repeat("f", 64)
	fake.write("status.json", status(row))
	fake.write("hold", true)
	fake.script("probe-concurrency", fakeScript{Lines: []fakeLine{{WaitFile: "hold"}}})
	lib.Refresh(t.Context())
	waitFor(t, "probe running", func() bool { return strings.Contains(strings.Join(fake.calls(), " "), "probe-concurrency") })
	fake.write("status.json", status(model(testModel, "idle")))
	lib.Refresh(t.Context())
	lib.mu.Lock()
	defer lib.mu.Unlock()
	if len(lib.probes) != 0 || len(lib.probeAttempts) != 0 || len(lib.runtimeByModel) != 0 {
		t.Fatal("unload retained probe or runtime")
	}
}
