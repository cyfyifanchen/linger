package localmodels

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"maps"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

var runtimeInstanceID = regexp.MustCompile("^[0-9a-f]{32}$")
var runtimeProbeKey = regexp.MustCompile("^[0-9a-f]{64}$")

// A runtime observation belongs to the same loaded status row as its Pi selector.
type runtimeObservation struct {
	modelID, instanceID, piModel, baseURL          string
	revision                                       string
	concurrency                                    uint64
	engineFamily, probeKey, progress               string
	jsonSchema, streamingJSONSchema                bool
	cacheDisabled, roomWarmupDisabled, countTokens bool
	warmup                                         *PrefixWarmupPlan
}

// ModelRuntime describes one managed load, independent of the deployment host.
type ModelRuntime struct {
	Schema     string `json:"schema"`
	ModelID    string `json:"model_id"`
	InstanceID string `json:"instance_id"`
	Revision   string `json:"revision"`
	State      string `json:"state"`
	Resources  struct {
		Window            uint64  `json:"effective_context_window"`
		Concurrency       *uint64 `json:"effective_concurrency,omitempty"`
		RequestedWindow   uint64  `json:"requested_context_window,omitempty"`
		DegradationReason string  `json:"degradation_reason,omitempty"`
		Degraded          *bool   `json:"degraded"`
	} `json:"resources"`
	Inference struct {
		Protocol      string          `json:"protocol"`
		JSONSchema    string          `json:"json_schema"`
		Vision        *bool           `json:"vision"`
		Efforts       []string        `json:"reasoning_efforts"`
		DefaultEffort string          `json:"default_effort,omitempty"`
		Adapter       json.RawMessage `json:"pi_adapter,omitempty"`
		CountTokens   bool            `json:"count_tokens,omitempty"`
	} `json:"inference"`
	Optimizations struct {
		RoomWarmup        *bool           `json:"room_warmup"`
		ConversationCache *bool           `json:"conversation_cache"`
		PrefixWarmup      *bool           `json:"prefix_warmup"`
		PrefillProgress   *bool           `json:"prefill_progress"`
		PrefixPlan        json.RawMessage `json:"prefix_plan,omitempty"`
		Progress          json.RawMessage `json:"progress,omitempty"`
	} `json:"optimizations"`
}

var runtimeRevision = regexp.MustCompile("^[0-9a-f]{16}$")

func decodeModelRuntime(raw json.RawMessage) (ModelRuntime, bool) {
	var r ModelRuntime
	if len(raw) == 0 || len(raw) > 16<<10 || json.Unmarshal(raw, &r) != nil ||
		r.Schema != "localmodels.model-runtime/v1" || r.State != "loaded" || !ValidModelID(r.ModelID) ||
		!runtimeInstanceID.MatchString(r.InstanceID) || !runtimeRevision.MatchString(r.Revision) {
		return ModelRuntime{}, false
	}
	limits, api, opts := r.Resources, r.Inference, r.Optimizations
	if limits.Window < 1 || limits.Window > maxWireInteger || limits.Degraded == nil ||
		(limits.Concurrency != nil && (*limits.Concurrency == 0 || *limits.Concurrency > maxLocalModelConcurrency)) ||
		opts.PrefixWarmup == nil || opts.RoomWarmup == nil || opts.ConversationCache == nil || opts.PrefillProgress == nil ||
		piAPIForProtocol(api.Protocol) == "" || api.Vision == nil || api.Efforts == nil {
		return ModelRuntime{}, false
	}
	switch api.JSONSchema {
	case piNativeJSONSchemaSupportedStreaming, piNativeJSONSchemaSupportedBuffered, piNativeJSONSchemaUnsupported:
		return r, true
	default:
		return ModelRuntime{}, false
	}
}

func (spec *DirectPiModelSpec) applyRuntimeFacts(policy *kitpolicy.Policy, r ModelRuntime) {
	api, opts := r.Inference, r.Optimizations
	spec.ContextTokens, spec.Vision = r.Resources.Window, *api.Vision
	o := &spec.runtime
	o.revision = r.Revision
	o.countTokens = api.CountTokens
	if len(api.Adapter) != 0 {
		spec.Adapter = policy.Decode(api.Adapter, normalizedLocalEfforts(api.Efforts))
		spec.DefaultEffort = api.DefaultEffort
		o.warmup, o.progress = nil, ""
	}
	if len(opts.PrefixPlan) != 0 {
		o.warmup = decodeWarmup(opts.PrefixPlan)
	}
	if len(opts.Progress) != 0 {
		o.progress = decodeProgress(opts.Progress)
	}
	if r.Resources.Concurrency != nil {
		o.concurrency = *r.Resources.Concurrency
	}
	o.jsonSchema = api.JSONSchema != piNativeJSONSchemaUnsupported
	o.streamingJSONSchema = api.JSONSchema == piNativeJSONSchemaSupportedStreaming
	o.cacheDisabled, o.roomWarmupDisabled = !*opts.ConversationCache, !*opts.RoomWarmup
	if !*opts.PrefixWarmup {
		o.warmup = nil
	}
	if !*opts.PrefillProgress {
		o.progress = ""
	}
}

