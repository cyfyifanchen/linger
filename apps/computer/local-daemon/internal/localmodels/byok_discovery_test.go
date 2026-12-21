package localmodels

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"sync"
	"testing"
)

// A connection check and a save have different request budgets. In particular,
// no public request may carry credentials to a private metadata route.
func TestByokDiscoveryRequestBoundaries(t *testing.T) {
	useTestKit(t)
	for _, tc := range []struct {
		name                    string
		private, save           bool
		manual, wantConcurrency uint64
		want                    []string
	}{
		{"test only", true, false, 0, 0, []string{"/v1/models", "/v1/chat/completions"}},
		{"public", false, true, 0, 0, []string{"/v1/models", "/v1/chat/completions", "/v1/chat/completions"}},
		{"private automatic", true, true, 0, 4, []string{"/v1/models", "/v1/chat/completions", "/v1/status", "/props"}},
		{"private manual", true, true, 2, 2, []string{"/v1/models", "/v1/chat/completions", "/v1/status"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var mu sync.Mutex
			var paths []string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				paths = append(paths, r.URL.Path)
				mu.Unlock()
				switch r.URL.Path {
				case "/v1/models":
					_, _ = fmt.Fprint(w, `{"data":[{"id":"demo","max_model_len":4096}]}`)
				case "/v1/chat/completions":
					_, _ = fmt.Fprint(w, `{"choices":[]}`)
				case "/v1/status":
					_, _ = fmt.Fprint(w, `{"service":"strata","structured_output":{"constrained_decoding":false}}`)
				case "/props":
					_, _ = fmt.Fprint(w, `{"build_info":"fixture","total_slots":4}`)
				default:
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()
			got, err := probeByokUpstream(t.Context(), srv.Client(), ByokEndpoint{
				BaseURL: srv.URL, Path: "/v1", Endpoint: "/chat/completions", Protocol: "openai-chat",
				ModelID: "demo", Private: tc.private, Concurrency: tc.manual,
			}, tc.save)
			if err != nil {
				t.Fatal(err)
			}
			mu.Lock()
			defer mu.Unlock()
			if !slices.Equal(paths, tc.want) || got.ContextWindow != 4096 {
				t.Fatalf("requests %v, window %d", paths, got.ContextWindow)
			}
			if got.EffectiveConcurrency() != tc.wantConcurrency || (got.Engine == "polystrata") != (tc.save && tc.private) {
				t.Fatalf("engine %q, concurrency %d", got.Engine, got.EffectiveConcurrency())
			}
		})
	}
}

func TestByokServingResponseContract(t *testing.T) {
	useTestKit(t)
	raw, err := os.ReadFile("testdata/pi-serving.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name          string
		Status, Props json.RawMessage
		Byok          []any
	}
	if err := json.Unmarshal(raw, &cases); err != nil || len(cases) == 0 {
		t.Fatalf("invalid fixture: %v", err)
	}
	for _, tc := range cases {
		t.Run(tc.Name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/v1/status":
					_, _ = w.Write(tc.Status)
				case "/props":
					_, _ = w.Write(tc.Props)
				default:
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()
			got := discoverByokMetadata(t.Context(), srv.Client(), ByokEndpoint{BaseURL: srv.URL, Path: "/v1", Protocol: "openai-chat", Private: true}, nil)
			facts := []any{float64(got.slots), got.schema, got.thinkingControl, got.engine}
			if !slices.Equal(facts, tc.Byok) {
				t.Fatalf("facts %v, want %v", facts, tc.Byok)
			}
		})
	}
}
