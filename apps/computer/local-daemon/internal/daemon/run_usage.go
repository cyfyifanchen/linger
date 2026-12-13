package daemon

import (
	"encoding/json"
	"regexp"
	"sort"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	// serviceFeatureAntigravityUsageProvider in runner.welcome's service_features
	// says the Agent Service accepts "antigravity" as a RunUsage item provider.
	serviceFeatureAntigravityUsageProvider = "antigravity_usage_provider"
	// serviceFeaturePiUsageProvider says the Agent Service accepts "pi" as a
	// RunUsage item provider. Older services reject unknown providers and close
	// the connection, so Daemon downgrades to "unknown" when absent.
	serviceFeaturePiUsageProvider = "pi_usage_provider"
	// serviceFeatureModelInvokeUsageDetails says the Agent Service accepts
	// optional cache_write_input_tokens, input_includes_cached, and
	// reasoning_tokens on ModelInvoked.usage.
	serviceFeatureModelInvokeUsageDetails = "model_invoke_usage_details"
	// serviceFeatureSessionCompactUsage says the Agent Service accepts optional
	// model, usage, and usage_entries on SessionCompacted.
	serviceFeatureSessionCompactUsage = "session_compact_usage"
)

type usageProviderFeatures struct {
	antigravity bool
	pi          bool
}

// canonicalUsageProviderFeatures records native provider identifiers into the
// local ledger so replay can either deliver them or downgrade them per welcome.
var canonicalUsageProviderFeatures = usageProviderFeatures{
	antigravity: true,
	pi:          true,
}

func (d *Daemon) usageProviderFeatures() usageProviderFeatures {
	return usageProviderFeatures{
		antigravity: d.antigravityUsageProvider.Load(),
		pi:          d.piUsageProvider.Load(),
	}
}

