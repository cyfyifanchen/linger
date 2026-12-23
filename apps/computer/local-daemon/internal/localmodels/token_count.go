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

const maxCountBytes = 4 << 10

// MessagesPromptExceedsContext confirms overflow without running inference.
// An unavailable counter leaves the original failure intact.
func (spec DirectPiModelSpec) MessagesPromptExceedsContext(ctx context.Context, system, input string) bool {
	if spec.ContextTokens == 0 || ctx.Err() != nil {
		return false
	}
	probe, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	var raw []byte
	if spec.kit != nil {
		if !spec.runtime.countTokens || spec.runtime.instanceID == "" {
			return false
		}
		body, err := json.Marshal(map[string]string{"system": system, "input": input})
		if err != nil {
			return false
		}
		raw, err = spec.kit.instanceRequest(probe, spec.libraryID, spec.runtime.instanceID, "count-tokens", body, maxCountBytes)
		if err != nil {
			return false
		}
	} else {
		raw = spec.legacyMessagesCount(probe, system, input)
	}
	var result struct {
		InputTokens uint64 `json:"input_tokens"`
	}
	return json.Unmarshal(raw, &result) == nil && probe.Err() == nil && result.InputTokens >= spec.ContextTokens
}

// Only installed Kits predating managed chat need the loopback transport.
// Never retry a failed Kit request here.
func (spec DirectPiModelSpec) legacyMessagesCount(ctx context.Context, instructions, input string) []byte {
	base := validatedLoopbackURL(spec.BaseURL)
	if base == "" || spec.Model == "" || ctx.Err() != nil {
		return nil
	}
	body, err := json.Marshal(map[string]any{
		"model":    spec.Model,
		"system":   instructions,
		"messages": []map[string]string{{"role": "user", "content": input}},
	})
	if err != nil {
		return nil
	}
	target := strings.TrimSuffix(base, "/v1") + "/v1/messages/count_tokens"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(body))
	if err != nil {
		return nil
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+readLocalAPIKey(spec.APIKeyFile))
	resp, err := newLoopbackProbeClient(2 * time.Second).Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxCountBytes+1))
	if err != nil || len(raw) > maxCountBytes {
		return nil
	}
	return raw
}
