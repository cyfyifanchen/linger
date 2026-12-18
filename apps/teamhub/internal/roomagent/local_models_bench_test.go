package roomagent

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestHTTPGatewayLocalModelBench(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/tenants/t1/owners/u1/local-computers/c1/local-models/qwen3:4b/benchmark":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"request_id": "req-1",
				"outcome":    "accepted",
				"run_id":     "run-1",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/tenants/t1/owners/u1/local-computers/c1/local-models/qwen3:4b/benchmark/cancel":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"request_id": "req-2",
				"cancelled":  true,
				"run_id":     "run-1",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/tenants/t1/owners/u1/local-computers/c1/local-models/qwen3:4b/benchmark/history":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"model_id": "qwen3:4b",
				"entries": []map[string]any{
					{
						"decode_tok_s":            48.5,
						"deployed_context_tokens": 16384,
						"engine":                  "polystrata",
						"engine_version":          "0.5.0",
						"timestamp":               "2026-12-19T00:00:00Z",
						"validity":                "valid",
						"confidence":              "high",
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/tenants/t1/owners/u1/local-computers/c1/local-models/qwen3:4b/benchmark/stream":
			if r.URL.Query().Get("after_seq") != "2" || r.Header.Get("Last-Event-ID") != "run-1:2" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, "id: run-1:3\nevent: bench.event\ndata: {\"seq\":3}\n\n")
		case r.URL.Path == "/v1/tenants/t1/owners/u1/local-computers/c-old/local-models/qwen3:4b/benchmark/stream":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusConflict)
			_, _ = io.WriteString(w, `{"error":{"code":"LOCAL_MODEL_BENCH_UNSUPPORTED","message":"unsupported"}}`)
		case r.URL.Path == "/v1/tenants/t1/owners/u1/local-computers/c-bad/local-models/qwen3:4b/benchmark/history":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadGateway)
			_, _ = io.WriteString(w, `{"error":{"code":"LOCAL_MODELS_BENCH_FAILED","message":"corrupt history"}}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	gw, err := NewHTTPGateway(server.URL, "test-token", server.Client())
	if err != nil {
		t.Fatal(err)
	}

	startRes, err := gw.StartLocalModelBenchmark(context.Background(), LocalModelBenchStartCommand{
		TenantID: "t1", OwnerActorID: "u1", ComputerID: "c1", ModelID: "qwen3:4b",
		RequestID: "req-1", Tests: []string{"throughput"}, Preset: "quick",
		ExpiresAt: time.Now().Add(10 * time.Second),
	})
	if err != nil || !startRes.Accepted || startRes.RunID != "run-1" {
		t.Fatalf("startRes = %+v, err = %v", startRes, err)
	}

	cancelRes, err := gw.CancelLocalModelBenchmark(context.Background(), LocalModelBenchCancelCommand{
		TenantID: "t1", OwnerActorID: "u1", ComputerID: "c1", ModelID: "qwen3:4b",
		RequestID: "req-2", RunID: "run-1", ExpiresAt: time.Now().Add(10 * time.Second),
	})
	if err != nil || !cancelRes.Cancelled || cancelRes.RunID != "run-1" {
		t.Fatalf("cancelRes = %+v, err = %v", cancelRes, err)
	}

	hist, err := gw.GetLocalModelBenchmarkHistory(context.Background(), LocalModelBenchHistoryCommand{
		TenantID: "t1", OwnerActorID: "u1", ComputerID: "c1", ModelID: "qwen3:4b",
	})
	if err != nil || len(hist.Entries) != 1 || hist.Entries[0].DecodeTokS == nil || *hist.Entries[0].DecodeTokS != 48.5 {
		t.Fatalf("hist = %+v, err = %v", hist, err)
	}

	after := 2
	resp, err := gw.OpenLocalModelBenchmarkStream(context.Background(), LocalModelBenchStreamRequest{
		TenantID: "t1", OwnerActorID: "u1", ComputerID: "c1", ModelID: "qwen3:4b",
		AfterSeq: &after, LastEventID: "run-1:2",
	})
	if err != nil {
		t.Fatalf("OpenLocalModelBenchmarkStream error: %v", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil || string(body) != "id: run-1:3\nevent: bench.event\ndata: {\"seq\":3}\n\n" {
		t.Fatalf("stream body = %q, err = %v", string(body), err)
	}

	_, err = gw.OpenLocalModelBenchmarkStream(context.Background(), LocalModelBenchStreamRequest{
		TenantID: "t1", OwnerActorID: "u1", ComputerID: "c-old", ModelID: "qwen3:4b",
	})
	if !errors.Is(err, ErrLocalModelBenchUnsupported) {
		t.Fatalf("expected ErrLocalModelBenchUnsupported, got %v", err)
	}

	_, err = gw.GetLocalModelBenchmarkHistory(context.Background(), LocalModelBenchHistoryCommand{
		TenantID: "t1", OwnerActorID: "u1", ComputerID: "c-bad", ModelID: "qwen3:4b",
	})
	if !errors.Is(err, ErrLocalModelBenchFailed) {
		t.Fatalf("expected ErrLocalModelBenchFailed on 502, got %v", err)
	}
}
