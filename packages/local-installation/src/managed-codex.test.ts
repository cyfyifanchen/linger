import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as kit from "./localmodels-tool.js";
import { afterEach, expect, it, vi } from "vitest";
import {
  checkRuntimeModel,
  configureManagedCodex,
  managedRuntimeEnvironment,
  readManagedModel,
} from "./managed-codex.js";
const home = path.resolve("/owned");
const instance = path.join(home, "instances", "default");
const tempRoots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});
it("uses the daemon Responses check and only publishes a verified Codex profile on save", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "managed-codex-check-"));
  tempRoots.push(dir);
  const root = path.join(dir, "instances", "default");
  const model = {
    baseUrl: "https://gateway.example/v1",
    model: "owner-model",
    apiKey: "private-key",
  };
  const check = vi.fn(async () => ({
    ok: true as const,
    protocol: "openai-responses" as const,
    modelId: model.model,
    url: model.baseUrl,
    contextWindow: 32768,
  }));
  const signal = new AbortController().signal;
  await checkRuntimeModel(model, signal, { home: dir, check });
  expect(await readManagedModel(root)).toBeUndefined();
  await configureManagedCodex(root, model, signal, { check });
  expect(check).toHaveBeenCalledWith(
    dir,
    expect.objectContaining({ endpoint: "/responses", modelId: model.model }),
    signal,
  );
  expect(await readManagedModel(root)).toEqual({
    baseUrl: model.baseUrl,
    model: model.model,
    keySaved: true,
  });
});
it("redacts verification failures", async () => {
  await expect(
    configureManagedCodex(
      instance,
      {
        baseUrl: "https://gateway.example/v1",
        model: "owner-model",
        apiKey: "private-key",
      },
      new AbortController().signal,
      {
        check: async () => {
          throw new Error("private-key");
        },
      },
    ),
  ).rejects.toThrow("Runtime model configuration failed");
});

it("reads only verified legacy display metadata without a runtime or Kit", async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), "managed-codex-metadata-"));
  tempRoots.push(scratch);
  const root = path.join(scratch, "instances", "default");
  const dir = path.join(scratch, "runtime", "harness", "runtime", "codex");
  await mkdir(dir, { recursive: true });
  const metadata = {
    baseUrl: "https://gateway.example/v1",
    model: "owner-model",
    keySaved: true,
  };
  const raw = JSON.stringify(metadata);
  const model = path.join(dir, "model.json");
  await writeFile(model, raw, { mode: 0o600 });
  expect(await readManagedModel(root)).toBeUndefined();
  await writeFile(
    path.join(dir, "localmodels-auth.json"),
    JSON.stringify({
      schema: "localmodels.runtime-auth-owned/v1",
      files: { "model.json": createHash("sha256").update(raw).digest("hex") },
    }),
    { mode: 0o600 },
  );
  expect(await readManagedModel(root)).toEqual(metadata);
  await writeFile(model, "{}");
  expect(await readManagedModel(root)).toBeUndefined();
});

