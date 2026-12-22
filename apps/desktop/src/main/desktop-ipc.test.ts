import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  IPC,
  type DesktopChangelogFeed,
  type DesktopSettings,
} from "../shared/api.js";
import type { BundleUpdaterState } from "./bundle-updater.js";
import type { ChangelogReader } from "./changelog.js";
import type { DesktopConfig } from "./config.js";
import type { ReleaseOrchestratorModule } from "./release-orchestrator.js";
import type { SetupTelemetryHost } from "./setup-telemetry.js";
import type { UpdateState } from "./updater.js";

const handlers = vi.hoisted(
  () => new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
);
const focusApp = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({
  app: { focus: focusApp },
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: unknown, ...args: unknown[]) => unknown,
    ) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

const { DesktopIpcModule } = await import("./desktop-ipc.js");
const { LanguageModule } = await import("./language.js");
const { EventBus } = await import("./modules.js");
const { stubModule, testHost } = await import("./test-support.js");

const SERVER = "http://localhost:3000";
const PASSWORD = "a-private-password";

type OrchestratorState = ReturnType<ReleaseOrchestratorModule["state"]>;

const fixture = async (
  localServer: {
    ownsWindow?: () => Promise<boolean>;
    servesWindow?: () => Promise<boolean>;
    signInWithAccount?: () => Promise<void>;
    syncAccountEmail?: () => Promise<void>;
    syncAccountPassword?: (password: string) => Promise<void>;
  } = {},
  options: {
    config?: Partial<DesktopConfig>;
    withV2Updaters?: boolean;
    changelog?: ChangelogReader;
    setupTelemetry?: SetupTelemetryHost;
    shellVersion?: string;
    withIMessage?: boolean;
    withSkydive?: boolean;
  } = {},
) => {
  const withIMessage = options.withIMessage ?? false;
  const withSkydive = options.withSkydive ?? false;
  const permissionCalls: string[] = [];
  const permissions = {
    permissions: {
      prompt: vi.fn(async (id: string) => {
        permissionCalls.push(`prompt:${id}`);
        return [];
      }),
      openSettings: vi.fn(async (id: string) => {
        permissionCalls.push(`open_settings:${id}`);
        return [];
      }),
    },
    openExternal: vi.fn(async (url: string) => {
      permissionCalls.push(`external:${url}`);
    }),
    relaunch: vi.fn(() => {
      permissionCalls.push("relaunch");
    }),
  };
  const local = {
    ...stubModule("LocalServer"),
    ownsWindow: vi.fn(localServer.ownsWindow ?? (async () => true)),
    servesWindow: vi.fn(localServer.servesWindow ?? (async () => true)),
    signInWithAccount: vi.fn(localServer.signInWithAccount ?? (async () => {})),
    syncAccountEmail: vi.fn(localServer.syncAccountEmail ?? (async () => {})),
    syncAccountPassword: vi.fn(
      localServer.syncAccountPassword ?? (async () => {}),
    ),
  };
  let updateState: UpdateState = { kind: "idle" };
  let shellProgress:
    | { version: string; bytesDownloaded: number; bytesTotal: number }
    | undefined;
  const updater = {
    ...stubModule("Updater"),
    state: () => updateState,
    downloadProgress: () => shellProgress,
    install: vi.fn(async () => {}),
    check: vi.fn(async () => {}),
  };
  let bundleState: BundleUpdaterState = { kind: "idle" };
  let bundleLastCheckSucceeded = false;
  let bundleManagesUpdates = false;
  const bundleUpdater = {
    ...stubModule("BundleUpdater"),
    state: () => bundleState,
    lastCheckSucceeded: () => bundleLastCheckSucceeded,
    shouldManageUpdates: () => bundleManagesUpdates,
    check: vi.fn(async () => {}),
  };
  let orchestratorState: OrchestratorState = { kind: "idle" };
  let completedUpdate:
    | { readonly version: string; readonly fromVersion?: string }
    | undefined;
  const orchestrator = {
    ...stubModule("ReleaseOrchestrator"),
    state: () => orchestratorState,
    applyStaged: vi.fn(async () => {}),
    rollbackNotice: () => undefined,
    dismissRollbackNotice: vi.fn(),
    completedUpdate: () => completedUpdate,
    dismissCompletedUpdate: vi.fn((version?: string) => {
      if (!completedUpdate) return;
      if (version && completedUpdate.version !== version) return;
      completedUpdate = undefined;
    }),
    waitForStaging: vi.fn(async () => {}),
  };
  const diagnostics = {
    ...stubModule("Diagnostics"),
    save: vi.fn(async () => "/Users/me/Downloads/linger-diagnostics.zip"),
  };
  let alwaysOn = false;
  const power = {
    ...stubModule("PowerGuard"),
    closedLid: undefined as DesktopSettings["closedLid"],
    alwaysOn: () => alwaysOn,
    active: () => alwaysOn,
    setAlwaysOn: vi.fn((on: boolean) => {
      alwaysOn = on;
      bus.emit("power.changed");
    }),
  };
  const daemon = {
    ...stubModule("ComputerDaemon"),
    connection: () => "online",
    state: () => "ready",
    running: () => 0,
  };
  const driverUpdater = {
    capabilities: vi.fn(() => ({
      platform: "win32" as const,
      nvidiaApp: "nvidia_app" as const,
      directInstallSupported: false,
    })),
    openNvidiaApp: vi.fn(async () => ({ ok: true as const })),
    openOfficialDownload: vi.fn(async () => ({ ok: true as const })),
    openGuide: vi.fn(async () => ({ ok: true as const })),
    installState: vi.fn(() => ({ phase: "idle" as const })),
    startInstall: vi.fn(async () => ({
      ok: false as const,
      reason: "unsupported" as const,
    })),
    clearInstallState: vi.fn(),
  };
  const localModelsStorage = {
    openFolder: vi.fn(async () => ({ ok: true as const })),
    revealPath: vi.fn(async () => ({ ok: true as const })),
  };
  const artifactFiles = {
    openWithDefaultApp: vi.fn(async () => ({
      ok: true as const,
      path: "/tmp/artifact-files/v-1/report.xlsx",
      cached: false,
    })),
    downloadFile: vi.fn(async () => ({
      ok: true as const,
      path: "/tmp/downloads/report.xlsx",
      sizeBytes: 128,
    })),
    revealInFolder: vi.fn(async () => ({
      ok: true as const,
      path: "/tmp/downloads/report.xlsx",
      redownloaded: false,
    })),
    dispose: vi.fn(),
  };
  const artifactFolders = {
    openFolder: vi.fn(async () => ({
      ok: true as const,
      path: "/tmp/artifact-folders/group_1/docs",
    })),
    downloadZip: vi.fn(async () => ({
      ok: true as const,
      path: "/tmp/downloads/docs.zip",
    })),
    revealZip: vi.fn(async () => ({
      ok: true as const,
      path: "/tmp/downloads/docs.zip",
      redownloaded: false,
    })),
    dispose: vi.fn(),
  };
  const piPrewarmer = {
    prewarm: vi.fn(),
  };
  const send = vi.fn();
  const mainFrame = { origin: SERVER };
  const webContents = Object.assign(new EventEmitter(), {
    send,
    mainFrame,
    isDestroyed: () => false,
  });
  const windows = {
    ...stubModule("WindowManager"),
    webContents: () => webContents,
    show: vi.fn(),
  };
  const imessage = {
    ...stubModule("IMessage"),
    refresh: vi.fn(async () => ({ enabled: false })),
    set: vi.fn(() => ({ ok: true })),
    act: vi.fn(async () => ({ enabled: false })),
  };
  const skydive = {
    ...stubModule("Skydive"),
    tryReserveHostMicrophone: vi.fn<() => Promise<(() => void) | undefined>>(
      async () => vi.fn<() => void>(),
    ),
    getStatus: vi.fn(() => ({
      available: true,
      enabled: true,
      state: "closed",
      mode: "dry-run",
      settingsReady: true,
      companionConnected: false,
    })),
    open: vi.fn(async () => {}),
    hide: vi.fn(async () => {}),
    stopSession: vi.fn(async () => {}),
    getSettings: vi.fn(() => []),
    updateSetting: vi.fn(async () => []),
    setSecret: vi.fn(),
    getPermissions: vi.fn(async () => ({
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "not_determined",
      relaunch_required: false,
    })),
    requestPermission: vi.fn(async () => ({
      screen_recording: "granted",
      accessibility: "granted",
      microphone: "granted",
      relaunch_required: false,
    })),
    runDryRunCheck: vi.fn(async () => ({ ok: true, commands: ['say "ok"'] })),
    getHostEvents: vi.fn(() => []),
    getSnapshotConsent: vi.fn(() => ({ granted: false })),
    setSnapshotConsent: vi.fn((opts: { readonly granted: boolean }) => ({
      granted: opts.granted,
    })),
    executeDelegation: vi.fn(async () => ({
      ok: true,
      requestId: "dlg-1",
      tier: "pi" as const,
      output: "ok",
      durationMs: 4,
    })),
    executeRendererDelegationIntent: vi.fn(async () => ({
      ok: true,
      requestId: "dlg-1",
      tier: "pi" as const,
      output: "ok",
      durationMs: 4,
    })),
  };
  const bus = new EventBus();
  const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
  const host = testHost(
    [
      stubModule("Config"),
      language,
      stubModule("Enrollment"),
      power as never,
      daemon as never,
      diagnostics as never,
      windows as never,
      stubModule("WorkspaceGrants"),
      updater as never,
      ...(options.withV2Updaters
        ? [bundleUpdater as never, orchestrator as never]
        : []),
      local as never,
      ...(withIMessage ? [imessage as never] : []),
      ...(withSkydive ? [skydive as never] : []),
      new DesktopIpcModule({
        defaultDisplayName: "Desk",
        ...(options.shellVersion ? { shellVersion: options.shellVersion } : {}),
        permissions,
        driverUpdater,
        localModelsStorage,
        artifactFiles,
        artifactFolders,
        piPrewarmer,
        ...(options.changelog ? { changelog: options.changelog } : {}),
        ...(options.setupTelemetry
          ? { setupTelemetry: options.setupTelemetry }
          : {}),
        imessage: withIMessage,
        skydive: withSkydive,
      }),
    ],
    { serverUrl: SERVER, ...options.config },
    bus,
  );
  await host.start();
  const invoke = (channel: string, origin = SERVER, ...args: unknown[]) =>
    handlers.get(channel)!(
      {
        sender: webContents,
        senderFrame: origin === SERVER ? mainFrame : { origin },
      },
      ...args,
    );
  const invokeSubframe = (
    channel: string,
    origin = SERVER,
    ...args: unknown[]
  ) =>
    handlers.get(channel)!(
      {
        sender: webContents,
        senderFrame: { origin },
      },
      ...args,
    );
  const setUpdate = (state: UpdateState) => {
    updateState = state;
    if (state.kind !== "downloading") shellProgress = undefined;
    bus.emit("update.changed", state.kind);
  };
  const setShellProgress = (progress: {
    version: string;
    bytesDownloaded: number;
    bytesTotal: number;
  }) => {
    shellProgress = progress;
    bus.emit("update.progress");
  };
  const setBundleUpdate = (state: BundleUpdaterState, succeeded?: boolean) => {
    bundleState = state;
    if (succeeded !== undefined) bundleLastCheckSucceeded = succeeded;
    bus.emit("bundle.update_changed", state.kind);
  };
  const setOrchestrator = (state: OrchestratorState) => {
    orchestratorState = state;
    bus.emit("bundle.update_changed", state.kind);
  };
  const setCompletedUpdate = (
    next:
      | { readonly version: string; readonly fromVersion?: string }
      | undefined,
  ) => {
    completedUpdate = next;
  };
  const setBundleManagesUpdates = (managed: boolean) => {
    bundleManagesUpdates = managed;
  };
  return {
    host,
    bus,
    diagnostics,
    driverUpdater,
    localModelsStorage,
    artifactFiles,
    artifactFolders,
    piPrewarmer,
    permissionCalls,
    permissions,
    imessage,
    skydive,
    language,
    local,
    power,
    updater,
    bundleUpdater,
    orchestrator,
    send,
    setUpdate,
    setShellProgress,
    setBundleUpdate,
    setOrchestrator,
    setCompletedUpdate,
    setBundleManagesUpdates,
    invoke,
    invokeSubframe,
    windows,
  };
};

