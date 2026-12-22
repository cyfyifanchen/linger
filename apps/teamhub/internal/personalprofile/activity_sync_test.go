package personalprofile

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestStyleThresholdMet(t *testing.T) {
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	recent := now.Add(-2 * 24 * time.Hour)
	stale := now.Add(-7 * 24 * time.Hour)

	cases := []struct {
		name       string
		count      int
		totalBytes int64
		lastSynced *time.Time
		want       bool
	}{
		{"below routine count", StyleMinCount - 1, StyleMinTotalBytes, &recent, false},
		{"below routine bytes", StyleMinCount, StyleMinTotalBytes - 1, &recent, false},
		{"meets routine threshold", StyleMinCount, StyleMinTotalBytes, &recent, true},
		{"initial scan meets weekly floor", StyleWeeklyMinCount, StyleWeeklyMinTotalBytes, nil, true},
		{"initial scan below weekly floor", StyleWeeklyMinCount - 1, StyleWeeklyMinTotalBytes, nil, false},
		{"weekly elapsed meets floor", StyleWeeklyMinCount, StyleWeeklyMinTotalBytes, &stale, true},
		{"weekly elapsed below byte floor", StyleWeeklyMinCount, StyleWeeklyMinTotalBytes - 1, &stale, false},
		{"recent does not trigger weekly floor", StyleWeeklyMinCount, StyleWeeklyMinTotalBytes, &recent, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := StyleThresholdMet(tc.count, tc.totalBytes, tc.lastSynced, now); got != tc.want {
				t.Fatalf("StyleThresholdMet(%d, %d, %v) = %v, want %v", tc.count, tc.totalBytes, tc.lastSynced, got, tc.want)
			}
		})
	}
}

func TestBuildStyleSampleTruncatesUTF8AndReversesToChronological(t *testing.T) {
	t0 := time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)
	// Input is newest-first as returned by SQL ORDER BY created_at DESC.
	// Use accented Latin (2-byte UTF-8) to exercise multibyte truncation.
	longAccented := strings.Repeat("\u00e9", 20) // 40 UTF-8 bytes
	msgs := []HumanStyleMessage{
		{ID: "m3", Body: longAccented, CreatedAt: t0.Add(2 * time.Hour), IsDirect: true},
		{ID: "m2", Body: "Please keep updates brief and structured.", CreatedAt: t0.Add(time.Hour), IsDirect: false},
		{ID: "m1", Body: "Oldest message that exceeds total budget.", CreatedAt: t0, IsDirect: true},
	}
	got := BuildStyleSample(msgs, 15, 32)
	if len(got) != 2 {
		t.Fatalf("len(BuildStyleSample) = %d, want 2: %+v", len(got), got)
	}
	if got[0].Context != "group" || !strings.HasPrefix(got[0].Text, "Please keep") {
		t.Fatalf("expected chronological oldest kept message first, got %+v", got[0])
	}
	if got[1].Context != "direct" || len(got[1].Text) > 15 || !strings.HasPrefix(got[1].Text, "\u00e9") {
		t.Fatalf("expected truncated newest direct message second, got %+v", got[1])
	}
}