it("managedRuntimeEnvironment prefers daemon runtime probe plus saved model-source env dirs without spawning localmodels", async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), "managed-codex-daemon-"));
  tempRoots.push(scratch);
  const instanceRoot = path.join(scratch, "instances", "default");
  const stateDir = path.join(scratch, "runtime", "localmodels", "state");
  const codexHome = path.join(scratch, "profiles", "codex");
  const claudeDir = path.join(scratch, "profiles", "claude");
  const managedCodex = path.join(
    scratch,
    "runtime",
    "harness",
    "bin",
    process.platform === "win32" ? "codex.exe" : "codex",
  );
  await mkdir(instanceRoot, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(path.dirname(managedCodex), { recursive: true });
  await writeFile(managedCodex, "stub");
  await writeFile(
    path.join(instanceRoot, "setup-choice.json"),
    JSON.stringify({ choice: "codex" }),
    { mode: 0o600 },
  );
  await writeFile(
    path.join(stateDir, "model-source.json"),
    JSON.stringify({
      schema: "localmodels.model-source/v1",
      mode: "subscription",
      runtime: "codex",
      runtime_model: "",
      model_label: null,
      gateway_url: null,
      environment: {
        CODEX_HOME: codexHome,
        CLAUDE_CONFIG_DIR: claudeDir,
      },
    }),
    { mode: 0o600 },
  );

  const localmodels = vi.spyOn(kit, "runLocalmodels");
  const probeRuntimes = vi.fn(async () => [
    {
      type: "codex" as const,
      status: "ready" as const,
      installed: true,
      authenticated: true,
      version: "0.171.0",
      executable: managedCodex,
    },
  ]);

  const env = await managedRuntimeEnvironment(scratch, instanceRoot, {
    probeRuntimes,
  });

  expect(env).toEqual({
    CODEX_HOME: codexHome,
    LINGER_CODEX_PATH: managedCodex,
  });
  expect(probeRuntimes).toHaveBeenCalledWith(
    expect.objectContaining({
      runtimes: ["codex"],
      configuredPaths: { codex: managedCodex },
      includeBundled: true,
    }),
  );
  expect(localmodels).not.toHaveBeenCalled();

  // Retired Bifrost homes under tools/{byok-home,gateway-home} must not leak
  // into CODEX_HOME / CLAUDE_CONFIG_DIR on upgrade.
  const retiredToolsCodexHome = path.join(
    scratch,
    "runtime",
    "localmodels",
    "tools",
    "byok-home",
    ".codex",
  );
  await writeFile(
    path.join(stateDir, "model-source.json"),
    JSON.stringify({
      schema: "localmodels.model-source/v1",
      mode: "byok",
      runtime: "codex",
      runtime_model: "localmodels/localmodels-byok",
      model_label: null,
      gateway_url: null,
      environment: {
        CODEX_HOME: retiredToolsCodexHome,
      },
    }),
    { mode: 0o600 },
  );
  const envAfterLegacy = await managedRuntimeEnvironment(
    scratch,
    instanceRoot,
    { probeRuntimes },
  );
  expect(envAfterLegacy).toEqual({
    LINGER_CODEX_PATH: managedCodex,
  });
});

it("managedRuntimeEnvironment does not call the Kit when daemon probe is unavailable", async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), "managed-codex-fallback-"));
  tempRoots.push(scratch);
  const instanceRoot = path.join(scratch, "instances", "default");
  await mkdir(instanceRoot, { recursive: true });
  await writeFile(
    path.join(instanceRoot, "setup-choice.json"),
    JSON.stringify({ choice: "codex" }),
    { mode: 0o600 },
  );

  const localmodels = vi.spyOn(kit, "runLocalmodels");

  const env = await managedRuntimeEnvironment(scratch, instanceRoot, {
    probeRuntimes: async () => null,
  });
  expect(env).toEqual({});
  expect(localmodels).not.toHaveBeenCalled();
});

it("managedRuntimeEnvironment does not call the Kit when daemon probe returns status error or omits runtime", async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), "managed-codex-err-"));
  tempRoots.push(scratch);
  const instanceRoot = path.join(scratch, "instances", "default");
  await mkdir(instanceRoot, { recursive: true });
  await writeFile(
    path.join(instanceRoot, "setup-choice.json"),
    JSON.stringify({ choice: "codex" }),
    { mode: 0o600 },
  );

  const localmodels = vi.spyOn(kit, "runLocalmodels");

  const envOnError = await managedRuntimeEnvironment(scratch, instanceRoot, {
    probeRuntimes: async () => [
      {
        type: "codex" as const,
        status: "error" as const,
        installed: false,
        authenticated: false,
      },
    ],
  });
  expect(envOnError).toEqual({});

  const envOnMissing = await managedRuntimeEnvironment(scratch, instanceRoot, {
    probeRuntimes: async () => [],
  });
  expect(envOnMissing).toEqual({});
  expect(localmodels).not.toHaveBeenCalled();
});
