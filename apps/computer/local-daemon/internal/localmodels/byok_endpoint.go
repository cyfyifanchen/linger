package localmodels

import (
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/netguard"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	maxByokURLBytes     = 2048
	maxByokURLPathBytes = 256
	maxByokAPIKeyBytes  = 4096
)

var (
	byokModelIDPattern = regexp.MustCompile(`^[-a-zA-Z0-9_./:@]{1,256}$`)
	byokURLPathPattern = regexp.MustCompile(`^(?:/[^/?#\s\\]+)*$`)

	byokProtocolEndpoints = map[string]string{
		"openai-chat":      "/chat/completions",
		"openai-responses": "/responses",
		"anthropic":        "/messages",
	}
	byokProtocolReplyFields = map[string]string{
		"openai-chat":      "choices",
		"openai-responses": "output",
		"anthropic":        "content",
	}
)

// ByokEndpoint is a validated BYOK target ready for probing, model listing, or
// writing a Pi provider configuration.
type ByokEndpoint struct {
	BaseURL               string
	Path                  string
	Endpoint              string
	Protocol              string
	APIKey                string
	ModelID               string
	ContextWindow         uint64
	ExplicitContextWindow bool
	SupportedEfforts      []string
	Concurrency           uint64
	Private               bool
}

// The same model ID can resolve to different backends for different keys.
func (e ByokEndpoint) matches(saved *ByokCredentials) bool {
	return saved != nil && saved.ModelID == e.ModelID && saved.Protocol == e.Protocol &&
		saved.BaseURL == e.BaseURL && saved.Path == e.Path && saved.Endpoint == e.Endpoint && saved.APIKey == e.APIKey
}

// RequestURL returns the concrete upstream URL where inference requests go.
func (e ByokEndpoint) RequestURL() string {
	return e.BaseURL + e.Path + e.Endpoint
}

// ModelsURL returns the concrete upstream URL that lists available models.
func (e ByokEndpoint) ModelsURL() string {
	return e.BaseURL + e.Path + "/models"
}

// ValidateByokURL validates an upstream base URL and reports whether its host
// targets loopback or a private network.
func ValidateByokURL(raw string) (cleaned string, private bool, err error) {
	if strings.TrimSpace(raw) == "" || len(raw) > maxByokURLBytes {
		return "", false, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Endpoint URL is required."}
	}
	value := strings.TrimRight(strings.TrimSpace(raw), "/")
	if strings.Contains(value, "#") {
		return "", false, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Endpoint URL format is invalid."}
	}
	parsed, parseErr := url.Parse(value)
	if parseErr != nil ||
		(parsed.Scheme != "http" && parsed.Scheme != "https") ||
		parsed.Hostname() == "" ||
		strings.HasSuffix(parsed.Host, ":") ||
		parsed.User != nil ||
		parsed.ForceQuery ||
		parsed.RawQuery != "" ||
		parsed.Fragment != "" {
		return "", false, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Endpoint URL format is invalid."}
	}
	if _, pathErr := validateByokURLPath(parsed.Path, "Endpoint URL path"); pathErr != nil {
		return "", false, pathErr
	}
	if portText := parsed.Port(); portText != "" {
		port, portErr := strconv.Atoi(portText)
		if portErr != nil || port < 1 || port > 65535 {
			return "", false, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Endpoint URL port is invalid."}
		}
	}
	private, err = classifyByokHost(parsed.Hostname())
	if err != nil {
		return "", false, err
	}
	if parsed.Scheme == "http" && !private {
		return "", false, &ModelSourceError{
			Code:    "BYOK_INVALID_CONFIG",
			Message: "Plain HTTP is allowed only for localhost and private network endpoints.",
		}
	}
	return value, private, nil
}

func mapByokNetguardError(err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, netguard.ErrEmptyHost):
		return &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Endpoint URL requires a hostname."}
	case errors.Is(err, netguard.ErrMetadataHost):
		return &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Metadata endpoints are not allowed."}
	case errors.Is(err, netguard.ErrDisallowedIP):
		return &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Link-local, multicast, metadata and unspecified addresses are not allowed."}
	case errors.Is(err, netguard.ErrPlainHTTPPublic):
		return &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Plain HTTP is allowed only for localhost and private network endpoints."}
	default:
		return err
	}
}

func classifyByokHost(hostname string) (bool, error) {
	private, err := netguard.ClassifyHost(hostname)
	return private, mapByokNetguardError(err)
}

func validateByokURLPath(raw, label string) (string, error) {
	if len(raw) > maxByokURLPathBytes || !byokURLPathPattern.MatchString(raw) {
		return "", &ModelSourceError{
			Code:    "BYOK_INVALID_CONFIG",
			Message: fmt.Sprintf("%s must be empty or a path such as /v1.", label),
		}
	}
	return raw, nil
}

func validByokProtocol(protocol string) bool {
	_, ok := byokProtocolEndpoints[protocol]
	return ok
}

func validateByokAPIKey(raw string) error {
	if len(raw) > maxByokAPIKeyBytes {
		return &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "API key format is invalid."}
	}
	for i := range len(raw) {
		if raw[i] <= 32 || raw[i] == 127 {
			return &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "API key format is invalid."}
		}
	}
	return nil
}

