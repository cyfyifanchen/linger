import type { components } from "@linger/wire-contracts/teamhub-public/types";

import {
  openEventStream,
  type EventStreamClock,
  type EventStreamConnection,
  type EventStreamOptions,
} from "@/features/teamhub/event-stream";
import { teamHubData, teamHubUrl } from "@/features/teamhub/teamhub-api";
import type { TeamHubAuthenticationReason } from "@/features/teamhub/teamhub-authentication";
import { resolveTeamHubBaseUrl } from "@/features/teamhub/teamhub-base-url";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import {
  parseBenchEventRecord,
  type BenchStreamEvent,
  type LocalModelBenchPillar,
  type LocalModelBenchPreset,
} from "./local-model-bench-parser";

type Schemas = components["schemas"];
export type LocalModelBenchStartResponse =
  Schemas["LocalModelBenchStartResponse"];
export type LocalModelBenchCancelResponse =
  Schemas["LocalModelBenchCancelResponse"];
export type LocalModelBenchHistoryEntry =
  Schemas["LocalModelBenchHistoryEntry"];
export type LocalModelBenchHistoryResponse =
  Schemas["LocalModelBenchHistoryResponse"];

const benchStartPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/{modelId}/benchmark";
const benchCancelPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/{modelId}/benchmark/cancel";
const benchHistoryPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/{modelId}/benchmark/history";
const benchStreamPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/{modelId}/benchmark/stream";

const ACTIVE_ONLY_SETTLE_MS = 150;

export function startLocalModelBenchmark(
  client: TeamHubClient,
  input: {
    computerId: string;
    modelId: string;
    preset: LocalModelBenchPreset;
    signal?: AbortSignal;
    tenantId: string;
    tests: readonly LocalModelBenchPillar[];
  },
): Promise<LocalModelBenchStartResponse> {
  return teamHubData(
    client.api.POST(benchStartPath, {
      body: {
        preset: input.preset,
        tests: [...input.tests],
      },
      params: {
        path: {
          computerId: input.computerId,
          modelId: input.modelId,
          tenantId: input.tenantId,
        },
      },
      signal: input.signal,
    }),
  );
}

export function cancelLocalModelBenchmark(
  client: TeamHubClient,
  input: {
    computerId: string;
    modelId: string;
    runId?: string;
    signal?: AbortSignal;
    tenantId: string;
  },
): Promise<LocalModelBenchCancelResponse> {
  return teamHubData(
    client.api.POST(benchCancelPath, {
      body: input.runId ? { run_id: input.runId } : {},
      params: {
        path: {
          computerId: input.computerId,
          modelId: input.modelId,
          tenantId: input.tenantId,
        },
      },
      signal: input.signal,
    }),
  );
}

export function fetchLocalModelBenchmarkHistory(
  client: TeamHubClient,
  input: {
    computerId: string;
    modelId: string;
    signal?: AbortSignal;
    tenantId: string;
  },
): Promise<LocalModelBenchHistoryResponse> {
  return teamHubData(
    client.api.GET(benchHistoryPath, {
      params: {
        path: {
          computerId: input.computerId,
          modelId: input.modelId,
          tenantId: input.tenantId,
        },
      },
      signal: input.signal,
    }),
  );
}

export interface OpenLocalModelBenchStreamInput {
  /**
   * When true in attach mode (for example on 409 LOCAL_MODEL_JOB_RUNNING),
   * ignores retained terminal replays and invokes `onNoActiveRun` unless the
   * stream stays open on a genuinely active run.
   */
  activeOnly?: boolean;
  baseUrl?: string;
  computerId: string;
  /** When set in live mode, ignores retained events from an earlier run_id. */
  expectedRunId?: string;
  /** When set in attach mode, ignores events belonging to an already-settled run_id. */
  ignoreRunId?: string;
  /**
   * "attach" probes for an existing active/retained run and stops cleanly if
   * the server closes immediately with no active run; "live" reconnects on
   * transient drops until a terminal event arrives or an after_seq=0 liveness
   * probe confirms the run is no longer present on the Computer.
   */
  mode: "attach" | "live";
  modelId: string;
  streamOptions?: EventStreamOptions;
  tenantId: string;
}

export interface LocalModelBenchStreamHandlers {
  onComplete?: (terminalKind: "cancelled" | "done" | "error") => void;
  onConnectionState?: (state: "connected" | "offline" | "reconnecting") => void;
  onEvent: (event: BenchStreamEvent) => void;
  onNoActiveRun?: () => void;
  onSessionExpired?: (reason: TeamHubAuthenticationReason) => void;
  /** Called when an after_seq=0 liveness verification confirms the run vanished. */
  onStreamEnded?: () => void;
}

