package mobilegateway

import (
	"context"
	"sync"
	"time"
)

type streamClass uint8

const (
	streamInteractive streamClass = iota
	streamBulk
)

const (
	controlQueueDepth           = 64
	urgentQueueDepth            = 256
	interactiveStreamQueueDepth = 16
	bulkStreamQueueDepth        = 2

	// Session-wide bounds on queued HTTP stream response frames so finished
	// handlers cannot accumulate unbounded backlogs on a stalled link while
	// still allowing control and urgent traffic to pass unimpeded.
	maxStreamQueuedFrames = 256
	maxStreamQueuedBytes  = 8 * 1024 * 1024

	// legacyRelayMaxBulkRate caps bulk download bursts on Relay links when the
	// phone has not negotiated downlink flow-control windows, keeping mobile
	// decryption and Relay send buffers from saturating.
	legacyRelayMaxBulkRate = 1024 * 1024 // 1 MiB/s
	legacyRelayMinBulkRate = 32 * 1024   // 32 KiB/s
	legacyRelayRateStep    = 64 * 1024   // +64 KiB/s additive recovery

	slowWriteThreshold       = 50 * time.Millisecond
	fastWriteThreshold       = 25 * time.Millisecond
	maxBulkBackoff           = 2 * time.Second
	bulkRateIncreaseInterval = time.Second
)

type outboundFrame struct {
	plaintext    []byte
	payloadBytes int
	streamID     uint32
	keepOnPurge  bool
	bulk         bool
}

type streamOutQueue struct {
	id        uint32
	class     streamClass
	frames    []outboundFrame
	space     chan struct{}
	scheduled bool
	finished  bool
	purged    bool
}

// outboundQueue schedules session frames across four priority tiers:
// control (ping/pong, approval) > urgent (voice socket, upload window credits,
// stream resets) > interactive HTTP/SSE (round-robin per stream) > bulk
// downloads (round-robin per stream, bounded to two queued frames per stream).
// Per-stream FIFO ordering is preserved across interactive -> bulk demotion,
// and aborting a stream purges its unsent queued frames immediately.
type outboundQueue struct {
	sessionCtx context.Context
	notify     chan struct{}

	mu               sync.Mutex
	closed           bool
	control          []outboundFrame
	controlSpace     chan struct{}
	urgent           []outboundFrame
	urgentSpace      chan struct{}
	streams          map[uint32]*streamOutQueue
	streamFrames     int
	streamBytes      int
	streamSpace      chan struct{}
	urgentWaiters    int
	interactiveRing  []*streamOutQueue
	bulkRing         []*streamOutQueue
	beforeStreamLock func()                // test-only barrier before acquiring q.mu in enqueueStream
	afterBoundedWake func(context.Context) // test-only hook right after waking from waitCh in enqueueBounded
}

func newOutboundQueue(sessionCtx context.Context) *outboundQueue {
	return &outboundQueue{
		sessionCtx:   sessionCtx,
		notify:       make(chan struct{}, 1),
		controlSpace: make(chan struct{}),
		urgentSpace:  make(chan struct{}),
		streamSpace:  make(chan struct{}),
		streams:      map[uint32]*streamOutQueue{},
	}
}

func (q *outboundQueue) signalWriter() {
	select {
	case q.notify <- struct{}{}:
	default:
	}
}

// broadcastSpaceLocked wakes every goroutine waiting for space on *ch by
// closing it and installing a fresh channel. Must be called with q.mu held.
func broadcastSpaceLocked(ch *chan struct{}) {
	close(*ch)
	*ch = make(chan struct{})
}

func (q *outboundQueue) close() {
	q.mu.Lock()
	if q.closed {
		q.mu.Unlock()
		return
	}
	q.closed = true
	q.control = nil
	q.urgent = nil
	q.interactiveRing = nil
	q.bulkRing = nil
	q.streamFrames = 0
	q.streamBytes = 0
	for _, sq := range q.streams {
		sq.frames = nil
		sq.scheduled = false
		sq.purged = true
		broadcastSpaceLocked(&sq.space)
	}
	clear(q.streams)
	broadcastSpaceLocked(&q.controlSpace)
	broadcastSpaceLocked(&q.urgentSpace)
	broadcastSpaceLocked(&q.streamSpace)
	q.mu.Unlock()
	q.signalWriter()
}

