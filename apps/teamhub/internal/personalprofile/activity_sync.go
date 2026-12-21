package personalprofile

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// ActivitySyncPromptVersion identifies Profile Revisions published by
// dual-channel activity sync (memory.md deltas + Human style message samples).
const ActivitySyncPromptVersion = "activity-sync-v1"

// Dual-channel activity sync thresholds and bounds.
const (
	// StyleMinMessageBytes is the language-agnostic minimum trimmed UTF-8 byte
	// length for a Human message to count as substantive style evidence.
	StyleMinMessageBytes = 24
	// StyleMaxMessageBytes caps any single Human message included in a style
	// sample so one long paste cannot consume the entire budget.
	StyleMaxMessageBytes = 600
	// StyleSampleMaxBytes caps the combined UTF-8 byte length of a style sample.
	StyleSampleMaxBytes = 16 << 10
	// StyleSampleLimit bounds how many newest substantive messages are queried.
	StyleSampleLimit = 80
	// StyleMinCount and StyleMinTotalBytes gate routine volume-based style sync.
	StyleMinCount      = 25
	StyleMinTotalBytes = 2400
	// StyleWeeklyInterval, StyleWeeklyMinCount, and StyleWeeklyMinTotalBytes
	// provide a weekly floor for lower-volume users.
	StyleWeeklyInterval      = 7 * 24 * time.Hour
	StyleWeeklyMinCount      = 10
	StyleWeeklyMinTotalBytes = 1200
	// StyleInitialLookback bounds the first style scan when no watermark exists.
	StyleInitialLookback = 30 * 24 * time.Hour

	// ActivitySyncTargetBytes is the rendered Markdown size target for automated
	// activity sync; crossing it sets capacity.compact=true.
	ActivitySyncTargetBytes = 10 << 10
	// ActivitySyncMaxBytes is the rendered Markdown ceiling for automated
	// activity sync growth. Existing Profiles already above this size may stay
	// or shrink, but automated sync cannot grow them further.
	ActivitySyncMaxBytes = 12 << 10
	// ActivitySyncMaxModulePoints is the per-module point cap for non-background
	// modules during automated activity sync.
	ActivitySyncMaxModulePoints = 3
	// ActivitySyncMaxBackgroundOverviewBytes triggers compaction when
	// background.overview drifts past roughly 100 English words.
	ActivitySyncMaxBackgroundOverviewBytes = 700

	activitySyncKind           = "personal_profile.activity_sync"
	activitySyncMaxAttempts    = 2
	activitySyncPriority       = 4
	activitySyncTimeout        = roomagent.ModelCallWait + time.Minute
	activitySyncCallTimeout    = 2 * time.Minute
	activitySyncBuildWaitDelay = 2 * time.Minute
	activitySyncWaitMax        = 2 * time.Hour
	activitySyncCooldown       = time.Hour
	activitySyncSweepLimit     = 50
)

// MemoryDeltaEdit is one structured edit previously applied to memory.md on a
// daily or weekly cadence.
type MemoryDeltaEdit struct {
	Op         string   `json:"op"`
	Section    string   `json:"section"`
	Old        []string `json:"old,omitempty"`
	Text       string   `json:"text"`
	Date       string   `json:"date"`
	ChangeNote string   `json:"change_note,omitempty"`
}

// HumanStyleMessage is one substantive original-language message authored by
// the represented Human.
type HumanStyleMessage struct {
	ID        string
	Body      string
	CreatedAt time.Time
	IsDirect  bool
}

// StyleSampleMessage is one bounded, chronologically ordered Human message
// passed to the incremental Profile merger.
type StyleSampleMessage struct {
	Context   string `json:"context"`
	CreatedAt string `json:"created_at"`
	Text      string `json:"text"`
}

// ActivitySyncRequest supplies one Human's current Profile, unsynced memory.md
// edits, current memory.md context, and optional Human message sample.
type ActivitySyncRequest struct {
	OutputLanguage, BaselineLanguage   string
	TenantID, OwnerActorID, RevisionID string
	SubjectDisplayName                 string
	BaselineProfile                    Document
	MemoryDelta                        []MemoryDeltaEdit
	CurrentMemory                      string
	HumanMessages                      []StyleSampleMessage
}

// ActivitySyncResult is the incremental merger's structured decision.
type ActivitySyncResult struct {
	Changed       bool
	ChangeSummary string
	Profile       Document
}

// ActivitySyncCapacity reports a Profile's rendered size and structural counts
// relative to the activity sync budget so the merger knows when to compact.
type ActivitySyncCapacity struct {
	CurrentBytes      int      `json:"current_bytes"`
	TargetBytes       int      `json:"target_bytes"`
	MaxBytes          int      `json:"max_bytes"`
	MaxModulePoints   int      `json:"max_module_points"`
	Compact           bool     `json:"compact"`
	OverBudgetModules []string `json:"over_budget_modules"`
}

// EvaluateActivitySyncCapacity inspects a baseline Profile against the activity
// sync target size and per-module point caps across all five modules.
func EvaluateActivitySyncCapacity(doc Document) ActivitySyncCapacity {
	return evaluateActivitySyncCapacityForChannels(doc, true, true)
}