function isTerminalBenchEvent(event: BenchStreamEvent): boolean {
  return (
    event.kind === "done" ||
    event.kind === "cancelled" ||
    event.kind === "error"
  );
}

// Gateway disconnect and cold-hydration synthetic error frames omit SSE `id:`
// and reuse cache.lastSeq (0 on a cold cache or equal to lastSeq) with
// synthetic run_ids ("disconnected" / "hydrate-failed").
function isSyntheticBenchError(
  event: BenchStreamEvent,
  lastSeq: number,
): boolean {
  return (
    event.kind === "error" &&
    (event.code === "COMPUTER_OFFLINE" ||
      event.code === "LOCAL_COMPUTER_OFFLINE" ||
      event.runId === "hydrate-failed" ||
      event.runId === "disconnected" ||
      event.seq === 0 ||
      (lastSeq > 0 && event.seq === lastSeq))
  );
}

function defaultStreamClock(): EventStreamClock {
  return {
    clearTimeout: (timer) => globalThis.clearTimeout(timer as number),
    setTimeout: (cb, delayMs) => globalThis.setTimeout(cb, delayMs),
  };
}

function buildBenchStreamUrl(
  baseUrl: URL,
  input: OpenLocalModelBenchStreamInput,
  afterSeq: number | null,
): URL {
  return teamHubUrl(baseUrl, benchStreamPath, {
    path: {
      computerId: input.computerId,
      modelId: input.modelId,
      tenantId: input.tenantId,
    },
    ...(afterSeq !== null ? { query: { after_seq: String(afterSeq) } } : {}),
  });
}

/**
 * Opens the owner-only benchmark SSE stream over TeamHub's openEventStream
 * lifecycle, replaying missed sequence numbers via `after_seq` on reconnect
 * and verifying liveness via a single `after_seq=0` probe before concluding
 * an active run vanished after an empty 200 close.
 */
