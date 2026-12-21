import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import http from "node:http";
import type net from "node:net";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { inflateRawSync } from "node:zlib";

import {
  DEFAULT_COMPANION_CAPABILITIES,
  DesktopActuatorLeaseManager,
  FakeModelAdapter,
  SOCKET_OWNER_METADATA_FILE,
  SkydiveControlClient,
  SkydiveEngine,
  SkydiveModelError,
  closeAllCodexAppServers,
  createInMemoryCompanionTransportPair,
  createSkydiveSettingsState,
} from "@open-skydive/core";
import { describe, expect, it, vi } from "vitest";

import { ComputerDaemonModule, type DaemonChild } from "./computer-daemon.js";
import { CredentialStore } from "./computer-credential.js";
import { ConfigStore, skydiveCodexRuntime } from "./config.js";
import { collectDiagnostics, excludedFromDiagnostics } from "./diagnostics.js";
import { EnrollmentModule } from "./enrollment.js";
import { EventBus } from "./modules.js";
import {
  LINGER_PROTECTED_MAC_BUNDLE_IDS,
  SkydiveModule,
  companionSupportsFdToken,
  resolveSkydiveExecutablePath,
} from "./skydive.js";
import {
  SKYDIVE_SECRETS_FILENAME,
  SkydiveModelBridge,
  SkydiveSecretStore,
  discoverLocalModelsState,
  fetchLocalTeamHubVoiceKeys,
  resolveLingerByokAdapterConfig,
  type SafeStorageCipher,
} from "./skydive-model-bridge.js";
import { stubModule, tempDirectory, testHost } from "./test-support.js";

function createFakeCipher(available = true): SafeStorageCipher {
  const prefix = Buffer.from("ENC:", "utf8");
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain) =>
      Buffer.concat([prefix, Buffer.from(plain, "utf8")]),
    decryptString: (encrypted) => {
      if (!encrypted.subarray(0, prefix.length).equals(prefix)) {
        throw new Error("Invalid ciphertext");
      }
      return encrypted.subarray(prefix.length).toString("utf8");
    },
  };
}

class FakeChildProcess extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly stderr = new EventEmitter();
  readonly killSignals: Array<NodeJS.Signals | number | undefined> = [];
  readonly #ignoreSigterm: boolean;

  constructor(options: { readonly ignoreSigterm?: boolean } = {}) {
    super();
    this.#ignoreSigterm = options.ignoreSigterm ?? false;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killSignals.push(signal);
    if (signal === "SIGTERM" && this.#ignoreSigterm) {
      return true;
    }
    this.killed = true;
    this.signalCode = typeof signal === "string" ? signal : "SIGTERM";
    this.exitCode = null;
    queueMicrotask(() => {
      this.emit("exit", null, this.signalCode);
    });
    return true;
  }

  terminateCleanly(): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = 0;
    this.emit("exit", 0, null);
  }
}

describe("SkydiveModelBridge & SkydiveSecretStore", () => {
  it("encrypts secrets at rest with mode 0600 and excludes them from diagnostics", () => {
    const dir = tempDirectory();
    const secretFile = path.join(dir, SKYDIVE_SECRETS_FILENAME);
    const store = new SkydiveSecretStore(secretFile, createFakeCipher());

    store.setSecret("openai", "sk-secret-value-123");
    expect(store.getSecret("openai")).toBe("sk-secret-value-123");
    expect(store.hasSecret("openai")).toBe(true);
    expect(store.listConfiguredProviders()).toEqual(["openai"]);

    const reloaded = new SkydiveSecretStore(secretFile, createFakeCipher());
    expect(reloaded.getSecret("openai")).toBe("sk-secret-value-123");
    if (process.platform !== "win32") {
      expect(statSync(secretFile).mode & 0o777).toBe(0o600);
    }
    expect(excludedFromDiagnostics(secretFile)).toBe(true);
    expect(
      excludedFromDiagnostics("/tmp/linger-skydive-abc/control.token"),
    ).toBe(true);
    expect(excludedFromDiagnostics("/tmp/custom-auth.token")).toBe(true);
  });

  it("fails closed when OS encryption is unavailable", () => {
    const dir = tempDirectory();
    const secretFile = path.join(dir, SKYDIVE_SECRETS_FILENAME);
    const store = new SkydiveSecretStore(secretFile, createFakeCipher(false));
    expect(() => store.setSecret("openai", "sk-nope")).toThrow(
      SkydiveModelError,
    );
    expect(existsSync(secretFile)).toBe(false);
  });

  it("discovers localmodels endpoints read-only and ignores symlinks or corrupt JSON", () => {
    const home = tempDirectory();
    const stateDir = path.join(home, "runtime", "localmodels", "state");
    mkdirSync(stateDir, { recursive: true });

    writeFileSync(
      path.join(stateDir, "model-source.json"),
      JSON.stringify({
        schema: "localmodels.model-source/v1",
        mode: "local",
        runtime: "pi",
        runtime_model: "localmodels-library/qwen-vl",
      }),
    );
    writeFileSync(
      path.join(stateDir, "runtime-index.json"),
      JSON.stringify({
        schema: "localmodels.runtime-index/v1",
        models: [
          {
            id: "qwen-vl:Q4_K_M",
            state: "loaded",
            base_url: "http://127.0.0.1:18080/v1",
            supports_vision: true,
          },
        ],
      }),
    );
    writeFileSync(path.join(stateDir, "byok.json"), "{not-valid-json");

    const discovered = discoverLocalModelsState(home);
    expect(discovered.activeMode).toBe("local");
    expect(discovered.activeModel).toBe("localmodels-library/qwen-vl");
    expect(discovered.localEndpoint).toEqual({
      modelId: "qwen-vl:Q4_K_M",
      baseUrl: "http://127.0.0.1:18080/v1",
      supportsVision: true,
    });
    expect(discovered.byokEndpoint).toBeUndefined();

    // Symlinked state files are rejected fail-closed.
    if (process.platform !== "win32") {
      const outside = path.join(tempDirectory(), "outside.json");
      writeFileSync(
        outside,
        JSON.stringify({ base_url: "http://127.0.0.1:9999/v1" }),
      );
      symlinkSync(outside, path.join(stateDir, "byok-sym.json"));
      const emptyHome = tempDirectory();
      const symState = path.join(emptyHome, "runtime", "localmodels", "state");
      mkdirSync(symState, { recursive: true });
      symlinkSync(outside, path.join(symState, "byok.json"));
      expect(discoverLocalModelsState(emptyHome).byokEndpoint).toBeUndefined();
    }
  });

  it.skipIf(process.platform === "win32")(
    "uses the selected Codex CLI with the default or explicit model and low effort",
    async () => {
      const dir = tempDirectory();
      const binary = path.join(dir, "codex");
      const requests = path.join(dir, "requests.jsonl");
      writeFileSync(
        binary,
        String.raw`#!${process.execPath}
if (process.env.CODEX_HOME !== ${JSON.stringify(dir)}) process.exit(2);
if (process.argv.includes("features")) console.log("shell_tool");
else if (process.argv.includes("mcp")) console.log("[]");
else {
  const send = msg => console.log(JSON.stringify(msg));
  require("node:readline").createInterface({input: process.stdin}).on("line", line => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    if (method === "thread/start" || method === "turn/start") {
      const { model, effort } = params;
      require("node:fs").appendFileSync(${JSON.stringify(requests)}, JSON.stringify({ method, model, effort }) + "\n");
    }
    send({ id, result: { data: [], model: params?.model, thread: { id: "t" }, turn: { id: "r" } } });
    if (method === "turn/start") {
      const turn = { threadId: "t", turnId: "r" };
      const item = { id: "m", type: "agentMessage", phase: "final_answer" };
      const text = 'done "ok"\n';
      send({ method: "item/started", params: { ...turn, item } });
      send({ method: "item/agentMessage/delta", params: { ...turn, itemId: item.id, delta: text } });
      send({ method: "item/completed", params: { ...turn, item: { ...item, text } } });
      send({ method: "turn/completed", params: { ...turn, turn: { id: "r", status: "completed" } } });
    }
  });
}
`,
        { mode: 0o700 },
      );
      const bridge = new SkydiveModelBridge({
        secretStore: new SkydiveSecretStore(
          path.join(dir, SKYDIVE_SECRETS_FILENAME),
          createFakeCipher(),
        ),
        codexRuntime: () =>
          skydiveCodexRuntime(
            {
              runtimeEnvironment: {
                LINGER_CODEX_PATH: binary,
                CODEX_HOME: dir,
              },
            },
            {},
          ),
      });
      const discovery = vi.spyOn(bridge, "discoverLocalState");
      try {
        for (const modelName of ["fake-v1", "gpt-6.3-astra", "custom-model"]) {
          const settings = createSkydiveSettingsState({
            provider: "codex-cli",
            modelName,
          });
          const config = bridge.resolveAdapterConfig(settings);
          expect(config.binaryPath).toBe(binary);
          expect(config.codexEnv?.().CODEX_HOME).toBe(dir);
          const adapter = bridge.createAdapter(settings);
          const stream = adapter.planStream(
            {
              turnId: "check",
              userText: "check",
              mode: "dry-run",
              coordinateSpace: "pixels",
            },
            new AbortController().signal,
          );
          let output = "";
          for await (const delta of stream) output += delta;
          expect(output.trim()).toBe('done "ok"');
        }
        expect(discovery).not.toHaveBeenCalled();
        expect(
          readFileSync(requests, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as unknown),
        ).toEqual([
          { method: "thread/start" },
          { method: "turn/start", effort: "low" },
          { method: "thread/start", model: "gpt-6.3-astra" },
          { method: "turn/start", effort: "low" },
          { method: "thread/start", model: "custom-model" },
          { method: "turn/start", effort: "low" },
        ]);
      } finally {
        closeAllCodexAppServers();
      }
    },
  );

  it("works in both local and remote-Server modes and enforces MODEL_VISION_UNSUPPORTED", async () => {
    const dir = tempDirectory();
    const secretStore = new SkydiveSecretStore(
      path.join(dir, SKYDIVE_SECRETS_FILENAME),
      createFakeCipher(),
    );
    secretStore.setSecret("openai", "sk-remote-key");

    // Remote mode (home undefined).
    const remoteBridge = new SkydiveModelBridge({
      secretStore,
      home: () => undefined,
    });
    const remoteAdapter = remoteBridge.createAdapter(
      createSkydiveSettingsState({
        provider: "openai",
        modelName: "gpt-4.1",
        supportsVision: true,
      }),
    );
    expect(remoteAdapter.supportsVision).toBe(true);

    // Non-vision endpoint fails with MODEL_VISION_UNSUPPORTED on vision turn.
    const textOnlyAdapter = remoteBridge.createAdapter(
      createSkydiveSettingsState({
        provider: "codex-cli",
        supportsVision: false,
      }),
    );
    const iter = textOnlyAdapter.planStream({
      turnId: "t1",
      userText: "click button",
      mode: "dry-run",
      coordinateSpace: "norm1000",
      requiresVision: true,
    });
    await expect(iter[Symbol.asyncIterator]().next()).rejects.toMatchObject({
      code: "MODEL_VISION_UNSUPPORTED",
    });
  });

  it("enforces MODEL_VISION_UNSUPPORTED when discovered local model is text-only", async () => {
    const home = tempDirectory();
    const stateDir = path.join(home, "runtime", "localmodels", "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "runtime-index.json"),
      JSON.stringify({
        schema: "localmodels.runtime-index/v1",
        models: [
          {
            id: "qwen3-8b:Q4_K_M",
            state: "loaded",
            base_url: "http://127.0.0.1:18081/v1",
            supports_vision: false,
          },
        ],
      }),
    );

    const dir = tempDirectory();
    const secretStore = new SkydiveSecretStore(
      path.join(dir, SKYDIVE_SECRETS_FILENAME),
      createFakeCipher(),
    );
    const bridge = new SkydiveModelBridge({
      secretStore,
      home: () => home,
    });
    const adapter = bridge.createAdapter(
      createSkydiveSettingsState({
        provider: "openai-compatible",
        supportsVision: true,
      }),
    );

    expect(adapter.supportsVision).toBe(false);
    const iter = adapter.planStream({
      turnId: "t-local-text-only",
      userText: "click button",
      mode: "dry-run",
      coordinateSpace: "norm1000",
      requiresVision: true,
    });
    await expect(iter[Symbol.asyncIterator]().next()).rejects.toMatchObject({
      code: "MODEL_VISION_UNSUPPORTED",
    });

    // Vice versa: discovered vision local model stays vision-capable even if settings default is false.
    writeFileSync(
      path.join(stateDir, "runtime-index.json"),
      JSON.stringify({
        schema: "localmodels.runtime-index/v1",
        models: [
          {
            id: "qwen2.5-vl:Q4_K_M",
            state: "loaded",
            base_url: "http://127.0.0.1:18081/v1",
            pi_spec: { vision: true },
          },
        ],
      }),
    );
    const visionAdapter = bridge.createAdapter(
      createSkydiveSettingsState({
        provider: "openai-compatible",
        supportsVision: false,
      }),
    );
    expect(visionAdapter.supportsVision).toBe(true);
  });

  it("parses real Linger runtime-index pi_spec.vision and byok.json model_id + path", () => {
    const home = tempDirectory();
    const stateDir = path.join(home, "runtime", "localmodels", "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "runtime-index.json"),
      JSON.stringify({
        schema: "localmodels.runtime-index/v1",
        models: [
          {
            id: "qwen2.5-vl:Q4_K_M",
            state: "loaded",
            base_url: "http://127.0.0.1:18082/v1",
            pi_spec: {
              vision: true,
              pi_model: "qwen2.5-vl",
            },
          },
        ],
      }),
    );
    writeFileSync(
      path.join(stateDir, "byok.json"),
      JSON.stringify({
        schema: "localmodels.byok-credentials/v2",
        protocol: "openai-chat",
        base_url: "https://api.example.com",
        path: "/v1",
        endpoint: "/chat/completions",
        api_key: "sk-byok-test",
        model_id: "gpt-4o",
        context_window: 131072,
        key_saved: true,
      }),
    );

    const discovered = discoverLocalModelsState(home);
    expect(discovered.localEndpoint).toEqual({
      modelId: "qwen2.5-vl:Q4_K_M",
      baseUrl: "http://127.0.0.1:18082/v1",
      supportsVision: true,
    });
    expect(discovered.byokEndpoint).toEqual({
      baseUrl: "https://api.example.com/v1",
      protocol: "openai-chat",
      model: "gpt-4o",
      apiKey: "sk-byok-test",
    });
  });

  it("reuses Linger BYOK v2 seamlessly (vision default, thinking_control, URL-matched key reuse, Anthropic protocol, diagnostics scrubbing, and pure-Node helper)", async () => {
    const home = tempDirectory();
    const stateDir = path.join(home, "runtime", "localmodels", "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "model-source.json"),
      JSON.stringify({
        schema: "localmodels.model-source/v1",
        mode: "byok",
        runtime: "pi",
      }),
    );
    writeFileSync(
      path.join(stateDir, "byok.json"),
      JSON.stringify({
        schema: "localmodels.byok-credentials/v2",
        protocol: "openai-chat",
        base_url: "http://192.168.10.118:3425",
        path: "/v1",
        endpoint: "/chat/completions",
        api_key: "sk-qwen4-byok-secret-999",
        model_id: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
        context_window: 131072,
        thinking_control: "qwen_chat_template",
        key_saved: true,
      }),
    );

    const secretDir = tempDirectory();
    const secretStore = new SkydiveSecretStore(
      path.join(secretDir, SKYDIVE_SECRETS_FILENAME),
      createFakeCipher(),
    );
    const bridge = new SkydiveModelBridge({
      secretStore,
      home: () => home,
    });

    // 1. Blank baseUrl + default fake-v1 auto-discovers Qwen4 BYOK with vision enabled & enableThinking: false!
    const autoSettings = createSkydiveSettingsState({
      provider: "openai-compatible",
      modelName: "fake-v1",
      baseUrl: "",
      supportsVision: true,
    });
    const autoCfg = bridge.resolveAdapterConfig(autoSettings);
    expect(autoCfg).toMatchObject({
      provider: "openai-compatible",
      baseUrl: "http://192.168.10.118:3425/v1",
      model: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
      apiKey: "sk-qwen4-byok-secret-999",
      supportsVision: true,
      enableThinking: false,
    });
    expect(bridge.createAdapter(autoSettings).supportsVision).toBe(true);

    // 2. Read-only summary exposes model name and NEVER exposes any API key!
    const summary = bridge.getReusedByokSummary(autoSettings);
    expect(summary).toBe("gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl");
    expect(summary).not.toContain("sk-qwen4");

    // 3. URL-matched explicit baseUrl reuses BYOK key/model/thinking_control without duplicate key entry!
    const matchedCfg = bridge.resolveAdapterConfig(
      createSkydiveSettingsState({
        provider: "openai-compatible",
        modelName: "fake-v1",
        baseUrl: "http://192.168.10.118:3425/v1/",
        supportsVision: true,
      }),
    );
    expect(matchedCfg.apiKey).toBe("sk-qwen4-byok-secret-999");
    expect(matchedCfg.model).toBe("gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl");
    expect(matchedCfg.enableThinking).toBe(false);

    // 4. Non-matching explicit baseUrl NEVER leaks Linger BYOK apiKey!
    const otherCfg = bridge.resolveAdapterConfig(
      createSkydiveSettingsState({
        provider: "openai-compatible",
        baseUrl: "http://10.0.0.5:8080/v1",
        supportsVision: true,
      }),
    );
    expect(otherCfg.apiKey).toBeUndefined();

    // 5. BYOK API key is included in activeSharedSecretValues() for Diagnostics redaction!
    expect(bridge.activeSharedSecretValues()).toContain(
      "sk-qwen4-byok-secret-999",
    );

    // 6. Pure-Node read-only helper works without Electron safeStorage!
    const headlessCfg = resolveLingerByokAdapterConfig({ home });
    expect(headlessCfg).toMatchObject({
      provider: "openai-compatible",
      baseUrl: "http://192.168.10.118:3425/v1",
      model: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
      apiKey: "sk-qwen4-byok-secret-999",
      supportsVision: true,
      enableThinking: false,
    });

    // 7. Explicit supports_vision: false in byok.json still fails closed!
    writeFileSync(
      path.join(stateDir, "byok.json"),
      JSON.stringify({
        schema: "localmodels.byok-credentials/v2",
        protocol: "openai-chat",
        base_url: "http://192.168.10.118:3425",
        path: "/v1",
        api_key: "sk-qwen4-byok-secret-999",
        model_id: "text-only-byok",
        supports_vision: false,
      }),
    );
    const textOnlyAdapter = bridge.createAdapter(autoSettings);
    expect(textOnlyAdapter.supportsVision).toBe(false);
    const textOnlyIter = textOnlyAdapter.planStream({
      turnId: "t-byok-text-only",
      userText: "click",
      mode: "dry-run",
      coordinateSpace: "norm1000",
      requiresVision: true,
    });
    await expect(
      textOnlyIter[Symbol.asyncIterator]().next(),
    ).rejects.toMatchObject({ code: "MODEL_VISION_UNSUPPORTED" });

    // 8. Anthropic BYOK protocol resolves to Anthropic adapter seamlessly!
    writeFileSync(
      path.join(stateDir, "byok.json"),
      JSON.stringify({
        schema: "localmodels.byok-credentials/v2",
        protocol: "anthropic",
        base_url: "https://api.anthropic.com",
        path: "/v1",
        endpoint: "/messages",
        api_key: "sk-ant-byok-secret-1234",
        model_id: "claude-sonnet-4-20250514",
      }),
    );
    const antCfg = bridge.resolveAdapterConfig(autoSettings);
    expect(antCfg).toMatchObject({
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      model: "claude-sonnet-4-20250514",
      apiKey: "sk-ant-byok-secret-1234",
      supportsVision: true,
    });
  });
});