func (o runtimeObservation) matches(row wire.LocalModel) bool {
	return o.instanceID != "" && row.State == "loaded" && row.Endpoint != nil &&
		sameLocalPiModel(o.piModel, row.PiModel) && sameEndpointRoot(o.baseURL, row.Endpoint.BaseURL)
}

func kitFamily(raw string) string {
	return kitpolicy.Current().Family(raw)
}

func (spec *DirectPiModelSpec) applyServingRuntime(policy *kitpolicy.Policy, row *wire.LocalModel, id string, raw, projection json.RawMessage) {
	if !runtimeInstanceID.MatchString(id) || row.Endpoint == nil ||
		!sameLocalPiModel(spec.PiModel, row.PiModel) || !sameEndpointRoot(spec.BaseURL, row.Endpoint.BaseURL) {
		return
	}
	if _, ok := parseLoopbackHTTPURL(spec.BaseURL, true); !ok {
		return
	}
	var doc struct {
		Schema       string          `json:"schema"`
		EngineFamily json.RawMessage `json:"engine_family"`
		ProbeKey     json.RawMessage `json:"probe_key"`
		JSONSchema   json.RawMessage `json:"json_schema"`
		Streaming    json.RawMessage `json:"streaming_json_schema"`
		PiAdapter    json.RawMessage `json:"pi_adapter"`
		Progress     json.RawMessage `json:"prefill_progress"`
		Warmup       json.RawMessage `json:"warmup"`
	}
	r, valid := decodeModelRuntime(projection)
	valid = valid && r.ModelID == row.ID && r.InstanceID == id && piAPIForProtocol(r.Inference.Protocol) == spec.API && slices.Equal(r.Inference.Efforts, spec.Efforts)
	private := json.Unmarshal(raw, &doc) == nil && doc.Schema == "localmodels.serving/v1"
	if !valid && !private {
		return
	}
	spec.libraryID = row.ID
	spec.runtime = runtimeObservation{modelID: row.ID, instanceID: id, piModel: spec.PiModel, baseURL: spec.BaseURL}
	if private {
		// Local lifecycle and telemetry are independent of the inference contract.
		spec.runtime.engineFamily = policy.Family(rawString(doc.EngineFamily))
		if key := rawString(doc.ProbeKey); runtimeProbeKey.MatchString(key) {
			spec.runtime.probeKey = key
		}
	}
	// Older Kits publish the adapter and plans only in the private row.
	if private && (!valid || len(r.Inference.Adapter) == 0) {
		spec.runtime.jsonSchema = string(doc.JSONSchema) == "true"
		spec.runtime.streamingJSONSchema = spec.runtime.jsonSchema && string(doc.Streaming) == "true"
		spec.runtime.warmup = decodeWarmup(doc.Warmup)
		spec.runtime.progress = decodeProgress(doc.Progress)
		spec.Adapter = policy.Decode(doc.PiAdapter, normalizedLocalEfforts(spec.Efforts))
	}
	if valid {
		if r.Resources.Concurrency != nil {
			row.Concurrency = r.Resources.Concurrency
		}
		if row.EffectivePosture != nil {
			row.EffectivePosture.ContextTokens = r.Resources.Window
		}
		spec.applyRuntimeFacts(policy, r)
	}
}

var (
	progressHeader = regexp.MustCompile(`(?i)^x-[a-z0-9-]{1,40}-progress$`)
	progressEvent  = regexp.MustCompile(`^[a-z][a-z0-9_]{0,40}_progress$`)
	warmupHeader   = regexp.MustCompile(`(?i)^x-[a-z0-9-]{1,40}-(params|warmup)$`)
	warmupField    = regexp.MustCompile(`^[a-z][a-z0-9_]{0,40}_(pin|warmup|cache_control)$`)
	warmupLiteral  = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)
	optionName     = regexp.MustCompile(`^[a-z][a-z0-9_]{0,40}$`)
)

// Only a bounded, opt-in progress toggle can cross into a foreground Pi process.
func decodeProgress(raw json.RawMessage) string {
	var p struct {
		Header string `json:"header"`
		Value  string `json:"value"`
		Event  string `json:"event"`
	}
	if len(raw) > 512 || json.Unmarshal(raw, &p) != nil || !progressHeader.MatchString(p.Header) ||
		(p.Value != "1" && p.Value != "true") || !progressEvent.MatchString(p.Event) {
		return ""
	}
	encoded, _ := json.Marshal(p)
	return string(encoded)
}

// PrefixWarmupPlan runs the first step immediately and the rest under idle leases.
type PrefixWarmupPlan struct {
	Schema string             `json:"schema"`
	Steps  []PrefixWarmupStep `json:"steps"`
}

// PrefixWarmupStep contains only additive request options for a single effort.
type PrefixWarmupStep struct {
	Effort   string                 `json:"effort"`
	Priority string                 `json:"priority"`
	Request  native.PiWarmupRequest `json:"request"`
}