func sameByokOrigin(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	if a == b {
		return true
	}
	ua, errA := url.Parse(a)
	ub, errB := url.Parse(b)
	if errA != nil || errB != nil {
		return false
	}
	return strings.EqualFold(ua.Scheme, ub.Scheme) && strings.EqualFold(ua.Host, ub.Host)
}

func (c ByokCredentials) probeEndpoint() (ByokEndpoint, error) {
	_, private, err := ValidateByokURL(c.BaseURL)
	if err != nil {
		return ByokEndpoint{}, err
	}
	return ByokEndpoint{
		BaseURL:               c.BaseURL,
		Path:                  c.Path,
		Endpoint:              c.Endpoint,
		Protocol:              c.Protocol,
		APIKey:                c.APIKey,
		ModelID:               c.ModelID,
		ContextWindow:         c.ContextWindow,
		ExplicitContextWindow: c.ExplicitContextWindow,
		SupportedEfforts:      c.SupportedEfforts,
		Concurrency:           c.Concurrency,
		Private:               private,
	}, nil
}

// ResolveByokEndpoint validates incoming BYOK input, falling back to saved
// credentials when omitted.
func ResolveByokEndpoint(stateDir string, input *wire.ByokConfigInput, requireInput, requireModel bool) (ByokEndpoint, error) {
	saved, err := LoadByokCredentials(stateDir)
	if err != nil {
		if input == nil || (input.ReuseSavedKey != nil && *input.ReuseSavedKey) {
			return ByokEndpoint{}, err
		}
		// Explicit fresh BYOK input without key reuse must be able to recover
		// and overwrite a corrupt or unreadable legacy byok.json file.
		saved = nil
	}
	if input == nil {
		if requireInput || saved == nil {
			return ByokEndpoint{}, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "BYOK configuration is required."}
		}
		return saved.probeEndpoint()
	}
	baseURL, private, err := ValidateByokURL(input.BaseURL)
	if err != nil {
		return ByokEndpoint{}, err
	}
	if !validByokProtocol(input.Protocol) {
		return ByokEndpoint{}, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Wire format is invalid."}
	}
	urlPath, err := validateByokURLPath(input.Path, "Path")
	if err != nil {
		return ByokEndpoint{}, err
	}
	endpoint, err := validateByokURLPath(input.Endpoint, "Endpoint")
	if err != nil {
		return ByokEndpoint{}, err
	}
	modelID := strings.TrimSpace(input.ModelID)
	if modelID == "" && requireModel && saved != nil {
		modelID = saved.ModelID
	}
	if (requireModel || modelID != "") && !byokModelIDPattern.MatchString(modelID) {
		return ByokEndpoint{}, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Model ID is invalid."}
	}
	apiKey, err := resolveByokAPIKey(input.APIKey, input.ReuseSavedKey, saved, baseURL, private)
	if err != nil {
		return ByokEndpoint{}, err
	}
	target := ByokEndpoint{
		BaseURL: baseURL, Path: urlPath, Endpoint: endpoint, Protocol: input.Protocol,
		APIKey: apiKey, ModelID: modelID, Private: private, ContextWindow: defaultByokContextWindow,
	}
	if target.matches(saved) {
		target.ContextWindow = saved.ContextWindow
		if saved.schemaThinking().Probe == "" {
			target.SupportedEfforts = saved.SupportedEfforts
		}
	}
	if input.ContextWindow != nil {
		if *input.ContextWindow < 1 || *input.ContextWindow > maxByokContextWindow {
			return ByokEndpoint{}, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Context window must be a positive integer."}
		}
		target.ContextWindow = *input.ContextWindow
		target.ExplicitContextWindow = true
	}
	// Omitting concurrency on an explicit BYOK input resets to automatic
	// concurrency (0) rather than inheriting a previously saved manual limit.
	if input.Concurrency != nil {
		if *input.Concurrency < minByokConcurrency || *input.Concurrency > maxByokConcurrency {
			return ByokEndpoint{}, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Concurrency must be an integer between 1 and 32."}
		}
		target.Concurrency = *input.Concurrency
	}
	return target, nil
}

func resolveByokAPIKey(rawKey string, reuseSavedKey *bool, saved *ByokCredentials, baseURL string, private bool) (string, error) {
	if rawKey != "" {
		if err := validateByokAPIKey(rawKey); err != nil {
			return "", err
		}
		return rawKey, nil
	}
	if reuseSavedKey != nil && *reuseSavedKey {
		if saved == nil || !saved.KeySaved || !sameByokOrigin(saved.BaseURL, baseURL) {
			return "", &ModelSourceError{
				Code:    "BYOK_INVALID_CONFIG",
				Message: "Saved API key can only be reused for the same endpoint origin.",
			}
		}
		return saved.APIKey, nil
	}
	if reuseSavedKey == nil && saved != nil && saved.KeySaved && sameByokOrigin(saved.BaseURL, baseURL) {
		return saved.APIKey, nil
	}
	if private {
		return "", nil
	}
	return "", &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "An API key is required for this endpoint."}
}

// isSupportedModelSourceMode reports whether mode is one of the valid modes.
func isSupportedModelSourceMode(mode string) bool {
	return slices.Contains([]string{"local", "subscription", "byok"}, mode)
}
