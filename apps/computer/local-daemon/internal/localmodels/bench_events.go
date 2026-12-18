package localmodels

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

type parsedBenchEvent struct {
	EventType string
	RunID     string
	Code      string
	Detail    string
	RawEvent  json.RawMessage
}

// normalizeBenchRunID validates a run_id emitted on CLI stdout against the
// bounded single-line printable-ASCII allowlist enforced by the Runner Gateway
// wire contract and SSE id lines. Returns "" when invalid so callers fall back
// to a generated identifier.
func normalizeBenchRunID(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) == 0 || len(trimmed) > benchMaxRunIDBytes {
		return ""
	}
	for i := 0; i < len(trimmed); i++ {
		ch := trimmed[i]
		if ch < 0x21 || ch > 0x7e {
			return ""
		}
	}
	return trimmed
}

func parseBenchEventLine(line []byte, maxResultBytes int) (parsedBenchEvent, bool) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(line, &raw); err != nil || raw == nil {
		return parsedBenchEvent{}, false
	}
	var schema, eventType string
	if err := json.Unmarshal(raw["schema"], &schema); err != nil || schema != benchEventSchema {
		return parsedBenchEvent{}, false
	}
	if err := json.Unmarshal(raw["type"], &eventType); err != nil || !slices.Contains(validBenchEventTypes, eventType) {
		return parsedBenchEvent{}, false
	}

	var runID, code, detail string
	if v, ok := raw["run_id"]; ok {
		_ = json.Unmarshal(v, &runID)
	}
	if v, ok := raw["code"]; ok {
		_ = json.Unmarshal(v, &code)
	}
	if v, ok := raw["detail"]; ok {
		_ = json.Unmarshal(v, &detail)
		scrubbed := clip(redact.Text(detail), benchDetailLimit)
		if encoded, err := json.Marshal(scrubbed); err == nil {
			raw["detail"] = encoded
		}
		detail = scrubbed
	}

	if eventType == "done" {
		if rawRes, ok := raw["result"]; ok && len(rawRes) > 0 && string(bytes.TrimSpace(rawRes)) != "null" {
			cleaned := sanitizeBenchResult(rawRes, maxResultBytes)
			if len(cleaned) > 0 {
				raw["result"] = cleaned
			} else {
				delete(raw, "result")
			}
		}
	}

	encoded, err := json.Marshal(raw)
	if err != nil {
		return parsedBenchEvent{}, false
	}
	return parsedBenchEvent{
		EventType: eventType,
		RunID:     normalizeBenchRunID(runID),
		Code:      strings.TrimSpace(code),
		Detail:    detail,
		RawEvent:  encoded,
	}, true
}

// sanitizeBenchResult ensures target never leaks api_key / api_key_file and
// keeps the result payload within maxResultBytes.
func sanitizeBenchResult(raw json.RawMessage, maxResultBytes int) json.RawMessage {
	var doc map[string]json.RawMessage
	if err := json.Unmarshal(raw, &doc); err != nil || doc == nil {
		return nil
	}
	if targetRaw, ok := doc["target"]; ok {
		var target map[string]json.RawMessage
		if err := json.Unmarshal(targetRaw, &target); err == nil && target != nil {
			delete(target, "api_key")
			delete(target, "api_key_file")
			if enc, err := json.Marshal(target); err == nil {
				doc["target"] = enc
			}
		}
	}
	encoded, err := json.Marshal(doc)
	if err != nil {
		return nil
	}
	if maxResultBytes > 0 && len(encoded) > maxResultBytes {
		// Drop bulky per-step details while preserving summary, empirical_summary,
		// target, host_telemetry, and recommendations.
		delete(doc, "pillars")
		trimmed, trimErr := json.Marshal(doc)
		if trimErr != nil || len(trimmed) > maxResultBytes {
			return nil
		}
		return trimmed
	}
	return encoded
}

func normalizeBenchRefusalCode(code string) string {
	upper := strings.ToUpper(strings.TrimSpace(code))
	if slices.Contains(validBenchRefusalCodes, upper) {
		return upper
	}
	return CodeBenchFailed
}

func synthesizeTerminalBenchEvent(runID, modelID, cancelReason string, exitCode int, stderrText string) (string, json.RawMessage) {
	switch cancelReason {
	case "inactivity_timeout", "hard_timeout":
		detail := "benchmark timed out waiting for localmodels progress"
		if cancelReason == "hard_timeout" {
			detail = "benchmark exceeded maximum allowed duration"
		}
		payload, _ := json.Marshal(map[string]any{
			"schema": benchEventSchema,
			"type":   "error",
			"run_id": runID,
			"model":  modelID,
			"code":   CodeBenchTimeout,
			"detail": detail,
		})
		return "error", payload
	case "user_cancel", "daemon_stop", "library_closed", "start_ctx_cancelled":
		payload, _ := json.Marshal(map[string]any{
			"schema": benchEventSchema,
			"type":   "cancelled",
			"run_id": runID,
			"model":  modelID,
			"code":   "CANCELLED",
			"detail": "benchmark cancelled",
		})
		return "cancelled", payload
	default:
		if exitCode == 130 {
			payload, _ := json.Marshal(map[string]any{
				"schema": benchEventSchema,
				"type":   "cancelled",
				"run_id": runID,
				"model":  modelID,
				"code":   "CANCELLED",
				"detail": "benchmark cancelled",
			})
			return "cancelled", payload
		}
		detail := stderrText
		if detail == "" {
			detail = fmt.Sprintf("localmodels benchmark exited unexpectedly with status %d", exitCode)
		}
		payload, _ := json.Marshal(map[string]any{
			"schema": benchEventSchema,
			"type":   "error",
			"run_id": runID,
			"model":  modelID,
			"code":   CodeBenchFailed,
			"detail": clip(detail, benchDetailLimit),
		})
		return "error", payload
	}
}

func newFallbackRunID() string {
	buf := make([]byte, 8)
	_, _ = rand.Read(buf)
	return "bench-" + hex.EncodeToString(buf)
}