func (q *outboundQueue) enqueueBounded(ctx context.Context, queue *[]outboundFrame, space *chan struct{}, limit int, frame outboundFrame) error {
	for {
		q.mu.Lock()
		if q.closed {
			q.mu.Unlock()
			return context.Cause(q.sessionCtx)
		}
		if err := ctx.Err(); err != nil {
			q.mu.Unlock()
			return context.Cause(ctx)
		}
		if len(*queue) < limit {
			*queue = append(*queue, frame)
			q.mu.Unlock()
			q.signalWriter()
			return nil
		}
		waitCh := *space
		isUrgent := queue == &q.urgent
		if isUrgent {
			q.urgentWaiters++
		}
		q.mu.Unlock()
		var waitErr error
		select {
		case <-waitCh:
			if q.afterBoundedWake != nil {
				q.afterBoundedWake(ctx)
			}
		case <-ctx.Done():
			waitErr = context.Cause(ctx)
		case <-q.sessionCtx.Done():
			waitErr = context.Cause(q.sessionCtx)
		}
		if isUrgent {
			q.mu.Lock()
			q.urgentWaiters--
			q.mu.Unlock()
		}
		if waitErr != nil {
			return waitErr
		}
	}
}

func (q *outboundQueue) enqueueControl(ctx context.Context, encoded []byte) error {
	return q.enqueueBounded(ctx, &q.control, &q.controlSpace, controlQueueDepth, outboundFrame{
		plaintext: encoded,
	})
}

func (q *outboundQueue) enqueueUrgent(ctx context.Context, encoded []byte) error {
	return q.enqueueUrgentStream(ctx, 0, false, encoded)
}

func (q *outboundQueue) enqueueUrgentStream(ctx context.Context, streamID uint32, keepOnPurge bool, encoded []byte) error {
	return q.enqueueBounded(ctx, &q.urgent, &q.urgentSpace, urgentQueueDepth, outboundFrame{
		plaintext:   encoded,
		streamID:    streamID,
		keepOnPurge: keepOnPurge,
	})
}

func (q *outboundQueue) enqueueStream(ctx context.Context, streamID uint32, encoded []byte, payloadBytes int, class streamClass) error {
	for {
		if q.beforeStreamLock != nil {
			q.beforeStreamLock()
		}
		q.mu.Lock()
		if q.closed {
			q.mu.Unlock()
			return context.Cause(q.sessionCtx)
		}
		// Re-check ctx under q.mu so an abort's cancel -> purgeStream sequence
		// cannot be raced by a concurrent first-frame enqueue.
		if err := ctx.Err(); err != nil {
			q.mu.Unlock()
			return context.Cause(ctx)
		}
		sq := q.streams[streamID]
		if sq == nil {
			sq = &streamOutQueue{
				id:    streamID,
				class: class,
				space: make(chan struct{}),
			}
			q.streams[streamID] = sq
		}
		if sq.purged {
			q.mu.Unlock()
			if ctx.Err() != nil {
				return context.Cause(ctx)
			}
			return errStreamReset
		}
		if sq.class != class {
			q.moveStreamClassLocked(sq, class)
		}
		limit := interactiveStreamQueueDepth
		if sq.class == streamBulk {
			limit = bulkStreamQueueDepth
		}
		sessionHasRoom := q.streamFrames < maxStreamQueuedFrames &&
			(q.streamFrames == 0 || q.streamBytes+len(encoded) <= maxStreamQueuedBytes)
		if len(sq.frames) < limit && sessionHasRoom {
			sq.frames = append(sq.frames, outboundFrame{
				plaintext:    encoded,
				payloadBytes: payloadBytes,
				streamID:     streamID,
				bulk:         sq.class == streamBulk,
			})
			q.streamFrames++
			q.streamBytes += len(encoded)
			q.scheduleStreamLocked(sq)
			q.mu.Unlock()
			q.signalWriter()
			return nil
		}
		sqSpace := sq.space
		streamSpace := q.streamSpace
		q.mu.Unlock()
		select {
		case <-sqSpace:
		case <-streamSpace:
		case <-ctx.Done():
			return context.Cause(ctx)
		case <-q.sessionCtx.Done():
			return context.Cause(q.sessionCtx)
		}
	}
}

func (q *outboundQueue) scheduleStreamLocked(sq *streamOutQueue) {
	if sq.scheduled || len(sq.frames) == 0 {
		return
	}
	sq.scheduled = true
	if sq.class == streamBulk {
		q.bulkRing = append(q.bulkRing, sq)
	} else {
		q.interactiveRing = append(q.interactiveRing, sq)
	}
}

