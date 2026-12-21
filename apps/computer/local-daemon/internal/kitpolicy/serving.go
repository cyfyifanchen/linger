package kitpolicy

import (
	"regexp"
	"slices"
	"strings"
)

const (
	SchemaStreaming   = "supported_streaming"
	SchemaBuffered    = "supported_buffered"
	SchemaUnsupported = "unsupported"
)

// ServingStatus contains only confirmed facts. Empty Schema leaves verification to the caller.
type ServingStatus struct {
	Engine, ThinkingControl, Schema string
	ServingSlots                    uint64
}

// EngineName resolves a saved alias or an advertised service name.
func (p *Policy) EngineName(raw string) string {
	return p.EngineNames[strings.ToLower(strings.TrimSpace(raw))]
}

// ThinkingControl accepts only controls advertised by the active Kit.
func (p *Policy) ThinkingControl(raw string) string {
	control := strings.TrimSpace(raw)
	if _, known := p.Profiles[control]; known {
		return control
	}
	return ""
}

// Catalog describes the presentation values understood by the Runner Gateway.
// Serving aliases can have a different meaning from catalog identities.
type Catalog struct {
	Engines               map[string]string `json:"engines"`
	LegacyEngines         []string          `json:"legacy_engines"`
	RecommendationReasons []string          `json:"recommendation_reasons"`
}

var catalogToken = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

func (c Catalog) valid() bool {
	if len(c.Engines) == 0 || len(c.LegacyEngines) == 0 || len(c.RecommendationReasons) == 0 {
		return false
	}
	for engine, label := range c.Engines {
		if !catalogToken.MatchString(engine) || !catalogToken.MatchString(label) {
			return false
		}
	}
	for _, engine := range c.LegacyEngines {
		if c.Engines[engine] == "" {
			return false
		}
	}
	for _, reason := range c.RecommendationReasons {
		if !token.MatchString(reason) {
			return false
		}
	}
	return true
}

// DisplayName filters the independent, optional catalog field without inferring it from a row.
func (c Catalog) DisplayName(value string) string {
	for _, label := range c.Engines {
		if label == value {
			return value
		}
	}
	return ""
}

type schemaProbe struct {
	Current   int `json:"current"`
	Streaming int `json:"streaming"`
}

func (p schemaProbe) validMinimums(minimum map[string]int) bool {
	for _, key := range []string{SchemaStreaming, SchemaBuffered, SchemaUnsupported, "verified_budget"} {
		if v, ok := minimum[key]; !ok || v < 0 || v > p.Current {
			return false
		}
	}
	return true
}

// NeedsSchemaProbe compares persisted evidence with the selected Kit profile.
// A missing or unrecognized result has no reusable proof.
func (v view) NeedsSchemaProbe(support string, version int, budget bool) bool {
	if support == SchemaStreaming && budget {
		support = "verified_budget"
	}
	minimum, known := v.ProbeMinimum[support]
	return !known || version < minimum
}

// SupportsRoomWarmup checks the active Kit's serving family allowlist.
func SupportsRoomWarmup(engine string) bool {
	return engine != "" && slices.Contains(Current().RoomWarmupEngines, engine)
}
