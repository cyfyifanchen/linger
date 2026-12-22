package native

import (
	"cmp"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

// piMinimalSkillsMaxContextWindow and piLocalMinimalSkillsMaxContextWindow
// match MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW and
// LOCAL_MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW in
// apps/node-services/src/agent/prompt/instruction-tier.ts: models at or below
// their threshold omit Pi's full-description --skill expansion and read a
// compact inline skill index instead. Keep both pairs of constants equal.
// Note: disabling micro_prefix on the Local Computer Daemon reverts this
// local Pi skill-index cutoff to 16K for every model; Agent Service's
// server-side minimal prompt tier remains a static cross-service baseline.
const (
	piMinimalSkillsMaxContextWindow       = 32 * 1024
	piLocalMinimalSkillsMaxContextWindow  = 64 * 1024
	piLegacyMinimalSkillsMaxContextWindow = 16 * 1024
)

const (
	piSkillFrontmatterReadLimit = 16 * 1024
	piSkillHintMaxRunes         = 160
	piSkillIndexMaxBytes        = 1500
	piSkillIndexMaxTokens       = 375 // Cost of a full ASCII index.
)

// IsManagedLocalPiModel reports whether model identifies a Linger-managed Pi
// local or BYOK model, including the legacy bare "localmodels-byok" selector.
func IsManagedLocalPiModel(model string) bool {
	return piIsManagedLocalModelName(model, "")
}

func piIsManagedLocalModelName(model, defaultModel string) bool {
	resolved := strings.TrimSpace(model)
	if resolved == "" || resolved == piDefaultModel {
		resolved = strings.TrimSpace(defaultModel)
	}
	return resolved == "localmodels-byok" || IsManagedPiModel(resolved)
}

func piIsManagedLocalModel(spec RunSpec) bool {
	return piIsManagedLocalModelName(spec.Model, spec.DefaultModel)
}

// UsesMinimalSkillIndexForModel reports whether a Pi run on the given model
// and context window uses the compact inline skill index instead of Pi's
// full-description --skill expansion.
func UsesMinimalSkillIndexForModel(model, defaultModel string, contextWindow int, disableMicroPrefix bool) bool {
	limit := piMinimalSkillsMaxContextWindow
	if piIsManagedLocalModelName(model, defaultModel) {
		limit = piLocalMinimalSkillsMaxContextWindow
	}
	if disableMicroPrefix {
		limit = piLegacyMinimalSkillsMaxContextWindow
	}
	return contextWindow > 0 && contextWindow <= limit
}

// UsesMinimalSkillIndex reports whether spec uses the compact inline skill
// index instead of passing --skill to Pi.
func UsesMinimalSkillIndex(spec RunSpec) bool {
	return usesMinimalSkillIndex(spec)
}

func usesMinimalSkillIndex(spec RunSpec) bool {
	return UsesMinimalSkillIndexForModel(spec.Model, spec.DefaultModel, spec.ContextWindow, spec.DisableMicroPrefix)
}

// EffectivePiSystemPrompt returns spec.SystemPrompt with the compact inline
// skill index appended when spec uses minimal skill indexing.
func EffectivePiSystemPrompt(spec RunSpec) string {
	return piEffectiveSystemPrompt(spec)
}

// piEffectiveSystemPrompt returns spec.SystemPrompt with the compact skill
// index appended at the end for minimal-tier models unless the caller already
// placed a pinned minimal skill index into spec.SystemPrompt.
func piEffectiveSystemPrompt(spec RunSpec) string {
	if spec.SkillsIndexed || !usesMinimalSkillIndex(spec) {
		return spec.SystemPrompt
	}
	index := piMinimalSkillIndex(spec.Dir)
	if index == "" {
		return spec.SystemPrompt
	}
	if strings.TrimSpace(spec.SystemPrompt) == "" {
		return index
	}
	return strings.TrimRight(spec.SystemPrompt, "\n") + "\n\n" + index
}

func lstatNonSymlinkDir(path string) (os.FileInfo, bool) {
	info, err := os.Lstat(path)
	if err != nil || info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 || !info.IsDir() {
		return nil, false
	}
	return info, true
}

// ReadPiMinimalSkills reads skill directories under <dir>/.agents/skills and
// returns their compact entries sorted by Name ascending. Symlinks and
// non-regular files are ignored.
func ReadPiMinimalSkills(dir string) []PiSkillEntry {
	entries, _ := readPiMinimalSkillsWithModTime(dir)
	return entries
}

func readPiMinimalSkillsWithModTime(dir string) ([]PiSkillEntry, time.Time) {
	trimmedDir := strings.TrimSpace(dir)
	if trimmedDir == "" {
		return nil, time.Time{}
	}
	agentsDir := filepath.Join(trimmedDir, ".agents")
	if _, ok := lstatNonSymlinkDir(agentsDir); !ok {
		return nil, time.Time{}
	}
	skillsDir := filepath.Join(agentsDir, "skills")
	dirInfo, ok := lstatNonSymlinkDir(skillsDir)
	if !ok {
		return nil, time.Time{}
	}
	newest := dirInfo.ModTime()
	skillsRoot, err := os.OpenRoot(skillsDir)
	if err != nil {
		return nil, time.Time{}
	}
	defer skillsRoot.Close()
	dirFile, err := skillsRoot.Open(".")
	if err != nil {
		return nil, time.Time{}
	}
	entries, err := dirFile.ReadDir(-1)
	_ = dirFile.Close()
	if err != nil {
		return nil, time.Time{}
	}
	var skills []PiSkillEntry
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, ".") || entry.Type()&(os.ModeSymlink|os.ModeIrregular) != 0 || !entry.IsDir() {
			continue
		}
		skillDirInfo, dirErr := skillsRoot.Lstat(name)
		if dirErr != nil || skillDirInfo.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 || !skillDirInfo.IsDir() {
			continue
		}
		rel := filepath.Join(name, "SKILL.md")
		info, statErr := skillsRoot.Lstat(rel)
		if statErr != nil || !info.Mode().IsRegular() {
			continue
		}
		file, openErr := skillsRoot.Open(rel)
		if openErr != nil {
			continue
		}
		fileInfo, fstatErr := file.Stat()
		if fstatErr != nil || !fileInfo.Mode().IsRegular() {
			_ = file.Close()
			continue
		}
		hint := piSkillHintFromReader(file)
		_ = file.Close()
		if fileInfo.ModTime().After(newest) {
			newest = fileInfo.ModTime()
		}
		skills = append(skills, PiSkillEntry{
			Name: name,
			Hint: hint,
		})
	}
	if len(skills) == 0 {
		return nil, time.Time{}
	}
	slices.SortFunc(skills, func(a, b PiSkillEntry) int {
		return cmp.Compare(a.Name, b.Name)
	})
	return skills, newest
}

