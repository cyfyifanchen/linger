// Package kitpolicy reads the LocalModels Kit's Pi client contract.
// Both installation modes consume a verified Kit policy.
package kitpolicy

import (
	"encoding/json"
	"maps"
	"net/url"
	"regexp"
	"slices"
	"strings"
)

// Compat contains the Pi options owned by the Kit. No headers, credentials or URLs cross here.
type Compat struct {
	SupportsDeveloperRole   *bool  `json:"supportsDeveloperRole,omitempty"`
	SupportsReasoningEffort *bool  `json:"supportsReasoningEffort,omitempty"`
	ThinkingFormat          string `json:"thinkingFormat,omitempty"`
}

// Adapter is a single Pi profile, resolved by the Kit for a specific model load.
type Adapter struct {
	Schema        string             `json:"schema"`
	Compat        *Compat            `json:"compat"`
	Levels        map[string]*string `json:"thinkingLevelMap"`
	CanDisable    bool               `json:"can_disable"`
	UIBudgetField string             `json:"ui_budget_field,omitempty"`
}

// Thinking identifies the probe parameters relevant to a cached schema result.
type Thinking struct {
	Effort, Probe     string
	Budget, VerifyLow bool
}

type view struct {
	ProbeMinimum map[string]int `json:"probe_minimum"`
	Adapter      Adapter
	Thinking     Thinking
	Connection   string
}

type preset struct {
	Views          map[string]view
	BuiltinCompat  *Compat `json:"builtin_compat"`
	ImplicitBudget bool    `json:"implicit_budget"`
}

// View selects a fully resolved Kit record. Effort order has no wire significance.
func (p *Policy) View(control string, efforts []string, implicit bool) view {
	profile, ok := p.Profiles[control]
	if !ok {
		profile = p.Profiles[""]
	}
	keys := make([]string, 0, len(efforts))
	for _, level := range efforts {
		if level == "off" {
			level = "none"
		}
		if level == "none" || slices.Contains(p.Levels, level) {
			keys = append(keys, level)
		}
	}
	if len(keys) == 0 && !implicit {
		return profile.Views["-"]
	}
	slices.Sort(keys)
	return profile.Views[strings.Join(slices.Compact(keys), ",")]
}

// Policy is the immutable projection of one Kit.
type Policy struct {
	PrefetchExclusions map[string][]string `json:"prefetch_exclusions"`
	RoomWarmupEngines  []string            `json:"room_warmup_engines"`
	SchemaProbe        schemaProbe         `json:"schema_probe"`
	Catalog            Catalog             `json:"catalog"`
	StreamFields       json.RawMessage     `json:"stream_fields"`
	Schema             string              `json:"schema"`
	Levels             []string            `json:"levels"`
	Profiles           map[string]preset   `json:"profiles"`
	EngineNames        map[string]string   `json:"engine_names"`
	BuiltinHosts       []string            `json:"builtin_hosts"`
	VoiceBudgetField   string              `json:"voice_budget_field"`
	EffortField        string              `json:"effort_field"`
}

var (
	budgetName = regexp.MustCompile(`^[a-z][a-z0-9_]{0,40}_budget(_tokens)?$`)
	token      = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,48}$`)
)

// Decode validates a live adapter before any values reach Pi. In particular,
// JSON null is a disabled level, while an omitted off uses Pi's template.
func (p *Policy) Decode(raw json.RawMessage, efforts []string) *Adapter {
	var wire struct {
		Adapter
		Disable *bool `json:"can_disable"`
	}
	if len(raw) > 4096 || json.Unmarshal(raw, &wire) != nil || wire.Disable == nil {
		return nil
	}
	a := wire.Adapter
	a.CanDisable = *wire.Disable
	if a.Schema != "localmodels.pi-adapter/v1" || a.Compat == nil || a.Compat.SupportsDeveloperRole == nil {
		return nil
	}
	if a.Compat.ThinkingFormat != "" && !token.MatchString(a.Compat.ThinkingFormat) || a.UIBudgetField != "" && !budgetName.MatchString(a.UIBudgetField) {
		return nil
	}
	for _, name := range p.Levels {
		if _, present := a.Levels[name]; !present {
			return nil
		}
	}
	for name, value := range a.Levels {
		if name != "off" && !slices.Contains(p.Levels, name) || value != nil && !token.MatchString(*value) {
			return nil
		}
		if name != "off" && (value != nil) != slices.Contains(efforts, name) {
			return nil
		}
	}
	off, present := a.Levels["off"]
	allowed := slices.Contains(efforts, "none") || slices.Contains(efforts, "off")
	if !allowed && (a.CanDisable || off != nil || len(efforts) > 0 && !present) || a.CanDisable && present && off == nil {
		return nil
	}
	return &a
}

// Preset returns a private copy so Pi callers can add request-specific options.
func Preset(control string, efforts []string, implicit bool) Adapter {
	return Current().View(control, efforts, implicit).copyAdapter()
}

func (v view) copyAdapter() Adapter {
	a := v.Adapter
	if a.Compat == nil {
		return Adapter{}
	}
	compat := *a.Compat
	a.Compat = &compat
	a.Levels = maps.Clone(a.Levels)
	return a
}

// Family accepts canonical Kit labels and never infers a backend from an address.
func (p *Policy) Family(name string) string {
	if name == "unknown" || p.EngineNames[name] == name {
		return name
	}
	return ""
}

// UsesBuiltinProfile matches Kit-supplied hosts that use Pi's native role defaults.
func UsesBuiltinProfile(rawBaseURL string) bool {
	parsed, err := url.Parse(strings.TrimSpace(rawBaseURL))
	if err != nil {
		return false
	}
	host := strings.TrimRight(strings.ToLower(parsed.Hostname()), ".")
	return slices.ContainsFunc(Current().BuiltinHosts, func(pattern string) bool {
		suffix, wildcard := strings.CutPrefix(pattern, "*.")
		return !wildcard && host == pattern || wildcard && strings.HasSuffix(host, "."+suffix)
	})
}

// BYOK resolves a Kit Pi profile using the endpoint's verified capabilities.
func BYOK(api, baseURL, control string, efforts []string) Adapter {
	if api != "openai-completions" {
		control = ""
	}
	p := Current()
	a := p.View(control, efforts, true).copyAdapter()
	if api != "openai-completions" {
		a.Compat = nil
	} else if UsesBuiltinProfile(baseURL) {
		a.Compat = p.Profiles[control].BuiltinCompat
	}
	return a
}