// Matches the TeamHub model pattern; it also rejects placeholders such as "<synthetic>".
var reportedModelPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$`)

func reportedTokenCounts(usage native.TokenCount, reasoning bool) map[string]any {
	value := map[string]any{"input": usage.Input, "cache_read": usage.CacheRead, "cache_write": usage.CacheWrite, "output": usage.Output}
	if reasoning && usage.Reasoning > 0 && usage.Reasoning <= usage.Output {
		value["reasoning"] = usage.Reasoning
	}
	return value
}

func wireRunTokenCounts(usage native.TokenCount) *wire.RunTokenCounts {
	out := uint64(max(usage.Output, 0))
	counts := &wire.RunTokenCounts{
		Input:      uint64(max(usage.Input, 0)),
		CacheRead:  uint64(max(usage.CacheRead, 0)),
		CacheWrite: uint64(max(usage.CacheWrite, 0)),
		Output:     out,
	}
	if usage.Reasoning > 0 && usage.Reasoning <= usage.Output {
		reasoning := uint64(usage.Reasoning)
		counts.Reasoning = &reasoning
	}
	return counts
}

const sessionCompactMaxUsageEntries = 32

func wireSessionCompactedUsageEntries(usageByModel map[string]native.TokenCount) []wire.SessionCompactedUsageEntry {
	if len(usageByModel) == 0 {
		return nil
	}
	models := make([]string, 0, len(usageByModel))
	for model, counts := range usageByModel {
		if !reportedModelPattern.MatchString(model) {
			continue
		}
		if max(counts.Input, 0) == 0 && max(counts.CacheRead, 0) == 0 && max(counts.CacheWrite, 0) == 0 && max(counts.Output, 0) == 0 {
			continue
		}
		models = append(models, model)
	}
	if len(models) == 0 {
		return nil
	}
	sort.Strings(models)
	if len(models) > sessionCompactMaxUsageEntries {
		models = models[:sessionCompactMaxUsageEntries]
	}
	entries := make([]wire.SessionCompactedUsageEntry, 0, len(models))
	for _, model := range models {
		counts := wireRunTokenCounts(usageByModel[model])
		entries = append(entries, wire.SessionCompactedUsageEntry{
			Model:      model,
			Input:      counts.Input,
			CacheRead:  counts.CacheRead,
			CacheWrite: counts.CacheWrite,
			Output:     counts.Output,
			Reasoning:  counts.Reasoning,
		})
	}
	return entries
}

func reportedRunUsage(spec provider.OperationSpec, result provider.Result, features usageProviderFeatures) []map[string]any {
	if spec.OperationKind != "run.start" {
		return nil
	}
	providerName := "unknown"
	switch spec.Provider {
	case "codex":
		providerName = "openai"
	case "claude":
		providerName = "anthropic"
	case "antigravity":
		if features.antigravity {
			providerName = "antigravity"
		}
	case "pi":
		if features.pi {
			providerName = "pi"
		}
	}
	includeReasoning := spec.Provider == "codex" || spec.Provider == "antigravity" || spec.Provider == "pi" || spec.Provider == "claude" || spec.Provider == "acp"
	models := make([]string, 0, len(result.Usage))
	for model := range result.Usage {
		models = append(models, model)
	}
	sort.Strings(models)
	usage := make([]map[string]any, 0, len(models))
	for _, model := range models {
		counts := result.Usage[model]
		if !reportedModelPattern.MatchString(model) || counts.Input == 0 && counts.CacheRead == 0 && counts.CacheWrite == 0 && counts.Output == 0 {
			continue
		}
		value := reportedTokenCounts(counts, includeReasoning)
		value["model"], value["provider"] = model, providerName
		if last, ok := result.LastUsage[model]; ok {
			value["last"] = reportedTokenCounts(last, includeReasoning)
		}
		if result.CompactionCount != nil {
			count := int64(0)
			if len(usage) == 0 {
				count = *result.CompactionCount
			}
			value["compaction_count"] = count
		}
		usage = append(usage, value)
	}
	if len(usage) == 0 {
		return nil
	}
	return usage
}

func terminalWithUsage(payload map[string]any, spec provider.OperationSpec, result provider.Result, features usageProviderFeatures) json.RawMessage {
	if usage := reportedRunUsage(spec, result, features); len(usage) > 0 {
		payload["usage"] = usage
	}
	if spec.OperationKind == "run.start" && spec.PrepareNativeResume != nil {
		payload["prepare_native_resume"] = spec.PrepareNativeResume
	}
	if spec.OperationKind == "run.start" && result.NativeResume != nil {
		payload["native_resume"] = result.NativeResume
	}
	return mustJSON(payload)
}

// downgradeUnsupportedUsageProviders rewrites newly added provider names
// ("antigravity", "pi") to "unknown" inside retained terminal usage arrays when
// replaying to an Agent Service whose welcome omitted the corresponding
// service_features flag.
func downgradeUnsupportedUsageProviders(event protocol.Event, features usageProviderFeatures) protocol.Event {
	var targetProvider string
	switch event.RuntimeType {
	case "antigravity":
		if !features.antigravity {
			targetProvider = "antigravity"
		}
	case "pi":
		if !features.pi {
			targetProvider = "pi"
		}
	}
	if targetProvider == "" || len(event.Payload) == 0 {
		return event
	}
	switch event.Type {
	case protocol.EventOperationCompleted, protocol.EventOperationFailed, protocol.EventOperationCancelled:
	default:
		return event
	}
	var top map[string]json.RawMessage
	if json.Unmarshal(event.Payload, &top) != nil {
		return event
	}
	changed := false
	if rawUsage, ok := top["usage"]; ok {
		if rewritten, ok := downgradeUsageProviderArray(rawUsage, targetProvider); ok {
			top["usage"] = rewritten
			changed = true
		}
	}
	if event.Type == protocol.EventOperationCompleted {
		if rawResult, ok := top["result"]; ok {
			var nested map[string]json.RawMessage
			if json.Unmarshal(rawResult, &nested) == nil {
				if rawUsage, ok := nested["usage"]; ok {
					if rewritten, ok := downgradeUsageProviderArray(rawUsage, targetProvider); ok {
						nested["usage"] = rewritten
						if encodedResult, err := json.Marshal(nested); err == nil {
							top["result"] = encodedResult
							changed = true
						}
					}
				}
			}
		}
	}
	if !changed {
		return event
	}
	encoded, err := json.Marshal(top)
	if err != nil {
		return event
	}
	event.Payload = encoded
	return event
}

func downgradeUsageProviderArray(raw json.RawMessage, targetProvider string) (json.RawMessage, bool) {
	var items []map[string]json.RawMessage
	if json.Unmarshal(raw, &items) != nil {
		return nil, false
	}
	changed := false
	for i := range items {
		rawProvider, ok := items[i]["provider"]
		if !ok {
			continue
		}
		var providerName string
		if json.Unmarshal(rawProvider, &providerName) == nil && providerName == targetProvider {
			items[i]["provider"] = json.RawMessage(`"unknown"`)
			changed = true
		}
	}
	if !changed {
		return nil, false
	}
	encoded, err := json.Marshal(items)
	if err != nil {
		return nil, false
	}
	return encoded, true
}
