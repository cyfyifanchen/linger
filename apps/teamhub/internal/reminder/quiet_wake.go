package reminder

// Quiet wakes hold proactive wakes for a Human's AnotherMe direct Room until
// the Room has been quiet for three minutes. Routine fires, outside events and
// conversation reviews all queue here; the worker then delivers the queue in
// order as hidden agent_runtime messages that AnotherMe answers.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Window is how long the Human and AnotherMe must both be silent before a
// proactive wake goes out. AnotherMe's answers to earlier wakes do not count.
const Window = 3 * time.Minute

// EventSettle holds an outside event's wake before its first delivery
// attempt. One matter often shows up in several apps at once, a mail and a
// renamed meeting, and every new item becomes its own event job; delivered
// separately, the later wake can miss the Run the first one starts and
// AnotherMe acts on half the facts. Waiting lets the events of the same polls
// reach the queue, so one delivery sends them together into one Run. Urgent
// events wait too: a cancellation often comes with a mail explaining it.
const EventSettle = time.Minute

// Sources of a wake. Every source but Scheduled is proactive: its answer is
// recorded for the Human's nightly learning.
const (
	SourceReview    = "review"
	SourceRoutine   = "routine"
	SourceEvent     = "event"
	SourcePlan      = "plan"
	SourceScheduled = "scheduled"
)

// Wake is one queued proactive wake.
type Wake struct {
	// Source names what queued the wake, one of the Source constants.
	Source   string
	TenantID string
	RoomID   string
	// Author speaks the hidden message, normally the Human, so AnotherMe does
	// not ignore it as its own.
	Author store.Actor
	Agent  store.Actor
	// Body is the full text after the @AnotherMe reference, label included.
	Body string
	// TrackingItemID cancels the wake when that Tracking Item is deleted.
	TrackingItemID string
	PlanItemIDs    []string
	Grant          *GrantReference
	// FiredRoutine is set only by the Routine scheduler; the delivered
	// Message records it.
	FiredRoutine *messagecreation.FiredRoutine
	// DeliverAt defers the first delivery attempt until that time; when nil,
	// event wakes wait EventSettle so simultaneous events share one Run.
	DeliverAt *time.Time
	// Urgent marks an outside event that bypasses quiet hours and orders ahead
	// of ordinary due wakes in the same delivery batch.
	Urgent bool
}

// AnotherMeRoom reports the AnotherMe of a Human's direct Room, if roomID is one.
func AnotherMeRoom(ctx context.Context, queries *store.Queries, tenantID, roomID string) (store.GetAnotherMeDirectRoomAgentRow, bool, error) {
	row, err := queries.GetAnotherMeDirectRoomAgent(ctx, store.GetAnotherMeDirectRoomAgentParams{RoomID: roomID, TenantID: tenantID})
	if errors.Is(err, pgx.ErrNoRows) {
		return row, false, nil
	}
	return row, err == nil, err
}

