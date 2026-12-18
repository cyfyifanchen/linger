import type {
  LocalModelBenchEventRecord,
  LocalModelBenchStatus,
} from "@linger/wire-contracts/runner-gateway/types";
import type { ConnectedRunner } from "./runner-gateway-context.js";

export interface BenchSubscriber {
  readonly connection: ConnectedRunner;
  readonly onEvent: (record: LocalModelBenchEventRecord) => void;
  readonly onDisconnect: () => void;
}

export interface BenchRunCache {
  readonly computerId: string;
  readonly modelId: string;
  connection?: ConnectedRunner;
  active: boolean;
  needsHydration: boolean;
  runId: string;
  lastSeq: number;
  events: LocalModelBenchEventRecord[];
  finishedAtMs?: number;
  readonly subscribers: Set<BenchSubscriber>;
}

export interface BenchResumeCursor {
  readonly runId?: string;
  readonly seq: number;
}

export interface BenchHydrationFailure {
  readonly code: string;
  readonly detail: string;
}

export interface CreateBenchSseStreamOptions {
  readonly connection: ConnectedRunner;
  readonly cache: BenchRunCache;
  readonly cursor: BenchResumeCursor;
  readonly modelId: string;
  readonly keepaliveMs: number;
  readonly signal?: AbortSignal;
  readonly hydrate: (
    preHydrationRunId: string,
    queuedDuringHydration: readonly LocalModelBenchEventRecord[],
  ) => Promise<BenchHydrationFailure | undefined>;
}

const MAX_BUFFERED_EVENTS = 128;
const MAX_SSE_RUN_ID_LENGTH = 128;
const DECIMAL_NON_NEGATIVE_INTEGER = /^(0|[1-9]\d*)$/u;
const textEncoder = new TextEncoder();

export function isTerminalBenchEventType(eventType: string): boolean {
  return (
    eventType === "done" || eventType === "cancelled" || eventType === "error"
  );
}

export function benchCacheKey(computerId: string, modelId: string): string {
  return `${computerId}\0${modelId}`;
}

