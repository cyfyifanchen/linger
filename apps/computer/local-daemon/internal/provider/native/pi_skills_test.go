package native

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func piSkillHintForDescription(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "SKILL.md")
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return piSkillHintFromMarkdown(path)
}

func TestPiMinimalSkillIndexSharesHintBudget(t *testing.T) {
	dir := t.TempDir()
	writeSkill := func(name, description string) {
		t.Helper()
		skill := filepath.Join(dir, ".agents", "skills", name)
		if err := os.MkdirAll(skill, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(skill, "SKILL.md"), []byte("---\ndescription: "+description+"\n---\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// Two-byte runes cost more estimated tokens per byte than ASCII or CJK.
	for i := range 6 {
		writeSkill(fmt.Sprintf("doc-%03d", i), strings.Repeat("é", 160))
	}
	index := piMinimalSkillIndex(dir)
	if tokens := piTextTokens(index); tokens > 375 || len(index) > 1500 || !utf8.ValidString(index) {
		t.Fatalf("two-byte index = %d bytes, %d estimated tokens", len(index), tokens)
	}
	for i := range 6 {
		if !strings.Contains(index, fmt.Sprintf("\ndoc-%03d: é", i)) {
			t.Fatalf("skill %d lost its hint", i)
		}
	}

	for i := range 59 {
		writeSkill(fmt.Sprintf("doc-%03d", i), strings.Repeat("\u6587", 160))
	}
	writeSkill("doc-059", "Export PDF.")
	index = piMinimalSkillIndex(dir)
	if len(index) > 1500 || piTextTokens(index) > 375 || !utf8.ValidString(index) {
		t.Fatalf("invalid minimal index of %d bytes", len(index))
	}
	for i := range 59 {
		if !strings.Contains(index, fmt.Sprintf("\ndoc-%03d: \u6587", i)) {
			t.Fatalf("skill %d lost its hint", i)
		}
	}
	if !strings.Contains(index, "\ndoc-059: Export PDF\n") {
		t.Fatal("short hint at the end of the index was truncated")
	}

	// Names alone can exceed the budget. Every skill must still be discoverable.
	for i := 60; i < 100; i++ {
		writeSkill(fmt.Sprintf("doc-%03d-with-a-long-package-name", i), "Long name.")
	}
	index = piMinimalSkillIndex(dir)
	if strings.Count(index, "\ndoc-") != 100 || strings.Contains(index, ": ") {
		t.Fatal("expected all 100 names without hints")
	}
}

func TestPiSkillHintKeepsFirstSentenceRouting(t *testing.T) {
	description := "Draft content that will be sent to a recipient, such as an email body or message, before it is shared. Use for writing outbound text."
	hint := piSkillHintForDescription(t, "---\nname: canvas\ndescription: "+description+"\n---\n")
	want := "Draft content that will be sent to a recipient, such as an email body or message, before it is shared"
	if hint != want {
		t.Fatalf("hint = %q, want %q", hint, want)
	}
}

func TestPiSkillHintCapsLongSentenceAtWordBoundary(t *testing.T) {
	description := strings.TrimSpace(strings.Repeat("alpha ", 60))
	hint := piSkillHintForDescription(t, "---\nname: long\ndescription: "+description+"\n---\n")
	if want := strings.TrimSpace(strings.Repeat("alpha ", 26)); hint != want {
		t.Fatalf("hint = %q, want %q", hint, want)
	}
}

func TestPiSkillHintKeepsUnspacedCJKAfterPrefix(t *testing.T) {
	description := "PDF " + strings.Repeat("\u6587", 170)
	hint := piSkillHintForDescription(t, "---\ndescription: "+description+"\n---\n")
	if want := "PDF " + strings.Repeat("\u6587", 156); hint != want {
		t.Fatalf("hint = %q, want %q", hint, want)
	}
}

func TestPiSkillHintKeepsWordEndingAtRuneLimit(t *testing.T) {
	want := strings.Repeat("alpha ", 26) + "beta"
	hint := piSkillHintForDescription(t, "---\ndescription: "+want+" gamma\n---\n")
	if hint != want {
		t.Fatalf("hint = %q, want %q", hint, want)
	}
}

func TestPiSkillHintHardCutsUnbrokenToken(t *testing.T) {
	description := strings.Repeat("x", piSkillHintMaxRunes+40)
	hint := piSkillHintForDescription(t, "---\nname: token\ndescription: "+description+"\n---\n")
	if hint != description[:piSkillHintMaxRunes] {
		t.Fatalf("hint = %d runes, want the first %d runes", utf8.RuneCountInString(hint), piSkillHintMaxRunes)
	}
}

func TestPiSkillHintCJKPunctuation(t *testing.T) {
	for description, want := range map[string]string{
		"\u6574\u7406\u6587\u6863。\u5bfc\u51fa": "\u6574\u7406\u6587\u6863",
		"Export \u6587\u6863！then share":        "Export \u6587\u6863",
		"\u5bfc\u51fa PDF？\u4fdd\u5b58":         "\u5bfc\u51fa PDF",
		"\u6587\u6863，；：、":                      "\u6587\u6863",
	} {
		hint := piSkillHintForDescription(t, "---\ndescription: "+description+"\n---\n")
		if hint != want {
			t.Errorf("hint for %q = %q, want %q", description, hint, want)
		}
	}
}

func TestPiSkillHintCapsUnspacedCJKAt160Runes(t *testing.T) {
	description := strings.Repeat("\u6587", 200) + "。\u5bfc\u51fa"
	hint := piSkillHintForDescription(t, "---\ndescription: "+description+"\n---\n")
	if want := strings.Repeat("\u6587", 160); hint != want {
		t.Fatalf("hint = %q, want %q", hint, want)
	}
}

func TestPiSkillHintEmptyOrInvalidFrontmatterIsEmpty(t *testing.T) {
	for name, content := range map[string]string{
		"missing frontmatter":  "# Just a heading\n",
		"empty description":    "---\nname: empty\ndescription: \"   \"\n---\n",
		"invalid yaml":         "---\nname: bad\ndescription: [unclosed\n---\n",
		"unterminated front":   "---\nname: open\ndescription: text\n",
		"invalid utf8 in meta": "---\nname: bytes\ndescription: \"\xff\"\n---\n",
	} {
		if hint := piSkillHintForDescription(t, content); hint != "" {
			t.Fatalf("%s: hint = %q, want empty", name, hint)
		}
	}
}

func TestPiSkillHintKeepsAbbreviationInsideSentence(t *testing.T) {
	description := "Use for X, e.g. docs. Other."
	hint := piSkillHintForDescription(t, "---\nname: abbrev\ndescription: "+description+"\n---\n")
	want := "Use for X, e.g. docs"
	if hint != want {
		t.Fatalf("hint = %q, want %q", hint, want)
	}
}

func TestPiFirstSentenceEndRules(t *testing.T) {
	cases := map[string]string{
		"First one. Second one.":       "First one.",
		"Use for X, e.g. docs. Other.": "Use for X, e.g. docs.",
		"Ready! 2 items follow.":       "Ready!",
		"Ends at the period.":          "Ends at the period.",
		"no terminator here":           "no terminator here",
		"Glued.Words stay put.":        "Glued.Words stay put.",
		"\u6587\u6863。\u5bfc\u51fa":    "\u6587\u6863。",
		"Ready！next":                   "Ready！",
		"PDF？\u5bfc\u51fa":             "PDF？",

		"Export files, e.g. PDF and DOCX. Next.": "Export files, e.g. PDF and DOCX.",
		"Use with U.S. Tax forms. Next.":         "Use with U.S. Tax forms.",
		"Read examples.md. Next.":                "Read examples.md.",
	}
	for input, want := range cases {
		if got := piFirstSentence(input); got != want {
			t.Errorf("piFirstSentence(%q) = %q, want %q", input, got, want)
		}
	}
}

func writeSkillFixture(t *testing.T, workspaceDir, name, description string, modTime time.Time) {
	t.Helper()
	skillDir := filepath.Join(workspaceDir, ".agents", "skills", name)
	if err := os.MkdirAll(skillDir, 0o700); err != nil {
		t.Fatal(err)
	}
	content := "---\nname: " + name + "\n---\n# " + name + "\n"
	if description != "" {
		content = fmt.Sprintf("---\nname: %s\ndescription: %q\n---\n# %s\n", name, description, name)
	}
	skillFile := filepath.Join(skillDir, "SKILL.md")
	if err := os.WriteFile(skillFile, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	if !modTime.IsZero() {
		if err := os.Chtimes(skillFile, modTime, modTime); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(filepath.Join(workspaceDir, ".agents", "skills"), modTime, modTime); err != nil {
			t.Fatal(err)
		}
	}
}

func TestDiscoverCommonMinimalSkills(t *testing.T) {
	t.Parallel()

	if got := DiscoverCommonMinimalSkills(""); got != nil {
		t.Fatalf("empty dir: got %v, want nil", got)
	}
	if got := DiscoverCommonMinimalSkills("   "); got != nil {
		t.Fatalf("whitespace dir: got %v, want nil", got)
	}
	if got := DiscoverCommonMinimalSkills(filepath.Join(t.TempDir(), "missing")); got != nil {
		t.Fatalf("missing dir: got %v, want nil", got)
	}

	// Empty directory, regular files, dotfiles, and views with 0 skills yield nil.
	emptyViews := t.TempDir()
	if err := os.WriteFile(filepath.Join(emptyViews, "stray.txt"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	writeSkillFixture(t, filepath.Join(emptyViews, ".hidden", "workspace"), "alpha", "Hidden view skill.", time.Now())
	if err := os.MkdirAll(filepath.Join(emptyViews, "empty-view", "workspace", ".agents", "skills"), 0o700); err != nil {
		t.Fatal(err)
	}
	if got := DiscoverCommonMinimalSkills(emptyViews); got != nil {
		t.Fatalf("non-view entries only: got %v, want nil", got)
	}

	// Single view returns all skills sorted ascending by Name.
	singleRoot := t.TempDir()
	baseTime := time.Date(2026, 6, 1, 10, 0, 0, 0, time.UTC)
	writeSkillFixture(t, filepath.Join(singleRoot, "view-1", "workspace"), "zeta", "Last skill.", baseTime)
	writeSkillFixture(t, filepath.Join(singleRoot, "view-1", "workspace"), "alpha", "First skill.", baseTime)
	writeSkillFixture(t, filepath.Join(singleRoot, "view-1", "workspace"), "no-hint", "", baseTime)
	gotSingle := DiscoverCommonMinimalSkills(singleRoot)
	wantSingle := []PiSkillEntry{
		{Name: "alpha", Hint: "First skill"},
		{Name: "no-hint", Hint: ""},
		{Name: "zeta", Hint: "Last skill"},
	}
	if !reflect.DeepEqual(gotSingle, wantSingle) {
		t.Fatalf("single view = %#v, want %#v", gotSingle, wantSingle)
	}

	// General (13 skills) + AnotherMe (16 skills) + outlier (1 skill):
	// intersects to exact 13 universal skills and keeps newest view's upgraded hint.
	multiRoot := t.TempDir()
	universal := make([]string, 13)
	for i := range universal {
		universal[i] = fmt.Sprintf("skill-%02d", i+1)
	}
	extra := []string{"extra-01", "extra-02", "extra-03"}

	olderTime := baseTime
	newerTime := baseTime.Add(2 * time.Hour)

	generalWS := filepath.Join(multiRoot, "view-general", "workspace")
	for _, name := range universal {
		desc := "Description for " + name + "."
		if name == "skill-01" {
			desc = "Old description for skill-01."
		}
		writeSkillFixture(t, generalWS, name, desc, olderTime)
	}

	anotherMeWS := filepath.Join(multiRoot, "view-anotherme", "workspace")
	for _, name := range append(append([]string(nil), universal...), extra...) {
		desc := "Description for " + name + "."
		if name == "skill-01" {
			desc = "Upgraded description for skill-01."
		}
		writeSkillFixture(t, anotherMeWS, name, desc, newerTime)
	}

	outlierNewerTime := newerTime.Add(2 * time.Hour)
	outlierWS := filepath.Join(multiRoot, "view-outlier", "workspace")
	writeSkillFixture(t, outlierWS, "skill-01", "Poisoned outlier description.", outlierNewerTime)
	outlierEmptyWS := filepath.Join(multiRoot, "view-outlier-empty-hint", "workspace")
	writeSkillFixture(t, outlierEmptyWS, "skill-02", "", outlierNewerTime.Add(time.Hour))

	gotMulti := DiscoverCommonMinimalSkills(multiRoot)
	if len(gotMulti) != 13 {
		t.Fatalf("multi view len = %d, want 13: %#v", len(gotMulti), gotMulti)
	}
	for i, name := range universal {
		wantHint := "Description for " + name
		if name == "skill-01" {
			wantHint = "Upgraded description for skill-01"
		}
		if gotMulti[i].Name != name || gotMulti[i].Hint != wantHint {
			t.Fatalf("gotMulti[%d] = %+v, want {Name:%q Hint:%q}", i, gotMulti[i], name, wantHint)
		}
	}

	// Disjoint equally-sized views produce empty intersection -> nil.
	disjointRoot := t.TempDir()
	writeSkillFixture(t, filepath.Join(disjointRoot, "view-a", "workspace"), "alpha", "Alpha.", baseTime)
	writeSkillFixture(t, filepath.Join(disjointRoot, "view-a", "workspace"), "beta", "Beta.", baseTime)
	writeSkillFixture(t, filepath.Join(disjointRoot, "view-b", "workspace"), "gamma", "Gamma.", baseTime)
	writeSkillFixture(t, filepath.Join(disjointRoot, "view-b", "workspace"), "delta", "Delta.", baseTime)
	if got := DiscoverCommonMinimalSkills(disjointRoot); got != nil {
		t.Fatalf("disjoint views = %#v, want nil", got)
	}

	// Equal ModTime tie-breaks deterministically by view directory name ascending.
	tieRoot := t.TempDir()
	writeSkillFixture(t, filepath.Join(tieRoot, "view-b", "workspace"), "shared", "Hint from B.", baseTime)
	writeSkillFixture(t, filepath.Join(tieRoot, "view-a", "workspace"), "shared", "Hint from A.", baseTime)
	gotTie := DiscoverCommonMinimalSkills(tieRoot)
	if len(gotTie) != 1 || gotTie[0].Hint != "Hint from A" {
		t.Fatalf("equal modTime tie-break = %#v, want Hint from A", gotTie)
	}
}

func TestSplitPinnedPiMinimalSkills(t *testing.T) {
	t.Parallel()

	pinned := make([]PiSkillEntry, 13)
	for i := range pinned {
		name := fmt.Sprintf("skill-%02d", i+1)
		pinned[i] = PiSkillEntry{Name: name, Hint: "Hint for " + name}
	}

	// Empty pinned returns false.
	if prefix, extra, ok := SplitPinnedPiMinimalSkills(t.TempDir(), nil); ok || prefix != "" || extra != "" {
		t.Fatalf("empty pinned = (%q, %q, %t), want (\"\", \"\", false)", prefix, extra, ok)
	}

	// Exact match: 13 pinned, 0 extra.
	exactWS := t.TempDir()
	for _, entry := range pinned {
		writeSkillFixture(t, exactWS, entry.Name, entry.Hint+".", time.Time{})
	}
	prefix, extra, ok := SplitPinnedPiMinimalSkills(exactWS, pinned)
	if !ok {
		t.Fatal("exact match returned matched=false")
	}
	if prefix != FormatPiMinimalSkillIndex(pinned) {
		t.Fatalf("exact prefix mismatch:\ngot:\n%s\nwant:\n%s", prefix, FormatPiMinimalSkillIndex(pinned))
	}
	if extra != "" {
		t.Fatalf("exact extra = %q, want empty", extra)
	}

	// Superset match (16 skills: 13 pinned + 3 extra).
	supersetWS := t.TempDir()
	for _, entry := range pinned {
		writeSkillFixture(t, supersetWS, entry.Name, entry.Hint+".", time.Time{})
	}
	extraEntries := []PiSkillEntry{
		{Name: "anotherme-a", Hint: "Extra A"},
		{Name: "anotherme-b", Hint: "Extra B"},
		{Name: "anotherme-c", Hint: ""},
	}
	for _, entry := range extraEntries {
		desc := entry.Hint
		if desc != "" {
			desc += "."
		}
		writeSkillFixture(t, supersetWS, entry.Name, desc, time.Time{})
	}
	prefix, extra, ok = SplitPinnedPiMinimalSkills(supersetWS, pinned)
	if !ok {
		t.Fatal("superset match returned matched=false")
	}
	if prefix != FormatPiMinimalSkillIndex(pinned) {
		t.Fatalf("superset prefix mismatch:\ngot:\n%s\nwant:\n%s", prefix, FormatPiMinimalSkillIndex(pinned))
	}
	wantExtra := FormatPiAdditionalSkillIndex(extraEntries)
	if extra != wantExtra {
		t.Fatalf("superset extra mismatch:\ngot:\n%s\nwant:\n%s", extra, wantExtra)
	}
	if !strings.HasPrefix(extra, "<additional-skills>\n") || !strings.HasSuffix(extra, "\n</additional-skills>") {
		t.Fatalf("unexpected additional-skills wrapper:\n%s", extra)
	}
	if !strings.Contains(extra, "\nanotherme-c\n") {
		t.Fatalf("expected hint-less skill formatted without colon:\n%s", extra)
	}

	// Missing 1 pinned skill must fail closed (matched=false).
	missingWS := t.TempDir()
	for _, entry := range pinned[1:] {
		writeSkillFixture(t, missingWS, entry.Name, entry.Hint+".", time.Time{})
	}
	if prefix, extra, ok := SplitPinnedPiMinimalSkills(missingWS, pinned); ok || prefix != "" || extra != "" {
		t.Fatalf("missing skill = (%q, %q, %t), want (\"\", \"\", false)", prefix, extra, ok)
	}

	// 1-byte difference in hint must fail closed (matched=false).
	modifiedWS := t.TempDir()
	for i, entry := range pinned {
		desc := entry.Hint + "."
		if i == 0 {
			desc = entry.Hint + "X."
		}
		writeSkillFixture(t, modifiedWS, entry.Name, desc, time.Time{})
	}
	if prefix, extra, ok := SplitPinnedPiMinimalSkills(modifiedWS, pinned); ok || prefix != "" || extra != "" {
		t.Fatalf("modified hint = (%q, %q, %t), want (\"\", \"\", false)", prefix, extra, ok)
	}
}

func TestPiEffectiveSystemPromptSkipsWhenSkillsIndexed(t *testing.T) {
	t.Parallel()

	ws := t.TempDir()
	writeSkillFixture(t, ws, "pdf", "Create PDF documents.", time.Time{})

	alreadyIndexed := "STATIC\n\n<skills>\nRead .agents/skills/<name>/SKILL.md when a task matches:\npdf: Create PDF documents\n</skills>\n\nDYNAMIC"
	got := piEffectiveSystemPrompt(RunSpec{
		Dir:           ws,
		Model:         "localmodels/qwen4-24k",
		ContextWindow: 24 * 1024,
		SystemPrompt:  alreadyIndexed,
		SkillsIndexed: true,
	})
	if got != alreadyIndexed {
		t.Fatalf("SkillsIndexed=true altered SystemPrompt:\ngot:\n%s\nwant:\n%s", got, alreadyIndexed)
	}
	if strings.Count(got, "<skills>") != 1 {
		t.Fatalf("expected exactly one <skills> block, got %d:\n%s", strings.Count(got, "<skills>"), got)
	}

	// Without SkillsIndexed, fallback appends <skills> at the tail.
	fallback := piEffectiveSystemPrompt(RunSpec{
		Dir:           ws,
		Model:         "localmodels/qwen4-24k",
		ContextWindow: 24 * 1024,
		SystemPrompt:  "STATIC\n\nDYNAMIC",
		SkillsIndexed: false,
	})
	if !strings.HasSuffix(fallback, "\n\n"+piMinimalSkillIndex(ws)) {
		t.Fatalf("fallback prompt missing trailing <skills>:\n%s", fallback)
	}
}

func TestUsesMinimalSkillIndexForModel(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name               string
		model              string
		defaultModel       string
		contextWindow      int
		disableMicroPrefix bool
		want               bool
	}{
		{"managed local 24K", "localmodels/qwen4", "", 24 * 1024, false, true},
		{"managed local 64K", "localmodels/qwen4", "", 64 * 1024, false, true},
		{"managed local 128K", "localmodels/qwen4", "", 128 * 1024, false, false},
		{"managed local default fallback", piDefaultModel, "localmodels-byok/Qwen4-35B", 64 * 1024, false, true},
		{"managed local disableMicroPrefix 24K", "localmodels/qwen4", "", 24 * 1024, true, false},
		{"managed local disableMicroPrefix 16K", "localmodels/qwen4", "", 16 * 1024, true, true},
		{"non-managed 32K", "custom/model", "", 32 * 1024, false, true},
		{"non-managed 64K", "custom/model", "", 64 * 1024, false, false},
		{"zero window", "localmodels/qwen4", "", 0, false, false},
	}
	for _, tc := range cases {
		if got := UsesMinimalSkillIndexForModel(tc.model, tc.defaultModel, tc.contextWindow, tc.disableMicroPrefix); got != tc.want {
			t.Errorf("%s: got %t, want %t", tc.name, got, tc.want)
		}
	}
}

func seedPinnedSkills(cache *PinnedMinimalSkillsCache, model string, entries []PiSkillEntry) {
	gen := cache.Reserve(model)
	cache.Commit(model, gen, entries)
}

func TestPinnedMinimalSkillsCache(t *testing.T) {
	t.Parallel()

	var nilCache *PinnedMinimalSkillsCache
	seedPinnedSkills(nilCache, "localmodels/qwen4", []PiSkillEntry{{Name: "pdf", Hint: "PDF"}})
	if got := nilCache.Get("localmodels/qwen4"); got != nil {
		t.Fatalf("nil cache Get = %v, want nil", got)
	}

	cache := NewPinnedMinimalSkillsCache()
	input := []PiSkillEntry{{Name: "alpha", Hint: "Alpha"}, {Name: "beta", Hint: "Beta"}}
	seedPinnedSkills(cache, "  localmodels/qwen4  ", input)

	input[0].Hint = "MUTATED"
	got := cache.Get("localmodels/qwen4")
	want := []PiSkillEntry{{Name: "alpha", Hint: "Alpha"}, {Name: "beta", Hint: "Beta"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("after input mutation: got %#v, want %#v", got, want)
	}

	got[1].Hint = "MUTATED-OUT"
	gotAgain := cache.Get("  localmodels/qwen4 ")
	if !reflect.DeepEqual(gotAgain, want) {
		t.Fatalf("after output mutation: got %#v, want %#v", gotAgain, want)
	}

	seedPinnedSkills(cache, "   ", want)
	if cache.Get("") != nil {
		t.Fatal("empty key returned non-nil")
	}
	seedPinnedSkills(cache, "localmodels/qwen4", nil)
	if got := cache.Get("localmodels/qwen4"); got != nil {
		t.Fatalf("after clear: got %#v, want nil", got)
	}

	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			model := fmt.Sprintf("localmodels/model-%d", worker%3)
			for j := range 50 {
				if j%3 == 0 {
					seedPinnedSkills(cache, model, nil)
				} else {
					seedPinnedSkills(cache, model, []PiSkillEntry{{Name: "s", Hint: fmt.Sprintf("h-%d-%d", worker, j)}})
				}
				if entries := cache.Get(model); len(entries) > 0 {
					entries[0].Name = "mutated"
				}
			}
		}(i)
	}
	wg.Wait()
}

func TestPinnedMinimalSkillsCacheFencingAndNormalization(t *testing.T) {
	t.Parallel()

	var nilCache *PinnedMinimalSkillsCache
	if gen := nilCache.Reserve("localmodels/qwen4"); gen != 0 {
		t.Fatalf("nil cache Reserve = %d, want 0", gen)
	}
	if nilCache.ClearIfGen("localmodels/qwen4", 1) {
		t.Fatal("nil cache ClearIfGen = true, want false")
	}
	if nilCache.Commit("localmodels/qwen4", 1, []PiSkillEntry{{Name: "a"}}) {
		t.Fatal("nil cache Commit = true, want false")
	}
	nilCache.Invalidate("localmodels/qwen4")
	nilCache.InvalidateAll()

	cache := NewPinnedMinimalSkillsCache()
	const (
		directModel = "localmodels-lib-qwen4/Qwen4-24K"
		legacyModel = "localmodels-library/localmodels-lib-qwen4/Qwen4-24K"
		otherModel  = "localmodels-lib-other/Other-24K"
	)
	entriesA := []PiSkillEntry{{Name: "alpha", Hint: "A"}}
	entriesB := []PiSkillEntry{{Name: "beta", Hint: "B"}}
	entriesOther := []PiSkillEntry{{Name: "other", Hint: "O"}}

	gen1 := cache.Reserve(directModel)
	if gen1 == 0 {
		t.Fatal("Reserve returned 0")
	}
	gen2 := cache.Reserve(legacyModel)
	if gen2 <= gen1 {
		t.Fatalf("gen2=%d must exceed gen1=%d", gen2, gen1)
	}
	if cache.Commit(directModel, gen1, entriesA) {
		t.Fatal("superseded gen1 Commit succeeded, want false")
	}
	if !cache.Commit(legacyModel, gen2, entriesB) {
		t.Fatal("active gen2 Commit failed, want true")
	}
	if got := cache.Get(directModel); !reflect.DeepEqual(got, entriesB) {
		t.Fatalf("Get(direct) = %#v, want %#v", got, entriesB)
	}
	if got := cache.Get(" " + legacyModel + " "); !reflect.DeepEqual(got, entriesB) {
		t.Fatalf("Get(legacy) = %#v, want %#v", got, entriesB)
	}

	seedPinnedSkills(cache, otherModel, entriesOther)
	gen3 := cache.Reserve(directModel)
	cache.Invalidate(legacyModel)
	if cache.Commit(directModel, gen3, entriesA) {
		t.Fatal("Commit after Invalidate succeeded, want false")
	}
	if got := cache.Get(directModel); got != nil {
		t.Fatalf("Get after Invalidate = %#v, want nil", got)
	}
	if got := cache.Get(otherModel); !reflect.DeepEqual(got, entriesOther) {
		t.Fatalf("unrelated model disturbed by Invalidate: got %#v, want %#v", got, entriesOther)
	}

	gen4 := cache.Reserve(directModel)
	genOther := cache.Reserve(otherModel)
	cache.InvalidateAll()
	if cache.Commit(directModel, gen4, entriesA) || cache.Commit(otherModel, genOther, entriesOther) {
		t.Fatal("Commit after InvalidateAll succeeded, want false")
	}
	if cache.Get(directModel) != nil || cache.Get(otherModel) != nil {
		t.Fatal("InvalidateAll left cached entries")
	}

	gen5 := cache.Reserve(directModel)
	if gen5 <= gen4 {
		t.Fatalf("gen5=%d must exceed pre-InvalidateAll gen4=%d", gen5, gen4)
	}
	if cache.Commit(directModel, gen4, entriesB) {
		t.Fatal("stale gen4 Commit succeeded after InvalidateAll + Reserve")
	}
	if !cache.Commit(directModel, gen5, entriesA) {
		t.Fatal("fresh gen5 Commit failed")
	}
	if got := cache.Get(directModel); !reflect.DeepEqual(got, entriesA) {
		t.Fatalf("Get after fresh Commit = %#v, want %#v", got, entriesA)
	}
}

func TestPinnedMinimalSkillsCachePersistenceAndRecovery(t *testing.T) {
	t.Parallel()

	const (
		directModel = "localmodels-lib-qwen4/Qwen4-24K"
		legacyModel = "localmodels-library/localmodels-lib-qwen4/Qwen4-24K"
		otherModel  = "localmodels-lib-other/Other-24K"
	)
	entriesA := []PiSkillEntry{{Name: "alpha", Hint: "Alpha workflow"}, {Name: "beta", Hint: ""}}
	entriesB := []PiSkillEntry{{Name: "gamma", Hint: "Gamma workflow"}}

	// 1. Missing file starts empty without error; Reserve+ClearIfGen on an absent
	// model skips disk write, while Commit persists atomically via privatefs.
	cachePath := filepath.Join(t.TempDir(), "state", "pinned-minimal-skills.json")
	cache := NewPinnedMinimalSkillsCacheWithPath(cachePath)
	if got := cache.Get(directModel); got != nil {
		t.Fatalf("missing file initial Get = %#v, want nil", got)
	}

	gen := cache.Reserve(legacyModel)
	if !cache.ClearIfGen(legacyModel, gen) {
		t.Fatal("ClearIfGen on active gen failed")
	}
	if _, err := os.Stat(cachePath); !os.IsNotExist(err) {
		t.Fatalf("ClearIfGen on absent model unexpectedly created file: err=%v", err)
	}
	if !cache.Commit(directModel, gen, entriesA) {
		t.Fatal("Commit failed")
	}
	seedPinnedSkills(cache, otherModel, entriesB)

	raw, err := os.ReadFile(cachePath)
	if err != nil {
		t.Fatalf("read persisted cache: %v", err)
	}
	var disk struct {
		Version int                       `json:"version"`
		ByModel map[string][]PiSkillEntry `json:"by_model"`
	}
	if err := json.Unmarshal(raw, &disk); err != nil {
		t.Fatalf("unmarshal persisted cache: %v\nraw=%s", err, raw)
	}
	if disk.Version != 1 || !reflect.DeepEqual(disk.ByModel[directModel], entriesA) || !reflect.DeepEqual(disk.ByModel[otherModel], entriesB) {
		t.Fatalf("unexpected persisted payload: %+v", disk)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(cachePath)
		if err != nil {
			t.Fatal(err)
		}
		if mode := info.Mode().Perm(); mode != 0o600 {
			t.Fatalf("persisted file perm = %o, want 600", mode)
		}
	}

	// Reload in a brand-new cache instance (simulates Daemon restart).
	reloaded := NewPinnedMinimalSkillsCacheWithPath(cachePath)
	if got := reloaded.Get(legacyModel); !reflect.DeepEqual(got, entriesA) {
		t.Fatalf("reloaded Get(legacy) = %#v, want %#v", got, entriesA)
	}
	if got := reloaded.Get(otherModel); !reflect.DeepEqual(got, entriesB) {
		t.Fatalf("reloaded Get(other) = %#v, want %#v", got, entriesB)
	}

	// Reserve + ClearIfGen on an existing persisted model persists its clearing
	// so a failed re-warm that never commits cannot resurrect the stale entry.
	abortedGen := reloaded.Reserve(directModel)
	if !reloaded.ClearIfGen(directModel, abortedGen) {
		t.Fatal("ClearIfGen on existing model failed")
	}
	afterAbortedClear := NewPinnedMinimalSkillsCacheWithPath(cachePath)
	if got := afterAbortedClear.Get(directModel); got != nil {
		t.Fatalf("reloaded after ClearIfGen without Commit = %#v, want nil", got)
	}
	if got := afterAbortedClear.Get(otherModel); !reflect.DeepEqual(got, entriesB) {
		t.Fatalf("reloaded after ClearIfGen disturbed other = %#v, want %#v", got, entriesB)
	}

	// Commit restores directModel; Invalidate clears it on disk and fences stale Reserve.
	if !reloaded.Commit(directModel, abortedGen, entriesA) {
		t.Fatal("Commit after ClearIfGen failed")
	}
	staleGen := reloaded.Reserve(directModel)
	reloaded.Invalidate(directModel)
	if reloaded.Commit(directModel, staleGen, entriesA) {
		t.Fatal("stale Commit after Invalidate succeeded")
	}
	afterInvalidate := NewPinnedMinimalSkillsCacheWithPath(cachePath)
	if got := afterInvalidate.Get(directModel); got != nil {
		t.Fatalf("reloaded after Invalidate(direct) = %#v, want nil", got)
	}
	if got := afterInvalidate.Get(otherModel); !reflect.DeepEqual(got, entriesB) {
		t.Fatalf("reloaded after Invalidate(direct) disturbed other = %#v, want %#v", got, entriesB)
	}

	// InvalidateAll clears persisted file to empty map.
	afterInvalidate.InvalidateAll()
	afterInvalidateAll := NewPinnedMinimalSkillsCacheWithPath(cachePath)
	if afterInvalidateAll.Get(directModel) != nil || afterInvalidateAll.Get(otherModel) != nil {
		t.Fatalf("reloaded after InvalidateAll left entries: direct=%#v other=%#v",
			afterInvalidateAll.Get(directModel), afterInvalidateAll.Get(otherModel))
	}

	// 2. Corrupt JSON, wrong version, oversized file, and symlinked file are ignored gracefully.
	for name, content := range map[string]string{
		"corrupt_json":  "{not valid json",
		"wrong_version": `{"version":99,"by_model":{"m":[{"name":"a"}]}}`,
		"oversized":     `{"version":1,"by_model":{"m":[{"name":"a","hint":"` + strings.Repeat("x", pinnedMinimalSkillsMaxFileBytes+64) + `"}]}}`,
	} {
		p := filepath.Join(t.TempDir(), "state", name+".json")
		if err := privatefs.WriteFile(p, []byte(content), false); err != nil {
			t.Fatal(err)
		}
		c := NewPinnedMinimalSkillsCacheWithPath(p)
		if c.Get("m") != nil {
			t.Fatalf("%s unexpectedly loaded entries", name)
		}
	}
	symTarget := filepath.Join(t.TempDir(), "state", "real.json")
	if err := privatefs.WriteFile(symTarget, raw, false); err != nil {
		t.Fatal(err)
	}
	symDir := filepath.Join(t.TempDir(), "state")
	if err := privatefs.EnsureDir(symDir); err != nil {
		t.Fatal(err)
	}
	symPath := filepath.Join(symDir, "link.json")
	if symlinkOrSkip(t, symTarget, symPath) {
		c := NewPinnedMinimalSkillsCacheWithPath(symPath)
		if c.Get(directModel) != nil {
			t.Fatalf("symlinked cache file was loaded unexpectedly")
		}
	}

	// 3. Concurrent mutations under -race keep disk state valid and consistent with final state.
	racePath := filepath.Join(t.TempDir(), "state", "race-pinned-skills.json")
	raceCache := NewPinnedMinimalSkillsCacheWithPath(racePath)
	var wg sync.WaitGroup
	for worker := range 6 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			model := fmt.Sprintf("localmodels-lib-w%d/M", id%3)
			for step := range 25 {
				switch step % 4 {
				case 0:
					g := raceCache.Reserve(model)
					raceCache.ClearIfGen(model, g)
					raceCache.Commit(model, g, []PiSkillEntry{{Name: "s", Hint: fmt.Sprintf("c-%d-%d", id, step)}})
				case 1:
					seedPinnedSkills(raceCache, model, []PiSkillEntry{{Name: "s", Hint: fmt.Sprintf("s-%d-%d", id, step)}})
				case 2:
					raceCache.Invalidate(model)
				case 3:
					_ = raceCache.Get(model)
				}
			}
		}(worker)
	}
	wg.Wait()

	finalEntries := []PiSkillEntry{{Name: "final", Hint: "Final persisted state"}}
	raceCache.InvalidateAll()
	seedPinnedSkills(raceCache, directModel, finalEntries)
	verified := NewPinnedMinimalSkillsCacheWithPath(racePath)
	if got := verified.Get(directModel); !reflect.DeepEqual(got, finalEntries) {
		t.Fatalf("post-race reloaded Get = %#v, want %#v", got, finalEntries)
	}
}

func TestReadAndDiscoverMinimalSkillsRejectSymlinks(t *testing.T) {
	t.Parallel()

	outside := t.TempDir()
	outsideSkillDir := filepath.Join(outside, "escaped")
	if err := os.MkdirAll(outsideSkillDir, 0o700); err != nil {
		t.Fatal(err)
	}
	outsideSkillFile := filepath.Join(outsideSkillDir, "SKILL.md")
	if err := os.WriteFile(outsideSkillFile, []byte("---\nname: escaped\ndescription: Secret outside file.\n---\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	ws := t.TempDir()
	writeSkillFixture(t, ws, "safe", "Safe skill.", time.Time{})
	symFileDir := filepath.Join(ws, ".agents", "skills", "sym-file")
	if err := os.MkdirAll(symFileDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if !symlinkOrSkip(t, outsideSkillFile, filepath.Join(symFileDir, "SKILL.md")) {
		return
	}
	if !symlinkOrSkip(t, outsideSkillDir, filepath.Join(ws, ".agents", "skills", "sym-dir")) {
		return
	}
	got := ReadPiMinimalSkills(ws)
	want := []PiSkillEntry{{Name: "safe", Hint: "Safe skill"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ReadPiMinimalSkills with symlinked skill = %#v, want %#v", got, want)
	}

	wsSymSkills := t.TempDir()
	if err := os.MkdirAll(filepath.Join(wsSymSkills, ".agents"), 0o700); err != nil {
		t.Fatal(err)
	}
	if !symlinkOrSkip(t, filepath.Join(ws, ".agents", "skills"), filepath.Join(wsSymSkills, ".agents", "skills")) {
		return
	}
	if got := ReadPiMinimalSkills(wsSymSkills); got != nil {
		t.Fatalf("symlinked .agents/skills = %#v, want nil", got)
	}

	wsSymAgents := t.TempDir()
	if !symlinkOrSkip(t, filepath.Join(ws, ".agents"), filepath.Join(wsSymAgents, ".agents")) {
		return
	}
	if got := ReadPiMinimalSkills(wsSymAgents); got != nil {
		t.Fatalf("symlinked .agents = %#v, want nil", got)
	}

	viewsRoot := t.TempDir()
	if err := os.MkdirAll(filepath.Join(viewsRoot, "sym-workspace"), 0o700); err != nil {
		t.Fatal(err)
	}
	if !symlinkOrSkip(t, ws, filepath.Join(viewsRoot, "sym-workspace", "workspace")) {
		return
	}
	realView := filepath.Join(outside, "real-view")
	writeSkillFixture(t, filepath.Join(realView, "workspace"), "escaped", "Outside view.", time.Time{})
	if !symlinkOrSkip(t, realView, filepath.Join(viewsRoot, "sym-view")) {
		return
	}
	if got := DiscoverCommonMinimalSkills(viewsRoot); got != nil {
		t.Fatalf("DiscoverCommonMinimalSkills with symlinked views/workspace = %#v, want nil", got)
	}
}

func TestPinnedMinimalSkillsReserveClearIfGenAndDedup(t *testing.T) {
	t.Parallel()

	const model = "localmodels-lib-qwen4/Qwen4-24K"
	cachePath := filepath.Join(t.TempDir(), "state", "pinned-minimal-skills.json")
	cache := NewPinnedMinimalSkillsCacheWithPath(cachePath)

	// Commit deduplicates duplicate skill names and skips blank names.
	seedPinnedSkills(cache, model, []PiSkillEntry{
		{Name: "  ", Hint: "Blank"},
		{Name: " alpha ", Hint: "First alpha"},
		{Name: "alpha", Hint: "Duplicate alpha"},
		{Name: "beta", Hint: "Beta"},
	})
	want := []PiSkillEntry{
		{Name: "alpha", Hint: "First alpha"},
		{Name: "beta", Hint: "Beta"},
	}
	if got := cache.Get(model); !reflect.DeepEqual(got, want) {
		t.Fatalf("deduplicated Commit Get = %#v, want %#v", got, want)
	}

	// Reserve preserves existing pin on memory and disk until ClearIfGen runs.
	gen1 := cache.Reserve(model)
	if got := cache.Get(model); !reflect.DeepEqual(got, want) {
		t.Fatalf("Reserve unexpectedly cleared in-memory pin: %#v", got)
	}
	if got := NewPinnedMinimalSkillsCacheWithPath(cachePath).Get(model); !reflect.DeepEqual(got, want) {
		t.Fatalf("Reserve unexpectedly cleared disk pin: %#v", got)
	}

	// A newer Reserve fences the older ClearIfGen so a superseded warmup cannot clear a live pin.
	gen2 := cache.Reserve(model)
	if cache.ClearIfGen(model, gen1) {
		t.Fatal("stale ClearIfGen succeeded, want false")
	}
	if got := cache.Get(model); !reflect.DeepEqual(got, want) {
		t.Fatalf("stale ClearIfGen cleared pin: %#v", got)
	}
	if !cache.ClearIfGen(model, gen2) {
		t.Fatal("active ClearIfGen failed, want true")
	}
	if got := cache.Get(model); got != nil {
		t.Fatalf("active ClearIfGen left in-memory pin: %#v", got)
	}
	if got := NewPinnedMinimalSkillsCacheWithPath(cachePath).Get(model); got != nil {
		t.Fatalf("active ClearIfGen left disk pin: %#v", got)
	}

	// Commit also deduplicates entries and loadPinnedMinimalSkillsFile deduplicates on reload.
	if !cache.Commit(model, gen2, []PiSkillEntry{
		{Name: "alpha", Hint: "A1"},
		{Name: "alpha", Hint: "A2"},
	}) {
		t.Fatal("Commit failed")
	}
	wantA := []PiSkillEntry{{Name: "alpha", Hint: "A1"}}
	if got := cache.Get(model); !reflect.DeepEqual(got, wantA) {
		t.Fatalf("Commit dedup = %#v, want %#v", got, wantA)
	}

	dupDiskPath := filepath.Join(t.TempDir(), "state", "dup-disk.json")
	dupJSON := `{"version":1,"by_model":{"localmodels-lib-qwen4/Qwen4-24K":[{"name":"alpha","hint":"A1"},{"name":"alpha","hint":"A2"},{"name":" ","hint":"bad"}]}}`
	if err := privatefs.WriteFile(dupDiskPath, []byte(dupJSON), false); err != nil {
		t.Fatal(err)
	}
	if got := NewPinnedMinimalSkillsCacheWithPath(dupDiskPath).Get(model); !reflect.DeepEqual(got, wantA) {
		t.Fatalf("disk reload dedup = %#v, want %#v", got, wantA)
	}

	// SplitPinnedPiMinimalSkills fails closed on duplicate names passed directly.
	ws := t.TempDir()
	writeSkillFixture(t, ws, "alpha", "A1.", time.Time{})
	if prefix, extra, ok := SplitPinnedPiMinimalSkills(ws, []PiSkillEntry{
		{Name: "alpha", Hint: "A1"},
		{Name: "alpha", Hint: "A1"},
	}); ok || prefix != "" || extra != "" {
		t.Fatalf("duplicate pinned names = (%q, %q, %t), want fail closed", prefix, extra, ok)
	}
}
