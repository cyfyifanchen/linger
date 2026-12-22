package localmodels

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestPolyStrataPromptExceedsContext(t *testing.T) {
	key := filepath.Join(t.TempDir(), "key")
	if err := os.WriteFile(key, []byte("test-key"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		status int
		body   string
		want   bool
	}{
		{"at limit", 200, `{"input_tokens":32768}`, true},
		{"fits", 200, `{"input_tokens":32767}`, false},
		{"unsupported", 404, `{"input_tokens":38749}`, false},
		{"bad response", 200, `{"input_tokens":38749}junk`, false},
		{"missing count", 200, "{}", false},
		{"redirect", 307, "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/v1/messages/count_tokens" || r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer test-key" {
					t.Error("unexpected token counter request")
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				var body struct {
					Model, System string
					Messages      []struct{ Role, Content string }
				}
				if json.NewDecoder(r.Body).Decode(&body) != nil || body.Model != "fixture" || body.System != "Answer." ||
					len(body.Messages) != 1 || body.Messages[0].Role != "user" || body.Messages[0].Content != "Question" {
					t.Error("counter did not receive the model and prompt")
				}
				if tc.status == 307 {
					w.Header().Set("Location", "/elsewhere")
				}
				w.WriteHeader(tc.status)
				if _, err := fmt.Fprint(w, tc.body); err != nil {
					t.Errorf("write fixture response: %v", err)
				}
			}))
			defer server.Close()
			spec := DirectPiModelSpec{Model: "fixture", ContextTokens: 32768, BaseURL: server.URL + "/v1/", APIKeyFile: key}
			if got := spec.PolyStrataPromptExceedsContext(t.Context(), "Answer.", "Question"); got != tc.want {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
		})
	}
}