// EnqueueTx queues a wake in the caller's transaction. Each wake gets its own
// job; whichever job finds the Room quiet first delivers the whole queue.
func EnqueueTx(ctx context.Context, tx pgx.Tx, wake Wake) error {
	switch wake.Source {
	case SourceReview, SourceRoutine, SourceEvent, SourcePlan, SourceScheduled:
	default:
		return errors.New("quiet wake source is unknown")
	}
	if strings.TrimSpace(wake.Body) == "" || wake.TenantID == "" || wake.RoomID == "" {
		return errors.New("quiet wake is incomplete")
	}
	if wake.Source == SourceEvent && wake.Grant == nil {
		return ErrGrantRevoked
	}
	id := newID()
	var tracking pgtype.Text
	if wake.TrackingItemID != "" {
		tracking = pgtype.Text{String: wake.TrackingItemID, Valid: true}
	}
	var firedRoutineID, firedRoutineInstruction pgtype.Text
	if wake.FiredRoutine != nil {
		firedRoutineID = pgtype.Text{String: wake.FiredRoutine.ID, Valid: true}
		firedRoutineInstruction = pgtype.Text{String: wake.FiredRoutine.Instruction, Valid: true}
	}
	grant, err := json.Marshal(wake.Grant)
	if err != nil {
		return err
	}
	now := time.Now().UTC()
	var deliverAt pgtype.Timestamptz
	if wake.DeliverAt != nil {
		deliverAt = pgtype.Timestamptz{Time: wake.DeliverAt.UTC(), Valid: true}
	}
	if err := store.New(tx).InsertPendingWake(ctx, store.InsertPendingWakeParams{
		ID: id, TenantID: wake.TenantID, RoomID: wake.RoomID, AuthorActorID: wake.Author.ID,
		ConnectionGrant: grant, AgentActorID: wake.Agent.ID, Body: wake.Body, TrackingItemID: tracking, PlanItemIds: wake.PlanItemIDs, Source: wake.Source,
		FiredRoutineID: firedRoutineID, FiredRoutineInstruction: firedRoutineInstruction,
		DeliverAt: deliverAt, Urgent: wake.Urgent,
	}); err != nil {
		return err
	}
	if wake.DeliverAt == nil || !wake.DeliverAt.After(now) {
		if err := store.New(tx).NotifyVoiceLiveRoomAlert(ctx, store.NotifyVoiceLiveRoomAlertParams{RoomID: wake.RoomID, WakeID: id}); err != nil {
			return err
		}
	}
	return jobs.InsertTx(ctx, tx, deliverArgs{WakeID: id}, deliverInsertOpts(wake, now))
}

func deliverInsertOpts(wake Wake, now time.Time) *river.InsertOpts {
	var scheduledAt time.Time
	if wake.DeliverAt != nil {
		scheduledAt = wake.DeliverAt.UTC()
	}
	if wake.Source == SourceEvent {
		settleAt := now.UTC().Add(EventSettle)
		if scheduledAt.Before(settleAt) {
			scheduledAt = settleAt
		}
	}
	if scheduledAt.IsZero() {
		return nil
	}
	return &river.InsertOpts{ScheduledAt: scheduledAt}
}

type deliverArgs struct {
	WakeID string `json:"wake_id"`
}

func (deliverArgs) Kind() string { return "proactive.quiet_wake" }

func (deliverArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{Queue: jobs.QueueDefault, MaxAttempts: 10}
}

// AddWorker registers delivery after Window of quiet.
func AddWorker(workers *river.Workers, pool *pgxpool.Pool, logger *slog.Logger) {
	river.AddWorker(workers, &worker{pool: pool, logger: logger, now: time.Now})
}

type worker struct {
	river.WorkerDefaults[deliverArgs]
	pool   *pgxpool.Pool
	logger *slog.Logger
	now    func() time.Time
}

func (w *worker) Work(ctx context.Context, job *river.Job[deliverArgs]) error {
	wait, err := Deliver(ctx, w.pool, job.Args.WakeID, w.now(), Window)
	if err != nil {
		return err
	}
	if wait > 0 {
		return river.JobSnooze(wait)
	}
	return nil
}

