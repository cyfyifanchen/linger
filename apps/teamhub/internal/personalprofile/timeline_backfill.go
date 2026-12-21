package personalprofile

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	timelineBackfillKind           = "personal_profile.timeline_backfill"
	timelineBackfillMaxAttempts    = 2
	timelineBackfillPriority       = 4
	timelineBackfillTimeout        = roomagent.ModelCallWait + time.Minute
	timelineBackfillCallTimeout    = 90 * time.Second
	timelineBackfillBuildWaitDelay = 2 * time.Minute
	timelineBackfillWaitMax        = 2 * time.Hour
	timelineBackfillCooldown       = 24 * time.Hour
	timelineBackfillSweepLimit     = 50
)

// ErrTimelineBackfillDeferred reports that at least one entry was genuinely
// ambiguous so the legacy revision is left untouched.
var ErrTimelineBackfillDeferred = errors.New("personal profile timeline backfill deferred")

var (
	timelineYearRe    = regexp.MustCompile(`\d{4}`)
	timelinePresentRe = regexp.MustCompile(`(?i)\bpresent\b`)
	timelineEndOnlyRe = regexp.MustCompile(`^\s*[–—-]\s*\d{4}`)
)

// TimelineBackfillRequest supplies one legacy Profile's background for
// index-referenced timeline classification.
type TimelineBackfillRequest struct {
	TenantID, OwnerActorID, RevisionID string
	Name, BackgroundOverview           string
	Timeline                           []TimelineEntry
}

// TimelineBackfiller classifies legacy untyped timeline entries.
type TimelineBackfiller interface {
	BackfillTimeline(ctx context.Context, input TimelineBackfillRequest) ([]TimelineEntry, error)
}

// TimelineBackfillArgs queues timeline backfill for one legacy revision.
type TimelineBackfillArgs struct {
	TenantID     string `json:"tenant_id"`
	OwnerActorID string `json:"owner_actor_id"`
	RevisionID   string `json:"revision_id"`
}

// Kind names the River job.
func (TimelineBackfillArgs) Kind() string { return timelineBackfillKind }

// InsertOpts deduplicates unfinished and retrying jobs across dates at the
// lowest River priority so background backfill yields to interactive Profile
// generations on QueueGeneration; terminal cooldown is enforced in SQL against
// finalized_at.
func (TimelineBackfillArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       jobs.QueueGeneration,
		Priority:    timelineBackfillPriority,
		MaxAttempts: timelineBackfillMaxAttempts,
		UniqueOpts:  jobs.UniqueUnfinishedOrRetrying,
	}
}

// NeedsTimelineBackfill reports whether any timeline entry lacks a kind.
func NeedsTimelineBackfill(doc Document) bool {
	for _, entry := range doc.Background.Timeline {
		if strings.TrimSpace(entry.Kind) == "" {
			return true
		}
	}
	return false
}

// HasTimelineBackfiller reports whether a TimelineBackfiller is configured.
func (s *Service) HasTimelineBackfiller() bool { return s.timelineBackfiller != nil }

// AddTimelineBackfillWorker registers the legacy timeline backfill worker.
func AddTimelineBackfillWorker(workers *river.Workers, service *Service) {
	river.AddWorker(workers, &timelineBackfillWorker{service: service})
}

type timelineBackfillWorker struct {
	river.WorkerDefaults[TimelineBackfillArgs]
	service *Service
}

func (w *timelineBackfillWorker) Timeout(*river.Job[TimelineBackfillArgs]) time.Duration {
	return timelineBackfillTimeout
}

func (w *timelineBackfillWorker) Work(ctx context.Context, job *river.Job[TimelineBackfillArgs]) error {
	return w.service.runTimelineBackfill(ctx, job.Args, job.CreatedAt)
}