func (q *outboundQueue) moveStreamClassLocked(sq *streamOutQueue, next streamClass) {
	if sq.class == next {
		return
	}
	if sq.scheduled {
		if sq.class == streamBulk {
			q.bulkRing = removeStreamFromRing(q.bulkRing, sq)
		} else {
			q.interactiveRing = removeStreamFromRing(q.interactiveRing, sq)
		}
	}
	sq.class = next
	if sq.scheduled {
		if next == streamBulk {
			q.bulkRing = append(q.bulkRing, sq)
		} else {
			q.interactiveRing = append(q.interactiveRing, sq)
		}
	}
}

func removeStreamFromRing(ring []*streamOutQueue, target *streamOutQueue) []*streamOutQueue {
	for i, item := range ring {
		if item == target {
			copy(ring[i:], ring[i+1:])
			ring[len(ring)-1] = nil
			return ring[:len(ring)-1]
		}
	}
	return ring
}

// purgeStream discards every unsent frame queued for streamID across both the
// stream queue and urgent queue (preserving reset frames) and wakes any
// blocked producer so cancelled downloads and voice bridges never keep
// flooding the socket.
func (q *outboundQueue) purgeStream(streamID uint32) {
	q.mu.Lock()
	if streamID != 0 && len(q.urgent) > 0 {
		kept := q.urgent[:0]
		removedUrgent := false
		for _, f := range q.urgent {
			if f.streamID == streamID && !f.keepOnPurge {
				removedUrgent = true
				continue
			}
			kept = append(kept, f)
		}
		if removedUrgent {
			for i := len(kept); i < len(q.urgent); i++ {
				q.urgent[i] = outboundFrame{}
			}
			if len(kept) == 0 {
				q.urgent = nil
			} else {
				q.urgent = kept
			}
			broadcastSpaceLocked(&q.urgentSpace)
		}
	}
	sq := q.streams[streamID]
	if sq == nil {
		q.mu.Unlock()
		return
	}
	if sq.scheduled {
		if sq.class == streamBulk {
			q.bulkRing = removeStreamFromRing(q.bulkRing, sq)
		} else {
			q.interactiveRing = removeStreamFromRing(q.interactiveRing, sq)
		}
		sq.scheduled = false
	}
	removedFrames := len(sq.frames)
	removedBytes := 0
	for _, f := range sq.frames {
		removedBytes += len(f.plaintext)
	}
	sq.frames = nil
	sq.purged = true
	if removedFrames > 0 {
		q.streamFrames -= removedFrames
		q.streamBytes -= removedBytes
		broadcastSpaceLocked(&q.streamSpace)
	}
	broadcastSpaceLocked(&sq.space)
	if sq.finished {
		delete(q.streams, streamID)
	}
	q.mu.Unlock()
}

// finishStream marks streamID as having no more frames to enqueue; its queue
// entry is freed once any already-queued frames (such as frameEnd) drain.
func (q *outboundQueue) finishStream(streamID uint32) {
	q.mu.Lock()
	sq := q.streams[streamID]
	if sq != nil {
		sq.finished = true
		if len(sq.frames) == 0 {
			delete(q.streams, streamID)
		}
	}
	q.mu.Unlock()
}

// next selects the highest-priority ready frame. When only bulk frames are
// queued and pacer requests a pacing/backoff wait, it leaves the bulk frame
// queued (so a concurrent reset can still purge it) and returns waitFor > 0.
func (q *outboundQueue) next(now time.Time, pacer *bulkPacer) (outboundFrame, time.Duration, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return outboundFrame{}, 0, false
	}
	if len(q.control) > 0 {
		f := q.control[0]
		q.control[0] = outboundFrame{}
		q.control = q.control[1:]
		if len(q.control) == 0 {
			q.control = nil
		}
		broadcastSpaceLocked(&q.controlSpace)
		return f, 0, true
	}
	if len(q.urgent) > 0 {
		f := q.urgent[0]
		q.urgent[0] = outboundFrame{}
		q.urgent = q.urgent[1:]
		if len(q.urgent) == 0 {
			q.urgent = nil
		}
		broadcastSpaceLocked(&q.urgentSpace)
		return f, 0, true
	}
	if len(q.interactiveRing) > 0 {
		return q.popRingLocked(&q.interactiveRing), 0, true
	}
	if len(q.bulkRing) > 0 {
		if waitFor := pacer.delay(now); waitFor > 0 {
			return outboundFrame{}, waitFor, false
		}
		return q.popRingLocked(&q.bulkRing), 0, true
	}
	return outboundFrame{}, 0, false
}

