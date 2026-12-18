import type {
  CapabilityLocalModelsBenchExecuted,
  DaemonToAgentEnvelope,
  LocalModelBenchEventRecord,
  LocalModelBenchHistory,
  LocalModelBenchPillar,
  LocalModelBenchPreset,
  LocalModelBenchRefusal,
  LocalModelBenchStatus,
  RunnerLocalModelsBenchEvent,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  RUNNER_GATEWAY_PROTOCOL_VERSION,
  parseAgentToDaemonEnvelope,
} from "@linger/wire-contracts/runner-gateway/validator";
import { logAgentEvent } from "../observability/agent-log.js";
import {
  FIRST_LOCAL_MODELS_BENCHMARK_COMPUTER_VERSION,
  isComputerVersionAtLeast,
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
} from "./local-computer-management.js";
import { isServingConnection } from "./runner-connections.js";
import type {
  ConnectedRunner,
  RunnerGatewayContext,
  RunnerGatewayControllers,
} from "./runner-gateway-context.js";
import {
  type BenchRunCache,
  appendToRingBuffer,
  benchCacheKey,
  createBenchSseStream,
  hydrateBenchCacheFromStatus,
  isTerminalBenchEventType,
  parseResumeCursor,
} from "./runner-local-models-bench-stream.js";
import { RunnerGatewayProtocolError } from "./runner-operation.js";

export type { LocalModelBenchPillar, LocalModelBenchPreset };

/** Command to start one post-deploy local model benchmark on an owned Computer. */
export interface LocalModelBenchStartCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly modelId: string;
  readonly tests: readonly LocalModelBenchPillar[];
  readonly preset: LocalModelBenchPreset;
  readonly noHistory?: boolean;
  readonly expiresAt: string;
  readonly signal?: AbortSignal;
}

/** Immediate acknowledgement returned by the Computer for benchmark startup. */
export type LocalModelBenchStartAck =
  | {
      readonly outcome: "accepted";
      readonly runId: string;
    }
  | {
      readonly outcome: "refused";
      readonly refusal: LocalModelBenchRefusal;
    };

/** Command to cancel an active post-deploy benchmark on an owned Computer. */
export interface LocalModelBenchCancelCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly modelId: string;
  readonly runId?: string;
  readonly expiresAt: string;
  readonly signal?: AbortSignal;
}

/** Result returned by the Computer for benchmark cancellation. */
export interface LocalModelBenchCancelAck {
  readonly cancelled: boolean;
  readonly runId?: string;
}

/** Command to fetch local rolling benchmark history for one model. */
export interface LocalModelBenchHistoryCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly modelId: string;
  readonly expiresAt?: string;
  readonly signal?: AbortSignal;
}

/** Command to open an ephemeral SSE stream for benchmark progress and results. */
export interface LocalModelBenchStreamCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly modelId: string;
  readonly afterSeq?: number;
  readonly lastEventId?: string;
  readonly signal?: AbortSignal;
  /** Optional override for SSE heartbeat interval in milliseconds (primarily for tests). */
  readonly keepaliveIntervalMs?: number;
}

/** The Computer did not answer a benchmark command before it expired. */
export class LocalModelsBenchTimeoutError extends Error {
  constructor() {
    super("Local Computer did not answer the local-models benchmark command");
    this.name = "LocalModelsBenchTimeoutError";
  }
}

/** The Computer failed a benchmark status/history query. */
export class LocalModelsBenchFailedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "LocalModelsBenchFailedError";
  }
}

interface BenchActionWaiter {
  readonly connection: ConnectedRunner;
  readonly action: "start" | "cancel" | "status" | "history";
  readonly modelId: string;
  readonly resolve: (outcome: CapabilityLocalModelsBenchExecuted) => void;
  readonly reject: (error: unknown) => void;
}

const MAX_BENCH_ACK_WAIT_MS = 30_000;
const DEFAULT_STATUS_TIMEOUT_MS = 15_000;
const DEFAULT_KEEPALIVE_MS = 15_000;
const MAX_CACHED_MODELS = 64;
const RETAINED_TTL_MS = 15 * 60_000;

export function isLocalModelsBenchOutcome(
  envelope: DaemonToAgentEnvelope,
): envelope is CapabilityLocalModelsBenchExecuted {
  return envelope.type === "executed" && envelope.kind === "local_models_bench";
}

/**
 * Supervises ephemeral post-deploy benchmark commands and in-memory SSE event
 * fanout per (computerId, modelId) with zero database persistence.
 */
export class RunnerLocalModelsBench {
  readonly #waiters = new Map<string, BenchActionWaiter>();
  readonly #runs = new Map<string, BenchRunCache>();
  readonly #disconnected = new WeakSet<ConnectedRunner>();

