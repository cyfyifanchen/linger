package localmodels

import (
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	byokCredentialsSchema   = "localmodels.byok-credentials/v2"
	byokCredentialsV1Schema = "localmodels.byok-credentials/v1"
	byokCredentialsFileName = "byok.json"

	defaultByokContextWindow = uint64(131072)
	maxByokContextWindow     = uint64(2147483647)
	minByokConcurrency       = uint64(1)
	maxByokConcurrency       = uint64(32)
)

// ByokCredentials holds validated BYOK endpoint settings persisted in
// <state_dir>/byok.json with owner-only permissions.
type ByokCredentials struct {
	Schema                       string   `json:"schema"`
	Protocol                     string   `json:"protocol"`
	BaseURL                      string   `json:"base_url"`
	Path                         string   `json:"path"`
	Endpoint                     string   `json:"endpoint"`
	APIKey                       string   `json:"api_key"`
	ModelID                      string   `json:"model_id"`
	ContextWindow                uint64   `json:"context_window"`
	ExplicitContextWindow        bool     `json:"explicit_context_window"`
	SupportedEfforts             []string `json:"supported_efforts,omitempty"`
	Concurrency                  uint64   `json:"concurrency,omitempty"`
	ProbedSlots                  uint64   `json:"probed_slots,omitempty"`
	Engine                       string   `json:"engine,omitempty"`
	ThinkingControl              string   `json:"thinking_control,omitempty"`
	NativeJSONSchema             string   `json:"native_json_schema,omitempty"`
	NativeJSONSchemaProbeVersion int      `json:"native_json_schema_probe_version,omitempty"`
	ReasoningBudgetSupported     bool     `json:"reasoning_budget_supported,omitempty"`
	StreamingLowSupported        bool     `json:"streaming_low_supported,omitempty"`
	KeySaved                     bool     `json:"key_saved"`
}

// EffectiveConcurrency returns the operator-configured BYOK concurrency when
// set, otherwise the slot count from private server metadata, or zero when
// automatic dynamic scheduling applies.
func (c *ByokCredentials) EffectiveConcurrency() uint64 {
	if c == nil {
		return 0
	}
	if c.Concurrency >= minByokConcurrency {
		return min(c.Concurrency, maxByokConcurrency)
	}
	if c.ProbedSlots >= minByokConcurrency {
		return min(c.ProbedSlots, maxByokConcurrency)
	}
	return 0
}

// RequestURL returns the concrete upstream URL where inference requests go.
func (c ByokCredentials) RequestURL() string {
	return c.BaseURL + c.Path + c.Endpoint
}

// ModelsURL returns the concrete upstream URL that lists available models.
func (c ByokCredentials) ModelsURL() string {
	return c.BaseURL + c.Path + "/models"
}

// The same file can produce different capabilities after a Kit activation or rollback.
type cachedByokCredentials struct {
	policy *kitpolicy.Policy
	creds  ByokCredentials
}