afterEach(() => handlers.clear());

describe("DesktopIpcModule local account", () => {
  it("offers the account only for the installed server", async () => {
    const f = await fixture({ servesWindow: async () => false });
    expect(await f.invoke(IPC.localAccountAvailable)).toBe(false);
    f.local.servesWindow.mockResolvedValue(true);
    expect(await f.invoke(IPC.localAccountAvailable)).toBe(true);
    await f.host.stop("quit");
  });

  it("reports whether the window points at the installed local server", async () => {
    const f = await fixture({ ownsWindow: async () => false });
    expect(await f.invoke(IPC.localServerOwned)).toBe(false);
    f.local.ownsWindow.mockResolvedValue(true);
    expect(await f.invoke(IPC.localServerOwned)).toBe(true);
    expect(() =>
      f.invoke(IPC.localServerOwned, "https://evil.example.com"),
    ).toThrow("Not allowed");
    await f.host.stop("quit");
  });

  it("rejects pages from any other origin", async () => {
    const f = await fixture();
    expect(() =>
      f.invoke(IPC.localAccountSignIn, "https://evil.example.com"),
    ).toThrow("Not allowed");
    expect(() =>
      f.invoke(IPC.localAccountAvailable, "https://evil.example.com"),
    ).toThrow("Not allowed");
    expect(() =>
      f.invoke(IPC.localAccountSyncEmail, "https://evil.example.com"),
    ).toThrow("Not allowed");
    expect(() =>
      f.invoke(
        IPC.localAccountSyncPassword,
        "https://evil.example.com",
        "next-password-123",
      ),
    ).toThrow("Not allowed");
    expect(f.local.signInWithAccount).not.toHaveBeenCalled();
    expect(f.local.syncAccountEmail).not.toHaveBeenCalled();
    expect(f.local.syncAccountPassword).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("syncs local account email without exposing credentials and swallows sync errors", async () => {
    const f = await fixture();
    expect(await f.invoke(IPC.localAccountSyncEmail)).toBeUndefined();
    expect(f.local.syncAccountEmail).toHaveBeenCalledOnce();
    f.local.syncAccountEmail.mockRejectedValueOnce(new Error("offline"));
    expect(await f.invoke(IPC.localAccountSyncEmail)).toBeUndefined();
    await f.host.stop("quit");
  });

  it("syncs local account password for valid strings and swallows sync errors", async () => {
    const f = await fixture();
    expect(
      await f.invoke(
        IPC.localAccountSyncPassword,
        undefined,
        "new-password-123",
      ),
    ).toBeUndefined();
    expect(f.local.syncAccountPassword).toHaveBeenCalledWith(
      "new-password-123",
    );
    expect(
      await f.invoke(IPC.localAccountSyncPassword, undefined, ""),
    ).toBeUndefined();
    expect(f.local.syncAccountPassword).toHaveBeenCalledTimes(1);
    f.local.syncAccountPassword.mockRejectedValueOnce(new Error("rejected"));
    expect(
      await f.invoke(
        IPC.localAccountSyncPassword,
        undefined,
        "another-password-123",
      ),
    ).toBeUndefined();
    await f.host.stop("quit");
  });

  it("signs in and returns no account data to the page", async () => {
    const f = await fixture();
    expect(await f.invoke(IPC.localAccountSignIn)).toEqual({ ok: true });
    expect(f.local.signInWithAccount).toHaveBeenCalledOnce();
    await f.host.stop("quit");
  });

  it("returns why signing in failed", async () => {
    const f = await fixture({
      signInWithAccount: async () => {
        throw new Error(
          "The local account file must be private and owned by the current user (chmod 600).",
        );
      },
    });
    const result = await f.invoke(IPC.localAccountSignIn);
    expect(result).toEqual({
      ok: false,
      message:
        "The local account file must be private and owned by the current user (chmod 600).",
    });
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule diagnostics", () => {
  it("saves through the tray's save and returns no path to the page", async () => {
    const f = await fixture();
    expect(await f.invoke(IPC.diagnosticsSave)).toBeUndefined();
    expect(f.diagnostics.save).toHaveBeenCalledOnce();
    expect(() =>
      f.invoke(IPC.diagnosticsSave, "https://evil.example.com"),
    ).toThrow("Not allowed");
    expect(f.diagnostics.save).toHaveBeenCalledOnce();
    await f.host.stop("quit");
  });

  it("rejects when saving fails", async () => {
    const f = await fixture();
    f.diagnostics.save.mockRejectedValueOnce(new Error("disk full"));
    await expect(f.invoke(IPC.diagnosticsSave)).rejects.toThrow("disk full");
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule updates", () => {
  it("gives the page the update state without its release page URL", async () => {
    const f = await fixture();
    expect(await f.invoke(IPC.updateState)).toEqual({ kind: "idle" });
    f.setUpdate({
      kind: "available",
      version: "0.2.0",
      url: "https://github.com/example/linger/releases/tag/v0.2.0",
    });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "available",
      version: "0.2.0",
    });
    expect(f.send).toHaveBeenLastCalledWith(IPC.updateStateEvent, {
      kind: "available",
      version: "0.2.0",
    });
    await f.host.stop("quit");
  });

  it("pushes each change the tray shows", async () => {
    const f = await fixture();
    f.setUpdate({ kind: "downloading", version: "0.2.0" });
    f.setUpdate({ kind: "ready", version: "0.2.0" });
    f.setUpdate({ kind: "failed", error: "Update package does not match" });
    expect(f.send.mock.calls).toEqual([
      [IPC.updateStateEvent, { kind: "downloading", version: "0.2.0" }],
      [IPC.updateStateEvent, { kind: "ready", version: "0.2.0" }],
      [
        IPC.updateStateEvent,
        { kind: "failed", error: "Update package does not match" },
      ],
    ]);
    await f.host.stop("quit");
    f.setUpdate({ kind: "idle" });
    expect(f.send).toHaveBeenCalledTimes(3);
  });

  it("pushes live Shell download byte progress over update.progress", async () => {
    const f = await fixture();
    f.setUpdate({ kind: "downloading", version: "0.2.4-canary.2" });
    f.setShellProgress({
      version: "0.2.4-canary.2",
      bytesDownloaded: 180_000_000,
      bytesTotal: 360_000_000,
    });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "downloading",
      version: "0.2.4-canary.2",
      scope: "shell",
      progress: {
        bytesDownloaded: 180_000_000,
        bytesTotal: 360_000_000,
        changedModules: ["shell"],
      },
    });
    expect(f.send).toHaveBeenLastCalledWith(IPC.updateStateEvent, {
      kind: "downloading",
      version: "0.2.4-canary.2",
      scope: "shell",
      progress: {
        bytesDownloaded: 180_000_000,
        bytesTotal: 360_000_000,
        changedModules: ["shell"],
      },
    });
    await f.host.stop("quit");
  });

  it("installs and checks through the updater the tray uses", async () => {
    const f = await fixture();
    await f.invoke(IPC.updateInstall);
    await f.invoke(IPC.updateCheck);
    expect(f.updater.install).toHaveBeenCalledOnce();
    expect(f.updater.check).toHaveBeenCalledOnce();
    await f.host.stop("quit");
  });

  it("rejects update calls from any other origin", async () => {
    const f = await fixture();
    for (const channel of [IPC.updateState, IPC.updateInstall, IPC.updateCheck])
      expect(() => f.invoke(channel, "https://evil.example.com")).toThrow(
        "Not allowed",
      );
    expect(f.updater.install).not.toHaveBeenCalled();
    expect(f.updater.check).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("never lets Shell failed or checking mask active V2 updates and routes install to orchestrator", async () => {
    const f = await fixture({}, { withV2Updaters: true });
    const diff = {
      changedModules: ["web"] as const,
      nodeDepsChanged: false,
      scope: "web" as const,
      action: "reload-page" as const,
      requiresDrain: false,
    };

    f.setUpdate({ kind: "failed", error: "TypeError: fetch failed" });

    // V2 downloading is visible even when Shell updater failed.
    f.setBundleUpdate({
      kind: "downloading",
      version: "0.2.15",
      changedModules: ["web"],
      bytesDownloaded: 500,
      bytesTotal: 1000,
    });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "downloading",
      version: "0.2.15",
      scope: "web",
      progress: {
        bytesDownloaded: 500,
        bytesTotal: 1000,
        changedModules: ["web"],
      },
    });

    // V2 ready wins over Shell failed and updateInstall calls applyStaged().
    f.setBundleUpdate(
      { kind: "staged", version: "0.2.15", changedModules: ["web"] },
      true,
    );
    f.setOrchestrator({ kind: "ready", version: "0.2.15", diff });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "ready",
      version: "0.2.15",
      scope: "web",
      action: "reload-page",
    });
    await f.invoke(IPC.updateInstall);
    expect(f.orchestrator.applyStaged).toHaveBeenCalledTimes(1);
    expect(f.updater.install).not.toHaveBeenCalled();

    // V2 waiting wins over Shell failed and updateInstall still calls applyStaged().
    f.setOrchestrator({ kind: "waiting", version: "0.2.15", diff });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "waiting",
      version: "0.2.15",
      scope: "web",
      action: "reload-page",
    });
    await f.invoke(IPC.updateInstall);
    expect(f.orchestrator.applyStaged).toHaveBeenCalledTimes(2);
    expect(f.updater.install).not.toHaveBeenCalled();

    // V2 applying maps to installing even while Shell failed.
    f.setOrchestrator({ kind: "applying", version: "0.2.15", diff });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "installing",
      version: "0.2.15",
      scope: "web",
      action: "reload-page",
    });

    // Shell checking also never masks V2 ready and routes install to orchestrator.
    f.setUpdate({ kind: "checking" });
    f.setOrchestrator({ kind: "ready", version: "0.2.15", diff });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "ready",
      version: "0.2.15",
      scope: "web",
      action: "reload-page",
    });
    await f.invoke(IPC.updateInstall);
    expect(f.orchestrator.applyStaged).toHaveBeenCalledTimes(3);
    expect(f.updater.install).not.toHaveBeenCalled();

    await f.host.stop("quit");
  });

  it("keeps actionable Shell updates prioritized over V2 updates", async () => {
    const f = await fixture({}, { withV2Updaters: true });
    const diff = {
      changedModules: ["web"] as const,
      nodeDepsChanged: false,
      scope: "web" as const,
      action: "reload-page" as const,
      requiresDrain: false,
    };
    f.setOrchestrator({ kind: "ready", version: "0.2.15", diff });

    f.setUpdate({ kind: "downloading", version: "0.3.0" });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "downloading",
      version: "0.3.0",
    });

    f.setUpdate({
      kind: "available",
      version: "0.3.0",
      url: "https://github.com/example/linger/releases/tag/v0.3.0",
    });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "available",
      version: "0.3.0",
    });
    await f.invoke(IPC.updateInstall);
    expect(f.updater.install).toHaveBeenCalledTimes(1);
    expect(f.orchestrator.applyStaged).not.toHaveBeenCalled();

    f.setUpdate({ kind: "ready", version: "0.3.0" });
    expect(await f.invoke(IPC.updateState)).toEqual({
      kind: "ready",
      version: "0.3.0",
    });
    await f.invoke(IPC.updateInstall);
    expect(f.updater.install).toHaveBeenCalledTimes(2);
    expect(f.orchestrator.applyStaged).not.toHaveBeenCalled();

    await f.host.stop("quit");
  });

  it("suppresses unrelated Shell failed only when custom V2 feed checked cleanly, while preserving production Shell failures", async () => {
    const prevFeed = process.env.LINGER_UPDATE_FEED_URL;
    delete process.env.LINGER_UPDATE_FEED_URL;
    try {
      // Production (no custom V2 feed): Shell failure stays visible when V2 is idle.
      const prod = await fixture({}, { withV2Updaters: true });
      prod.setBundleUpdate({ kind: "idle" }, true);
      prod.setUpdate({ kind: "failed", error: "GitHub unreachable" });
      expect(await prod.invoke(IPC.updateState)).toEqual({
        kind: "failed",
        error: "GitHub unreachable",
      });
      await prod.host.stop("quit");

      // Custom V2 feed: clean V2 check hides unrelated GitHub Shell failure.
      const custom = await fixture(
        {},
        {
          withV2Updaters: true,
          config: { updateFeedUrl: "http://127.0.0.1:18787" },
        },
      );
      custom.setUpdate({ kind: "failed", error: "TypeError: fetch failed" });
      custom.setBundleUpdate({ kind: "idle" }, true);
      expect(await custom.invoke(IPC.updateState)).toEqual({ kind: "idle" });

      // Custom V2 feed failure still surfaces the V2 error.
      custom.setBundleUpdate(
        { kind: "failed", error: "Local feed down" },
        false,
      );
      expect(await custom.invoke(IPC.updateState)).toEqual({
        kind: "failed",
        error: "Local feed down",
      });
      await custom.host.stop("quit");
    } finally {
      if (prevFeed === undefined) delete process.env.LINGER_UPDATE_FEED_URL;
      else process.env.LINGER_UPDATE_FEED_URL = prevFeed;
    }
  });
});

