import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  SkydiveControlClient,
  createSkydiveSettingsState,
  type SkydivePermissionsStatus,
  type SkydiveSettingsSection,
} from "@open-skydive/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface ElectronMenuTemplateItem {
  readonly label?: string;
  readonly type?: string;
  readonly click?: () => void;
  readonly submenu?: readonly ElectronMenuTemplateItem[];
}

const electronMockState = await vi.hoisted(async () => {
  const { createCipheriv, createDecipheriv, randomBytes } =
    await import("node:crypto");
  const { EventEmitter } = await import("node:events");
  const handlers = new Map<
    string,
    (event: unknown, ...args: unknown[]) => unknown
  >();
  const trays: MockTray[] = [];
  const aesKey = randomBytes(32);

  class MockTray extends EventEmitter {
    readonly setToolTip = vi.fn();
    readonly setImage = vi.fn();
    readonly setContextMenu = vi.fn((menu: unknown) => {
      this.lastMenu = menu as {
        readonly template: readonly ElectronMenuTemplateItem[];
      };
    });
    readonly destroy = vi.fn();
    lastMenu:
      | { readonly template: readonly ElectronMenuTemplateItem[] }
      | undefined;

    constructor() {
      super();
      trays.push(this);
    }
  }

  return {
    EventEmitter,
    handlers,
    trays,
    MockTray,
    focusApp: vi.fn(),
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (plainText: string) => {
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", aesKey, iv);
        const ciphertext = Buffer.concat([
          cipher.update(plainText, "utf8"),
          cipher.final(),
        ]);
        const tag = cipher.getAuthTag();
        return Buffer.concat([iv, tag, ciphertext]);
      },
      decryptString: (encrypted: Buffer) => {
        const iv = encrypted.subarray(0, 12);
        const tag = encrypted.subarray(12, 28);
        const ciphertext = encrypted.subarray(28);
        const decipher = createDecipheriv("aes-256-gcm", aesKey, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([
          decipher.update(ciphertext),
          decipher.final(),
        ]).toString("utf8");
      },
    },
  };
});

vi.mock("electron", () => ({
  app: {
    focus: electronMockState.focusApp,
    getVersion: () => "0.16.20",
    commandLine: {
      getSwitchValue: () => "",
    },
  },
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: unknown, ...args: unknown[]) => unknown,
    ) => electronMockState.handlers.set(channel, handler),
    removeHandler: (channel: string) =>
      electronMockState.handlers.delete(channel),
  },
  Menu: {
    buildFromTemplate: (template: readonly ElectronMenuTemplateItem[]) => ({
      template,
    }),
  },
  Tray: electronMockState.MockTray,
  dialog: { showMessageBox: vi.fn() },
  nativeImage: {
    createEmpty: () => ({
      addRepresentation: vi.fn(),
      setTemplateImage: vi.fn(),
    }),
  },
  nativeTheme: Object.assign(new electronMockState.EventEmitter(), {
    shouldUseDarkColors: false,
  }),
  safeStorage: electronMockState.safeStorage,
}));

vi.mock("./tray-icon.js", () => ({
  renderTrayIcon: () => Buffer.alloc(16),
  renderComputerUseBadgeIcon: () => Buffer.alloc(16),
}));

import {
  IPC,
  type SkydiveDryRunResult,
  type SkydiveStatus,
} from "../shared/api.js";
import { ConfigStore } from "./config.js";
import type { ComputerUseApp } from "./computer-daemon.js";
import { DesktopIpcModule } from "./desktop-ipc.js";
import { LanguageModule } from "./language.js";
import { EventBus, ModuleHost } from "./modules.js";
import { SkydiveModule, resolveSkydiveExecutablePath } from "./skydive.js";
import {
  SKYDIVE_SECRETS_FILENAME,
  SkydiveModelBridge,
  SkydiveSecretStore,
} from "./skydive-model-bridge.js";
import {
  silentLog,
  stubModule,
  tempDirectory,
  testHost,
} from "./test-support.js";
import { TrayModule } from "./tray.js";