// Bind substitutes host-owned values in JSON strings without changing the shared plan.
func (step PrefixWarmupStep) Bind(id, anchor string) native.PiWarmupRequest {
	out := step.Request
	out.ExtraBody = maps.Clone(out.ExtraBody)
	for key, options := range out.ExtraBody {
		values := maps.Clone(options)
		for name, value := range values {
			if text, ok := value.(string); ok {
				if text == "${prefix_anchor}" {
					values[name] = anchor
				} else if suffix, found := strings.CutPrefix(text, "${prefix_id}"); found {
					values[name] = id + suffix
				}
			}
		}
		out.ExtraBody[key] = values
	}
	return out
}

func validWarmupRequest(r native.PiWarmupRequest, effort string, room bool) bool {
	if r.Headers == nil || len(r.Headers) > 1 || len(r.ExtraBody) != 1 {
		return false
	}
	for k, v := range r.Headers {
		if !warmupHeader.MatchString(k) || (v != "true" && v != "1") {
			return false
		}
	}
	for key, opts := range r.ExtraBody {
		if !warmupField.MatchString(key) || len(opts) == 0 || len(opts) > 8 {
			return false
		}
		hasID, hasAnchor := false, false
		for name, value := range opts {
			if !optionName.MatchString(name) || name == "constructor" || name == "prototype" {
				return false
			}
			switch v := value.(type) {
			case string:
				switch v {
				case "${prefix_id}":
					hasID = true
				case "${prefix_id}-" + effort:
					if effort == "" {
						return false
					}
					hasID = true
				case "${prefix_anchor}":
					hasAnchor = true
				default:
					if !optionName.MatchString(v) && !(room && warmupLiteral.MatchString(v)) {
						return false
					}
				}
			case bool:
				if !v {
					return false
				}
			default:
				return false
			}
		}
		if room {
			return !hasID && !hasAnchor
		}
		return hasID && hasAnchor
	}
	return false
}

func decodeWarmup(raw json.RawMessage) *PrefixWarmupPlan {
	var doc struct {
		Schema string `json:"schema"`
		Steps  []struct {
			Effort   *string                `json:"effort"`
			Priority string                 `json:"priority"`
			Request  native.PiWarmupRequest `json:"request"`
		} `json:"steps"`
	}
	if len(raw) > 8192 || json.Unmarshal(raw, &doc) != nil || doc.Schema != "localmodels.prefix-warmup/v1" || len(doc.Steps) < 1 || len(doc.Steps) > 7 {
		return nil
	}
	plan := PrefixWarmupPlan{Schema: doc.Schema}
	seen := map[string]bool{}
	for i, row := range doc.Steps {
		// An explicit empty effort selects the default. Missing and null are invalid.
		if row.Effort == nil || seen[*row.Effort] {
			return nil
		}
		effort := *row.Effort
		if (i == 0 && row.Priority != "normal") || (i > 0 && (row.Priority != "idle" || effort == "")) {
			return nil
		}
		switch effort {
		case "", "none", "minimal", "low", "medium", "high", "xhigh", "max":
			seen[effort] = true
		default:
			return nil
		}
		if !validWarmupRequest(row.Request, effort, false) {
			return nil
		}
		plan.Steps = append(plan.Steps, PrefixWarmupStep{Effort: effort, Priority: row.Priority, Request: row.Request})
	}
	return &plan
}

func runtimeIndexDigest(raw []byte) string {
	return fmt.Sprintf("%x", sha256.Sum256(raw))
}

// The disk fast path can use only the sibling written in the same Kit projection.
// A stale or absent sibling leaves the profile without optional inference hints.
func applyDiskCapabilities(stateDir string, index rawRuntimeIndex, records []diskModelRecord, indexBytes []byte) {
	if index.UpdatedAt == "" || index.ToolVersion == "" || !slices.ContainsFunc(records, func(r diskModelRecord) bool { return r.State == "loaded" }) {
		return
	}
	raw, err := readRegularBounded(filepath.Join(stateDir, "runtime-capabilities.json"), maxRuntimeIndexBytes)
	var doc struct {
		Schema      string `json:"schema"`
		UpdatedAt   string `json:"updated_at"`
		ToolVersion string `json:"tool_version"`
		IndexSHA256 string `json:"index_sha256"`
		Models      map[string]struct {
			Engine    string          `json:"engine_family"`
			Progress  json.RawMessage `json:"prefill_progress"`
			PiAdapter json.RawMessage `json:"pi_adapter"`
		} `json:"models"`
	}
	if err != nil || json.Unmarshal(raw, &doc) != nil || doc.Schema != "localmodels.runtime-capabilities/v1" ||
		doc.UpdatedAt != index.UpdatedAt || doc.ToolVersion != index.ToolVersion || doc.IndexSHA256 != runtimeIndexDigest(indexBytes) {
		return
	}
	for i := range records {
		rec := &records[i]
		if entry, ok := doc.Models[rec.ID]; ok && rec.State == "loaded" {
			rec.Engine = kitFamily(entry.Engine)
			rec.Progress = decodeProgress(entry.Progress)
			if rec.PiSpec != nil {
				rec.PiSpec.Adapter = kitpolicy.Current().Decode(entry.PiAdapter, normalizedLocalEfforts(rec.PiSpec.Efforts))
			}
		}
	}
}