func TestComputeNetMemoryDeltaHandlesLargeRevisionsProfileEchoAndRollbacks(t *testing.T) {
	ts := pgtype.Timestamptz{Time: time.Date(2026, 12, 3, 23, 0, 0, 0, time.UTC), Valid: true}

	// 1. Unrelated source='profile' echo after a daily edit must preserve the
	// daily career edit while subtracting the profile-originated preference edit.
	snapshots := []store.ListUserMemorySyncSnapshotsRow{
		{
			Version: 6, Source: "profile", Markdown: "v6", CreatedAt: ts,
			Sections: []byte(`{"profile":[{"text":"Ada","date":"2026-12-01"}],"career":[{"text":"Engineer at Beta","date":"2026-12-01"}]}`),
		},
		{
			Version: 7, Source: "daily", Markdown: "v7", CreatedAt: ts,
			Sections: []byte(`{"profile":[{"text":"Ada","date":"2026-12-01"}],"career":[{"text":"Staff engineer at Acme","date":"2026-12-02"}]}`),
		},
		{
			Version: 8, Source: "profile", Markdown: "v8", CreatedAt: ts,
			Sections: []byte(`{"profile":[{"text":"Ada","date":"2026-12-01"}],"career":[{"text":"Staff engineer at Acme","date":"2026-12-02"}],"communication_and_working_style":[{"text":"Prefers bullet summaries","date":"2026-12-03"}]}`),
		},
	}
	edits, consumed, md := ComputeNetMemoryDelta(snapshots, 6, "")
	if consumed != 8 || md != "v8" {
		t.Fatalf("consumed=%d md=%q, want 8/v8", consumed, md)
	}
	if len(edits) != 2 {
		t.Fatalf("expected 2 net career edits (delete Beta, add Acme) with profile echo subtracted, got %+v", edits)
	}
	if edits[0].Op != "delete" || edits[0].Section != "career" || edits[0].Old[0] != "Engineer at Beta" {
		t.Fatalf("unexpected delete edit: %+v", edits[0])
	}
	if edits[1].Op != "add" || edits[1].Section != "career" || edits[1].Text != "Staff engineer at Acme" {
		t.Fatalf("unexpected add edit: %+v", edits[1])
	}

	// 2. Partial rollback: v7 adds A, v8 adds B, v9 rolls back to v7.
	// Net snapshot diff between v6 and v9 preserves A and omits rolled-back B.
	partialRollback := []store.ListUserMemorySyncSnapshotsRow{
		{
			Version: 6, Source: "profile", Markdown: "v6", CreatedAt: ts,
			Sections: []byte(`{"interests":[]}`),
		},
		{
			Version: 9, Source: "rollback", Markdown: "v9", CreatedAt: ts,
			Sections: []byte(`{"interests":[{"text":"Enjoys bouldering","date":"2026-12-02"}]}`),
		},
	}
	rbEdits, rbConsumed, _ := ComputeNetMemoryDelta(partialRollback, 6, "")
	if rbConsumed != 9 || len(rbEdits) != 1 || rbEdits[0].Op != "add" || rbEdits[0].Text != "Enjoys bouldering" {
		t.Fatalf("partial rollback diff = %+v consumed=%d, want single surviving add", rbEdits, rbConsumed)
	}

	// 3. Cross-page full rollback (v26 restores v0): produces 0 edits and
	// advances cleanly to v26 without ever emitting rolled-back v1..v25 facts.
	fullRollback := []store.ListUserMemorySyncSnapshotsRow{
		{
			Version: 26, Source: "rollback", Markdown: "v26", CreatedAt: ts,
			Sections: []byte(`{}`),
		},
	}
	zeroEdits, fullConsumed, _ := ComputeNetMemoryDelta(fullRollback, 0, "Ada")
	if fullConsumed != 26 || len(zeroEdits) != 0 {
		t.Fatalf("full rollback diff = %+v consumed=%d, want empty/26", zeroEdits, fullConsumed)
	}

	// 4. Cold-start initialUserMemory seeding only the display name produces 0 edits.
	coldSeed := []store.ListUserMemorySyncSnapshotsRow{
		{
			Version: 1, Source: "daily", Markdown: "v1", CreatedAt: ts,
			Sections: []byte(`{"profile":[{"text":"Ada","date":"2026-12-01"}]}`),
		},
	}
	coldEdits, coldConsumed, _ := ComputeNetMemoryDelta(coldSeed, 0, "Ada")
	if coldConsumed != 1 || len(coldEdits) != 0 {
		t.Fatalf("cold-start name-only seed diff = %+v consumed=%d, want empty/1", coldEdits, coldConsumed)
	}

	// 5. Large single revision (e.g. 61+ raw edits collapsed into a 33-entry snapshot)
	// loses zero final entries when diffing snapshots.
	largeEntries := make([]userMemoryEntry, 0, 33)
	for i := range 33 {
		largeEntries = append(largeEntries, userMemoryEntry{Text: strings.Repeat("a", 80) + string(rune('A'+i%26)) + string(rune('0'+i/26)), Date: "2026-12-03"})
	}
	rawLarge, _ := json.Marshal(map[string][]userMemoryEntry{"interests": largeEntries})
	largeSnaps := []store.ListUserMemorySyncSnapshotsRow{
		{Version: 7, Source: "daily", Markdown: "v7", CreatedAt: ts, Sections: rawLarge},
	}
	largeEdits, largeConsumed, _ := ComputeNetMemoryDelta(largeSnaps, 0, "")
	if largeConsumed != 7 || len(largeEdits) != 33 {
		t.Fatalf("large snapshot diff emitted %d edits (consumed=%d), want all 33/7", len(largeEdits), largeConsumed)
	}
}