const SERVER_URL = "http://localhost:3000";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUILT_MAIN_DIR = path.resolve(HERE, "../../dist/main");
const IS_DARWIN = process.platform === "darwin";

function resolveBuiltSkydiveBinary(): string {
  const resolved = resolveSkydiveExecutablePath({
    isPackaged: false,
    mainDir: BUILT_MAIN_DIR,
    platform: process.platform,
    arch: process.arch,
  });
  if (!resolved) {
    throw new Error(
      `Unsupported platform for LingerSkydive.app binary: ${process.platform}-${process.arch}`,
    );
  }
  return resolved;
}

function assertSkydiveBinaryPresentOnDarwin(): string {
  const binPath = resolveBuiltSkydiveBinary();
  if (!existsSync(binPath)) {
    const buildDaemonScript = path.resolve(
      HERE,
      "../../scripts/build-daemon.mjs",
    );
    execFileSync(
      process.execPath,
      [buildDaemonScript, "--target", `${process.platform}-${process.arch}`],
      {
        cwd: path.resolve(HERE, "../.."),
        stdio: "inherit",
      },
    );
  }
  if (!existsSync(binPath)) {
    throw new Error(
      `Compiled LingerSkydive.app binary not found at ${binPath}. Run "pnpm --filter @linger/desktop build" before running integration tests.`,
    );
  }
  const mode = statSync(binPath).mode & 0o777;
  expect(mode & 0o111).toBeGreaterThan(0);
  return binPath;
}

function findMenuItem(
  items: readonly ElectronMenuTemplateItem[],
  label: string,
): ElectronMenuTemplateItem | undefined {
  for (const item of items) {
    if (item.label === label) return item;
    if (item.submenu) {
      const nested = findMenuItem(item.submenu, label);
      if (nested) return nested;
    }
  }
  return undefined;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") {
      return false;
    }
    return true;
  }
}

async function waitForWebSocketClose(
  client: SkydiveControlClient,
  timeoutMs: number,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let closeCode = 1006;
    const timer = setTimeout(() => {
      client.off("serverClose", onServerClose);
      client.off("close", onClose);
      reject(
        new Error(`Timed out waiting for socket close after ${timeoutMs}ms`),
      );
    }, timeoutMs);
    timer.unref();

    const onServerClose = (code: number): void => {
      closeCode = code;
    };
    const onClose = (): void => {
      clearTimeout(timer);
      client.off("serverClose", onServerClose);
      resolve(closeCode);
    };
    client.once("serverClose", onServerClose);
    client.once("close", onClose);
  });
}

async function openRawWebSocketWithoutAuth(socketPath: string): Promise<{
  readonly closeCode: Promise<number>;
  readonly destroy: () => void;
}> {
  const socket = net.createConnection(socketPath);
  const closeCode = new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("Silent unauthenticated client was not closed in time"));
    }, 6_500);
    timer.unref();

    let upgraded = false;
    let buf: Buffer = Buffer.alloc(0);
    let parsedCloseCode = 1006;

    socket.on("data", (chunk: Buffer) => {
      buf = buf.byteLength === 0 ? chunk : Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const headerEnd = buf.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const head = buf.subarray(0, headerEnd).toString("utf8");
        if (!head.includes("101")) {
          clearTimeout(timer);
          reject(new Error(`Expected 101 upgrade, got: ${head}`));
          return;
        }
        upgraded = true;
        buf = buf.subarray(headerEnd + 4);
      }
      if (upgraded && buf.byteLength >= 4 && (buf[0]! & 0x0f) === 0x8) {
        const len = buf[1]! & 0x7f;
        if (len >= 2 && buf.byteLength >= 4) {
          parsedCloseCode = buf.readUInt16BE(2);
        }
      }
    });

    socket.once("close", () => {
      clearTimeout(timer);
      resolve(parsedCloseCode);
    });
    socket.once("error", () => {
      // Socket teardown after server close frame is expected.
    });
  });

  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.write(
        "GET /control HTTP/1.1\r\n" +
          "Host: localhost\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
          "Sec-WebSocket-Version: 13\r\n" +
          "\r\n",
      );
      resolve();
    });
  });

  return {
    closeCode,
    destroy: () => {
      if (!socket.destroyed) socket.destroy();
    },
  };
}

