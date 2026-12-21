package localmodels

import (
	"encoding/json"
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

	// A plain text stream and a constrained stream can accept different efforts.
	streamingLow           bool
	structuredStreamingLow bool
	ReasoningBudget        bool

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

// SupportsStreamingLow reports whether low effort is safe for this stream.
func (caps PiCapabilities) SupportsStreamingLow(nativeStructured bool) bool {
	return caps.streamingLow && (!nativeStructured || caps.structuredStreamingLow)
}

// ThinkingLevel applies only the effort constraints declared by the load.
func (caps PiCapabilities) ThinkingLevel(requested string) string {
	if !caps.clampEfforts {
		return requested
	}
	return resolveLocalThinkingLevel(caps.Efforts, caps.defaultEffort, requested)
}

// InvokeThinking resolves the Pi effort and the verified voice budget together.
// Buffered native schema calls can disable thinking when Pi supports it.
func (caps PiCapabilities) InvokeThinking(requested string, streaming, nativeStructured bool) (string, int) {
	effort := caps.ThinkingLevel(requested)
	if streaming && effort == "none" && caps.SupportsStreamingLow(nativeStructured) {
		if nativeStructured && caps.ReasoningBudget {
			return "low", StreamingReasoningBudgetTokens
		}
		return "low", 0
	}
	if !streaming && nativeStructured && effort != "off" && caps.Adapter.CanDisable {
		return "none", 0
	}
	return effort, 0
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
	Directory     string
	CatalogWindow int
	LoadedWindow  int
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

func (l *Library) piBindingLocked(norm string) (PiModelBinding, bool) {
	var b PiModelBinding
	for _, spec := range l.specs {
		if sameLocalPiModel(spec.PiModel, norm) {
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
				b.Engine, b.PrefillProgress = observed.engineFamily, observed.progress
				b.NativeSchema, b.StreamingSchema = observed.jsonSchema, observed.streamingJSONSchema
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

// PiCapabilities resolves saved BYOK metadata using the embedded Pi policy,
// including on Computers without a local Kit installation.
func (c *ByokCredentials) PiCapabilities() PiCapabilities {
	if c == nil {
		return PiCapabilities{}
	}
	return c.piCapabilities(c.BaseURL+c.Path, piAPIForByokProtocol(c.Protocol))
}

func (c *ByokCredentials) piCapabilities(piBaseURL, piAPI string) PiCapabilities {
	window := c.ContextWindow
	if window == 0 {
		window = defaultByokContextWindow
	}
	efforts := sanitizeByokEfforts(c.SupportedEfforts)
	caps := PiCapabilities{
		PiModel:       byokPiProviderID + "/" + c.ModelID,
		Engine:        c.Engine,
		tokens:        byokTokens,
		Concurrency:   c.EffectiveConcurrency(),
		ContextWindow: window,
		Efforts:       efforts,
		// Pi only sends the mapped off value for reasoning models.
		Reasoning: true,
		Vision:    true,
		Adapter:   kitpolicy.BYOK(piAPI, piBaseURL, kitpolicy.Current().ThinkingControl(c.ThinkingControl), efforts),
	}
	if c.Protocol != "openai-chat" {
		return caps
	}
	caps.StreamingSchema = c.NativeJSONSchema == piNativeJSONSchemaSupportedStreaming
	caps.NativeSchema = caps.StreamingSchema || c.NativeJSONSchema == piNativeJSONSchemaSupportedBuffered || c.NativeJSONSchema == piNativeJSONSchemaLegacySupported
	caps.ReasoningBudget = c.ReasoningBudgetSupported
	thinking := c.schemaThinking()
	if thinking.Budget {
		// A public listing alone cannot opt a voice request into extra reasoning.
		caps.streamingLow = kitpolicy.Current().Profiles[c.ThinkingControl].ImplicitBudget
		if !caps.streamingLow {
			_, private, err := ValidateByokURL(c.BaseURL)
			caps.streamingLow = err == nil && private
		}
		caps.structuredStreamingLow = !thinking.VerifyLow || c.StreamingLowSupported
	}
	return caps
}
