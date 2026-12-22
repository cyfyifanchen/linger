package kitpolicy

import (
	"regexp"
	"slices"
	"strings"
)

// SchemaStreaming, SchemaBuffered and SchemaUnsupported are the Kit structured-output modes.
const (
	SchemaStreaming   = "supported_streaming"
	SchemaBuffered    = "supported_buffered"
	SchemaUnsupported = "unsupported"
)

// EngineName resolves a saved alias or an advertised service name.
func (p *Policy) EngineName(raw string) string {
	return p.EngineNames[strings.ToLower(strings.TrimSpace(raw))]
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

// SupportsRoomWarmup checks the active Kit's serving family allowlist.
func SupportsRoomWarmup(engine string) bool {
	return engine != "" && slices.Contains(Current().RoomWarmupEngines, engine)
}
