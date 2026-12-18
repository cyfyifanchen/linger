import type {
  AgentToDaemonEnvelope,
  CapabilityLocalModelsBenchExecute,
  LocalModelBenchHistory,
  LocalModelsSnapshot,
  RunnerWelcome,
} from "@linger/wire-contracts/runner-gateway/types";
import { parseDaemonToAgentEnvelope } from "@linger/wire-contracts/runner-gateway/validator";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createLocalComputerRouteHandlers,
  LocalComputerHttpError,
  registerLocalComputerModelBenchmarkRoutes,
} from "../../../src/agent/executor/http/local-computer-http.js";
import { TeamHubRuntimeStateError } from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import {
  FIRST_LOCAL_MODELS_BENCHMARK_COMPUTER_VERSION,
  LocalComputerCapabilityError,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import { createTeamHubLocalComputerRegistry } from "../../../src/agent/runner-gateway/local-computer-registry.js";
import {
  encodeSseEvent,
  parseResumeCursor,
  sanitizeSseRunId,
} from "../../../src/agent/runner-gateway/runner-local-models-bench-stream.js";
import type { RunnerGatewayConnection } from "../../../src/agent/runner-gateway/runner-gateway.js";
import {
  createTestLocalComputerRegistry,
  type TestLocalComputerRegistry,
} from "../test-support/local-computer-registry.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../test-support/runner-capabilities.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

const connections: RunnerGatewayConnection[] = [];
afterEach(() => {
  for (const connection of connections.splice(0)) connection.disconnect();
});

const target = {
  computerId: "computer-local",
  tenantId: "tenant-1",
  ownerActorId: "actor-1",
} as const;

async function connect(
  daemonVersion = FIRST_LOCAL_MODELS_BENCHMARK_COMPUTER_VERSION,
  registry?: TestLocalComputerRegistry,
) {
  const computerRegistry = registry ?? createTestLocalComputerRegistry();
  computerRegistry.enroll({ ...target });
  const gateway = createTestRunnerGateway({
    heartbeatIntervalMs: 60_000,
    computerRegistry,
  });
  const sent: AgentToDaemonEnvelope[] = [];
  const close = vi.fn();
  const connection = await gateway.acceptConnection(
    {
      runnerId: target.computerId,
      credentialGeneration: 0,
      tenantOwners: [
        { tenantId: target.tenantId, ownerActorId: target.ownerActorId },
      ],
    },
    {
      type: "runner.hello",
      platform: "darwin",
      protocol_version: "2",
      daemon_version: daemonVersion,
      ...currentRunnerIdentity(),
      runner_id: target.computerId,
      display_name: "Test Mac",
      connection_nonce: "nonce-bench",
      sent_at: new Date().toISOString(),
      runtimes: ["codex"],
      runtime_diagnostics: runtimeDiagnostics(),
      workspace_grants: [],
      capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      runtime_registrations: [],
      agent_runners: [],
      active_operations: [],
    },
    {
      send: async (envelope) => {
        sent.push(envelope);
      },
      close,
    },
  );
  connections.push(connection);
  const welcome = sent.find(
    (frame): frame is RunnerWelcome => frame.type === "runner.welcome",
  );
  return { gateway, connection, sent, welcome, close };
}

async function readStreamText(
  stream: ReadableStream<Uint8Array>,
): Promise<string> {
  return createIncrementalStreamReader(stream).readAll();
}

function createIncrementalStreamReader(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let done = false;
  return {
    async waitFor(expected: string): Promise<string> {
      while (!buffer.includes(expected) && !done) {
        const next = await reader.read();
        if (next.done) {
          done = true;
          break;
        }
        buffer += decoder.decode(next.value, { stream: true });
      }
      if (!buffer.includes(expected)) {
        throw new Error(
          `stream ended before seeing ${JSON.stringify(expected)}; got:\n${buffer}`,
        );
      }
      return buffer;
    },
    async readAll(): Promise<string> {
      while (!done) {
        const next = await reader.read();
        if (next.done) {
          done = true;
          break;
        }
        buffer += decoder.decode(next.value, { stream: true });
      }
      buffer += decoder.decode();
      return buffer;
    },
  };
}

describe("RunnerLocalModelsBench", () => {
  it("advertises local_models_benchmark in runner.welcome service_features", async () => {
    const { welcome } = await connect();
    expect(welcome?.service_features).toContain("local_models_benchmark");
  });

  it("gates execute:local_models_bench on FIRST_LOCAL_MODELS_BENCHMARK_COMPUTER_VERSION", async () => {
    const { gateway, sent } = await connect("0.80.0");
    await expect(
      gateway.startLocalModelBenchmark({
        ...target,
        modelId: "qwen3:4b",
        tests: ["throughput"],
        preset: "quick",
        expiresAt: new Date(Date.now() + 10_000).toISOString(),
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    expect(
      sent.some(
        (frame) =>
          frame.type === "execute" && frame.kind === "local_models_bench",
      ),
    ).toBe(false);
  });

  it("strips benchmark_supported on older TeamHub 400 and self-heals after TTL expiry", async () => {
    const calls: LocalModelsSnapshot[] = [];
    let currentMs = 1_000_000;
    let rejectBenchmarkSupported = true;
    const registry = createTeamHubLocalComputerRegistry(
      {
        getLocalComputer: vi.fn(),
        connectLocalComputer: vi.fn(),
        touchLocalComputer: vi.fn(),
        removeLocalComputer: vi.fn(),
        recordLocalModels: vi.fn(async ({ snapshot }) => {
          const typed = snapshot as unknown as LocalModelsSnapshot;
          calls.push(structuredClone(typed));
          if (
            rejectBenchmarkSupported &&
            typed.benchmark_supported !== undefined
          ) {
            throw new TeamHubRuntimeStateError(
              400,
              "INVALID_REQUEST",
              "unknown field",
            );
          }
        }),
      },
      { now: () => currentMs, benchmarkSupportedStripTtlMs: 300_000 },
    );

    const snap: LocalModelsSnapshot = {
      available: true,
      observed_at: "2026-12-19T00:00:00Z",
      pools: [],
      models: [],
      benchmark_supported: true,
    };

    await registry.recordLocalModels(target.computerId, snap);
    // Second call within TTL strips upfront without sending benchmark_supported.
    currentMs += 60_000;
    await registry.recordLocalModels(target.computerId, snap);

    // Once TeamHub upgrades and the TTL elapses, benchmark_supported is restored.
    rejectBenchmarkSupported = false;
    currentMs += 240_001;
    await registry.recordLocalModels(target.computerId, snap);

    expect(calls).toHaveLength(4);
    expect(calls[0]!.benchmark_supported).toBe(true);
    expect(calls[1]!.benchmark_supported).toBeUndefined();
    expect(calls[2]!.benchmark_supported).toBeUndefined();
    expect(calls[3]!.benchmark_supported).toBe(true);
  });

  it("handles start, replay after_seq, live fanout, terminal close, cancel, and history", async () => {
    const { gateway, connection, sent, welcome } = await connect("0.81.0");
    const epoch = welcome!.connection_epoch;

    const startPromise = gateway.startLocalModelBenchmark({
      ...target,
      modelId: "qwen3:4b",
      tests: ["throughput", "accuracy"],
      preset: "quick",
      expiresAt: new Date(Date.now() + 10_000).toISOString(),
    });
    await vi.waitFor(() =>
      expect(
        sent.some(
          (f) => f.type === "execute" && f.kind === "local_models_bench",
        ),
      ).toBe(true),
    );
    const startCmd = sent.find(
      (f): f is CapabilityLocalModelsBenchExecute =>
        f.type === "execute" && f.kind === "local_models_bench",
    )!;
    expect(startCmd.action).toBe("start");
    expect(startCmd.tests).toEqual(["throughput", "accuracy"]);
    expect(startCmd.preset).toBe("quick");

    await connection.receive(
      parseDaemonToAgentEnvelope({
        type: "executed",
        kind: "local_models_bench",
        protocol_version: "2",
        command_id: startCmd.command_id,
        runner_id: target.computerId,
        tenant_id: target.tenantId,
        owner_actor_id: target.ownerActorId,
        connection_epoch: epoch,
        expires_at: startCmd.expires_at,
        action: "start",
        model_id: "qwen3:4b",
        outcome: "accepted",
        run_id: "run-live-1",
      }),
    );
    await expect(startPromise).resolves.toEqual({
      outcome: "accepted",
      runId: "run-live-1",
    });

    // Deliver seq 1 and seq 2 before opening SSE with afterSeq=1.
    for (const [seq, eventType, event] of [
      [
        1,
        "start",
        {
          schema: "localmodels.bench-event/v1",
          type: "start",
          run_id: "run-live-1",
        },
      ],
      [
        2,
        "progress",
        {
          schema: "localmodels.bench-event/v1",
          type: "progress",
          pillar: "throughput",
        },
      ],
    ] as const) {
      await connection.receive(
        parseDaemonToAgentEnvelope({
          type: "runner.local_models_bench.event",
          protocol_version: "2",
          runner_id: target.computerId,
          connection_epoch: epoch,
          sent_at: "2026-12-19T00:00:01Z",
          model_id: "qwen3:4b",
          run_id: "run-live-1",
          seq,
          event_type: eventType,
          event,
        }),
      );
    }

    const sse = await gateway.streamLocalModelBenchmark({
      ...target,
      modelId: "qwen3:4b",
      afterSeq: 1,
      keepaliveIntervalMs: 0,
    });
    const textPromise = readStreamText(sse);

    // Deliver terminal event live (seq 3).
    await connection.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.local_models_bench.event",
        protocol_version: "2",
        runner_id: target.computerId,
        connection_epoch: epoch,
        sent_at: "2026-12-19T00:00:02Z",
        model_id: "qwen3:4b",
        run_id: "run-live-1",
        seq: 3,
        event_type: "done",
        event: {
          schema: "localmodels.bench-event/v1",
          type: "done",
          run_id: "run-live-1",
          overall_status: "pass",
        },
      }),
    );

    const sseText = await textPromise;
    expect(sseText).not.toContain("id: run-live-1:1");
    expect(sseText).toContain("id: run-live-1:2");
    expect(sseText).toContain("id: run-live-1:3");
    expect(sseText).toContain("event: bench.event");
  });

  it("hydrates from Daemon via action=status on cold SSE connect and closes cleanly on runner disconnect", async () => {
    const { gateway, connection, sent, welcome } = await connect("0.81.0");
    const epoch = welcome!.connection_epoch;

    const sse = await gateway.streamLocalModelBenchmark({
      ...target,
      modelId: "qwen3:4b",
      afterSeq: 0,
      keepaliveIntervalMs: 0,
    });
    const sseReader = createIncrementalStreamReader(sse);

    await vi.waitFor(() =>
      expect(
        sent.some(
          (f) =>
            f.type === "execute" &&
            f.kind === "local_models_bench" &&
            f.action === "status",
        ),
      ).toBe(true),
    );
    const statusCmd = sent.find(
      (f): f is CapabilityLocalModelsBenchExecute =>
        f.type === "execute" &&
        f.kind === "local_models_bench" &&
        f.action === "status",
    )!;

    await connection.receive(
      parseDaemonToAgentEnvelope({
        type: "executed",
        kind: "local_models_bench",
        protocol_version: "2",
        command_id: statusCmd.command_id,
        runner_id: target.computerId,
        tenant_id: target.tenantId,
        owner_actor_id: target.ownerActorId,
        connection_epoch: epoch,
        expires_at: statusCmd.expires_at,
        action: "status",
        model_id: "qwen3:4b",
        outcome: "succeeded",
        status: {
          active: true,
          model_id: "qwen3:4b",
          run_id: "run-hydrated",
          last_seq: 1,
          events: [
            {
              seq: 1,
              run_id: "run-hydrated",
              model_id: "qwen3:4b",
              event_type: "start",
              observed_at: "2026-12-19T00:00:00Z",
              event: { schema: "localmodels.bench-event/v1", type: "start" },
            },
          ],
        },
      }),
    );

    // Wait deterministically for hydrated event flush before disconnecting runner.
    await sseReader.waitFor("id: run-hydrated:1");
    connection.disconnect();

    const text = await sseReader.readAll();
    expect(text).toContain("id: run-hydrated:1");
    expect(text).toContain("COMPUTER_OFFLINE");
    // Synthetic disconnect frame must omit SSE id: so Last-Event-ID stays on seq 1.
    expect(text).not.toContain("id: run-hydrated:2");
  });

  it("omits SSE id on disconnect and re-hydrates real seq 3+ after Runner reconnects", async () => {
    const computerRegistry = createTestLocalComputerRegistry();
    const { gateway, connection, welcome } = await connect(
      "0.81.0",
      computerRegistry,
    );
    const epoch1 = welcome!.connection_epoch;

    // Seed live events seq 1 and 2, then open an active stream.
    for (const [seq, eventType] of [
      [1, "start"],
      [2, "progress"],
    ] as const) {
      await connection.receive(
        parseDaemonToAgentEnvelope({
          type: "runner.local_models_bench.event",
          protocol_version: "2",
          runner_id: target.computerId,
          connection_epoch: epoch1,
          sent_at: "2026-12-19T00:00:00Z",
          model_id: "qwen3:4b",
          run_id: "run-1",
          seq,
          event_type: eventType,
          event: { schema: "localmodels.bench-event/v1", type: eventType },
        }),
      );
    }

    const stream1 = await gateway.streamLocalModelBenchmark({
      ...target,
      modelId: "qwen3:4b",
      keepaliveIntervalMs: 0,
    });
    const reader1 = createIncrementalStreamReader(stream1);
    await reader1.waitFor("id: run-1:2");

    // Drop Runner mid-benchmark.
    connection.disconnect();
    const text1 = await reader1.readAll();
    expect(text1).toContain("id: run-1:1");
    expect(text1).toContain("id: run-1:2");
    expect(text1).toContain("COMPUTER_OFFLINE");
    expect(text1).not.toContain("id: run-1:3");

    // Reconnect Runner on the same gateway.
    const sent2: AgentToDaemonEnvelope[] = [];
    const connection2 = await gateway.acceptConnection(
      {
        runnerId: target.computerId,
        credentialGeneration: 0,
        tenantOwners: [
          { tenantId: target.tenantId, ownerActorId: target.ownerActorId },
        ],
      },
      {
        type: "runner.hello",
        platform: "darwin",
        protocol_version: "2",
        daemon_version: FIRST_LOCAL_MODELS_BENCHMARK_COMPUTER_VERSION,
        ...currentRunnerIdentity(),
        runner_id: target.computerId,
        display_name: "Test Mac",
        connection_nonce: "nonce-bench-2",
        sent_at: new Date().toISOString(),
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics(),
        workspace_grants: [],
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
        runtime_registrations: [],
        agent_runners: [],
        active_operations: [],
      },
      {
        send: async (envelope) => {
          sent2.push(envelope);
        },
        close: vi.fn(),
      },
    );
    connections.push(connection2);
    const welcome2 = sent2.find(
      (frame): frame is RunnerWelcome => frame.type === "runner.welcome",
    )!;

    // Client resumes with Last-Event-ID: run-1:2; Node Services must hydrate from Daemon.
    const stream2 = await gateway.streamLocalModelBenchmark({
      ...target,
      modelId: "qwen3:4b",
      lastEventId: "run-1:2",
      keepaliveIntervalMs: 0,
    });
    const reader2 = createIncrementalStreamReader(stream2);

    await vi.waitFor(() =>
      expect(
        sent2.some(
          (f) =>
            f.type === "execute" &&
            f.kind === "local_models_bench" &&
            f.action === "status",
        ),
      ).toBe(true),
    );
    const statusCmd = sent2.find(
      (f): f is CapabilityLocalModelsBenchExecute =>
        f.type === "execute" &&
        f.kind === "local_models_bench" &&
        f.action === "status",
    )!;
    expect(statusCmd.after_seq).toBe(0);

    await connection2.receive(
      parseDaemonToAgentEnvelope({
        type: "executed",
        kind: "local_models_bench",
        protocol_version: "2",
        command_id: statusCmd.command_id,
        runner_id: target.computerId,
        tenant_id: target.tenantId,
        owner_actor_id: target.ownerActorId,
        connection_epoch: welcome2.connection_epoch,
        expires_at: statusCmd.expires_at,
        action: "status",
        model_id: "qwen3:4b",
        outcome: "succeeded",
        status: {
          active: true,
          model_id: "qwen3:4b",
          run_id: "run-1",
          last_seq: 3,
          events: [
            {
              seq: 1,
              run_id: "run-1",
              model_id: "qwen3:4b",
              event_type: "start",
              observed_at: "2026-12-19T00:00:00Z",
              event: { schema: "localmodels.bench-event/v1", type: "start" },
            },
            {
              seq: 2,
              run_id: "run-1",
              model_id: "qwen3:4b",
              event_type: "progress",
              observed_at: "2026-12-19T00:00:01Z",
              event: { schema: "localmodels.bench-event/v1", type: "progress" },
            },
            {
              seq: 3,
              run_id: "run-1",
              model_id: "qwen3:4b",
              event_type: "pillar_done",
              observed_at: "2026-12-19T00:00:02Z",
              event: {
                schema: "localmodels.bench-event/v1",
                type: "pillar_done",
              },
            },
          ],
        },
      }),
    );

    await reader2.waitFor("id: run-1:3");
    await connection2.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.local_models_bench.event",
        protocol_version: "2",
        runner_id: target.computerId,
        connection_epoch: welcome2.connection_epoch,
        sent_at: "2026-12-19T00:00:03Z",
        model_id: "qwen3:4b",
        run_id: "run-1",
        seq: 4,
        event_type: "done",
        event: { schema: "localmodels.bench-event/v1", type: "done" },
      }),
    );

    const text2 = await reader2.readAll();
    expect(text2).not.toContain("id: run-1:1");
    expect(text2).not.toContain("id: run-1:2");
    expect(text2).toContain("id: run-1:3");
    expect(text2).toContain("id: run-1:4");
  });

  it("cold-hydrates with after_seq=0 so stale Last-Event-ID sees new-run and shared cache is never poisoned", async () => {
    // Subcase A: stale Last-Event-ID old-run:10 receives all events of completed new-run.
    {
      const { gateway, connection, sent, welcome } = await connect("0.81.0");
      const stream = await gateway.streamLocalModelBenchmark({
        ...target,
        modelId: "qwen3:4b",
        lastEventId: "old-run:10",
        keepaliveIntervalMs: 0,
      });
      const textPromise = readStreamText(stream);

      await vi.waitFor(() =>
        expect(
          sent.some(
            (f) =>
              f.type === "execute" &&
              f.kind === "local_models_bench" &&
              f.action === "status",
          ),
        ).toBe(true),
      );
      const statusCmd = sent.find(
        (f): f is CapabilityLocalModelsBenchExecute =>
          f.type === "execute" &&
          f.kind === "local_models_bench" &&
          f.action === "status",
      )!;
      expect(statusCmd.after_seq).toBe(0);

      await connection.receive(
        parseDaemonToAgentEnvelope({
          type: "executed",
          kind: "local_models_bench",
          protocol_version: "2",
          command_id: statusCmd.command_id,
          runner_id: target.computerId,
          tenant_id: target.tenantId,
          owner_actor_id: target.ownerActorId,
          connection_epoch: welcome!.connection_epoch,
          expires_at: statusCmd.expires_at,
          action: "status",
          model_id: "qwen3:4b",
          outcome: "succeeded",
          status: {
            active: false,
            model_id: "qwen3:4b",
            run_id: "new-run",
            last_seq: 2,
            events: [
              {
                seq: 1,
                run_id: "new-run",
                model_id: "qwen3:4b",
                event_type: "start",
                observed_at: "2026-12-19T00:00:00Z",
                event: { schema: "localmodels.bench-event/v1", type: "start" },
              },
              {
                seq: 2,
                run_id: "new-run",
                model_id: "qwen3:4b",
                event_type: "done",
                observed_at: "2026-12-19T00:00:01Z",
                event: { schema: "localmodels.bench-event/v1", type: "done" },
              },
            ],
          },
        }),
      );

      const text = await textPromise;
      expect(text).toContain("id: new-run:1");
      expect(text).toContain("id: new-run:2");
    }

    // Subcase B: Subscriber A cold-hydrating with after_seq=5 does not poison shared cache for Subscriber B (after_seq=0).
    {
      const { gateway, connection, sent, welcome } = await connect("0.81.0");
      const streamA = await gateway.streamLocalModelBenchmark({
        ...target,
        modelId: "qwen3:4b",
        afterSeq: 5,
        keepaliveIntervalMs: 0,
      });
      const readerA = createIncrementalStreamReader(streamA);

      await vi.waitFor(() =>
        expect(
          sent.some(
            (f) =>
              f.type === "execute" &&
              f.kind === "local_models_bench" &&
              f.action === "status",
          ),
        ).toBe(true),
      );
      const statusCmd = sent.find(
        (f): f is CapabilityLocalModelsBenchExecute =>
          f.type === "execute" &&
          f.kind === "local_models_bench" &&
          f.action === "status",
      )!;
      expect(statusCmd.after_seq).toBe(0);

      const events = [1, 2, 3, 4, 5, 6].map((seq) => {
        const eventType: "start" | "progress" =
          seq === 1 ? "start" : "progress";
        return {
          seq,
          run_id: "run-shared",
          model_id: "qwen3:4b",
          event_type: eventType,
          observed_at: `2026-12-19T00:00:0${seq}Z`,
          event: {
            schema: "localmodels.bench-event/v1",
            type: eventType,
          },
        };
      });
      await connection.receive(
        parseDaemonToAgentEnvelope({
          type: "executed",
          kind: "local_models_bench",
          protocol_version: "2",
          command_id: statusCmd.command_id,
          runner_id: target.computerId,
          tenant_id: target.tenantId,
          owner_actor_id: target.ownerActorId,
          connection_epoch: welcome!.connection_epoch,
          expires_at: statusCmd.expires_at,
          action: "status",
          model_id: "qwen3:4b",
          outcome: "succeeded",
          status: {
            active: true,
            model_id: "qwen3:4b",
            run_id: "run-shared",
            last_seq: 6,
            events,
          },
        }),
      );

      // Wait for Subscriber A to flush hydrated seq 6, then join Subscriber B with after_seq=0.
      await readerA.waitFor("id: run-shared:6");
      const streamB = await gateway.streamLocalModelBenchmark({
        ...target,
        modelId: "qwen3:4b",
        afterSeq: 0,
        keepaliveIntervalMs: 0,
      });
      const readerB = createIncrementalStreamReader(streamB);
      await readerB.waitFor("id: run-shared:6");

      await connection.receive(
        parseDaemonToAgentEnvelope({
          type: "runner.local_models_bench.event",
          protocol_version: "2",
          runner_id: target.computerId,
          connection_epoch: welcome!.connection_epoch,
          sent_at: "2026-12-19T00:00:07Z",
          model_id: "qwen3:4b",
          run_id: "run-shared",
          seq: 7,
          event_type: "done",
          event: { schema: "localmodels.bench-event/v1", type: "done" },
        }),
      );

      const [textA, textB] = await Promise.all([
        readerA.readAll(),
        readerB.readAll(),
      ]);
      expect(textA).not.toContain("id: run-shared:5");
      expect(textA).toContain("id: run-shared:6");
      expect(textA).toContain("id: run-shared:7");
      for (const seq of [1, 2, 3, 4, 5, 6, 7]) {
        expect(textB).toContain(`id: run-shared:${seq}`);
      }
    }
  });

  it("ignores stale in-flight hydration status when a newer live run already arrived", async () => {
    const { gateway, connection, sent, welcome } = await connect("0.81.0");
    const epoch = welcome!.connection_epoch;

    const stream = await gateway.streamLocalModelBenchmark({
      ...target,
      modelId: "qwen3:4b",
      keepaliveIntervalMs: 0,
    });
    const streamReader = createIncrementalStreamReader(stream);

    await vi.waitFor(() =>
      expect(
        sent.some(
          (f) =>
            f.type === "execute" &&
            f.kind === "local_models_bench" &&
            f.action === "status",
        ),
      ).toBe(true),
    );
    const statusCmd = sent.find(
      (f): f is CapabilityLocalModelsBenchExecute =>
        f.type === "execute" &&
        f.kind === "local_models_bench" &&
        f.action === "status",
    )!;

    // While status is in flight, a brand-new live run starts.
    await connection.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.local_models_bench.event",
        protocol_version: "2",
        runner_id: target.computerId,
        connection_epoch: epoch,
        sent_at: "2026-12-19T00:00:10Z",
        model_id: "qwen3:4b",
        run_id: "run-newer",
        seq: 1,
        event_type: "start",
        event: { schema: "localmodels.bench-event/v1", type: "start" },
      }),
    );

    // Older status response returns an old finished run; must NOT clobber run-newer.
    await connection.receive(
      parseDaemonToAgentEnvelope({
        type: "executed",
        kind: "local_models_bench",
        protocol_version: "2",
        command_id: statusCmd.command_id,
        runner_id: target.computerId,
        tenant_id: target.tenantId,
        owner_actor_id: target.ownerActorId,
        connection_epoch: epoch,
        expires_at: statusCmd.expires_at,
        action: "status",
        model_id: "qwen3:4b",
        outcome: "succeeded",
        status: {
          active: false,
          model_id: "qwen3:4b",
          run_id: "run-older",
          last_seq: 1,
          events: [
            {
              seq: 1,
              run_id: "run-older",
              model_id: "qwen3:4b",
              event_type: "done",
              observed_at: "2026-12-19T00:00:01Z",
              event: { schema: "localmodels.bench-event/v1", type: "done" },
            },
          ],
        },
      }),
    );

    await streamReader.waitFor("id: run-newer:1");
    await connection.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.local_models_bench.event",
        protocol_version: "2",
        runner_id: target.computerId,
        connection_epoch: epoch,
        sent_at: "2026-12-19T00:00:11Z",
        model_id: "qwen3:4b",
        run_id: "run-newer",
        seq: 2,
        event_type: "done",
        event: { schema: "localmodels.bench-event/v1", type: "done" },
      }),
    );

    const text = await streamReader.readAll();
    expect(text).toContain("id: run-newer:1");
    expect(text).toContain("id: run-newer:2");
    expect(text).not.toContain("run-older");
  });

  it("rehydrates missed events when a live frame arrives after Runner reconnect before SSE reconnects", async () => {
    const first = await connect("0.81.0");
    const epoch1 = first.welcome!.connection_epoch;

    // Seed seq 1..2 on connection epoch 1.
    await first.connection.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.local_models_bench.event",
        protocol_version: "2",
        runner_id: target.computerId,
        connection_epoch: epoch1,
        sent_at: "2026-12-19T00:00:01Z",
        model_id: "qwen3:4b",
        run_id: "run-gap",
        seq: 1,
        event_type: "start",
        event: { schema: "localmodels.bench-event/v1", type: "start" },
      }),
    );
    await first.connection.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.local_models_bench.event",
        protocol_version: "2",
        runner_id: target.computerId,
        connection_epoch: epoch1,
        sent_at: "2026-12-19T00:00:02Z",
        model_id: "qwen3:4b",
        run_id: "run-gap",
        seq: 2,
        event_type: "progress",
        event: { schema: "localmodels.bench-event/v1", type: "progress" },
      }),
    );

    // Runner disconnects (seq 3 happens while offline) and reconnects on same gateway.
    first.connection.disconnect();
    const sent2: AgentToDaemonEnvelope[] = [];
    const conn2 = await first.gateway.acceptConnection(
      {
        runnerId: target.computerId,
        credentialGeneration: 0,
        tenantOwners: [
          { tenantId: target.tenantId, ownerActorId: target.ownerActorId },
        ],
      },
      {
        type: "runner.hello",
        platform: "darwin",
        protocol_version: "2",
        daemon_version: "0.81.0",
        ...currentRunnerIdentity(),
        runner_id: target.computerId,
        display_name: "Test Mac",
        connection_nonce: "nonce-bench-reconnect",
        sent_at: "2026-12-19T00:00:03Z",
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics(),
        workspace_grants: [],
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
        runtime_registrations: [],
        agent_runners: [],
        active_operations: [],
      },
      {
        send: async (envelope) => {
          sent2.push(envelope);
        },
        close: () => undefined,
      },
    );
    connections.push(conn2);
    const welcome2 = sent2.find(
      (f): f is RunnerWelcome => f.type === "runner.welcome",
    )!;

    // Live seq 4 arrives BEFORE the browser reconnects SSE (flipping cache.active=true).
    await conn2.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.local_models_bench.event",
        protocol_version: "2",
        runner_id: target.computerId,
        connection_epoch: welcome2.connection_epoch,
        sent_at: "2026-12-19T00:00:04Z",
        model_id: "qwen3:4b",
        run_id: "run-gap",
        seq: 4,
        event_type: "progress",
        event: { schema: "localmodels.bench-event/v1", type: "progress" },
      }),
    );

    // Browser reconnects SSE with Last-Event-ID run-gap:2 -> MUST hydrate seq 3!
    const resumed = await first.gateway.streamLocalModelBenchmark({
      ...target,
      modelId: "qwen3:4b",
      lastEventId: "run-gap:2",
      keepaliveIntervalMs: 0,
    });
    const resumedReader = createIncrementalStreamReader(resumed);

    await vi.waitFor(() =>
      expect(
        sent2.some(
          (f) =>
            f.type === "execute" &&
            f.kind === "local_models_bench" &&
            f.action === "status",
        ),
      ).toBe(true),
    );
    const statusCmd = sent2.find(
      (f): f is CapabilityLocalModelsBenchExecute =>
        f.type === "execute" &&
        f.kind === "local_models_bench" &&
        f.action === "status",
    )!;
    expect(statusCmd.after_seq).toBe(0);

    await conn2.receive(
      parseDaemonToAgentEnvelope({
        type: "executed",
        kind: "local_models_bench",
        protocol_version: "2",
        command_id: statusCmd.command_id,
        runner_id: target.computerId,
        tenant_id: target.tenantId,
        owner_actor_id: target.ownerActorId,
        connection_epoch: welcome2.connection_epoch,
        expires_at: statusCmd.expires_at,
        action: "status",
        model_id: "qwen3:4b",
        outcome: "succeeded",
        status: {
          active: true,
          model_id: "qwen3:4b",
          run_id: "run-gap",
          last_seq: 4,
          events: [
            {
              seq: 1,
              run_id: "run-gap",
              model_id: "qwen3:4b",
              event_type: "start",
              observed_at: "2026-12-19T00:00:01Z",
              event: { schema: "localmodels.bench-event/v1", type: "start" },
            },
            {
              seq: 2,
              run_id: "run-gap",
              model_id: "qwen3:4b",
              event_type: "progress",
              observed_at: "2026-12-19T00:00:02Z",
              event: { schema: "localmodels.bench-event/v1", type: "progress" },
            },
            {
              seq: 3,
              run_id: "run-gap",
              model_id: "qwen3:4b",
              event_type: "pillar_done",
              observed_at: "2026-12-19T00:00:03Z",
              event: {
                schema: "localmodels.bench-event/v1",
                type: "pillar_done",
              },
            },
            {
              seq: 4,
              run_id: "run-gap",
              model_id: "qwen3:4b",
              event_type: "progress",
              observed_at: "2026-12-19T00:00:04Z",
              event: { schema: "localmodels.bench-event/v1", type: "progress" },
            },
          ],
        },
      }),
    );

    await resumedReader.waitFor("id: run-gap:4");
    await conn2.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.local_models_bench.event",
        protocol_version: "2",
        runner_id: target.computerId,
        connection_epoch: welcome2.connection_epoch,
        sent_at: "2026-12-19T00:00:05Z",
        model_id: "qwen3:4b",
        run_id: "run-gap",
        seq: 5,
        event_type: "done",
        event: { schema: "localmodels.bench-event/v1", type: "done" },
      }),
    );

    const text = await resumedReader.readAll();
    expect(text).not.toContain("id: run-gap:2");
    expect(text).toContain("id: run-gap:3");
    expect(text).toContain("id: run-gap:4");
    expect(text).toContain("id: run-gap:5");
  });

  it("rehydrates earlier events when a restarted gateway receives a mid-run live event (seq > 1) before SSE connects", async () => {
    const { gateway, connection, sent, welcome } = await connect("0.81.0");
    const epoch = welcome!.connection_epoch;

    // Fresh gateway receives seq=4 directly (simulating Node Services restart mid-run).
    await connection.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.local_models_bench.event",
        protocol_version: "2",
        runner_id: target.computerId,
        connection_epoch: epoch,
        sent_at: "2026-12-19T00:00:04Z",
        model_id: "qwen3:4b",
        run_id: "run-mid",
        seq: 4,
        event_type: "progress",
        event: { schema: "localmodels.bench-event/v1", type: "progress" },
      }),
    );

    // Browser connects with Last-Event-ID run-mid:2 -> MUST hydrate seq 3!
    const stream = await gateway.streamLocalModelBenchmark({
      ...target,
      modelId: "qwen3:4b",
      lastEventId: "run-mid:2",
      keepaliveIntervalMs: 0,
    });
    const textPromise = readStreamText(stream);

    await vi.waitFor(() =>
      expect(
        sent.some(
          (f) =>
            f.type === "execute" &&
            f.kind === "local_models_bench" &&
            f.action === "status",
        ),
      ).toBe(true),
    );
    const statusCmd = sent.find(
      (f): f is CapabilityLocalModelsBenchExecute =>
        f.type === "execute" &&
        f.kind === "local_models_bench" &&
        f.action === "status",
    )!;
    expect(statusCmd.after_seq).toBe(0);

    await connection.receive(
      parseDaemonToAgentEnvelope({
        type: "executed",
        kind: "local_models_bench",
        protocol_version: "2",
        command_id: statusCmd.command_id,
        runner_id: target.computerId,
        tenant_id: target.tenantId,
        owner_actor_id: target.ownerActorId,
        connection_epoch: epoch,
        expires_at: statusCmd.expires_at,
        action: "status",
        model_id: "qwen3:4b",
        outcome: "succeeded",
        status: {
          active: false,
          model_id: "qwen3:4b",
          run_id: "run-mid",
          last_seq: 5,
          events: [
            {
              seq: 1,
              run_id: "run-mid",
              model_id: "qwen3:4b",
              event_type: "start",
              observed_at: "2026-12-19T00:00:01Z",
              event: { schema: "localmodels.bench-event/v1", type: "start" },
            },
            {
              seq: 3,
              run_id: "run-mid",
              model_id: "qwen3:4b",
              event_type: "pillar_done",
              observed_at: "2026-12-19T00:00:03Z",
              event: {
                schema: "localmodels.bench-event/v1",
                type: "pillar_done",
              },
            },
            {
              seq: 4,
              run_id: "run-mid",
              model_id: "qwen3:4b",
              event_type: "progress",
              observed_at: "2026-12-19T00:00:04Z",
              event: { schema: "localmodels.bench-event/v1", type: "progress" },
            },
            {
              seq: 5,
              run_id: "run-mid",
              model_id: "qwen3:4b",
              event_type: "done",
              observed_at: "2026-12-19T00:00:05Z",
              event: { schema: "localmodels.bench-event/v1", type: "done" },
            },
          ],
        },
      }),
    );

    const text = await textPromise;
    expect(text).not.toContain("id: run-mid:1");
    expect(text).toContain("id: run-mid:3");
    expect(text).toContain("id: run-mid:4");
    expect(text).toContain("id: run-mid:5");
  });

  it("sanitizes CR/LF and control characters from run_id before writing SSE id lines", () => {
    expect(sanitizeSseRunId("run-1\r\ndata: evil")).toBe("run-1data:evil");
    expect(sanitizeSseRunId("\r\n\t ")).toBe("");

    const encoded = new TextDecoder().decode(
      encodeSseEvent({
        seq: 2,
        run_id: "bad\r\nevent: fake\nid: 99",
        model_id: "qwen3:4b",
        event_type: "progress",
        observed_at: "2026-12-19T00:00:02Z",
        event: { schema: "localmodels.bench-event/v1", type: "progress" },
      }),
    );
    const lines = encoded.trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe("id: badevent:fakeid:99:2");
    expect(lines[1]).toBe("event: bench.event");
    expect(lines[2]?.startsWith("data: ")).toBe(true);

    const omittedId = new TextDecoder().decode(
      encodeSseEvent({
        seq: 3,
        run_id: "\r\n",
        model_id: "qwen3:4b",
        event_type: "progress",
        observed_at: "2026-12-19T00:00:03Z",
        event: { schema: "localmodels.bench-event/v1", type: "progress" },
      }),
    );
    expect(omittedId).not.toContain("id:");
    expect(omittedId.startsWith("event: bench.event\ndata: ")).toBe(true);
  });

  it("ignores delayed disconnect of a replaced connection without tearing down the new connection's stream", async () => {
    const first = await connect("0.81.0");
    const epoch1 = first.welcome!.connection_epoch;

    // Seed an active run on connection 1.
    await first.connection.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.local_models_bench.event",
        protocol_version: "2",
        runner_id: target.computerId,
        connection_epoch: epoch1,
        sent_at: "2026-12-19T00:00:01Z",
        model_id: "qwen3:4b",
        run_id: "run-replace",
        seq: 1,
        event_type: "start",
        event: { schema: "localmodels.bench-event/v1", type: "start" },
      }),
    );

    // Connection 2 replaces connection 1 BEFORE connection 1's close callback fires.
    const sent2: AgentToDaemonEnvelope[] = [];
    const conn2 = await first.gateway.acceptConnection(
      {
        runnerId: target.computerId,
        credentialGeneration: 0,
        tenantOwners: [
          { tenantId: target.tenantId, ownerActorId: target.ownerActorId },
        ],
      },
      {
        type: "runner.hello",
        platform: "darwin",
        protocol_version: "2",
        daemon_version: "0.81.0",
        ...currentRunnerIdentity(),
        runner_id: target.computerId,
        display_name: "Test Mac",
        connection_nonce: "nonce-bench-replace",
        sent_at: "2026-12-19T00:00:02Z",
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics(),
        workspace_grants: [],
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
        runtime_registrations: [],
        agent_runners: [],
        active_operations: [],
      },
      {
        send: async (envelope) => {
          sent2.push(envelope);
        },
        close: () => undefined,
      },
    );
    connections.push(conn2);
    const welcome2 = sent2.find(
      (f): f is RunnerWelcome => f.type === "runner.welcome",
    )!;

    // Start a fresh live run + SSE subscriber on connection 2.
    await conn2.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.local_models_bench.event",
        protocol_version: "2",
        runner_id: target.computerId,
        connection_epoch: welcome2.connection_epoch,
        sent_at: "2026-12-19T00:00:03Z",
        model_id: "qwen3:4b",
        run_id: "run-conn2",
        seq: 1,
        event_type: "start",
        event: { schema: "localmodels.bench-event/v1", type: "start" },
      }),
    );
    const stream2 = await first.gateway.streamLocalModelBenchmark({
      ...target,
      modelId: "qwen3:4b",
      keepaliveIntervalMs: 0,
    });
    const reader2 = createIncrementalStreamReader(stream2);
    await reader2.waitFor("id: run-conn2:1");

    // Delayed close of replaced connection 1 MUST NOT tear down connection 2's stream!
    first.connection.disconnect();

    await conn2.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.local_models_bench.event",
        protocol_version: "2",
        runner_id: target.computerId,
        connection_epoch: welcome2.connection_epoch,
        sent_at: "2026-12-19T00:00:04Z",
        model_id: "qwen3:4b",
        run_id: "run-conn2",
        seq: 2,
        event_type: "done",
        event: { schema: "localmodels.bench-event/v1", type: "done" },
      }),
    );

    const text2 = await reader2.readAll();
    expect(text2).toContain("id: run-conn2:1");
    expect(text2).toContain("id: run-conn2:2");
    expect(text2).not.toContain("COMPUTER_OFFLINE");
  });

  it("clears stale partial cache when Daemon restarts mid-run and reports no active or retained run", async () => {
    const first = await connect("0.81.0");
    const epoch1 = first.welcome!.connection_epoch;

    // Pre-restart Daemon emits partial events seq 1..2 without a terminal event.
    await first.connection.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.local_models_bench.event",
        protocol_version: "2",
        runner_id: target.computerId,
        connection_epoch: epoch1,
        sent_at: "2026-12-19T00:00:01Z",
        model_id: "qwen3:4b",
        run_id: "run-dead",
        seq: 1,
        event_type: "start",
        event: { schema: "localmodels.bench-event/v1", type: "start" },
      }),
    );
    await first.connection.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.local_models_bench.event",
        protocol_version: "2",
        runner_id: target.computerId,
        connection_epoch: epoch1,
        sent_at: "2026-12-19T00:00:02Z",
        model_id: "qwen3:4b",
        run_id: "run-dead",
        seq: 2,
        event_type: "progress",
        event: { schema: "localmodels.bench-event/v1", type: "progress" },
      }),
    );

    // Daemon restarts and reconnects with empty in-memory benchmark state.
    first.connection.disconnect();
    const sent2: AgentToDaemonEnvelope[] = [];
    const conn2 = await first.gateway.acceptConnection(
      {
        runnerId: target.computerId,
        credentialGeneration: 0,
        tenantOwners: [
          { tenantId: target.tenantId, ownerActorId: target.ownerActorId },
        ],
      },
      {
        type: "runner.hello",
        platform: "darwin",
        protocol_version: "2",
        daemon_version: "0.81.0",
        ...currentRunnerIdentity(),
        runner_id: target.computerId,
        display_name: "Test Mac",
        connection_nonce: "nonce-bench-restart",
        sent_at: "2026-12-19T00:00:05Z",
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics(),
        workspace_grants: [],
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
        runtime_registrations: [],
        agent_runners: [],
        active_operations: [],
      },
      {
        send: async (envelope) => {
          sent2.push(envelope);
        },
        close: () => undefined,
      },
    );
    connections.push(conn2);
    const welcome2 = sent2.find(
      (f): f is RunnerWelcome => f.type === "runner.welcome",
    )!;

    const stream = await first.gateway.streamLocalModelBenchmark({
      ...target,
      modelId: "qwen3:4b",
      afterSeq: 0,
      keepaliveIntervalMs: 0,
    });
    const textPromise = readStreamText(stream);

    await vi.waitFor(() =>
      expect(
        sent2.some(
          (f) =>
            f.type === "execute" &&
            f.kind === "local_models_bench" &&
            f.action === "status",
        ),
      ).toBe(true),
    );
    const statusCmd = sent2.find(
      (f): f is CapabilityLocalModelsBenchExecute =>
        f.type === "execute" &&
        f.kind === "local_models_bench" &&
        f.action === "status",
    )!;

    await conn2.receive(
      parseDaemonToAgentEnvelope({
        type: "executed",
        kind: "local_models_bench",
        protocol_version: "2",
        command_id: statusCmd.command_id,
        runner_id: target.computerId,
        tenant_id: target.tenantId,
        owner_actor_id: target.ownerActorId,
        connection_epoch: welcome2.connection_epoch,
        expires_at: statusCmd.expires_at,
        action: "status",
        model_id: "qwen3:4b",
        outcome: "succeeded",
        status: {
          active: false,
          model_id: "qwen3:4b",
          last_seq: 0,
          events: [],
        },
      }),
    );

    const text = await textPromise;
    expect(text).toBe("");
    expect(text).not.toContain("run-dead");
  });

  it("emits a synthetic error SSE event without id when cold hydration fails on Daemon refusal", async () => {
    const { gateway, connection, sent, welcome } = await connect("0.81.0");
    const epoch = welcome!.connection_epoch;

    const stream = await gateway.streamLocalModelBenchmark({
      ...target,
      modelId: "qwen3:4b",
      afterSeq: 0,
      keepaliveIntervalMs: 0,
    });
    const textPromise = readStreamText(stream);

    await vi.waitFor(() =>
      expect(
        sent.some(
          (f) =>
            f.type === "execute" &&
            f.kind === "local_models_bench" &&
            f.action === "status",
        ),
      ).toBe(true),
    );
    const statusCmd = sent.find(
      (f): f is CapabilityLocalModelsBenchExecute =>
        f.type === "execute" &&
        f.kind === "local_models_bench" &&
        f.action === "status",
    )!;

    await connection.receive(
      parseDaemonToAgentEnvelope({
        type: "executed",
        kind: "local_models_bench",
        protocol_version: "2",
        command_id: statusCmd.command_id,
        runner_id: target.computerId,
        tenant_id: target.tenantId,
        owner_actor_id: target.ownerActorId,
        connection_epoch: epoch,
        expires_at: statusCmd.expires_at,
        action: "status",
        model_id: "qwen3:4b",
        outcome: "refused",
        refusal: {
          code: "TOOL_NOT_INSTALLED",
          detail: "localmodels benchmark runner is unavailable",
        },
      }),
    );

    const text = await textPromise;
    expect(text).toContain("event: bench.event");
    expect(text).toContain("TOOL_NOT_INSTALLED");
    expect(text).not.toContain("\nid:");
    expect(text.startsWith("id:")).toBe(false);
  });

  it("emits a synthetic error without SSE id when gap hydration fails despite post-gap live frames", async () => {
    const first = await connect("0.81.0");
    const epoch1 = first.welcome!.connection_epoch;

    // Seed seq 1..2 on connection 1, then disconnect so seq 3 is missed.
    await first.connection.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.local_models_bench.event",
        protocol_version: "2",
        runner_id: target.computerId,
        connection_epoch: epoch1,
        sent_at: "2026-12-19T00:00:01Z",
        model_id: "qwen3:4b",
        run_id: "run-gap-fail",
        seq: 1,
        event_type: "start",
        event: { schema: "localmodels.bench-event/v1", type: "start" },
      }),
    );
    await first.connection.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.local_models_bench.event",
        protocol_version: "2",
        runner_id: target.computerId,
        connection_epoch: epoch1,
        sent_at: "2026-12-19T00:00:02Z",
        model_id: "qwen3:4b",
        run_id: "run-gap-fail",
        seq: 2,
        event_type: "progress",
        event: { schema: "localmodels.bench-event/v1", type: "progress" },
      }),
    );
    first.connection.disconnect();

    // Runner reconnects and emits post-gap seq 4 (seq 3 still missing).
    const sent2: AgentToDaemonEnvelope[] = [];
    const conn2 = await first.gateway.acceptConnection(
      {
        runnerId: target.computerId,
        credentialGeneration: 0,
        tenantOwners: [
          { tenantId: target.tenantId, ownerActorId: target.ownerActorId },
        ],
      },
      {
        type: "runner.hello",
        platform: "darwin",
        protocol_version: "2",
        daemon_version: "0.81.0",
        ...currentRunnerIdentity(),
        runner_id: target.computerId,
        display_name: "Test Mac",
        connection_nonce: "nonce-bench-gap-fail",
        sent_at: "2026-12-19T00:00:04Z",
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics(),
        workspace_grants: [],
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
        runtime_registrations: [],
        agent_runners: [],
        active_operations: [],
      },
      {
        send: async (envelope) => {
          sent2.push(envelope);
        },
        close: () => undefined,
      },
    );
    connections.push(conn2);
    const welcome2 = sent2.find(
      (f): f is RunnerWelcome => f.type === "runner.welcome",
    )!;

    await conn2.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.local_models_bench.event",
        protocol_version: "2",
        runner_id: target.computerId,
        connection_epoch: welcome2.connection_epoch,
        sent_at: "2026-12-19T00:00:04Z",
        model_id: "qwen3:4b",
        run_id: "run-gap-fail",
        seq: 4,
        event_type: "progress",
        event: { schema: "localmodels.bench-event/v1", type: "progress" },
      }),
    );

    // Client reconnects with Last-Event-ID run-gap-fail:2, and Daemon status RPC is refused.
    const stream = await first.gateway.streamLocalModelBenchmark({
      ...target,
      modelId: "qwen3:4b",
      lastEventId: "run-gap-fail:2",
      keepaliveIntervalMs: 0,
    });
    const textPromise = readStreamText(stream);

    await vi.waitFor(() =>
      expect(
        sent2.some(
          (f) =>
            f.type === "execute" &&
            f.kind === "local_models_bench" &&
            f.action === "status",
        ),
      ).toBe(true),
    );
    const statusCmd = sent2.find(
      (f): f is CapabilityLocalModelsBenchExecute =>
        f.type === "execute" &&
        f.kind === "local_models_bench" &&
        f.action === "status",
    )!;

    await conn2.receive(
      parseDaemonToAgentEnvelope({
        type: "executed",
        kind: "local_models_bench",
        protocol_version: "2",
        command_id: statusCmd.command_id,
        runner_id: target.computerId,
        tenant_id: target.tenantId,
        owner_actor_id: target.ownerActorId,
        connection_epoch: welcome2.connection_epoch,
        expires_at: statusCmd.expires_at,
        action: "status",
        model_id: "qwen3:4b",
        outcome: "refused",
        refusal: {
          code: "BENCH_TIMEOUT",
          detail: "status query timed out",
        },
      }),
    );

    // Must emit synthetic error WITHOUT SSE id and MUST NOT advance Last-Event-ID to seq 4!
    const text = await textPromise;
    expect(text).toContain("event: bench.event");
    expect(text).toContain("BENCH_TIMEOUT");
    expect(text).not.toContain("id: run-gap-fail:4");
    expect(text).not.toContain("\nid:");
    expect(text.startsWith("id:")).toBe(false);
  });

  it("rejects empty, whitespace, and non-decimal Last-Event-ID suffixes and falls back to after_seq", () => {
    expect(parseResumeCursor(7, "run-1:")).toEqual({ seq: 7 });
    expect(parseResumeCursor(7, "run-1:   ")).toEqual({ seq: 7 });
    expect(parseResumeCursor(7, "run-1:0x10")).toEqual({ seq: 7 });
    expect(parseResumeCursor(7, "run-1:01")).toEqual({ seq: 7 });
    expect(parseResumeCursor(7, "0x10")).toEqual({ seq: 7 });
    expect(parseResumeCursor(7, "run-1:42")).toEqual({
      runId: "run-1",
      seq: 42,
    });
    expect(parseResumeCursor(7, "run-1:0")).toEqual({
      runId: "run-1",
      seq: 0,
    });
    expect(parseResumeCursor(7, "12")).toEqual({ seq: 12 });
  });

  it("wires internal HTTP benchmark routes with validation and SSE headers", async () => {
    const app = new Hono();
    const startMock = vi.fn(async () => ({
      outcome: "accepted" as const,
      runId: "run-http-1",
    }));
    const cancelMock = vi.fn(async () => ({
      cancelled: true,
      runId: "run-http-1",
    }));
    const historyMock = vi.fn(
      async (): Promise<LocalModelBenchHistory> => ({
        model_id: "qwen3:4b",
        entries: [],
      }),
    );
    const streamMock = vi.fn(async () => {
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
          controller.close();
        },
      });
    });

    const handlers = createLocalComputerRouteHandlers({
      localComputerManagement: {
        removeLocalComputer: vi.fn(),
        runLocalComputerMutation: async (_id, op) => op(),
        requireLocalPlacement: vi.fn(),
        startLocalModelBenchmark: startMock,
        cancelLocalModelBenchmark: cancelMock,
        streamLocalModelBenchmark: streamMock,
        getLocalModelBenchmarkHistory: historyMock,
      },
      pathId: (c, name) => c.req.param(name) ?? "",
      readJsonBody: async (c) => c.req.json(),
    });
    registerLocalComputerModelBenchmarkRoutes(app, handlers);
    app.onError((error, c) => {
      if (error instanceof LocalComputerHttpError) {
        return c.json(
          { error: { code: error.errorCode, message: error.message } },
          error.status,
        );
      }
      throw error;
    });

    const base = `/v1/tenants/${target.tenantId}/owners/${target.ownerActorId}/local-computers/${target.computerId}/local-models/qwen3:4b/benchmark`;
    const expiresAt = new Date(Date.now() + 10_000).toISOString();

    const startRes = await app.request(base, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        request_id: "req-1",
        tests: ["throughput"],
        preset: "quick",
        expires_at: expiresAt,
      }),
    });
    expect(startRes.status).toBe(200);
    expect(await startRes.json()).toEqual({
      request_id: "req-1",
      outcome: "accepted",
      run_id: "run-http-1",
    });

    const badStartRes = await app.request(base, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        request_id: "req-2",
        tests: ["invalid"],
        preset: "quick",
        expires_at: expiresAt,
      }),
    });
    expect(badStartRes.status).toBe(400);

    const cancelRes = await app.request(`${base}/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        request_id: "req-3",
        run_id: "run-http-1",
        expires_at: expiresAt,
      }),
    });
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.json()).toEqual({
      request_id: "req-3",
      cancelled: true,
      run_id: "run-http-1",
    });

    const histRes = await app.request(`${base}/history`, { method: "GET" });
    expect(histRes.status).toBe(200);
    expect(await histRes.json()).toEqual({ model_id: "qwen3:4b", entries: [] });

    const streamRes = await app.request(`${base}/stream?after_seq=2`, {
      method: "GET",
      headers: { "last-event-id": "run-http-1:2" },
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("content-type")).toBe("text/event-stream");
    expect(streamRes.headers.get("x-accel-buffering")).toBe("no");
    expect(streamMock).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: "qwen3:4b",
        afterSeq: 2,
        lastEventId: "run-http-1:2",
      }),
    );
  });
});