func (q *outboundQueue) popRingLocked(ring *[]*streamOutQueue) outboundFrame {
	r := *ring
	sq := r[0]
	copy(r, r[1:])
	r[len(r)-1] = nil
	r = r[:len(r)-1]

	f := sq.frames[0]
	copy(sq.frames, sq.frames[1:])
	sq.frames[len(sq.frames)-1] = outboundFrame{}
	sq.frames = sq.frames[:len(sq.frames)-1]
	q.streamFrames--
	q.streamBytes -= len(f.plaintext)
	if len(sq.frames) == 0 {
		sq.frames = nil
		sq.scheduled = false
		if sq.finished || sq.purged {
			delete(q.streams, sq.id)
		}
	} else {
		r = append(r, sq)
	}
	*ring = r
	broadcastSpaceLocked(&sq.space)
	broadcastSpaceLocked(&q.streamSpace)
	return f
}

// bulkPacer paces bulk frames on unwindowed Relay links and backs off bulk
// traffic whenever wire writes experience TCP/Relay congestion. It is owned
// solely by session.writeLoop.
type bulkPacer struct {
	pacedRelay      bool
	now             func() time.Time
	rateBytesPerSec int
	nextAllowed     time.Time
	lastIncrease    time.Time
}

func newBulkPacer(pacedRelay bool, now func() time.Time) *bulkPacer {
	if now == nil {
		now = time.Now
	}
	return &bulkPacer{
		pacedRelay:      pacedRelay,
		now:             now,
		rateBytesPerSec: legacyRelayMaxBulkRate,
		lastIncrease:    now(),
	}
}

func (p *bulkPacer) delay(now time.Time) time.Duration {
	if p.nextAllowed.IsZero() || !now.Before(p.nextAllowed) {
		return 0
	}
	return p.nextAllowed.Sub(now)
}

func (p *bulkPacer) recordBulkWrite(now time.Time, payloadBytes int, writeElapsed time.Duration) {
	if writeElapsed >= slowWriteThreshold {
		backoff := min(writeElapsed, maxBulkBackoff)
		if p.pacedRelay {
			p.rateBytesPerSec = max(p.rateBytesPerSec/2, legacyRelayMinBulkRate)
			p.lastIncrease = now
			pace := pacingDuration(payloadBytes, p.rateBytesPerSec)
			if pace > backoff {
				backoff = pace
			}
		}
		p.setNextAllowed(now.Add(backoff))
		return
	}
	if !p.pacedRelay {
		p.nextAllowed = time.Time{}
		return
	}
	if writeElapsed < fastWriteThreshold &&
		p.rateBytesPerSec < legacyRelayMaxBulkRate &&
		now.Sub(p.lastIncrease) >= bulkRateIncreaseInterval {
		p.rateBytesPerSec = min(p.rateBytesPerSec+legacyRelayRateStep, legacyRelayMaxBulkRate)
		p.lastIncrease = now
	}
	if pace := pacingDuration(payloadBytes, p.rateBytesPerSec); pace > 0 {
		p.setNextAllowed(now.Add(pace))
	} else {
		p.nextAllowed = time.Time{}
	}
}

func (p *bulkPacer) recordCongestion(now time.Time, writeElapsed time.Duration) {
	if writeElapsed < slowWriteThreshold {
		return
	}
	backoff := min(writeElapsed, maxBulkBackoff)
	if p.pacedRelay {
		p.rateBytesPerSec = max(p.rateBytesPerSec/2, legacyRelayMinBulkRate)
		p.lastIncrease = now
	}
	p.setNextAllowed(now.Add(backoff))
}

func (p *bulkPacer) setNextAllowed(target time.Time) {
	if target.After(p.nextAllowed) {
		p.nextAllowed = target
	}
}

func pacingDuration(payloadBytes, rateBytesPerSec int) time.Duration {
	if payloadBytes <= 0 || rateBytesPerSec <= 0 {
		return 0
	}
	return time.Duration(payloadBytes) * time.Second / time.Duration(rateBytesPerSec)
}
