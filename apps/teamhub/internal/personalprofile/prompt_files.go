package personalprofile

import (
	"embed"
	"strings"
)

//go:embed prompts/*.md skill
var promptFS embed.FS

func promptFile(name string) string {
	raw, err := promptFS.ReadFile("prompts/" + name)
	if err != nil {
		panic("missing prompt file prompts/" + name + ": " + err.Error())
	}
	return strings.TrimSpace(string(raw))
}

func profileLanguagePrompt(prompt, language, baseline string, hasBaseline bool) string {
	if language == "" {
		language = "en"
	}
	var instruction string
	switch {
	case !hasBaseline:
		instruction = " Create the Profile directly in the selected language."
	case baseline == "":
		instruction = " The baseline is untagged. Infer its language from the existing prose and translate retained passages only where needed."
	case baseline == language:
		instruction = " The baseline already uses the selected language. Make an incremental update only. Do not translate or rewrite unaffected passages."
	default:
		instruction = " The baseline language is " + baseline + ". On a substantive update, translate the entire existing Profile into " + language + " in this same response, including modules without new evidence."
	}
	return prompt + "\n\nThe owner's selected output language is " + language + " (BCP 47)." +
		" A language change alone never warrants a revision. Decide whether the evidence warrants an update before translating." + instruction +
		" On creation or a substantive update, write the entire Profile in the selected language, including retained prose in all five modules, point titles, items and timeline descriptions." +
		" Translate faithfully without summarizing, losing details or undoing human corrections. Keep verified identity fields and brand spellings. In prose prefer established local names or standard transliteration for people, never invented names." +
		" Keep JSON keys, enum values and structured period formats unchanged."
}

// UserProfileSystemPrompt combines the embedded Skill and TeamHub's publication rules.
func UserProfileSystemPrompt(version string) string {
	entries, err := promptFS.ReadDir("skill/personal-profile/references")
	if err != nil {
		panic(err)
	}
	main, err := promptFS.ReadFile("skill/personal-profile/SKILL.md")
	if err != nil {
		panic(err)
	}
	parts := []string{"Prompt version: " + version, string(main)}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".md") {
			continue
		}
		name := "references/" + entry.Name()
		body, readErr := promptFS.ReadFile("skill/personal-profile/" + name)
		if readErr != nil {
			panic(readErr)
		}
		parts = append(parts, "<skill-reference path=\""+name+"\">\n"+string(body)+"\n</skill-reference>")
	}
	parts = append(parts, promptFile("user-profile-adapter.md"))
	return strings.Join(parts, "\n\n")
}
