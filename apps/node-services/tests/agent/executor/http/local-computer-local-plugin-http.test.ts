import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  createLocalComputerRouteHandlers,
  LocalComputerHttpError,
  registerLocalComputerPluginRoutes,
} from "../../../../src/agent/executor/http/local-computer-http.js";
import {
  LocalPluginError,
  LocalComputerOfflineError,
  type LocalPluginConfigureCommand,
  type LocalComputerManagement,
} from "../../../../src/agent/runner-gateway/local-computer-management.js";
import type { PluginDiagnostic } from "@linger/wire-contracts/runner-gateway/types";

const secretKey = "sk-deepseek-never-echo-in-errors";
const harnessUrl =
  "/v1/tenants/tenant-1/owners/actor-1/local-computers/computer-1/local-plugins/dsh";

const sampleDiagnostic: PluginDiagnostic = {
  id: "dsh",
  name: "DeepSeek Harness",
  source: "builtin",
  enabled: true,
  installed: true,
  status: "ready",
  version: "0.2.2",
  allowed_env: [
    {
      key: "DEEPSEEK_API_KEY",
      label: "DeepSeek API key",
      secret: true,
      required: true,
    },
  ],
  configured_env_keys: ["DEEPSEEK_API_KEY"],
  models: [
    {
      id: "dsh/deepseek-flash",
      label: "DeepSeek Harness - DeepSeek Flash",
      allowed_reasoning_effort: [],
      link: "api",
      is_default: true,
    },
  ],
};

function buildTestApp(
  configurePlugin: (
    command: LocalPluginConfigureCommand,
  ) => Promise<PluginDiagnostic>,
) {
  const handlers = createLocalComputerRouteHandlers({
    localComputerManagement: {
      configurePlugin,
    } as unknown as LocalComputerManagement,
    pathId: (context, name) => context.req.param(name) ?? "",
    readJsonBody: (context) => context.req.json(),
  });
  const app = new Hono();
  registerLocalComputerPluginRoutes(app, handlers);
  app.onError((error, context) =>
    error instanceof LocalComputerHttpError
      ? context.json(
          { code: error.errorCode, message: error.message },
          error.status,
        )
      : context.json({ code: "internal" }, 500),
  );
  return app;
}

describe("Agent Management local plugin routes", () => {
  it("only forwards standalone connector authorization with a package fingerprint", async () => {
    const fn = vi.fn(async () => sampleDiagnostic);
    const app = buildTestApp(fn);
    const send = (body: unknown) =>
      app.request(harnessUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const fingerprint = "a".repeat(64);
    const auth = { authorize_connector: "chat", fingerprint };
    expect((await send(auth)).status).toBe(200);
    expect(fn).toHaveBeenCalledWith(
      expect.objectContaining({ authorizeConnector: "chat", fingerprint }),
    );
    const disconnect = { disconnect_connector: "chat", fingerprint };
    expect((await send(disconnect)).status).toBe(200);
    expect(fn).toHaveBeenCalledWith(
      expect.objectContaining({ disconnectConnector: "chat", fingerprint }),
    );
    for (const invalid of [
      { ...auth, ...disconnect },
      { ...disconnect, enabled: true },
      { disconnect_connector: "chat" },
      { ...auth, enabled: true },
      { ...auth, env: { KEY: "bad" } },
      { authorize_connector: "chat" },
      { ...auth, authorize_connector: "bad/path" },
    ]) {
      expect((await send(invalid)).status).toBe(400);
    }
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("forwards data-only configuration and returns redacted diagnostic", async () => {
    const fn = vi.fn(async () => sampleDiagnostic);
    const res = await buildTestApp(fn).request(harnessUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        enabled: true,
        env: { DEEPSEEK_API_KEY: secretKey },
        clear_env_keys: ["DEEPSEEK_BASE_URL"],
      }),
    });
    expect(res.status).toBe(200);
    const bodyText = await res.text();
    expect(bodyText).not.toContain(secretKey);
    expect(JSON.parse(bodyText)).toEqual({
      id: "dsh",
      name: "DeepSeek Harness",
      source: "builtin",
      enabled: true,
      installed: true,
      status: "ready",
      version: "0.2.2",
      allowed_env: sampleDiagnostic.allowed_env,
      configured_env_keys: ["DEEPSEEK_API_KEY"],
      models: [
        {
          id: "dsh/deepseek-flash",
          label: "DeepSeek Harness - DeepSeek Flash",
          is_default: true,
        },
      ],
    });
    expect(fn).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "tenant-1",
        ownerActorId: "actor-1",
        computerId: "computer-1",
        pluginId: "dsh",
        enabled: true,
        envEntries: [{ key: "DEEPSEEK_API_KEY", value: secretKey }],
        clearEnvKeys: ["DEEPSEEK_BASE_URL"],
      }),
    );
  });

  it("refuses executable command/args fields without echoing secret values", async () => {
    const fn = vi.fn(async () => sampleDiagnostic);
    const res = await buildTestApp(fn).request(harnessUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        command: "/bin/sh",
        args: ["-c", "id"],
        env: { DEEPSEEK_API_KEY: secretKey },
      }),
    });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).not.toContain(secretKey);
    expect(JSON.parse(text)).toMatchObject({
      code: "LOCAL_PLUGIN_INVALID_CONFIG",
    });
    expect(fn).not.toHaveBeenCalled();
  });

  it("maps offline Computer and authentication refusal to structured HTTP codes", async () => {
    const offlineApp = buildTestApp(async () => {
      throw new LocalComputerOfflineError();
    });
    const offlineRes = await offlineApp.request(harnessUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(offlineRes.status).toBe(503);
    expect(await offlineRes.json()).toMatchObject({
      code: "LOCAL_COMPUTER_OFFLINE",
    });

    const authApp = buildTestApp(async () => {
      throw new LocalPluginError(
        "LOCAL_PLUGIN_AUTH_FAILED",
        "DeepSeek Harness rejected the configured credentials.",
        false,
      );
    });
    const authRes = await authApp.request(harnessUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ env: { DEEPSEEK_API_KEY: secretKey } }),
    });
    expect(authRes.status).toBe(502);
    expect(await authRes.json()).toMatchObject({
      code: "LOCAL_PLUGIN_AUTH_FAILED",
    });
  });
});