describe("DesktopIpcModule language", () => {
  it("keeps the page's choice and tells the shell once it changes", async () => {
    const f = await fixture();
    const changed = vi.fn();
    f.bus.on("language.changed", changed);
    expect(f.language.current()).toBe("en");
    await f.invoke(IPC.languageSet, SERVER, "zh-CN");
    expect(f.language.current()).toBe("zh-CN");
    expect(changed).toHaveBeenCalledExactlyOnceWith("zh-CN");
    // The page reports its language on every load; the same one is no news.
    await f.invoke(IPC.languageSet, SERVER, "zh-CN");
    expect(changed).toHaveBeenCalledOnce();
    await f.host.stop("quit");
  });

  it("accepts only the languages the shell speaks, from the server's page", async () => {
    const f = await fixture();
    expect(() => f.invoke(IPC.languageSet, SERVER, "fr")).toThrow();
    expect(() =>
      f.invoke(IPC.languageSet, "https://evil.example.com", "zh-CN"),
    ).toThrow("Not allowed");
    expect(f.language.current()).toBe("en");
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule settings", () => {
  it("publishes the native lid result without accepting it as a preference", async () => {
    const f = await fixture();
    f.power.closedLid = "starting";
    expect(
      await f.invoke(IPC.settingsSet, SERVER, { preventSleep: true }),
    ).toMatchObject({
      preventSleep: true,
      closedLid: "starting",
    });
    f.power.closedLid = "failed";
    f.bus.emit("power.changed");
    const state = await f.invoke(IPC.settingsGet);
    expect(state).toMatchObject({ preventSleep: true, closedLid: "failed" });
    expect(f.send).toHaveBeenCalledWith(IPC.settingsEvent, state);
    expect(() =>
      f.invoke(IPC.settingsSet, SERVER, { closedLid: "active" }),
    ).toThrow();
    await f.host.stop("quit");
  });

  it("reads, updates, and pushes preventSleep in sync with PowerGuard", async () => {
    const f = await fixture();
    expect(await f.invoke(IPC.settingsGet)).toEqual({
      serverUrl: SERVER,
      displayName: "Desk",
      preventSleep: false,
    });

    expect(
      await f.invoke(IPC.settingsSet, SERVER, { preventSleep: true }),
    ).toEqual({
      serverUrl: SERVER,
      displayName: "Desk",
      preventSleep: true,
    });
    expect(f.power.setAlwaysOn).toHaveBeenCalledWith(true);
    expect(f.send).toHaveBeenCalledWith(IPC.settingsEvent, {
      serverUrl: SERVER,
      displayName: "Desk",
      preventSleep: true,
    });

    // Changes triggered from the tray push updated settings back to the page.
    f.power.setAlwaysOn(false);
    expect(f.send).toHaveBeenLastCalledWith(IPC.settingsEvent, {
      serverUrl: SERVER,
      displayName: "Desk",
      preventSleep: false,
    });
    await f.host.stop("quit");
  });

  it("rejects cross-origin or invalid settings updates", async () => {
    const f = await fixture();
    expect(() =>
      f.invoke(IPC.settingsSet, "https://evil.example.com", {
        preventSleep: true,
      }),
    ).toThrow("Not allowed");
    expect(() =>
      f.invoke(IPC.settingsSet, SERVER, { serverUrl: "https://evil.example" }),
    ).toThrow();
    expect(f.power.setAlwaysOn).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule driverUpdate", () => {
  it("forwards driver update queries and actions from the server origin", async () => {
    const f = await fixture();
    expect(await f.invoke(IPC.driverUpdateCapabilities)).toEqual({
      platform: "win32",
      nvidiaApp: "nvidia_app",
      directInstallSupported: false,
    });
    expect(await f.invoke(IPC.driverUpdateOpenNvidiaApp)).toEqual({ ok: true });
    expect(await f.invoke(IPC.driverUpdateOpenDownload)).toEqual({ ok: true });
    expect(await f.invoke(IPC.driverUpdateOpenGuide)).toEqual({ ok: true });
    expect(await f.invoke(IPC.driverUpdateInstallState)).toEqual({
      phase: "idle",
    });
    expect(
      await f.invoke(IPC.driverUpdateStartInstall, SERVER, {
        gpuName: "NVIDIA GeForce RTX 5060",
        requiredCuda: "13.0",
        resumeModelId: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
      }),
    ).toEqual({ ok: false, reason: "unsupported" });
    expect(f.driverUpdater.openNvidiaApp).toHaveBeenCalledOnce();
    expect(f.driverUpdater.openOfficialDownload).toHaveBeenCalledOnce();
    expect(f.driverUpdater.openGuide).toHaveBeenCalledOnce();
    expect(f.driverUpdater.startInstall).toHaveBeenCalledWith({
      gpuName: "NVIDIA GeForce RTX 5060",
      requiredCuda: "13.0",
      resumeModelId: "inkling-2-mini-q3-poly:UD-Q3_K_XL",
    });

    await f.invoke(IPC.driverUpdateClearState);
    expect(f.driverUpdater.clearInstallState).toHaveBeenCalledOnce();

    f.driverUpdater.installState.mockReturnValue({
      phase: "verifying",
      version: "621.24",
    } as never);
    f.bus.emit("driver-update.changed");
    expect(f.send).toHaveBeenCalledWith(IPC.driverUpdateInstallStateEvent, {
      phase: "verifying",
      version: "621.24",
    });
    await f.host.stop("quit");
  });

  it("rejects untrusted origins and invalid startInstall payloads", async () => {
    const f = await fixture();
    for (const channel of [
      IPC.driverUpdateCapabilities,
      IPC.driverUpdateOpenNvidiaApp,
      IPC.driverUpdateOpenDownload,
      IPC.driverUpdateOpenGuide,
      IPC.driverUpdateInstallState,
      IPC.driverUpdateStartInstall,
      IPC.driverUpdateClearState,
    ]) {
      expect(() => f.invoke(channel, "https://evil.example.com")).toThrow(
        "Not allowed",
      );
    }
    expect(() =>
      f.invoke(IPC.driverUpdateStartInstall, SERVER, {
        requiredCuda: "bad;rm -rf /",
      }),
    ).toThrow();
    expect(f.driverUpdater.startInstall).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule localModelsStorage", () => {
  it("opens and reveals paths only from the trusted main frame", async () => {
    const f = await fixture();
    expect(await f.invoke(IPC.localModelsStorageOpenFolder)).toEqual({
      ok: true,
    });
    expect(
      await f.invoke(
        IPC.localModelsStorageRevealPath,
        SERVER,
        "/Users/alice/.simplexai/runtime/localmodels/models/models/qwen.gguf",
      ),
    ).toEqual({ ok: true });
    expect(f.localModelsStorage.openFolder).toHaveBeenCalledOnce();
    expect(f.localModelsStorage.revealPath).toHaveBeenCalledExactlyOnceWith(
      "/Users/alice/.simplexai/runtime/localmodels/models/models/qwen.gguf",
    );

    expect(
      await f.invoke(IPC.localModelsStorageRevealPath, SERVER, ""),
    ).toEqual({ ok: false, code: "INVALID_PATH" });
    expect(
      await f.invoke(IPC.localModelsStorageRevealPath, SERVER, "/tmp/\0bad"),
    ).toEqual({ ok: false, code: "INVALID_PATH" });
    expect(f.localModelsStorage.revealPath).toHaveBeenCalledOnce();
    await f.host.stop("quit");
  });

  it("rejects cross-origin and subframe calls", async () => {
    const f = await fixture();
    for (const channel of [
      IPC.localModelsStorageOpenFolder,
      IPC.localModelsStorageRevealPath,
    ]) {
      expect(() => f.invoke(channel, "https://evil.example.com")).toThrow(
        "Not allowed",
      );
      expect(() => f.invokeSubframe(channel, SERVER)).toThrow("Not allowed");
    }
    expect(f.localModelsStorage.openFolder).not.toHaveBeenCalled();
    expect(f.localModelsStorage.revealPath).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule artifactFolders", () => {
  it("validates requests, forwards trusted main-frame opens, and disposes on stop", async () => {
    const f = await fixture();
    expect(
      await f.invoke(IPC.artifactFoldersOpen, SERVER, {
        publicationGroupId: "document_publication_group_1",
        roomId: "room_1",
        rootPath: "linger-test-map-v3.8",
      }),
    ).toEqual({ ok: true, path: "/tmp/artifact-folders/group_1/docs" });
    expect(f.artifactFolders.openFolder).toHaveBeenCalledExactlyOnceWith({
      publicationGroupId: "document_publication_group_1",
      roomId: "room_1",
      rootPath: "linger-test-map-v3.8",
    });

    expect(
      await f.invoke(IPC.artifactFoldersOpen, SERVER, {
        publicationGroupId: "../evil",
        rootPath: "docs",
      }),
    ).toEqual({ code: "INVALID_REQUEST", ok: false });
    expect(
      await f.invoke(IPC.artifactFoldersOpen, SERVER, {
        publicationGroupId: "group_1",
        rootPath: "docs",
        extra: true,
      }),
    ).toEqual({ code: "INVALID_REQUEST", ok: false });
    expect(f.artifactFolders.openFolder).toHaveBeenCalledOnce();

    expect(() =>
      f.invoke(IPC.artifactFoldersOpen, "https://evil.example.com", {
        publicationGroupId: "group_1",
        rootPath: "docs",
      }),
    ).toThrow("Not allowed");
    expect(() =>
      f.invokeSubframe(IPC.artifactFoldersOpen, SERVER, {
        publicationGroupId: "group_1",
        rootPath: "docs",
      }),
    ).toThrow("Not allowed");

    await f.host.stop("quit");
    expect(f.artifactFolders.dispose).toHaveBeenCalledOnce();
  });

  it("validates artifactFiles IPC requests, enforces main-frame origin, and disposes on stop", async () => {
    const f = await fixture();
    expect(
      await f.invoke(IPC.artifactFilesOpenDefault, SERVER, {
        documentId: "doc_1",
        versionId: "ver_1",
        filename: "report.xlsx",
      }),
    ).toEqual({
      ok: true,
      path: "/tmp/artifact-files/v-1/report.xlsx",
      cached: false,
    });
    expect(
      await f.invoke(IPC.artifactFilesDownload, SERVER, {
        documentId: "doc_1",
        filename: "report.xlsx",
        saveCopy: true,
      }),
    ).toEqual({
      ok: true,
      path: "/tmp/downloads/report.xlsx",
      sizeBytes: 128,
    });
    expect(
      await f.invoke(IPC.artifactFilesReveal, SERVER, {
        documentId: "doc_1",
        filename: "report.xlsx",
      }),
    ).toEqual({
      ok: true,
      path: "/tmp/downloads/report.xlsx",
      redownloaded: false,
    });

    // Reject traversal IDs and unknown properties.
    expect(
      await f.invoke(IPC.artifactFilesOpenDefault, SERVER, {
        documentId: "../evil",
        filename: "report.xlsx",
      }),
    ).toEqual({ code: "INVALID_REQUEST", ok: false });
    expect(
      await f.invoke(IPC.artifactFilesReveal, SERVER, {
        documentId: "doc_1",
        filename: "report.xlsx",
        extra: 1,
      }),
    ).toEqual({ code: "INVALID_REQUEST", ok: false });

    // Reject untrusted origins and subframes on every artifact file channel.
    for (const channel of [
      IPC.artifactFilesOpenDefault,
      IPC.artifactFilesDownload,
      IPC.artifactFilesReveal,
      IPC.artifactFoldersDownloadZip,
      IPC.artifactFoldersRevealZip,
    ]) {
      expect(() => f.invoke(channel, "https://evil.example.com", {})).toThrow(
        "Not allowed",
      );
      expect(() => f.invokeSubframe(channel, SERVER, {})).toThrow(
        "Not allowed",
      );
    }

    await f.host.stop("quit");
    expect(f.artifactFiles.dispose).toHaveBeenCalledOnce();
  });
});

describe("DesktopIpcModule permissions", () => {
  it("accepts microphone permission steps and rejects unknown permissions", async () => {
    const f = await fixture();
    await f.invoke(IPC.permissionAct, SERVER, {
      action: "prompt",
      subject: "linger",
      permission: "microphone",
    });
    await f.invoke(IPC.permissionAct, SERVER, {
      action: "open_settings",
      subject: "linger",
      permission: "microphone",
    });
    expect(f.permissionCalls).toEqual([
      "prompt:microphone",
      "open_settings:microphone",
    ]);
    expect(() =>
      f.invoke(IPC.permissionAct, SERVER, {
        action: "open_settings",
        subject: "linger",
        permission: "camera",
      }),
    ).toThrow();
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule piRuntime", () => {
  it("accepts byok, local, and pi reasons from the trusted main frame", async () => {
    const f = await fixture();
    expect(
      await f.invoke(IPC.piRuntimePrewarm, SERVER, "byok"),
    ).toBeUndefined();
    expect(
      await f.invoke(IPC.piRuntimePrewarm, SERVER, "local"),
    ).toBeUndefined();
    expect(await f.invoke(IPC.piRuntimePrewarm, SERVER, "pi")).toBeUndefined();
    expect(f.piPrewarmer.prewarm.mock.calls).toEqual([
      ["settings:byok"],
      ["settings:local"],
      ["settings:pi"],
    ]);
    await f.host.stop("quit");
  });

  it("rejects invalid reasons, cross-origin callers, and subframes", async () => {
    const f = await fixture();
    for (const bad of ["codex", "claude", "subscription", "", 123, null]) {
      expect(() => f.invoke(IPC.piRuntimePrewarm, SERVER, bad)).toThrow();
    }
    expect(() =>
      f.invoke(IPC.piRuntimePrewarm, "https://evil.example.com", "byok"),
    ).toThrow("Not allowed");
    expect(() =>
      f.invokeSubframe(IPC.piRuntimePrewarm, SERVER, "byok"),
    ).toThrow("Not allowed");
    expect(f.piPrewarmer.prewarm).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule changelog", () => {
  const sampleFeed: DesktopChangelogFeed = {
    schema: 1,
    generatedAt: "2026-12-02T00:00:00Z",
    releases: [
      {
        version: "0.1.17",
        publishedAt: "2026-12-02",
        zh: {
          headline: "Release 0.1.17",
          highlights: [
            {
              icon: "sparkles",
              title: "Faster reload",
              summary: "Incremental bundle refresh.",
            },
          ],
          fixes: [],
        },
        en: {
          headline: "Release 0.1.17",
          highlights: [
            {
              icon: "sparkles",
              title: "Faster reload",
              summary: "Incremental bundle refresh.",
            },
          ],
          fixes: [],
        },
      },
    ],
  };

  it("fetches channel changelog, persists lastSeenChangelogVersion, and surfaces it on update.info", async () => {
    const getChangelog = vi.fn(async () => sampleFeed);
    const f = await fixture(
      {},
      {
        shellVersion: "0.1.16",
        config: {
          updateFeedUrl: "https://cdn.example.com/linger",
          updateChannel: "beta",
        },
        changelog: { getChangelog },
      },
    );

    expect(await f.invoke(IPC.updateChangelog)).toEqual(sampleFeed);
    expect(getChangelog).toHaveBeenCalledExactlyOnceWith({
      feedUrl: "https://cdn.example.com/linger",
      channel: "beta",
    });

    const before = await f.invoke(IPC.updateInfo);
    expect(before).toEqual({
      shellVersion: "0.1.16",
      appVersion: "0.1.16",
      channel: "beta",
    });

    const marked = await f.invoke(
      IPC.updateMarkChangelogSeen,
      SERVER,
      "0.1.17",
    );
    expect(marked).toEqual({
      shellVersion: "0.1.16",
      appVersion: "0.1.16",
      channel: "beta",
      lastSeenChangelogVersion: "0.1.17",
    });
    expect(await f.invoke(IPC.updateInfo)).toEqual(marked);

    await expect(
      f.invoke(IPC.updateMarkChangelogSeen, SERVER, "not-a-semver"),
    ).rejects.toThrow();
    expect(await f.invoke(IPC.updateInfo)).toEqual(marked);

    await f.host.stop("quit");
  });

  it("rejects cross-origin changelog IPC calls", async () => {
    const getChangelog = vi.fn(async () => sampleFeed);
    const f = await fixture(
      {},
      { shellVersion: "0.1.16", changelog: { getChangelog } },
    );

    for (const channel of [IPC.updateChangelog, IPC.updateMarkChangelogSeen]) {
      expect(() =>
        f.invoke(channel, "https://evil.example.com", "0.1.17"),
      ).toThrow("Not allowed");
    }
    expect(getChangelog).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("exposes one-time completedUpdate in updateInfo and clears it via markChangelogSeen", async () => {
    const f = await fixture(
      {},
      { withV2Updaters: true, shellVersion: "0.2.5" },
    );
    f.setCompletedUpdate({ version: "0.2.6", fromVersion: "0.2.5" });
    expect(await f.invoke(IPC.updateInfo)).toMatchObject({
      shellVersion: "0.2.5",
      completedUpdate: { version: "0.2.6", fromVersion: "0.2.5" },
    });

    const afterSeen = await f.invoke(
      IPC.updateMarkChangelogSeen,
      SERVER,
      "0.2.6",
    );
    expect(f.orchestrator.dismissCompletedUpdate).toHaveBeenCalledWith("0.2.6");
    expect(afterSeen).toMatchObject({ lastSeenChangelogVersion: "0.2.6" });
    expect(afterSeen).not.toHaveProperty("completedUpdate");
    await f.host.stop("quit");
  });

  it("waits for ReleaseOrchestrator staging before resolving updateCheck", async () => {
    const f = await fixture(
      {},
      { withV2Updaters: true, shellVersion: "0.2.5" },
    );
    let resolveStaging!: () => void;
    f.orchestrator.waitForStaging.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveStaging = resolve;
        }),
    );

    let settled = false;
    const checkPromise = Promise.resolve(f.invoke(IPC.updateCheck)).then(() => {
      settled = true;
    });
    await vi.waitFor(() =>
      expect(f.orchestrator.waitForStaging).toHaveBeenCalledOnce(),
    );
    expect(settled).toBe(false);

    resolveStaging();
    await checkPromise;
    expect(settled).toBe(true);
    await f.host.stop("quit");
  });

  it("routes updateCheck through BundleUpdater when active", async () => {
    const f = await fixture(
      {},
      { withV2Updaters: true, shellVersion: "0.2.5" },
    );
    f.setBundleManagesUpdates(true);
    await f.invoke(IPC.updateCheck);
    expect(f.bundleUpdater.check).toHaveBeenCalledOnce();
    expect(f.updater.check).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("emits update.channel_changed on IPC.updateSetChannel only when the channel changes", async () => {
    const f = await fixture({}, { shellVersion: "0.2.5" });
    const events: string[] = [];
    f.bus.on("update.channel_changed", (ch) => events.push(ch));

    // Setting the already-active default channel ("stable") does not emit.
    await f.invoke(IPC.updateSetChannel, SERVER, "stable");
    expect(events).toEqual([]);

    // Switching stable -> beta persists config and emits once.
    const betaInfo = await f.invoke(IPC.updateSetChannel, SERVER, "beta");
    expect(betaInfo).toMatchObject({ channel: "beta" });
    expect(f.host.ctx.config.get().updateChannel).toBe("beta");
    expect(events).toEqual(["beta"]);

    // Switching beta -> canary emits; repeating canary does not.
    await f.invoke(IPC.updateSetChannel, SERVER, "canary");
    await f.invoke(IPC.updateSetChannel, SERVER, "canary");
    expect(events).toEqual(["beta", "canary"]);

    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule voiceWindow", () => {
  it("shows and focuses the main window for same-origin main-frame requests only", async () => {
    const f = await fixture();
    await f.invoke(IPC.voiceWindowShowMain, SERVER);
    expect(f.windows.show).toHaveBeenCalledOnce();
    expect(() =>
      f.invoke(IPC.voiceWindowShowMain, "https://evil.example.com"),
    ).toThrow("Not allowed");
    expect(() => f.invokeSubframe(IPC.voiceWindowShowMain, SERVER)).toThrow(
      "Not allowed",
    );
    expect(f.windows.show).toHaveBeenCalledOnce();
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule iMessage", () => {
  it("registers no iMessage channels without the module", async () => {
    const f = await fixture();
    expect(handlers.has(IPC.imessageStatus)).toBe(false);
    expect(handlers.has(IPC.imessageSet)).toBe(false);
    await f.host.stop("quit");
  });

  it("rejects other origins and bad input", async () => {
    const f = await fixture({}, { withIMessage: true });
    const evil = "https://evil.example.com";
    expect(() => f.invoke(IPC.imessageStatus, evil)).toThrow("Not allowed");
    expect(() => f.invoke(IPC.imessageSet, evil, { enabled: true })).toThrow(
      "Not allowed",
    );
    expect(() => f.invoke(IPC.imessageAct, evil, "retry_install")).toThrow(
      "Not allowed",
    );
    expect(() =>
      f.invoke(IPC.imessageSet, SERVER, { enabled: "yes" }),
    ).toThrow();
    expect(() => f.invoke(IPC.imessageSet, SERVER, { extra: 1 })).toThrow();
    expect(() => f.invoke(IPC.imessageSet, SERVER, { handles: [1] })).toThrow();
    expect(() => f.invoke(IPC.imessageAct, SERVER, "run_shell")).toThrow();
    expect(f.imessage.set).not.toHaveBeenCalled();
    expect(f.imessage.act).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("passes valid calls to the module and pushes its changes", async () => {
    const f = await fixture({}, { withIMessage: true });
    await f.invoke(IPC.imessageStatus);
    expect(f.imessage.refresh).toHaveBeenCalledOnce();
    f.invoke(IPC.imessageSet, SERVER, { enabled: true, handles: ["a@b.co"] });
    expect(f.imessage.set).toHaveBeenCalledWith({
      enabled: true,
      handles: ["a@b.co"],
    });
    await f.invoke(IPC.imessageAct, SERVER, "request_automation");
    expect(f.imessage.act).toHaveBeenCalledWith("request_automation");
    f.bus.emit("imessage.changed", { enabled: true } as never);
    expect(f.send).toHaveBeenLastCalledWith(IPC.imessageStatusEvent, {
      enabled: true,
    });
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule Skydive", () => {
  it("checks the active main frame again after native ownership arrives", async () => {
    const f = await fixture({}, { withSkydive: true });
    const contents = f.windows.webContents();
    const release = vi.fn();
    f.skydive.tryReserveHostMicrophone.mockResolvedValueOnce(release);
    const pending = f.invoke(IPC.skydiveTryAcquireMicrophone);
    contents.mainFrame = { origin: SERVER };
    expect(await pending).toBeUndefined();
    expect(release).toHaveBeenCalledOnce();
    expect(contents.listenerCount("did-navigate")).toBe(0);
    await f.host.stop("quit");
  });

  it("binds one microphone reservation to its WebContents and opaque id", async () => {
    const f = await fixture({}, { withSkydive: true });
    const contents = f.windows.webContents();
    const release = vi.fn();
    const nextRelease = vi.fn();
    f.skydive.tryReserveHostMicrophone
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(release)
      .mockResolvedValueOnce(nextRelease);
    const acquire = () => f.invoke(IPC.skydiveTryAcquireMicrophone);
    const close = (id: unknown) =>
      f.invoke(IPC.skydiveReleaseMicrophone, SERVER, id);
    expect(await acquire()).toBeUndefined();
    const id = await acquire();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await acquire()).toBeUndefined();
    expect(f.skydive.tryReserveHostMicrophone).toHaveBeenCalledTimes(2);
    expect(() =>
      handlers.get(IPC.skydiveReleaseMicrophone)!(
        { sender: { ...contents }, senderFrame: contents.mainFrame },
        id,
      ),
    ).toThrow("Not allowed");
    contents.emit("did-navigate-in-page");
    contents.emit("did-start-navigation");
    expect(release).not.toHaveBeenCalled();
    contents.emit("did-navigate");
    expect(release).toHaveBeenCalledOnce();
    const next = await acquire();
    expect(next).not.toBe(id);
    await close(id);
    expect(nextRelease).not.toHaveBeenCalled();
    await close(next);
    await close(next);
    expect(nextRelease).toHaveBeenCalledOnce();
    expect(contents.listenerCount("did-navigate")).toBe(0);
    await f.host.stop("quit");
  });

  it.each(["did-navigate", "destroyed", "render-process-gone"])(
    "discards a late grant after %s without releasing a newer grant",
    async (event) => {
      const f = await fixture({}, { withSkydive: true });
      let finish!: (release: () => void) => void;
      const release = vi.fn();
      const nextRelease = vi.fn();
      f.skydive.tryReserveHostMicrophone
        .mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        )
        .mockResolvedValueOnce(nextRelease);
      const acquire = () => f.invoke(IPC.skydiveTryAcquireMicrophone);
      const pending = acquire();
      expect(await acquire()).toBeUndefined();
      expect(f.skydive.tryReserveHostMicrophone).toHaveBeenCalledOnce();
      const contents = f.windows.webContents();
      contents.emit(event);
      expect(await acquire()).toBeTypeOf("string");
      finish(release);
      expect(await pending).toBeUndefined();
      expect(release).toHaveBeenCalledOnce();
      expect(nextRelease).not.toHaveBeenCalled();
      contents.emit(event);
      expect(nextRelease).toHaveBeenCalledOnce();
      expect(contents.listenerCount("destroyed")).toBe(0);
      expect(contents.listenerCount("render-process-gone")).toBe(0);
      await f.host.stop("quit");
    },
  );

  it("cleans up a failed reservation and releases on IPC shutdown", async () => {
    const f = await fixture({}, { withSkydive: true });
    const release = vi.fn();
    f.skydive.tryReserveHostMicrophone
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce(release);
    const acquire = () => f.invoke(IPC.skydiveTryAcquireMicrophone);
    await expect(acquire()).rejects.toThrow("unavailable");
    expect(f.windows.webContents().listenerCount("did-navigate")).toBe(0);
    expect(await acquire()).toBeTypeOf("string");
    await f.host.stop("quit");
    expect(release).toHaveBeenCalledOnce();
    expect(f.windows.webContents().listenerCount("did-navigate")).toBe(0);
    expect(handlers.has(IPC.skydiveTryAcquireMicrophone)).toBe(false);
    expect(handlers.has(IPC.skydiveReleaseMicrophone)).toBe(false);
  });

  it("registers no Skydive channels without the module", async () => {
    const f = await fixture();
    expect(handlers.has(IPC.skydiveStatus)).toBe(false);
    expect(handlers.has(IPC.skydiveSettingsUpdate)).toBe(false);
    expect(handlers.has(IPC.skydiveTryAcquireMicrophone)).toBe(false);
    expect(handlers.has(IPC.skydiveReleaseMicrophone)).toBe(false);
    await f.host.stop("quit");
  });

  it("enforces mainFrame, sameOrigin, and Zod validation on all Skydive channels", async () => {
    const f = await fixture({}, { withSkydive: true });
    const evil = "https://evil.example.com";

    for (const channel of [
      IPC.skydiveStatus,
      IPC.skydiveOpen,
      IPC.skydiveHide,
      IPC.skydiveStop,
      IPC.skydiveTryAcquireMicrophone,
      IPC.skydiveReleaseMicrophone,
      IPC.skydiveSettingsGet,
      IPC.skydiveSettingsUpdate,
      IPC.skydiveSecretSet,
      IPC.skydivePermissionsGet,
      IPC.skydivePermissionsRequest,
      IPC.skydiveDryRunCheck,
      IPC.skydiveHostEventsGet,
      IPC.skydiveSnapshotConsentGet,
      IPC.skydiveSnapshotConsentSet,
      IPC.skydiveDelegate,
    ]) {
      expect(() => f.invoke(channel, evil)).toThrow("Not allowed");
      expect(() => f.invokeSubframe(channel, SERVER)).toThrow("Not allowed");
    }

    expect(() => f.invoke(IPC.skydiveOpen, SERVER, { x: "bad" })).toThrow();
    expect(() =>
      f.invoke(IPC.skydiveReleaseMicrophone, SERVER, "bad"),
    ).toThrow();
    await expect(
      f.invoke(IPC.skydiveTryAcquireMicrophone, SERVER, "extra"),
    ).rejects.toThrow();
    expect(f.skydive.tryReserveHostMicrophone).not.toHaveBeenCalled();
    expect(() =>
      f.invoke(IPC.skydiveSnapshotConsentSet, SERVER, {
        granted: true,
        ttlMs: 10_000,
      }),
    ).toThrow();
    expect(() =>
      f.invoke(IPC.skydiveDelegate, SERVER, {
        grantId: "dlg_valid_id_12345",
        allowedToolScopes: ["fs.read"],
      }),
    ).toThrow();
    expect(() =>
      f.invoke(IPC.skydiveSettingsUpdate, SERVER, "", "true"),
    ).toThrow();
    expect(() =>
      f.invoke(IPC.skydiveSecretSet, SERVER, "unknown-provider", "sk-123"),
    ).toThrow();
    expect(() =>
      f.invoke(IPC.skydivePermissionsRequest, SERVER, "microphone", "kill"),
    ).toThrow();

    expect(f.skydive.open).not.toHaveBeenCalled();
    expect(f.skydive.setSecret).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("forwards valid Skydive IPC calls and emits status events", async () => {
    const f = await fixture({}, { withSkydive: true });
    await f.invoke(IPC.skydiveStatus);
    expect(f.skydive.getStatus).toHaveBeenCalledOnce();

    await f.invoke(IPC.skydiveOpen, SERVER, { x: 10, y: 20, diameter: 28 });
    expect(f.skydive.open).toHaveBeenCalledWith({ x: 10, y: 20, diameter: 28 });

    await f.invoke(IPC.skydiveSettingsUpdate, SERVER, "mode", "guide");
    expect(f.skydive.updateSetting).toHaveBeenCalledWith("mode", "guide");

    await f.invoke(IPC.skydiveSecretSet, SERVER, "openai", "sk-test");
    expect(f.skydive.setSecret).toHaveBeenCalledWith("openai", "sk-test");

    await f.invoke(
      IPC.skydivePermissionsRequest,
      SERVER,
      "microphone",
      "prompt",
    );
    expect(f.skydive.requestPermission).toHaveBeenCalledWith(
      "microphone",
      "prompt",
    );

    await f.invoke(IPC.skydiveDryRunCheck, SERVER, "check");
    expect(f.skydive.runDryRunCheck).toHaveBeenCalledWith("check");

    await f.invoke(IPC.skydiveHostEventsGet, SERVER, "room-1");
    expect(f.skydive.getHostEvents).toHaveBeenCalledWith("room-1");

    await f.invoke(IPC.skydiveSnapshotConsentGet, SERVER);
    expect(f.skydive.getSnapshotConsent).toHaveBeenCalledOnce();

    await f.invoke(IPC.skydiveSnapshotConsentSet, SERVER, {
      granted: true,
      ttlMs: 10_000,
      allowedRoomId: "room-1",
    });
    expect(f.skydive.setSnapshotConsent).toHaveBeenCalledWith({
      granted: true,
      ttlMs: 10_000,
      allowedRoomId: "room-1",
    });

    const validDelegateIntent = {
      grantId: "dlg_main_process_grant_12345",
    };
    await f.invoke(IPC.skydiveDelegate, SERVER, validDelegateIntent);
    expect(f.skydive.executeRendererDelegationIntent).toHaveBeenCalledWith(
      validDelegateIntent,
    );

    await f.invoke(IPC.skydiveHide);
    await f.invoke(IPC.skydiveStop);
    expect(f.skydive.hide).toHaveBeenCalledOnce();
    expect(f.skydive.stopSession).toHaveBeenCalledWith("user_stop");

    f.bus.emit("skydive.changed", {
      available: true,
      enabled: true,
      state: "working",
      mode: "guide",
      settingsReady: true,
      companionConnected: true,
    });
    expect(f.send).toHaveBeenLastCalledWith(IPC.skydiveStatusEvent, {
      available: true,
      enabled: true,
      state: "working",
      mode: "guide",
      settingsReady: true,
      companionConnected: true,
    });

    const sampleHostEvent = {
      schemaVersion: 1 as const,
      eventId: "shev_1",
      seq: 1,
      kind: "turn.completed" as const,
      timestampMs: 1_700_000_000_000,
      retentionTtlMs: 300_000,
      expiresAtMs: 1_700_000_300_000,
      redactionApplied: true as const,
      snapshotConsent: { granted: false },
      summary: "Done",
      metadata: { ok: true },
      hasSnapshot: false,
    };
    f.bus.emit("skydive.host_event", sampleHostEvent);
    expect(f.send).toHaveBeenLastCalledWith(
      IPC.skydiveHostEvent,
      sampleHostEvent,
    );
    await f.host.stop("quit");
  });
});

describe("DesktopIpcModule setupTelemetry", () => {
  it("records baseline on start and enforces same-origin main-frame and decision validation", async () => {
    const setupTelemetry = {
      recordBaselineIfMissing: vi.fn(async () => {}),
      getState: vi.fn(async () => ({ eligible: true })),
      respond: vi.fn(async () => {}),
    };
    const f = await fixture({}, { setupTelemetry });

    expect(setupTelemetry.recordBaselineIfMissing).toHaveBeenCalledOnce();
    expect(await f.invoke(IPC.setupTelemetryState, SERVER)).toEqual({
      eligible: true,
    });
    await f.invoke(IPC.setupTelemetryRespond, SERVER, "share");
    expect(setupTelemetry.respond).toHaveBeenCalledWith("share");
    await f.invoke(IPC.setupTelemetryRespond, SERVER, "dismiss");
    expect(setupTelemetry.respond).toHaveBeenCalledWith("dismiss");

    expect(() =>
      f.invoke(IPC.setupTelemetryState, "https://evil.example.com"),
    ).toThrow("Not allowed");
    expect(() => f.invokeSubframe(IPC.setupTelemetryState, SERVER)).toThrow(
      "Not allowed",
    );
    expect(() =>
      f.invoke(IPC.setupTelemetryRespond, "https://evil.example.com", "share"),
    ).toThrow("Not allowed");
    expect(() =>
      f.invokeSubframe(IPC.setupTelemetryRespond, SERVER, "share"),
    ).toThrow("Not allowed");
    expect(() =>
      f.invoke(IPC.setupTelemetryRespond, SERVER, "invalid"),
    ).toThrow();
    expect(setupTelemetry.respond).toHaveBeenCalledTimes(2);

    await f.host.stop("quit");
  });
});