// Deliver sends the Room's queued wakes in order once the Room is quiet. It
// returns how long to wait when the Room is still in conversation, and zero
// once delivered or when the wake was already delivered or cancelled.
func Deliver(ctx context.Context, pool *pgxpool.Pool, wakeID string, now time.Time, quiet time.Duration) (time.Duration, error) {
	queries := store.New(pool)
	wake, err := queries.GetPendingWakeRoom(ctx, wakeID)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && wake.DeliveredAt.Valid {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries = queries.WithTx(tx)
	if err := queries.LockRoomPendingWakes(ctx, wake.RoomID); err != nil {
		return 0, err
	}
	pending, err := queries.ListUndeliveredWakes(ctx, wake.RoomID)
	if err != nil || len(pending) == 0 {
		return 0, err
	}
	last, err := queries.GetRoomLastConversationAt(ctx, wake.RoomID)
	if err != nil {
		return 0, err
	}
	if wait := deliverWait(pending, now, Wait(last, now, quiet)); wait > 0 {
		return wait, nil
	}
	deliver, snooze, err := planWakeDelivery(pending, wakeID, now, func(item store.ProactivePendingWake) (bool, error) {
		return checkWakeGrant(ctx, queries, item)
	})
	if err != nil {
		return 0, err
	}
	// Lock all matters together. Wakes retain their Room order, which may
	// be the exact reverse of the order used by a concurrent Memory batch.
	var ids, owners []string
	rebuild := make(map[string][]string)
	for _, item := range deliver {
		if item.TrackingItemID.Valid {
			ids = append(ids, item.TrackingItemID.String)
		}
		if item.Source == SourcePlan {
			ids = append(ids, item.PlanItemIds...)
			if len(item.PlanItemIds) == 0 {
				owners = append(owners, item.AuthorActorID)
				rebuild[item.AuthorActorID] = nil
			}
		}
	}
	open, err := LockDeliveryItems(ctx, queries, ids, owners)
	if err != nil {
		return 0, err
	}
	for id, row := range open {
		if _, ok := rebuild[row.OwnerActorID]; ok {
			rebuild[row.OwnerActorID] = append(rebuild[row.OwnerActorID], id)
		}
	}
	ready := deliver[:0]
	for _, item := range deliver {
		if item.TrackingItemID.Valid && open[item.TrackingItemID.String].TenantID != item.TenantID {
			if err := queries.DeletePendingWake(ctx, item.ID); err != nil {
				return 0, err
			}
			continue
		}
		if item.Source == SourcePlan {
			// Reconcile legacy snapshots once per owner. Restrict the second
			// lookup to the locked set even if more items have since appeared.
			if all, legacy := rebuild[item.AuthorActorID]; legacy {
				item.PlanItemIds = all
				rebuild[item.AuthorActorID] = nil
			} else {
				item.PlanItemIds = slices.DeleteFunc(item.PlanItemIds, func(id string) bool { return open[id].OwnerActorID != item.AuthorActorID })
			}
			if len(item.PlanItemIds) > 0 {
				if err := refreshPlan(ctx, tx, queries, &item); err != nil {
					return 0, err
				}
			}
			if len(item.PlanItemIds) == 0 {
				if err := queries.DeletePendingWake(ctx, item.ID); err != nil {
					return 0, err
				}
				continue
			}
		}
		ready = append(ready, item)
	}
	for _, item := range ready {
		if err := deliverOne(ctx, queries, item); err != nil {
			return 0, err
		}
	}
	if err := queries.DeleteOldDeliveredWakes(ctx, wake.RoomID); err != nil {
		return 0, err
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return snooze, nil
}

// LockDeliveryItems returns the open items behind a batch of persisted
// deliveries. Only a legacy plan needs all open items of its owner.
func LockDeliveryItems(ctx context.Context, q *store.Queries, ids, owners []string) (map[string]store.LockDeliveryTrackingItemsRow, error) {
	if len(ids) == 0 && len(owners) == 0 {
		return nil, nil
	}
	rows, err := q.LockDeliveryTrackingItems(ctx, store.LockDeliveryTrackingItemsParams{Ids: ids, RebuildOwners: owners})
	if err != nil {
		return nil, err
	}
	open := make(map[string]store.LockDeliveryTrackingItemsRow, len(rows))
	for _, row := range rows {
		open[row.ID] = row
	}
	return open, nil
}

func isWakeDue(item store.ProactivePendingWake, now time.Time) bool {
	return !item.DeliverAt.Valid || !item.DeliverAt.Time.After(now)
}

func deliverWait(pending []store.ProactivePendingWake, now time.Time, quietWait time.Duration) time.Duration {
	var earliestDeferred time.Time
	for _, item := range pending {
		if isWakeDue(item, now) {
			return quietWait
		}
		if earliestDeferred.IsZero() || item.DeliverAt.Time.Before(earliestDeferred) {
			earliestDeferred = item.DeliverAt.Time
		}
	}
	return max(quietWait, earliestDeferred.Sub(now))
}

func planWakeDelivery(
	pending []store.ProactivePendingWake,
	wakeID string,
	now time.Time,
	checkGrant func(store.ProactivePendingWake) (bool, error),
) ([]store.ProactivePendingWake, time.Duration, error) {
	urgentDeliver := make([]store.ProactivePendingWake, 0, len(pending))
	normalDeliver := make([]store.ProactivePendingWake, 0, len(pending))
	var targetDeferredAt time.Time
	for _, item := range pending {
		if !isWakeDue(item, now) {
			if item.ID == wakeID {
				targetDeferredAt = item.DeliverAt.Time
			}
			continue
		}
		ok, err := checkGrant(item)
		if err != nil {
			return nil, 0, err
		}
		if !ok {
			continue
		}
		if item.Urgent {
			urgentDeliver = append(urgentDeliver, item)
		} else {
			normalDeliver = append(normalDeliver, item)
		}
	}
	urgentDeliver = append(urgentDeliver, normalDeliver...)
	if !targetDeferredAt.IsZero() {
		return urgentDeliver, targetDeferredAt.Sub(now), nil
	}
	return urgentDeliver, 0, nil
}

func checkWakeGrant(ctx context.Context, queries *store.Queries, item store.ProactivePendingWake) (bool, error) {
	var grant *GrantReference
	if err := json.Unmarshal(item.ConnectionGrant, &grant); err != nil {
		return false, err
	}
	if item.Source != SourceEvent && grant == nil {
		return true, nil
	}
	err := grant.Check(ctx, queries)
	if errors.Is(err, ErrGrantRevoked) || err == nil && (grant.TenantID != item.TenantID || grant.AgentActorID != item.AgentActorID) {
		if err := queries.DeletePendingWake(ctx, item.ID); err != nil {
			return false, err
		}
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}

// Wait is how long until the Room has been quiet for the quiet window.
func Wait(lastConversation pgtype.Timestamptz, now time.Time, quiet time.Duration) time.Duration {
	if !lastConversation.Valid || lastConversation.InfinityModifier != pgtype.Finite {
		return 0
	}
	return max(0, lastConversation.Time.Add(quiet).Sub(now))
}

func deliverOne(ctx context.Context, queries *store.Queries, wake store.ProactivePendingWake) error {
	author, err := queries.GetActor(ctx, store.GetActorParams{ID: wake.AuthorActorID, TenantID: wake.TenantID})
	if err != nil {
		return err
	}
	agent, err := queries.GetActor(ctx, store.GetActorParams{ID: wake.AgentActorID, TenantID: wake.TenantID})
	if err != nil {
		return err
	}
	content, err := messagecreation.Normalize([]messagecreation.Segment{
		{Type: "reference", Content: "@" + agent.DisplayName, Target: agent.ID, TargetType: "agent"},
		{Type: "text", Content: " " + wake.Body},
	})
	if err != nil {
		return err
	}
	draft := messagecreation.Draft{
		TenantID: wake.TenantID, RoomID: wake.RoomID, Author: author, Content: content, Kind: "agent_runtime",
	}
	if wake.FiredRoutineID.Valid {
		draft.FiredRoutine = &messagecreation.FiredRoutine{ID: wake.FiredRoutineID.String, Instruction: wake.FiredRoutineInstruction.String}
	}
	created, err := messagecreation.Create(ctx, queries, draft)
	if err != nil {
		return err
	}
	return queries.MarkWakeDelivered(ctx, store.MarkWakeDeliveredParams{ID: wake.ID, MessageID: created.Message.ID, Body: wake.Body, PlanItemIds: wake.PlanItemIds})
}

func newID() string {
	bytes := make([]byte, 16)
	if _, err := rand.Read(bytes); err != nil {
		panic(err)
	}
	return "pwake_" + hex.EncodeToString(bytes)
}

// QueueTrackingPlanTx saves the changed items and their planning obligation
// under the caller's commit, including the River job that delivers the wake.
func QueueTrackingPlanTx(ctx context.Context, tx pgx.Tx, owner TrackingOwner, itemIDs []string) error {
	queries := store.New(tx)
	items, err := queries.ListOpenTrackingItemsByID(ctx, store.ListOpenTrackingItemsByIDParams{
		TenantID: owner.TenantID, OwnerActorID: owner.ActorID, Ids: itemIDs,
	})
	if err != nil || len(items) == 0 {
		return err
	}
	chat, err := queries.GetAnotherMeChat(ctx, store.GetAnotherMeChatParams{
		TenantID: owner.TenantID, HumanActorID: owner.ActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) || err == nil && !chat.RoomID.Valid {
		return nil
	}
	if err != nil {
		return err
	}
	human, err := queries.GetActor(ctx, store.GetActorParams{ID: owner.ActorID, TenantID: owner.TenantID})
	if err != nil {
		return err
	}
	agent, err := queries.GetActor(ctx, store.GetActorParams{ID: chat.AgentActorID, TenantID: owner.TenantID})
	if err != nil {
		return err
	}
	_, specific, err := ReadGuideline(ctx, queries, owner.TenantID, owner.ActorID)
	if err != nil {
		return err
	}
	return enqueuePlanBatches(ctx, tx, Wake{Source: SourcePlan, TenantID: owner.TenantID, RoomID: chat.RoomID.String, Author: human, Agent: agent}, specific, items)
}

func enqueuePlanBatches(ctx context.Context, tx pgx.Tx, wake Wake, specific []string, items []store.ListOpenTrackingItemsByIDRow) error {
	for len(items) > 0 {
		wake.Body, wake.PlanItemIDs = PlanPrompt(specific, items)
		if err := EnqueueTx(ctx, tx, wake); err != nil {
			return err
		}
		items = items[len(wake.PlanItemIDs):]
	}
	return nil
}

// A plan waits for the Room to go quiet. During that wait the Human may
// cancel one matter or change its date without invalidating the other IDs.
func refreshPlan(ctx context.Context, tx pgx.Tx, q *store.Queries, wake *store.ProactivePendingWake) error {
	items, err := q.ListOpenTrackingItemsByID(ctx, store.ListOpenTrackingItemsByIDParams{TenantID: wake.TenantID, OwnerActorID: wake.AuthorActorID, Ids: wake.PlanItemIds})
	if err != nil {
		return err
	}
	if len(items) == 0 {
		wake.PlanItemIds = nil
		return nil
	}
	_, specific, err := ReadGuideline(ctx, q, wake.TenantID, wake.AuthorActorID)
	if err != nil {
		return err
	}
	wake.Body, wake.PlanItemIds = PlanPrompt(specific, items)
	// Edits and legacy reconciliation can exceed a single wake's text budget.
	if tail := items[len(wake.PlanItemIds):]; len(tail) > 0 {
		return enqueuePlanBatches(ctx, tx, Wake{
			Source: SourcePlan, TenantID: wake.TenantID, RoomID: wake.RoomID,
			Author: store.Actor{ID: wake.AuthorActorID}, Agent: store.Actor{ID: wake.AgentActorID},
		}, specific, tail)
	}
	return nil
}

// ReadGuideline reads the latest bounded set of personal rules for a wake.
func ReadGuideline(ctx context.Context, q *store.Queries, tenantID, ownerID string) (int, []string, error) {
	row, err := q.GetLatestProactiveGuideline(ctx, store.GetLatestProactiveGuidelineParams{TenantID: tenantID, OwnerActorID: ownerID})
	if errors.Is(err, pgx.ErrNoRows) {
		return 1, nil, nil
	}
	if err != nil {
		return 0, nil, err
	}
	var specific []string
	if err := json.Unmarshal(row.Specific, &specific); err != nil {
		return 0, nil, err
	}
	return int(row.Version), specific[:min(20, len(specific))], nil
}

// RunTrackingIDs returns the matters behind an autonomous Run. If any
// independent source also needs a reply, the Run cannot be cancelled as a unit.
func RunTrackingIDs(origins []store.ListRunFollowUpOriginsRow) []string {
	if len(origins) == 0 || !origins[0].Initial {
		return nil
	}
	var ids []string
	for _, origin := range origins {
		switch {
		case origin.TrackingItemID != "":
			ids = append(ids, origin.TrackingItemID)
		case len(origin.PlanItemIds) > 0:
			ids = append(ids, origin.PlanItemIds...)
		default:
			return nil
		}
	}
	return ids
}
