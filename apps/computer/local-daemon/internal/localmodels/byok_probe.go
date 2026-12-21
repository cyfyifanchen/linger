package localmodels

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	maxByokListedModels  = 1000
	byokModelListTimeout = 5 * time.Second
)

// ProbeByokUpstream looks up the model's context window and reasoning efforts,
// sends one small request in the endpoint's wire format, and probes
// endpoint capabilities (server metadata and openai-chat json_schema enforcement) for
// persisted BYOK credentials.
func ProbeByokUpstream(ctx context.Context, client *http.Client, endpoint ByokEndpoint) (ByokCredentials, error) {
	return probeByokUpstream(ctx, client, endpoint, true)
}

func probeByokUpstream(ctx context.Context, client *http.Client, endpoint ByokEndpoint, probeCapabilities bool) (ByokCredentials, error) {
	if !validByokProtocol(endpoint.Protocol) {
		return ByokCredentials{}, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Wire format is invalid."}
	}
	if !kitpolicy.Available() {
		return ByokCredentials{}, &ModelSourceError{Code: CodeToolFailed, Message: "The inference Kit is unavailable."}
	}
	window := endpoint.ContextWindow
	if window == 0 {
		window = defaultByokContextWindow
	}
	effort := byokRequestEffort(endpoint.SupportedEfforts)
	// Reserve at least half of the remaining budget for the connection check.
	listBudget := byokModelListTimeout
	if deadline, ok := ctx.Deadline(); ok {
		listBudget = min(listBudget, time.Until(deadline)/2)
	}
	if listBudget > 250*time.Millisecond {
		listCtx, cancel := context.WithTimeout(ctx, listBudget)
		listed, err := fetchByokListedModels(listCtx, client, endpoint)
		cancel()
		if err == nil {
			foundWindow, foundEfforts, connectionEffort := byokListedModelMetadata(listed, endpoint.ModelID)
			if !endpoint.ExplicitContextWindow && foundWindow > 0 {
				window = foundWindow
			}
			if len(foundEfforts) > 0 {
				endpoint.SupportedEfforts = foundEfforts
				effort = connectionEffort
			}
		}
	}

	if err := checkByokConnection(ctx, client, endpoint, effort); err != nil {
		return ByokCredentials{}, err
	}

	var found byokMetadata
	var nativeJSONSchema string
	var schemaVersion int
	var streaming byokStreamingSupport
	if probeCapabilities {
		found = discoverByokMetadata(ctx, client, endpoint, nil)
		if endpoint.Protocol == "openai-chat" {
			nativeJSONSchema, schemaVersion, streaming = probeByokSchemaWithStatus(ctx, client, endpoint, found.thinkingControl, found.schema)
		}
	}

	return ByokCredentials{
		Schema:                       byokCredentialsSchema,
		Protocol:                     endpoint.Protocol,
		BaseURL:                      endpoint.BaseURL,
		Path:                         endpoint.Path,
		Endpoint:                     endpoint.Endpoint,
		APIKey:                       endpoint.APIKey,
		ModelID:                      endpoint.ModelID,
		ContextWindow:                window,
		ExplicitContextWindow:        endpoint.ExplicitContextWindow,
		SupportedEfforts:             endpoint.SupportedEfforts,
		Concurrency:                  endpoint.Concurrency,
		ProbedSlots:                  found.slots,
		Engine:                       found.engine,
		ThinkingControl:              found.thinkingControl,
		NativeJSONSchema:             nativeJSONSchema,
		NativeJSONSchemaProbeVersion: schemaVersion,
		ReasoningBudgetSupported:     streaming.budget,
		StreamingLowSupported:        streaming.low,
		KeySaved:                     endpoint.APIKey != "",
	}, nil
}

func checkByokConnection(ctx context.Context, client *http.Client, endpoint ByokEndpoint, effort string) error {
	body := map[string]any{"model": endpoint.ModelID}
	switch endpoint.Protocol {
	case "openai-responses":
		body["input"] = "Reply with OK."
		body["stream"] = false
		if effort != "" {
			body["reasoning"] = map[string]string{"effort": effort}
		}
	case "openai-chat":
		// Output token limits are optional on Chat Completions; newer OpenAI
		// models reject max_tokens while older compatible gateways reject
		// max_completion_tokens, so omit both on the minimal probe.
		body["messages"] = []map[string]string{{"role": "user", "content": "Reply with OK."}}
		body["stream"] = false
		if effort != "" {
			body[kitpolicy.Current().EffortField] = effort
		}
	case "anthropic":
		// Anthropic Messages requires max_tokens on every request.
		body["messages"] = []map[string]string{{"role": "user", "content": "Reply with OK."}}
		body["max_tokens"] = 16
	}

	reqURL := endpoint.RequestURL()
	doc, err := callByokJSON(ctx, client, http.MethodPost, reqURL, endpoint.Protocol, endpoint.APIKey, endpoint.Private, body)
	if err != nil {
		return err
	}
	replyField := byokProtocolReplyFields[endpoint.Protocol]
	if _, ok := doc[replyField].([]any); !ok {
		return &ModelSourceError{
			Code:    "BYOK_UPSTREAM_REJECTED",
			Message: sanitizeModelSourceMessage(fmt.Sprintf("%s answered in an unexpected format.", reqURL), "The BYOK endpoint answered in an unexpected format.", endpoint.APIKey),
		}
	}
	return nil
}

