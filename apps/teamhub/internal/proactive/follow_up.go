package proactive

import (
	"context"
	"errors"
	"maps"
	"slices"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// ErrFollowUpEnded prevents late output from a wake whose matters all ended.
var ErrFollowUpEnded = errors.New("tracking follow-up has ended")

// FollowUp describes the work a Run can still answer. An empty set means
// an independent input can authorize a reply even if every item has closed.
type FollowUp struct {
	ownerID string
	source  string
	items   map[string]time.Time
}

// LoadFollowUp resolves a verified Run at admission or at a queued reply's cutoff.
func LoadFollowUp(ctx context.Context, q *store.Queries, tenantID, agentID string, run store.ListRunFollowUpOriginsParams) (FollowUp, error) {
	direct, ok, err := reminder.AnotherMeRoom(ctx, q, tenantID, run.RoomID)
	if err != nil || !ok || direct.AgentActorID != agentID {
		return FollowUp{}, err
	}
	f := FollowUp{ownerID: direct.HumanActorID}
	if run.RunID == "" {
		return f, nil
	}
	origins, err := q.ListRunFollowUpOrigins(ctx, run)
	if err != nil || len(origins) == 0 || !origins[0].Initial {
		return f, err
	}
	f.source = origins[0].Source
	f.items = make(map[string]time.Time)
	for _, origin := range origins {
		ids := origin.PlanItemIds
		if origin.TrackingItemID != "" {
			ids = []string{origin.TrackingItemID}
		}
		if len(ids) == 0 {
			f.items = nil
			break
		}
		for _, id := range ids {
			if origin.OriginAt.Time.After(f.items[id]) {
				f.items[id] = origin.OriginAt.Time
			}
		}
	}
	return f, nil
}

// IDs returns all candidate items for a single ordered lock query.
func (f FollowUp) IDs() []string { return slices.Collect(maps.Keys(f.items)) }

// Recreating an idempotent key can reuse an ID. Only an item that already
// existed at the wake or delegation can keep that work alive.
func (f FollowUp) active(createdAt func(string) time.Time) bool {
	for id, at := range f.items {
		if created := createdAt(id); !created.IsZero() && !created.After(at) {
			return true
		}
	}
	return len(f.items) == 0
}

// CanDeliver checks the same sources against the worker's locked batch.
func (f FollowUp) CanDeliver(tenantID string, open map[string]store.LockDeliveryTrackingItemsRow) bool {
	return f.active(func(id string) time.Time {
		item := open[id]
		if item.TenantID != tenantID || item.OwnerActorID != f.ownerID {
			return time.Time{}
		}
		return item.CreatedAt.Time
	})
}

// Lock explicit and inferred items together before any Room publication.
// A sender can append notification evidence without upgrading a shared lock.
func admit(ctx context.Context, q *store.Queries, tenantID, roomID, runID, agentID string, explicit []string) (FollowUp, map[string]store.LockReplyTrackingItemsRow, error) {
	if runID == "" && len(explicit) == 0 {
		return FollowUp{}, nil, nil
	}
	f, err := LoadFollowUp(ctx, q, tenantID, agentID, store.ListRunFollowUpOriginsParams{RunID: runID, RoomID: roomID})
	if err != nil || len(f.items)+len(explicit) == 0 {
		return f, nil, err
	}
	if f.ownerID == "" {
		return f, nil, reminder.ErrTrackingConflict
	}
	rows, err := q.LockReplyTrackingItems(ctx, store.LockReplyTrackingItemsParams{TenantID: tenantID, OwnerActorID: f.ownerID, Ids: append(f.IDs(), explicit...)})
	if err != nil {
		return f, nil, err
	}
	open := make(map[string]store.LockReplyTrackingItemsRow, len(rows))
	for _, row := range rows {
		open[row.ID] = row
	}
	if !f.active(func(id string) time.Time { return open[id].CreatedAt.Time }) {
		return f, nil, ErrFollowUpEnded
	}
	for _, id := range explicit {
		row, ok := open[id]
		if at, bound := f.items[id]; !ok || bound && row.CreatedAt.Time.After(at) {
			return f, nil, reminder.ErrTrackingConflict
		}
	}
	return f, open, nil
}

// PrepareTask binds a single matter for legacy clients. A batch without
// an explicit choice stays quiet and unbound to any one matter.
func PrepareTask(ctx context.Context, q *store.Queries, tenantID, roomID, agentID, itemID string) (bool, string, error) {
	run, err := messagecreation.ResolveRunProvenance(ctx, q, tenantID, agentID, roomID)
	if err != nil {
		return false, "", err
	}
	var explicit []string
	if itemID != "" {
		explicit = []string{itemID}
	}
	f, _, err := admit(ctx, q, tenantID, roomID, run.RunID, agentID, explicit)
	if err != nil {
		return false, "", err
	}
	if itemID == "" && len(f.items) == 1 {
		itemID = f.IDs()[0]
	}
	quiet := itemID != "" || len(f.items) > 0 || (f.source != "" && f.source != reminder.SourceScheduled)
	return quiet, itemID, nil
}

// PrepareReply checks the verified Run in every Agent message path.
// A late request still serves the original matters but must not attribute
// a new Message or learning output to a finished Run.
func PrepareReply(ctx context.Context, q *store.Queries, tenantID, roomID, agentID string, links []reminder.TrackingVersion) (store.ResolveMessageRunClaimRow, *store.CreateProactiveOutputParams, error) {
	run, err := messagecreation.ResolveRunProvenance(ctx, q, tenantID, agentID, roomID)
	if err != nil {
		return run, nil, err
	}
	out, err := PrepareWakeAnswer(ctx, q, tenantID, roomID, run.RunID, agentID, links)
	if !run.Running {
		out = nil
	}
	return run, out, err
}

// PrepareWakeAnswer locks explicit links and autonomous origins before Room
// publication. Only an initial wake attributes an answer for nightly learning.
// The caller records a non-nil output with the committed Message ID.
func PrepareWakeAnswer(ctx context.Context, q *store.Queries, tenantID, roomID, runID, agentID string, links []reminder.TrackingVersion) (*store.CreateProactiveOutputParams, error) {
	var ids []string
	for _, link := range links {
		ids = append(ids, link.ID)
	}
	f, open, err := admit(ctx, q, tenantID, roomID, runID, agentID, ids)
	if err != nil {
		return nil, err
	}
	for _, link := range links {
		if open[link.ID].Revision != link.ExpectedRevision {
			return nil, reminder.ErrTrackingConflict
		}
	}
	if f.source == "" || f.source == reminder.SourceScheduled || f.source == "task" {
		return nil, nil
	}
	return &store.CreateProactiveOutputParams{TenantID: tenantID, OwnerActorID: f.ownerID, RoomID: roomID, Source: f.source, LocalRunID: runID}, nil
}
