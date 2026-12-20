package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
)

const (
	// Probed support for OpenAI Chat Completions response_format: json_schema
	// strict enforcement on BYOK endpoints. Empty means unknown/unprobed.
	// "supported_streaming" proves the server both enforces json_schema and
	// emits incremental SSE delta chunks; "supported_buffered" proves
	// enforcement while buffering output until EOS; legacy "supported" is
	// accepted on read and treated conservatively as buffered.
	piNativeJSONSchemaSupportedStreaming = kitpolicy.SchemaStreaming
	piNativeJSONSchemaSupportedBuffered  = kitpolicy.SchemaBuffered
	piNativeJSONSchemaLegacySupported    = "supported"
	piNativeJSONSchemaUnsupported        = kitpolicy.SchemaUnsupported

	// StreamingReasoningBudgetTokens is the limit probed for live speech.
	StreamingReasoningBudgetTokens = 16
	byokNativeSchemaProbeTimeout   = 6 * time.Second
)

func normalizePiNativeJSONSchema(raw string) string {
	switch strings.TrimSpace(raw) {
	case piNativeJSONSchemaSupportedStreaming:
		return piNativeJSONSchemaSupportedStreaming
	case piNativeJSONSchemaSupportedBuffered:
		return piNativeJSONSchemaSupportedBuffered
	case piNativeJSONSchemaLegacySupported:
		return piNativeJSONSchemaLegacySupported
	case piNativeJSONSchemaUnsupported:
		return piNativeJSONSchemaUnsupported
	default:
		return ""
	}
}

func needsByokNativeJSONSchemaReprobe(creds ByokCredentials) bool {
	view := kitpolicy.Current().View(creds.ThinkingControl, creds.SupportedEfforts, true)
	return view.NeedsSchemaProbe(creds.NativeJSONSchema, creds.NativeJSONSchemaProbeVersion, creds.ReasoningBudgetSupported)
}

func byokRequestEffort(efforts []string) string {
	return kitpolicy.Current().View("", efforts, true).Connection
}

func (c ByokCredentials) schemaThinking() kitpolicy.Thinking {
	return kitpolicy.Current().View(c.ThinkingControl, c.SupportedEfforts, true).Thinking
}

type byokStreamingSupport struct{ low, budget bool }

func probeByokSchemaWithStatus(ctx context.Context, client *http.Client, endpoint ByokEndpoint, control, status string) (string, int, byokStreamingSupport) {
	var result struct {
		Support     string
		Version     int
		Low, Budget bool
	}
	if endpoint.Protocol != "openai-chat" || endpoint.ModelID == "" || endpoint.RequestURL() == "" {
		return "", 0, byokStreamingSupport{}
	}
	args := map[string]any{"op": "schema", "status": status, "control": control, "private": endpoint.Private, "model": endpoint.ModelID, "efforts": endpoint.SupportedEfforts, "tokens": StreamingReasoningBudgetTokens}
	calls := 0
	err := kitpolicy.Inspect(ctx, args, func(a kitpolicy.Action) (any, error) {
		calls++
		if a.Action != "completion" || a.Payload["model"] != endpoint.ModelID || calls > 3 || (!endpoint.Private && calls > 1) {
			return nil, errAdapterAction
		}
		return requestByokSchema(ctx, client, endpoint, a.Payload), nil
	}, &result)
	if err != nil {
		return "", 0, byokStreamingSupport{}
	}
	support := normalizePiNativeJSONSchema(result.Support)
	low := result.Low && endpoint.Private && support == piNativeJSONSchemaSupportedStreaming
	return support, result.Version, byokStreamingSupport{low: low, budget: low && result.Budget}
}

func requestByokSchema(ctx context.Context, client *http.Client, endpoint ByokEndpoint, payload map[string]any) map[string]any {
	if ctx.Err() != nil {
		return map[string]any{}
	}
	// Slow reasoning must not consume the fallback's deadline.
	ctx, cancel := context.WithTimeout(ctx, byokNativeSchemaProbeTimeout)
	defer cancel()
	encoded, err := json.Marshal(payload)
	if err != nil {
		return map[string]any{}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint.RequestURL(), bytes.NewReader(encoded))
	if err != nil {
		return map[string]any{}
	}
	setByokHeaders(req, "openai-chat", endpoint.APIKey)
	req.Header.Set("Accept", "text/event-stream, application/json")
	plainHTTP := strings.EqualFold(req.URL.Scheme, "http")
	httpClient := byokHTTPClient(client, endpoint.Private, plainHTTP)
	if client == nil {
		defer httpClient.CloseIdleConnections()
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return map[string]any{"timeout": os.IsTimeout(err)}
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusRequestTimeout || resp.StatusCode == http.StatusGatewayTimeout {
		return map[string]any{"timeout": true}
	}
	if resp.StatusCode == http.StatusTooManyRequests ||
		(resp.StatusCode >= 500 && resp.StatusCode != http.StatusNotImplemented) {
		return map[string]any{}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return map[string]any{"rejected": true}
	}
	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, maxByokProbeBytes+1))
	if readErr != nil {
		return map[string]any{"timeout": os.IsTimeout(readErr)}
	}
	if len(raw) > maxByokProbeBytes {
		return map[string]any{"rejected": true}
	}
	return map[string]any{"body": string(raw), "type": resp.Header.Get("Content-Type")}
}
