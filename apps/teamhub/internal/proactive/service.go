package proactive

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"slices"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Owner is the one Human every call is scoped to.
type Owner struct {
	TenantID, ActorID string
}

// GuidelineSource returns a Human's current reminder guideline.
type GuidelineSource func(context.Context, Owner) (Guideline, error)

// StoredGuideline reads the Human's latest guideline version, written by
// Memory's nightly dreaming; a Human without one uses the default.
func StoredGuideline(pool *pgxpool.Pool) GuidelineSource {
	return func(ctx context.Context, owner Owner) (Guideline, error) {
		version, specific, err := reminder.ReadGuideline(ctx, store.New(pool), owner.TenantID, owner.ActorID)
		return Guideline{Version: version, Specific: specific}, err
	}
}

type Service struct {
	pool      *pgxpool.Pool
	judge     EventJudge
	guideline GuidelineSource
	now       func() time.Time
}

// New returns the proactive Service. judge scores outside events; without one,
// events fail and are retried, while conversation windows still work.
func New(pool *pgxpool.Pool, judge EventJudge, guideline GuidelineSource) *Service {
	if guideline == nil {
		guideline = StoredGuideline(pool)
	}
	return &Service{pool: pool, judge: judge, guideline: guideline, now: time.Now}
}

// WithClock returns the Service judging as if now were the given time.
func (s *Service) WithClock(now func() time.Time) *Service {
	clocked := *s
	clocked.now = now
	return &clocked
}

// Outcome is what one candidate came to.
type Outcome struct {
	Candidate Candidate `json:"candidate"`
	MessageID string    `json:"message_id,omitempty"`
	Skipped   string    `json:"skipped,omitempty"`
}

// ErrNoDirectRoom means the Human has no ready AnotherMe direct Room.
var ErrNoDirectRoom = errors.New("AnotherMe direct Room is unavailable")

// record notes today's judgment of a source item, for dedupe; reminded marks a
// reminder wake.
func record(ctx context.Context, queries *store.Queries, owner Owner, candidate Candidate, reminded bool) error {
	suffix := make([]byte, 16)
	if _, err := rand.Read(suffix); err != nil {
		return err
	}
	_, err := queries.UpsertProactivePotentialItem(ctx, store.UpsertProactivePotentialItemParams{
		ID: "ppi_" + hex.EncodeToString(suffix), TenantID: owner.TenantID, OwnerActorID: owner.ActorID,
		Content: withDue(candidate), Source: candidate.Source, SourceKey: candidate.SourceKey, Reminded: reminded,
	})
	return err
}

// ErrFollowUpEnded prevents late output from a wake whose matters all ended.
var ErrFollowUpEnded = errors.New("tracking follow-up has ended")

// PrepareWakeAnswer locks explicit links and autonomous origins before Room
// publication. Only an initial wake attributes an answer for nightly learning.
// The caller records a non-nil output with the committed Message ID.
func PrepareWakeAnswer(ctx context.Context, q *store.Queries, tenantID, roomID, runID, agentID string, links []reminder.TrackingVersion) (*store.CreateProactiveOutputParams, error) {
	if runID == "" && len(links) == 0 {
		return nil, nil
	}
	direct, ok, err := reminder.AnotherMeRoom(ctx, q, tenantID, roomID)
	if err != nil {
		return nil, err
	}
	if !ok || direct.AgentActorID != agentID {
		if len(links) != 0 {
			return nil, reminder.ErrTrackingConflict
		}
		return nil, nil
	}
	var origins []store.ListRunFollowUpOriginsRow
	if runID != "" {
		origins, err = q.ListRunFollowUpOrigins(ctx, store.ListRunFollowUpOriginsParams{RunID: runID, RoomID: roomID})
		if err != nil {
			return nil, err
		}
	}
	tracked := reminder.RunTrackingIDs(origins)
	ids := tracked
	for _, link := range links {
		ids = append(ids, link.ID)
	}
	if len(ids) > 0 {
		rows, err := q.LockReplyTrackingItems(ctx, store.LockReplyTrackingItemsParams{TenantID: tenantID, OwnerActorID: direct.HumanActorID, Ids: ids})
		if err != nil {
			return nil, err
		}
		open := make(map[string]int64, len(rows))
		for _, row := range rows {
			open[row.ID] = row.Revision
		}
		for _, link := range links {
			if open[link.ID] != link.ExpectedRevision {
				return nil, reminder.ErrTrackingConflict
			}
		}
		if len(tracked) > 0 && !slices.ContainsFunc(tracked, func(id string) bool { return open[id] > 0 }) {
			return nil, ErrFollowUpEnded
		}
	}
	if len(origins) == 0 || !origins[0].Initial {
		return nil, nil
	}
	source := origins[0].Source
	if source == "" || source == reminder.SourceScheduled || source == "task" {
		return nil, nil
	}
	return &store.CreateProactiveOutputParams{
		TenantID: tenantID, OwnerActorID: direct.HumanActorID, RoomID: roomID, Source: source, LocalRunID: runID,
	}, nil
}