func TestEnforceActivitySyncPreservationGuards(t *testing.T) {
	baseline := validActivitySyncDoc()

	// 1. Style-only run: model omits Background (dropping verified Timeline)
	// and Preferences and changes Name -> Go restores Name, Background, Preferences.
	styleOnlyDropped := validActivitySyncDoc()
	styleOnlyDropped.Name = "Wrong Name"
	styleOnlyDropped.Background = Background{Points: []Point{}, Timeline: []TimelineEntry{}}
	styleOnlyDropped.Preferences = Module{Points: []Point{}}
	styleOnlyDropped.CommunicationStyle.Overview = "Warm and direct."

	preserved, err := enforceActivitySyncPreservation(ActivitySyncRequest{
		BaselineProfile: baseline,
		HumanMessages:   []StyleSampleMessage{{Context: "direct", CreatedAt: "2026-12-04T00:00:00Z", Text: "Keep it brief."}},
	}, styleOnlyDropped)
	if err != nil {
		t.Fatalf("style-only preservation returned unexpected error: %v", err)
	}
	if preserved.Name != baseline.Name || len(preserved.Background.Timeline) != 1 || preserved.Preferences.Overview != baseline.Preferences.Overview {
		t.Fatalf("expected Name, Background.Timeline, and Preferences restored on style-only run, got %+v", preserved)
	}
	if preserved.CommunicationStyle.Overview != "Warm and direct." {
		t.Fatalf("expected style update preserved, got %q", preserved.CommunicationStyle.Overview)
	}

	// 2. Memory-only run: model rewrites WritingStyle -> Go restores WritingStyle.
	memOnlyMutated := validActivitySyncDoc()
	memOnlyMutated.WritingStyle.Overview = "Invented poetic writing style."
	preservedMem, err := enforceActivitySyncPreservation(ActivitySyncRequest{
		BaselineProfile: baseline,
		MemoryDelta:     []MemoryDeltaEdit{{Op: "add", Section: "interests", Text: "Enjoys cycling"}},
	}, memOnlyMutated)
	if err != nil {
		t.Fatalf("memory-only preservation error: %v", err)
	}
	if preservedMem.WritingStyle.Overview != baseline.WritingStyle.Overview {
		t.Fatalf("expected WritingStyle preserved when HumanMessages is empty, got %q", preservedMem.WritingStyle.Overview)
	}

	// 3. Compaction run (Background.Overview > 700 B triggers compact=true):
	// model drops verified Background.Timeline without career/profile delete/replace -> REJECTED.
	longBgBase := validActivitySyncDoc()
	longBgBase.Background.Overview = strings.Repeat("Ada works on distributed systems. ", 25)
	if !EvaluateActivitySyncCapacity(longBgBase).Compact {
		t.Fatalf("expected compact=true for >700 B background overview")
	}
	droppedTimeline := longBgBase
	droppedTimeline.Background.Overview = "Ada works on distributed systems."
	droppedTimeline.Background.Timeline = []TimelineEntry{}
	if _, err := enforceActivitySyncPreservation(ActivitySyncRequest{
		BaselineProfile: longBgBase,
		MemoryDelta:     []MemoryDeltaEdit{{Op: "add", Section: "interests", Text: "Enjoys chess"}},
	}, droppedTimeline); err == nil {
		t.Fatalf("expected compaction dropping verified timeline without correction evidence to be rejected")
	}

	// 4. Targeted career deletion in MemoryDelta allows removing the timeline entry.
	if _, err := enforceActivitySyncPreservation(ActivitySyncRequest{
		BaselineProfile: longBgBase,
		MemoryDelta:     []MemoryDeltaEdit{{Op: "delete", Section: "career", Old: []string{"Engineer at Beta"}}},
	}, droppedTimeline); err != nil {
		t.Fatalf("expected timeline removal backed by career delete edit to succeed, got %v", err)
	}
}

