import type {
  AgentToDaemonEnvelope,
  CapabilityModelSource,
} from "@linger/wire-contracts/runner-gateway/types";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LocalComputerCapabilityError } from "../../../src/agent/runner-gateway/local-computer-management.js";
import { type RunnerGatewayConnection } from "../../../src/agent/runner-gateway/runner-gateway.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../test-support/runner-capabilities.js";

const connections: RunnerGatewayConnection[] = [];
afterEach(() => {
  for (const connection of connections.splice(0)) connection.disconnect();
});

const connect = async (
  daemonVersion: string,
  gateway = createTestRunnerGateway({ heartbeatIntervalMs: 60_000 }),
) => {
  const sent: AgentToDaemonEnvelope[] = [];
  const connection = await gateway.acceptConnection(
    {
      runnerId: "computer-local",
      credentialGeneration: 0,
      tenantOwners: [{ tenantId: "tenant-1", ownerActorId: "actor-1" }],
    },
    {
      type: "runner.hello",
      platform: "darwin",
      protocol_version: "2",
      daemon_version: daemonVersion,
      ...currentRunnerIdentity(),
      capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      runner_id: "computer-local",
      display_name: "Alice's Mac",
      connection_nonce: "nonce-1",
      sent_at: new Date().toISOString(),
      runtimes: ["codex"],
      runtime_diagnostics: runtimeDiagnostics(),
      workspace_grants: [],
      agent_runners: [],
      active_operations: [],
    },
    {
      send: vi.fn(async (envelope: AgentToDaemonEnvelope) => {
        sent.push(envelope);
      }),
      close: vi.fn(),
    },
  );
  connections.push(connection);
  return { gateway, connection, sent };
};

const isModelSourceCommand = (
  frame: AgentToDaemonEnvelope,
): frame is CapabilityModelSource =>
  frame.type === "execute" && frame.kind === "model_source";

const target = {
  computerId: "computer-local",
  tenantId: "tenant-1",
  ownerActorId: "actor-1",
} as const;

