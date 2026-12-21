package native

import (
	"encoding/json"
	"log/slog"
	"math"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
)

// piKVCacheStatusKey names the fire-and-forget extension status update carrying
// per-turn KV prefix telemetry from pi-mcp.mjs before message_end settles.
const piKVCacheStatusKey = "linger.kv_cache"

const piTurnKVCacheEvent = "pi.turn.kv_cache"

type piKVCacheMeta struct {
	TurnIndex           *int   `json:"turnIndex"`
	Provider            string `json:"provider"`
	Model               string `json:"model"`
	InputTokens         *int64 `json:"inputTokens"`
	CacheReadTokens     *int64 `json:"cacheReadTokens"`
	CacheWriteTokens    *int64 `json:"cacheWriteTokens"`
	OutputTokens        *int64 `json:"outputTokens"`
	DeferredToolsLoaded *bool  `json:"deferredToolsLoaded"`
}

type piTurnKVCacheObservation struct {
	operationID         string
	turnIndex           int
	requestIndex        int
	provider            string
	model               string
	engine              string
	inputTokens         int64
	cacheReadTokens     int64
	cacheWriteTokens    int64
	promptTokens        int64
	outputTokens        int64
	kvHitRatio          float64
	deferredToolsLoaded bool
}

func normalizePiLocalEngine(engine string) string {
	return kitpolicy.Current().Family(engine)
}

func piSaturatingAddInt64(a, b int64) int64 {
	if a <= 0 {
		return max(b, 0)
	}
	if b <= 0 {
		return a
	}
	if a > math.MaxInt64-b {
		return math.MaxInt64
	}
	return a + b
}

func piSplitProviderModel(rawProvider, rawModel, fallbackQualified string) (string, string) {
	provider := strings.TrimSpace(rawProvider)
	model := strings.TrimSpace(rawModel)
	if provider == "" && model != "" {
		if prefix, rest, ok := strings.Cut(model, "/"); ok && prefix != "" && rest != "" {
			provider, model = prefix, rest
		}
	} else if provider != "" && strings.HasPrefix(model, provider+"/") {
		model = strings.TrimPrefix(model, provider+"/")
	}
	if provider == "" && model == "" && strings.TrimSpace(fallbackQualified) != "" {
		return piSplitProviderModel("", fallbackQualified, "")
	}
	return provider, model
}

func piIsLocalModelsProvider(provider string) bool {
	return provider == "localmodels" ||
		provider == "localmodels-library" ||
		provider == "localmodels-llm" ||
		strings.HasPrefix(provider, "localmodels-lib-")
}

// IsByokPiProvider reports whether the daemon manages this Pi provider's BYOK metadata.
func IsByokPiProvider(provider string) bool {
	return provider == "localmodels-byok" || strings.HasPrefix(provider, "localmodels-byok-")
}

// A provider label or loopback address cannot establish an engine family.
func piClassifyEngine(provider, localEngine string) string {
	if family := normalizePiLocalEngine(localEngine); family != "" {
		return family
	}
	provider = strings.ToLower(strings.TrimSpace(provider))
	if piIsLocalModelsProvider(provider) {
		return "unknown"
	}
	if provider == "" {
		return "cloud"
	}
	return provider
}

func piKVCacheHitRatio(cacheRead, promptTokens int64) float64 {
	if promptTokens <= 0 || cacheRead <= 0 {
		return 0
	}
	if cacheRead >= promptTokens {
		return 1
	}
	return math.Round((float64(cacheRead)/float64(promptTokens))*1e6) / 1e6
}

func (t *piTurn) observeKVCache(payload string) {
	var meta piKVCacheMeta
	if json.Unmarshal([]byte(payload), &meta) != nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.pendingKVCache = &meta
}