function parseStrictNonNegativeInt(raw: string): number | undefined {
  if (!DECIMAL_NON_NEGATIVE_INTEGER.test(raw)) {
    return undefined;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

export function parseResumeCursor(
  afterSeq: number | undefined,
  lastEventId: string | undefined,
): BenchResumeCursor {
  const trimmed = lastEventId?.trim();
  if (trimmed) {
    const colon = trimmed.lastIndexOf(":");
    if (colon > 0) {
      const parsedRunId = trimmed.slice(0, colon);
      const parsedSeq = parseStrictNonNegativeInt(trimmed.slice(colon + 1));
      if (parsedSeq !== undefined) {
        return { runId: parsedRunId, seq: parsedSeq };
      }
    }
    const numeric = parseStrictNonNegativeInt(trimmed);
    if (numeric !== undefined) {
      return { seq: numeric };
    }
  }
  if (
    afterSeq !== undefined &&
    Number.isSafeInteger(afterSeq) &&
    afterSeq >= 0
  ) {
    return { seq: afterSeq };
  }
  return { seq: 0 };
}

/**
 * Strips CR, LF, and ASCII control characters from a benchmark run_id before
 * writing an SSE `id:` line so a malformed value can never split or inject
 * SSE frames.
 */
export function sanitizeSseRunId(runId: string): string {
  let out = "";
  for (let i = 0; i < runId.length && out.length < MAX_SSE_RUN_ID_LENGTH; i++) {
    const code = runId.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) {
      continue;
    }
    out += runId[i];
  }
  return out;
}

export function encodeSseEvent(record: LocalModelBenchEventRecord): Uint8Array {
  const safeRunId = sanitizeSseRunId(record.run_id);
  const data = JSON.stringify(record);
  if (!safeRunId) {
    return textEncoder.encode(`event: bench.event\ndata: ${data}\n\n`);
  }
  return textEncoder.encode(
    `id: ${safeRunId}:${record.seq}\nevent: bench.event\ndata: ${data}\n\n`,
  );
}

export function encodeSseEventWithoutId(
  record: LocalModelBenchEventRecord,
): Uint8Array {
  const data = JSON.stringify(record);
  return textEncoder.encode(`event: bench.event\ndata: ${data}\n\n`);
}

export function encodeSseComment(comment: string): Uint8Array {
  return textEncoder.encode(`: ${comment}\n\n`);
}

export function appendToRingBuffer(
  events: LocalModelBenchEventRecord[],
  record: LocalModelBenchEventRecord,
): void {
  if (events.some((existing) => existing.seq === record.seq)) {
    return;
  }
  if (events.length >= MAX_BUFFERED_EVENTS) {
    const dropIndex = events.findIndex(
      (existing) => existing.event_type === "progress",
    );
    if (dropIndex >= 0) {
      events.splice(dropIndex, 1);
    } else if (events.length > 1) {
      events.splice(1, 1);
    } else {
      events.length = 0;
    }
  }
  events.push(record);
  events.sort((a, b) => a.seq - b.seq);
}

/**
 * Decides whether a connecting SSE subscriber must first hydrate from the
 * Daemon's retained ring buffer via `status(afterSeq: 0)`.
 */
export function needsBenchStreamHydration(
  cache: BenchRunCache,
  cursor: BenchResumeCursor,
): boolean {
  if (cache.needsHydration || cache.events.length === 0) {
    return true;
  }
  if (!cache.active) {
    const hasTerminal = cache.events.some((event) =>
      isTerminalBenchEventType(event.event_type),
    );
    if (
      !hasTerminal ||
      cursor.runId === undefined ||
      cache.runId !== cursor.runId
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Merges a Daemon `status` snapshot into the in-memory run cache unless a
 * newer run already delivered live events while the status RPC was in flight.
 * Clears stale cached runs when the Daemon reports no active or retained run
 * (for example after a Daemon restart mid-benchmark or retention expiry).
 */
export function hydrateBenchCacheFromStatus(
  cache: BenchRunCache,
  status: LocalModelBenchStatus,
  preHydrationRunId: string,
  queuedDuringHydration: readonly LocalModelBenchEventRecord[],
): void {
  if (
    queuedDuringHydration.some(
      (event) => !status.run_id || event.run_id !== status.run_id,
    )
  ) {
    return;
  }
  if (
    cache.runId &&
    cache.runId !== preHydrationRunId &&
    cache.runId !== status.run_id
  ) {
    return;
  }
  if (!status.active && !status.run_id && status.events.length === 0) {
    cache.runId = "";
    cache.events = [];
    cache.lastSeq = 0;
    cache.active = false;
    cache.needsHydration = false;
    cache.finishedAtMs = Date.now();
    return;
  }
  if (status.run_id && cache.runId !== status.run_id) {
    cache.runId = status.run_id;
    cache.events = [];
    cache.lastSeq = 0;
    cache.finishedAtMs = undefined;
  }
  for (const ev of status.events) {
    appendToRingBuffer(cache.events, ev);
    if (ev.seq > cache.lastSeq) {
      cache.lastSeq = ev.seq;
    }
  }
  if (status.last_seq > cache.lastSeq) {
    cache.lastSeq = status.last_seq;
  }
  const hasTerminal = cache.events.some((ev) =>
    isTerminalBenchEventType(ev.event_type),
  );
  cache.active = hasTerminal ? false : status.active;
  cache.needsHydration = false;
  if (cache.active) {
    cache.finishedAtMs = undefined;
  } else if (cache.finishedAtMs === undefined) {
    cache.finishedAtMs = Date.now();
  }
}

/**
 * Builds the Server-Sent Events ReadableStream for one subscriber, wiring
 * subscribe-before-hydrate ordering, deduplicated replay, synthetic disconnect
 * and hydration-error frames without SSE `id:`, keepalives, and abort cleanup.
 */
export function createBenchSseStream(
  options: CreateBenchSseStreamOptions,
): ReadableStream<Uint8Array> {
  const { connection, cache, cursor, modelId, keepaliveMs, signal, hydrate } =
    options;

  let subscriber: BenchSubscriber | undefined;
  let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
  let onAbort: (() => void) | undefined;
  let closed = false;
  let hydrating = true;
  const queuedDuringHydration: LocalModelBenchEventRecord[] = [];
  const emittedKeys = new Set<string>();

  const cleanup = () => {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = undefined;
    }
    if (onAbort) {
      signal?.removeEventListener("abort", onAbort);
      onAbort = undefined;
    }
    if (subscriber) {
      cache.subscribers.delete(subscriber);
      subscriber = undefined;
    }
  };

  return new ReadableStream<Uint8Array>({
    start: async (controller) => {
      const closeStream = () => {
        if (closed) return;
        closed = true;
        cleanup();
        try {
          controller.close();
        } catch {
          // Stream already closed or errored by consumer.
        }
      };

      const emitRecord = (record: LocalModelBenchEventRecord): boolean => {
        if (closed) return true;
        const key = `${record.run_id}:${record.seq}`;
        if (emittedKeys.has(key)) {
          return isTerminalBenchEventType(record.event_type);
        }
        if (
          (!cursor.runId || cursor.runId === record.run_id) &&
          record.seq <= cursor.seq
        ) {
          return false;
        }
        emittedKeys.add(key);
        try {
          controller.enqueue(encodeSseEvent(record));
        } catch {
          closeStream();
          return true;
        }
        if (isTerminalBenchEventType(record.event_type)) {
          closeStream();
          return true;
        }
        return false;
      };

      const emitSyntheticErrorAndClose = (
        code: string,
        detail: string,
        fallbackRunId: string,
      ) => {
        if (closed) return;
        const runId = cache.runId || cursor.runId || fallbackRunId;
        const synthetic: LocalModelBenchEventRecord = {
          seq: cache.lastSeq,
          run_id: runId,
          model_id: modelId,
          event_type: "error",
          observed_at: new Date().toISOString(),
          event: {
            schema: "localmodels.bench-event/v1",
            type: "error",
            run_id: runId,
            model: modelId,
            code,
            detail,
          },
        };
        try {
          // Omit SSE `id:` on synthetic error notices so clients keep their
          // Last-Event-ID on the last genuine Daemon event sequence.
          controller.enqueue(encodeSseEventWithoutId(synthetic));
        } catch {
          // Ignore enqueue failures on closed controller.
        }
        closeStream();
      };

      if (signal?.aborted) {
        closeStream();
        return;
      }
      onAbort = () => closeStream();
      signal?.addEventListener("abort", onAbort, { once: true });

      // Subscribe before hydrating so live frames arriving mid-RPC are queued.
      subscriber = {
        connection,
        onEvent: (record) => {
          if (hydrating) {
            queuedDuringHydration.push(record);
            return;
          }
          emitRecord(record);
        },
        onDisconnect: () => {
          emitSyntheticErrorAndClose(
            "COMPUTER_OFFLINE",
            "Local Computer disconnected while benchmark was running",
            "disconnected",
          );
        },
      };
      cache.subscribers.add(subscriber);

      try {
        let hydrationFailure: BenchHydrationFailure | undefined;
        if (needsBenchStreamHydration(cache, cursor)) {
          hydrationFailure = await hydrate(cache.runId, queuedDuringHydration);
        }
        if (closed || signal?.aborted) {
          closeStream();
          return;
        }

        if (
          hydrationFailure &&
          (cache.needsHydration ||
            (queuedDuringHydration.length === 0 && !cache.active))
        ) {
          emitSyntheticErrorAndClose(
            hydrationFailure.code,
            hydrationFailure.detail,
            "hydrate-failed",
          );
          return;
        }

        const initialEvents = [
          ...cache.events,
          ...queuedDuringHydration.filter(
            (ev) => !cache.runId || ev.run_id === cache.runId,
          ),
        ].sort((a, b) => a.seq - b.seq);
        queuedDuringHydration.length = 0;
        hydrating = false;

        for (const record of initialEvents) {
          if (emitRecord(record)) {
            return;
          }
        }
        if (closed) {
          return;
        }
        if (!cache.active) {
          closeStream();
          return;
        }
        if (keepaliveMs > 0) {
          keepaliveTimer = setInterval(() => {
            if (closed) return;
            try {
              controller.enqueue(encodeSseComment("keepalive"));
            } catch {
              closeStream();
            }
          }, keepaliveMs);
          keepaliveTimer.unref();
        }
      } catch {
        closeStream();
      }
    },
    cancel: () => {
      closed = true;
      cleanup();
    },
  });
}