type byokListedModel struct {
	Item             wire.ByokModelListModelsItem
	SupportedEfforts []string
	ConnectionEffort string
}

// ListByokModels queries the endpoint's /models address and returns the sorted
// model list.
func ListByokModels(ctx context.Context, client *http.Client, endpoint ByokEndpoint) (wire.ByokModelList, error) {
	listed, err := fetchByokListedModels(ctx, client, endpoint)
	if err != nil {
		return wire.ByokModelList{}, err
	}
	sort.Slice(listed, func(i, j int) bool { return listed[i].Item.ID < listed[j].Item.ID })
	rows := make([]wire.ByokModelListModelsItem, min(len(listed), maxByokListedModels))
	for i := range rows {
		rows[i] = listed[i].Item
	}
	return wire.ByokModelList{URL: endpoint.ModelsURL(), Models: rows}, nil
}

func fetchByokListedModels(ctx context.Context, client *http.Client, endpoint ByokEndpoint) ([]byokListedModel, error) {
	targetURL := endpoint.ModelsURL()
	doc, err := callByokJSON(ctx, client, http.MethodGet, targetURL, endpoint.Protocol, endpoint.APIKey, endpoint.Private, nil)
	if err != nil {
		return nil, err
	}
	rows, err := extractListedModels(ctx, doc)
	if err != nil {
		return nil, &ModelSourceError{Code: CodeToolFailed, Message: "The inference Kit could not read the model list."}
	}
	if len(rows) == 0 {
		return nil, &ModelSourceError{
			Code:    "BYOK_UPSTREAM_REJECTED",
			Message: sanitizeModelSourceMessage(fmt.Sprintf("%s listed no models.", targetURL), "The BYOK endpoint listed no models.", endpoint.APIKey),
		}
	}
	return rows, nil
}

func extractListedModels(ctx context.Context, doc map[string]any) ([]byokListedModel, error) {
	var rows []byokListedModel
	if err := kitpolicy.Inspect(ctx, map[string]any{"op": "models", "doc": doc, "limit": maxByokContextWindow}, nil, &rows); err != nil {
		return nil, err
	}
	return rows, nil
}

func sanitizeByokEfforts(raw any) []string {
	return byokEffortsForPolicy(raw, kitpolicy.Current())
}

func byokEffortsForPolicy(raw any, policy *kitpolicy.Policy) []string {
	var efforts []string
	add := func(value string) {
		effort := CanonicalReasoningEffort(value)
		if (effort == "none" || slices.Contains(policy.Levels, effort)) && !slices.Contains(efforts, effort) {
			efforts = append(efforts, effort)
		}
	}
	switch values := raw.(type) {
	case []any:
		for _, value := range values {
			if level, ok := value.(map[string]any); ok {
				value = level["effort"]
			}
			if s, ok := value.(string); ok {
				add(s)
			}
		}
	case []string:
		for _, value := range values {
			add(value)
		}
	}
	return efforts
}

func byokListedModelMetadata(rows []byokListedModel, target string) (window uint64, efforts []string, connectionEffort string) {
	// Provider prefixes are part of the model ID. Only a unique full ID can
	// stand in for a case-sensitive match.
	match := slices.IndexFunc(rows, func(row byokListedModel) bool { return row.Item.ID == target })
	if match < 0 {
		for i, row := range rows {
			if !strings.EqualFold(row.Item.ID, target) {
				continue
			}
			if match >= 0 {
				return 0, nil, ""
			}
			match = i
		}
	}
	if match < 0 {
		return 0, nil, ""
	}
	row := rows[match]
	if row.Item.ContextWindow != nil {
		window = *row.Item.ContextWindow
	}
	return window, row.SupportedEfforts, row.ConnectionEffort
}

// CanonicalReasoningEffort normalizes a reasoning effort name to lowercase and
// maps the legacy "off" alias to "none".
func CanonicalReasoningEffort(raw string) string {
	normalized := strings.ToLower(strings.TrimSpace(raw))
	if normalized == "off" {
		return "none"
	}
	return normalized
}
