package localmodels

import (
	"context"
	"encoding/json"
	"net/url"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// PiCapabilities is a read-only, credential-free snapshot for a single Pi
// selector. Its zero value preserves the request without enabling any hints.
type PiCapabilities struct {
	PiModel         string
	ContextWindow   uint64
	Concurrency     uint64
	Efforts         []string
	Vision          bool
	Reasoning       bool
	Adapter         kitpolicy.Adapter
	Engine          string
	PrefillProgress string

	NativeSchema    bool
	StreamingSchema bool

	// Managed loads constrain requests at dispatch. BYOK delegates the
	// mapping to its Pi profile, including providers with implicit levels.
	tokens        piTokenPolicy
	clampEfforts  bool
	defaultEffort string
}

// SupportsNativeJSONSchema requires incremental delivery for streaming calls.
func (caps PiCapabilities) SupportsNativeJSONSchema(streaming bool) bool {
	return caps.NativeSchema && (!streaming || caps.StreamingSchema)
}

// ThinkingLevel applies only the effort constraints declared by the load.
func (caps PiCapabilities) ThinkingLevel(requested string) string {
	if !caps.clampEfforts {
		return requested
	}
	return resolveLocalThinkingLevel(caps.Efforts, caps.defaultEffort, requested)
}

// InvokeThinking allows managed adapters to suppress thinking for buffered structured output.
func (caps PiCapabilities) InvokeThinking(requested string, streaming, nativeStructured bool) string {
	effort := caps.ThinkingLevel(requested)
	if !streaming && nativeStructured && effort != "off" && caps.Adapter.CanDisable {
		return "none"
	}
	return effort
}

// UIBudgetDescriptor binds the optional UI field to its selected model.
// Voice budgets are verified separately and never authorize this hint.
func (caps PiCapabilities) UIBudgetDescriptor() string {
	if caps.Adapter.UIBudgetField == "" {
		return ""
	}
	raw, _ := json.Marshal(map[string]string{"model": caps.PiModel, "field": caps.Adapter.UIBudgetField})
	return string(raw)
}

// PiCapabilities projects the profile portion of a managed model. Live
// serving hints require a matching load and are added by Library.
func (spec DirectPiModelSpec) PiCapabilities() PiCapabilities {
	window := spec.ContextTokens
	if window == 0 {
		window = defaultLocalContext
	}
	return PiCapabilities{
		PiModel:       spec.PiModel,
		ContextWindow: window,
		Efforts:       spec.Efforts,
		Vision:        spec.Vision,
		Reasoning:     len(normalizedLocalEfforts(spec.Efforts)) != 0,
		Adapter:       spec.piAdapter(),
		tokens:        managedTokens,
		clampEfforts:  len(spec.Efforts) != 0,
		defaultEffort: spec.DefaultEffort,
	}
}

// PiModelBinding resolves a single selected model. The profile directory and
// context overrides are host facts, never part of the engine's wire adapter.
type PiModelBinding struct {
	PiCapabilities
	Directory            string
	CatalogWindow        int
	LoadedWindow         int
	RoomWarmup           bool
	PromptExceedsContext func(context.Context, string, string) bool
}

// RunContextWindow prefers a loaded posture over discovery. The nominal
// catalog window is only a fallback. Profile defaults never override Pi.
func (b PiModelBinding) RunContextWindow(discovered int) int {
	if b.LoadedWindow > 0 {
		return b.LoadedWindow
	}
	if discovered > 0 {
		return discovered
	}
	return b.CatalogWindow
}

// Selector rewrites legacy selectors only when the managed profile exists.
func (b PiModelBinding) Selector(requested string) string {
	if b.Directory != "" {
		return NormalizeLocalPiModel(requested)
	}
	return requested
}

// ResolvePiModel captures the profile and live observation under one lock.
// The first disk lookup must stay outside that lock. A disk observation
// can supply hints but cannot authorize native structured output.
func (l *Library) ResolvePiModel(piModel string) PiModelBinding {
	norm := NormalizeLocalPiModel(piModel)
	if l == nil || norm == "" || IsByokRuntimeModel(norm) {
		return PiModelBinding{}
	}
	if IsRemoteKitModel(norm) {
		b := PiModelBinding{Directory: ManagedPiDir(l.stateDirectory)}
		if load := l.remoteFor(norm); load != nil {
			s := load.spec
			b.PiCapabilities = s.PiCapabilities()
			b.applyObservation(s, s.runtime)
		}
		return b
	}
	tool := l.currentTool()
	l.mu.Lock()
	binding, known := l.piBindingLocked(norm)
	cold := l.current == nil
	l.mu.Unlock()
	if tool != nil && tool.StateDirectory != "" {
		if cold {
			_, _, known = findDiskModelByPiModel(tool.StateDirectory, norm)
		}
		if known {
			binding.Directory = ManagedPiDir(tool.StateDirectory)
		}
	}
	return binding
}

// Both Pi paths consume the same verified load. Optional counters must never
// send a remote prompt to an unrelated local deployment.
func (b *PiModelBinding) applyObservation(spec DirectPiModelSpec, o runtimeObservation) {
	if o.revision != "" && b.LoadedWindow == 0 {
		b.LoadedWindow = clampContextWindowTokens(b.ContextWindow)
	}
	if o.concurrency != 0 {
		b.Concurrency = o.concurrency
	}
	b.Engine, b.PrefillProgress = o.engineFamily, o.progress
	b.RoomWarmup = !o.roomWarmupDisabled && (o.revision != "" || kitpolicy.SupportsRoomWarmup(o.engineFamily))
	b.NativeSchema, b.StreamingSchema = o.jsonSchema, o.streamingJSONSchema
	spec.ContextTokens = uint64(b.RunContextWindow(int(spec.ContextTokens)))
	legacyCount := spec.kit == nil && spec.Model != "" && b.Engine != "" && slices.Contains(kitpolicy.Current().MessagesTokenCountEngines, b.Engine)
	if (spec.kit != nil && o.countTokens) || legacyCount {
		b.PromptExceedsContext = spec.MessagesPromptExceedsContext
	}
}

func (l *Library) piBindingLocked(norm string) (PiModelBinding, bool) {
	var b PiModelBinding
	var selected DirectPiModelSpec
	for _, spec := range l.specs {
		if sameLocalPiModel(spec.PiModel, norm) {
			selected = spec
			b.PiCapabilities = spec.PiCapabilities()
			break
		}
	}
	if l.current != nil && l.current.Available {
		if row := l.rowLocked(func(model wire.LocalModel) bool { return sameLocalPiModel(model.PiModel, norm) }); row != nil {
			b.CatalogWindow = clampContextWindowTokens(row.ContextTokens)
			b.LoadedWindow = loadedEffectiveContextWindow(*row)
			if row.State == "loaded" && row.Concurrency != nil {
				b.Concurrency = *row.Concurrency
			}
			if observed := l.runtimeByModel[row.ID]; observed.matches(*row) {
				b.applyObservation(selected, observed)
			}
			return b, true
		}
	}
	hints := l.diskEngines[norm]
	b.Engine, b.PrefillProgress = hints.family, hints.progress
	return b, false
}

// ResolvePiModel looks up the directory and saved BYOK facts from the same
// credential snapshot. An explicit selector uses pi-home even when the
// saved model changed, but must not inherit another model's capabilities.
func (m *ModelSource) ResolvePiModel(piModel string) PiModelBinding {
	var b PiModelBinding
	selector := strings.TrimSpace(piModel)
	if m == nil || m.stateDir == "" || (selector != "" && !IsByokRuntimeModel(selector)) {
		return b
	}
	creds, err := LoadByokCredentials(m.stateDir)
	if err != nil || creds == nil {
		return b
	}
	if selector != "" {
		b.Directory = ManagedPiDir(m.stateDir)
		if selector != byokPiProviderID && !strings.HasSuffix(selector, "/"+byokPiProviderID) && selector != byokPiProviderID+"/"+creds.ModelID {
			return b
		}
	}
	b.PiCapabilities = creds.PiCapabilities()
	return b
}

// PiCapabilities resolves saved BYOK metadata using the endpoint protocol alone.
func (c *ByokCredentials) PiCapabilities() PiCapabilities {
	if c == nil {
		return PiCapabilities{}
	}
	return c.piCapabilities(c.BaseURL+c.Path, piAPIForProtocol(c.Protocol))
}

func (c *ByokCredentials) piCapabilities(piBaseURL, piAPI string) PiCapabilities {
	window := c.ContextWindow
	if window == 0 {
		window = defaultByokContextWindow
	}
	efforts := sanitizeByokEfforts(c.SupportedEfforts)
	caps := PiCapabilities{
		PiModel:       byokPiProviderID + "/" + c.ModelID,
		tokens:        byokTokens,
		Concurrency:   c.EffectiveConcurrency(),
		ContextWindow: window,
		Efforts:       efforts,
		// Pi only sends the mapped off value for reasoning models.
		Reasoning: true,
		Vision:    true,
		Adapter:   standardPiAdapter(piAPI, piBaseURL, byokLevels, efforts),
	}
	if c.Protocol != "openai-chat" {
		return caps
	}
	caps.StreamingSchema = c.NativeJSONSchema == piNativeJSONSchemaSupportedStreaming
	caps.NativeSchema = caps.StreamingSchema || c.NativeJSONSchema == piNativeJSONSchemaSupportedBuffered || c.NativeJSONSchema == piNativeJSONSchemaLegacySupported
	return caps
}

// Pi uses null to disable an unadvertised level and an omitted off for its default.
func standardPiAdapter(api, baseURL string, levels, efforts []string) kitpolicy.Adapter {
	a := kitpolicy.Adapter{Levels: make(map[string]*string)}
	var hasLevel bool
	for _, level := range levels {
		if slices.Contains(efforts, level) {
			a.Levels[level] = &level
			hasLevel = true
		} else {
			a.Levels[level] = nil
		}
	}
	if slices.Contains(efforts, "none") {
		none := "none"
		a.Levels["off"] = &none
	} else if hasLevel {
		a.Levels["off"] = nil
	}
	if api == "openai-completions" {
		var host string
		if u, err := url.Parse(baseURL); err == nil {
			host = strings.TrimRight(strings.ToLower(u.Hostname()), ".")
		}
		if host != "api.openai.com" && host != "openrouter.ai" && !strings.HasSuffix(host, ".openrouter.ai") {
			a.Compat = &piModelCompat{SupportsDeveloperRole: new(bool)}
		}
	}
	return a
}

// piAPIForProtocol maps the provider wire format to the corresponding Pi API.
func piAPIForProtocol(protocol string) string {
	switch protocol {
	case "openai-chat":
		return "openai-completions"
	case "openai-responses":
		return "openai-responses"
	case "anthropic", "anthropic-messages":
		return "anthropic-messages"
	default:
		return ""
	}
}