export function openLocalModelBenchStream(
  input: OpenLocalModelBenchStreamInput,
  handlers: LocalModelBenchStreamHandlers,
): () => void {
  const baseUrl = resolveTeamHubBaseUrl(input.baseUrl);
  const clock = input.streamOptions?.clock ?? defaultStreamClock();

  let disposed = false;
  let activeRunId = input.expectedRunId ?? "";
  let lastSeq = 0;
  let sawNonTerminal = false;
  let sawTerminal = false;
  let openedCurrentAttempt = false;
  let eventsInCurrentAttempt = 0;
  let emptyLiveOpens = 0;
  let verifyingLiveness = false;
  let verifiedCurrentAttempt = false;
  let committedActive = !(input.mode === "attach" && input.activeOnly);
  let activeBuffer: BenchStreamEvent[] = [];
  let activeCommitTimer: unknown;
  let closeStream: () => void = () => undefined;

  const clearActiveTimer = () => {
    if (activeCommitTimer !== undefined) {
      clock.clearTimeout(activeCommitTimer);
      activeCommitTimer = undefined;
    }
  };

  const stopCleanly = () => {
    if (disposed) return;
    disposed = true;
    clearActiveTimer();
    activeBuffer = [];
    closeStream();
  };

  const stopDeferred = () => {
    disposed = true;
    clearActiveTimer();
    activeBuffer = [];
    queueMicrotask(() => closeStream());
  };

  const shouldIgnoreRun = (parsed: BenchStreamEvent): boolean => {
    if (
      input.mode === "live" &&
      input.expectedRunId &&
      parsed.runId &&
      parsed.runId !== input.expectedRunId
    ) {
      return true;
    }
    return Boolean(
      input.mode === "attach" &&
      input.ignoreRunId &&
      parsed.runId &&
      parsed.runId === input.ignoreRunId,
    );
  };

  const deliverCommitted = (
    parsed: BenchStreamEvent,
    connection: EventStreamConnection,
  ) => {
    const terminal = isTerminalBenchEvent(parsed);
    if (terminal) {
      sawTerminal = true;
    } else {
      sawNonTerminal = true;
    }
    handlers.onEvent(parsed);
    if (
      terminal &&
      (parsed.kind === "done" ||
        parsed.kind === "cancelled" ||
        parsed.kind === "error")
    ) {
      connection.stop();
      stopCleanly();
      handlers.onComplete?.(parsed.kind);
    }
  };

  const bufferUntilActive = (
    parsed: BenchStreamEvent,
    isSynthetic: boolean,
    connection: EventStreamConnection,
  ) => {
    if (isSynthetic) {
      sawTerminal = true;
      connection.stop();
      stopCleanly();
      handlers.onEvent(parsed);
      handlers.onComplete?.("error");
      return;
    }
    if (isTerminalBenchEvent(parsed)) {
      // Replayed retained terminal burst rather than a live run.
      connection.stop();
      stopCleanly();
      handlers.onNoActiveRun?.();
      return;
    }
    activeBuffer.push(parsed);
    if (activeCommitTimer === undefined) {
      // Wait across macrotask ticks so a retained [start, ..., done] replay
      // burst settles before committing attach state.
      activeCommitTimer = clock.setTimeout(() => {
        activeCommitTimer = undefined;
        if (disposed || committedActive) return;
        committedActive = true;
        sawNonTerminal = true;
        const queued = activeBuffer;
        activeBuffer = [];
        for (const ev of queued) {
          if (disposed) return;
          handlers.onEvent(ev);
        }
      }, ACTIVE_ONLY_SETTLE_MS);
    }
  };

  const handleBenchEvent = (
    data: string,
    connection: EventStreamConnection,
  ) => {
    if (disposed) return;
    const parsed = parseBenchEventRecord(data);
    if (!parsed) return;
    const synthetic = isSyntheticBenchError(parsed, lastSeq);
    if (!synthetic && shouldIgnoreRun(parsed)) return;

    if (!synthetic && parsed.runId && parsed.runId !== activeRunId) {
      activeRunId = parsed.runId;
      lastSeq = 0;
    }

    // Count genuine frames (including deduplicated ring-buffer replays during
    // an after_seq=0 liveness probe) before dropping already-applied seqs.
    eventsInCurrentAttempt += 1;
    emptyLiveOpens = 0;
    verifiedCurrentAttempt = false;
    connection.resetBackoff();
    handlers.onConnectionState?.("connected");

    if (!synthetic && parsed.seq > 0 && parsed.seq <= lastSeq) {
      return;
    }
    if (!synthetic && parsed.seq > lastSeq) {
      lastSeq = parsed.seq;
    }

    if (!committedActive) {
      bufferUntilActive(parsed, synthetic, connection);
      return;
    }
    deliverCommitted(parsed, connection);
  };

  const handleStreamError = () => {
    if (disposed) return;
    if (sawTerminal) {
      stopDeferred();
      return;
    }
    // Re-arm liveness verification if the probe failed before HTTP 200 open.
    if (verifiedCurrentAttempt && !openedCurrentAttempt) {
      verifyingLiveness = true;
    }
    if (input.mode === "attach" && (!committedActive || !sawNonTerminal)) {
      stopDeferred();
      handlers.onNoActiveRun?.();
      return;
    }
    if (!openedCurrentAttempt || eventsInCurrentAttempt > 0) {
      return;
    }
    // A 200 OK reconnect with after_seq=lastSeq can legitimately receive zero
    // events while a slow rung runs. Verify once with after_seq=0 (which must
    // replay seq=1 `start` if the run is still alive) before declaring ended.
    if (sawNonTerminal || lastSeq > 0) {
      if (!verifiedCurrentAttempt) {
        verifyingLiveness = true;
        return;
      }
      stopDeferred();
      (handlers.onStreamEnded ?? handlers.onNoActiveRun)?.();
      return;
    }
    if (emptyLiveOpens >= 1) {
      stopDeferred();
      (handlers.onStreamEnded ?? handlers.onNoActiveRun)?.();
      return;
    }
    emptyLiveOpens += 1;
  };

  closeStream = openEventStream(input.streamOptions ?? {}, {
    closedMessage: "Local model benchmark stream closed.",
    events: { "bench.event": handleBenchEvent },
    onError: handleStreamError,
    onOpen: () => {
      if (!disposed) {
        openedCurrentAttempt = true;
        handlers.onConnectionState?.("connected");
      }
    },
    onSessionExpired: handlers.onSessionExpired ?? (() => undefined),
    onWaiting: (state) => {
      if (disposed || sawTerminal) return;
      handlers.onConnectionState?.(state);
    },
    prepare() {
      openedCurrentAttempt = false;
      eventsInCurrentAttempt = 0;
      const probeFromZero = verifyingLiveness;
      verifiedCurrentAttempt = probeFromZero;
      verifyingLiveness = false;
      const afterSeq = probeFromZero ? 0 : lastSeq > 0 ? lastSeq : null;
      return buildBenchStreamUrl(baseUrl, input, afterSeq);
    },
  });

  return stopCleanly;
}