describe("Runner Gateway model source", () => {
  it.each(["dev", "0.54.0"])(
    "sends the command to Computer %s",
    async (version) => {
      const { gateway, connection, sent } = await connect(version);
      const reading = gateway.modelSource({ ...target, action: "status" });
      await vi.waitFor(() =>
        expect(sent.some(isModelSourceCommand)).toBe(true),
      );
      const request = sent.find(isModelSourceCommand);
      if (!request) throw new Error("Missing model source command");
      await connection.receive({
        type: "executed",
        kind: "model_source",
        outcome: "succeeded",
        protocol_version: request.protocol_version,
        command_id: request.command_id,
        runner_id: request.runner_id,
        tenant_id: request.tenant_id,
        owner_actor_id: request.owner_actor_id,
        connection_epoch: request.connection_epoch,
        expires_at: request.expires_at,
        action: "status",
      });
      await expect(reading).resolves.toEqual({});
    },
  );

  // An older Computer closes the connection on a command it cannot decode.
  it("refuses an older Computer before sending", async () => {
    const { gateway, sent } = await connect("0.53.0");
    await expect(
      gateway.modelSource({ ...target, action: "status" }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    expect(sent.some(isModelSourceCommand)).toBe(false);
  });

  // A Computer before 0.56.0 closes the connection on a BYOK path, endpoint
  // or protocol, so it gets only commands without a BYOK input.
  it("refuses a BYOK input to a Computer that predates BYOK paths", async () => {
    const { gateway, sent } = await connect("0.55.0");
    await expect(
      gateway.modelSource({
        ...target,
        action: "models",
        byok: {
          base_url: "https://open.bigmodel.cn",
          path: "/api/paas/v4",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
        },
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    expect(sent.some(isModelSourceCommand)).toBe(false);
  });

  it.each([false, true])(
    "negotiates image input %s and refuses it after a downgrade",
    async (vision) => {
      const { gateway, connection, sent } = await connect("0.81.0");
      const welcome = sent.find((frame) => frame.type === "runner.welcome");
      expect(welcome?.service_features).toContain("model_vision");
      const command = {
        ...target,
        action: "apply",
        mode: "byok",
        byok: {
          base_url: "https://api.example.com",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
          model_id: "demo",
          supports_vision: vision,
        },
      } as const;
      const pending = gateway.modelSource(command);
      await vi.waitFor(() =>
        expect(sent.some(isModelSourceCommand)).toBe(true),
      );
      const request = sent.find(isModelSourceCommand)!;
      expect(request.byok?.supports_vision).toBe(vision);
      const status = {
        mode: "byok",
        runtime: "pi",
        runtime_model: "localmodels-byok/demo",
        byok: { configured: true, key_saved: true, supports_vision: vision },
      } as const;
      await connection.receive({
        type: "executed",
        kind: "model_source",
        outcome: "succeeded",
        protocol_version: request.protocol_version,
        command_id: request.command_id,
        runner_id: request.runner_id,
        tenant_id: request.tenant_id,
        owner_actor_id: request.owner_actor_id,
        connection_epoch: request.connection_epoch,
        expires_at: request.expires_at,
        action: "apply",
        status,
      });
      await expect(pending).resolves.toEqual({ status });
      connection.disconnect();
      const legacy = await connect("0.80.0", gateway);
      const downgraded = legacy.sent.find(
        (frame) => frame.type === "runner.welcome",
      );
      expect(downgraded?.service_features).toContain("byok_concurrency");
      expect(downgraded?.service_features).not.toContain("model_vision");
      await expect(gateway.modelSource(command)).rejects.toBeInstanceOf(
        LocalComputerCapabilityError,
      );
      expect(legacy.sent.some(isModelSourceCommand)).toBe(false);
      const reading = gateway.modelSource({ ...target, action: "status" });
      await vi.waitFor(() =>
        expect(legacy.sent.some(isModelSourceCommand)).toBe(true),
      );
      const query = legacy.sent.find(isModelSourceCommand)!;
      await legacy.connection.receive({
        type: "executed",
        kind: "model_source",
        outcome: "succeeded",
        action: "status",
        protocol_version: query.protocol_version,
        command_id: query.command_id,
        runner_id: query.runner_id,
        tenant_id: query.tenant_id,
        owner_actor_id: query.owner_actor_id,
        connection_epoch: query.connection_epoch,
        expires_at: query.expires_at,
        status: {
          ...status,
          byok: {
            ...status.byok,
            config_revision: "rev-unnegotiated",
          },
        },
      });
      await expect(reading).resolves.toEqual({
        status: { ...status, byok: { configured: true, key_saved: true } },
      });

      const revOnlyReading = gateway.modelSource({
        ...target,
        action: "status",
      });
      await vi.waitFor(() =>
        expect(legacy.sent.filter(isModelSourceCommand)).toHaveLength(2),
      );
      const revOnlyQuery = legacy.sent.filter(isModelSourceCommand)[1]!;
      await legacy.connection.receive({
        type: "executed",
        kind: "model_source",
        outcome: "succeeded",
        action: "status",
        protocol_version: revOnlyQuery.protocol_version,
        command_id: revOnlyQuery.command_id,
        runner_id: revOnlyQuery.runner_id,
        tenant_id: revOnlyQuery.tenant_id,
        owner_actor_id: revOnlyQuery.owner_actor_id,
        connection_epoch: revOnlyQuery.connection_epoch,
        expires_at: revOnlyQuery.expires_at,
        status: {
          ...status,
          byok: {
            configured: true,
            key_saved: true,
            config_revision: "rev-only-without-boolean",
          },
        },
      });
      await expect(revOnlyReading).resolves.toEqual({
        status: { ...status, byok: { configured: true, key_saved: true } },
      });
    },
  );

  it("advertises byok_concurrency in runner.welcome and gates byok.concurrency at 0.77.0", async () => {
    const legacy = await connect("0.76.0");
    const legacyWelcome = legacy.sent.find(
      (frame) => frame.type === "runner.welcome",
    );
    expect(
      legacyWelcome && "service_features" in legacyWelcome
        ? legacyWelcome.service_features
        : [],
    ).toContain("byok_concurrency");

    await expect(
      legacy.gateway.modelSource({
        ...target,
        action: "apply",
        mode: "byok",
        runtime: "pi",
        byok: {
          base_url: "http://127.0.0.1:8080",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
          model_id: "demo",
          concurrency: 4,
        },
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    expect(legacy.sent.some(isModelSourceCommand)).toBe(false);

    for (const version of ["0.77.0", "dev"]) {
      const current = await connect(version);
      const pending = current.gateway.modelSource({
        ...target,
        action: "apply",
        mode: "byok",
        runtime: "pi",
        byok: {
          base_url: "http://127.0.0.1:8080",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
          model_id: "demo",
          concurrency: 4,
        },
      });
      await vi.waitFor(() =>
        expect(current.sent.some(isModelSourceCommand)).toBe(true),
      );
      const request = current.sent.find(isModelSourceCommand);
      if (!request) throw new Error("Missing model source command");
      expect(request.byok?.concurrency).toBe(4);
      await current.connection.receive({
        type: "executed",
        kind: "model_source",
        outcome: "succeeded",
        protocol_version: request.protocol_version,
        command_id: request.command_id,
        runner_id: request.runner_id,
        tenant_id: request.tenant_id,
        owner_actor_id: request.owner_actor_id,
        connection_epoch: request.connection_epoch,
        expires_at: request.expires_at,
        action: "apply",
      });
      await expect(pending).resolves.toEqual({});
    }
  });

  it("advertises antigravity_model_source in runner.welcome and gates runtime antigravity at 0.79.0", async () => {
    const legacy = await connect("0.78.0");
    const legacyWelcome = legacy.sent.find(
      (frame) => frame.type === "runner.welcome",
    );
    expect(
      legacyWelcome && "service_features" in legacyWelcome
        ? legacyWelcome.service_features
        : [],
    ).toContain("antigravity_model_source");

    await expect(
      legacy.gateway.modelSource({
        ...target,
        action: "apply",
        mode: "subscription",
        runtime: "antigravity",
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    expect(legacy.sent.some(isModelSourceCommand)).toBe(false);

    for (const version of ["0.79.0", "dev"]) {
      const current = await connect(version);
      const pending = current.gateway.modelSource({
        ...target,
        action: "apply",
        mode: "subscription",
        runtime: "antigravity",
      });
      await vi.waitFor(() =>
        expect(current.sent.some(isModelSourceCommand)).toBe(true),
      );
      const request = current.sent.find(isModelSourceCommand);
      if (!request) throw new Error("Missing model source command");
      expect(request.runtime).toBe("antigravity");
      await current.connection.receive({
        type: "executed",
        kind: "model_source",
        outcome: "succeeded",
        protocol_version: request.protocol_version,
        command_id: request.command_id,
        runner_id: request.runner_id,
        tenant_id: request.tenant_id,
        owner_actor_id: request.owner_actor_id,
        connection_epoch: request.connection_epoch,
        expires_at: request.expires_at,
        action: "apply",
        status: {
          mode: "subscription",
          runtime: "antigravity",
          runtime_model: "",
          byok: { configured: false, key_saved: false },
        },
      });
      await expect(pending).resolves.toMatchObject({
        status: { mode: "subscription", runtime: "antigravity" },
      });
    }
  });

  it("gates capability_only and expected_config_revision on model_vision and forwards them cleanly", async () => {
    const legacy = await connect("0.79.0");
    await expect(
      legacy.gateway.modelSource({
        ...target,
        action: "apply",
        mode: "byok",
        runtime: "pi",
        capabilityOnly: true,
        expectedConfigRevision: "rev-alpha",
        byok: {
          base_url: "https://api.example.com",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
          model_id: "demo",
          reuse_saved_key: true,
        },
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    expect(legacy.sent.some(isModelSourceCommand)).toBe(false);

    const current = await connect("dev");
    const pending = current.gateway.modelSource({
      ...target,
      action: "apply",
      mode: "byok",
      runtime: "pi",
      capabilityOnly: true,
      expectedConfigRevision: "rev-alpha",
      byok: {
        base_url: "https://api.example.com",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
        model_id: "demo",
        reuse_saved_key: true,
        supports_vision: true,
      },
    });
    await vi.waitFor(() =>
      expect(current.sent.some(isModelSourceCommand)).toBe(true),
    );
    const request = current.sent.find(isModelSourceCommand);
    if (!request) throw new Error("Missing model source command");
    expect(request.capability_only).toBe(true);
    expect(request.expected_config_revision).toBe("rev-alpha");
    await current.connection.receive({
      type: "executed",
      kind: "model_source",
      outcome: "succeeded",
      protocol_version: request.protocol_version,
      command_id: request.command_id,
      runner_id: request.runner_id,
      tenant_id: request.tenant_id,
      owner_actor_id: request.owner_actor_id,
      connection_epoch: request.connection_epoch,
      expires_at: request.expires_at,
      action: "apply",
      status: {
        mode: "byok",
        runtime: "pi",
        runtime_model: "localmodels-byok/demo",
        byok: {
          configured: true,
          key_saved: true,
          supports_vision: true,
          config_revision: "rev-alpha",
        },
      },
    });
    await expect(pending).resolves.toMatchObject({
      status: {
        mode: "byok",
        byok: { config_revision: "rev-alpha", supports_vision: true },
      },
    });
  });
});