func formatPiSkillIndexBlock(tag string, entries []PiSkillEntry) string {
	if len(entries) == 0 {
		return ""
	}
	header := "<" + tag + ">\nRead .agents/skills/<name>/SKILL.md when a task matches:\n"
	footer := "</" + tag + ">"
	skills := slices.Clone(entries)
	var used piTextSize
	used.add(header + footer)
	for _, entry := range skills {
		used.add(entry.Name + "\n")
	}
	// Short hints leave their unused share for longer ones, independent of name order.
	slices.SortStableFunc(skills, func(a, b PiSkillEntry) int {
		if diff := len(a.Hint) - len(b.Hint); diff != 0 {
			return diff
		}
		return cmp.Compare(a.Name, b.Name)
	})
	lines := make([]string, len(skills))
	for i, s := range skills {
		lines[i] = s.Name
		if hint := piFitSkillHint(s.Hint, used, len(skills)-i); hint != "" {
			lines[i] += ": " + hint
			used.add(": " + hint)
		}
	}
	slices.Sort(lines)
	return header + strings.Join(lines, "\n") + "\n" + footer
}

// FormatPiMinimalSkillIndex formats entries as a compact <skills> prompt block
// bounded by the cold-resume byte and token budgets.
func FormatPiMinimalSkillIndex(entries []PiSkillEntry) string {
	return formatPiSkillIndexBlock("skills", entries)
}

