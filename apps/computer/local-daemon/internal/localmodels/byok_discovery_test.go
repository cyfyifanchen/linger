package localmodels

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"testing"
)

// A connection check and a save have different request budgets. In particular,
// no public request may carry credentials to a private metadata route.
func TestByokDiscoveryRequestBoundaries(t *testing.T) {
	for _, tc := range []struct {
		name                    string
		private, save           bool
		manual, wantConcurrency uint64
		want                    []string
	}{
		{"test only", true, false, 0, 0, []string{"/v1/models", "/v1/chat/completions"}},
		{"public", false, true, 0, 0, []string{"/v1/models", "/v1/chat/completions", "/v1/chat/completions"}},
		{"private automatic", true, true, 0, 0, []string{"/v1/models", "/v1/chat/completions", "/v1/chat/completions"}},
		{"private manual", true, true, 2, 2, []string{"/v1/models", "/v1/chat/completions", "/v1/chat/completions"}},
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
			if got.EffectiveConcurrency() != tc.wantConcurrency {
				t.Fatalf("concurrency %d", got.EffectiveConcurrency())
			}
		})
	}
}