func evaluateActivitySyncCapacityForChannels(doc Document, allowMemoryModules, allowStyleOnlyModules bool) ActivitySyncCapacity {
	currentBytes := len(renderProfileMarkdown(doc))
	over := []string{}
	if allowMemoryModules && (len(doc.Background.Points) > 0 || len(doc.Background.Overview) > ActivitySyncMaxBackgroundOverviewBytes) {
		over = append(over, "background")
	}
	for _, mod := range []struct {
		name    string
		mod     Module
		mutable bool
	}{
		{"communication_style", doc.CommunicationStyle, true},
		{"working_style", doc.WorkingStyle, true},
		{"preferences", doc.Preferences, allowMemoryModules},
		{"writing_style", doc.WritingStyle, allowStyleOnlyModules},
	} {
		if mod.mutable && len(mod.mod.Points) > ActivitySyncMaxModulePoints {
			over = append(over, mod.name)
		}
	}
	return ActivitySyncCapacity{
		CurrentBytes:      currentBytes,
		TargetBytes:       ActivitySyncTargetBytes,
		MaxBytes:          ActivitySyncMaxBytes,
		MaxModulePoints:   ActivitySyncMaxModulePoints,
		Compact:           currentBytes > ActivitySyncTargetBytes || len(over) > 0,
		OverBudgetModules: over,
	}
}

func validateActivitySyncBudget(baseline, next Document) error {
	baselineBytes := len(renderProfileMarkdown(baseline))
	nextBytes := len(renderProfileMarkdown(next))
	allowedMaxBytes := max(ActivitySyncMaxBytes, baselineBytes)
	if nextBytes > allowedMaxBytes {
		return fmt.Errorf("activity sync profile is %d bytes, exceeding budget %d", nextBytes, allowedMaxBytes)
	}
	if len(next.Background.Points) > 0 && len(next.Background.Points) > len(baseline.Background.Points) {
		return fmt.Errorf("activity sync background.points grew to %d (must stay empty)", len(next.Background.Points))
	}
	for _, mod := range []struct {
		name    string
		basePts int
		nextPts int
	}{
		{"communication_style", len(baseline.CommunicationStyle.Points), len(next.CommunicationStyle.Points)},
		{"working_style", len(baseline.WorkingStyle.Points), len(next.WorkingStyle.Points)},
		{"preferences", len(baseline.Preferences.Points), len(next.Preferences.Points)},
		{"writing_style", len(baseline.WritingStyle.Points), len(next.WritingStyle.Points)},
	} {
		if mod.nextPts > ActivitySyncMaxModulePoints && mod.nextPts > mod.basePts {
			return fmt.Errorf("activity sync %s.points grew to %d, exceeding limit %d", mod.name, mod.nextPts, ActivitySyncMaxModulePoints)
		}
	}
	return nil
}

// ActivitySyncer merges incremental memory.md deltas and optional Human style
// samples into an existing Personal Profile.
type ActivitySyncer interface {
	SyncFromActivity(ctx context.Context, input ActivitySyncRequest) (ActivitySyncResult, error)
}

// ActivitySyncArgs queues one owner's dual-channel Profile activity sync.
type ActivitySyncArgs struct {
	TenantID     string `json:"tenant_id"`
	OwnerActorID string `json:"owner_actor_id"`
}

// Kind names the River job.
func (ActivitySyncArgs) Kind() string { return activitySyncKind }

// InsertOpts deduplicates unfinished and retrying sync jobs per owner at low
// priority on QueueGeneration so interactive Profile generations run first.
func (ActivitySyncArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       jobs.QueueGeneration,
		Priority:    activitySyncPriority,
		MaxAttempts: activitySyncMaxAttempts,
		UniqueOpts:  jobs.UniqueUnfinishedOrRetrying,
	}
}

// HasActivitySyncer reports whether an ActivitySyncer is configured.
func (s *Service) HasActivitySyncer() bool { return s.activitySyncer != nil }

// AddActivitySyncWorker registers the dual-channel Profile activity sync worker.
func AddActivitySyncWorker(workers *river.Workers, service *Service) {
	river.AddWorker(workers, &activitySyncWorker{service: service})
}

type activitySyncWorker struct {
	river.WorkerDefaults[ActivitySyncArgs]
	service *Service
}

func (w *activitySyncWorker) Timeout(*river.Job[ActivitySyncArgs]) time.Duration {
	return activitySyncTimeout
}

func (w *activitySyncWorker) Work(ctx context.Context, job *river.Job[ActivitySyncArgs]) error {
	return w.service.runActivitySync(ctx, job.Args, job.CreatedAt)
}