// LoadByokCredentials reads saved BYOK credentials from <stateDir>/byok.json,
// returning (nil, nil) when absent. Legacy v1 files are upgraded to v2 on disk.
func LoadByokCredentials(stateDir string) (*ByokCredentials, error) {
	if stateDir == "" {
		return nil, nil
	}
	path := filepath.Join(stateDir, byokCredentialsFileName)
	policy := kitpolicy.Current()
	cacheGen := byokCredentialsCache.snapshotGen()
	info, statErr := os.Lstat(path)
	if statErr != nil {
		byokCredentialsCache.invalidate(path)
		if errors.Is(statErr, os.ErrNotExist) {
			return nil, nil
		}
	} else if info.Mode().IsRegular() {
		// On Windows, os.Lstat does not inspect NTFS ACLs, owner SIDs, or hard
		// links, so always run privatefs validation rather than serving cached
		// BYOK secrets from metadata alone.
		if runtime.GOOS != "windows" {
			if cached, ok := byokCredentialsCache.get(path, info); ok && cached.policy == policy {
				cached.creds.SupportedEfforts = slices.Clone(cached.creds.SupportedEfforts)
				return &cached.creds, nil
			}
		}
	} else {
		byokCredentialsCache.invalidate(path)
	}
	byokCredentialsCache.loads.Add(1)
	if statErr == nil && info.Mode().IsRegular() {
		// Tighten legacy 0644 or Windows inherited-ACL byok.json files owned by
		// the current user before strict privatefs.ReadFile validation.
		_ = privatefs.ProtectFile(path)
	}
	preReadInfo, preReadErr := os.Lstat(path)
	raw, err := privatefs.ReadFile(path, 64*1024)
	if errors.Is(err, os.ErrNotExist) {
		byokCredentialsCache.invalidate(path)
		return nil, nil
	}
	if err != nil {
		byokCredentialsCache.invalidate(path)
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK credentials could not be read."}
	}
	var doc struct {
		Schema                       string `json:"schema"`
		Protocol                     string `json:"protocol"`
		BaseURL                      string `json:"base_url"`
		UpstreamURL                  string `json:"upstream_url"`
		Path                         string `json:"path"`
		Endpoint                     string `json:"endpoint"`
		APIKey                       string `json:"api_key"`
		ModelID                      string `json:"model_id"`
		ContextWindow                uint64 `json:"context_window"`
		ExplicitContextWindow        *bool  `json:"explicit_context_window"`
		SupportedEfforts             any    `json:"supported_efforts"`
		Concurrency                  uint64 `json:"concurrency"`
		ProbedSlots                  uint64 `json:"probed_slots"`
		Engine                       string `json:"engine"`
		ThinkingControl              string `json:"thinking_control"`
		NativeJSONSchema             string `json:"native_json_schema"`
		NativeJSONSchemaProbeVersion int    `json:"native_json_schema_probe_version"`
		ReasoningBudgetSupported     bool   `json:"reasoning_budget_supported"`
		StreamingLowSupported        bool   `json:"streaming_low_supported"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil || !validByokProtocol(doc.Protocol) {
		byokCredentialsCache.invalidate(path)
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK credentials are invalid."}
	}
	converted := false
	switch doc.Schema {
	case byokCredentialsSchema:
	case byokCredentialsV1Schema:
		converted = true
		doc.Schema = byokCredentialsSchema
		doc.BaseURL, doc.Path = splitByokV1UpstreamURL(doc.UpstreamURL)
		doc.Endpoint = byokProtocolEndpoints[doc.Protocol]
	default:
		byokCredentialsCache.invalidate(path)
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK credentials are invalid."}
	}
	baseURL, private, err := ValidateByokURL(doc.BaseURL)
	if err != nil {
		byokCredentialsCache.invalidate(path)
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK credentials are invalid."}
	}
	urlPath, err := validateByokURLPath(doc.Path, "Path")
	if err != nil {
		byokCredentialsCache.invalidate(path)
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK credentials are invalid."}
	}
	endpoint, err := validateByokURLPath(doc.Endpoint, "Endpoint")
	if err != nil {
		byokCredentialsCache.invalidate(path)
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK credentials are invalid."}
	}
	modelID := strings.TrimSpace(doc.ModelID)
	if !byokModelIDPattern.MatchString(modelID) {
		byokCredentialsCache.invalidate(path)
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Saved BYOK model ID is invalid."}
	}
	window := doc.ContextWindow
	// Legacy files did not record whether the owner chose the saved window.
	// Protect any positive value until a new save opts into automatic sizing.
	explicitWindow := window > 0
	if doc.ExplicitContextWindow != nil {
		explicitWindow = *doc.ExplicitContextWindow
	}
	if window == 0 || window > maxByokContextWindow {
		window = defaultByokContextWindow
	}
	concurrency := min(doc.Concurrency, maxByokConcurrency)
	probedSlots := min(doc.ProbedSlots, maxByokConcurrency)
	creds := &ByokCredentials{
		Schema:                       byokCredentialsSchema,
		Protocol:                     doc.Protocol,
		BaseURL:                      baseURL,
		Path:                         urlPath,
		Endpoint:                     endpoint,
		APIKey:                       doc.APIKey,
		ModelID:                      modelID,
		ContextWindow:                window,
		ExplicitContextWindow:        explicitWindow,
		SupportedEfforts:             byokEffortsForPolicy(doc.SupportedEfforts, policy),
		Concurrency:                  concurrency,
		ProbedSlots:                  probedSlots,
		Engine:                       policy.EngineName(doc.Engine),
		ThinkingControl:              policy.ThinkingControl(doc.ThinkingControl),
		NativeJSONSchema:             normalizePiNativeJSONSchema(doc.NativeJSONSchema),
		NativeJSONSchemaProbeVersion: max(0, doc.NativeJSONSchemaProbeVersion),
		KeySaved:                     doc.APIKey != "",
	}
	if private && creds.Protocol == "openai-chat" && creds.NativeJSONSchema == piNativeJSONSchemaSupportedStreaming && policy.View(creds.ThinkingControl, creds.SupportedEfforts, true).Thinking.Budget {
		creds.ReasoningBudgetSupported = doc.ReasoningBudgetSupported
		creds.StreamingLowSupported = doc.StreamingLowSupported || doc.ReasoningBudgetSupported
	}
	if converted {
		_ = SaveByokCredentials(stateDir, *creds)
		return creds, nil
	}
	if runtime.GOOS != "windows" && preReadErr == nil && preReadInfo.Mode().IsRegular() {
		if postReadInfo, postErr := os.Lstat(path); postErr == nil && postReadInfo.Mode().IsRegular() && sameStatInfo(preReadInfo, postReadInfo) {
			cached := *creds
			cached.SupportedEfforts = slices.Clone(creds.SupportedEfforts)
			byokCredentialsCache.setIfGen(path, postReadInfo, cachedByokCredentials{policy: policy, creds: cached}, cacheGen)
		}
	}
	return creds, nil
}

// SaveByokCredentials atomically persists BYOK credentials with owner-only
// permissions in <stateDir>/byok.json.
func SaveByokCredentials(stateDir string, creds ByokCredentials) error {
	if stateDir == "" {
		return &ModelSourceError{Code: CodeToolFailed, Message: "Model source state directory is not configured."}
	}
	creds.Schema = byokCredentialsSchema
	policy := kitpolicy.Current()
	creds.SupportedEfforts = byokEffortsForPolicy(creds.SupportedEfforts, policy)
	creds.Engine = policy.EngineName(creds.Engine)
	creds.KeySaved = creds.APIKey != ""
	path := filepath.Join(stateDir, byokCredentialsFileName)
	err := writePrivateJSON(path, creds)
	byokCredentialsCache.invalidate(path)
	if err != nil {
		return &ModelSourceError{Code: CodeToolFailed, Message: "Could not save BYOK credentials on this Computer."}
	}
	return nil
}

// ByokSummaryFrom returns redacted BYOK metadata safe to expose across RPC and UI boundaries.
func ByokSummaryFrom(creds *ByokCredentials) wire.ByokSummary {
	if creds == nil {
		return wire.ByokSummary{Configured: false, KeySaved: false}
	}
	window := creds.ContextWindow
	summary := wire.ByokSummary{
		Configured:    true,
		Protocol:      creds.Protocol,
		BaseURL:       creds.BaseURL,
		Path:          creds.Path,
		Endpoint:      creds.Endpoint,
		ModelID:       creds.ModelID,
		ContextWindow: &window,
		KeySaved:      creds.KeySaved,
	}
	if creds.Concurrency >= minByokConcurrency && creds.Concurrency <= maxByokConcurrency {
		c := creds.Concurrency
		summary.Concurrency = &c
	}
	return summary
}

// splitByokV1UpstreamURL separates a v1 upstream_url into an origin base_url
// and path prefix (defaulting empty path to /v1) so an upstream_url that
// already includes /v1 does not double into /v1/v1 on migration.
func splitByokV1UpstreamURL(raw string) (baseURL, urlPath string) {
	trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" ||
		parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return raw, "/v1"
	}
	baseURL = parsed.Scheme + "://" + parsed.Host
	p := strings.TrimRight(parsed.Path, "/")
	if p == "" {
		return baseURL, "/v1"
	}
	return baseURL, p
}
