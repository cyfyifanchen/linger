package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"
)

const (
	// Probed support for OpenAI Chat Completions response_format: json_schema
	// strict enforcement on BYOK endpoints. Empty means unknown/unprobed.
	// "supported_streaming" proves the server both enforces json_schema and
	// emits incremental SSE delta chunks; "supported_buffered" proves
	// enforcement while buffering output until EOS; legacy "supported" is
	// accepted on read and treated conservatively as buffered.
	piNativeJSONSchemaSupportedStreaming = "supported_streaming"
	piNativeJSONSchemaSupportedBuffered  = "supported_buffered"
	piNativeJSONSchemaLegacySupported    = "supported"
	piNativeJSONSchemaUnsupported        = "unsupported"

	byokNativeSchemaProbeTimeout = 6 * time.Second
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

// Version 2 is the first probe that distinguished SSE deltas from buffered messages.
const byokStreamingSchemaVersion = 2

func byokSchemaVersion(schema string) int {
	if schema == "" {
		return 0
	}
	return byokStreamingSchemaVersion
}

func needsByokNativeJSONSchemaReprobe(creds ByokCredentials) bool {
	return creds.NativeJSONSchema == piNativeJSONSchemaLegacySupported || creds.NativeJSONSchema == "" || creds.NativeJSONSchemaProbeVersion < byokStreamingSchemaVersion
}

func probeByokSchema(ctx context.Context, client *http.Client, endpoint ByokEndpoint, effort string) string {
	ctx, cancel := context.WithTimeout(ctx, byokNativeSchemaProbeTimeout)
	defer cancel()
	payload := map[string]any{
		"model":    endpoint.ModelID,
		"stream":   true,
		"messages": []map[string]string{{"role": "user", "content": "Reply with ok."}},
		"response_format": map[string]any{
			"type": "json_schema",
			"json_schema": map[string]any{
				"name":   "structured_output",
				"strict": true,
				"schema": map[string]any{
					"type":                 "object",
					"additionalProperties": false,
					"required":             []string{"ok"},
					"properties": map[string]any{
						"ok": map[string]any{"type": "boolean"},
					},
				},
			},
		},
	}
	if effort != "" {
		payload["reasoning_effort"] = effort
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return ""
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint.RequestURL(), bytes.NewReader(encoded))
	if err != nil {
		return ""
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
		return ""
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusRequestTimeout || resp.StatusCode == http.StatusGatewayTimeout {
		return ""
	}
	if resp.StatusCode == http.StatusTooManyRequests ||
		(resp.StatusCode >= 500 && resp.StatusCode != http.StatusNotImplemented) {
		return ""
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return piNativeJSONSchemaUnsupported
	}
	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, maxByokProbeBytes+1))
	if readErr != nil {
		return ""
	}
	if len(raw) > maxByokProbeBytes {
		return piNativeJSONSchemaUnsupported
	}
	return classifyByokNativeJSONSchemaProbeResponse(resp.Header.Get("Content-Type"), raw)
}

func classifyByokNativeJSONSchemaProbeResponse(contentType string, raw []byte) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return piNativeJSONSchemaUnsupported
	}
	isSSE := strings.Contains(strings.ToLower(contentType), "text/event-stream") ||
		bytes.HasPrefix(trimmed, []byte("data:")) ||
		bytes.HasPrefix(trimmed, []byte("event:")) ||
		bytes.HasPrefix(trimmed, []byte(":"))
	if isSSE {
		content, deltaChunks, messageChunks := parseByokNativeJSONSchemaSSE(trimmed)
		if !contentMatchesByokNativeJSONSchemaProbe(content) {
			return piNativeJSONSchemaUnsupported
		}
		if deltaChunks >= 1 {
			return piNativeJSONSchemaSupportedStreaming
		}
		if messageChunks >= 1 {
			return piNativeJSONSchemaSupportedBuffered
		}
		return piNativeJSONSchemaUnsupported
	}
	var envelope struct {
		Choices []struct {
			Message struct {
				Content any `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	if json.Unmarshal(trimmed, &envelope) != nil || len(envelope.Choices) == 0 {
		return piNativeJSONSchemaUnsupported
	}
	content, ok := envelope.Choices[0].Message.Content.(string)
	if !ok || !contentMatchesByokNativeJSONSchemaProbe(content) {
		return piNativeJSONSchemaUnsupported
	}
	return piNativeJSONSchemaSupportedBuffered
}

func parseByokNativeJSONSchemaSSE(raw []byte) (content string, deltaChunks, messageChunks int) {
	var builder strings.Builder
	for line := range strings.SplitSeq(string(raw), "\n") {
		trimmed := strings.TrimSpace(line)
		if !strings.HasPrefix(trimmed, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(trimmed, "data:"))
		if data == "" || data == "[DONE]" {
			continue
		}
		var chunk struct {
			Choices []struct {
				Delta struct {
					Content any `json:"content"`
				} `json:"delta"`
				Message struct {
					Content any `json:"content"`
				} `json:"message"`
			} `json:"choices"`
		}
		if json.Unmarshal([]byte(data), &chunk) != nil || len(chunk.Choices) == 0 {
			continue
		}
		if part, ok := chunk.Choices[0].Delta.Content.(string); ok && part != "" {
			builder.WriteString(part)
			deltaChunks++
			continue
		}
		if part, ok := chunk.Choices[0].Message.Content.(string); ok && part != "" {
			builder.WriteString(part)
			messageChunks++
		}
	}
	return builder.String(), deltaChunks, messageChunks
}

func contentMatchesByokNativeJSONSchemaProbe(content string) bool {
	trimmed := strings.TrimSpace(content)
	if !strings.HasPrefix(trimmed, "{") || !strings.HasSuffix(trimmed, "}") {
		return false
	}
	var parsed map[string]any
	if json.Unmarshal([]byte(trimmed), &parsed) != nil || len(parsed) != 1 {
		return false
	}
	_, isBool := parsed["ok"].(bool)
	return isBool
}