describe("Skydive End-to-End Integration", () => {
  const activeHosts: ModuleHost[] = [];

  beforeEach(() => {
    electronMockState.handlers.clear();
    electronMockState.trays.length = 0;
    electronMockState.focusApp.mockClear();
  });

  afterEach(async () => {
    while (activeHosts.length > 0) {
      const host = activeHosts.pop()!;
      await host.stop("quit").catch(() => undefined);
    }
  });

  it.skipIf(!IS_DARWIN)(
    "enforces 0700 socket dir, 0600 token unlink, UDS auth rejection/timeout, single-client lock, real LingerSkydive.app handshake, and <2000ms teardown",
    async () => {
      const binaryPath = assertSkydiveBinaryPresentOnDarwin();
      const userData = tempDirectory();
      const secretStore = new SkydiveSecretStore(
        path.join(userData, SKYDIVE_SECRETS_FILENAME),
        electronMockState.safeStorage,
      );
      const modelBridge = new SkydiveModelBridge({ secretStore });

      let spawnedChild: ChildProcess | undefined;
      let spawnedPid: number | undefined;
      let observedTokenFile = "";
      let observedTokenMode: number | undefined;

      const skydive = new SkydiveModule({
        executablePath: binaryPath,
        platform: "darwin",
        modelBridge,
        spawnCompanion: (opts) => {
          observedTokenFile = opts.tokenFile;
          observedTokenMode = statSync(opts.tokenFile).mode & 0o777;
          const child = spawn(
            opts.executablePath,
            ["--control-socket", opts.socketPath],
            {
              env: {
                ...process.env,
                SKYDIVE_CONTROL_SOCKET: opts.socketPath,
                SKYDIVE_CONTROL_TOKEN_FILE: opts.tokenFile,
              },
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          spawnedChild = child;
          spawnedPid = child.pid;
          return child;
        },
      });

      const host = testHost([
        stubModule("Config"),
        stubModule("PowerGuard"),
        skydive,
      ]);
      activeHosts.push(host);
      await host.start();

      const socketPath = skydive.getSocketPath();
      expect(socketPath).toBeDefined();
      const socketDir = path.dirname(socketPath!);
      expect(Buffer.byteLength(socketPath!, "utf8")).toBeLessThanOrEqual(104);

      const dirStat = lstatSync(socketDir);
      expect(dirStat.isDirectory()).toBe(true);
      expect(dirStat.isSymbolicLink()).toBe(false);
      expect(dirStat.mode & 0o777).toBe(0o700);
      if (typeof process.getuid === "function") {
        expect(dirStat.uid).toBe(process.getuid());
      }

      // Wrong token must be rejected immediately.
      const wrongTokenClient = new SkydiveControlClient({
        socketPath: socketPath!,
        authToken: "0".repeat(64),
      });
      const wrongTokenClose = waitForWebSocketClose(wrongTokenClient, 2_000);
      await wrongTokenClient.connect(true);
      expect(await wrongTokenClose).toBe(4003);
      await wrongTokenClient.close();

      // Missing auth frame (sending non-auth message first) must be rejected immediately.
      const nonAuthClient = new SkydiveControlClient({
        socketPath: socketPath!,
      });
      const nonAuthClose = waitForWebSocketClose(nonAuthClient, 2_000);
      await nonAuthClient.connect(false);
      nonAuthClient.sendJson("launcher.state", {
        visible: true,
        working: false,
        state: "idle",
        settings_ready: true,
      });
      expect(await nonAuthClose).toBe(4003);
      await nonAuthClient.close();

      // Silent unauthenticated WebSocket client must be closed within the 5s auth timeout.
      const silentStart = Date.now();
      const silentClient = await openRawWebSocketWithoutAuth(socketPath!);
      try {
        const silentCode = await silentClient.closeCode;
        expect(silentCode).toBe(4001);
        expect(Date.now() - silentStart).toBeLessThan(6_500);
      } finally {
        silentClient.destroy();
      }

      // Real compiled LingerSkydive.app launch, token unlink, auth, session.created, and permissions.
      await skydive.open({ x: 80, y: 100, diameter: 28 });
      expect(observedTokenMode).toBe(0o600);
      expect(observedTokenFile).not.toBe("");
      expect(spawnedPid).toBeGreaterThan(0);

      await vi.waitFor(
        () => {
          expect(existsSync(observedTokenFile)).toBe(false);
        },
        { timeout: 2_000 },
      );

      expect(skydive.getStatus()).toMatchObject({
        available: true,
        enabled: true,
        companionConnected: true,
        state: "visible",
      });

      const perms = await skydive.getPermissions();
      expect(["granted", "denied", "not_determined"]).toContain(
        perms.screen_recording,
      );
      expect(["granted", "denied"]).toContain(perms.accessibility);
      expect(["granted", "denied", "not_determined"]).toContain(
        perms.microphone,
      );
      expect(typeof perms.relaunch_required).toBe("boolean");

      // Second concurrent client attempting to connect after companion auth must be rejected immediately.
      const concurrentClient = new SkydiveControlClient({
        socketPath: socketPath!,
        authToken: "f".repeat(64),
      });
      await expect(concurrentClient.connect(true)).rejects.toThrow();
      await concurrentClient.close();

      // Bounded teardown (< 2000ms) terminates the real child process and removes socket dir.
      const stopStart = Date.now();
      await host.stop("quit");
      activeHosts.pop();
      const stopElapsed = Date.now() - stopStart;

      expect(stopElapsed).toBeLessThan(2_000);
      expect(
        spawnedChild?.exitCode !== null || spawnedChild?.signalCode !== null,
      ).toBe(true);
      await vi.waitFor(
        () => {
          expect(isProcessAlive(spawnedPid!)).toBe(false);
        },
        { timeout: 1_500 },
      );
      expect(existsSync(socketDir)).toBe(false);
    },
    15_000,
  );

  it("enforces DesktopIpcModule handleMainFrame security, persists settings & 0600 safeStorage secrets, runs dry-run, and integrates Tray stop-all-computer-use", async () => {
    const skydiveBin = IS_DARWIN
      ? assertSkydiveBinaryPresentOnDarwin()
      : undefined;

    const userData = tempDirectory();
    const configPath = path.join(userData, "config.json");
    const secretFile = path.join(userData, SKYDIVE_SECRETS_FILENAME);
    const configStore = new ConfigStore(configPath, {
      serverUrl: SERVER_URL,
    });
    const secretStore = new SkydiveSecretStore(
      secretFile,
      electronMockState.safeStorage,
    );
    const modelBridge = new SkydiveModelBridge({
      secretStore,
      home: () => undefined,
    });

    const skydive = new SkydiveModule({
      executablePath: skydiveBin,
      platform: process.platform,
      modelBridge,
    });

    let activeComputerUseApps: ComputerUseApp[] = [];
    const stopAllComputerUse = vi.fn(() => {
      activeComputerUseApps = [];
    });
    const daemon = {
      ...stubModule("ComputerDaemon"),
      connection: () => "online",
      state: () => "ready",
      running: () => activeComputerUseApps.length,
      computerUseApps: () => activeComputerUseApps,
      stopAllComputerUse,
    };

    const send = vi.fn();
    const mainFrame = { origin: SERVER_URL };
    const subFrame = { origin: SERVER_URL };
    const webContents = { send, mainFrame };
    const otherContents = { send: vi.fn(), mainFrame };
    const windows = {
      ...stubModule("WindowManager"),
      webContents: () => webContents,
      show: vi.fn(),
    };

    const bus = new EventBus();
    const tray = new TrayModule({ quit: vi.fn() });
    const ipc = new DesktopIpcModule({
      defaultDisplayName: "Integration Mac",
      skydive: true,
    });

    const host = new ModuleHost(
      [
        stubModule("Config"),
        new LanguageModule({ systemLanguages: () => ["en-US"] }),
        stubModule("Enrollment"),
        {
          ...stubModule("PowerGuard"),
          alwaysOn: () => false,
          active: () => false,
          setAlwaysOn: vi.fn(),
        } as never,
        daemon as never,
        {
          ...stubModule("Status"),
          current: () => ({ tone: "ready", label: "Ready" }),
        } as never,
        windows as never,
        stubModule("WorkspaceGrants"),
        {
          ...stubModule("Updater"),
          state: () => ({ kind: "idle" }),
        } as never,
        {
          ...stubModule("Diagnostics"),
          uploadUrl: () => undefined,
          save: vi.fn(),
        } as never,
        {
          ...stubModule("SetupWindow"),
          showApp: vi.fn(),
        } as never,
        stubModule("LocalServer"),
        skydive,
        tray,
        ipc,
      ],
      { config: configStore, log: silentLog, bus },
    );
    activeHosts.push(host);
    await host.start();

    const invoke = (
      channel: string,
      opts: {
        readonly sender?: unknown;
        readonly senderFrame?: unknown;
      },
      ...args: unknown[]
    ): unknown => {
      const handler = electronMockState.handlers.get(channel);
      if (!handler) {
        throw new Error(`No handler registered for IPC channel ${channel}`);
      }
      return handler(
        {
          sender: opts.sender ?? webContents,
          senderFrame: opts.senderFrame ?? mainFrame,
        },
        ...args,
      );
    };

    // 1. Fail-closed handleMainFrame enforcement across all skydive IPC channels.
    const skydiveChannels = [
      IPC.skydiveStatus,
      IPC.skydiveOpen,
      IPC.skydiveHide,
      IPC.skydiveStop,
      IPC.skydiveSettingsGet,
      IPC.skydiveSettingsUpdate,
      IPC.skydiveSecretSet,
      IPC.skydivePermissionsGet,
      IPC.skydivePermissionsRequest,
      IPC.skydiveDryRunCheck,
    ];
    for (const channel of skydiveChannels) {
      expect(() => invoke(channel, { senderFrame: subFrame })).toThrow(
        "Not allowed",
      );
      expect(() =>
        invoke(channel, {
          senderFrame: { origin: "https://evil.example.com" },
        }),
      ).toThrow("Not allowed");
      expect(() => invoke(channel, { sender: otherContents })).toThrow(
        "Not allowed",
      );
    }

    // 2. Authorized main-frame settings get/update & config persistence.
    const initialSections = (await invoke(
      IPC.skydiveSettingsGet,
      {},
    )) as readonly SkydiveSettingsSection[];
    const initialMode = initialSections
      .flatMap((s) => s.controls)
      .find((c) => c.id === "mode")?.value;
    expect(initialMode).toBe("drive");

    const updatedSections = (await invoke(
      IPC.skydiveSettingsUpdate,
      {},
      "mode",
      "guide",
    )) as readonly SkydiveSettingsSection[];
    expect(
      updatedSections.flatMap((s) => s.controls).find((c) => c.id === "mode")
        ?.value,
    ).toBe("guide");

    const persistedSections = (await invoke(
      IPC.skydiveSettingsGet,
      {},
    )) as readonly SkydiveSettingsSection[];
    expect(
      persistedSections.flatMap((s) => s.controls).find((c) => c.id === "mode")
        ?.value,
    ).toBe("guide");

    const reloadedConfig = new ConfigStore(configPath);
    expect(reloadedConfig.get().skydive?.mode).toBe("guide");

    // 3. Authorized main-frame safeStorage secret persistence at 0600 without plaintext leak.
    await invoke(
      IPC.skydiveSecretSet,
      {},
      "openai",
      "sk-integration-secret-42",
    );
    expect(existsSync(secretFile)).toBe(true);
    expect(statSync(secretFile).mode & 0o777).toBe(0o600);
    const rawCipherBytes = readFileSync(secretFile, "utf8");
    expect(rawCipherBytes).not.toContain("sk-integration-secret-42");

    const reloadedSecretStore = new SkydiveSecretStore(
      secretFile,
      electronMockState.safeStorage,
    );
    expect(reloadedSecretStore.getSecret("openai")).toBe(
      "sk-integration-secret-42",
    );
    const resolvedOpenAi = modelBridge.resolveAdapterConfig(
      createSkydiveSettingsState({
        mode: "guide",
        provider: "openai",
        modelName: "gpt-4.1",
        supportsVision: true,
      }),
    );
    expect(resolvedOpenAi.apiKey).toBe("sk-integration-secret-42");

    // 4. Dry-run check via IPC using fake adapter.
    const dryRunResult = (await invoke(
      IPC.skydiveDryRunCheck,
      {},
      "Smoke dry-run prompt",
    )) as SkydiveDryRunResult;
    expect(dryRunResult.ok).toBe(true);
    expect(dryRunResult.commands.length).toBeGreaterThan(0);

    // 5. Permissions query + real binary open + Tray stop-all-computer-use on darwin.
    if (IS_DARWIN) {
      await invoke(IPC.skydiveOpen, {}, { x: 48, y: 64, diameter: 28 });
      const statusAfterOpen = (await invoke(
        IPC.skydiveStatus,
        {},
      )) as SkydiveStatus;
      expect(statusAfterOpen).toMatchObject({
        available: true,
        companionConnected: true,
        state: "visible",
      });

      const perms = (await invoke(
        IPC.skydivePermissionsGet,
        {},
      )) as SkydivePermissionsStatus;
      expect(["granted", "denied", "not_determined"]).toContain(
        perms.screen_recording,
      );
      expect(["granted", "denied"]).toContain(perms.accessibility);

      const trayInstance = electronMockState.trays[0];
      expect(trayInstance).toBeDefined();
      await vi.waitFor(
        () => {
          expect(
            findMenuItem(
              trayInstance!.lastMenu?.template ?? [],
              "Hide Skydive",
            ),
          ).toBeDefined();
        },
        { timeout: 2_000 },
      );

      // Simulate active computer-use apps so Tray exposes "Stop All Computer Use".
      activeComputerUseApps = [
        {
          appName: "Safari",
          bundleId: "com.apple.Safari",
          pid: 1001,
          windowIds: [11],
        },
        {
          appName: "Notes",
          bundleId: "com.apple.Notes",
          pid: 1002,
          windowIds: [12],
        },
      ];
      bus.emit("computer_use.changed", activeComputerUseApps);

      const stopAllItem = findMenuItem(
        trayInstance!.lastMenu?.template ?? [],
        "Stop All Computer Use",
      );
      expect(stopAllItem?.click).toBeTypeOf("function");
      stopAllItem!.click!();

      expect(stopAllComputerUse).toHaveBeenCalledOnce();
      await vi.waitFor(
        () => {
          expect(skydive.getStatus().companionConnected).toBe(true);
          expect(skydive.getStatus().state).toBe("closed");
        },
        { timeout: 3_000 },
      );
      expect(
        findMenuItem(trayInstance!.lastMenu?.template ?? [], "Open Skydive"),
      ).toBeDefined();
    } else {
      const perms = (await invoke(
        IPC.skydivePermissionsGet,
        {},
      )) as SkydivePermissionsStatus;
      expect(typeof perms.relaunch_required).toBe("boolean");
    }

    const stopStart = Date.now();
    await host.stop("quit");
    activeHosts.pop();
    expect(Date.now() - stopStart).toBeLessThan(2_000);
  }, 15_000);
});
