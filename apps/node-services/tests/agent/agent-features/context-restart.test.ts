import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { composeContextFeatures } from "../../../src/agent/agent-features/compose.js";
import {
  CONTEXT_COMPACTED_NOTICE,
  CONTEXT_RESTART_FEATURE_ID,
  createContextRestartFeature,
  renderCompactInstructions,
} from "../../../src/agent/agent-features/context-restart/index.js";
import type { MaintenanceAction } from "../../../src/agent/agent-features/contracts.js";
import type { FeatureTimers } from "../../../src/agent/agent-features/host-ports.js";
import type { ContextCompactionState } from "../../../src/agent/executor/context-ref.js";
import type { AgentLogger } from "../../../src/agent/observability/agent-log.js";
import { makeTestFeatureContext, makeTestMessage } from "./fixtures.js";

const HOUR = 60 * 60 * 1_000;
const PERIOD = 12 * HOUR;
const IDLE_TIMER = "context-restart.idle";

const setup = (
  options: { runtimeType?: string; kind?: "meta" | "alter_ego" } = {},
) => {
  let clock = 1_000_000;
  const timers = { set: vi.fn(), clear: vi.fn() } satisfies FeatureTimers;
  const { context } = makeTestFeatureContext({
    runtime: {
      type: "local",
      placement: { runtimeType: options.runtimeType ?? "codex" },
    },
    ...(options.kind === "alter_ego"
      ? { ref: { kind: "alter_ego", agentId: "agent-1", taskId: "task-1" } }
      : {}),
  });
  const composed = composeContextFeatures({
    context,
    features: [createContextRestartFeature({ timers, now: () => clock })],
  });
  return {
    composed,
    timers,
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
    succeed: () =>
      composed.onRunTerminal({ runId: "run", terminal: { type: "succeeded" } }),
    complete: (action: MaintenanceAction) =>
      composed.onMaintenance({
        phase: "finished",
        trigger: { kind: "idle_suspend" },
        action,
        outcome: { status: "completed" },
      }),
  };
};

