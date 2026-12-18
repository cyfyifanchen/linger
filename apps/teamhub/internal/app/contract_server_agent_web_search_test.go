package app

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/websearch"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

func TestWriteDefaultSearchFailureRustXNGHappyPathAndFallback(t *testing.T) {
	gin.SetMode(gin.TestMode)

	makeItems := func(n int) []map[string]any {
		items := make([]map[string]any, 0, n)
		for i := 0; i < n; i++ {
			items = append(items, map[string]any{
				"title":   "Result " + string(rune('A'+i)),
				"url":     "https://host-" + string(rune('a'+i)) + ".example.org/doc",
				"content": "Concise informative snippet for result.",
				"engines": []string{"bing", "keenable"},
			})
		}
		return items
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Query().Get("q") == "sparse query" {
			_ = json.NewEncoder(w).Encode(map[string]any{"results": makeItems(2)})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"results": makeItems(8)})
	}))
	defer srv.Close()

	a := &App{
		logger:    slog.New(slog.NewTextHandler(io.Discard, nil)),
		webSearch: websearch.New(nil, nil, websearch.Endpoints{RustXNG: srv.URL}, nil),
	}
	failure := &websearch.Failure{Code: websearch.CodeKeyRequired}

	// Happy path: RustXNG satisfies the quality gate and answers 200 OK with backend=rustxng.
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/web/search", nil)
	c.Set("request_id", "req-rustxng-ok")
	a.writeDefaultSearchFailure(c, agentauth.Authorization{}, websearch.Request{
		Command: websearch.CommandSearch,
		Query:   "rust axum middleware",
		Limit:   websearch.DefaultLimit,
	}, failure, true, false)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	var okBody struct {
		Backend     string             `json:"backend"`
		EnginesUsed []string           `json:"engines_used"`
		Results     []websearch.Result `json:"results"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &okBody); err != nil {
		t.Fatalf("decode 200 body: %v", err)
	}
	if okBody.Backend != string(websearch.RustXNG) || len(okBody.Results) != 8 || len(okBody.EnginesUsed) != 2 {
		t.Fatalf("unexpected rustxng response: %+v", okBody)
	}

	// Fallback path: RustXNG misses the quality gate (only 2 results) and escalates to 503 browser_search.
	recFallback := httptest.NewRecorder()
	cFallback, _ := gin.CreateTestContext(recFallback)
	cFallback.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/web/search", nil)
	cFallback.Set("request_id", "req-rustxng-fallback")
	a.writeDefaultSearchFailure(cFallback, agentauth.Authorization{}, websearch.Request{
		Command: websearch.CommandSearch,
		Query:   "sparse query",
		Limit:   websearch.DefaultLimit,
	}, failure, true, false)

	if recFallback.Code != http.StatusServiceUnavailable {
		t.Fatalf("fallback status = %d, want 503; body=%s", recFallback.Code, recFallback.Body.String())
	}
	assertAgentAPIError(t, recFallback, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable)
	var errEnv teamhubagentapi.AgentApiErrorEnvelope
	if err := json.Unmarshal(recFallback.Body.Bytes(), &errEnv); err != nil {
		t.Fatalf("decode 503 body: %v", err)
	}
	if errEnv.Error.Details == nil || errEnv.Error.Details.Next == nil || len(*errEnv.Error.Details.Next) != 1 || (*errEnv.Error.Details.Next)[0] != teamhubagentapi.AgentApiErrorDetailsNextBrowserSearch {
		t.Fatalf("expected next=[browser_search], got %+v", errEnv.Error.Details)
	}

	// Disabled local search must skip RustXNG and omit browser_search next hint.
	disabledCfg := websearch.DefaultLocalSearchConfig()
	disabledCfg.Enabled = false
	recDisabled := httptest.NewRecorder()
	cDisabled, _ := gin.CreateTestContext(recDisabled)
	cDisabled.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/web/search", nil)
	cDisabled.Set("request_id", "req-rustxng-disabled")
	a.writeDefaultSearchFailureWithConfig(cDisabled, agentauth.Authorization{}, websearch.Request{
		Command: websearch.CommandSearch,
		Query:   "rust axum middleware",
		Limit:   websearch.DefaultLimit,
	}, failure, disabledCfg, true, false)
	if recDisabled.Code != http.StatusServiceUnavailable {
		t.Fatalf("disabled status = %d, want 503; body=%s", recDisabled.Code, recDisabled.Body.String())
	}
	var disabledEnv teamhubagentapi.AgentApiErrorEnvelope
	if err := json.Unmarshal(recDisabled.Body.Bytes(), &disabledEnv); err != nil {
		t.Fatalf("decode disabled 503 body: %v", err)
	}
	if disabledEnv.Error.Details == nil || disabledEnv.Error.Details.Next != nil {
		t.Fatalf("expected nil next when local_search.enabled=false, got %+v", disabledEnv.Error.Details)
	}

	// Non-explicit limit uses localCfg.Limit; explicitLimit preserves caller limit.
	customCfg := websearch.DefaultLocalSearchConfig()
	customCfg.Limit = 6
	recDefaultLimit := httptest.NewRecorder()
	cDefaultLimit, _ := gin.CreateTestContext(recDefaultLimit)
	cDefaultLimit.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/web/search", nil)
	cDefaultLimit.Set("request_id", "req-rustxng-default-limit")
	a.writeDefaultSearchFailureWithConfig(cDefaultLimit, agentauth.Authorization{}, websearch.Request{
		Command: websearch.CommandSearch,
		Query:   "limit override test",
		Limit:   websearch.DefaultLimit,
	}, failure, customCfg, true, false)
	if recDefaultLimit.Code != http.StatusOK {
		t.Fatalf("default-limit status = %d, want 200", recDefaultLimit.Code)
	}
	var defaultLimitBody struct {
		Results []websearch.Result `json:"results"`
	}
	if err := json.Unmarshal(recDefaultLimit.Body.Bytes(), &defaultLimitBody); err != nil {
		t.Fatalf("decode default-limit body: %v", err)
	}
	if len(defaultLimitBody.Results) != 6 {
		t.Fatalf("len(results) with localCfg.Limit=6 and explicitLimit=false = %d, want 6", len(defaultLimitBody.Results))
	}

	recExplicit := httptest.NewRecorder()
	cExplicit, _ := gin.CreateTestContext(recExplicit)
	cExplicit.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/web/search", nil)
	cExplicit.Set("request_id", "req-rustxng-explicit-limit")
	a.writeDefaultSearchFailureWithConfig(cExplicit, agentauth.Authorization{}, websearch.Request{
		Command: websearch.CommandSearch,
		Query:   "limit explicit test",
		Limit:   7,
	}, failure, customCfg, true, true)
	if recExplicit.Code != http.StatusOK {
		t.Fatalf("explicit-limit status = %d, want 200", recExplicit.Code)
	}
	var explicitBody struct {
		Results []websearch.Result `json:"results"`
	}
	if err := json.Unmarshal(recExplicit.Body.Bytes(), &explicitBody); err != nil {
		t.Fatalf("decode explicit-limit body: %v", err)
	}
	if len(explicitBody.Results) != 7 {
		t.Fatalf("len(results) with explicitLimit=true = %d, want 7", len(explicitBody.Results))
	}
}