// EnqueuePendingTimelineBackfills queues backfill for online Another Me owners
// with untyped timelines, excluding active builds and in-cooldown revisions.
func (s *Service) EnqueuePendingTimelineBackfills(ctx context.Context) error {
	if s.timelineBackfiller == nil {
		return nil
	}
	targets, err := store.New(s.pool).ListPendingPersonalProfileTimelineBackfills(ctx, store.ListPendingPersonalProfileTimelineBackfillsParams{
		FreshnessSeconds: agentregistry.LocalComputerObservationFreshness.Seconds(),
		CooldownSeconds:  timelineBackfillCooldown.Seconds(),
		BatchLimit:       timelineBackfillSweepLimit,
	})
	if err != nil || len(targets) == 0 {
		return err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	for _, target := range targets {
		if err := jobs.InsertTx(ctx, tx, TimelineBackfillArgs{
			TenantID: target.TenantID, OwnerActorID: target.OwnerActorID, RevisionID: target.RevisionID,
		}, nil); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

func (s *Service) runTimelineBackfill(ctx context.Context, args TimelineBackfillArgs, createdAt time.Time) error {
	if s.timelineBackfiller == nil {
		return river.JobCancel(errors.New("timeline backfiller is not configured"))
	}
	currentID, err := s.currentRevisionID(ctx, args.TenantID, args.OwnerActorID)
	if err != nil || currentID == "" || currentID != args.RevisionID {
		return err
	}
	if building, err := buildingSince(ctx, s.pool, args.TenantID, args.OwnerActorID); err != nil {
		return err
	} else if building != nil {
		return snoozeOrCancelBackfill(createdAt, timelineBackfillBuildWaitDelay, errors.New("profile build in progress"))
	}
	current, err := loadRevision(ctx, s.pool, args.TenantID, args.OwnerActorID, args.RevisionID)
	if errors.Is(err, ErrNotFound) {
		return nil
	}
	if err != nil || current.PromptVersion == HumanEditPromptVersion || !NeedsTimelineBackfill(current.Profile) {
		return err
	}

	updated, err := s.timelineBackfiller.BackfillTimeline(ctx, TimelineBackfillRequest{
		TenantID: args.TenantID, OwnerActorID: args.OwnerActorID, RevisionID: args.RevisionID,
		Name: current.Profile.Name, BackgroundOverview: current.Profile.Background.Overview,
		Timeline: current.Profile.Background.Timeline,
	})
	if errors.Is(err, roomagent.ErrModelCallComputerOffline) || errors.Is(err, roomagent.ErrModelCallPending) {
		return snoozeOrCancelBackfill(createdAt, jobs.ComputerOfflineRetryDelay, err)
	}
	if errors.Is(err, ErrTimelineBackfillDeferred) {
		slog.Default().Info("personal_profile.timeline_backfill_deferred",
			"tenant_id", args.TenantID, "owner_actor_id", args.OwnerActorID, "revision_id", args.RevisionID)
		return river.JobCancel(err)
	}
	if err != nil {
		slog.Default().Warn("personal_profile.timeline_backfill_failed",
			"tenant_id", args.TenantID, "owner_actor_id", args.OwnerActorID, "revision_id", args.RevisionID, "error", err)
		return err
	}
	validated, err := validateBackfilledTimeline(updated)
	if err != nil {
		return err
	}
	return s.commitBackfilledTimeline(ctx, args, createdAt, validated)
}

func snoozeOrCancelBackfill(createdAt time.Time, delay time.Duration, reason error) error {
	if !createdAt.IsZero() && time.Since(createdAt) >= timelineBackfillWaitMax {
		return river.JobCancel(reason)
	}
	return river.JobSnooze(delay)
}

func (s *Service) commitBackfilledTimeline(ctx context.Context, args TimelineBackfillArgs, createdAt time.Time, updated []TimelineEntry) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	currentID, err := lockCurrentRevision(ctx, tx, args.TenantID, args.OwnerActorID)
	if err != nil || currentID == "" || currentID != args.RevisionID {
		return err
	}
	if building, err := buildingSince(ctx, tx, args.TenantID, args.OwnerActorID); err != nil {
		return err
	} else if building != nil {
		return snoozeOrCancelBackfill(createdAt, timelineBackfillBuildWaitDelay, errors.New("profile build started during backfill"))
	}
	current, err := loadRevision(ctx, tx, args.TenantID, args.OwnerActorID, currentID)
	if errors.Is(err, ErrNotFound) {
		return nil
	}
	if err != nil || current.PromptVersion == HumanEditPromptVersion || !NeedsTimelineBackfill(current.Profile) {
		return err
	}
	if len(updated) == 0 && strings.TrimSpace(current.Profile.Background.Overview) == "" && len(current.Profile.Background.Points) == 0 {
		return river.JobCancel(errors.New("timeline backfill would leave background module empty"))
	}
	merged := current.Profile
	merged.Background.Timeline = updated
	normalized, err := NormalizeDocument(merged)
	if err != nil || bytes.Equal(CanonicalJSON(current.Profile), CanonicalJSON(normalized)) {
		return err
	}
	if _, published, err := publishRevision(ctx, tx, args.TenantID, args.OwnerActorID, currentID, normalized, revisionOptions{
		promptVersion: PromptVersion, language: current.Language, sourceApps: current.SourceApps,
	}); err != nil || !published {
		return err
	}
	return tx.Commit(ctx)
}

type timelineBackfillDecision struct {
	Index         int    `json:"index"`
	Action        string `json:"action"`
	Kind          string `json:"kind"`
	Reason        string `json:"reason"`
	FoldIntoIndex int    `json:"fold_into_index"`
	FoldDetail    string `json:"fold_detail"`
}

func applyTimelineBackfillDecisions(input []TimelineEntry, decisions []timelineBackfillDecision) ([]TimelineEntry, error) {
	if len(decisions) != len(input) {
		return nil, fmt.Errorf("timeline backfill decisions count=%d want %d", len(decisions), len(input))
	}
	seen := make([]bool, len(input))
	byIndex := make([]timelineBackfillDecision, len(input))
	for _, d := range decisions {
		if d.Index < 0 || d.Index >= len(input) || seen[d.Index] {
			return nil, fmt.Errorf("invalid or duplicate timeline backfill index %d", d.Index)
		}
		seen[d.Index], byIndex[d.Index] = true, d
	}

	deferred := false
	for i, d := range byIndex {
		existingKind := normalizeExistingTimelineKind(input[i].Kind)
		kind := strings.ToLower(strings.TrimSpace(d.Kind))
		reason, foldDetail := strings.TrimSpace(d.Reason), strings.TrimSpace(d.FoldDetail)
		switch strings.TrimSpace(d.Action) {
		case "keep":
			if (kind != TimelineKindEmployment && kind != TimelineKindEducation) ||
				(existingKind != "" && kind != existingKind) || reason != "" || d.FoldIntoIndex != -1 || foldDetail != "" {
				return nil, fmt.Errorf("invalid keep decision at index %d", i)
			}
		case "remove":
			if existingKind != "" || kind != "" || !slices.Contains([]string{"paper_or_project", "conference_or_event", "client_or_vendor", "other_non_affiliation"}, reason) {
				return nil, fmt.Errorf("invalid remove decision at index %d", i)
			}
			if d.FoldIntoIndex != -1 {
				if reason != "paper_or_project" && reason != "client_or_vendor" {
					return nil, fmt.Errorf("disallowed fold reason %q at index %d", reason, i)
				}
				if d.FoldIntoIndex < 0 || d.FoldIntoIndex >= len(input) || d.FoldIntoIndex == i || strings.TrimSpace(byIndex[d.FoldIntoIndex].Action) != "keep" {
					return nil, fmt.Errorf("invalid fold target %d at index %d", d.FoldIntoIndex, i)
				}
				v := &documentValidator{}
				v.line(fmt.Sprintf("decisions[%d].fold_detail", i), foldDetail, 1, 500)
				if v.err != nil {
					return nil, v.err
				}
			} else if foldDetail != "" {
				return nil, fmt.Errorf("stray fold_detail at index %d", i)
			}
		case "defer":
			if existingKind != "" || kind != "" || reason != "ambiguous" || d.FoldIntoIndex != -1 || foldDetail != "" {
				return nil, fmt.Errorf("invalid defer decision at index %d", i)
			}
			deferred = true
		default:
			return nil, fmt.Errorf("unknown action %q at index %d", d.Action, i)
		}
	}
	if deferred {
		return nil, ErrTimelineBackfillDeferred
	}

	posByInput := make(map[int]int, len(input))
	kept := make([]TimelineEntry, 0, len(input))
	for i, d := range byIndex {
		if strings.TrimSpace(d.Action) != "keep" {
			continue
		}
		entry := input[i]
		entry.Kind = strings.ToLower(strings.TrimSpace(d.Kind))
		entry.Details = slices.Clone(input[i].Details)
		if entry.Details == nil {
			entry.Details = []string{}
		}
		posByInput[i] = len(kept)
		kept = append(kept, entry)
	}
	pendingFolds := make(map[int][]string)
	for _, d := range byIndex {
		if strings.TrimSpace(d.Action) != "remove" || d.FoldIntoIndex < 0 {
			continue
		}
		pos, detail := posByInput[d.FoldIntoIndex], strings.TrimSpace(d.FoldDetail)
		if slices.Contains(kept[pos].Details, detail) || slices.Contains(pendingFolds[pos], detail) {
			continue
		}
		pendingFolds[pos] = append(pendingFolds[pos], detail)
	}
	for pos, additions := range pendingFolds {
		if len(kept[pos].Details)+len(additions) > maxTimelineDetails {
			return nil, ErrTimelineBackfillDeferred
		}
	}
	for pos, additions := range pendingFolds {
		kept[pos].Details = append(kept[pos].Details, additions...)
	}
	return validateBackfilledTimeline(sortTimelineNewestFirst(kept))
}

func normalizeExistingTimelineKind(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case TimelineKindEmployment, "work":
		return TimelineKindEmployment
	case TimelineKindEducation:
		return TimelineKindEducation
	default:
		return ""
	}
}

func validateBackfilledTimeline(entries []TimelineEntry) ([]TimelineEntry, error) {
	v := &documentValidator{}
	normalized := v.timeline("background.timeline", entries)
	if v.err != nil {
		return nil, v.err
	}
	for i, entry := range normalized {
		if entry.Kind != TimelineKindEmployment && entry.Kind != TimelineKindEducation {
			return nil, &DocumentError{Code: DocumentInvalid, Field: fmt.Sprintf("background.timeline[%d].kind", i)}
		}
	}
	return normalized, nil
}

// sortTimelineNewestFirst matches apps/web/src/features/wiki/wiki-profile-timeline.ts
// so reading and editor views order entries identically.
func sortTimelineNewestFirst(entries []TimelineEntry) []TimelineEntry {
	const (
		maxRank = 1<<30 - 1
		minRank = -1 << 30
	)
	type key struct {
		kindRank  int
		tier      int
		primary   int
		secondary int
	}
	keyOf := func(e TimelineEntry) key {
		rank := 2
		switch e.Kind {
		case TimelineKindEmployment:
			rank = 0
		case TimelineKindEducation:
			rank = 1
		}
		trimmed := sanitizeTimelinePeriod(e.Period)
		rawYears := timelineYearRe.FindAllString(trimmed, -1)
		years := make([]int, 0, len(rawYears))
		for _, y := range rawYears {
			if n, err := strconv.Atoi(y); err == nil {
				years = append(years, n)
			}
		}
		if timelinePresentRe.MatchString(trimmed) {
			primary := maxRank
			if len(years) > 0 {
				primary = years[0]
			}
			return key{rank, 2, primary, 0}
		}
		if len(years) == 0 {
			return key{rank, 0, minRank, minRank}
		}
		if len(years) >= 2 {
			return key{rank, 1, years[len(years)-1], years[0]*10 + 1}
		}
		tie := 1
		if timelineEndOnlyRe.MatchString(trimmed) {
			tie = 0
		}
		return key{rank, 1, years[0], years[0]*10 + tie}
	}
	out := slices.Clone(entries)
	slices.SortStableFunc(out, func(a, b TimelineEntry) int {
		ka, kb := keyOf(a), keyOf(b)
		if c := cmp.Compare(ka.kindRank, kb.kindRank); c != 0 {
			return c
		}
		if c := cmp.Compare(kb.tier, ka.tier); c != 0 {
			return c
		}
		if c := cmp.Compare(kb.primary, ka.primary); c != 0 {
			return c
		}
		return cmp.Compare(kb.secondary, ka.secondary)
	})
	return out
}

func timelineBackfillSchema() map[string]any {
	return map[string]any{
		"type":                 "object",
		"additionalProperties": false,
		"required":             []string{"decisions"},
		"properties": map[string]any{
			"decisions": map[string]any{
				"type": "array",
				"items": map[string]any{
					"type":                 "object",
					"additionalProperties": false,
					"required":             []string{"action", "fold_detail", "fold_into_index", "index", "kind", "reason"},
					"properties": map[string]any{
						"index":           map[string]any{"type": "integer"},
						"action":          map[string]any{"type": "string", "enum": []string{"keep", "remove", "defer"}},
						"kind":            map[string]any{"type": "string", "enum": []string{"", TimelineKindEmployment, TimelineKindEducation}},
						"reason":          map[string]any{"type": "string", "enum": []string{"", "paper_or_project", "conference_or_event", "client_or_vendor", "other_non_affiliation", "ambiguous"}},
						"fold_into_index": map[string]any{"type": "integer"},
						"fold_detail":     map[string]any{"type": "string"},
					},
				},
			},
		},
	}
}

// BackfillTimeline runs one lightweight structured model call on the owner's
// Another Me Runtime to classify legacy timeline entries by input index, then
// reconstructs and sorts kept entries deterministically in Go.
func (g *HTTPGenerator) BackfillTimeline(ctx context.Context, input TimelineBackfillRequest) ([]TimelineEntry, error) {
	type indexedEntry struct {
		Index int `json:"index"`
		TimelineEntry
	}
	indexed := make([]indexedEntry, len(input.Timeline))
	for i, entry := range input.Timeline {
		if entry.Details == nil {
			entry.Details = []string{}
		}
		indexed[i] = indexedEntry{Index: i, TimelineEntry: entry}
	}
	encodedInput, err := json.Marshal(struct {
		Name               string         `json:"name"`
		BackgroundOverview string         `json:"background_overview"`
		Timeline           []indexedEntry `json:"timeline"`
	}{input.Name, input.BackgroundOverview, indexed})
	if err != nil {
		return nil, err
	}
	timeout := timelineBackfillCallTimeout
	if g.timeout > 0 && g.timeout < timeout {
		timeout = g.timeout
	}
	output, _, err := g.models.Structured(ctx, roomagent.ModelCallRequest{
		Kind:         roomagent.KindProfile,
		Key:          "profile_timeline_backfill:" + input.RevisionID,
		Owner:        roomagent.ModelCallOwner{TenantID: input.TenantID, OwnerActorID: input.OwnerActorID},
		Effort:       roomagent.EffortLow,
		Instructions: promptFile("timeline-backfill.md"),
		Input:        string(encodedInput),
		Timeout:      timeout,
	}, "personal_profile_timeline_backfill", timelineBackfillSchema())
	if err != nil {
		return nil, errors.Join(ErrGeneratorUnavailable, err)
	}
	var raw struct {
		Decisions []timelineBackfillDecision `json:"decisions"`
	}
	decoder := json.NewDecoder(bytes.NewReader(output))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&raw); err != nil {
		return nil, fmt.Errorf("invalid timeline backfill output: %w", err)
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return nil, errors.New("invalid timeline backfill output: trailing content")
	}
	if raw.Decisions == nil {
		return nil, errors.New("invalid timeline backfill output: missing decisions")
	}
	return applyTimelineBackfillDecisions(input.Timeline, raw.Decisions)
}
