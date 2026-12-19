import { spawn } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DAEMON_RUNTIME_SETUP_SCHEMA,
  type DaemonRuntimeLoginSpawnOptions,
} from "@linger/local-installation/daemon-runtime-setup";
import { RuntimeLoginManager } from "./runtime-login.js";

vi.mock("@linger/local-installation/managed-codex", () => ({
  managedRuntimeEnvironment: async () => ({}),
}));

const clean: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of clean.splice(0).reverse()) await fn();
});

const oauthUrl =
  "https://auth.openai.com/oauth/authorize?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=fixture";
const defaultEnv = async () => ({});

it.each([
  ["not_installed", false, "not_installed"],
  ["incompatible", false, "incompatible"],
  ["error", true, "probe_error"],
  ["authentication_required", true, "daemon_missing"],
] as const)(
  "reports %s without opening native sign-in",
  async (status, installed, reason) => {
    const { inspect, input } = await codex();
    const observed = await inspect();
    const spawnDaemonLogin = vi.fn(() => null);
    const manager = new RuntimeLoginManager(
      async () => ({
        ...observed,
        installed,
        descriptor: {
          ...observed.descriptor,
          installed,
          status,
          version: "0.100.0",
          requiredVersion: "0.166.0",
        },
      }),
      "darwin",
      undefined,
      defaultEnv,
      spawnDaemonLogin,
    );
    const snapshot = await manager.start(input);
    expect(snapshot).toMatchObject({ state: "failed", reason });
    if (status === "incompatible") {
      expect(snapshot.message).toContain("0.100.0");
      expect(snapshot.message).toContain("0.166.0");
    }
    expect(spawnDaemonLogin).toHaveBeenCalledTimes(
      status === "authentication_required" ? 1 : 0,
    );
  },
);

async function codex(script = "") {
  const home = await mkdtemp(path.join(tmpdir(), "runtime-method-"));
  clean.push(() => rm(home, { recursive: true, force: true }));
  const exe = path.join(home, "codex");
  const daemonScript = path.join(home, "daemon.cjs");
  await writeFile(
    daemonScript,
    `const method = process.argv[2];
${script}
if (method === 'browser') {
  console.log(JSON.stringify({
    schema: ${JSON.stringify(DAEMON_RUNTIME_SETUP_SCHEMA)},
    event: 'status',
    status: { runtime: 'codex', phase: 'awaiting_oauth', auth_url: ${JSON.stringify(oauthUrl)}, accepts_code: false },
  }));
} else if (method === 'device') {
  console.log(JSON.stringify({
    schema: ${JSON.stringify(DAEMON_RUNTIME_SETUP_SCHEMA)},
    event: 'status',
    status: { runtime: 'codex', phase: 'awaiting_oauth', auth_url: 'https://auth.openai.com/codex/device', user_code: 'ABCD-EFGH', accepts_code: false },
  }));
} else process.exit(2);
process.stdin.on('data', (c) => { if (String(c).includes('"cancel"')) process.exit(0); });
setTimeout(() => {}, 5000);`,
  );
  const inspect = async () => ({
    runtime: "codex" as const,
    executable: exe,
    installed: true,
    ready: false,
    loginCommand: "unused",
    descriptor: {
      runtime: "codex" as const,
      executable: exe,
      argvPrefix: [],
      installed: true,
      authenticated: false,
      authMode: null,
      loginCommand: null,
    },
  });
  const spawnDaemon = (options: DaemonRuntimeLoginSpawnOptions) =>
    spawn(process.execPath, [daemonScript, options.method ?? ""], {
      env: options.env,
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  const input = {
    instance: "default",
    home,
    root: home,
    runtime: "codex" as const,
  };
  return { inspect, spawnDaemon, input };
}

it("runs browser login on Linux when explicitly asked", async () => {
  const { inspect, spawnDaemon, input } = await codex();
  const manager = new RuntimeLoginManager(
    inspect,
    "linux",
    15 * 60_000,
    defaultEnv,
    spawnDaemon,
  );
  clean.push(async () => manager.close());
  await manager.start(input, undefined, "browser");
  await expect
    .poll(async () => (await manager.status(input)).url, { timeout: 5000 })
    .toBe(oauthUrl);
  expect((await manager.status(input)).deviceCode).toBeUndefined();
}, 10000);

it("defaults to browser login on macOS when no method is specified", async () => {
  const { inspect, spawnDaemon, input } = await codex();
  const manager = new RuntimeLoginManager(
    inspect,
    "darwin",
    15 * 60_000,
    defaultEnv,
    spawnDaemon,
  );
  clean.push(async () => manager.close());
  await manager.start(input);
  await expect
    .poll(async () => (await manager.status(input)).url, { timeout: 5000 })
    .toBe(oauthUrl);
}, 10000);

it("switches a running browser login to a device code", async () => {
  const { inspect, spawnDaemon, input } = await codex();
  const manager = new RuntimeLoginManager(
    inspect,
    "darwin",
    15 * 60_000,
    defaultEnv,
    spawnDaemon,
  );
  clean.push(async () => manager.close());
  await manager.start(input, undefined, "browser");
  await expect
    .poll(async () => (await manager.status(input)).url, { timeout: 5000 })
    .toContain("/oauth/authorize");
  await manager.start(input, undefined, "device");
  await expect
    .poll(async () => (await manager.status(input)).deviceCode, {
      timeout: 5000,
    })
    .toBe("ABCD-EFGH");
  expect((await manager.status(input)).url).toBe(
    "https://auth.openai.com/codex/device",
  );
}, 10000);

it("says a login timed out after its process is stopped", async () => {
  const { inspect, spawnDaemon, input } = await codex();
  const manager = new RuntimeLoginManager(
    inspect,
    "linux",
    300,
    defaultEnv,
    spawnDaemon,
  );
  clean.push(async () => manager.close());
  await manager.start(input, undefined, "browser");
  await expect
    .poll(async () => (await manager.status(input)).reason, { timeout: 5000 })
    .toBe("timed_out");
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(await manager.status(input)).toEqual({
    state: "failed",
    reason: "timed_out",
    message: "Sign-in timed out. Retry or sign in later.",
  });
}, 10000);

it("says a login ended when its process exits without a sign-in", async () => {
  const { inspect, spawnDaemon, input } = await codex("process.exit(1);");
  const manager = new RuntimeLoginManager(
    inspect,
    "linux",
    15 * 60_000,
    defaultEnv,
    spawnDaemon,
  );
  clean.push(async () => manager.close());
  await manager.start(input, undefined, "browser");
  await expect
    .poll(async () => (await manager.status(input)).reason, { timeout: 5000 })
    .toBe("ended");
  expect((await manager.status(input)).state).toBe("failed");
}, 10000);

it("says Pi has no native sign-in", async () => {
  const { inspect, spawnDaemon, input } = await codex();
  const manager = new RuntimeLoginManager(
    async () => ({
      ...(await inspect()),
      runtime: "pi" as const,
    }),
    "darwin",
    15 * 60_000,
    defaultEnv,
    spawnDaemon,
  );
  clean.push(async () => manager.close());
  expect(await manager.start({ ...input, runtime: "pi" })).toMatchObject({
    state: "failed",
    reason: "unavailable",
  });
});
