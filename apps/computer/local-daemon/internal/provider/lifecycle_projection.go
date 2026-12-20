package provider

import (
	"fmt"
	"maps"
	"slices"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

const (
	respondingDelay           = 400 * time.Millisecond
	prefillGraceDelay         = 1800 * time.Millisecond
	prefillSuppressMinPercent = 85
	prefillSuppressMinRemain  = time.Second
	prefillMinUncachedTokens  = 800
)

type prefillEpisode struct {
	pending            bool
	suppressed         bool
	inheritedHighWater bool
	inheritedDone      int64
	inheritedPercent   int
	requestTotal       int64
	deadline           time.Time
	pendingPayload     map[string]any
	pendingPercent     int
	pendingDone        int64
	pendingTotal       int64
	pendingHasData     bool
	baselineAt         time.Time
	baselineDone       int64
	baselineTotal      int64
	lastEmitAt         time.Time
	lastPercent        int
	lastDone           int64
	lastTotal          int64
	hasLast            bool
}

func (projection *eventProjection) nextPhaseID() string {
	projection.phaseSerial++
	return stableEventID("phase", fmt.Sprintf("%s\x00%d", projection.operationID, projection.phaseSerial))
}

func (projection *eventProjection) startPhase(key, kind, title string) []any {
	if projection.phases[key] != "" {
		return nil
	}
	if projection.phases == nil {
		projection.phases = make(map[string]string)
	}
	events := projection.endReasoning()
	if projection.thinking {
		projection.thinking, projection.thinkingTitle = false, ""
		events = append(events, map[string]any{"type": "status.changed", "status": "working"})
	}
	id := projection.nextPhaseID()
	projection.phases[key] = id
	return append(events, map[string]any{"type": "activity.started", "activity_id": id, "kind": kind, "title": title})
}

func (projection *eventProjection) finishPhase(key, outcome string) []any {
	id := projection.phases[key]
	if id == "" {
		return nil
	}
	delete(projection.phases, key)
	return []any{map[string]any{"type": "activity.finished", "activity_id": id, "outcome": outcome}}
}

func (projection *eventProjection) endResponding(outcome string) []any {
	projection.respondingDeadline = time.Time{}
	return projection.finishPhase("responding", outcome)
}

func (projection *eventProjection) endResponse(outcome string) []any {
	events := projection.endResponding(outcome)
	events = append(events, projection.finishPrefilling(outcome)...)
	return append(events, projection.finishPhase("awaiting_model", outcome)...)
}

func (projection *eventProjection) finishPrefilling(outcome string) []any {
	projection.prefill = prefillEpisode{}
	return projection.finishPhase("prefilling_context", outcome)
}

// pausePrefillingForQueue closes any active prefilling_context phase and clears
// any armed grace timer when PolyStrata yields back to queued within the same
// request, while preserving the latest request-scoped workload and inherited
// clamp metadata so a cold retry across a requeue still detects expansion.
func (projection *eventProjection) pausePrefillingForQueue() []any {
	ep := &projection.prefill
	requestTotal := ep.requestTotal
	if requestTotal == 0 {
		if ep.pendingHasData && ep.pendingTotal > 0 {
			requestTotal = ep.pendingTotal
		} else if ep.hasLast && ep.lastTotal > 0 {
			requestTotal = ep.lastTotal
		}
	}
	projection.prefill = prefillEpisode{
		requestTotal:       requestTotal,
		inheritedHighWater: ep.inheritedHighWater,
		inheritedDone:      ep.inheritedDone,
		inheritedPercent:   ep.inheritedPercent,
		baselineTotal:      ep.baselineTotal,
	}
	return projection.finishPhase("prefilling_context", "succeeded")
}

// maxActivityProgressCounter matches the Runner Gateway schema safe-integer ceiling.
const maxActivityProgressCounter int64 = 9007199254740991

// prefillActivityProgress normalizes structured prefill progress counters.
// Managed prefill progress reports the turn's incremental uncached tokens
// in Total/Done (with Cached carrying the already-reused KV prefix count), so
// Total, Done, and Percent directly track incremental prefill progress.
func prefillActivityProgress(p *native.PrefillProgress) (map[string]any, int, int64, int64, bool) {
	if p == nil || p.Total <= 0 || p.Total > maxActivityProgressCounter || p.Done < 0 || p.Done > maxActivityProgressCounter {
		return nil, 0, 0, 0, false
	}
	done := min(p.Done, p.Total)
	total := p.Total
	var pct int
	if p.Percent != nil {
		pct = min(99, max(0, *p.Percent))
	} else {
		pct = int(min(99, max(0, (done*100)/total)))
	}
	payload := map[string]any{
		"done":    done,
		"total":   total,
		"percent": pct,
	}
	if p.Cached > 0 && p.Cached <= maxActivityProgressCounter {
		payload["cached"] = p.Cached
	}
	return payload, pct, done, total, true
}

// cancelPendingPrefill invalidates any un-surfaced prefill episode once run
// cancellation starts so buffered progress or an expiring grace timer cannot
// emit prefilling_context while the native provider is shutting down.
func (projection *eventProjection) cancelPendingPrefill() {
	projection.prefillCanceled = true
	if projection.phases["prefilling_context"] == "" {
		projection.prefill = prefillEpisode{}
		return
	}
	projection.prefill.pending = false
	projection.prefill.deadline = time.Time{}
	projection.prefill.pendingPayload = nil
}

// hasDuePrefill reports whether a pending prefill grace timer is due at now.
func (projection *eventProjection) hasDuePrefill(now time.Time) bool {
	ep := &projection.prefill
	return !projection.prefillCanceled &&
		ep.pending &&
		!ep.deadline.IsZero() &&
		!now.Before(ep.deadline)
}

func (ep *prefillEpisode) clearInheritedClamp() {
	ep.inheritedHighWater = false
	ep.inheritedDone = 0
	ep.inheritedPercent = 0
}

func (ep *prefillEpisode) clearLastEmitted() {
	ep.hasLast = false
	ep.lastPercent = 0
	ep.lastDone = 0
	ep.lastTotal = 0
	ep.lastEmitAt = time.Time{}
}

func (ep *prefillEpisode) setPendingProgress(payload map[string]any, pct int, done, total int64) {
	ep.pendingPayload = payload
	ep.pendingPercent = pct
	ep.pendingDone = done
	ep.pendingTotal = total
	ep.pendingHasData = true
}

func (ep *prefillEpisode) isWithinInheritedClamp(total, done int64, pct int) bool {
	return ep.inheritedHighWater &&
		total == ep.baselineTotal &&
		done <= ep.inheritedDone &&
		pct <= ep.inheritedPercent
}

// beginExpandedRetry resets a hidden (pending or suppressed) prefill episode
// when a cold retry expands the uncached workload. PolyStrata preserves its
// high_water_percent across cold retries and synthesizes prefill_done from it,
// so any non-zero percent on workload expansion is treated as an inherited
// display clamp while real retry throughput is measured from 0 tokens.
func (ep *prefillEpisode) beginExpandedRetry(observedAt time.Time, payload map[string]any, pct int, done, total int64) {
	ep.suppressed = false
	ep.pending = true
	ep.requestTotal = total
	ep.setPendingProgress(payload, pct, done, total)
	ep.baselineAt = observedAt
	ep.baselineTotal = total
	if pct > 0 {
		ep.inheritedHighWater = true
		ep.inheritedDone = done
		ep.inheritedPercent = pct
		ep.baselineDone = 0
	} else {
		ep.clearInheritedClamp()
		ep.baselineDone = done
	}
	ep.deadline = observedAt.Add(prefillGraceDelay)
}

func (ep *prefillEpisode) shouldSuppressAt(now time.Time) bool {
	if !ep.pendingHasData {
		return false
	}
	if ep.pendingTotal < prefillMinUncachedTokens {
		return true
	}
	// A cold retry that expanded the workload while inheriting the producer's
	// previous high-water percentage cannot be judged near-complete until real
	// progress advances past the inherited clamp.
	if ep.inheritedHighWater {
		return false
	}
	if ep.pendingPercent >= prefillSuppressMinPercent {
		return true
	}
	remaining := ep.pendingTotal - ep.pendingDone
	if remaining <= 0 {
		return true
	}
	if !ep.baselineAt.IsZero() && ep.baselineTotal == ep.pendingTotal {
		progressed := ep.pendingDone - ep.baselineDone
		elapsed := now.Sub(ep.baselineAt)
		if progressed > 0 && elapsed > 0 {
			estRemaining := float64(elapsed) * (float64(remaining) / float64(progressed))
			if estRemaining < float64(prefillSuppressMinRemain) {
				return true
			}
		}
	}
	return false
}

func (projection *eventProjection) flushPendingPrefill(now time.Time) []any {
	ep := &projection.prefill
	if projection.prefillCanceled || !ep.pending || ep.deadline.IsZero() || now.Before(ep.deadline) {
		return nil
	}
	ep.deadline = time.Time{}
	if ep.shouldSuppressAt(now) {
		ep.pending = false
		ep.suppressed = true
		ep.pendingPayload = nil
		return nil
	}
	// When surfacing a cold retry still clamped at an inherited producer
	// high-water percent, omit the stale percent until genuine retry progress
	// moves past the clamp so the UI does not sit frozen on a misleading value.
	hasTotals := ep.pendingHasData && !ep.inheritedHighWater
	payload := ep.pendingPayload
	pct := ep.pendingPercent
	done := ep.pendingDone
	total := ep.pendingTotal

	ep.pending = false
	ep.suppressed = false
	ep.pendingPayload = nil
	ep.pendingHasData = false

	events := projection.endResponding("succeeded")
	events = append(events, projection.finishPhase("awaiting_model", "succeeded")...)
	started := projection.startPhase("prefilling_context", "response", "prefilling_context")
	if hasTotals && len(started) > 0 {
		if last, ok := started[len(started)-1].(map[string]any); ok && last["type"] == "activity.started" {
			last["progress"] = payload
		}
		ep.lastEmitAt = now
		ep.lastPercent = pct
		ep.lastDone = done
		ep.lastTotal = total
		ep.hasLast = true
	}
	return append(events, started...)
}

func (projection *eventProjection) updateActivePrefill(
	id string,
	observedAt time.Time,
	payload map[string]any,
	pct int,
	done, total int64,
	hasTotals bool,
) []any {
	if !hasTotals {
		return nil
	}
	ep := &projection.prefill
	if ep.requestTotal > 0 && total > ep.requestTotal {
		wasQuantified := ep.hasLast
		ep.requestTotal = total
		ep.baselineTotal = total
		ep.clearLastEmitted()
		if pct > 0 {
			ep.inheritedHighWater = true
			ep.inheritedDone = done
			ep.inheritedPercent = pct
			if wasQuantified {
				// Clear any already-displayed stale percentage while keeping
				// the active prefilling_context row mounted until real retry
				// progress moves past the inherited clamp.
				return []any{map[string]any{
					"type":        "activity.updated",
					"activity_id": id,
					"detail":      "Working",
					"progress":    map[string]any{"total": total},
				}}
			}
			return nil
		}
		ep.clearInheritedClamp()
	} else {
		ep.requestTotal = total
	}
	if ep.inheritedHighWater {
		if ep.isWithinInheritedClamp(total, done, pct) {
			return nil
		}
		ep.clearInheritedClamp()
	}
	if ep.hasLast && pct < ep.lastPercent {
		pct = ep.lastPercent
		payload["percent"] = pct
	}
	if ep.hasLast && total == ep.lastTotal && done < ep.lastDone {
		done = ep.lastDone
		payload["done"] = done
	}
	pctDelta := pct - ep.lastPercent
	changed := !ep.hasLast || pct != ep.lastPercent || done != ep.lastDone || total != ep.lastTotal
	if ep.hasLast && pctDelta < prefillUpdateMinPercentDelta &&
		(observedAt.Sub(ep.lastEmitAt) < prefillUpdateMinInterval || !changed) {
		return nil
	}
	ep.lastEmitAt = observedAt
	ep.lastPercent = pct
	ep.lastDone = done
	ep.lastTotal = total
	ep.hasLast = true
	return []any{map[string]any{
		"type":        "activity.updated",
		"activity_id": id,
		"detail":      "Working",
		"progress":    payload,
	}}
}

func (projection *eventProjection) updateSuppressedPrefill(
	observedAt time.Time,
	payload map[string]any,
	pct int,
	done, total int64,
	hasTotals bool,
) []any {
	ep := &projection.prefill
	if !hasTotals || !ep.pendingHasData {
		return nil
	}
	if total == ep.pendingTotal {
		if pct > ep.pendingPercent {
			ep.pendingPercent = pct
		}
		if done > ep.pendingDone {
			ep.pendingDone = done
		}
		return nil
	}
	// A cold retry within the same request can expand the uncached workload
	// (e.g. non-finite logits invalidating KV cache); re-open evaluation
	// instead of leaving the expanded retry permanently hidden.
	if total <= ep.pendingTotal || total < prefillMinUncachedTokens {
		return nil
	}
	ep.beginExpandedRetry(observedAt, payload, pct, done, total)
	return projection.endResponding("succeeded")
}

func (projection *eventProjection) updatePendingPrefill(
	observedAt time.Time,
	payload map[string]any,
	pct int,
	done, total int64,
	hasTotals bool,
) []any {
	ep := &projection.prefill
	// Close any stale responding phase while keeping awaiting_model open
	// across the grace window so Status Dock and Sidebar never flicker.
	events := projection.endResponding("succeeded")
	if !ep.pending {
		ep.pending = true
		if !hasTotals {
			ep.deadline = observedAt.Add(prefillGraceDelay)
			return events
		}
		if ep.requestTotal > 0 && total > ep.requestTotal && total >= prefillMinUncachedTokens {
			ep.beginExpandedRetry(observedAt, payload, pct, done, total)
			return events
		}
		ep.requestTotal = total
		ep.setPendingProgress(payload, pct, done, total)
		ep.baselineAt = observedAt
		if ep.isWithinInheritedClamp(total, done, pct) {
			ep.baselineDone = 0
		} else {
			ep.clearInheritedClamp()
			ep.baselineDone = done
			ep.baselineTotal = total
		}
		if total >= prefillMinUncachedTokens {
			ep.deadline = observedAt.Add(prefillGraceDelay)
		}
		return events
	}
	if !hasTotals {
		return events
	}
	if ep.pendingHasData && total == ep.pendingTotal {
		if pct < ep.pendingPercent {
			pct = ep.pendingPercent
			payload["percent"] = pct
		}
		if done < ep.pendingDone {
			done = ep.pendingDone
			payload["done"] = done
		}
		if ep.inheritedHighWater && (done > ep.inheritedDone || pct > ep.inheritedPercent) {
			ep.clearInheritedClamp()
		}
		ep.setPendingProgress(payload, pct, done, total)
		return events
	}
	if ep.requestTotal > 0 && total > ep.requestTotal && total >= prefillMinUncachedTokens {
		ep.beginExpandedRetry(observedAt, payload, pct, done, total)
		return events
	}
	sameBaselineTotal := ep.baselineTotal == total
	ep.requestTotal = total
	ep.baselineAt = observedAt
	ep.baselineDone = done
	ep.baselineTotal = total
	if ep.inheritedHighWater && sameBaselineTotal && done <= ep.inheritedDone && pct <= ep.inheritedPercent {
		ep.baselineDone = 0
	} else {
		ep.clearInheritedClamp()
	}
	ep.setPendingProgress(payload, pct, done, total)
	if total < prefillMinUncachedTokens {
		ep.deadline = time.Time{}
	} else if ep.deadline.IsZero() {
		ep.deadline = observedAt.Add(prefillGraceDelay)
	}
	return events
}

func (projection *eventProjection) projectPrefillProgress(message native.Event) []any {
	progress := message.PrefillProgress
	if progress == nil || projection.prefillCanceled {
		return nil
	}
	switch progress.Stage {
	case "queued":
		events := projection.endResponding("succeeded")
		events = append(events, projection.pausePrefillingForQueue()...)
		return append(events, projection.startPhase("awaiting_model", "response", "awaiting_model")...)
	case "prefilling":
		observedAt := message.ObservedAt
		if observedAt.IsZero() {
			observedAt = time.Now()
		}
		payload, pct, done, total, hasTotals := prefillActivityProgress(progress)
		if id := projection.phases["prefilling_context"]; id != "" {
			return projection.updateActivePrefill(id, observedAt, payload, pct, done, total, hasTotals)
		}
		if projection.prefill.suppressed {
			return projection.updateSuppressedPrefill(observedAt, payload, pct, done, total, hasTotals)
		}
		return projection.updatePendingPrefill(observedAt, payload, pct, done, total, hasTotals)
	default:
		return nil
	}
}

func (projection *eventProjection) noteResponding() []any {
	wasPrefilling := projection.phases["prefilling_context"] != ""
	events := projection.finishPrefilling("succeeded")
	events = append(events, projection.finishPhase("awaiting_model", "succeeded")...)
	if projection.phases["responding"] == "" {
		if wasPrefilling {
			projection.respondingDeadline = time.Time{}
			events = append(events, projection.startPhase("responding", "response", "responding")...)
		} else if projection.respondingDeadline.IsZero() {
			delay := projection.respondingDelay
			if delay == 0 {
				delay = respondingDelay
			}
			projection.respondingDeadline = time.Now().Add(delay)
		}
	}
	return events
}

func (projection *eventProjection) nextDeadline() time.Time {
	next := projection.nextReasoningDeadline()
	if !projection.respondingDeadline.IsZero() && (next.IsZero() || projection.respondingDeadline.Before(next)) {
		next = projection.respondingDeadline
	}
	if !projection.prefill.deadline.IsZero() && (next.IsZero() || projection.prefill.deadline.Before(next)) {
		next = projection.prefill.deadline
	}
	return next
}

func (projection *eventProjection) flushUntil(now time.Time) []any {
	events := projection.flushReasoningUntil(now)
	if !projection.respondingDeadline.IsZero() && !now.Before(projection.respondingDeadline) {
		projection.respondingDeadline = time.Time{}
		events = append(events, projection.startPhase("responding", "response", "responding")...)
	}
	if !projection.prefill.deadline.IsZero() && !now.Before(projection.prefill.deadline) {
		events = append(events, projection.flushPendingPrefill(now)...)
	}
	return events
}

func (projection *eventProjection) finishPhases(runOutcome string) []any {
	events := projection.endResponse(runOutcome)
	events = append(events, projection.finishPhase("context_compaction", runOutcome)...)
	// A review without a verdict was interrupted even when the Run completed.
	for _, key := range slices.Sorted(maps.Keys(projection.phases)) {
		events = append(events, projection.finishPhase(key, "canceled")...)
	}
	return events
}
