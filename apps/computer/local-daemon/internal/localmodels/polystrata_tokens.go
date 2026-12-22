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

// MessagesPromptExceedsContext confirms input overflow without running
// inference. An unavailable counter or unknown limit leaves the original
// failure intact. Do not count the requested output budget as input.
func (spec DirectPiModelSpec) MessagesPromptExceedsContext(ctx context.Context, instructions, input string) bool {
	base := validatedLoopbackURL(spec.BaseURL)
	if base == "" || spec.ContextTokens == 0 || spec.Model == "" || ctx.Err() != nil {
		return false
	}
	body, err := json.Marshal(map[string]any{
		"model":    spec.Model,
		"system":   instructions,
		"messages": []map[string]string{{"role": "user", "content": input}},
	})
	if err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	target := strings.TrimSuffix(base, "/v1") + "/v1/messages/count_tokens"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(body))
	if err != nil {
		return false
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+readLocalAPIKey(spec.APIKeyFile))
	resp, err := newLoopbackProbeClient(2 * time.Second).Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return false
	}
	var result struct {
		InputTokens uint64 `json:"input_tokens"`
	}
	const maxCountBytes = 4 << 10
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxCountBytes+1))
	return err == nil && len(raw) <= maxCountBytes && json.Unmarshal(raw, &result) == nil &&
		ctx.Err() == nil && result.InputTokens >= spec.ContextTokens
}