func TestStyleUpdateTranslatesProtectedProseButKeepsVerifiedHistory(t *testing.T) {
	input := ActivitySyncRequest{OutputLanguage: "zh-CN", BaselineLanguage: "en", BaselineProfile: validActivitySyncDoc(), HumanMessages: []StyleSampleMessage{{Text: "A sample."}}}
	out := input.BaselineProfile
	candidate := validActivitySyncDoc()
	candidate.Preferences.Overview = "\u559c\u6b22\u7b80\u77ed\u7684\u6458\u8981\u3002"
	candidate.Background.Timeline[0].Role = "\u5de5\u7a0b\u5e08"
	modules := []string{"background", "preferences"}
	same := input
	same.OutputLanguage = same.BaselineLanguage
	if err := applyReadOnlyTranslations(same, &out, candidate, modules); err != nil || out.Preferences.Overview != input.BaselineProfile.Preferences.Overview || out.Background.Timeline[0].Role != input.BaselineProfile.Background.Timeline[0].Role {
		t.Fatalf("same-language update changed a protected module: %v", err)
	}
	legacy := input
	legacy.BaselineLanguage = ""
	if err := applyReadOnlyTranslations(legacy, &out, candidate, []string{"preferences"}); err != nil || out.Preferences.Overview != candidate.Preferences.Overview || out.Background.Timeline[0].Role != input.BaselineProfile.Background.Timeline[0].Role {
		t.Fatalf("legacy update did not respect translated modules: %v", err)
	}
	out = input.BaselineProfile
	// The model's list cannot suppress part of a known language switch.
	if err := applyReadOnlyTranslations(input, &out, candidate, nil); err != nil {
		t.Fatal(err)
	}
	if out.Preferences.Overview != candidate.Preferences.Overview || out.Background.Timeline[0].Role != candidate.Background.Timeline[0].Role {
		t.Fatal("retained prose was not translated")
	}
	for _, change := range []func(*Document){
		func(d *Document) { d.Background.Timeline[0].Organization = "Other" },
		func(d *Document) { d.Background.Timeline[0].Period = "2010" },
		func(d *Document) { d.Background.Timeline = nil },
		func(d *Document) { d.Preferences.Overview = "" },
		func(d *Document) { d.Preferences.Points = []Point{{Title: "Extra", Text: "Invented."}} },
	} {
		invalid := validActivitySyncDoc()
		change(&invalid)
		out = input.BaselineProfile
		if err := applyReadOnlyTranslations(input, &out, invalid, modules); err == nil {
			t.Fatal("accepted a structural or identity change as a translation")
		}
	}
}

