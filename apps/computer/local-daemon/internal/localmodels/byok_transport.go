package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/netguard"
)

const (
	maxByokProbeBytes       = 8 << 20
	maxByokErrorBytes       = 64 << 10
	byokAnthropicAPIVersion = "2023-06-01"
	byokUserAgent           = "linger-computer-daemon"
)

func validateByokDialAddr(addr netip.Addr, requirePrivate bool) error {
	return mapByokNetguardError(netguard.ValidateDialAddr(addr, requirePrivate))
}

func filterByokDialAddrs(ips []netip.Addr, requirePrivate bool) ([]netip.Addr, error) {
	allowed, err := netguard.FilterDialAddrs(ips, requirePrivate)
	return allowed, mapByokNetguardError(err)
}

func byokDialContext(requirePrivate bool) func(ctx context.Context, network, address string) (net.Conn, error) {
	dial := netguard.DialContext(requirePrivate, 30*time.Second)
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		conn, err := dial(ctx, network, address)
		if err != nil {
			return nil, mapByokNetguardError(err)
		}
		return conn, nil
	}
}

// byokHTTPClient bypasses proxies for private endpoints. requirePrivate also
// checks resolved addresses at dial time for HTTP and private-only HTTPS probes.
func byokHTTPClient(base *http.Client, private, requirePrivate bool) *http.Client {
	client := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	if base != nil {
		client.Transport = base.Transport
		if base.Timeout > 0 {
			client.Timeout = base.Timeout
		}
		return client
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	if private {
		transport.Proxy = nil
	}
	transport.DialContext = byokDialContext(requirePrivate)
	client.Transport = transport
	return client
}

func setByokHeaders(req *http.Request, protocol, apiKey string) {
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", byokUserAgent)
	if protocol == "anthropic" {
		req.Header.Set("anthropic-version", byokAnthropicAPIVersion)
		if apiKey != "" {
			req.Header.Set("x-api-key", apiKey)
		}
		return
	}
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
}

func callByokJSON(ctx context.Context, client *http.Client, method, targetURL, protocol, apiKey string, private bool, body any) (map[string]any, error) {
	var bodyReader io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "BYOK request payload is invalid."}
		}
		bodyReader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(ctx, method, targetURL, bodyReader)
	if err != nil {
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Endpoint URL format is invalid."}
	}
	setByokHeaders(req, protocol, apiKey)
	plainHTTP := strings.EqualFold(req.URL.Scheme, "http")
	httpClient := byokHTTPClient(client, private, plainHTTP)
	if client == nil {
		defer httpClient.CloseIdleConnections()
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		var sourceErr *ModelSourceError
		if errors.As(err, &sourceErr) {
			return nil, sourceErr
		}
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, &ModelSourceError{
				Code:      "BYOK_CHECK_TIMEOUT",
				Message:   "Timed out while reaching the BYOK endpoint.",
				Retryable: true,
			}
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, &ModelSourceError{
			Code:      "BYOK_UNREACHABLE",
			Message:   sanitizeModelSourceMessage(fmt.Sprintf("Could not reach %s.", targetURL), "Could not reach the BYOK endpoint.", apiKey),
			Retryable: true,
		}
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, byokUpstreamStatusError(targetURL, resp.StatusCode, resp.Body, apiKey)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxByokProbeBytes+1))
	if err != nil || len(raw) > maxByokProbeBytes {
		return nil, nil
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, nil
	}
	return doc, nil
}

func byokUpstreamStatusError(targetURL string, statusCode int, body io.Reader, apiKey string) *ModelSourceError {
	detail := readByokUpstreamErrorMessage(body)
	switch {
	case statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden:
		raw := fmt.Sprintf("%s rejected the API key (HTTP %d).", targetURL, statusCode)
		if detail != "" {
			raw = fmt.Sprintf("%s rejected the API key (HTTP %d): %s", targetURL, statusCode, detail)
		}
		return &ModelSourceError{
			Code:    "BYOK_AUTH_FAILED",
			Message: sanitizeModelSourceMessage(raw, "The BYOK endpoint rejected the API key.", apiKey),
		}
	case statusCode == http.StatusNotFound:
		raw := fmt.Sprintf("%s returned HTTP 404: the address or the model was not found.", targetURL)
		if detail != "" {
			raw = fmt.Sprintf("%s returned HTTP 404: %s", targetURL, detail)
		}
		return &ModelSourceError{
			Code:    "BYOK_NOT_FOUND",
			Message: sanitizeModelSourceMessage(raw, "The BYOK endpoint or model was not found.", apiKey),
		}
	default:
		raw := fmt.Sprintf("%s returned HTTP %d.", targetURL, statusCode)
		if detail != "" {
			raw = fmt.Sprintf("%s returned HTTP %d: %s", targetURL, statusCode, detail)
		}
		return &ModelSourceError{
			Code:    "BYOK_UPSTREAM_REJECTED",
			Message: sanitizeModelSourceMessage(raw, "The BYOK endpoint rejected the request.", apiKey),
		}
	}
}

func readByokUpstreamErrorMessage(body io.Reader) string {
	if body == nil {
		return ""
	}
	raw, err := io.ReadAll(io.LimitReader(body, maxByokErrorBytes))
	if err != nil || len(raw) == 0 {
		return ""
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return ""
	}
	switch errField := doc["error"].(type) {
	case map[string]any:
		if msg, ok := errField["message"].(string); ok {
			if trimmed := strings.TrimSpace(msg); trimmed != "" {
				return trimmed
			}
		}
	case string:
		if trimmed := strings.TrimSpace(errField); trimmed != "" {
			return trimmed
		}
	}
	for _, key := range []string{"message", "detail"} {
		if msg, ok := doc[key].(string); ok {
			if trimmed := strings.TrimSpace(msg); trimmed != "" {
				return trimmed
			}
		}
	}
	return ""
}