// FormatPiAdditionalSkillIndex formats extra workspace skills as a trailing
// <additional-skills> prompt block.
func FormatPiAdditionalSkillIndex(entries []PiSkillEntry) string {
	return formatPiSkillIndexBlock("additional-skills", entries)
}

func piMinimalSkillIndex(dir string) string {
	return FormatPiMinimalSkillIndex(ReadPiMinimalSkills(dir))
}

// Measure against a copy so only the trimmed hint counts toward the next share.
func piFitSkillHint(hint string, used piTextSize, left int) string {
	if hint == "" {
		return ""
	}
	tokens := used.tokens()
	if used.bytes >= piSkillIndexMaxBytes || tokens >= piSkillIndexMaxTokens {
		return ""
	}
	byteLimit := used.bytes + (piSkillIndexMaxBytes-used.bytes)/left
	tokenLimit := tokens + (piSkillIndexMaxTokens-tokens)/left
	used.add(": ")
	for i, r := range hint {
		used.addRune(r)
		if used.bytes > byteLimit || used.tokens() > tokenLimit {
			return piTrimSkillHint(hint, hint[:i])
		}
	}
	return hint
}

func piSkillHintFromMarkdown(skillFile string) string {
	file, err := os.Open(skillFile)
	if err != nil {
		return ""
	}
	defer file.Close()
	return piSkillHintFromReader(file)
}

func piSkillHintFromReader(r io.Reader) string {
	buf, err := io.ReadAll(io.LimitReader(r, piSkillFrontmatterReadLimit))
	if err != nil {
		return ""
	}
	text := strings.ReplaceAll(string(buf), "\r\n", "\n")
	if !strings.HasPrefix(text, "---\n") {
		return ""
	}
	end := strings.Index(text[4:], "\n---\n")
	if end < 0 && strings.HasSuffix(text, "\n---") {
		end = len(text) - 4 - len("\n---")
	}
	if end <= 0 {
		return ""
	}
	frontmatter := text[4 : 4+end]
	if !utf8.ValidString(frontmatter) {
		return ""
	}
	var fm struct {
		Description string `yaml:"description"`
	}
	if err := yaml.Unmarshal([]byte(frontmatter), &fm); err != nil {
		return ""
	}
	description := strings.Join(strings.Fields(fm.Description), " ")
	hint := piFirstSentence(description)
	prefix := hint
	if runes := []rune(hint); len(runes) > piSkillHintMaxRunes {
		prefix = string(runes[:piSkillHintMaxRunes])
	}
	return piTrimSkillHint(hint, prefix)
}

func piTrimSkillHint(hint, prefix string) string {
	if len(prefix) < len(hint) && hint[len(prefix)] != ' ' {
		// Avoid discarding most of a short hint or a long stretch of unspaced text.
		if i := strings.LastIndexByte(prefix, ' '); i >= len(prefix)/2 && utf8.RuneCountInString(prefix[i+1:]) <= 32 {
			prefix = prefix[:i]
		}
	}
	return strings.TrimRight(prefix, " \t\r\n.,;:-–—。！？，；：、")
}

var piDottedInitials = regexp.MustCompile(`(?:^|[^\pL\pN])(?:\pL\.){2,}$`)

// piFirstSentence includes the terminator. CJK marks need no following space.
// Dotted initials can precede an uppercase routing term such as a file format.
func piFirstSentence(text string) string {
	for i, r := range text {
		switch r {
		case '。', '！', '？':
			return text[:i+utf8.RuneLen(r)]
		case '.', '!', '?':
			rest := text[i+1:]
			trimmed := strings.TrimLeftFunc(rest, unicode.IsSpace)
			if len(trimmed) == len(rest) || trimmed == "" {
				continue
			}
			next, _ := utf8.DecodeRuneInString(trimmed)
			if !unicode.IsUpper(next) && !unicode.IsDigit(next) {
				continue
			}
			word := text[strings.LastIndexByte(text[:i], ' ')+1 : i+1]
			if r == '.' && piDottedInitials.MatchString(word) {
				continue
			}
			return text[:i+1]
		}
	}
	return text
}