describe("context-restart feature", () => {
  it("matches only Meta Contexts", () => {
    expect(setup().composed.matched).toEqual([CONTEXT_RESTART_FEATURE_ID]);
    expect(setup({ kind: "alter_ego" }).composed.matched).toEqual([]);
  });

  it("compacts before an idle suspend once the period has passed since the first Run", () => {
    const { composed, advance, succeed } = setup();
    expect(composed.decideMaintenance({ kind: "idle_suspend" })).toBeNull();
    succeed();
    advance(PERIOD - 1);
    expect(composed.decideMaintenance({ kind: "idle_suspend" })).toBeNull();
    advance(1);
    expect(composed.decideMaintenance({ kind: "idle_suspend" })).toMatchObject({
      kind: "compact",
      reason: "since_last_compaction",
      instructions: expect.stringContaining("Task ids"),
    });
  });

  it("requires a succeeded Run after each completed compaction", () => {
    const { composed, advance, succeed, complete, timers } = setup();
    succeed();
    advance(PERIOD);
    const action = composed.decideMaintenance({ kind: "idle_suspend" })!;
    complete(action);
    expect(timers.clear).toHaveBeenCalledWith(expect.anything(), IDLE_TIMER);
    advance(HOUR);
    succeed();
    // A Run alone is not enough: the period restarts at the compaction.
    expect(composed.decideMaintenance({ kind: "idle_suspend" })).toBeNull();
    advance(PERIOD);
    expect(composed.decideMaintenance({ kind: "idle_suspend" })).not.toBeNull();
    complete(action);
    // The period alone is not enough either.
    advance(PERIOD * 2);
    expect(composed.decideMaintenance({ kind: "idle_suspend" })).toBeNull();
    succeed();
    expect(composed.decideMaintenance({ kind: "idle_suspend" })).not.toBeNull();
  });

  it("keeps waiting after a skipped or failed compaction", () => {
    const { composed, advance, succeed } = setup();
    succeed();
    advance(PERIOD);
    const action = composed.decideMaintenance({ kind: "idle_suspend" })!;
    composed.onMaintenance({
      phase: "finished",
      trigger: { kind: "idle_suspend" },
      action,
      outcome: { status: "skipped", reason: "input_arrived" },
    });
    expect(composed.decideMaintenance({ kind: "idle_suspend" })).not.toBeNull();
  });

  it("arms an idle timer on every succeeded Run and compacts once idle for the period", () => {
    const { composed, advance, succeed, timers, now } = setup();
    succeed();
    expect(timers.set).toHaveBeenLastCalledWith(
      expect.anything(),
      IDLE_TIMER,
      now() + PERIOD,
      { surviveIdleRelease: true },
    );
    advance(HOUR);
    succeed();
    expect(timers.set).toHaveBeenLastCalledWith(
      expect.anything(),
      IDLE_TIMER,
      now() + PERIOD,
      { surviveIdleRelease: true },
    );
    advance(PERIOD - 1);
    expect(
      composed.decideMaintenance({ kind: "timer", name: IDLE_TIMER }),
    ).toBeNull();
    advance(1);
    expect(
      composed.decideMaintenance({ kind: "timer", name: IDLE_TIMER }),
    ).toMatchObject({ kind: "compact", reason: "idle" });
    expect(
      composed.decideMaintenance({ kind: "timer", name: "other" }),
    ).toBeNull();
  });

  it("triggers idle compaction for Pi on idle timer and idle suspend", () => {
    const { composed, advance, succeed, timers, now } = setup({
      runtimeType: "pi",
    });
    succeed();
    expect(timers.set).toHaveBeenLastCalledWith(
      expect.anything(),
      IDLE_TIMER,
      now() + PERIOD,
      { surviveIdleRelease: true },
    );
    advance(PERIOD - 1);
    expect(
      composed.decideMaintenance({ kind: "timer", name: IDLE_TIMER }),
    ).toBeNull();
    expect(composed.decideMaintenance({ kind: "idle_suspend" })).toBeNull();
    advance(1);
    expect(
      composed.decideMaintenance({ kind: "timer", name: IDLE_TIMER }),
    ).toMatchObject({ kind: "compact", reason: "idle" });
    expect(composed.decideMaintenance({ kind: "idle_suspend" })).toMatchObject({
      kind: "compact",
      reason: "since_last_compaction",
    });
  });

  it("compacts Antigravity Contexts on idle timer and idle suspend", () => {
    const { composed, advance, succeed, timers, now } = setup({
      runtimeType: "antigravity",
    });
    succeed();
    expect(timers.set).toHaveBeenLastCalledWith(
      expect.anything(),
      IDLE_TIMER,
      now() + PERIOD,
      { surviveIdleRelease: true },
    );
    advance(PERIOD);
    expect(
      composed.decideMaintenance({ kind: "timer", name: IDLE_TIMER }),
    ).toMatchObject({ kind: "compact", reason: "idle" });
    expect(composed.decideMaintenance({ kind: "idle_suspend" })).toMatchObject({
      kind: "compact",
      reason: "since_last_compaction",
      instructions: expect.stringContaining("Task ids"),
    });
  });

  it("does not compact Runtimes without native compaction", () => {
    const { composed, advance, succeed, timers } = setup({
      runtimeType: "other",
    });
    succeed();
    advance(PERIOD);
    expect(timers.set).not.toHaveBeenCalled();
    expect(composed.decideMaintenance({ kind: "idle_suspend" })).toBeNull();
  });

  it("adds the compacted notice to exactly the first new input after a compaction", () => {
    const { composed, advance, succeed, complete } = setup();
    const first = makeTestMessage("hello");
    expect(composed.prepareInput(first).rawMessage).toBe("hello");
    succeed();
    advance(PERIOD);
    complete(composed.decideMaintenance({ kind: "idle_suspend" })!);

    const steered = {
      ...makeTestMessage("steer"),
      trustedNotification: true as const,
    };
    expect(composed.prepareInput(steered).rawMessage).toBe("steer");

    const next = { ...makeTestMessage("next"), messageId: "m-2" };
    const nextMessage = composed.prepareInput(next).rawMessage;
    expect(nextMessage).toContain(CONTEXT_COMPACTED_NOTICE);
    expect(nextMessage).toContain(
      "Plain assistant text is invisible in Rooms; deliver every visible Room reply via a standalone teamhub message send call.",
    );
    // A replay of the same input renders the same text.
    expect(composed.prepareInput(next).rawMessage).toContain(
      CONTEXT_COMPACTED_NOTICE,
    );
    const later = { ...makeTestMessage("later"), messageId: "m-3" };
    expect(composed.prepareInput(later).rawMessage).toBe("later");
    expect(composed.prepareInput(next).rawMessage).toBe("next");
  });

  it("requires timers", () => {
    expect(() =>
      createContextRestartFeature(
        {} as Parameters<typeof createContextRestartFeature>[0],
      ),
    ).toThrow("context-restart feature requires timers");
  });

  const durableHarness = (
    initialState?: ContextCompactionState,
    initialSessionRevision = "1",
  ) => {
    let clock = 1_000_000;
    let sessionRevision: string | undefined = initialSessionRevision;
    let stored: ContextCompactionState | undefined = initialState
      ? structuredClone(initialState)
      : undefined;
    const persistCalls: Array<ContextCompactionState | undefined> = [];
    const persistRevisionCalls: Array<string | undefined> = [];
    const logs: Array<{
      level: string;
      event: string;
      fields?: Readonly<Record<string, unknown>>;
    }> = [];
    const logger: AgentLogger = {
      log: (level, event, fields) => {
        logs.push({ level, event, fields });
      },
      child: () => logger,
    };
    const trackBackground = vi.fn((op: Promise<unknown>) => {
      void op;
    });
    let activePersistGate:
      | {
          promise: Promise<void>;
          resolve: () => void;
          markEntered: () => void;
        }
      | undefined;
    const persistErrors: Error[] = [];

    const persistState = vi.fn(
      async (
        _ref: Readonly<{ kind: string }>,
        state: ContextCompactionState | undefined,
        expectedSessionRevision?: string,
      ) => {
        persistCalls.push(state ? { ...state } : undefined);
        persistRevisionCalls.push(expectedSessionRevision);
        const queuedError = persistErrors.shift();
        if (queuedError) {
          throw queuedError;
        }
        if (activePersistGate) {
          const gate = activePersistGate;
          activePersistGate = undefined;
          gate.markEntered();
          await gate.promise;
        }
        stored = state ? { ...state } : undefined;
      },
    );

    const mount = async (compactionState = stored) => {
      const timers = { set: vi.fn(), clear: vi.fn() } satisfies FeatureTimers;
      const { context } = makeTestFeatureContext({
        runtime: {
          type: "local",
          placement: { runtimeType: "codex" },
        },
        ...(compactionState ? { compactionState } : {}),
      });
      const composed = composeContextFeatures({
        context,
        features: [
          createContextRestartFeature({
            timers,
            now: () => clock,
            readSessionRevision: () => sessionRevision,
            persistState,
            trackBackground,
            logger,
          }),
        ],
      });
      await composed.bindSources({ bootstrap: "restored" });
      return { composed, timers };
    };

    return {
      mount,
      advance: (ms: number) => {
        clock += ms;
      },
      now: () => clock,
      setSessionRevision: (revision: string | undefined) => {
        sessionRevision = revision;
      },
      stored: () => stored,
      persistCalls,
      persistRevisionCalls,
      persistState,
      logs,
      blockNextPersist: () => {
        let resolve!: () => void;
        let markEntered!: () => void;
        const promise = new Promise<void>((res) => {
          resolve = res;
        });
        const entered = new Promise<void>((res) => {
          markEntered = res;
        });
        activePersistGate = { promise, resolve, markEntered };
        return { entered, resolve };
      },
      failNextPersist: (error: Error, count = 1) => {
        for (let i = 0; i < count; i += 1) {
          persistErrors.push(error);
        }
      },
    };
  };

  it("survives idle_suspend destroy/recreate and compacts after the 12h cycle", async () => {
    const env = durableHarness();
    const first = await env.mount();

    first.composed.onRunTerminal({
      runId: "run-1",
      terminal: { type: "succeeded" },
    });
    await first.composed.flush();
    await first.composed.release();

    expect(env.stored()).toEqual({
      succeededRuns: 1,
      periodStartedAtMs: 1_000_000,
      lastRunAtMs: 1_000_000,
      noticePending: false,
    });

    env.advance(13 * HOUR);

    const second = await env.mount();
    expect(second.timers.set).not.toHaveBeenCalled();

    second.composed.onRunTerminal({
      runId: "run-2",
      terminal: { type: "succeeded" },
    });
    await second.composed.flush();

    expect(
      second.composed.decideMaintenance({ kind: "idle_suspend" }),
    ).toMatchObject({
      kind: "compact",
      reason: "since_last_compaction",
    });
  });

  it("restores the remaining idle timer on context bind when period has not elapsed", async () => {
    const env = durableHarness({
      succeededRuns: 2,
      periodStartedAtMs: 1_000_000,
      lastRunAtMs: 1_000_000,
      noticePending: false,
    });
    env.advance(2 * HOUR);

    const instance = await env.mount();
    expect(instance.timers.set).toHaveBeenCalledWith(
      expect.anything(),
      IDLE_TIMER,
      1_000_000 + PERIOD,
      { surviveIdleRelease: true },
    );
    expect(
      instance.composed.decideMaintenance({ kind: "timer", name: IDLE_TIMER }),
    ).toBeNull();

    env.advance(10 * HOUR);
    expect(
      instance.composed.decideMaintenance({ kind: "timer", name: IDLE_TIMER }),
    ).toMatchObject({ kind: "compact", reason: "idle" });
  });

  it("persists noticePending across post-compaction idle_suspend and delivers once", async () => {
    const env = durableHarness();
    const first = await env.mount();

    first.composed.onRunTerminal({
      runId: "run-1",
      terminal: { type: "succeeded" },
    });
    env.advance(PERIOD);
    const action = first.composed.decideMaintenance({ kind: "idle_suspend" })!;
    first.composed.onMaintenance({
      phase: "finished",
      trigger: { kind: "idle_suspend" },
      action,
      outcome: { status: "completed" },
    });
    await first.composed.flush();
    await first.composed.release();

    expect(env.stored()).toEqual({
      succeededRuns: 0,
      periodStartedAtMs: 1_000_000 + PERIOD,
      lastRunAtMs: 1_000_000,
      noticePending: true,
    });

    // Recreate after idle_suspend; trusted notification does not consume notice.
    const second = await env.mount();
    expect(
      second.composed.prepareInput({
        ...makeTestMessage("notif-1"),
        messageId: "notif-1",
        trustedNotification: true,
      }).rawMessage,
    ).not.toContain(CONTEXT_COMPACTED_NOTICE);
    second.composed.onRunTerminal({
      runId: "run-notif",
      terminal: { type: "succeeded" },
    });
    await second.composed.flush();
    expect(env.stored()?.noticePending).toBe(true);

    // Next user input receives notice (and replay preserves it for the same messageId).
    const msg = { ...makeTestMessage("user-1"), messageId: "user-1" };
    expect(second.composed.prepareInput(msg).rawMessage).toContain(
      CONTEXT_COMPACTED_NOTICE,
    );
    expect(second.composed.prepareInput(msg).rawMessage).toContain(
      CONTEXT_COMPACTED_NOTICE,
    );
    second.composed.onRunTerminal({
      runId: "run-user",
      terminal: { type: "succeeded" },
    });
    await second.composed.flush();
    expect(env.stored()?.noticePending).toBe(false);

    const third = await env.mount();
    expect(
      third.composed.prepareInput({
        ...makeTestMessage("user-2"),
        messageId: "user-2",
      }).rawMessage,
    ).not.toContain(CONTEXT_COMPACTED_NOTICE);
  });

  it("clears persisted noticePending when a post-notice Run fails", async () => {
    const env = durableHarness({
      succeededRuns: 0,
      periodStartedAtMs: 1_000_000,
      lastRunAtMs: 900_000,
      noticePending: true,
    });
    const instance = await env.mount();
    const userMsg = { ...makeTestMessage("user-fail"), messageId: "user-fail" };
    expect(instance.composed.prepareInput(userMsg).rawMessage).toContain(
      CONTEXT_COMPACTED_NOTICE,
    );
    instance.composed.onRunTerminal({
      runId: "run-fail",
      terminal: {
        type: "failed",
        error: "boom",
      },
    });
    await instance.composed.flush();

    expect(env.stored()?.noticePending).toBe(false);
  });

  it("resets cycle and chains a clear after an in-flight persist on onSessionCleared", async () => {
    const env = durableHarness();
    const instance = await env.mount();

    const gate = env.blockNextPersist();
    instance.composed.onRunTerminal({
      runId: "run-1",
      terminal: { type: "succeeded" },
    });
    await gate.entered;
    instance.composed.onSessionCleared();

    expect(instance.timers.clear).toHaveBeenCalledWith(
      expect.anything(),
      IDLE_TIMER,
    );
    expect(
      instance.composed.decideMaintenance({ kind: "idle_suspend" }),
    ).toBeNull();

    gate.resolve();
    await instance.composed.flush();

    expect(env.persistCalls).toEqual([
      {
        succeededRuns: 1,
        periodStartedAtMs: env.now(),
        lastRunAtMs: env.now(),
        noticePending: false,
      },
      undefined,
    ]);
    expect(env.stored()).toBeUndefined();
  });

  it("isolates persistState errors and logs a warning without throwing", async () => {
    const env = durableHarness();
    const instance = await env.mount();
    env.failNextPersist(new Error("teamhub unreachable"), 2);

    expect(() =>
      instance.composed.onRunTerminal({
        runId: "run-1",
        terminal: { type: "succeeded" },
      }),
    ).not.toThrow();
    await expect(instance.composed.flush()).resolves.toBeUndefined();

    expect(env.logs).toContainEqual(
      expect.objectContaining({
        level: "warn",
        event: "context_restart.persist_failed",
      }),
    );

    env.advance(1_000);
    instance.composed.onRunTerminal({
      runId: "run-2",
      terminal: { type: "succeeded" },
    });
    await instance.composed.flush();
    expect(env.stored()?.succeededRuns).toBe(2);
  });

  it("retains the latest dirty snapshot after a retryable failure and retries it on flush", async () => {
    const env = durableHarness();
    const instance = await env.mount();
    env.failNextPersist(new Error("transient outage"));

    instance.composed.onRunTerminal({
      runId: "run-1",
      terminal: { type: "succeeded" },
    });

    await vi.waitFor(() => {
      expect(env.persistState).toHaveBeenCalledTimes(1);
    });
    expect(env.stored()).toBeUndefined();

    await instance.composed.flush();

    expect(env.persistState).toHaveBeenCalledTimes(2);
    expect(env.stored()).toEqual({
      succeededRuns: 1,
      periodStartedAtMs: env.now(),
      lastRunAtMs: env.now(),
      noticePending: false,
    });
  });

  it("captures expectedSessionRevision at enqueue and drops non-retryable conflicts", async () => {
    const env = durableHarness(undefined, "3");
    const instance = await env.mount();

    const gate = env.blockNextPersist();
    instance.composed.onRunTerminal({
      runId: "run-1",
      terminal: { type: "succeeded" },
    });
    await gate.entered;

    env.advance(1_000);
    instance.composed.onRunTerminal({
      runId: "run-2",
      terminal: { type: "succeeded" },
    });
    // A synchronous session clear after enqueue must not rewrite already-queued expectations.
    env.setSessionRevision("4");

    gate.resolve();
    await instance.composed.flush();
    expect(env.persistRevisionCalls).toEqual(["3", "3"]);

    env.failNextPersist(
      Object.assign(new Error("Runtime session revision conflict"), {
        retryable: false,
      }),
    );
    env.advance(1_000);
    instance.composed.onRunTerminal({
      runId: "run-3",
      terminal: { type: "succeeded" },
    });
    await instance.composed.flush();

    expect(env.persistRevisionCalls).toEqual(["3", "3", "4"]);
    expect(env.logs).toContainEqual(
      expect.objectContaining({
        level: "warn",
        event: "context_restart.persist_failed",
      }),
    );
  });

  it("persists noticeMessageId when prepared so replay across restart preserves notice only for that message", async () => {
    const env = durableHarness({
      succeededRuns: 0,
      periodStartedAtMs: 1_000_000,
      lastRunAtMs: 900_000,
      noticePending: true,
    });

    const first = await env.mount();
    expect(
      first.composed.prepareInput({
        ...makeTestMessage("user-1"),
        messageId: "user-1",
      }).rawMessage,
    ).toContain(CONTEXT_COMPACTED_NOTICE);
    await first.composed.flush();

    expect(env.stored()).toEqual({
      succeededRuns: 0,
      periodStartedAtMs: 1_000_000,
      lastRunAtMs: 900_000,
      noticePending: true,
      noticeMessageId: "user-1",
    });

    const second = await env.mount();
    expect(
      second.composed.prepareInput({
        ...makeTestMessage("user-1"),
        messageId: "user-1",
      }).rawMessage,
    ).toContain(CONTEXT_COMPACTED_NOTICE);

    const third = await env.mount();
    expect(
      third.composed.prepareInput({
        ...makeTestMessage("user-2"),
        messageId: "user-2",
      }).rawMessage,
    ).not.toContain(CONTEXT_COMPACTED_NOTICE);
    await third.composed.flush();

    expect(env.stored()).toEqual({
      succeededRuns: 0,
      periodStartedAtMs: 1_000_000,
      lastRunAtMs: 900_000,
      noticePending: false,
    });
  });

  it("drains newly queued writes inside flush and preserves non-zero revision on external clear", async () => {
    const env = durableHarness(undefined, "1");
    const instance = await env.mount();

    const gate1 = env.blockNextPersist();
    instance.composed.onRunTerminal({
      runId: "run-1",
      terminal: { type: "succeeded" },
    });
    await gate1.entered;

    const gate2 = env.blockNextPersist();
    const flushing = instance.composed.flush();
    env.advance(1_000);
    instance.composed.onRunTerminal({
      runId: "run-2",
      terminal: { type: "succeeded" },
    });
    gate1.resolve();
    await gate2.entered;
    gate2.resolve();
    await flushing;

    expect(env.persistState).toHaveBeenCalledTimes(2);
    expect(env.stored()?.succeededRuns).toBe(2);

    // Retry refreshes to a newer active session revision...
    env.failNextPersist(new Error("transient outage"));
    env.advance(1_000);
    instance.composed.onRunTerminal({
      runId: "run-3",
      terminal: { type: "succeeded" },
    });
    await vi.waitFor(() => {
      expect(env.persistState).toHaveBeenCalledTimes(3);
    });
    env.setSessionRevision("2");
    await instance.composed.flush();
    expect(env.persistRevisionCalls.at(-1)).toBe("2");
    expect(env.stored()?.succeededRuns).toBe(3);

    // ...but retains the captured non-zero revision if the session dropped to "0".
    env.failNextPersist(new Error("transient outage"));
    env.advance(1_000);
    instance.composed.onRunTerminal({
      runId: "run-4",
      terminal: { type: "succeeded" },
    });
    await vi.waitFor(() => {
      expect(env.persistState).toHaveBeenCalledTimes(5);
    });
    env.setSessionRevision("0");
    await instance.composed.flush();
    expect(env.persistRevisionCalls.at(-1)).toBe("2");
  });

  it("ignores non-succeeded Runs when notice is undefined even with dirtyPersist pending", async () => {
    const env = durableHarness();
    const instance = await env.mount();
    env.failNextPersist(new Error("transient outage"));

    instance.composed.onRunTerminal({
      runId: "run-1",
      terminal: { type: "succeeded" },
    });
    await vi.waitFor(() => {
      expect(env.persistState).toHaveBeenCalledTimes(1);
    });

    instance.composed.onRunTerminal({
      runId: "run-fail",
      terminal: { type: "failed", error: "boom" },
    });
    expect(env.persistState).toHaveBeenCalledTimes(1);

    await instance.composed.flush();
    expect(env.persistState).toHaveBeenCalledTimes(2);
    expect(env.stored()?.succeededRuns).toBe(1);
  });

  it("retries 409 AGENT_RUNTIME_CONFLICT on flush only after session revision strictly advances", async () => {
    const env = durableHarness(undefined, "1");
    const instance = await env.mount();

    const conflictError = () =>
      Object.assign(
        new Error("Agent Runtime State conflicts with the request"),
        {
          status: 409,
          code: "AGENT_RUNTIME_CONFLICT",
          retryable: false,
        },
      );

    // 409 before #setSession updates readSessionRevision: stays preserved without loop-retrying.
    env.failNextPersist(conflictError());
    instance.composed.onRunTerminal({
      runId: "run-1",
      terminal: { type: "succeeded" },
    });
    await vi.waitFor(() => {
      expect(env.persistState).toHaveBeenCalledTimes(1);
    });

    await instance.composed.flush();
    expect(env.persistState).toHaveBeenCalledTimes(1);

    // Cleared or zero session revision must not re-attempt a conflict retry.
    env.setSessionRevision("0");
    await instance.composed.flush();
    expect(env.persistState).toHaveBeenCalledTimes(1);
    expect(env.stored()).toBeUndefined();

    // Once readSessionRevision strictly advances on the same session, flush retries and persists.
    env.setSessionRevision("2");
    await instance.composed.flush();
    expect(env.persistState).toHaveBeenCalledTimes(2);
    expect(env.persistRevisionCalls).toEqual(["1", "2"]);
    expect(env.stored()?.succeededRuns).toBe(1);

    // 409 after #setSession already bumped revision before flush() also retries on flush.
    env.failNextPersist(conflictError());
    env.advance(1_000);
    instance.composed.onRunTerminal({
      runId: "run-2",
      terminal: { type: "succeeded" },
    });
    await vi.waitFor(() => {
      expect(env.persistState).toHaveBeenCalledTimes(3);
    });
    env.setSessionRevision("3");
    await instance.composed.flush();
    expect(env.persistState).toHaveBeenCalledTimes(4);
    expect(env.persistRevisionCalls).toEqual(["1", "2", "2", "3"]);
    expect(env.stored()?.succeededRuns).toBe(2);
  });

  it("clears dirtyPersist immediately on non-conflict 4xx and CONTEXT_FENCED even if revision advances", async () => {
    const env = durableHarness(undefined, "1");
    const instance = await env.mount();

    env.failNextPersist(
      Object.assign(new Error("Agent Runtime State request is invalid"), {
        status: 400,
        code: "INVALID_REQUEST",
        retryable: false,
      }),
    );
    instance.composed.onRunTerminal({
      runId: "run-bad-request",
      terminal: { type: "succeeded" },
    });
    await vi.waitFor(() => {
      expect(env.persistState).toHaveBeenCalledTimes(1);
    });
    env.setSessionRevision("2");
    await instance.composed.flush();
    expect(env.persistState).toHaveBeenCalledTimes(1);

    env.failNextPersist(
      Object.assign(new Error("Agent Service epoch fenced"), {
        status: 409,
        code: "CONTEXT_FENCED",
        retryable: false,
      }),
    );
    env.advance(1_000);
    instance.composed.onRunTerminal({
      runId: "run-fenced",
      terminal: { type: "succeeded" },
    });
    await vi.waitFor(() => {
      expect(env.persistState).toHaveBeenCalledTimes(2);
    });
    env.setSessionRevision("3");
    await instance.composed.flush();
    expect(env.persistState).toHaveBeenCalledTimes(2);
  });
});

describe("compact instructions", () => {
  it("are the ones the Pi extension gives an automatic compaction", () => {
    const extension = readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../../../computer/tools/pi-mcp.mjs",
      ),
      "utf8",
    );
    const match =
      /export const AUTO_COMPACTION_KEEP_INSTRUCTIONS = `([^`]*)`;/u.exec(
        extension,
      );
    expect(match).not.toBeNull();
    // A Windows checkout may hold the extension with CRLF line ends.
    expect(match![1]!.replace(/\r\n/gu, "\n")).toBe(
      renderCompactInstructions(),
    );
  });
});