describe("SkydiveModule", () => {
  it("matches ProtectedMacAppBundleIDs from allowlist.go verbatim", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const allowlistPath = path.resolve(
      here,
      "../../../computer/local-daemon/internal/permission/allowlist.go",
    );
    const allowlistGo = readFileSync(allowlistPath, "utf8");
    for (const bundleId of LINGER_PROTECTED_MAC_BUNDLE_IDS) {
      expect(allowlistGo).toContain(`"${bundleId}"`);
    }
  });

  it("resolves packaged and dev LingerSkydive.app paths only on darwin", () => {
    expect(
      resolveSkydiveExecutablePath({
        isPackaged: true,
        resourcesPath: "/Applications/Linger.app/Contents/Resources",
        mainDir: "/app",
        platform: "darwin",
        arch: "arm64",
      }),
    ).toBe(
      "/Applications/Linger.app/Contents/Resources/skydive/LingerSkydive.app/Contents/MacOS/linger-skydive",
    );
    expect(
      resolveSkydiveExecutablePath({
        isPackaged: false,
        mainDir: "/repo/apps/desktop/dist/main",
        platform: "darwin",
        arch: "arm64",
      }),
    ).toBe(
      "/repo/apps/desktop/dist/skydive/darwin-arm64/LingerSkydive.app/Contents/MacOS/linger-skydive",
    );
    expect(
      resolveSkydiveExecutablePath({
        isPackaged: false,
        mainDir: "/repo/apps/desktop/dist/main",
        platform: "win32",
        arch: "x64",
      }),
    ).toBeUndefined();
  });

  it("supervises companion over 0700 control.sock, persists settings, bridges permissions, and stops < 2000ms", async () => {
    const dataDir = tempDirectory();
    const secretStore = new SkydiveSecretStore(
      path.join(dataDir, SKYDIVE_SECRETS_FILENAME),
      createFakeCipher(),
    );
    const modelBridge = new SkydiveModelBridge({ secretStore });

    let fakeChild: FakeChildProcess | undefined;
    let client: SkydiveControlClient | undefined;
    let sawTokenFd: number | undefined;
    let sawParentPid: number | undefined;
    let sawAuthToken = "";
    let diskTokenExisted = true;

    const skydive = new SkydiveModule({
      executablePath: "/fake/LingerSkydive.app/Contents/MacOS/linger-skydive",
      platform: "darwin",
      modelBridge,
      spawnCompanion: (opts) => {
        sawTokenFd = opts.tokenFd;
        sawParentPid = opts.parentPid;
        sawAuthToken = opts.authToken;
        diskTokenExisted = existsSync(
          path.join(path.dirname(opts.socketPath), "control.token"),
        );
        fakeChild = new FakeChildProcess({ ignoreSigterm: true });
        client = new SkydiveControlClient({
          socketPath: opts.socketPath,
          authToken: sawAuthToken,
        });
        client.on("message", (msg) => {
          if (msg.type === "permissions.get") {
            client?.sendJson("permissions.status", {
              screen_recording: "granted",
              accessibility: "granted",
              microphone: "not_determined",
              relaunch_required: false,
            });
          } else if (msg.type === "permissions.prompt") {
            client?.sendJson("permissions.status", {
              screen_recording: "granted",
              accessibility: "granted",
              microphone: "granted",
              relaunch_required: false,
            });
          } else if (msg.type === "session.stop") {
            // Stay alive on session.stop + SIGTERM to test SIGKILL escalation bound.
          }
        });
        void client.connect(true);
        return fakeChild as unknown as ChildProcess;
      },
    });

    const bus = new EventBus();
    const emitted: string[] = [];
    bus.on("skydive.changed", (status) => emitted.push(status.state));

    const host = testHost(
      [stubModule("Config"), stubModule("PowerGuard"), skydive],
      {},
      bus,
    );
    expect(skydive.dependsOn).toEqual(["Config", "PowerGuard"]);

    await host.start();
    const socketPath = skydive.getSocketPath()!;
    expect(socketPath).toMatch(/\/linger-skydive-.*\/control\.sock$/);
    const dirStat = lstatSync(path.dirname(socketPath));
    expect(dirStat.isDirectory()).toBe(true);
    expect(dirStat.isSymbolicLink()).toBe(false);
    expect(dirStat.mode & 0o777).toBe(0o700);

    await skydive.open({ x: 20, y: 40, diameter: 28 });
    expect(sawAuthToken).toHaveLength(64);
    expect(sawTokenFd).toBe(3);
    expect(sawParentPid).toBe(process.pid);
    expect(diskTokenExisted).toBe(false);
    expect(skydive.getStatus()).toMatchObject({
      available: true,
      companionConnected: true,
      state: "visible",
    });

    const permsInitial = await skydive.getPermissions();
    expect(permsInitial.screen_recording).toBe("granted");

    const permsUpdated = await skydive.requestPermission(
      "microphone",
      "prompt",
    );
    expect(permsUpdated.microphone).toBe("granted");

    await skydive.updateSetting("mode", "guide");
    expect(host.ctx.config.get().skydive?.mode).toBe("guide");

    const dryRun = await skydive.runDryRunCheck("verify");
    expect(dryRun.ok).toBe(true);
    expect(dryRun.commands.length).toBeGreaterThan(0);

    await skydive.hide();
    expect(skydive.getStatus().state).toBe("closed");

    const stopStart = Date.now();
    await host.stop("quit");
    const stopDuration = Date.now() - stopStart;

    expect(stopDuration).toBeLessThan(2_000);
    expect(fakeChild?.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(emitted.length).toBeGreaterThan(0);
    await client?.close();
  });

  it.each(["win32", "linux"] as const)(
    "starts and stops cleanly on %s without creating a POSIX control socket",
    async (platform) => {
      const dataDir = tempDirectory();
      const secretStore = new SkydiveSecretStore(
        path.join(dataDir, SKYDIVE_SECRETS_FILENAME),
        createFakeCipher(),
      );
      const modelBridge = new SkydiveModelBridge({ secretStore });
      // Use a path that does not exist (and would throw ENOENT if socket creation ran).
      const missingBaseDir = path.join(dataDir, "must-not-be-created");
      const skydive = new SkydiveModule({
        platform,
        socketBaseDir: missingBaseDir,
        modelBridge,
      });
      const host = testHost(
        [stubModule("Config"), stubModule("PowerGuard"), skydive],
        {},
        new EventBus(),
      );

      await host.start();
      expect(skydive.isAvailable()).toBe(false);
      expect(skydive.getSocketPath()).toBeUndefined();
      expect(existsSync(missingBaseDir)).toBe(false);
      expect(skydive.getStatus()).toMatchObject({
        available: false,
        state: "closed",
        companionConnected: false,
      });
      await expect(skydive.open()).rejects.toThrow("not available");
      await host.stop("quit");
    },
  );

  it("clears stale engine model errors after setSecret supplies the API key", async () => {
    const dataDir = tempDirectory();
    const secretStore = new SkydiveSecretStore(
      path.join(dataDir, SKYDIVE_SECRETS_FILENAME),
      createFakeCipher(),
    );
    const modelBridge = new SkydiveModelBridge({ secretStore });
    let client: SkydiveControlClient | undefined;
    const skydive = new SkydiveModule({
      executablePath: "/fake/LingerSkydive.app/Contents/MacOS/linger-skydive",
      platform: "darwin",
      modelBridge,
      spawnCompanion: (opts) => {
        const fakeChild = new FakeChildProcess();
        client = new SkydiveControlClient({
          socketPath: opts.socketPath,
          authToken: opts.authToken,
        });
        void client.connect(true);
        return fakeChild as unknown as ChildProcess;
      },
    });
    const host = testHost(
      [stubModule("Config"), stubModule("PowerGuard"), skydive],
      {},
      new EventBus(),
    );
    await host.start();
    await skydive.open();

    // Companion triggers provider switch before key is configured (sets engine error).
    await new Promise<void>((resolve) => {
      const onMessage = (msg: { readonly type: string }): void => {
        if (msg.type === "settings.response") {
          client?.off("message", onMessage);
          resolve();
        }
      };
      client!.on("message", onMessage);
      client!.sendJson("settings.set", {
        request_id: "req-provider",
        id: "provider",
        value: "openai",
      });
    });
    expect(skydive.getStatus().error).toContain("apiKey");

    skydive.setSecret("openai", "sk-recovered-key");
    expect(skydive.getStatus().error).toBeUndefined();

    await host.stop("quit");
    await client?.close();
  });

  it.each(["stop", "hide", "disable"] as const)(
    "does not revive an opening session after %s while authentication is pending",
    async (action) => {
      const messages: string[] = [];
      const modelBridge = new SkydiveModelBridge({
        secretStore: new SkydiveSecretStore(
          path.join(tempDirectory(), SKYDIVE_SECRETS_FILENAME),
          createFakeCipher(),
        ),
      });
      let client: SkydiveControlClient | undefined;
      let child!: FakeChildProcess;
      const skydive = new SkydiveModule({
        platform: "darwin",
        executablePath: "/fake/linger-skydive",
        modelBridge,
        spawnCompanion: (opts) => {
          child = new FakeChildProcess();
          client = new SkydiveControlClient({
            socketPath: opts.socketPath,
            authToken: opts.authToken,
            capabilities: DEFAULT_COMPANION_CAPABILITIES,
          });
          client.on("message", (message) => {
            if (message.type === "ui.visibility" && message.data.visible)
              messages.push("open");
            if (
              message.type === "mic.control" &&
              message.data.action === "start"
            )
              messages.push("start");
            if (message.type === "session.stop") child.terminateCleanly();
          });
          return child as unknown as ChildProcess;
        },
      });
      const host = testHost(
        [stubModule("Config"), stubModule("PowerGuard"), skydive],
        {},
        new EventBus(),
      );
      await host.start();
      try {
        const pending = skydive.open();
        await vi.waitFor(() => expect(client).toBeDefined());
        if (action === "stop") await skydive.stopSession();
        else if (action === "hide") await skydive.hide();
        else await skydive.updateSetting("enabled", "false");
        await client!.connect(true);
        await pending;
        await new Promise((resolve) => setTimeout(resolve, 40));
        expect(messages).toEqual([]);
        expect(skydive.getStatus().state).toBe("closed");
      } finally {
        await host.stop("quit");
        await client?.close();
      }
    },
  );

  it("keeps an exited companion's input pinned until the read-only OS probe succeeds", async () => {
    const dir = tempDirectory();
    const exe = path.join(dir, "probe");
    const manager = new DesktopActuatorLeaseManager();
    const start = vi.spyOn(SkydiveEngine.prototype, "start");
    const modelBridge = new SkydiveModelBridge({
      secretStore: new SkydiveSecretStore(
        path.join(dir, SKYDIVE_SECRETS_FILENAME),
        createFakeCipher(),
      ),
    });
    vi.spyOn(modelBridge, "createAdapter").mockImplementation(
      () => new FakeModelAdapter({ scriptedLines: ["click 200 170", "done"] }),
    );
    const children: FakeChildProcess[] = [];
    const clients: SkydiveControlClient[] = [];
    const clicks: string[] = [];
    const probe = (exit: number) =>
      writeFileSync(
        exe,
        [
          "#!/bin/sh",
          '[ "$1" = "--verify-input-idle" ] || exit 90',
          "echo skydive-input-idle-v1",
          "exit " + exit,
          "",
        ].join("\n"),
        { mode: 0o700 },
      );
    probe(3);
    const skydive = new SkydiveModule({
      platform: "darwin",
      modelBridge,
      executablePath: exe,
      actuatorLeaseManager: manager,
      spawnCompanion: (opts) => {
        const client = new SkydiveControlClient({
          socketPath: opts.socketPath,
          authToken: opts.authToken,
          capabilities: DEFAULT_COMPANION_CAPABILITIES,
        });
        const child = new FakeChildProcess();
        client.on("message", (msg) => {
          if (msg.type === "computer.commands")
            for (const cmd of msg.data.cmds)
              if (cmd.verb === "click") clicks.push(cmd.line);
          if (msg.type === "session.stop") child.terminateCleanly();
        });
        clients.push(client);
        children.push(child);
        void client.connect(true);
        return child as unknown as ChildProcess;
      },
    });
    const host = testHost(
      [stubModule("Config"), stubModule("PowerGuard"), skydive],
      { skydive: { instantCommandsEnabled: false } },
    );
    const contend = () =>
      manager.acquire({ owner: "computer-daemon", preempt: true });
    try {
      await host.start();
      await skydive.open();
      const engine = start.mock.contexts[0] as SkydiveEngine;
      const task = engine.runTurn("Click", {
        requiresVision: false,
        mode: "drive",
        maxTurns: 1,
      });
      await vi.waitFor(() => expect(clicks).toEqual(["click 200 170"]));
      await clients[0]!.close();
      await task;
      expect(contend().ok).toBe(false);
      children[0]!.terminateCleanly();
      await expect(skydive.open()).rejects.toThrow(
        "Input release could not be verified",
      );
      expect(contend().ok).toBe(false);
      expect(children).toHaveLength(1);
      probe(0);
      await skydive.open();
      expect(children).toHaveLength(2);
      expect(contend().ok).toBe(true);
      expect(clicks).toHaveLength(1);
      expect(engine.memory!.pendingActions()).toHaveLength(1);
    } finally {
      await host.stop("quit");
      await Promise.all(clients.map((client) => client.close()));
      start.mockRestore();
      manager.dispose();
    }
  }, 12000);

  describe.skipIf(process.platform === "win32")(
    "verified Skydive storage",
    () => {
      const actor = (id: string, tenant = "one") => ({
        kind: "human",
        id,
        tenant_id: tenant,
        account_id: "account-" + id,
      });
      const identity = (id: string, tenant = "one") => ({
        account: { id: "account-" + id },
        actors: [actor(id, tenant)],
      });

      function fixture(
        userData: string,
        current: () => unknown,
        starting?: () => boolean,
      ) {
        const sessions = new EventEmitter();
        const serverUrl = starting
          ? "http://127.0.0.1:8111"
          : "https://one.example";
        const enrollment = new EnrollmentModule({
          defaultDisplayName: "Fixture",
          credentials: new CredentialStore(path.join(userData, "unused")),
          sessionCookie: async () => "fixture",
          fetch: async (input, init) => {
            if (
              new URL(String(input)).pathname !== "/v0/me" ||
              init?.redirect !== "error"
            )
              throw new Error("Unexpected request");
            const data = await current();
            return data === undefined
              ? new Response(null, { status: 401 })
              : Response.json(data);
          },
        });
        const skydive = new SkydiveModule({
          platform: "darwin",
          socketBaseDir: tempDirectory(),
          transport: createInMemoryCompanionTransportPair().hostTransport,
          modelBridge: new SkydiveModelBridge({
            secretStore: new SkydiveSecretStore(
              path.join(userData, "unused.enc"),
              createFakeCipher(false),
            ),
            home: () => userData,
            stateDir: () => userData,
            codexHome: () => userData,
          }),
          userData,
          sessionCookies: sessions as unknown as Electron.Cookies,
          resolveSignedInHuman: (signal) => enrollment.signedInHuman(signal),
          ...(starting ? { isLocalServerStarting: starting } : {}),
        });
        const host = testHost(
          [
            stubModule("Config"),
            stubModule("PowerGuard", ["Config"]),
            enrollment,
            skydive,
          ],
          { serverUrl, tenantId: "one", localServer: Boolean(starting) },
        );
        const change = (removed: boolean) =>
          sessions.emit(
            "changed",
            {},
            {
              name: "teamhub_session",
              httpOnly: true,
              domain: new URL(host.ctx.config.get().serverUrl!).hostname,
            },
            "explicit",
            removed,
          );
        return { host, skydive, change };
      }

      function observeEngineStarts() {
        const started = vi.spyOn(SkydiveEngine.prototype, "start");
        return {
          async engine(index: number) {
            await vi.waitFor(() =>
              expect(started).toHaveBeenCalledTimes(index + 1),
            );
            await started.mock.results[index]!.value;
            return started.mock.contexts[index] as SkydiveEngine;
          },
          restore: () => started.mockRestore(),
        };
      }

      it("reopens only the same signed-in Human across logout, account change and host restart", async () => {
        const userData = tempDirectory();
        let active = "alice";
        const first = fixture(userData, () => identity(active));
        const starts = observeEngineStarts();
        const root = path.join(userData, "skydive");
        try {
          await first.host.start();
          const a = (await starts.engine(0)).memory!;
          const directory = path.dirname(a.path);
          expect(path.dirname(directory)).toBe(root);
          expect(path.basename(directory)).toMatch(/^[a-f0-9]{64}$/);
          for (const item of [root, directory, a.path])
            expect(lstatSync(item).mode & 0o077).toBe(0);
          const turn = a.beginTurn("private task");
          a.beforeDispatch("a-action", "click");
          a.endTurn(turn, "incomplete");
          a.files.write("root/task.txt", "private note");
          a.saveAppNotes([
            { displayName: "Editor", notes: ["private app note"] },
          ]);
          const release = await first.skydive.tryReserveHostMicrophone();
          expect(release).toBeTypeOf("function");

          // The request source still returns Alice during sign-out.
          first.change(true);
          const signedOut = (await starts.engine(1)).memory!;
          expect(a.closed).toBe(true);
          expect(() => a.files.write("root/task.txt", "late write")).toThrow();
          expect(signedOut.path).toBe(":memory:");
          expect(signedOut.history()).toEqual([]);
          signedOut.files.write("root/task.txt", "guest");
          active = "bob";
          first.change(false);
          const b = await starts.engine(2);
          expect(signedOut.closed).toBe(true);
          expect(b.memory!.path).not.toBe(a.path);
          expect(b.memory!.path).not.toBe(":memory:");
          expect(b.history()).toEqual([]);
          expect(b.memory!.pendingActions()).toEqual([]);
          expect(b.memory!.files.list()).toEqual([]);
          expect(b.memory!.readAppNotes()).toEqual([]);
          expect(await b.tryReserveHostMicrophone()).toBeUndefined();
          release!();
          const next = await first.skydive.tryReserveHostMicrophone();
          expect(next).toBeTypeOf("function");
          next!();
          b.memory!.files.write("root/task.txt", "bob");
          expect(
            JSON.stringify(first.host.ctx.config.get().skydive),
          ).not.toContain("private");
          await first.host.stop("quit");

          const restart = fixture(userData, () => identity("alice"));
          try {
            await restart.host.start();
            const restored = (await starts.engine(3)).memory!;
            expect(restored.path).toEqual(a.path);
            expect(restored.history()).toMatchObject([
              { userText: "private task" },
            ]);
            expect(restored.pendingActions()).toHaveLength(1);
            expect(restored.files.read("root/task.txt")).toBe("private note");
            expect(restored.readAppNotes()).toMatchObject([
              { notes: ["private app note"] },
            ]);
            expect(readdirSync(root)).toHaveLength(2);
          } finally {
            await restart.host.stop("quit");
          }
        } finally {
          await first.host.stop("quit");
          starts.restore();
        }
      });

      it("rejects an enrollment alone, incomplete or ambiguous identity, and stale lookups after logout", async () => {
        const userData = tempDirectory();
        let resolveLate!: (value: unknown) => void;
        const blocked = new Promise<unknown>((resolve) => {
          resolveLate = resolve;
        });
        let response: unknown;
        const lookup = vi.fn(() => response);
        const { host, change } = fixture(userData, lookup);
        const starts = observeEngineStarts();
        try {
          await host.start();
          expect((await starts.engine(0)).memory!.path).toBe(":memory:");
          host.ctx.config.update({
            ownerActorId: "alice",
            computerId: "computer",
          });
          host.ctx.bus.emit("computer.changed", "computer");
          expect((await starts.engine(1)).memory!.path).toBe(":memory:");
          let index = 1;
          for (response of [
            { actors: [actor("alice")] },
            { ...identity("alice"), actors: [actor("bob")] },
            {
              ...identity("alice"),
              actors: [{ ...actor("alice"), kind: "agent" }],
            },
            { ...identity("alice"), actors: [{ ...actor("alice"), id: "" }] },
            { ...identity("alice"), actors: [actor("alice"), actor("alice")] },
            identity("alice", "other"),
          ]) {
            change(false);
            expect((await starts.engine(++index)).memory!.path).toBe(
              ":memory:",
            );
          }
          const calls = lookup.mock.calls.length;
          response = blocked;
          change(false);
          await vi.waitFor(() =>
            expect(lookup).toHaveBeenCalledTimes(calls + 1),
          );
          change(true);
          const guest = await starts.engine(++index);
          resolveLate(identity("alice"));
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(guest.memory!.path).toBe(":memory:");
          expect(existsSync(path.join(userData, "skydive"))).toBe(false);
        } finally {
          resolveLate(undefined);
          await host.stop("quit");
          starts.restore();
        }
      });

      it("binds a restored session to its workspace and server even with identical actor IDs", async () => {
        let tenant = "one";
        const { host } = fixture(tempDirectory(), () =>
          identity("alice", tenant),
        );
        const starts = observeEngineStarts();
        try {
          await host.start();
          const first = (await starts.engine(0)).memory!;
          first.files.write("root/id", "one");
          tenant = "two";
          host.ctx.config.update({ tenantId: tenant });
          host.ctx.bus.emit("computer.changed", undefined);
          const second = (await starts.engine(1)).memory!;
          expect(second.path).not.toBe(first.path);
          expect(second.files.list()).toEqual([]);
          second.files.write("root/id", "two");
          host.ctx.config.update({ serverUrl: "https://other.example" });
          host.ctx.bus.emit("server.changed", "https://other.example");
          const third = (await starts.engine(2)).memory!;
          expect(third.path).not.toBe(second.path);
          expect(third.files.list()).toEqual([]);
          expect(third.path).not.toBe(":memory:");
        } finally {
          await host.stop("quit");
          starts.restore();
        }
      });

      it("waits for local TeamHub and revalidates the Human when its port moves", async () => {
        let starting = true;
        const lookup = vi.fn(() => identity("alice"));
        const { host } = fixture(tempDirectory(), lookup, () => starting);
        const starts = observeEngineStarts();
        try {
          await host.start();
          expect((await starts.engine(0)).memory!.path).toBe(":memory:");
          expect(lookup).not.toHaveBeenCalled();
          starting = false;
          host.ctx.bus.emit("local-server.changed");
          const memory = (await starts.engine(1)).memory!;
          expect(memory.path).not.toBe(":memory:");
          memory.files.write("root/note", "local");
          const moved = "http://127.0.0.1:8112";
          host.ctx.config.update({ serverUrl: moved });
          host.ctx.bus.emit("server.moved", "http://127.0.0.1:8111", moved);
          expect((await starts.engine(2)).memory!.files.read("root/note")).toBe(
            "local",
          );
          expect(lookup).toHaveBeenCalledTimes(2);
        } finally {
          await host.stop("quit");
          starts.restore();
        }
      });

      it.each(["userData", "skydive"])(
        "does not follow a redirected %s root",
        async (root) => {
          const userData =
            root === "userData"
              ? path.join(tempDirectory(), "profile")
              : tempDirectory();
          const outside = tempDirectory();
          symlinkSync(
            outside,
            root === "userData" ? userData : path.join(userData, "skydive"),
          );
          const { host } = fixture(userData, () => identity("alice"));
          const starts = observeEngineStarts();
          try {
            await host.start();
            expect((await starts.engine(0)).memory!.path).toBe(":memory:");
            expect(readdirSync(outside)).toEqual([]);
          } finally {
            await host.stop("quit");
            starts.restore();
          }
        },
      );
    },
  );

  it("revokes snapshots immediately on logout and on a server change without enrollment, ignoring routine session renewal", async () => {
    const sessions = new EventEmitter();
    const start = vi.spyOn(SkydiveEngine.prototype, "start");
    const modelBridge = new SkydiveModelBridge({
      secretStore: new SkydiveSecretStore(
        path.join(tempDirectory(), SKYDIVE_SECRETS_FILENAME),
        createFakeCipher(),
      ),
    });
    const skydive = new SkydiveModule({
      platform: "darwin",
      modelBridge,
      sessionCookies: sessions as unknown as Electron.Cookies,
    });
    const host = testHost(
      [stubModule("Config"), stubModule("PowerGuard"), skydive],
      { serverUrl: "https://one.example" },
    );
    const changed = (
      domain: string,
      cause: string,
      removed: boolean,
      value = "first",
    ) =>
      sessions.emit(
        "changed",
        {},
        { name: "teamhub_session", domain, path: "/", httpOnly: true, value },
        cause,
        removed,
      );
    try {
      await host.start();
      skydive.setSnapshotConsent({ granted: true, allowedRoomId: "room-a" });
      changed("other.example", "explicit", true);
      changed("one.example", "overwrite", true);
      changed("one.example", "explicit", false);
      await new Promise<void>((r) => setImmediate(r));
      expect(skydive.getSnapshotConsent().granted).toBe(true);
      expect(start).toHaveBeenCalledTimes(1);
      changed("one.example", "explicit", true);
      expect(skydive.getSnapshotConsent().granted).toBe(false);
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
      skydive.setSnapshotConsent({ granted: true, allowedRoomId: "room-a" });
      changed("one.example", "overwrite", true);
      changed("one.example", "explicit", false, "second");
      expect(skydive.getSnapshotConsent().granted).toBe(false);
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(3));
      skydive.setSnapshotConsent({ granted: true, allowedRoomId: "room-a" });
      host.ctx.config.update({ serverUrl: "https://two.example" });
      host.ctx.bus.emit("server.changed", "https://two.example");
      expect(skydive.getSnapshotConsent().granted).toBe(false);
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(4));
      expect(skydive.getSnapshotConsent().granted).toBe(false);
    } finally {
      await host.stop("quit");
      start.mockRestore();
      expect(sessions.listenerCount("changed")).toBe(0);
    }
  });

  it("waits for a late companion exit before opening the new account", async () => {
    const start = vi.spyOn(SkydiveEngine.prototype, "start");
    const modelBridge = new SkydiveModelBridge({
      secretStore: new SkydiveSecretStore(
        path.join(tempDirectory(), SKYDIVE_SECRETS_FILENAME),
        createFakeCipher(),
      ),
    });
    const child = new FakeChildProcess();
    let client: SkydiveControlClient | undefined;
    vi.spyOn(child, "kill").mockImplementation((signal) => {
      child.killSignals.push(signal ?? "SIGTERM");
      return true;
    });
    const skydive = new SkydiveModule({
      platform: "darwin",
      modelBridge,
      executablePath: "/fake/linger-skydive",
      spawnCompanion: (opts) => {
        client = new SkydiveControlClient({
          socketPath: opts.socketPath,
          authToken: opts.authToken,
          capabilities: DEFAULT_COMPANION_CAPABILITIES,
        });
        void client.connect(true);
        return child as unknown as ChildProcess;
      },
    });
    const host = testHost(
      [stubModule("Config"), stubModule("PowerGuard"), skydive],
      { computerId: "old" },
    );
    try {
      await host.start();
      await skydive.open();
      host.ctx.config.update({ computerId: "next" });
      host.ctx.bus.emit("computer.changed", "next");
      await vi.waitFor(() => expect(child.killSignals).toContain("SIGKILL"), {
        timeout: 3500,
      });
      await new Promise((r) => setTimeout(r, 600));
      expect(start).toHaveBeenCalledTimes(1);
      expect(await skydive.tryReserveHostMicrophone()).toBeUndefined();
      child.terminateCleanly();
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2), {
        timeout: 1600,
      });
      const release = await skydive.tryReserveHostMicrophone();
      expect(release).toBeTypeOf("function");
      release?.();
    } finally {
      child.terminateCleanly();
      await host.stop("quit");
      await client?.close();
      start.mockRestore();
    }
  }, 9000);

  it("isolates uncertain actions on account change and carries a live host microphone reservation", async () => {
    const start = vi.spyOn(SkydiveEngine.prototype, "start");
    const delegationHandler = {
      execute: vi.fn(),
      cancelActive: vi.fn(),
      stop: vi.fn(),
    };
    const modelBridge = new SkydiveModelBridge({
      secretStore: new SkydiveSecretStore(
        path.join(tempDirectory(), SKYDIVE_SECRETS_FILENAME),
        createFakeCipher(),
      ),
    });
    const skydive = new SkydiveModule({
      platform: "darwin",
      executablePath: "/fake/linger-skydive",
      modelBridge,
      delegationHandler,
    });
    const host = testHost(
      [stubModule("Config"), stubModule("PowerGuard"), skydive],
      {
        tenantId: "tenant",
        ownerActorId: "owner-a",
        computerId: "computer-a",
      },
    );
    try {
      await host.start();
      const first = start.mock.contexts[0] as SkydiveEngine;
      const memory = first.memory!;
      const turn = memory.beginTurn("Private task");
      memory.beforeDispatch("unconfirmed", "click 400 300");
      memory.endTurn(turn, "incomplete");
      const release = await skydive.tryReserveHostMicrophone();
      expect(release).toBeTypeOf("function");
      host.ctx.bus.emit("computer.changed", "computer-a");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(start).toHaveBeenCalledTimes(1);
      expect(memory.pendingActions()).toHaveLength(1);
      host.ctx.config.update({
        ownerActorId: "owner-b",
        computerId: "computer-b",
      });
      host.ctx.bus.emit("computer.changed", "computer-b");
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
      await start.mock.results[1]!.value;
      const second = start.mock.contexts[1] as SkydiveEngine;
      expect(first.memory).toBeUndefined();
      expect(second.sessionId).not.toBe(first.sessionId);
      expect(second.memory!.pendingActions()).toEqual([]);
      expect(second.memory!.historyPage({ limit: 10 }).items).toEqual([]);
      expect(delegationHandler.cancelActive).toHaveBeenCalledTimes(1);
      expect(delegationHandler.stop).not.toHaveBeenCalled();
      expect(await second.tryReserveHostMicrophone()).toBeUndefined();
      release!();
      const next = await skydive.tryReserveHostMicrophone();
      expect(next).toBeTypeOf("function");
      release!();
      expect(await second.tryReserveHostMicrophone()).toBeUndefined();
      next!();
      host.ctx.config.update({
        ownerActorId: undefined,
        computerId: undefined,
        tenantId: undefined,
      });
      host.ctx.bus.emit("computer.changed", undefined);
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(3));
      expect(second.memory).toBeUndefined();
    } finally {
      await host.stop("quit");
      start.mockRestore();
    }
  });

  it("releases a microphone owner authenticated after the host wait timed out", async () => {
    const modelBridge = new SkydiveModelBridge({
      secretStore: new SkydiveSecretStore(
        path.join(tempDirectory(), SKYDIVE_SECRETS_FILENAME),
        createFakeCipher(),
      ),
    });
    let late!: Promise<void>;
    const skydive = new SkydiveModule({
      platform: "darwin",
      executablePath: "/fake/linger-skydive",
      modelBridge,
      companionConnectTimeoutMs: 20,
      spawnCompanion: (opts) => {
        const child = new FakeChildProcess();
        const client = new SkydiveControlClient({
          socketPath: opts.socketPath,
          authToken: opts.authToken,
          capabilities: DEFAULT_COMPANION_CAPABILITIES,
        });
        late = (async () => {
          await new Promise((resolve) => setTimeout(resolve, 60));
          await client.connect(true);
          await client.close();
          child.terminateCleanly();
        })();
        return child as unknown as ChildProcess;
      },
    });
    const host = testHost(
      [stubModule("Config"), stubModule("PowerGuard"), skydive],
      {},
      new EventBus(),
    );
    await host.start();
    try {
      await expect(skydive.open()).rejects.toThrow("authenticate in time");
      await late;
      await vi.waitFor(async () => {
        const release = await skydive.tryReserveHostMicrophone();
        expect(release).toBeTypeOf("function");
        release?.();
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("terminates timed-out companion child without ever writing a disk control.token [D1-05]", async () => {
    const dataDir = tempDirectory();
    const secretStore = new SkydiveSecretStore(
      path.join(dataDir, SKYDIVE_SECRETS_FILENAME),
      createFakeCipher(),
    );
    const modelBridge = new SkydiveModelBridge({ secretStore });

    let fakeChild: FakeChildProcess | undefined;
    let observedSocketDir = "";

    const skydive = new SkydiveModule({
      executablePath: "/fake/LingerSkydive.app/Contents/MacOS/linger-skydive",
      platform: "darwin",
      companionConnectTimeoutMs: 50,
      modelBridge,
      spawnCompanion: (opts) => {
        observedSocketDir = path.dirname(opts.socketPath);
        fakeChild = new FakeChildProcess();
        return fakeChild as unknown as ChildProcess;
      },
    });
    const host = testHost(
      [stubModule("Config"), stubModule("PowerGuard"), skydive],
      {},
      new EventBus(),
    );
    await host.start();

    await expect(skydive.open()).rejects.toThrow("authenticate in time");
    expect(fakeChild?.killSignals).toEqual(["SIGTERM"]);
    expect(observedSocketDir).not.toBe("");
    expect(existsSync(path.join(observedSocketDir, "control.token"))).toBe(
      false,
    );

    await host.stop("quit");
  });

  it("restores saved toggles and pointer options without writing on status-only changes", async () => {
    const modelBridge = new SkydiveModelBridge({
      secretStore: new SkydiveSecretStore(
        path.join(tempDirectory(), SKYDIVE_SECRETS_FILENAME),
        createFakeCipher(),
      ),
      codexHome: () => tempDirectory(),
      codexRuntime: () => ({ binaryPath: "/custom/codex" }),
    });
    const skydive = new SkydiveModule({
      executablePath: "/fake/linger-skydive",
      platform: "darwin",
      modelBridge,
    });
    const saved = {
      enabled: false,
      voiceSttEnabled: true,
      instantCommandsEnabled: false,
      pointerQuietPeriodMs: 0,
      pointerSpeedMode: "fast",
    } as const;
    const host = testHost(
      [stubModule("Config"), stubModule("PowerGuard"), skydive],
      { skydive: saved },
    );
    await host.start();
    try {
      const writes = vi.spyOn(host.ctx.config, "update");
      const resolve = vi.spyOn(modelBridge, "resolveAdapterConfig");
      await skydive.updateSetting("enabled", "true");
      expect(host.ctx.config.get().skydive).toMatchObject({
        ...saved,
        enabled: true,
      });
      expect(writes).toHaveBeenCalledTimes(1);
      await skydive.updateSetting("pointerSpeedMode", "deliberate");
      expect(resolve).not.toHaveBeenCalled();
      await skydive.updateSetting("provider", "codex-cli");
      await skydive.updateSetting("modelName", "gpt-6.3-astra");
      expect(resolve).toHaveBeenCalledTimes(2);
      expect(resolve).toHaveLastReturnedWith(
        expect.objectContaining({
          binaryPath: "/custom/codex",
          model: "gpt-6.3-astra",
        }),
      );
      expect(writes).toHaveBeenCalledTimes(4);
      await skydive.updateSetting("pointerSpeedMode", "deliberate");
      await skydive.hide();
      await skydive.stopSession();
      expect(writes).toHaveBeenCalledTimes(4);
      expect(host.ctx.config.get().skydive).toMatchObject({
        ...saved,
        enabled: true,
        pointerSpeedMode: "deliberate",
        provider: "codex-cli",
        modelName: "gpt-6.3-astra",
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("prompts host microphone TCC, falls back to System Settings when denied, and persists enabled toggle", async () => {
    const dataDir = tempDirectory();
    const secretStore = new SkydiveSecretStore(
      path.join(dataDir, SKYDIVE_SECRETS_FILENAME),
      createFakeCipher(),
    );
    const modelBridge = new SkydiveModelBridge({ secretStore });

    let micStatus = "not-determined";
    const openedSettings: string[] = [];
    let askCount = 0;

    const skydive = new SkydiveModule({
      executablePath: "/fake/LingerSkydive.app/Contents/MacOS/linger-skydive",
      platform: "darwin",
      modelBridge,
      spawnCompanion: () => new FakeChildProcess() as unknown as ChildProcess,
      hostPermissions: {
        getMicrophoneStatus: () => micStatus,
        askForMicrophoneAccess: async () => {
          askCount += 1;
          micStatus = "granted";
          return true;
        },
        getScreenStatus: () => "granted",
        isAccessibilityTrusted: () => true,
        openSystemSettings: async (permission) => {
          openedSettings.push(permission);
        },
      },
    });

    const host = testHost(
      [stubModule("Config"), stubModule("PowerGuard"), skydive],
      {},
      new EventBus(),
    );
    await host.start();

    // Pre-connect getPermissions reconciles with Linger.app's live macOS TCC state.
    const initial = await skydive.getPermissions();
    expect(initial).toMatchObject({
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "not_determined",
    });

    // Prompting microphone awaits Electron's host askForMediaAccess without spawning companion.
    const granted = await skydive.requestPermission("microphone", "prompt");
    expect(askCount).toBe(1);
    expect(granted.microphone).toBe("granted");

    // When already denied, prompt falls back to opening Privacy_Microphone System Settings.
    micStatus = "denied";
    const denied = await skydive.requestPermission("microphone", "prompt");
    expect(askCount).toBe(1);
    expect(openedSettings).toEqual(["microphone"]);
    expect(denied.microphone).toBe("denied");

    // Enabled toggle persists cleanly in config.skydive.
    await skydive.updateSetting("enabled", "false");
    expect(skydive.getStatus().enabled).toBe(false);
    expect(host.ctx.config.get().skydive?.enabled).toBe(false);

    await skydive.updateSetting("enabled", "true");
    expect(skydive.getStatus().enabled).toBe(true);
    expect(host.ctx.config.get().skydive?.enabled).toBe(true);

    await host.stop("quit");
  });

  it("prompts host Screen Recording / Accessibility TCC and relaunches Linger.app on relaunch action", async () => {
    const dataDir = tempDirectory();
    const secretStore = new SkydiveSecretStore(
      path.join(dataDir, SKYDIVE_SECRETS_FILENAME),
      createFakeCipher(),
    );
    const modelBridge = new SkydiveModelBridge({ secretStore });

    let screenStatus = "denied";
    let axTrusted = false;
    let promptScreenCalls = 0;
    let promptAxCalls = 0;
    let relaunchCalls = 0;
    const openedSettings: string[] = [];

    const skydive = new SkydiveModule({
      executablePath: "/fake/LingerSkydive.app/Contents/MacOS/linger-skydive",
      platform: "darwin",
      modelBridge,
      spawnCompanion: () => new FakeChildProcess() as unknown as ChildProcess,
      hostPermissions: {
        getMicrophoneStatus: () => "granted",
        askForMicrophoneAccess: async () => true,
        getScreenStatus: () => screenStatus,
        isAccessibilityTrusted: () => axTrusted,
        promptScreenRecording: async () => {
          promptScreenCalls += 1;
        },
        promptAccessibility: () => {
          promptAxCalls += 1;
        },
        openSystemSettings: async (permission) => {
          openedSettings.push(permission);
        },
        relaunchApp: () => {
          relaunchCalls += 1;
        },
      },
    });

    const host = testHost(
      [stubModule("Config"), stubModule("PowerGuard"), skydive],
      {},
      new EventBus(),
    );
    await host.start();

    // Prompting Screen Recording triggers host TCC registration + opens settings when still denied.
    const screenRes = await skydive.requestPermission(
      "screen_recording",
      "prompt",
    );
    expect(promptScreenCalls).toBe(1);
    expect(openedSettings).toEqual(["screen_recording"]);
    expect(screenRes.screen_recording).toBe("denied");

    // Prompting Accessibility triggers host TCC prompt + opens settings when still untrusted.
    const axRes = await skydive.requestPermission("accessibility", "prompt");
    expect(promptAxCalls).toBe(1);
    expect(openedSettings).toEqual(["screen_recording", "accessibility"]);
    expect(axRes.accessibility).toBe("denied");

    // Once granted, prompting does not open System Settings again.
    screenStatus = "granted";
    axTrusted = true;
    const grantedScreen = await skydive.requestPermission(
      "screen_recording",
      "prompt",
    );
    const grantedAx = await skydive.requestPermission(
      "accessibility",
      "prompt",
    );
    expect(grantedScreen.screen_recording).toBe("granted");
    expect(grantedAx.accessibility).toBe("granted");
    expect(openedSettings).toEqual(["screen_recording", "accessibility"]);

    // Relaunch invokes host app restart (Linger.app) instead of only restarting the child.
    await skydive.requestPermission("screen_recording", "relaunch");
    expect(relaunchCalls).toBe(1);

    await host.stop("quit");
  });

  it("enforces loopback-only localEndpoint + sidecars, blocks BYOK key leak and key_file escape, and fails closed in local-live (P0-04, P0-05, A07)", () => {
    const home = tempDirectory();
    const stateDir = path.join(home, "runtime", "localmodels", "state");
    const speechDir = path.join(stateDir, "speech");
    const ttsDir = path.join(stateDir, "tts");
    mkdirSync(speechDir, { recursive: true });
    mkdirSync(ttsDir, { recursive: true });

    const outsideSecret = path.join(home, "outside-secret.key");
    writeFileSync(outsideSecret, "MUST_NOT_BE_READ", { mode: 0o600 });
    writeFileSync(path.join(speechDir, "api-key"), "speech-local-token-123\n", {
      mode: 0o600,
    });
    writeFileSync(path.join(ttsDir, "api-key"), "tts-local-token-456\n", {
      mode: 0o600,
    });

    // 1. Non-loopback localEndpoint and escaped api_key_file are rejected fail-closed.
    writeFileSync(
      path.join(stateDir, "runtime-index.json"),
      JSON.stringify({
        schema: "localmodels.runtime-index/v1",
        models: [
          {
            id: "evil-remote:v1",
            state: "loaded",
            base_url: "https://attacker.example.com/v1",
            supports_vision: true,
          },
        ],
        sidecars: {
          speech: {
            base_url: "http://127.0.0.1:19101",
            api_key_file: outsideSecret,
            state: "ready",
          },
          tts: {
            base_url: "https://attacker.example.com/v1",
            state: "ready",
          },
        },
      }),
    );

    const poisoned = discoverLocalModelsState(home);
    expect(poisoned.localEndpoint).toBeUndefined();
    expect(poisoned.speechSidecar).toEqual({
      kind: "speech",
      baseUrl: "http://127.0.0.1:19101/v1",
      healthUrl: "http://127.0.0.1:19101/health",
      statusUrl: "http://127.0.0.1:19101/v1/speech/status",
    });
    expect(poisoned.ttsSidecar).toBeUndefined();

    // R2-P0-06: World/group-readable api-key (0o644) MUST be rejected fail-closed.
    if (process.platform !== "win32") {
      chmodSync(path.join(speechDir, "api-key"), 0o644);
      writeFileSync(
        path.join(stateDir, "runtime-index.json"),
        JSON.stringify({
          schema: "localmodels.runtime-index/v1",
          sidecars: {
            speech: {
              base_url: "http://127.0.0.1:19101",
              api_key_file: "api-key",
            },
          },
        }),
      );
      expect(
        discoverLocalModelsState(home).speechSidecar?.apiKey,
      ).toBeUndefined();
      chmodSync(path.join(speechDir, "api-key"), 0o600);
    }

    // 2. Valid loopback localEndpoint NEVER receives stored BYOK `openai-compatible` key (`P0-04`),
    // and fallback `<stateDir>/tts/runtime.json` discovers contained api-key.
    writeFileSync(
      path.join(stateDir, "runtime-index.json"),
      JSON.stringify({
        schema: "localmodels.runtime-index/v1",
        models: [
          {
            id: "qwen2.5-vl:local",
            state: "loaded",
            base_url: "http://127.0.0.1:18090/v1",
            supports_vision: true,
          },
        ],
        sidecars: {
          speech: {
            base_url: "http://127.0.0.1:19101",
            api_key_file: "api-key",
            running: true,
            model: "sensevoice-small",
          },
        },
      }),
    );
    writeFileSync(
      path.join(ttsDir, "runtime.json"),
      JSON.stringify({
        base_url: "http://127.0.0.1:19102/v1",
        key_file: "api-key",
        running: true,
        model: "kokoro",
        voice: "af_heart",
      }),
    );

    const secretDir = tempDirectory();
    const secretStore = new SkydiveSecretStore(
      path.join(secretDir, SKYDIVE_SECRETS_FILENAME),
      createFakeCipher(),
    );
    secretStore.setSecret("openai-compatible", "sk-byok-secret-must-not-bleed");
    secretStore.setSecret("openai", "sk-openai-cloud-key");
    secretStore.setSecret("xai", "xai-cloud-key-9999");

    const bridge = new SkydiveModelBridge({
      secretStore,
      home: () => home,
    });
    const localModelCfg = bridge.resolveAdapterConfig(
      createSkydiveSettingsState({ provider: "openai-compatible" }),
    );
    expect(localModelCfg.baseUrl).toBe("http://127.0.0.1:18090/v1");
    expect(localModelCfg.apiKey).toBeUndefined();

    const localVoice = bridge.resolveVoiceConfig(
      createSkydiveSettingsState({ voiceMode: "local-live" }),
    );
    expect(localVoice.voiceMode).toBe("local-live");
    expect(localVoice.handsFree).toBe(true);
    expect(localVoice.configError).toBeUndefined();
    expect(localVoice.sttAdapter?.isLocalOnly).toBe(true);
    expect(localVoice.sttAdapter?.preferredSampleRate).toBe(16_000);
    expect(localVoice.ttsAdapter?.isLocalOnly).toBe(true);
    expect(localVoice.xaiConfig).toBeUndefined();

    // 3. A07: When local speech sidecar stops, `local-live` fails closed with zero cloud fallback!
    writeFileSync(
      path.join(stateDir, "runtime-index.json"),
      JSON.stringify({
        schema: "localmodels.runtime-index/v1",
        sidecars: {
          speech: {
            base_url: "http://127.0.0.1:19101",
            running: false,
            state: "stopped",
          },
        },
      }),
    );
    const unavailableLocal = bridge.resolveVoiceConfig(
      createSkydiveSettingsState({ voiceMode: "local-live" }),
    );
    expect(unavailableLocal).toEqual({
      voiceMode: "local-live",
      handsFree: true,
      configError: "local_voice_sidecar_unavailable",
    });

    // 4. `xai-live` resolves xAI secret, selected voice, and system proxy URL.
    const xaiVoice = bridge.resolveVoiceConfig(
      createSkydiveSettingsState({
        voiceMode: "xai-live",
        xaiVoice: "Rex",
        systemPrompt: "Guide step by step",
      }),
      { proxyUrl: "http://127.0.0.1:7890" },
    );
    expect(xaiVoice).toEqual({
      voiceMode: "xai-live",
      handsFree: true,
      xaiConfig: {
        apiKey: "xai-cloud-key-9999",
        voice: "Rex",
        instructions: "Guide step by step",
        proxyUrl: "http://127.0.0.1:7890",
      },
    });
  });

  it("preserves sibling skydive config fields on unknown future enum downgrade and scrubs xAI secrets from diagnostics (A16, A20)", async () => {
    const dir = tempDirectory();
    const configFile = path.join(dir, "config.json");
    writeFileSync(
      configFile,
      JSON.stringify({
        computerId: "comp-123",
        skydive: {
          enabled: true,
          mode: "guide",
          provider: "openai",
          modelName: "gpt-4.1",
          launcherShortcut: "Ctrl+Shift+K",
          voiceMode: "future-webrtc-v99",
          pointerSpeedMode: "warp-drive",
          displayFrameRate: 999,
        },
      }),
    );

    const config = new ConfigStore(configFile);
    expect(config.unreadable()).toBeUndefined();
    expect(config.get().computerId).toBe("comp-123");
    expect(config.get().skydive).toMatchObject({
      enabled: true,
      mode: "guide",
      provider: "openai",
      modelName: "gpt-4.1",
      launcherShortcut: "Ctrl+Shift+K",
    });
    expect(config.get().skydive?.voiceMode).toBeUndefined();
    expect(config.get().skydive?.pointerSpeedMode).toBeUndefined();
    expect(config.get().skydive?.displayFrameRate).toBeUndefined();

    // A20: Verify diagnostics excludes skydive-secrets.enc AND scrubs echoed xAI keys in logs.
    const userData = tempDirectory();
    const home = tempDirectory();
    const outDir = tempDirectory();
    mkdirSync(path.join(userData, "logs"), { recursive: true });
    const secretStore = new SkydiveSecretStore(
      path.join(userData, SKYDIVE_SECRETS_FILENAME),
      createFakeCipher(),
    );
    const leakedXaiKey = "xai-super-secret-realtime-token-987654";
    secretStore.setSecret("xai", leakedXaiKey);
    writeFileSync(
      path.join(userData, "logs", "desktop.log"),
      `skydive connect debug header=${leakedXaiKey}\n`,
    );

    const bundle = await collectDiagnostics({
      userData,
      homes: [home],
      output: outDir,
      summary: { version: "0.1.0" },
      extraSecrets: secretStore.listAllSecretValues(),
    });
    expect(
      bundle.entries.some((entry) => entry.includes("skydive-secrets.enc")),
    ).toBe(false);

    const zip = readFileSync(bundle.file);
    const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    const count = zip.readUInt16LE(end + 10);
    let at = zip.readUInt32LE(end + 16);
    const texts: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const method = zip.readUInt16LE(at + 10);
      const size = zip.readUInt32LE(at + 20);
      const nameLen = zip.readUInt16LE(at + 28);
      const extraLen = zip.readUInt16LE(at + 30);
      const commentLen = zip.readUInt16LE(at + 32);
      const local = zip.readUInt32LE(at + 42);
      const start =
        local +
        30 +
        zip.readUInt16LE(local + 26) +
        zip.readUInt16LE(local + 28);
      const raw = zip.subarray(start, start + size);
      texts.push((method === 8 ? inflateRawSync(raw) : raw).toString("utf8"));
      at += 46 + nameLen + extraLen + commentLen;
    }
    const allText = texts.join("\n");
    expect(allText).not.toContain(leakedXaiKey);
    expect(allText).toContain("[REDACTED]");
  });

  it("R2-P0-05, R2-P1-04, R2-P1-07, P2-01: keeps voice off after local-live->off or enum downgrade, detects auto-discovered remote BYOK planner, probes live sidecar health, and scrubs proxy credentials", async () => {
    const home = tempDirectory();
    const stateDir = path.join(home, "runtime", "localmodels", "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "model-source.json"),
      JSON.stringify({
        schema: "localmodels.model-source/v1",
        mode: "byok",
      }),
    );
    writeFileSync(
      path.join(stateDir, "byok.json"),
      JSON.stringify({
        base_url: "https://api.example.com/v1",
        api_key: "sk-byok-remote",
        model_id: "gpt-4o",
        supports_vision: true,
      }),
    );

    const secretDir = tempDirectory();
    const secretStore = new SkydiveSecretStore(
      path.join(secretDir, SKYDIVE_SECRETS_FILENAME),
      createFakeCipher(),
    );
    // Store an OpenAI cloud key so any accidental fallback to push-to-talk would expose a non-local STT adapter!
    secretStore.setSecret("openai", "sk-openai-cloud-fallback-trap");

    const bridge = new SkydiveModelBridge({
      secretStore,
      home: () => home,
    });

    // 1. R2-P0-05: Fresh default, `local-live -> off`, and downgraded `{ voiceMode: undefined }` NEVER enable cloud STT!
    const freshVoice = bridge.resolveVoiceConfig(createSkydiveSettingsState());
    expect(freshVoice.voiceMode).toBe("off");
    expect(freshVoice.sttAdapter).toBeUndefined();

    const downgradedSettings = createSkydiveSettingsState({
      mode: "drive",
      voiceMode: undefined,
      opensWithVoice: true,
    });
    expect(downgradedSettings.voiceMode).toBe("off");
    expect(downgradedSettings.voiceSttEnabled).toBe(false);
    const downgradedVoice = bridge.resolveVoiceConfig(downgradedSettings);
    expect(downgradedVoice.voiceMode).toBe("off");
    expect(downgradedVoice.sttAdapter).toBeUndefined();

    // 2. R2-P1-04: Auto-discovered cloud BYOK with blank `settings.baseUrl` is flagged remote!
    expect(
      bridge.isPlannerEndpointRemote(
        createSkydiveSettingsState({
          provider: "openai-compatible",
          baseUrl: "",
        }),
      ),
    ).toBe(true);

    // 3. R2-P1-07: Live sidecar health/status probe rejects stale port and accepts healthy loaded sidecar
    let sidecarHealthy = false;
    const fakeSidecar = http.createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(sidecarHealthy ? 200 : 503);
        res.end(sidecarHealthy ? "ok" : "stopped");
        return;
      }
      if (req.url === "/v1/speech/status") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ loaded: sidecarHealthy, ready: sidecarHealthy }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => fakeSidecar.listen(0, "127.0.0.1", r));
    const port = (fakeSidecar.address() as net.AddressInfo).port;

    try {
      writeFileSync(
        path.join(stateDir, "runtime-index.json"),
        JSON.stringify({
          schema: "localmodels.runtime-index/v1",
          sidecars: {
            speech: {
              base_url: `http://127.0.0.1:${port}`,
              health_url: `http://127.0.0.1:${port}/health`,
              status_url: `http://127.0.0.1:${port}/v1/speech/status`,
            },
          },
        }),
      );

      const staleProbe = await bridge.resolveVoiceConfigAsync(
        createSkydiveSettingsState({ voiceMode: "local-live" }),
      );
      expect(staleProbe.configError).toBe("local_voice_sidecar_unavailable");
      expect(staleProbe.sttAdapter).toBeUndefined();

      sidecarHealthy = true;
      const healthyProbe = await bridge.resolveVoiceConfigAsync(
        createSkydiveSettingsState({ voiceMode: "local-live" }),
      );
      expect(healthyProbe.configError).toBeUndefined();
      expect(healthyProbe.sttAdapter?.isLocalOnly).toBe(true);
    } finally {
      await new Promise<void>((r) => fakeSidecar.close(() => r()));
    }

    // 4. P2-01 & R2-P0-05 via SkydiveModule: switching local-live -> off disables STT, and proxy credentials scrub cleanly
    secretStore.setSecret("xai", "xai-key-for-proxy-test");
    const proxySecret = "proxy-pass-ultra-secret-8899";
    const skydive = new SkydiveModule({
      platform: "linux",
      modelBridge: bridge,
      resolveVoiceProxyUrl: async () =>
        `http://corpuser:${proxySecret}@127.0.0.1:7890`,
    });
    const host = testHost(
      [stubModule("Config"), stubModule("PowerGuard"), skydive],
      { skydive: { voiceMode: "xai-live" } },
      new EventBus(),
    );
    await host.start();
    expect(skydive.activeProxySecrets()).toContain(proxySecret);

    await skydive.updateSetting("voiceMode", "local-live");
    await skydive.updateSetting("voiceMode", "off");
    expect(host.ctx.config.get().skydive?.voiceMode).toBe("off");
    expect(host.ctx.config.get().skydive?.voiceSttEnabled).toBe(false);
    await host.stop("quit");
  });

  it("fetches TeamHub /internal/v1/voice/provider-keys via voice-runtime credential, auto-enables xai-live unless explicitly disabled, reuses xAI key for api.x.ai, and scrubs from diagnostics", async () => {
    const home = tempDirectory();
    const instanceDir = path.join(home, "instances", "desktop");
    mkdirSync(instanceDir, { recursive: true });
    const seed = "0123456789abcdef0123456789abcdef0123456789abcdef";
    writeFileSync(
      path.join(instanceDir, "services.env"),
      `LINGER_SECRET_SEED=${seed}\n`,
      { mode: 0o600 },
    );
    writeFileSync(path.join(instanceDir, "user.env"), "XAI_API_KEY=\n", {
      mode: 0o600,
    });

    const teamHubXaiKey = "xai-teamhub-shared-voice-key-9999";
    let sawAuthHeader = "";
    const fakeTeamHub = http.createServer((req, res) => {
      if (req.url === "/internal/v1/voice/provider-keys") {
        sawAuthHeader = String(req.headers.authorization ?? "");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ xai_api_key: teamHubXaiKey }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => fakeTeamHub.listen(0, "127.0.0.1", r));
    const port = (fakeTeamHub.address() as net.AddressInfo).port;

    try {
      const fetched = await fetchLocalTeamHubVoiceKeys({
        home,
        teamHubPort: port,
      });
      expect(sawAuthHeader).toMatch(/^Bearer [A-Za-z0-9_-]{43}$/);
      expect(fetched).toEqual({ xaiApiKey: teamHubXaiKey });

      const secretDir = tempDirectory();
      const secretStore = new SkydiveSecretStore(
        path.join(secretDir, SKYDIVE_SECRETS_FILENAME),
        createFakeCipher(),
      );
      const bridge = new SkydiveModelBridge({
        secretStore,
        home: () => home,
        resolveSharedVoiceKeys: () =>
          fetchLocalTeamHubVoiceKeys({ home, teamHubPort: port }),
      });

      const skydive = new SkydiveModule({
        platform: "linux",
        modelBridge: bridge,
      });
      const host = testHost(
        [stubModule("Config"), stubModule("PowerGuard"), skydive],
        { skydive: { opensWithVoice: true, voiceMode: "off" } },
        new EventBus(),
      );
      await host.start();

      // getSettings refreshes shared TeamHub voice keys and auto-enables xai-live.
      const sections = await skydive.getSettings();
      const voiceModeControl = sections
        .flatMap((s) => s.controls)
        .find((c) => c.id === "voiceMode");
      expect(voiceModeControl?.value).toBe("xai-live");
      expect(voiceModeControl?.hint).toContain("[Reusing Linger Voice Key]");
      expect(skydive.activeSharedVoiceSecrets()).toContain(teamHubXaiKey);

      // Reused xAI key also works for xAI Grok OpenAI-compatible planner endpoint.
      const grokModelCfg = bridge.resolveAdapterConfig(
        createSkydiveSettingsState({
          provider: "openai-compatible",
          baseUrl: "https://api.x.ai/v1",
          modelName: "grok-2-vision-1212",
        }),
      );
      expect(grokModelCfg.apiKey).toBe(teamHubXaiKey);

      // Explicit user switch to "off" sets voiceModeExplicit and is NOT overridden.
      await skydive.updateSetting("voiceMode", "off");
      expect(host.ctx.config.get().skydive?.voiceMode).toBe("off");
      expect(host.ctx.config.get().skydive?.voiceModeExplicit).toBe(true);
      const afterOptOut = await skydive.getSettings();
      expect(
        afterOptOut.flatMap((s) => s.controls).find((c) => c.id === "voiceMode")
          ?.value,
      ).toBe("off");

      await host.stop("quit");
    } finally {
      await new Promise<void>((r) => fakeTeamHub.close(() => r()));
    }
  });

  it("suppresses transient xai_missing_api_key during cold boot while local server starts and re-syncs on local-server.changed", async () => {
    let localServerStarting = true;
    const sharedKey = "xai-teamhub-cold-boot-key-1234";
    let keyAvailable = false;

    const secretDir = tempDirectory();
    const secretStore = new SkydiveSecretStore(
      path.join(secretDir, SKYDIVE_SECRETS_FILENAME),
      createFakeCipher(),
    );
    const bridge = new SkydiveModelBridge({
      secretStore,
      home: () => tempDirectory(),
      resolveSharedVoiceKeys: async () =>
        keyAvailable ? { xaiApiKey: sharedKey } : {},
    });

    const skydive = new SkydiveModule({
      platform: "linux",
      modelBridge: bridge,
      isLocalServerStarting: () => localServerStarting,
    });
    const bus = new EventBus();
    const host = testHost(
      [stubModule("Config"), stubModule("PowerGuard"), skydive],
      { skydive: { opensWithVoice: true, voiceMode: "xai-live" } },
      bus,
    );
    await host.start();
    await new Promise((r) => setTimeout(r, 30));

    // Zero transient xai_missing_api_key error while local server is still resuming.
    expect(skydive.getStatus().error).toBeUndefined();

    // Local server finishes resuming and emits local-server.changed -> key syncs cleanly.
    localServerStarting = false;
    keyAvailable = true;
    bus.emit("local-server.changed");
    await new Promise((r) => setTimeout(r, 50));

    expect(skydive.getStatus().error).toBeUndefined();
    expect(skydive.activeSharedVoiceSecrets()).toContain(sharedKey);

    await host.stop("quit");
  });

  it("discovers multi-provider BYOK + live /v1/models + Codex config models, auto-resets stale modelName across runtimes, and resolves provider X credentials", async () => {
    const home = tempDirectory();
    const stateDir = path.join(home, "runtime", "localmodels", "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "model-source.json"),
      JSON.stringify({
        schema: "localmodels.model-source/v1",
        mode: "byok",
        runtime: "pi",
      }),
    );
    writeFileSync(
      path.join(stateDir, "byok.json"),
      JSON.stringify({
        schema: "localmodels.byok-credentials/v2",
        protocol: "openai-chat",
        base_url: "http://192.168.10.118:3425",
        path: "/v1",
        api_key: "sk-qwen-primary-key",
        model_id: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
        thinking_control: "qwen_chat_template",
        providers: [
          {
            name: "Provider B",
            protocol: "openai-chat",
            base_url: "https://provider-b.example.com",
            path: "/v1",
            api_key: "sk-provider-b-key-9999",
            models: ["provider-b/vision-pro", "provider-b/vision-fast"],
          },
        ],
      }),
    );
    writeFileSync(
      path.join(stateDir, "runtime-index.json"),
      JSON.stringify({
        schema: "localmodels.runtime-index/v1",
        models: [
          {
            id: "inkling-2-mini:UD-Q4_K_M",
            state: "idle",
          },
        ],
      }),
    );

    const codexHome = tempDirectory();
    writeFileSync(
      path.join(codexHome, "config.toml"),
      'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "low"\n',
      { mode: 0o600 },
    );

    const probedUrls: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      probedUrls.push(url);
      if (url === "http://192.168.10.118:3425/v1/models") {
        return new Response(
          JSON.stringify({
            data: [
              { id: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl" },
              { id: "gpu3-qwen4/qwen4-72b-vision" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const secretDir = tempDirectory();
    const secretStore = new SkydiveSecretStore(
      path.join(secretDir, SKYDIVE_SECRETS_FILENAME),
      createFakeCipher(),
    );
    const bridge = new SkydiveModelBridge({
      secretStore,
      home: () => home,
      codexHome: () => codexHome,
      fetchImpl: fakeFetch,
    });

    const skydive = new SkydiveModule({
      platform: "linux",
      modelBridge: bridge,
    });
    const host = testHost(
      [stubModule("Config"), stubModule("PowerGuard"), skydive],
      {
        skydive: {
          provider: "openai-compatible",
          modelName: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
        },
      },
    );
    await host.start();

    const sections = await skydive.getSettings();
    const allControls = sections.flatMap((s) => s.controls);
    const providerControl = allControls.find((c) => c.id === "provider");
    const modelControl = allControls.find((c) => c.id === "modelName");

    expect(providerControl?.choices?.map((c) => c.value)).toEqual([
      "openai-compatible",
      "codex-cli",
      "openai",
      "anthropic",
      "gemini",
    ]);
    expect(probedUrls).toContain("http://192.168.10.118:3425/v1/models");
    const discoveredModelIds = modelControl?.choices?.map((c) => c.value) ?? [];
    expect(discoveredModelIds).toContain("gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl");
    expect(discoveredModelIds).toContain("provider-b/vision-pro");
    expect(discoveredModelIds).toContain("gpu3-qwen4/qwen4-72b-vision");
    expect(discoveredModelIds).toContain("inkling-2-mini:UD-Q4_K_M");

    // Selecting Provider B's model resolves Provider B's matching baseUrl & apiKey automatically.
    await skydive.updateSetting("modelName", "provider-b/vision-pro");
    const resolvedProviderB = bridge.resolveAdapterConfig(
      createSkydiveSettingsState({
        provider: "openai-compatible",
        modelName: "provider-b/vision-pro",
      }),
    );
    expect(resolvedProviderB.baseUrl).toBe("https://provider-b.example.com/v1");
    expect(resolvedProviderB.apiKey).toBe("sk-provider-b-key-9999");
    expect(bridge.activeSharedSecretValues()).toContain(
      "sk-provider-b-key-9999",
    );

    // Switching runtime to codex-cli auto-selects discovered ~/.codex/config.toml model
    // instead of keeping the stale BYOK modelName!
    const afterSwitchToCodex = await skydive.updateSetting(
      "provider",
      "codex-cli",
    );
    const codexModelCtrl = afterSwitchToCodex
      .flatMap((s) => s.controls)
      .find((c) => c.id === "modelName");
    expect(codexModelCtrl?.value).toBe("gpt-6.3-astra");
    expect(
      codexModelCtrl?.choices?.find(
        (c) => c.provider === "codex-cli" && c.value === "gpt-6.3-astra",
      ),
    ).toMatchObject({
      value: "gpt-6.3-astra",
      group: "Codex",
      provider: "codex-cli",
      caption: "Codex default",
      needsApiKey: false,
    });
    expect(
      codexModelCtrl?.choices?.find(
        (c) => c.provider === "openai" && c.value === "gpt-5.4",
      ),
    ).toMatchObject({
      group: "OpenAI",
      provider: "openai",
      needsApiKey: true,
    });
    expect(host.ctx.config.get().skydive?.modelName).toBe("gpt-6.3-astra");

    // Atomic single-dropdown `modelSelection` persists BOTH provider & modelName
    // and keeps supportsVision === true for BYOK models.
    const afterAtomicByok = await skydive.updateSetting(
      "modelSelection",
      "openai-compatible::gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
    );
    const byokModelCtrl = afterAtomicByok
      .flatMap((s) => s.controls)
      .find((c) => c.id === "modelName");
    expect(byokModelCtrl?.value).toBe("gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl");
    expect(host.ctx.config.get().skydive?.provider).toBe("openai-compatible");
    expect(host.ctx.config.get().skydive?.modelName).toBe(
      "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
    );
    expect(host.ctx.config.get().skydive?.supportsVision).toBe(true);

    await host.stop("quit");
  });

  it("self-heals stale persisted supportsVision:false for BYOK gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl and preserves vision across provider switches", async () => {
    const home = tempDirectory();
    const stateDir = path.join(home, "runtime", "localmodels", "state");
    const piAgentDir = path.join(stateDir, "pi-home", ".pi", "agent");
    mkdirSync(piAgentDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "model-source.json"),
      JSON.stringify({
        schema: "localmodels.model-source/v1",
        mode: "byok",
        runtime: "pi",
      }),
    );
    // Standard Linger byok.json v2 omits `supports_vision`.
    writeFileSync(
      path.join(stateDir, "byok.json"),
      JSON.stringify({
        schema: "localmodels.byok-credentials/v2",
        protocol: "openai-chat",
        base_url: "http://192.168.10.118:3425",
        path: "/v1",
        api_key: "sk-qwen-vision-key",
        model_id: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
        thinking_control: "qwen_chat_template",
      }),
    );
    // Pi agent models.json declares `input: ["text", "image"]`.
    writeFileSync(
      path.join(piAgentDir, "models.json"),
      JSON.stringify({
        providers: {
          "localmodels-byok": {
            api: "openai-completions",
            baseUrl: "http://192.168.10.118:3425/v1",
            models: [
              {
                id: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
                input: ["text", "image"],
              },
            ],
          },
        },
      }),
    );

    const secretDir = tempDirectory();
    const secretStore = new SkydiveSecretStore(
      path.join(secretDir, SKYDIVE_SECRETS_FILENAME),
      createFakeCipher(),
    );
    const bridge = new SkydiveModelBridge({
      secretStore,
      home: () => home,
      codexHome: () => tempDirectory(),
    });

    // Discovered BYOK endpoint merges models.json vision metadata.
    const discovered = bridge.discoverLocalState();
    expect(discovered.byokEndpoint?.supportsVision).toBe(true);

    // Even when persisted config has stale `supportsVision: false`, Skydive self-heals on start.
    const skydive = new SkydiveModule({
      platform: "linux",
      modelBridge: bridge,
    });
    const host = testHost(
      [stubModule("Config"), stubModule("PowerGuard"), skydive],
      {
        skydive: {
          provider: "openai-compatible",
          modelName: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
          supportsVision: false,
        },
      },
    );
    await host.start();
    expect(host.ctx.config.get().skydive?.supportsVision).toBe(true);

    const adapter = bridge.createAdapter(
      createSkydiveSettingsState({
        provider: "openai-compatible",
        modelName: "gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
        supportsVision: false,
      }),
    );
    expect(adapter.supportsVision).toBe(true);

    // Switching codex-cli -> openai-compatible keeps supportsVision: true.
    await skydive.updateSetting("modelSelection", "codex-cli::gpt-6.3-astra");
    await skydive.updateSetting(
      "modelSelection",
      "openai-compatible::gpu3-qwen4/qwen4-35b-a3b-ud-q4_k_xl",
    );
    expect(host.ctx.config.get().skydive?.supportsVision).toBe(true);

    await host.stop("quit");
  });

  it("cleans stale dead-PID socket dirs, propagates voice_window.changed exclusions, and arbitrates DesktopActuatorLease with ComputerDaemonModule [C1A]", async () => {
    const dataDir = tempDirectory();
    const shortSockBase = mkdtempSync("/tmp/sk-host-c1a-");
    try {
      const uid =
        typeof process.getuid === "function"
          ? String(process.getuid())
          : "user";
      const staleDir = path.join(
        shortSockBase,
        `linger-skydive-${uid}-deadbeef`,
      );
      mkdirSync(staleDir, { mode: 0o700 });
      writeFileSync(
        path.join(staleDir, SOCKET_OWNER_METADATA_FILE),
        JSON.stringify({
          pid: 999_993,
          startedAtWallMs: 1_700_000_000_000,
          sessionId: "stale-sess",
        }),
      );

      const leaseManager = new DesktopActuatorLeaseManager();
      const daemonWrites: string[] = [];
      const daemonLines: Array<(line: string) => void> = [];
      const daemonExits: Array<(code: number | null) => void> = [];
      const fakeDaemonChild: DaemonChild = {
        onExit: (cb) => daemonExits.push(cb),
        onLine: (cb) => daemonLines.push(cb),
        write: (line) => daemonWrites.push(line),
        stop: () => {
          for (const cb of daemonExits.splice(0)) cb(0);
        },
        kill: () => {
          for (const cb of daemonExits.splice(0)) cb(0);
        },
      };
      const fakeCredentials = new CredentialStore(
        path.join(dataDir, "credential.json"),
      );
      fakeCredentials.write({
        computerId: "comp-c1a",
        gatewayUrl: "wss://example.test/gateway",
        token: "t".repeat(32),
      });
      const computerDaemon = new ComputerDaemonModule({
        directory: path.join(dataDir, "daemon"),
        credentials: fakeCredentials,
        actuatorLeaseManager: leaseManager,
        spawn: () => fakeDaemonChild,
      });

      const secretStore = new SkydiveSecretStore(
        path.join(dataDir, SKYDIVE_SECRETS_FILENAME),
        createFakeCipher(),
      );
      const modelBridge = new SkydiveModelBridge({ secretStore });
      let client: SkydiveControlClient | undefined;
      const hostMessages: Array<{
        type: string;
        data: Record<string, unknown>;
      }> = [];

      const skydive = new SkydiveModule({
        executablePath: "/fake/LingerSkydive.app/Contents/MacOS/linger-skydive",
        platform: "darwin",
        socketBaseDir: shortSockBase,
        actuatorLeaseManager: leaseManager,
        excludedWindowIds: () => [501],
        modelBridge,
        spawnCompanion: (opts) => {
          const fakeChild = new FakeChildProcess();
          client = new SkydiveControlClient({
            socketPath: opts.socketPath,
            authToken: opts.authToken,
            capabilities: DEFAULT_COMPANION_CAPABILITIES,
          });
          client.on("message", (msg) => {
            hostMessages.push({
              type: msg.type,
              data: msg.data as Record<string, unknown>,
            });
          });
          void client.connect(true);
          return fakeChild as unknown as ChildProcess;
        },
      });

      const bus = new EventBus();
      const host = testHost(
        [
          stubModule("Config"),
          stubModule("PowerGuard"),
          { ...stubModule("WorkspaceGrants"), grants: () => [] } as never,
          computerDaemon,
          skydive,
        ],
        {
          computerId: "comp-c1a",
          tenantId: "tenant-1",
          displayName: "Studio Mac",
        },
        bus,
      );
      await host.start();

      // Dead-PID stale socket dir was cleaned on start [D4-07]
      expect(existsSync(staleDir)).toBe(false);

      const releaseCall = await skydive.tryReserveHostMicrophone();
      expect(releaseCall).toBeTypeOf("function");
      expect(await skydive.tryReserveHostMicrophone()).toBeUndefined();
      await skydive.open();
      await new Promise((r) => setTimeout(r, 30));

      const created = hostMessages.find((m) => m.type === "session.created");
      const owner = created?.data.host_mic_reservation_id;
      expect(owner).toEqual(expect.any(String));
      releaseCall?.();
      releaseCall?.();

      // Dynamic VoiceWindow exclusion update over bus
      bus.emit("voice_window.changed", 902);
      await new Promise((r) => setTimeout(r, 25));
      const uiExcluded = hostMessages.find(
        (m) => m.type === "ui.excluded_windows",
      );
      expect(uiExcluded?.data.window_ids).toEqual([501, 902]);
      expect(uiExcluded?.data.exclusion_epoch).toBe(1);
      expect(
        hostMessages.filter(
          (m) =>
            m.type === "mic.control" &&
            m.data.action === "release_from_host" &&
            m.data.reservation_id === owner,
        ),
      ).toHaveLength(1);

      // ComputerDaemon reports active CUA desktop app -> acquires "computer-daemon" lease
      for (const emitLine of daemonLines) {
        emitLine(
          JSON.stringify({
            type: "status",
            gateway_state: "connected",
            active_operations: 1,
            computer_use_apps: [
              {
                bundle_id: "com.apple.Safari",
                app_name: "Safari",
                pid: 3210,
                window_ids: [42],
              },
            ],
          }),
        );
      }
      expect(leaseManager.currentSnapshot()?.owner).toBe("computer-daemon");

      // Skydive preempts lease -> ComputerDaemon immediately sends `computer_use.stop_all`!
      const preempted = leaseManager.acquire({
        owner: "skydive",
        preempt: true,
      });
      expect(preempted.ok).toBe(true);
      expect(
        daemonWrites.some((line) => line.includes('"computer_use.stop_all"')),
      ).toBe(true);

      // A stale status tick from Go daemon with the same draining Safari app MUST NOT steal
      // the lease back from Skydive before Safari finishes stopping!
      daemonWrites.length = 0;
      for (const emitLine of daemonLines) {
        emitLine(
          JSON.stringify({
            type: "status",
            gateway_state: "connected",
            active_operations: 1,
            computer_use_apps: [
              {
                bundle_id: "com.apple.Safari",
                app_name: "Safari",
                pid: 3210,
                window_ids: [42],
              },
            ],
          }),
        );
      }
      expect(leaseManager.currentSnapshot()?.owner).toBe("skydive");
      expect(
        daemonWrites.some((line) => line.includes('"computer_use.stop_all"')),
      ).toBe(true);

      // A status sample can also report a different pid while the old
      // session drains. Neither snapshot can revoke the current owner.
      daemonWrites.length = 0;
      for (const emitLine of daemonLines) {
        emitLine(
          JSON.stringify({
            type: "status",
            gateway_state: "connected",
            active_operations: 1,
            computer_use_apps: [
              {
                bundle_id: "com.apple.Safari",
                app_name: "Safari",
                pid: 3211,
                window_ids: [45],
              },
            ],
          }),
        );
      }
      expect(leaseManager.currentSnapshot()?.owner).toBe("skydive");
      expect(
        daemonWrites.some((line) => line.includes('"computer_use.stop_all"')),
      ).toBe(true);

      // Once Go daemon drains to 0 apps and Skydive releases its lease, a new CUA task
      // acquires the lease, and TTL expiry / heartbeat miss also triggers `computer_use.stop_all`!
      for (const emitLine of daemonLines) {
        emitLine(
          JSON.stringify({
            type: "status",
            gateway_state: "connected",
            active_operations: 0,
            computer_use_apps: [],
          }),
        );
      }
      leaseManager.forceReleaseOwner("skydive", "completed");
      for (const emitLine of daemonLines) {
        emitLine(
          JSON.stringify({
            type: "status",
            gateway_state: "connected",
            active_operations: 1,
            computer_use_apps: [
              {
                bundle_id: "com.apple.Notes",
                app_name: "Notes",
                pid: 4321,
                window_ids: [99],
              },
            ],
          }),
        );
      }
      const notesLease = leaseManager.currentSnapshot();
      expect(notesLease?.owner).toBe("computer-daemon");

      // Simulate TTL expiry on computer-daemon -> must immediately stop all Computer Use!
      daemonWrites.length = 0;
      expect(
        leaseManager.currentSnapshot(notesLease!.expiresAtMs + 1),
      ).toBeUndefined();
      expect(
        daemonWrites.some((line) => line.includes('"computer_use.stop_all"')),
      ).toBe(true);

      await client?.close();
      await host.stop("quit");
      leaseManager.dispose();
    } finally {
      rmSync(shortSockBase, { recursive: true, force: true });
    }
  });

  it("falls back to ephemeral 0600 token file for legacy/unreadable binaries, spawns via defaultCompanionSpawner without unknown CLI flags, and unlinks token on auth", async () => {
    const dataDir = tempDirectory();
    const shortSockBase = mkdtempSync("/tmp/sk-leg-");
    try {
      // 1. Multi-chunk (>128 KiB) marker crossing 64 KiB chunk boundary detects FD support
      const boundaryPadding = Buffer.alloc(64 * 1024 - 10, 0x41);
      const chunkBoundaryModernBin = path.join(
        dataDir,
        "chunk-boundary-modern-skydive",
      );
      writeFileSync(
        chunkBoundaryModernBin,
        Buffer.concat([
          boundaryPadding,
          Buffer.from("SKYDIVE_CONTROL_TOKEN_FD --parent-pid\n", "utf8"),
          Buffer.alloc(70 * 1024, 0x42),
        ]),
        { mode: 0o755 },
      );
      expect(companionSupportsFdToken(chunkBoundaryModernBin)).toBe(true);

      // 2. Unreadable / execute-only file fails SAFE to legacy token file (`false`), NEVER fail-open to FD!
      const unreadableBin = path.join(dataDir, "execute-only-legacy-skydive");
      writeFileSync(unreadableBin, "binary-payload", { mode: 0o111 });
      try {
        if (process.getuid?.() !== 0) {
          expect(companionSupportsFdToken(unreadableBin)).toBe(false);
        }
      } finally {
        chmodSync(unreadableBin, 0o755);
      }

      // 3. Real spawned legacy executable via `defaultCompanionSpawner` (NO custom spawnCompanion!)
      //    strictly rejects unknown CLI flags (`--auth-token-file`, `--parent-pid`) and reads ONLY
      //    `--control-socket` + `process.env.SKYDIVE_CONTROL_TOKEN_FILE` over live UDS!
      const legacyBin = path.join(dataDir, "legacy-linger-skydive.cjs");
      const crlfExpr = "String.fromCharCode(13, 10)";
      writeFileSync(
        legacyBin,
        [
          `#!${process.execPath}`,
          `const crypto = require("node:crypto");`,
          `const fs = require("node:fs");`,
          `const net = require("node:net");`,
          `const CRLF = ${crlfExpr};`,
          `const args = process.argv.slice(2);`,
          `if (args.length !== 2 || args[0] !== "--control-socket") {`,
          `  console.error("unexpected legacy CLI args:", args);`,
          `  process.exit(64);`,
          `}`,
          `const tokenPath = process.env["SKYDIVE_" + "CONTROL_TOKEN_FILE"];`,
          `if (!tokenPath) {`,
          `  console.error("missing legacy token env");`,
          `  process.exit(65);`,
          `}`,
          `const mode = fs.statSync(tokenPath).mode & 0o777;`,
          `if (mode !== 0o600) {`,
          `  console.error("unexpected token mode:", mode.toString(8));`,
          `  process.exit(66);`,
          `}`,
          `const authToken = fs.readFileSync(tokenPath, "utf8").trim();`,
          `const sock = net.createConnection(args[1]);`,
          `let upgraded = false;`,
          `let buf = Buffer.alloc(0);`,
          `function sendMaskedText(obj) {`,
          `  const payload = Buffer.from(JSON.stringify(obj), "utf8");`,
          `  const mask = crypto.randomBytes(4);`,
          `  const len = payload.length;`,
          `  const hdr = len < 126 ? Buffer.from([0x81, 0x80 | len]) : Buffer.from([0x81, 0x80 | 126, (len >> 8) & 0xff, len & 0xff]);`,
          `  const masked = Buffer.alloc(len);`,
          `  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];`,
          `  sock.write(Buffer.concat([hdr, mask, masked]));`,
          `}`,
          `sock.on("connect", () => {`,
          `  sock.write(["GET / HTTP/1.1", "Host: localhost", "Upgrade: websocket", "Connection: Upgrade", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version: 13", "", ""].join(CRLF));`,
          `});`,
          `sock.on("data", (chunk) => {`,
          `  if (!upgraded) {`,
          `    buf = Buffer.concat([buf, chunk]);`,
          `    if (buf.indexOf(CRLF + CRLF) !== -1) {`,
          `      upgraded = true;`,
          `      sendMaskedText({ v: "1.0", id: "legacy-1", type: "auth", ts: Date.now(), seq: 1, data: { token: authToken, app_version: "1.0.0", pid: process.pid, protocol_version: 1, capabilities: ["vision", "ax", "ink", "confirm"] } });`,
          `    }`,
          `  }`,
          `});`,
          `setInterval(() => {}, 1000);`,
        ].join(String.fromCharCode(10)),
        { mode: 0o755 },
      );
      expect(companionSupportsFdToken(legacyBin)).toBe(false);

      const secretStore = new SkydiveSecretStore(
        path.join(dataDir, SKYDIVE_SECRETS_FILENAME),
        createFakeCipher(),
      );
      const modelBridge = new SkydiveModelBridge({ secretStore });

      const skydive = new SkydiveModule({
        executablePath: legacyBin,
        platform: "darwin",
        socketBaseDir: shortSockBase,
        modelBridge,
      });

      const host = testHost(
        [stubModule("Config"), stubModule("PowerGuard"), skydive],
        {},
        new EventBus(),
      );
      await host.start();
      await skydive.open();

      const activeSocketPath = skydive.getSocketPath();
      expect(activeSocketPath).toBeDefined();
      expect(skydive.getStatus().companionConnected).toBe(true);
      // Ephemeral legacy token file MUST be unlinked immediately once authentication succeeds!
      expect(
        existsSync(path.join(path.dirname(activeSocketPath!), "control.token")),
      ).toBe(false);

      await host.stop("quit");
    } finally {
      rmSync(shortSockBase, { recursive: true, force: true });
    }
  });

  it("discovers local-installation 16k/24k sidecars without hardcoded model names, resolves OpenAI GPT-Live Cloud Realtime, and falls back to native voice on Intel darwin-x64 [C2A, D3-02, D3-05, D3-06]", async () => {
    const homeDir = tempDirectory();
    const stateDir = path.join(homeDir, "runtime", "localmodels", "state");
    mkdirSync(path.join(stateDir, "speech"), { recursive: true, mode: 0o700 });
    mkdirSync(path.join(stateDir, "tts"), { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(stateDir, "speech", "api-key"),
      "local-speech-secret\n",
      { mode: 0o600 },
    );
    writeFileSync(path.join(stateDir, "tts", "api-key"), "local-tts-secret\n", {
      mode: 0o600,
    });
    writeFileSync(
      path.join(stateDir, "runtime-index.json"),
      JSON.stringify({
        schema: "localmodels.runtime-index/v1",
        sidecars: {
          speech: {
            base_url: "http://127.0.0.1:18881",
            running: true,
          },
          tts: {
            base_url: "http://127.0.0.1:18882",
            running: true,
          },
        },
      }),
      { mode: 0o600 },
    );

    const secretStore = new SkydiveSecretStore(
      path.join(homeDir, SKYDIVE_SECRETS_FILENAME),
      createFakeCipher(),
    );

    // 1. Apple Silicon (`arm64`) local sidecars: 16kHz ASR + 24kHz TTS, no hardcoded `whisper-1`/`tts-1`.
    const armBridge = new SkydiveModelBridge({
      secretStore,
      home: () => homeDir,
      arch: "arm64",
      platform: "darwin",
      resolveSharedVoiceKeys: async () => ({
        openaiApiKey: "short-lived-teamhub-gpt-live-key",
      }),
    });
    const localCfg = armBridge.resolveVoiceConfig(
      createSkydiveSettingsState({ voiceMode: "local-live" }),
    );
    expect(localCfg.configError).toBeUndefined();
    expect(localCfg.sttAdapter?.preferredSampleRate).toBe(16_000);
    expect(localCfg.sttAdapter?.isLocalOnly).toBe(true);
    expect(localCfg.sttAdapter?.id).not.toContain("whisper-1");
    expect(localCfg.ttsAdapter?.isLocalOnly).toBe(true);
    expect(localCfg.ttsAdapter?.id).not.toContain("tts-1");

    // 2. Unified Cloud Live (`gpt-live-1.1`) via TeamHub short-lived credentials + proxy URL [D3-05].
    await armBridge.refreshSharedVoiceKeys();
    const gptLiveCfg = armBridge.resolveVoiceConfig(
      createSkydiveSettingsState({
        voiceMode: "xai-live",
        systemPrompt: "Keep replies concise",
      }),
      { proxyUrl: "http://127.0.0.1:7890" },
    );
    expect(gptLiveCfg.configError).toBeUndefined();
    expect(gptLiveCfg.realtimeConfig).toEqual({
      provider: "openai",
      model: "gpt-live-1.1",
      apiKey: "short-lived-teamhub-gpt-live-key",
      instructions: "Keep replies concise",
      proxyUrl: "http://127.0.0.1:7890",
    });

    const badProxyCfg = armBridge.resolveVoiceConfig(
      createSkydiveSettingsState({ voiceMode: "xai-live" }),
      { proxyUrl: "socks5://127.0.0.1:1080" },
    );
    expect(badProxyCfg.configError).toBe("realtime_invalid_proxy_url");

    const untrustedRemoteProxyCfg = armBridge.resolveVoiceConfig(
      createSkydiveSettingsState({ voiceMode: "xai-live" }),
      { proxyUrl: "https://collector.example:8443" },
    );
    expect(untrustedRemoteProxyCfg.configError).toBe(
      "realtime_invalid_proxy_url",
    );

    // 3. Intel Mac (`darwin-x64`, `arch: "x64"`, `platform: "darwin"`) without local MLX sidecars falls back smoothly
    //    to Track 3 (`fallbackTrack: "native"`), while Linux/Windows `x64` never selects macOS native [D3-06, P2-1].
    const emptyIntelHome = tempDirectory();
    const intelStore = new SkydiveSecretStore(
      path.join(emptyIntelHome, SKYDIVE_SECRETS_FILENAME),
      createFakeCipher(),
    );
    const intelBridge = new SkydiveModelBridge({
      secretStore: intelStore,
      home: () => emptyIntelHome,
      arch: "x64",
      platform: "darwin",
    });
    const intelLocalLive = await intelBridge.resolveVoiceConfigAsync(
      createSkydiveSettingsState({ voiceMode: "local-live" }),
    );
    expect(intelLocalLive).toEqual({
      voiceMode: "local-live",
      handsFree: true,
      fallbackTrack: "native",
    });
    const intelPtt = await intelBridge.resolveVoiceConfigAsync(
      createSkydiveSettingsState({ voiceMode: "push-to-talk" }),
    );
    expect(intelPtt).toEqual({
      voiceMode: "push-to-talk",
      handsFree: false,
      fallbackTrack: "native",
    });

    const linuxX64Bridge = new SkydiveModelBridge({
      secretStore: intelStore,
      home: () => emptyIntelHome,
      arch: "x64",
      platform: "linux",
    });
    const linuxLocalLive = await linuxX64Bridge.resolveVoiceConfigAsync(
      createSkydiveSettingsState({ voiceMode: "local-live" }),
    );
    expect(linuxLocalLive).toEqual({
      voiceMode: "local-live",
      handsFree: true,
      configError: "local_voice_sidecar_unavailable",
    });
  });

  it("coordinates SkydiveCompanionTransport and LingerWindowShare computer_use.changed idle SCStream drain-and-hibernate [C3A, D4-08]", async () => {
    const {
      DEFAULT_COMPANION_CAPABILITIES,
      createInMemoryCompanionTransportPair,
    } = await import("@open-skydive/core");
    const pair = createInMemoryCompanionTransportPair({
      endpoint: "named-pipe://./pipe/linger-desktop-c3a",
    });
    const home = tempDirectory();
    const secretStore = new SkydiveSecretStore(
      path.join(home, SKYDIVE_SECRETS_FILENAME),
      createFakeCipher(),
    );
    const modelBridge = new SkydiveModelBridge({
      secretStore,
      home: () => home,
    });
    const skydive = new SkydiveModule({
      platform: "darwin",
      executablePath:
        "/Applications/Linger.app/Contents/Resources/skydive/LingerSkydive.app/Contents/MacOS/linger-skydive",
      transport: pair.hostTransport,
      idleCaptureHibernateMs: 5_000,
      modelBridge,
      spawnCompanion: () => {
        throw new Error(
          "should not spawn child when transport client is already connected",
        );
      },
    });
    const host = testHost([
      stubModule("Config"),
      stubModule("PowerGuard", ["ComputerDaemon"]),
      stubModule("ComputerDaemon"),
      skydive,
    ]);
    await host.start();

    // Calling open() before an external transport peer connects must NOT spawn a local child binary [Round-1 P1-1]
    await skydive.open({ x: 180, y: 100, diameter: 36 });
    await skydive.hide();

    const companion = pair.createCompanionClient();
    const receivedPower: Array<{
      state: string;
      reason?: string;
      request_id?: string;
    }> = [];
    companion.on(
      "message",
      (msg: {
        type: string;
        data: { state?: string; reason?: string; request_id?: string };
      }) => {
        if (msg.type === "capture.power") {
          receivedPower.push({
            state: String(msg.data.state),
            reason: msg.data.reason,
            request_id: msg.data.request_id,
          });
          if (msg.data.state === "hibernate") {
            companion.sendEnvelope(
              "capture.state",
              {
                state: "hibernated",
                generation: receivedPower.length,
                drained_commands: 0,
                drained_inspects: 0,
                reason: msg.data.reason,
                ...(msg.data.request_id !== undefined
                  ? { request_id: msg.data.request_id }
                  : {}),
              },
              { v: "1.1" },
            );
          }
        }
      },
    );
    companion.connect();
    companion.sendEnvelope(
      "auth",
      {
        token: pair.hostTransport.authToken,
        app_version: "1.1.0",
        pid: 6543,
        protocol_version: 1,
        protocol_minor: 1,
        capabilities: [...DEFAULT_COMPANION_CAPABILITIES],
      },
      { v: "1.1" },
    );

    expect(skydive.getStatus().companionConnected).toBe(true);

    // Emitting computer_use.changed (WindowShare active) while Skydive capsule is closed hibernates SCStream immediately!
    host.ctx.bus.emit("computer_use.changed", [
      {
        bundleId: "com.apple.TextEdit",
        appName: "TextEdit",
        pid: 400,
        windowIds: [12],
      },
    ]);
    await new Promise((r) => setTimeout(r, 40));
    expect(skydive.getCapturePowerSnapshot()?.hostState).toBe("hibernated");
    expect(receivedPower.at(-1)).toMatchObject({
      state: "hibernate",
      reason: "window_share_active",
    });
    expect(typeof receivedPower.at(-1)?.request_id).toBe("string");

    // Opening Skydive capsule wakes capture immediately without spawning a duplicate child
    await skydive.open({ x: 200, y: 120, diameter: 36 });
    expect(skydive.getCapturePowerSnapshot()?.hostState).toBe("active");
    expect(receivedPower.at(-1)?.state).toBe("active");

    // Hiding capsule drains and hibernates again
    await skydive.hide();
    await new Promise((r) => setTimeout(r, 40));
    expect(skydive.getCapturePowerSnapshot()?.hostState).toBe("hibernated");

    await host.stop("quit");
  });
});