  constructor(
    private readonly context: RunnerGatewayContext,
    private readonly owners: Pick<RunnerGatewayControllers, "connections">,
  ) {}

  async start(
    command: LocalModelBenchStartCommand,
  ): Promise<LocalModelBenchStartAck> {
    const connection = this.#requireSupportedConnection(
      command.tenantId,
      command.ownerActorId,
      command.computerId,
    );
    const result = await this.#execute(
      connection,
      {
        tenantId: command.tenantId,
        ownerActorId: command.ownerActorId,
        computerId: command.computerId,
        action: "start",
        modelId: command.modelId,
        tests: [...command.tests],
        preset: command.preset,
        ...(command.noHistory === undefined
          ? {}
          : { no_history: command.noHistory }),
        expiresAt: command.expiresAt,
      },
      command.signal,
    );
    if (result.outcome === "accepted" && result.run_id) {
      const cache = this.#ensureCache(command.computerId, command.modelId);
      cache.connection = connection;
      if (cache.runId !== result.run_id) {
        cache.runId = result.run_id;
        cache.active = true;
        cache.needsHydration = false;
        cache.lastSeq = 0;
        cache.events = [];
        cache.finishedAtMs = undefined;
      }
      return { outcome: "accepted", runId: result.run_id };
    }
    if (result.outcome === "refused" && result.refusal) {
      return { outcome: "refused", refusal: result.refusal };
    }
    return {
      outcome: "refused",
      refusal: result.refusal ?? {
        code: "BENCH_FAILED",
        detail: "Local Computer returned an unexpected benchmark start outcome",
      },
    };
  }

  async cancel(
    command: LocalModelBenchCancelCommand,
  ): Promise<LocalModelBenchCancelAck> {
    const connection = this.#requireSupportedConnection(
      command.tenantId,
      command.ownerActorId,
      command.computerId,
    );
    const result = await this.#execute(
      connection,
      {
        tenantId: command.tenantId,
        ownerActorId: command.ownerActorId,
        computerId: command.computerId,
        action: "cancel",
        modelId: command.modelId,
        ...(command.runId === undefined ? {} : { run_id: command.runId }),
        expiresAt: command.expiresAt,
      },
      command.signal,
    );
    if (result.outcome === "succeeded") {
      return {
        cancelled: result.cancelled === true,
        ...(result.run_id ? { runId: result.run_id } : {}),
      };
    }
    throw new LocalModelsBenchFailedError(
      result.refusal?.code ?? "BENCH_FAILED",
      result.refusal?.detail ?? "Local Computer could not cancel benchmark",
    );
  }

  async history(
    command: LocalModelBenchHistoryCommand,
  ): Promise<LocalModelBenchHistory> {
    const connection = this.#requireSupportedConnection(
      command.tenantId,
      command.ownerActorId,
      command.computerId,
    );
    const expiresAt =
      command.expiresAt ??
      new Date(Date.now() + DEFAULT_STATUS_TIMEOUT_MS).toISOString();
    const result = await this.#execute(
      connection,
      {
        tenantId: command.tenantId,
        ownerActorId: command.ownerActorId,
        computerId: command.computerId,
        action: "history",
        modelId: command.modelId,
        expiresAt,
      },
      command.signal,
    );
    if (result.outcome === "succeeded" && result.history) {
      return result.history;
    }
    throw new LocalModelsBenchFailedError(
      result.refusal?.code ?? "BENCH_FAILED",
      result.refusal?.detail ??
        "Local Computer could not read benchmark history",
    );
  }

  async status(command: {
    readonly tenantId: string;
    readonly ownerActorId: string;
    readonly computerId: string;
    readonly modelId: string;
    readonly afterSeq?: number;
    readonly signal?: AbortSignal;
  }): Promise<LocalModelBenchStatus> {
    const connection = this.#requireSupportedConnection(
      command.tenantId,
      command.ownerActorId,
      command.computerId,
    );
    const expiresAt = new Date(
      Date.now() + DEFAULT_STATUS_TIMEOUT_MS,
    ).toISOString();
    const result = await this.#execute(
      connection,
      {
        tenantId: command.tenantId,
        ownerActorId: command.ownerActorId,
        computerId: command.computerId,
        action: "status",
        modelId: command.modelId,
        ...(command.afterSeq === undefined
          ? {}
          : { after_seq: command.afterSeq }),
        expiresAt,
      },
      command.signal,
    );
    if (result.outcome === "succeeded" && result.status) {
      return result.status;
    }
    throw new LocalModelsBenchFailedError(
      result.refusal?.code ?? "BENCH_FAILED",
      result.refusal?.detail ??
        "Local Computer could not read benchmark status",
    );
  }

  /**
   * Opens a Server-Sent Events ReadableStream for one (computerId, modelId).
   * Replays buffered events strictly after afterSeq / Last-Event-ID, hydrates
   * from the Daemon when needed, emits keepalive comments, and closes cleanly
   * on terminal events, abort, or Runner disconnect.
   */
  async stream(
    command: LocalModelBenchStreamCommand,
  ): Promise<ReadableStream<Uint8Array>> {
    const connection = this.#requireSupportedConnection(
      command.tenantId,
      command.ownerActorId,
      command.computerId,
    );
    this.#pruneExpired();

    const cursor = parseResumeCursor(command.afterSeq, command.lastEventId);
    const cache = this.#ensureCache(command.computerId, command.modelId);
    cache.connection = connection;
    const keepaliveMs = command.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_MS;

    return createBenchSseStream({
      connection,
      cache,
      cursor,
      modelId: command.modelId,
      keepaliveMs,
      signal: command.signal,
      hydrate: async (preHydrationRunId, queuedDuringHydration) => {
        try {
          const daemonStatus = await this.status({
            tenantId: command.tenantId,
            ownerActorId: command.ownerActorId,
            computerId: command.computerId,
            modelId: command.modelId,
            afterSeq: 0,
            signal: command.signal,
          });
          hydrateBenchCacheFromStatus(
            cache,
            daemonStatus,
            preHydrationRunId,
            queuedDuringHydration,
          );
          return undefined;
        } catch (error) {
          if (command.signal?.aborted) {
            return undefined;
          }
          const detail =
            error instanceof Error
              ? error.message
              : "Failed to hydrate benchmark status from Local Computer";
          logAgentEvent("warn", "runner.local_models_bench.hydrate_failed", {
            computerId: command.computerId,
            modelId: command.modelId,
            error: detail,
          });
          if (error instanceof LocalModelsBenchTimeoutError) {
            return { code: "BENCH_TIMEOUT", detail };
          }
          if (error instanceof LocalModelsBenchFailedError) {
            return { code: error.code, detail };
          }
          if (error instanceof LocalComputerOfflineError) {
            return { code: "COMPUTER_OFFLINE", detail };
          }
          return { code: "BENCH_FAILED", detail };
        }
      },
    });
  }

  receiveEvent(
    connection: ConnectedRunner,
    frame: RunnerLocalModelsBenchEvent,
  ): void {
    if (frame.connection_epoch !== connection.connectionEpoch) {
      logAgentEvent("warn", "runner.local_models_bench.stale_epoch", {
        runnerId: connection.runnerId,
        modelId: frame.model_id,
        epoch: frame.connection_epoch,
        currentEpoch: connection.connectionEpoch,
      });
      return;
    }
    const cache = this.#ensureCache(connection.runnerId, frame.model_id);
    cache.connection = connection;
    if (cache.runId !== frame.run_id) {
      cache.runId = frame.run_id;
      cache.lastSeq = 0;
      cache.events = [];
      cache.active = true;
      cache.finishedAtMs = undefined;
      // Starting mid-stream (seq > 1, e.g. after Node Services restart) means
      // earlier events are missing from memory until status hydration completes.
      cache.needsHydration = frame.seq > 1;
    } else if (frame.seq > cache.lastSeq + 1) {
      // A sequence gap on the same run requires Daemon ring-buffer hydration.
      cache.needsHydration = true;
    }
    const record: LocalModelBenchEventRecord = {
      seq: frame.seq,
      run_id: frame.run_id,
      model_id: frame.model_id,
      event_type: frame.event_type,
      observed_at: frame.sent_at,
      event: frame.event,
    };
    appendToRingBuffer(cache.events, record);
    if (frame.seq > cache.lastSeq) {
      cache.lastSeq = frame.seq;
    }
    if (isTerminalBenchEventType(frame.event_type)) {
      cache.active = false;
      cache.finishedAtMs = Date.now();
    } else {
      cache.active = true;
    }
    for (const subscriber of [...cache.subscribers]) {
      subscriber.onEvent(record);
    }
  }

  receiveOutcome(
    connection: ConnectedRunner,
    envelope: CapabilityLocalModelsBenchExecuted,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local-models bench outcome identity mismatch",
      );
    }
    const waiter = this.#waiters.get(envelope.command_id);
    if (!waiter || waiter.connection !== connection) {
      return;
    }
    if (
      waiter.action !== envelope.action ||
      waiter.modelId !== envelope.model_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local-models bench outcome action mismatch",
      );
    }
    this.#waiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  disconnected(connection: ConnectedRunner): void {
    if (this.#disconnected.has(connection)) {
      return;
    }
    this.#disconnected.add(connection);
    for (const [commandId, waiter] of this.#waiters) {
      if (waiter.connection !== connection) continue;
      this.#waiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
    for (const cache of this.#runs.values()) {
      if (cache.computerId !== connection.runnerId) continue;
      const ownedByDisconnected = cache.connection === connection;
      const matchingSubscribers = [...cache.subscribers].filter(
        (subscriber) => subscriber.connection === connection,
      );
      if (ownedByDisconnected) {
        const hasTerminal = cache.events.some((ev) =>
          isTerminalBenchEventType(ev.event_type),
        );
        if (cache.active || !hasTerminal) {
          // Any reconnect after an interrupted stream must rehydrate missed
          // Daemon events even if live frames resume before the SSE client does.
          cache.needsHydration = true;
        }
        cache.connection = undefined;
        if (cache.active) {
          cache.active = false;
          cache.finishedAtMs = Date.now();
        }
      }
      for (const subscriber of matchingSubscribers) {
        cache.subscribers.delete(subscriber);
        subscriber.onDisconnect();
      }
    }
  }

  #requireSupportedConnection(
    tenantId: string,
    ownerActorId: string,
    computerId: string,
  ): ConnectedRunner {
    const connection = this.owners.connections().getConnection(computerId);
    if (!isServingConnection(connection)) {
      throw new LocalComputerOfflineError();
    }
    if (connection.tenantOwners.get(tenantId) !== ownerActorId) {
      throw new LocalComputerNotFoundError();
    }
    if (
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_LOCAL_MODELS_BENCHMARK_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer release does not support post-deploy benchmarks",
      );
    }
    return connection;
  }

  async #execute(
    connection: ConnectedRunner,
    payload: {
      readonly tenantId: string;
      readonly ownerActorId: string;
      readonly computerId: string;
      readonly action: "start" | "cancel" | "status" | "history";
      readonly modelId: string;
      readonly tests?: LocalModelBenchPillar[];
      readonly preset?: LocalModelBenchPreset;
      readonly no_history?: boolean;
      readonly run_id?: string;
      readonly after_seq?: number;
      readonly expiresAt: string;
    },
    signal?: AbortSignal,
  ): Promise<CapabilityLocalModelsBenchExecuted> {
    signal?.throwIfAborted();
    const commandId = this.context.createId();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "local_models_bench",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: payload.computerId,
      tenant_id: payload.tenantId,
      owner_actor_id: payload.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: payload.expiresAt,
      action: payload.action,
      model_id: payload.modelId,
      ...(payload.tests === undefined ? {} : { tests: payload.tests }),
      ...(payload.preset === undefined ? {} : { preset: payload.preset }),
      ...(payload.no_history === undefined
        ? {}
        : { no_history: payload.no_history }),
      ...(payload.run_id === undefined ? {} : { run_id: payload.run_id }),
      ...(payload.after_seq === undefined
        ? {}
        : { after_seq: payload.after_seq }),
    });

    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<CapabilityLocalModelsBenchExecuted>(
      (resolve, reject) => {
        const waitMs = Math.min(
          MAX_BENCH_ACK_WAIT_MS,
          Math.max(100, Date.parse(payload.expiresAt) - Date.now()),
        );
        timer = setTimeout(
          () => reject(new LocalModelsBenchTimeoutError()),
          waitMs,
        );
        timer.unref();
        onAbort = () => reject(signal?.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        this.#waiters.set(commandId, {
          connection,
          action: payload.action,
          modelId: payload.modelId,
          resolve,
          reject,
        });
      },
    );
    try {
      const [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
      return result;
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#waiters.delete(commandId);
    }
  }

  #ensureCache(computerId: string, modelId: string): BenchRunCache {
    const key = benchCacheKey(computerId, modelId);
    let cache = this.#runs.get(key);
    if (!cache) {
      this.#pruneExpired();
      cache = {
        computerId,
        modelId,
        active: false,
        needsHydration: false,
        runId: "",
        lastSeq: 0,
        events: [],
        subscribers: new Set(),
      };
      this.#runs.set(key, cache);
    }
    return cache;
  }

  #pruneExpired(): void {
    const now = Date.now();
    for (const [key, cache] of this.#runs) {
      if (cache.active || cache.subscribers.size > 0) continue;
      if (
        cache.finishedAtMs !== undefined &&
        now - cache.finishedAtMs > RETAINED_TTL_MS
      ) {
        this.#runs.delete(key);
      }
    }
    while (this.#runs.size > MAX_CACHED_MODELS) {
      let oldestKey: string | undefined;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [key, cache] of this.#runs) {
        if (cache.active || cache.subscribers.size > 0) continue;
        const ts = cache.finishedAtMs ?? 0;
        if (ts < oldestAt) {
          oldestAt = ts;
          oldestKey = key;
        }
      }
      if (!oldestKey) break;
      this.#runs.delete(oldestKey);
    }
  }
}