// buildTurnKVCacheObservationLocked combines normalized assistant message usage
// with any preceding pi-mcp.mjs linger.kv_cache snapshot. Callers must hold
// t.mu and pass fallbackModel resolved before taking t.mu so p.mu -> t.mu lock
// ordering is preserved.
func (t *piTurn) buildTurnKVCacheObservationLocked(message piWireMessage, fallbackModel string) (piTurnKVCacheObservation, bool) {
	kvMeta := t.pendingKVCache
	t.pendingKVCache = nil
	currentTurnIndex := t.turnIndex
	if !t.sawTurnStart {
		t.turnIndex++
	}
	if message.Usage == nil && kvMeta == nil {
		return piTurnKVCacheObservation{}, false
	}
	var count TokenCount
	if message.Usage != nil {
		count = message.Usage.count()
		// Adopt pi-mcp.mjs timings.cache_n fallback when Pi's OpenAI parser
		// saw zero cacheRead/cacheWrite because cached_tokens was omitted.
		if count.CacheRead == 0 && count.CacheWrite == 0 && kvMeta != nil && kvMeta.CacheReadTokens != nil && *kvMeta.CacheReadTokens > 0 {
			count.CacheRead = *kvMeta.CacheReadTokens
			if kvMeta.InputTokens != nil {
				count.Input = max(*kvMeta.InputTokens, 0)
			}
			if kvMeta.CacheWriteTokens != nil {
				count.CacheWrite = max(*kvMeta.CacheWriteTokens, 0)
			}
		}
	} else {
		if kvMeta.InputTokens != nil {
			count.Input = max(*kvMeta.InputTokens, 0)
		}
		if kvMeta.OutputTokens != nil {
			count.Output = max(*kvMeta.OutputTokens, 0)
		}
		if kvMeta.CacheReadTokens != nil {
			count.CacheRead = max(*kvMeta.CacheReadTokens, 0)
		}
		if kvMeta.CacheWriteTokens != nil {
			count.CacheWrite = max(*kvMeta.CacheWriteTokens, 0)
		}
	}
	// Pi normalizes usage.input across OpenAI, Responses, and Anthropic by
	// subtracting cacheRead and cacheWrite from total prompt tokens, so full
	// prompt length is input + cacheRead + cacheWrite. Reject zeroed usage
	// (such as pre-response errors or aborted turns) so bogus 0% entries are
	// never emitted.
	promptTokens := piSaturatingAddInt64(piSaturatingAddInt64(count.Input, count.CacheRead), count.CacheWrite)
	if promptTokens <= 0 {
		return piTurnKVCacheObservation{}, false
	}
	kvHitRatio := piKVCacheHitRatio(count.CacheRead, promptTokens)

	turnIndex := currentTurnIndex
	if kvMeta != nil && kvMeta.TurnIndex != nil && *kvMeta.TurnIndex >= 0 {
		turnIndex = *kvMeta.TurnIndex
	}
	deferredLoaded := t.deferredToolsLoaded
	if kvMeta != nil && kvMeta.DeferredToolsLoaded != nil {
		deferredLoaded = *kvMeta.DeferredToolsLoaded
	}
	rawProvider, rawModel := message.Provider, message.Model
	if kvMeta != nil {
		if strings.TrimSpace(rawProvider) == "" {
			rawProvider = kvMeta.Provider
		}
		if strings.TrimSpace(rawModel) == "" {
			rawModel = kvMeta.Model
		}
	}
	provider, model := piSplitProviderModel(rawProvider, rawModel, fallbackModel)

	requestIndex := t.kvRequestIndex
	t.kvRequestIndex++
	engine := piClassifyEngine(provider, t.localEngine)
	return piTurnKVCacheObservation{
		operationID:         t.operationID,
		turnIndex:           turnIndex,
		requestIndex:        requestIndex,
		provider:            provider,
		model:               model,
		engine:              engine,
		inputTokens:         count.Input,
		cacheReadTokens:     count.CacheRead,
		cacheWriteTokens:    count.CacheWrite,
		promptTokens:        promptTokens,
		outputTokens:        count.Output,
		kvHitRatio:          kvHitRatio,
		deferredToolsLoaded: deferredLoaded,
	}, true
}

func (t *piTurn) logTurnKVCache(obs piTurnKVCacheObservation) {
	logger := t.logger
	if logger == nil {
		logger = slog.Default()
	}
	logger.Info(piTurnKVCacheEvent,
		"operation_id", obs.operationID,
		"turn_index", obs.turnIndex,
		"request_index", obs.requestIndex,
		"provider", obs.provider,
		"model", obs.model,
		"engine", obs.engine,
		"input_tokens", obs.inputTokens,
		"cache_read_tokens", obs.cacheReadTokens,
		"cache_write_tokens", obs.cacheWriteTokens,
		"prompt_tokens", obs.promptTokens,
		"output_tokens", obs.outputTokens,
		"kv_hit_ratio", obs.kvHitRatio,
		"deferred_tools_loaded", obs.deferredToolsLoaded,
	)
}