// EnqueuePendingActivitySyncs queues dual-channel Profile sync for online
// AnotherMe owners with unsynced memory.md edits or accumulated Human messages.
func (s *Service) EnqueuePendingActivitySyncs(ctx context.Context) error {
	if s.activitySyncer == nil {
		return nil
	}
	targets, err := store.New(s.pool).ListPendingPersonalProfileActivitySyncs(ctx, store.ListPendingPersonalProfileActivitySyncsParams{
		FreshnessSeconds:            agentregistry.LocalComputerObservationFreshness.Seconds(),
		StyleMaxMessageBytes:        StyleMaxMessageBytes,
		StyleMinMessageBytes:        StyleMinMessageBytes,
		StyleInitialLookbackSeconds: StyleInitialLookback.Seconds(),
		StyleMinCount:               StyleMinCount,
		StyleMinTotalBytes:          StyleMinTotalBytes,
		StyleWeeklyIntervalSeconds:  StyleWeeklyInterval.Seconds(),
		StyleWeeklyMinCount:         StyleWeeklyMinCount,
		StyleWeeklyMinTotalBytes:    StyleWeeklyMinTotalBytes,
		CooldownSeconds:             activitySyncCooldown.Seconds(),
		BatchLimit:                  activitySyncSweepLimit,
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
		if err := jobs.InsertTx(ctx, tx, ActivitySyncArgs{
			TenantID: target.TenantID, OwnerActorID: target.OwnerActorID,
		}, nil); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

// StyleThresholdMet reports whether accumulated Human messages meet either the
// routine volume threshold or the weekly low-volume floor.
func StyleThresholdMet(count int, totalBytes int64, lastSyncedAt *time.Time, now time.Time) bool {
	if count >= StyleMinCount && totalBytes >= StyleMinTotalBytes {
		return true
	}
	weeklyDue := lastSyncedAt == nil || !now.Before(lastSyncedAt.Add(StyleWeeklyInterval))
	return weeklyDue && count >= StyleWeeklyMinCount && totalBytes >= StyleWeeklyMinTotalBytes
}

// BuildStyleSample takes newest-first Human messages, truncates each to
// maxMessageBytes without splitting UTF-8 runes, stops at maxTotalBytes, and
// returns the selected messages in chronological order.
func BuildStyleSample(messages []HumanStyleMessage, maxMessageBytes, maxTotalBytes int) []StyleSampleMessage {
	if maxMessageBytes <= 0 || maxTotalBytes <= 0 || len(messages) == 0 {
		return nil
	}
	selected := make([]StyleSampleMessage, 0, len(messages))
	usedBytes := 0
	for _, msg := range messages {
		text := truncateUTF8Bytes(strings.TrimSpace(msg.Body), maxMessageBytes)
		if text == "" {
			continue
		}
		n := len(text)
		if usedBytes+n > maxTotalBytes {
			break
		}
		usedBytes += n
		ctxLabel := "group"
		if msg.IsDirect {
			ctxLabel = "direct"
		}
		selected = append(selected, StyleSampleMessage{
			Context:   ctxLabel,
			CreatedAt: msg.CreatedAt.UTC().Format(time.RFC3339),
			Text:      text,
		})
	}
	slices.Reverse(selected)
	return selected
}

func truncateUTF8Bytes(text string, maxBytes int) string {
	if len(text) <= maxBytes {
		return text
	}
	end := maxBytes
	for end > 0 && !utf8.RuneStart(text[end]) {
		end--
	}
	return strings.TrimSpace(text[:end])
}

var userMemorySectionOrder = []string{
	"profile",
	"communication_and_working_style",
	"career",
	"interests",
	"milestones",
}

type userMemoryEntry struct {
	Text string `json:"text"`
	Date string `json:"date"`
}

type userMemorySnapshot map[string]map[string]string // section -> text -> date

// ComputeNetMemoryDelta computes the exact net non-profile changes between
// syncedMemoryVersion and the newest snapshot in snapshots. Snapshot diffing
// keeps the delta strictly bounded by memory.md's 5 KB capacity (never dropping
// tail edits on large revisions), preserves non-profile edits across unrelated
// source='profile' writes, and reflects partial or cross-page rollbacks
// accurately. When coldStartDisplayName is non-empty, a standalone profile
// entry matching only the display name (initialUserMemory seeding) is ignored.
func ComputeNetMemoryDelta(
	snapshots []store.ListUserMemorySyncSnapshotsRow,
	syncedMemoryVersion int32,
	coldStartDisplayName string,
) ([]MemoryDeltaEdit, int32, string) {
	if len(snapshots) == 0 {
		return nil, syncedMemoryVersion, ""
	}
	latest := snapshots[len(snapshots)-1]
	if latest.Version <= syncedMemoryVersion {
		return nil, syncedMemoryVersion, latest.Markdown
	}

	parsed := make([]userMemorySnapshot, len(snapshots))
	for i, snap := range snapshots {
		parsed[i] = parseUserMemorySnapshot(snap.Sections)
	}

	syncedSet := newUserMemorySnapshot()
	for i, snap := range snapshots {
		if snap.Version == syncedMemoryVersion {
			syncedSet = cloneUserMemorySnapshot(parsed[i])
			break
		}
	}

	// Subtract every source='profile' transition (prev -> cur) after
	// syncedMemoryVersion by applying that same transition onto syncedSet.
	// Profile-originated additions and deletions cancel out against latest,
	// while intervening daily/weekly/rollback changes remain in the net diff.
	for i, snap := range snapshots {
		if snap.Version <= syncedMemoryVersion || snap.Source != "profile" {
			continue
		}
		prev := newUserMemorySnapshot()
		if i > 0 {
			prev = parsed[i-1]
		}
		applySnapshotTransition(syncedSet, prev, parsed[i])
	}

	latestSnap := parsed[len(parsed)-1]
	latestDate := ""
	if latest.CreatedAt.Valid {
		latestDate = latest.CreatedAt.Time.UTC().Format("2006-01-02")
	}
	coldName := strings.TrimSpace(coldStartDisplayName)

	var edits []MemoryDeltaEdit
	for _, sec := range userMemorySectionOrder {
		oldSec := syncedSet[sec]
		newSec := latestSnap[sec]
		var removed []string
		for text := range oldSec {
			if _, ok := newSec[text]; !ok {
				removed = append(removed, text)
			}
		}
		slices.Sort(removed)
		for _, text := range removed {
			edits = append(edits, MemoryDeltaEdit{
				Op:      "delete",
				Section: sec,
				Old:     []string{text},
				Date:    latestDate,
			})
		}
		var added []string
		for text := range newSec {
			if _, ok := oldSec[text]; !ok {
				if coldName != "" && sec == "profile" && strings.EqualFold(strings.TrimSpace(text), coldName) {
					continue
				}
				added = append(added, text)
			}
		}
		slices.Sort(added)
		for _, text := range added {
			date := newSec[text]
			if date == "" {
				date = latestDate
			}
			edits = append(edits, MemoryDeltaEdit{
				Op:      "add",
				Section: sec,
				Text:    text,
				Date:    date,
			})
		}
	}
	return edits, latest.Version, latest.Markdown
}

func newUserMemorySnapshot() userMemorySnapshot {
	snap := make(userMemorySnapshot, len(userMemorySectionOrder))
	for _, sec := range userMemorySectionOrder {
		snap[sec] = make(map[string]string)
	}
	return snap
}

func cloneUserMemorySnapshot(src userMemorySnapshot) userMemorySnapshot {
	dst := newUserMemorySnapshot()
	for _, sec := range userMemorySectionOrder {
		for k, v := range src[sec] {
			dst[sec][k] = v
		}
	}
	return dst
}

func parseUserMemorySnapshot(raw []byte) userMemorySnapshot {
	snap := newUserMemorySnapshot()
	if len(raw) == 0 {
		return snap
	}
	var decoded map[string][]userMemoryEntry
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return snap
	}
	for _, sec := range userMemorySectionOrder {
		for _, entry := range decoded[sec] {
			text := strings.TrimSpace(entry.Text)
			if text == "" {
				continue
			}
			snap[sec][text] = strings.TrimSpace(entry.Date)
		}
	}
	return snap
}

func applySnapshotTransition(target, prev, cur userMemorySnapshot) {
	for _, sec := range userMemorySectionOrder {
		for text := range prev[sec] {
			if _, stillPresent := cur[sec][text]; !stillPresent {
				delete(target[sec], text)
			}
		}
		for text, date := range cur[sec] {
			if _, existed := prev[sec][text]; !existed {
				target[sec][text] = date
			}
		}
	}
}

func (s *Service) runActivitySync(ctx context.Context, args ActivitySyncArgs, createdAt time.Time) error {
	if s.activitySyncer == nil {
		return river.JobCancel(errors.New("activity syncer is not configured"))
	}
	if building, err := buildingSince(ctx, s.pool, args.TenantID, args.OwnerActorID); err != nil {
		return err
	} else if building != nil {
		return snoozeOrCancelActivitySync(createdAt, activitySyncBuildWaitDelay, errors.New("profile build in progress"))
	}

	queries := store.New(s.pool)
	var (
		baseRevisionID, baselineLanguage string
		baselineProfile                  Document
		syncedMemoryVersion              int32
		syncedStyleAt                    pgtype.Timestamptz
	)
	if state, stateErr := queries.GetPersonalProfileActivitySyncState(ctx, store.GetPersonalProfileActivitySyncStateParams{
		TenantID: args.TenantID, OwnerActorID: args.OwnerActorID,
	}); stateErr == nil {
		syncedMemoryVersion = state.SyncedMemoryVersion
		syncedStyleAt = state.SyncedStyleAt
	} else if !errors.Is(stateErr, pgx.ErrNoRows) {
		return stateErr
	}

	currentRevisionID, err := queries.GetPersonalProfileCurrentRevisionID(ctx, store.GetPersonalProfileCurrentRevisionIDParams{
		TenantID: args.TenantID, OwnerActorID: args.OwnerActorID,
	})
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		actor, actorErr := queries.GetActor(ctx, store.GetActorParams{
			ID: args.OwnerActorID, TenantID: args.TenantID,
		})
		if errors.Is(actorErr, pgx.ErrNoRows) {
			return nil
		}
		if actorErr != nil {
			return actorErr
		}
		displayName := strings.TrimSpace(actor.DisplayName)
		if displayName == "" {
			return nil
		}
		baselineProfile = emptyProfileDocument(displayName)
	case err != nil:
		return err
	default:
		current, loadErr := loadRevision(ctx, s.pool, args.TenantID, args.OwnerActorID, currentRevisionID)
		if errors.Is(loadErr, ErrNotFound) {
			return nil
		}
		if loadErr != nil {
			return loadErr
		}
		baseRevisionID = current.ID
		baselineLanguage = current.Language
		baselineProfile = current.Profile
	}

	snapshots, err := queries.ListUserMemorySyncSnapshots(ctx, store.ListUserMemorySyncSnapshotsParams{
		TenantID:            args.TenantID,
		OwnerActorID:        args.OwnerActorID,
		SyncedMemoryVersion: syncedMemoryVersion,
	})
	if err != nil {
		return err
	}
	coldStartName := ""
	if baseRevisionID == "" && syncedMemoryVersion == 0 {
		coldStartName = baselineProfile.Name
	}
	memoryDelta, targetMemoryVersion, currentMemory := ComputeNetMemoryDelta(snapshots, syncedMemoryVersion, coldStartName)
	if currentMemory == "" {
		// Read-only context only: never advance targetMemoryVersion from a
		// concurrent revision that ListUserMemorySyncSnapshots did not read.
		if latestMem, memErr := queries.GetLatestUserMemoryRevision(ctx, store.GetLatestUserMemoryRevisionParams{
			TenantID: args.TenantID, OwnerActorID: args.OwnerActorID,
		}); memErr == nil {
			currentMemory = latestMem.Markdown
		} else if !errors.Is(memErr, pgx.ErrNoRows) {
			return memErr
		}
	}

	var styleSample []StyleSampleMessage
	var targetStyleAt *time.Time
	if baseRevisionID != "" || len(memoryDelta) > 0 {
		now := time.Now().UTC()
		var lastStyleAt *time.Time
		sinceAt := now.Add(-StyleInitialLookback)
		if syncedStyleAt.Valid {
			t := syncedStyleAt.Time.UTC()
			lastStyleAt = &t
			sinceAt = t
		}
		styleStats, countErr := queries.CountHumanStyleMessages(ctx, store.CountHumanStyleMessagesParams{
			MaxMessageBytes: StyleMaxMessageBytes,
			TenantID:        args.TenantID,
			OwnerActorID:    args.OwnerActorID,
			MinMessageBytes: StyleMinMessageBytes,
			SinceAt:         pgtype.Timestamptz{Time: sinceAt, Valid: true},
		})
		if countErr != nil {
			return countErr
		}
		if StyleThresholdMet(int(styleStats.MsgCount), styleStats.TotalBytes, lastStyleAt, now) && styleStats.NewestAt.Valid {
			rows, listErr := queries.ListHumanStyleMessages(ctx, store.ListHumanStyleMessagesParams{
				TenantID:        args.TenantID,
				OwnerActorID:    args.OwnerActorID,
				MinMessageBytes: StyleMinMessageBytes,
				SinceAt:         pgtype.Timestamptz{Time: sinceAt, Valid: true},
				UntilAt:         styleStats.NewestAt,
				SampleLimit:     StyleSampleLimit,
			})
			if listErr != nil {
				return listErr
			}
			msgs := make([]HumanStyleMessage, 0, len(rows))
			for _, row := range rows {
				if !row.CreatedAt.Valid {
					continue
				}
				msgs = append(msgs, HumanStyleMessage{
					ID: row.ID, Body: row.Body, CreatedAt: row.CreatedAt.Time.UTC(), IsDirect: row.IsDirect,
				})
			}
			styleSample = BuildStyleSample(msgs, StyleMaxMessageBytes, StyleSampleMaxBytes)
			newest := styleStats.NewestAt.Time.UTC()
			targetStyleAt = &newest
		}
	}

	// If neither channel produced actionable input (for example empty-edits
	// daily revisions, profile syncs, or rollbacks), persist the memory
	// watermark (including for cold-start owners) without calling the model.
	if len(memoryDelta) == 0 && len(styleSample) == 0 {
		if targetMemoryVersion > syncedMemoryVersion {
			return queries.AdvancePersonalProfileActivityWatermarks(ctx, store.AdvancePersonalProfileActivityWatermarksParams{
				SyncedMemoryVersion: targetMemoryVersion,
				TenantID:            args.TenantID,
				OwnerActorID:        args.OwnerActorID,
			})
		}
		return nil
	}

	language, err := s.OutputLanguage(ctx, args.TenantID, args.OwnerActorID)
	if err != nil {
		return err
	}
	result, err := s.activitySyncer.SyncFromActivity(ctx, ActivitySyncRequest{
		OutputLanguage: language, BaselineLanguage: baselineLanguage,
		TenantID:           args.TenantID,
		OwnerActorID:       args.OwnerActorID,
		RevisionID:         baseRevisionID,
		SubjectDisplayName: baselineProfile.Name,
		BaselineProfile:    baselineProfile,
		MemoryDelta:        memoryDelta,
		CurrentMemory:      currentMemory,
		HumanMessages:      styleSample,
	})
	if errors.Is(err, roomagent.ErrModelCallComputerOffline) || errors.Is(err, roomagent.ErrModelCallPending) {
		return snoozeOrCancelActivitySync(createdAt, jobs.ComputerOfflineRetryDelay, err)
	}
	if err != nil {
		slog.Default().Warn("personal_profile.activity_sync_failed",
			"tenant_id", args.TenantID, "owner_actor_id", args.OwnerActorID, "revision_id", baseRevisionID, "error", err)
		return err
	}
	return s.commitActivitySync(ctx, args, createdAt, baseRevisionID, language, targetMemoryVersion, targetStyleAt, result)
}

func snoozeOrCancelActivitySync(createdAt time.Time, delay time.Duration, reason error) error {
	if !createdAt.IsZero() && time.Since(createdAt) >= activitySyncWaitMax {
		return river.JobCancel(reason)
	}
	return river.JobSnooze(delay)
}

func (s *Service) commitActivitySync(
	ctx context.Context,
	args ActivitySyncArgs,
	createdAt time.Time,
	baseRevisionID, language string,
	targetMemoryVersion int32,
	targetStyleAt *time.Time,
	result ActivitySyncResult,
) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)

	currentID, err := lockCurrentRevision(ctx, tx, args.TenantID, args.OwnerActorID)
	if err != nil {
		return err
	}
	if currentID != baseRevisionID {
		return snoozeOrCancelActivitySync(createdAt, activitySyncBuildWaitDelay, ErrConflict)
	}
	if building, err := buildingSince(ctx, tx, args.TenantID, args.OwnerActorID); err != nil {
		return err
	} else if building != nil {
		return snoozeOrCancelActivitySync(createdAt, activitySyncBuildWaitDelay, errors.New("profile build started during activity sync"))
	}
	var (
		currentProfile Document
		sourceApps     []string
	)
	if currentID != "" {
		current, loadErr := loadRevision(ctx, tx, args.TenantID, args.OwnerActorID, currentID)
		if errors.Is(loadErr, ErrNotFound) {
			return nil
		}
		if loadErr != nil {
			return loadErr
		}
		currentProfile = current.Profile
		sourceApps = current.SourceApps
	}

	qtx := store.New(tx)
	newRevisionID := ""
	if result.Changed {
		normalized, normErr := NormalizeDocument(result.Profile)
		if normErr != nil {
			return normErr
		}
		if currentID == "" || !bytes.Equal(CanonicalJSON(currentProfile), CanonicalJSON(normalized)) {
			publishedID, published, pubErr := publishRevision(
				ctx, tx, args.TenantID, args.OwnerActorID, currentID, normalized,
				revisionOptions{promptVersion: ActivitySyncPromptVersion, language: language, sourceApps: sourceApps},
			)
			if pubErr != nil {
				return pubErr
			}
			if !published {
				return snoozeOrCancelActivitySync(createdAt, activitySyncBuildWaitDelay, ErrConflict)
			}
			newRevisionID = publishedID
		}
	}

	// Persist durable watermarks even for cold-start changed=false runs so the
	// hourly sweep does not re-run the same memory revision forever. Only advance
	// synced_style_at once a Profile Revision exists.
	styleParam := pgtype.Timestamptz{}
	if targetStyleAt != nil && (currentID != "" || newRevisionID != "") {
		styleParam = pgtype.Timestamptz{Time: *targetStyleAt, Valid: true}
	}
	if targetMemoryVersion > 0 || styleParam.Valid {
		if err := qtx.AdvancePersonalProfileActivityWatermarks(ctx, store.AdvancePersonalProfileActivityWatermarksParams{
			SyncedMemoryVersion: targetMemoryVersion,
			SyncedStyleAt:       styleParam,
			TenantID:            args.TenantID,
			OwnerActorID:        args.OwnerActorID,
		}); err != nil {
			return err
		}
	}

	// Keep user_memory_revisions.base_profile_revision_id aligned with the newly
	// published Profile Revision when memory.md either already points at
	// baseRevisionID or lags behind only via earlier activity-sync-v1 revisions.
	// Never swallow a pending manual edit, Profile generation, or agent write.
	if newRevisionID != "" {
		if err := qtx.AcquireAdvisoryTransactionLock(ctx, "user-memory:"+args.TenantID+":"+args.OwnerActorID); err != nil {
			return err
		}
		latestMem, memErr := qtx.GetLatestUserMemoryRevision(ctx, store.GetLatestUserMemoryRevisionParams{
			TenantID: args.TenantID, OwnerActorID: args.OwnerActorID,
		})
		switch {
		case errors.Is(memErr, pgx.ErrNoRows):
		case memErr != nil:
			return memErr
		default:
			canAdvance := (!latestMem.BaseProfileRevisionID.Valid && baseRevisionID == "") ||
				(latestMem.BaseProfileRevisionID.Valid && latestMem.BaseProfileRevisionID.String == baseRevisionID)
			if !canAdvance {
				hasPendingNonActivity, pendErr := qtx.HasPendingNonActivityProfileRevisionsSince(ctx, store.HasPendingNonActivityProfileRevisionsSinceParams{
					TenantID:        args.TenantID,
					OwnerActorID:    args.OwnerActorID,
					SinceRevisionID: latestMem.BaseProfileRevisionID,
				})
				if pendErr != nil {
					return pendErr
				}
				canAdvance = !hasPendingNonActivity
			}
			if canAdvance {
				if err := qtx.AdvanceUserMemoryBaseProfileRevision(ctx, store.AdvanceUserMemoryBaseProfileRevisionParams{
					BaseProfileRevisionID: pgtype.Text{String: newRevisionID, Valid: true},
					TenantID:              args.TenantID,
					OwnerActorID:          args.OwnerActorID,
					Version:               latestMem.Version,
				}); err != nil {
					return err
				}
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return err
	}
	slog.Default().Info("personal_profile.activity_sync_completed",
		"tenant_id", args.TenantID, "owner_actor_id", args.OwnerActorID,
		"changed", newRevisionID != "", "revision_id", newRevisionID,
		"synced_memory_version", targetMemoryVersion, "style_sampled", targetStyleAt != nil)
	return nil
}

// SyncFromActivity merges incremental memory.md edits and optional Human style
// messages into an existing Personal Profile using KindProfile structured output.
func (g *HTTPGenerator) SyncFromActivity(ctx context.Context, input ActivitySyncRequest) (ActivitySyncResult, error) {
	capacity := evaluateActivitySyncCapacityForChannels(
		input.BaselineProfile,
		len(input.MemoryDelta) > 0,
		len(input.HumanMessages) > 0,
	)
	payload, err := json.Marshal(struct {
		SubjectDisplayName string               `json:"subject_display_name"`
		BaselineProfile    Document             `json:"baseline_profile"`
		Capacity           ActivitySyncCapacity `json:"capacity"`
		MemoryDelta        []MemoryDeltaEdit    `json:"memory_delta"`
		CurrentMemory      string               `json:"current_memory"`
		HumanMessages      []StyleSampleMessage `json:"human_messages"`
	}{
		SubjectDisplayName: input.SubjectDisplayName,
		BaselineProfile:    input.BaselineProfile,
		Capacity:           capacity,
		MemoryDelta:        nonNilSlice(input.MemoryDelta),
		CurrentMemory:      input.CurrentMemory,
		HumanMessages:      nonNilSlice(input.HumanMessages),
	})
	if err != nil {
		return ActivitySyncResult{}, err
	}
	schema := map[string]any{
		"type":                 "object",
		"additionalProperties": false,
		"required":             []string{"changed", "translated_read_only", "change_summary", "profile"},
		"properties": map[string]any{
			"changed": map[string]any{"type": "boolean"},
			"translated_read_only": map[string]any{
				"type":  "array",
				"items": map[string]any{"type": "string", "enum": []string{"background", "preferences", "writing_style"}},
			},
			"change_summary": map[string]any{"type": "string"},
			"profile":        documentSchema(),
		},
	}
	timeout := activitySyncCallTimeout
	if g.timeout > 0 && g.timeout < timeout {
		timeout = g.timeout
	}
	output, _, err := g.models.Structured(ctx, roomagent.ModelCallRequest{
		Kind:         roomagent.KindProfile,
		Key:          "profile-activity-sync:" + input.TenantID + ":" + input.OwnerActorID + ":" + input.RevisionID,
		Owner:        roomagent.ModelCallOwner{TenantID: input.TenantID, OwnerActorID: input.OwnerActorID},
		Instructions: profileLanguagePrompt(promptFile("activity-sync.md"), input.OutputLanguage, input.BaselineLanguage, input.RevisionID != ""),
		Input:        string(payload),
		Timeout:      timeout,
	}, "personal_profile_activity_sync", schema)
	if err != nil {
		return ActivitySyncResult{}, errors.Join(ErrGeneratorUnavailable, err)
	}
	var raw struct {
		Changed            bool     `json:"changed"`
		TranslatedReadOnly []string `json:"translated_read_only"`
		ChangeSummary      string   `json:"change_summary"`
		Profile            Document `json:"profile"`
	}
	if err := json.Unmarshal(output, &raw); err != nil {
		return ActivitySyncResult{}, errors.New("invalid activity sync output JSON")
	}
	if !raw.Changed {
		return ActivitySyncResult{Changed: false, ChangeSummary: strings.TrimSpace(raw.ChangeSummary), Profile: input.BaselineProfile}, nil
	}
	raw.Profile.Background.Timeline = namedTimeline(raw.Profile.Background.Timeline)
	normalized, err := NormalizeDocument(raw.Profile)
	if err != nil {
		return ActivitySyncResult{}, err
	}
	preserved, err := enforceActivitySyncPreservation(input, normalized)
	if err != nil {
		return ActivitySyncResult{}, err
	}
	// Test for an actual update before accepting any read-only translations.
	if !documentHasContent(preserved) || bytes.Equal(CanonicalJSON(input.BaselineProfile), CanonicalJSON(preserved)) {
		return ActivitySyncResult{
			Changed:       false,
			ChangeSummary: "",
			Profile:       input.BaselineProfile,
		}, nil
	}
	if err := applyReadOnlyTranslations(input, &preserved, normalized, raw.TranslatedReadOnly); err != nil {
		return ActivitySyncResult{}, err
	}
	if err := validateActivitySyncBudget(input.BaselineProfile, preserved); err != nil {
		return ActivitySyncResult{}, err
	}
	return ActivitySyncResult{
		Changed:       true,
		ChangeSummary: strings.TrimSpace(raw.ChangeSummary),
		Profile:       preserved,
	}, nil
}

// enforceActivitySyncPreservation applies deterministic Go-side channel and
// content-retention guards so style-only runs and background compaction cannot
// silently drop verified history or unrelated modules.
func enforceActivitySyncPreservation(input ActivitySyncRequest, candidate Document) (Document, error) {
	out := candidate
	if len(input.MemoryDelta) == 0 {
		out.Name = input.BaselineProfile.Name
		out.Background = input.BaselineProfile.Background
		out.Preferences = input.BaselineProfile.Preferences
	}
	if len(input.HumanMessages) == 0 {
		out.WritingStyle = input.BaselineProfile.WritingStyle
	}
	if len(input.MemoryDelta) > 0 {
		if input.BaselineProfile.Name != "" && !hasMemorySectionEdit(input.MemoryDelta, "profile") {
			out.Name = input.BaselineProfile.Name
		}
		if !hasTimelineCorrection(input.MemoryDelta) {
			if len(input.BaselineProfile.Background.Timeline) > 0 {
				keptOrgs := make(map[string]struct{}, len(out.Background.Timeline))
				for _, entry := range out.Background.Timeline {
					keptOrgs[strings.ToLower(strings.TrimSpace(entry.Organization))] = struct{}{}
				}
				for _, baseEntry := range input.BaselineProfile.Background.Timeline {
					orgKey := strings.ToLower(strings.TrimSpace(baseEntry.Organization))
					if _, ok := keptOrgs[orgKey]; !ok {
						return Document{}, fmt.Errorf("activity sync dropped verified background.timeline entry %q without correction evidence", baseEntry.Organization)
					}
				}
			}
			if strings.TrimSpace(input.BaselineProfile.Background.Overview) != "" && strings.TrimSpace(out.Background.Overview) == "" {
				return Document{}, errors.New("activity sync cleared background.overview without deletion evidence")
			}
		}
	}
	return out, nil
}

// Only an untagged baseline needs the model to identify translations.
// A known switch includes every read-only module under the same structural guards.
func applyReadOnlyTranslations(input ActivitySyncRequest, out *Document, candidate Document, translated []string) error {
	if input.BaselineLanguage != "" {
		if input.BaselineLanguage == input.OutputLanguage {
			return nil
		}
		translated = nil
		if len(input.HumanMessages) == 0 {
			translated = append(translated, "writing_style")
		}
		if len(input.MemoryDelta) == 0 {
			translated = append(translated, "background", "preferences")
		}
	}
	for _, key := range translated {
		switch key {
		case "writing_style":
			if len(input.HumanMessages) != 0 || !sameModuleShape(out.WritingStyle, candidate.WritingStyle) {
				return errors.New("invalid writing style translation")
			}
			out.WritingStyle = candidate.WritingStyle
		case "preferences":
			if len(input.MemoryDelta) != 0 || !sameModuleShape(out.Preferences, candidate.Preferences) {
				return errors.New("invalid preferences translation")
			}
			out.Preferences = candidate.Preferences
		case "background":
			if len(input.MemoryDelta) != 0 || !sameBackgroundShape(out.Background, candidate.Background) {
				return errors.New("invalid background translation")
			}
			out.Background = candidate.Background
		default:
			return errors.New("unknown read-only translation")
		}
	}
	return nil
}

func sameModuleShape(base, next Module) bool {
	return (base.Overview == "") == (next.Overview == "") && slices.EqualFunc(base.Points, next.Points, func(a, b Point) bool {
		return (a.Text == "") == (b.Text == "") && len(a.Items) == len(b.Items)
	})
}

func sameBackgroundShape(base, next Background) bool {
	return sameModuleShape(Module{Overview: base.Overview, Points: base.Points}, Module{Overview: next.Overview, Points: next.Points}) &&
		slices.EqualFunc(base.Timeline, next.Timeline, func(a, b TimelineEntry) bool {
			return a.Organization == b.Organization && a.Kind == b.Kind && a.Period == b.Period &&
				(a.Place == "") == (b.Place == "") && (a.Role == "") == (b.Role == "") &&
				(a.Description == "") == (b.Description == "") && len(a.Details) == len(b.Details)
		})
}

func hasMemorySectionEdit(edits []MemoryDeltaEdit, section string) bool {
	for _, edit := range edits {
		if edit.Section == section {
			return true
		}
	}
	return false
}

func hasTimelineCorrection(edits []MemoryDeltaEdit) bool {
	for _, edit := range edits {
		if (edit.Op == "delete" || edit.Op == "replace") &&
			(edit.Section == "career" || edit.Section == "profile" || edit.Section == "milestones") {
			return true
		}
	}
	return false
}

func nonNilSlice[T any](values []T) []T {
	if values == nil {
		return []T{}
	}
	return values
}

func emptyProfileDocument(name string) Document {
	return Document{
		Name:               name,
		Background:         Background{Points: []Point{}, Timeline: []TimelineEntry{}},
		CommunicationStyle: Module{Points: []Point{}},
		WorkingStyle:       Module{Points: []Point{}},
		Preferences:        Module{Points: []Point{}},
		WritingStyle:       Module{Points: []Point{}},
	}
}
