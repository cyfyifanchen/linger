package localmodels

import (
	"encoding/json"
	"math"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// The presentation metadata enums localmodels emits on library-status/v1
// rows. A value outside these sets is dropped rather than forwarded, so a
// newer catalog never fails the snapshot downstream.
var (
	quantMethods    = []string{"gsq_rco", "unsloth_dynamic", "qat", "mlx", "standard"}
	quantFidelities = []string{"near_lossless", "high_fidelity_compact", "balanced", "compact", "ultra_compact"}
	offloadModes    = []string{"gpu_resident", "hybrid_gpu_ram", "unified", "cpu"}
	groupIDPattern  = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]*$`)
)

// maxRecommendationReasons bounds the reasons kept per row, matching the wire maxItems.
const maxRecommendationReasons = 16

// applyCatalogMeta copies the optional presentation metadata of one decoded
// library row onto model, keeping only values the wire contract accepts.
func applyCatalogMeta(model *wire.LocalModel, entry libraryModel, catalog kitpolicy.Catalog) {
	model.FitsNow = rawBool(entry.FitsNow)
	model.BestForHost = rawBool(entry.BestForHost)
	model.BestForTier = rawBool(entry.BestForTier)
	if id := rawString(entry.GroupID); len(id) <= 120 && groupIDPattern.MatchString(id) {
		model.GroupID = id
	}
	model.DisplayName = clip(rawString(entry.DisplayName), 120)
	if rank, ok := rawInteger(entry.SuitabilityRank); ok && rank >= 1 && rank <= maxWireInteger {
		value := uint64(rank)
		model.SuitabilityRank = &value
	}
	model.QuantMethod = rawEnum(entry.QuantMethod, quantMethods)
	if bits, ok := rawNumber(entry.BitsPerWeight); ok && bits > 0 && bits <= 32 {
		model.BitsPerWeight = &bits
	}
	model.QuantFidelity = rawEnum(entry.QuantFidelity, quantFidelities)
	model.EngineDisplayName = catalog.DisplayName(rawString(entry.EngineDisplayName))
	model.OffloadMode = rawEnum(entry.OffloadMode, offloadModes)
	model.RecommendationReasons = rawReasons(entry.RecommendationReasons, catalog.RecommendationReasons)
	model.BaselineComparison = rawBaselineComparison(entry.BaselineComparison)
	if score, ok := rawInteger(entry.QualityScore); ok && score >= 0 && score <= 100 {
		value := uint64(score)
		model.QualityScore = &value
	}
	if speed, ok := rawNumber(entry.EstimatedTokensPerSecond); ok && speed > 0 {
		model.EstimatedTokensPerSecond = &speed
	}
}

func rawBool(raw json.RawMessage) *bool {
	var value bool
	if len(raw) == 0 || json.Unmarshal(raw, &value) != nil {
		return nil
	}
	return &value
}

func rawString(raw json.RawMessage) string {
	var value string
	if len(raw) == 0 || json.Unmarshal(raw, &value) != nil {
		return ""
	}
	return strings.TrimSpace(value)
}

func rawEnum(raw json.RawMessage, allowed []string) string {
	if value := rawString(raw); slices.Contains(allowed, value) {
		return value
	}
	return ""
}

// rawNumber decodes a finite JSON number; null and other types report false.
func rawNumber(raw json.RawMessage) (float64, bool) {
	var value *float64
	if len(raw) == 0 || json.Unmarshal(raw, &value) != nil || value == nil {
		return 0, false
	}
	if math.IsNaN(*value) || math.IsInf(*value, 0) {
		return 0, false
	}
	return *value, true
}

// rawInteger decodes a JSON number that holds a whole value in the wire's safe range.
func rawInteger(raw json.RawMessage) (int64, bool) {
	value, ok := rawNumber(raw)
	if !ok || value != math.Trunc(value) || math.Abs(value) > maxWireInteger {
		return 0, false
	}
	return int64(value), true
}

func rawReasons(raw json.RawMessage, recommendationReasons []string) []string {
	var values []json.RawMessage
	if len(raw) == 0 || json.Unmarshal(raw, &values) != nil {
		return nil
	}
	reasons := make([]string, 0, min(len(values), maxRecommendationReasons))
	for _, value := range values {
		if reason := rawEnum(value, recommendationReasons); reason != "" && !slices.Contains(reasons, reason) {
			reasons = append(reasons, reason)
			if len(reasons) == maxRecommendationReasons {
				break
			}
		}
	}
	if len(reasons) == 0 {
		return nil
	}
	return reasons
}

func rawBaselineComparison(raw json.RawMessage) *wire.LocalModelBaselineComparison {
	var fields struct {
		ReferenceQuant     json.RawMessage `json:"reference_quant"`
		DownloadSavedBytes json.RawMessage `json:"download_saved_bytes"`
		MemorySavedBytes   json.RawMessage `json:"memory_saved_bytes"`
		ContextDeltaTokens json.RawMessage `json:"context_delta_tokens"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &fields) != nil {
		return nil
	}
	reference := rawString(fields.ReferenceQuant)
	download, downloadOK := rawInteger(fields.DownloadSavedBytes)
	memory, memoryOK := rawInteger(fields.MemorySavedBytes)
	contextDelta, contextOK := rawInteger(fields.ContextDeltaTokens)
	if reference == "" || utf8.RuneCountInString(reference) > 64 || !downloadOK || download < 0 || !memoryOK || memory < 0 || !contextOK {
		return nil
	}
	return &wire.LocalModelBaselineComparison{
		ReferenceQuant:     reference,
		DownloadSavedBytes: uint64(download),
		MemorySavedBytes:   uint64(memory),
		ContextDeltaTokens: contextDelta,
	}
}
