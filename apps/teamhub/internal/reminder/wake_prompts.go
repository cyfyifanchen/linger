package reminder

import (
	_ "embed"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// promptFile holds the proactive wake labels, one per "## " section.
//
//go:embed wake_prompts.md
var promptFile string

var prompts = parsePrompts(promptFile)

// Wake labels in wake_prompts.md.
const (
	EventData           = "Event data"
	EventTrackOnly      = "Event track only"
	NightlyPlan         = "Nightly plan"
	RoutineTrackingItem = "Routine tracking item"
	// Arranging tells an Agent that may create follow-up Routines how to
	// write what a Routine looks up when it fires.
	Arranging = "Arranging"
)

// Prompt returns one wake label with its {name} placeholders replaced.
func Prompt(name string, values map[string]string) string {
	text := prompts[name]
	for key, value := range values {
		text = strings.ReplaceAll(text, "{"+key+"}", value)
	}
	return text
}

func parsePrompts(text string) map[string]string {
	sections := map[string][]string{}
	heading := ""
	for _, line := range strings.Split(text, "\n") {
		if name, ok := strings.CutPrefix(line, "## "); ok {
			heading = strings.TrimSpace(name)
			continue
		}
		if heading != "" && strings.TrimSpace(line) != "" {
			sections[heading] = append(sections[heading], strings.TrimSpace(line))
		}
	}
	parsed := map[string]string{}
	for _, name := range []string{EventData, EventTrackOnly, NightlyPlan, RoutineTrackingItem, Arranging} {
		if len(sections[name]) == 0 {
			panic("wake_prompts.md is missing " + name)
		}
		parsed[name] = strings.Join(sections[name], "\n")
	}
	return parsed
}

// PlanPrompt returns a complete prefix of the plan and the exact IDs it covers.
// PostgreSQL limits one wake to 20,000 characters, including the guidance.
func PlanPrompt(specific []string, items []store.ListOpenTrackingItemsByIDRow) (string, []string) {
	rules := "(none learned yet)"
	if len(specific) > 0 {
		rules = "- " + strings.Join(specific, "\n- ")
	}
	header := Prompt(NightlyPlan, nil) + "\n<part-1>\n" + rules + "\n</part-1>\n<items>\n"
	trailer := "</items>\n" + Prompt(Arranging, nil)
	remaining := 20_000 - utf8.RuneCountInString(header) - utf8.RuneCountInString(trailer)
	var part strings.Builder
	var ids []string
	for _, item := range items {
		line := "- " + item.ID + " (" + item.Kind + ") " + item.Content
		if item.DueAt.Valid {
			line += "; due: " + item.DueAt.Time.In(time.Local).Format("2006-01-02 15:04 -07:00")
		}
		if item.DueText.Valid {
			line += "; due text: " + item.DueText.String
		}
		remaining -= utf8.RuneCountInString(line) + 1
		if remaining < 0 && len(ids) > 0 {
			break
		}
		ids = append(ids, item.ID)
		part.WriteString(line)
		part.WriteByte('\n')
	}
	return header + part.String() + trailer, ids
}
