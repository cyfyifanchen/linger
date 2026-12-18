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

	// legacyRelayMaxBulkRate caps bulk download bursts on Relay links when the
	// phone has not negotiated downlink flow-control windows, keeping mobile
	// decryption and Relay send buffers from saturating.
	legacyRelayMaxBulkRate = 1024 * 1024 // 1 MiB/s
	legacyRelayMinBulkRate = 32 * 1024   // 32 KiB/s
	legacyRelayRateStep    = 64 * 1024   // +64 KiB/s additive recovery

	slowWriteThreshold       = 50 * time.Millisecond
	fastWriteThreshold       = 25 * time.Millisecond
	minBulkBackoff           = 20 * time.Millisecond
	maxBulkBackoff           = 2 * time.Second
	bulkRateIncreaseInterval = time.Second
)

type outboundFrame struct {
	plaintext    []byte
	payloadBytes int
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

	mu              sync.Mutex
	closed          bool
	control         []outboundFrame
	controlSpace    chan struct{}
	urgent          []outboundFrame
	urgentSpace     chan struct{}
	streams         map[uint32]*streamOutQueue
	interactiveRing []*streamOutQueue
	bulkRing        []*streamOutQueue
}

func newOutboundQueue(sessionCtx context.Context) *outboundQueue {
	return &outboundQueue{
		sessionCtx:   sessionCtx,
		notify:       make(chan struct{}, 1),
		controlSpace: make(chan struct{}, 1),
		urgentSpace:  make(chan struct{}, 1),
		streams:      map[uint32]*streamOutQueue{},
	}
}

func (q *outboundQueue) signalWriter() {
	select {
	case q.notify <- struct{}{}:
	default:
	}
}

func signalChan(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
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
	for _, sq := range q.streams {
		sq.frames = nil
		sq.scheduled = false
		sq.purged = true
		signalChan(sq.space)
	}
	clear(q.streams)
	q.mu.Unlock()
	signalChan(q.controlSpace)
	signalChan(q.urgentSpace)
	q.signalWriter()
}

func (q *outboundQueue) enqueueControl(ctx context.Context, encoded []byte) error {
	for {
		if err := ctx.Err(); err != nil {
			return context.Cause(ctx)
		}
		q.mu.Lock()
		if q.closed {
			q.mu.Unlock()
			return context.Cause(q.sessionCtx)
		}
		if len(q.control) < controlQueueDepth {
			q.control = append(q.control, outboundFrame{plaintext: encoded})
			if len(q.control) < controlQueueDepth {
				signalChan(q.controlSpace)
			}
			q.mu.Unlock()
			q.signalWriter()
			return nil
		}
		q.mu.Unlock()
		select {
		case <-q.controlSpace:
		case <-ctx.Done():
			return context.Cause(ctx)
		case <-q.sessionCtx.Done():
			return context.Cause(q.sessionCtx)
		}
	}
}

func (q *outboundQueue) enqueueUrgent(ctx context.Context, encoded []byte) error {
	for {
		if err := ctx.Err(); err != nil {
			return context.Cause(ctx)
		}
		q.mu.Lock()
		if q.closed {
			q.mu.Unlock()
			return context.Cause(q.sessionCtx)
		}
		if len(q.urgent) < urgentQueueDepth {
			q.urgent = append(q.urgent, outboundFrame{plaintext: encoded})
			if len(q.urgent) < urgentQueueDepth {
				signalChan(q.urgentSpace)
			}
			q.mu.Unlock()
			q.signalWriter()
			return nil
		}
		q.mu.Unlock()
		select {
		case <-q.urgentSpace:
		case <-ctx.Done():
			return context.Cause(ctx)
		case <-q.sessionCtx.Done():
			return context.Cause(q.sessionCtx)
		}
	}
}

func (q *outboundQueue) enqueueStream(ctx context.Context, streamID uint32, encoded []byte, payloadBytes int, class streamClass) error {
	for {
		if err := ctx.Err(); err != nil {
			return context.Cause(ctx)
		}
		q.mu.Lock()
		if q.closed {
			q.mu.Unlock()
			return context.Cause(q.sessionCtx)
		}
		sq := q.streams[streamID]
		if sq == nil {
			sq = &streamOutQueue{
				id:    streamID,
				class: class,
				space: make(chan struct{}, 1),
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
		if len(sq.frames) < limit {
			sq.frames = append(sq.frames, outboundFrame{
				plaintext:    encoded,
				payloadBytes: payloadBytes,
				bulk:         sq.class == streamBulk,
			})
			q.scheduleStreamLocked(sq)
			if len(sq.frames) < limit {
				signalChan(sq.space)
			}
			q.mu.Unlock()
			q.signalWriter()
			return nil
		}
		space := sq.space
		q.mu.Unlock()
		select {
		case <-space:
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

// purgeStream discards every unsent frame queued for streamID and wakes any
// blocked producer so cancelled downloads never keep flooding the socket.
func (q *outboundQueue) purgeStream(streamID uint32) {
	q.mu.Lock()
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
	sq.frames = nil
	sq.purged = true
	signalChan(sq.space)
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
		signalChan(q.controlSpace)
		return f, 0, true
	}
	if len(q.urgent) > 0 {
		f := q.urgent[0]
		q.urgent[0] = outboundFrame{}
		q.urgent = q.urgent[1:]
		if len(q.urgent) == 0 {
			q.urgent = nil
		}
		signalChan(q.urgentSpace)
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
	signalChan(sq.space)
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
		backoff := min(max(writeElapsed, minBulkBackoff), maxBulkBackoff)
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
	backoff := min(max(writeElapsed, minBulkBackoff), maxBulkBackoff)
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
