package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
)

const (
	// A conclusive lack of control is distinct from a pending probe.
	piThinkingControlNone = "none"

	byokMetadataTimeout = 1500 * time.Millisecond
)

type byokMetadata struct {
	engine, thinkingControl, schema string
	slots                           uint64
	controlFromStatus               bool
}

// The Kit controls probe order and interprets responses. This transport
// never exposes the credential, authority or saved endpoint to the Kit.
func inspectPrivate(ctx context.Context, client *http.Client, endpoint ByokEndpoint, saved *ByokCredentials, onlyStatus bool) (kitpolicy.ServingStatus, bool) {
	var result struct {
		kitpolicy.ServingStatus
		ControlFromStatus bool
	}
	base := endpoint.BaseURL + endpoint.Path
	if !endpoint.Private || kitpolicy.UsesBuiltinProfile(base) {
		if !onlyStatus && endpoint.Protocol == "openai-chat" {
			result.ThinkingControl = piThinkingControlNone
		}
		return result.ServingStatus, false
	}
	args := map[string]any{"op": "metadata", "limit": maxByokConcurrency, "automatic": endpoint.Concurrency < minByokConcurrency, "chat": endpoint.Protocol == "openai-chat", "savedControl": saved != nil && saved.ThinkingControl != "", "onlyStatus": onlyStatus}
	err := kitpolicy.Inspect(ctx, args, func(a kitpolicy.Action) (any, error) {
		if a.Action != "metadata" || !validProbePath(a.Path) {
			return nil, errAdapterAction
		}
		if a.Fallback && saved == nil {
			if deadline, ok := ctx.Deadline(); ok && time.Until(deadline) < 200*time.Millisecond {
				return map[string]any{}, nil
			}
		}
		doc, absent := fetchPrivateDocument(ctx, client, byokMetadataURL(base, a.Path), endpoint.APIKey)
		return map[string]any{"doc": doc, "absent": absent}, nil
	}, &result)
	if err != nil {
		return kitpolicy.ServingStatus{}, false
	}
	return result.ServingStatus, result.ControlFromStatus
}

var errAdapterAction = errors.New("invalid Kit probe action")

func validProbePath(path string) bool {
	if len(path) > 256 || !strings.HasPrefix(path, "/") || strings.Contains(path, "//") || strings.Contains(path, "..") {
		return false
	}
	for _, r := range path {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("/._-", r)) {
			return false
		}
	}
	return true
}

func discoverByokMetadata(ctx context.Context, client *http.Client, endpoint ByokEndpoint, saved *ByokCredentials) byokMetadata {
	info, fromStatus := inspectPrivate(ctx, client, endpoint, saved, false)
	return byokMetadata{engine: info.Engine, thinkingControl: info.ThinkingControl, schema: info.Schema, slots: info.ServingSlots, controlFromStatus: fromStatus}
}

func fetchPrivateStatus(ctx context.Context, client *http.Client, baseURL, apiKey string, private bool) (kitpolicy.ServingStatus, bool) {
	info, _ := inspectPrivate(ctx, client, ByokEndpoint{BaseURL: baseURL, APIKey: apiKey, Private: private}, nil, true)
	return info, info.Engine != ""
}

func byokMetadataURL(rawBaseURL, path string) string {
	parsed, err := url.Parse(strings.TrimSpace(rawBaseURL))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return ""
	}
	p := strings.TrimRight(parsed.Path, "/")
	p = strings.TrimSuffix(p, "/v1")
	parsed.Path = p + path
	parsed.RawPath = ""
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return parsed.String()
}

func fetchPrivateDocument(ctx context.Context, client *http.Client, propsURL, apiKey string) (map[string]any, bool) {
	if propsURL == "" {
		return nil, false
	}
	probeCtx := ctx
	var cancel context.CancelFunc
	if deadline, ok := ctx.Deadline(); !ok || time.Until(deadline) > byokMetadataTimeout {
		probeCtx, cancel = context.WithTimeout(ctx, byokMetadataTimeout)
		defer cancel()
	}
	req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, propsURL, nil)
	if err != nil {
		return nil, false
	}
	setByokHeaders(req, "openai-chat", apiKey)
	httpClient := byokHTTPClient(client, true, true)
	if client == nil {
		defer httpClient.CloseIdleConnections()
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, false
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusTooManyRequests ||
		(resp.StatusCode >= 500 && resp.StatusCode != http.StatusNotImplemented) {
		return nil, false
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, true
	}
	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, maxByokProbeBytes+1))
	if readErr != nil {
		return nil, false
	}
	if len(raw) > maxByokProbeBytes {
		return nil, true
	}
	var parsed map[string]any
	if json.Unmarshal(raw, &parsed) != nil {
		return nil, true
	}
	return parsed, false
}