func TestHTTPGeneratorSyncFromActivity(t *testing.T) {
	baseline := validActivitySyncDoc()
	updated := validActivitySyncDoc()
	updated.Background.Overview = "Ada is a Staff Engineer at Acme leading backend architecture."
	updated.WritingStyle.Overview = "\u53e5\u5b50\u7b80\u77ed\uff0c\u7ed3\u6784\u6e05\u6670\u3002"

	var gotSchemaName string
	var gotInstructions string
	var gotInput string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Instructions string `json:"instructions"`
			Input        string `json:"input"`
			Output       struct {
				Name string `json:"name"`
			} `json:"output"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatalf("decode request: %v", err)
		}
		gotSchemaName = body.Output.Name
		gotInstructions = body.Instructions
		gotInput = body.Input
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"model": "test-model",
			"output": map[string]any{
				"changed":              true,
				"change_summary":       "Updated current company and role.",
				"translated_read_only": []string{"writing_style"},
				"profile":              updated,
			},
		})
	}))
	defer server.Close()

	client, err := roomagent.NewModelCallClient(server.URL, "secret")
	if err != nil {
		t.Fatalf("NewModelCallClient error: %v", err)
	}
	gen := NewHTTPGenerator(client, 30*time.Second)
	res, err := gen.SyncFromActivity(context.Background(), ActivitySyncRequest{
		TenantID:           "t1",
		OwnerActorID:       "a1",
		RevisionID:         "rev_1",
		OutputLanguage:     "zh-CN",
		BaselineLanguage:   "en",
		SubjectDisplayName: "Ada",
		BaselineProfile:    baseline,
		MemoryDelta: []MemoryDeltaEdit{
			{Op: "replace", Section: "career", Old: []string{"Engineer at Beta"}, Text: "Staff Engineer at Acme"},
		},
	})
	if err != nil {
		t.Fatalf("SyncFromActivity error: %v", err)
	}
	if gotSchemaName != "personal_profile_activity_sync" {
		t.Fatalf("schema_name = %q, want personal_profile_activity_sync", gotSchemaName)
	}
	if !strings.Contains(gotInstructions, "selected output language is zh-CN") || !strings.Contains(gotInstructions, "translate the entire existing Profile into zh-CN") ||
		!strings.Contains(gotInstructions, "write the entire Profile in the selected language") ||
		strings.Contains(gotInstructions, "Write all Profile text in English") {
		t.Fatal("activity sync did not use the owner's language")
	}
	if !strings.Contains(gotInstructions, "Personal Profile incremental activity sync") {
		t.Fatalf("expected activity-sync.md instructions, got %q", gotInstructions[:min(80, len(gotInstructions))])
	}
	var parsedInput struct {
		Capacity ActivitySyncCapacity `json:"capacity"`
	}
	if err := json.Unmarshal([]byte(gotInput), &parsedInput); err != nil {
		t.Fatalf("unmarshal model input: %v", err)
	}
	if parsedInput.Capacity.TargetBytes != ActivitySyncTargetBytes || parsedInput.Capacity.MaxBytes != ActivitySyncMaxBytes || parsedInput.Capacity.Compact {
		t.Fatalf("unexpected capacity in model input: %+v", parsedInput.Capacity)
	}
	if !res.Changed || res.Profile.Background.Overview != updated.Background.Overview || res.Profile.WritingStyle.Overview != updated.WritingStyle.Overview {
		t.Fatalf("unexpected sync result: %+v", res)
	}
}

func TestEvaluateActivitySyncCapacity(t *testing.T) {
	base := validActivitySyncDoc()
	capBase := EvaluateActivitySyncCapacity(base)
	if capBase.Compact || len(capBase.OverBudgetModules) != 0 {
		t.Fatalf("expected compact=false for small doc, got %+v", capBase)
	}

	overPoints := validActivitySyncDoc()
	overPoints.Preferences.Points = []Point{
		{Title: "P1", Text: "One"},
		{Title: "P2", Text: "Two"},
		{Title: "P3", Text: "Three"},
		{Title: "P4", Text: "Four"},
	}
	overPoints.Background.Points = []Point{{Title: "Extra", Text: "Should be folded"}}
	capOverPoints := EvaluateActivitySyncCapacity(overPoints)
	if !capOverPoints.Compact {
		t.Fatalf("expected compact=true when points exceed limits, got %+v", capOverPoints)
	}
	if !strings.Contains(strings.Join(capOverPoints.OverBudgetModules, ","), "background") ||
		!strings.Contains(strings.Join(capOverPoints.OverBudgetModules, ","), "preferences") {
		t.Fatalf("expected background and preferences in OverBudgetModules, got %+v", capOverPoints.OverBudgetModules)
	}

	overBytes := largeActivitySyncDoc(100) // > 10 KiB
	capOverBytes := EvaluateActivitySyncCapacity(overBytes)
	if !capOverBytes.Compact || capOverBytes.CurrentBytes <= ActivitySyncTargetBytes {
		t.Fatalf("expected compact=true over byte target, got %+v", capOverBytes)
	}

	// Channel-scoped capacity omits read-only modules so the model is never told
	// to compact modules that enforceActivitySyncPreservation will restore.
	overAll := validActivitySyncDoc()
	overAll.Background.Points = []Point{{Title: "Extra", Text: "Should fold"}}
	overAll.Preferences.Points = []Point{
		{Title: "P1", Text: "1"}, {Title: "P2", Text: "2"}, {Title: "P3", Text: "3"}, {Title: "P4", Text: "4"},
	}
	overAll.WritingStyle.Points = []Point{
		{Title: "W1", Text: "1"}, {Title: "W2", Text: "2"}, {Title: "W3", Text: "3"}, {Title: "W4", Text: "4"},
	}
	styleOnlyCap := evaluateActivitySyncCapacityForChannels(overAll, false, true)
	if strings.Join(styleOnlyCap.OverBudgetModules, ",") != "writing_style" {
		t.Fatalf("style-only OverBudgetModules = %v, want [writing_style]", styleOnlyCap.OverBudgetModules)
	}
	memOnlyCap := evaluateActivitySyncCapacityForChannels(overAll, true, false)
	if strings.Join(memOnlyCap.OverBudgetModules, ",") != "background,preferences" {
		t.Fatalf("memory-only OverBudgetModules = %v, want [background preferences]", memOnlyCap.OverBudgetModules)
	}
}

func TestHTTPGeneratorSyncFromActivityColdStartStrippedToEmptyReturnsUnchanged(t *testing.T) {
	baseline := emptyProfileDocument("Ada")
	writingOnly := emptyProfileDocument("Ada")
	writingOnly.WritingStyle.Overview = "Invented writing style from memory_delta alone."

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"model": "test-model",
			"output": map[string]any{
				"changed":        true,
				"change_summary": "Added writing style.",
				"profile":        writingOnly,
			},
		})
	}))
	defer server.Close()

	client, err := roomagent.NewModelCallClient(server.URL, "secret")
	if err != nil {
		t.Fatalf("NewModelCallClient error: %v", err)
	}
	gen := NewHTTPGenerator(client, 30*time.Second)
	res, err := gen.SyncFromActivity(context.Background(), ActivitySyncRequest{
		TenantID:           "t1",
		OwnerActorID:       "a1",
		RevisionID:         "",
		SubjectDisplayName: "Ada",
		BaselineProfile:    baseline,
		MemoryDelta:        []MemoryDeltaEdit{{Op: "add", Section: "interests", Text: "Mentions hiking"}},
	})
	if err != nil {
		t.Fatalf("expected stripped cold-start output to downgrade cleanly to changed=false, got error: %v", err)
	}
	if res.Changed {
		t.Fatalf("expected Changed=false when cold-start output is stripped empty, got %+v", res)
	}
}

func TestValidateActivitySyncBudget(t *testing.T) {
	base := validActivitySyncDoc()

	// Normal update within 12 KiB passes.
	okNext := validActivitySyncDoc()
	okNext.Preferences.Points = []Point{
		{Title: "P1", Text: "One"},
		{Title: "P2", Text: "Two"},
		{Title: "P3", Text: "Three"},
	}
	if err := validateActivitySyncBudget(base, okNext); err != nil {
		t.Fatalf("expected valid update within budget, got %v", err)
	}

	// Growing past 3 points in a module is rejected.
	tooManyPoints := okNext
	tooManyPoints.Preferences.Points = append(tooManyPoints.Preferences.Points, Point{Title: "P4", Text: "Four"})
	if err := validateActivitySyncBudget(base, tooManyPoints); err == nil {
		t.Fatalf("expected error when module points exceed %d", ActivitySyncMaxModulePoints)
	}

	// Growing past ActivitySyncMaxBytes from a normal baseline is rejected.
	bloated := largeActivitySyncDoc(125) // > 12 KiB
	if err := validateActivitySyncBudget(base, bloated); err == nil {
		t.Fatalf("expected error when rendered output exceeds %d bytes", ActivitySyncMaxBytes)
	}

	// An existing manually-edited/imported Profile already above ActivitySyncMaxBytes
	// may shrink or keep its size, but automated sync cannot grow it further.
	largeBase := largeActivitySyncDoc(130) // > 13 KiB
	largeBase.Preferences.Points = []Point{
		{Title: "P1", Text: "One"},
		{Title: "P2", Text: "Two"},
		{Title: "P3", Text: "Three"},
		{Title: "P4", Text: "Four"},
	}
	shrunk := largeActivitySyncDoc(120)
	shrunk.Preferences.Points = largeBase.Preferences.Points[:3]
	if err := validateActivitySyncBudget(largeBase, shrunk); err != nil {
		t.Fatalf("expected shrinking an already-large baseline to succeed, got %v", err)
	}
	grewFurther := largeBase
	grewFurther.Preferences.Overview += " Added even more uncompacted text."
	if err := validateActivitySyncBudget(largeBase, grewFurther); err == nil {
		t.Fatalf("expected error when growing an already-over-budget baseline")
	}
}

func largeActivitySyncDoc(repeatsPerModule int) Document {
	doc := validActivitySyncDoc()
	chunk := strings.Repeat("Detailed observed context sentence. ", repeatsPerModule)
	doc.CommunicationStyle.Overview = chunk
	doc.WorkingStyle.Overview = chunk
	doc.Preferences.Overview = chunk
	doc.WritingStyle.Overview = chunk
	return doc
}

func TestHTTPGeneratorSyncFromActivityRejectsOverBudgetOutput(t *testing.T) {
	baseline := validActivitySyncDoc()
	bloated := validActivitySyncDoc()
	bloated.WorkingStyle.Points = []Point{
		{Title: "P1", Text: "One"},
		{Title: "P2", Text: "Two"},
		{Title: "P3", Text: "Three"},
		{Title: "P4", Text: "Four"},
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"model": "test-model",
			"output": map[string]any{
				"changed":        true,
				"change_summary": "Added four working style points.",
				"profile":        bloated,
			},
		})
	}))
	defer server.Close()

	client, err := roomagent.NewModelCallClient(server.URL, "secret")
	if err != nil {
		t.Fatalf("NewModelCallClient error: %v", err)
	}
	gen := NewHTTPGenerator(client, 30*time.Second)
	_, err = gen.SyncFromActivity(context.Background(), ActivitySyncRequest{
		TenantID:           "t1",
		OwnerActorID:       "a1",
		RevisionID:         "rev_1",
		SubjectDisplayName: "Ada",
		BaselineProfile:    baseline,
		MemoryDelta:        []MemoryDeltaEdit{{Op: "add", Section: "career", Text: "Promoted"}},
	})
	if err == nil {
		t.Fatalf("expected SyncFromActivity to reject over-budget output")
	}
}

func validActivitySyncDoc() Document {
	return Document{
		Name: "Ada",
		Background: Background{
			Overview: "Ada is an engineer at Beta.",
			Points:   []Point{},
			Timeline: []TimelineEntry{
				{Kind: TimelineKindEmployment, Period: "Present", Organization: "Beta", Role: "Engineer", Details: []string{}},
			},
		},
		CommunicationStyle: Module{Overview: "Direct and clear.", Points: []Point{}},
		WorkingStyle:       Module{Overview: "Iterative and pragmatic.", Points: []Point{}},
		Preferences:        Module{Overview: "Prefers concise summaries.", Points: []Point{}},
		WritingStyle:       Module{Overview: "Short, structured sentences.", Points: []Point{}},
	}
}
