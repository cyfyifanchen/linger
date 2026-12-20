import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  PROTECTED_MAC_BUNDLE_IDS,
  SKYDIVE_COMPANION_APP_NAME,
  SKYDIVE_COMPANION_EXECUTABLE,
  SKYDIVE_RESOURCES_EXECUTABLE_REL_PATH,
  SkydiveEngine,
  createSkydiveSettingsState,
  type SkydiveAnchor,
  type SkydiveLogger,
  type SkydivePermissionAction,
  type SkydivePermissionName,
  type SkydivePermissionsStatus,
  type SkydiveSettingsSection,
  type SkydiveSettingsState,
  type SkydiveStatus,
  type SkydiveStopReason,
} from "@open-skydive/core";

import type { Module, ModuleContext, StopReason } from "./modules.js";
import type {
  SkydiveModelBridge,
  SkydiveSecretProvider,
} from "./skydive-model-bridge.js";

export const LINGER_PROTECTED_MAC_BUNDLE_IDS: readonly string[] = [
  "com.apple.systempreferences",
  "com.apple.keychainaccess",
  "com.apple.SecurityAgent",
  "com.apple.UserNotificationCenter",
];

const COMPANION_CONNECT_TIMEOUT_MS = 3_000;
const PERMISSIONS_QUERY_TIMEOUT_MS = 1_500;
const STOP_TOTAL_BUDGET_MS = 1_800;
const STOP_ENGINE_BUDGET_MS = 400;
const STOP_GRACEFUL_MS = 700;
const STOP_SIGTERM_MS = 500;
const STOP_SIGKILL_MS = 250;

const VOICE_RECONFIGURE_SETTINGS = new Set([
  "voiceMode",
  "xaiVoice",
  "voiceSttEnabled",
  "systemPrompt",
  "baseUrl",
  "provider",
]);

export interface CompanionSpawnOptions {
  readonly executablePath: string;
  readonly socketPath: string;
  readonly authToken: string;
  readonly tokenFile: string;
}

export type CompanionSpawner = (options: CompanionSpawnOptions) => ChildProcess;

export interface SkydiveHostPermissions {
  readonly getMicrophoneStatus: () => string;
  readonly askForMicrophoneAccess: () => Promise<boolean>;
  readonly getScreenStatus?: () => string;
  readonly isAccessibilityTrusted?: () => boolean;
  readonly promptScreenRecording?: () => Promise<void>;
  readonly promptAccessibility?: () => void;
  readonly openSystemSettings?: (
    permission: SkydivePermissionName,
  ) => Promise<void>;
  readonly relaunchApp?: () => void;
}

export interface SkydiveModuleOptions {
  readonly executablePath?: string | (() => string | undefined);
  readonly platform?: NodeJS.Platform;
  readonly socketBaseDir?: string;
  readonly modelBridge: SkydiveModelBridge;
  readonly resolveVoiceProxyUrl?: () => Promise<string | undefined>;
  readonly isLocalServerStarting?: () => boolean | Promise<boolean>;
  readonly probeSidecarHealth?: boolean;
  readonly hostPermissions?: SkydiveHostPermissions;
  readonly spawnCompanion?: CompanionSpawner;
  readonly onOpenSettings?: () => void;
  readonly turnTimeoutMs?: number;
  readonly companionConnectTimeoutMs?: number;
}

function mapMediaAccessState(
  status: string,
): "granted" | "denied" | "not_determined" | undefined {
  switch (status) {
    case "granted":
      return "granted";
    case "denied":
    case "restricted":
      return "denied";
    case "not-determined":
      return "not_determined";
    default:
      return undefined;
  }
}

function defaultCompanionSpawner(options: CompanionSpawnOptions): ChildProcess {
  return spawn(
    options.executablePath,
    ["--control-socket", options.socketPath],
    {
      env: {
        ...process.env,
        SKYDIVE_CONTROL_SOCKET: options.socketPath,
        SKYDIVE_CONTROL_TOKEN_FILE: options.tokenFile,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
}

function defaultExecutablePath(
  isPackaged: boolean,
  resourcesPath: string | undefined,
  mainDir: string,
  platform: NodeJS.Platform,
  arch: string,
): string | undefined {
  if (platform !== "darwin") return undefined;
  if (isPackaged && resourcesPath) {
    return path.join(resourcesPath, SKYDIVE_RESOURCES_EXECUTABLE_REL_PATH);
  }
  return path.join(
    mainDir,
    "../skydive",
    `${platform}-${arch}`,
    SKYDIVE_COMPANION_APP_NAME,
    "Contents",
    "MacOS",
    SKYDIVE_COMPANION_EXECUTABLE,
  );
}

export function resolveSkydiveExecutablePath(options: {
  readonly overridePath?: string;
  readonly isPackaged: boolean;
  readonly resourcesPath?: string;
  readonly mainDir: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
}): string | undefined {
  const platform = options.platform ?? process.platform;
  if (options.overridePath) return options.overridePath;
  return defaultExecutablePath(
    options.isPackaged,
    options.resourcesPath,
    options.mainDir,
    platform,
    options.arch ?? process.arch,
  );
}

export class SkydiveModule implements Module {
  readonly name = "Skydive";
  readonly dependsOn = ["Config", "PowerGuard"] as const;

  readonly #options: SkydiveModuleOptions;
  readonly #platform: NodeJS.Platform;
  readonly #spawnCompanion: CompanionSpawner;
  #ctx: ModuleContext | undefined;
  #engine: SkydiveEngine | undefined;
  #child: ChildProcess | undefined;
  #tokenFile: string | undefined;
  #socketPath: string | undefined;
  #stopping = false;
  #lastError: string | undefined;
  #startingCompanion: Promise<boolean> | undefined;
  #offEngineStatus: (() => void) | undefined;
  #offLocalServerChanged: (() => void) | undefined;
  #lastPermissionsQueryAt = 0;
  #voiceProxyUrl: string | undefined;
  #voiceModeExplicit = false;

  constructor(options: SkydiveModuleOptions) {
    this.#options = options;
    this.#platform = options.platform ?? process.platform;
    this.#spawnCompanion = options.spawnCompanion ?? defaultCompanionSpawner;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#stopping = false;
    this.#lastError = undefined;

    for (const bundleId of LINGER_PROTECTED_MAC_BUNDLE_IDS) {
      if (!PROTECTED_MAC_BUNDLE_IDS.includes(bundleId)) {
        throw new Error(
          `Skydive protected bundle ID parity mismatch: missing ${bundleId}`,
        );
      }
    }

    const {
      enabled = true,
      voiceModeExplicit = false,
      ...stored
    } = ctx.config.get().skydive ?? {};
    this.#voiceModeExplicit = Boolean(voiceModeExplicit);
    const rawInitialSettings = createSkydiveSettingsState({
      mode: "drive",
      ...stored,
    });
    // Self-heal stale persisted `supportsVision: false` on BYOK/OpenAI-compatible
    // endpoints that are actually vision-capable (older builds cleared it on switch).
    const initialSettings =
      rawInitialSettings.provider === "openai-compatible" &&
      rawInitialSettings.supportsVision === false &&
      this.#options.modelBridge.resolveAdapterConfig(rawInitialSettings)
        .supportsVision !== false
        ? { ...rawInitialSettings, supportsVision: true }
        : rawInitialSettings;
    const logger: SkydiveLogger = {
      info: (event, fields) => ctx.log.info(event, fields),
      warn: (event, fields) => ctx.log.warn(event, fields),
      error: (event, fields) => ctx.log.error(event, fields),
    };

    if (initialSettings.voiceMode === "xai-live") {
      await this.#refreshVoiceProxyUrl();
    }

    const engine = new SkydiveEngine({
      enabled,
      awaitCommandResults: true,
      baseDir: this.#options.socketBaseDir,
      logger,
      settings: initialSettings,
      modelAdapter: this.#options.modelBridge.createAdapter(initialSettings),
      modelConfigResolver: (settings) =>
        this.#options.modelBridge.resolveAdapterConfig(settings),
      isPlannerEndpointRemote: (settings) =>
        this.#options.modelBridge.isPlannerEndpointRemote(settings),
      getReusedVoiceKeyProvider: () =>
        this.#options.modelBridge.getReusedVoiceKeyProvider(),
      getReusedByokSummary: (settings) =>
        this.#options.modelBridge.getReusedByokSummary(settings),
      getProviderChoices: (settings) =>
        this.#options.modelBridge.getProviderChoices(settings),
      getModelChoices: (settings) =>
        this.#options.modelBridge.getModelChoices(settings),
      voiceConfigResolver: async (settings) => {
        const cfg = await this.#options.modelBridge.resolveVoiceConfigAsync(
          settings,
          {
            proxyUrl: this.#voiceProxyUrl,
            probeSidecarHealth: this.#options.probeSidecarHealth ?? true,
          },
        );
        // Avoid logging a transient missing-key warning on cold boot before
        // LocalServer finishes resuming TeamHub; `local-server.changed` re-syncs.
        if (
          cfg.configError === "xai_missing_api_key" &&
          !this.#engine?.server.isClientConnected &&
          (await this.#isLocalServerStarting())
        ) {
          return {
            voiceMode: cfg.voiceMode,
            handsFree: cfg.handsFree,
          };
        }
        return cfg;
      },
      turnTimeoutMs: this.#options.turnTimeoutMs,
    });

    engine.on("uiAction", (action: { readonly action: string }) => {
      if (action.action === "open_settings") {
        this.#options.onOpenSettings?.();
      }
    });

    engine.on("settingsUpdated", () => {
      this.#persistSettingsFromEngine();
      this.#emitStatus();
    });

    this.#offEngineStatus = engine.onStatus(() => {
      this.#persistSettingsFromEngine();
      this.#emitStatus();
    });

    this.#engine = engine;
    if (initialSettings.supportsVision !== rawInitialSettings.supportsVision) {
      this.#persistSettingsFromEngine();
    }
    this.#offLocalServerChanged = ctx.bus.on("local-server.changed", () => {
      void this.#syncSharedVoiceKeysAndMaybeAutoEnable().catch(() => undefined);
    });
    if (this.#platform === "darwin") {
      this.#socketPath = await engine.start();
    }
    if (!(await this.#isLocalServerStarting())) {
      void this.#syncSharedVoiceKeysAndMaybeAutoEnable().catch(() => undefined);
    }
    this.#emitStatus();
  }

  async stop(_reason: StopReason): Promise<void> {
    this.#stopping = true;
    this.#offEngineStatus?.();
    this.#offEngineStatus = undefined;
    this.#offLocalServerChanged?.();
    this.#offLocalServerChanged = undefined;

    const deadline = performance.now() + STOP_TOTAL_BUDGET_MS;
    const child = this.#child;
    const engine = this.#engine;
    this.#engine = undefined;

    if (engine) {
      const engineBudget = Math.min(
        STOP_ENGINE_BUDGET_MS,
        Math.max(80, deadline - performance.now()),
      );
      try {
        await engine.stop("shutdown", engineBudget);
      } catch (error) {
        this.#ctx?.log.warn("skydive.stop_engine_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (child) {
      const childBudget = Math.max(150, deadline - performance.now());
      await this.#terminateChildBounded(child, childBudget);
    }
    this.#cleanupTokenFile();
    this.#socketPath = undefined;
    this.#emitStatus();
  }

  isAvailable(): boolean {
    if (this.#platform !== "darwin") return false;
    const exe = this.#resolveExecutable();
    if (!exe) return false;
    return this.#options.spawnCompanion !== undefined || existsSync(exe);
  }

  getStatus(): SkydiveStatus {
    const available = this.isAvailable();
    if (!this.#engine) {
      const stored = this.#ctx?.config.get().skydive;
      return {
        available,
        enabled: stored?.enabled ?? true,
        state: "closed",
        mode: stored?.mode ?? "drive",
        settingsReady: false,
        companionConnected: false,
        ...(this.#lastError ? { error: this.#lastError } : {}),
      };
    }
    const base = this.#engine.getStatus();
    const error = base.error ?? this.#lastError;
    return {
      ...base,
      available,
      ...(error ? { error } : {}),
    };
  }

  async open(anchor?: SkydiveAnchor): Promise<void> {
    const engine = this.#requireEngine();
    if (!this.isAvailable()) {
      throw new Error("Skydive companion is not available on this platform");
    }
    if (!engine.getStatus().enabled) {
      engine.setEnabled(true);
      this.#persistSettingsFromEngine();
    }
    await this.#syncSharedVoiceKeysAndMaybeAutoEnable();
    if (engine.getSettingsState().voiceMode === "xai-live") {
      await this.#refreshVoiceProxyUrl();
    }
    await engine.reconfigureVoice();
    await this.#ensureCompanionConnected();
    engine.open(anchor, true);
    this.#emitStatus();
  }

  async hide(): Promise<void> {
    const engine = this.#requireEngine();
    engine.hide();
    this.#emitStatus();
  }

  async stopSession(reason: SkydiveStopReason = "user_stop"): Promise<void> {
    if (!this.#engine) return;
    this.#engine.stopSession(reason);
    this.#emitStatus();
  }

  async getSettings(): Promise<readonly SkydiveSettingsSection[]> {
    const engine = this.#requireEngine();
    await Promise.all([
      this.#syncSharedVoiceKeysAndMaybeAutoEnable(),
      this.#options.modelBridge.refreshModelCatalog(engine.getSettingsState()),
    ]);
    return engine.getSettings();
  }

  async updateSetting(
    id: string,
    value: string,
  ): Promise<readonly SkydiveSettingsSection[]> {
    const engine = this.#requireEngine();
    if (id === "runDryRunCheck") {
      await this.runDryRunCheck();
      return engine.getSettings();
    }
    const prevState = engine.getSettingsState();
    const prevProvider = prevState.provider;
    if (id === "modelSelection") {
      const separatorIdx = value.indexOf("::");
      if (separatorIdx <= 0) {
        throw new Error(`Invalid modelSelection value: ${value}`);
      }
      const nextProvider = value.slice(0, separatorIdx).trim();
      const nextModel = value.slice(separatorIdx + 2).trim();
      if (!nextModel) {
        throw new Error("Model name must not be empty");
      }
      if (nextProvider !== prevProvider) {
        const providerRes = engine.updateSetting("provider", nextProvider);
        if (!providerRes.ok) {
          throw new Error(
            providerRes.error ?? `Failed to switch provider to ${nextProvider}`,
          );
        }
        if (engine.getSettingsState().baseUrl.trim().length > 0) {
          engine.updateSetting("baseUrl", "");
        }
      }
      if (nextModel !== engine.getSettingsState().modelName) {
        const modelRes = engine.updateSetting("modelName", nextModel);
        if (!modelRes.ok) {
          throw new Error(
            modelRes.error ?? `Failed to update modelName to ${nextModel}`,
          );
        }
      }
      const nextSettings = engine.getSettingsState();
      await this.#options.modelBridge.refreshModelCatalog(nextSettings);
      if (engine.getStatus().error) {
        engine.setModelAdapter(
          this.#options.modelBridge.createAdapter(nextSettings),
        );
      }
      if (nextProvider !== prevProvider) {
        if (nextSettings.voiceMode === "xai-live") {
          await this.#refreshVoiceProxyUrl();
        }
        await engine.reconfigureVoice();
      }
      this.#persistSettingsFromEngine();
      this.#emitStatus();
      return engine.getSettings();
    }
    if (id === "modelName" && value.trim() === prevState.modelName) {
      return engine.getSettings();
    }
    const result = engine.updateSetting(id, value);
    if (!result.ok) {
      throw new Error(result.error ?? `Failed to update setting ${id}`);
    }
    if (id === "voiceMode") {
      this.#voiceModeExplicit = true;
      this.#persistSettingsFromEngine();
    }
    if (id === "provider") {
      const switchedProvider = engine.getSettingsState().provider;
      await this.#options.modelBridge.refreshModelCatalog(
        engine.getSettingsState(),
      );
      if (switchedProvider !== prevProvider) {
        // Clear any stale baseUrl / modelName belonging to the previous provider
        // and auto-select the new provider's best discovered/default model.
        if (engine.getSettingsState().baseUrl.trim().length > 0) {
          engine.updateSetting("baseUrl", "");
        }
        const newChoices = this.#options.modelBridge.getModelChoicesForProvider(
          switchedProvider,
          {
            ...engine.getSettingsState(),
            modelName: "",
          },
        );
        const currentModel = engine.getSettingsState().modelName.trim();
        const modelValidForProvider =
          currentModel.length > 0 &&
          currentModel !== "fake-v1" &&
          newChoices.some((choice) => choice.value === currentModel);
        if (!modelValidForProvider) {
          const defaultModel =
            this.#options.modelBridge.getDefaultModelForProvider(
              switchedProvider,
            );
          if (defaultModel && defaultModel !== currentModel) {
            engine.updateSetting("modelName", defaultModel);
          }
        }
      }
    }
    const nextSettings = engine.getSettingsState();
    // The engine already resolves and hot-swaps successful model changes. On
    // failure, replace the previous provider with the bridge's unconfigured adapter.
    if (
      engine.getStatus().error &&
      ["provider", "modelName", "baseUrl", "supportsVision"].includes(id)
    ) {
      engine.setModelAdapter(
        this.#options.modelBridge.createAdapter(nextSettings),
      );
    }
    if (VOICE_RECONFIGURE_SETTINGS.has(id)) {
      if (nextSettings.voiceMode === "xai-live") {
        await this.#refreshVoiceProxyUrl();
      }
      await engine.reconfigureVoice();
    }
    return engine.getSettings();
  }

  setSecret(provider: SkydiveSecretProvider, apiKey: string): void {
    this.#options.modelBridge.setSecret(provider, apiKey);
    if (this.#engine) {
      const activeEngine = this.#engine;
      const settings = activeEngine.getSettingsState();
      activeEngine.setModelAdapter(
        this.#options.modelBridge.createAdapter(settings),
      );
      activeEngine.clearError();
      this.#lastError = undefined;
      if (provider === "xai" || provider === "openai") {
        if (
          provider === "xai" &&
          apiKey.trim().length > 0 &&
          !this.#voiceModeExplicit &&
          settings.opensWithVoice &&
          settings.voiceMode === "off"
        ) {
          activeEngine.updateSetting("voiceMode", "xai-live");
        }
        const effectiveVoiceMode = activeEngine.getSettingsState().voiceMode;
        void (async () => {
          if (effectiveVoiceMode === "xai-live") {
            await this.#refreshVoiceProxyUrl();
          }
          if (this.#engine === activeEngine && !this.#stopping) {
            await activeEngine.reconfigureVoice();
            this.#emitStatus();
          }
        })();
      }
      this.#emitStatus();
    }
  }

  async getPermissions(): Promise<SkydivePermissionsStatus> {
    const engine = this.#requireEngine();
    if (engine.server.isClientConnected) {
      const now = Date.now();
      if (now - this.#lastPermissionsQueryAt >= 250) {
        this.#lastPermissionsQueryAt = now;
        await this.#queryLivePermissions(engine);
      }
    }
    return this.#reconcilePermissions(engine.getPermissions());
  }

  async requestPermission(
    permission: SkydivePermissionName,
    action: SkydivePermissionAction,
  ): Promise<SkydivePermissionsStatus> {
    const engine = this.#requireEngine();
    if (!this.isAvailable()) {
      return this.#reconcilePermissions(engine.getPermissions());
    }
    const hostPermissions = this.#options.hostPermissions;
    if (action === "relaunch") {
      if (hostPermissions?.relaunchApp) {
        hostPermissions.relaunchApp();
        return this.#reconcilePermissions(engine.getPermissions());
      }
      await this.#restartCompanion();
      return this.getPermissions();
    }

    // Under child_process.spawn, macOS TCC attributes microphone access to the
    // responsible parent app (Linger.app), so prompt via Electron's main process
    // and await the user's real Allow/Deny response instead of timing out.
    if (permission === "microphone" && hostPermissions) {
      if (action === "open_settings") {
        await hostPermissions.openSystemSettings?.("microphone");
      } else {
        const current = mapMediaAccessState(
          hostPermissions.getMicrophoneStatus(),
        );
        if (current === "denied") {
          await hostPermissions.openSystemSettings?.("microphone");
        } else if (current !== "granted") {
          try {
            await hostPermissions.askForMicrophoneAccess();
          } catch {
            await hostPermissions.openSystemSettings?.("microphone");
          }
        }
      }
      if (engine.server.isClientConnected) {
        this.#lastPermissionsQueryAt = Date.now();
        await this.#queryLivePermissions(engine);
      }
      return this.#reconcilePermissions(engine.getPermissions());
    }

    // Prompt Screen Recording and Accessibility directly on Linger.app (the
    // responsible TCC parent) so macOS registers the live app signature even if
    // a stale Developer-ID TCC entry exists.
    if (
      action === "prompt" &&
      permission === "screen_recording" &&
      hostPermissions?.promptScreenRecording
    ) {
      try {
        await hostPermissions.promptScreenRecording();
      } catch {
        // Fallback below opens System Settings if still not granted.
      }
      if (engine.server.isClientConnected) {
        const updated = await engine.requestPermission(permission, action);
        return this.#reconcilePermissions(updated);
      }
      const hostScreen = hostPermissions.getScreenStatus
        ? mapMediaAccessState(hostPermissions.getScreenStatus())
        : undefined;
      if (hostScreen !== "granted") {
        await hostPermissions.openSystemSettings?.("screen_recording");
      }
      return this.#reconcilePermissions(engine.getPermissions());
    }

    if (
      action === "prompt" &&
      permission === "accessibility" &&
      hostPermissions?.promptAccessibility
    ) {
      try {
        hostPermissions.promptAccessibility();
      } catch {
        // Fallback below opens System Settings if still untrusted.
      }
      if (engine.server.isClientConnected) {
        const updated = await engine.requestPermission(permission, action);
        return this.#reconcilePermissions(updated);
      }
      if (!hostPermissions.isAccessibilityTrusted?.()) {
        await hostPermissions.openSystemSettings?.("accessibility");
      }
      return this.#reconcilePermissions(engine.getPermissions());
    }

    if (
      action === "open_settings" &&
      hostPermissions?.openSystemSettings &&
      !engine.server.isClientConnected
    ) {
      await hostPermissions.openSystemSettings(permission);
      return this.#reconcilePermissions(engine.getPermissions());
    }

    await this.#ensureCompanionConnected();
    const updated = await engine.requestPermission(permission, action);
    return this.#reconcilePermissions(updated);
  }

  async runDryRunCheck(prompt?: string): Promise<{
    readonly ok: boolean;
    readonly commands: readonly string[];
    readonly error?: string;
  }> {
    const engine = this.#requireEngine();
    return engine.runDryRunCheck(prompt);
  }

  getSocketPath(): string | undefined {
    return this.#socketPath;
  }

  /**
   * Returns any non-empty credentials embedded in the resolved voice proxy URL
   * so diagnostic bundles scrub them `[REDACTED]` (`P2-01`).
   */
  activeProxySecrets(): string[] {
    if (!this.#voiceProxyUrl) return [];
    try {
      const parsed = new URL(this.#voiceProxyUrl);
      const out: string[] = [];
      for (const raw of [parsed.username, parsed.password]) {
        if (!raw) continue;
        const decoded = decodeURIComponent(raw).trim();
        if (decoded.length >= 4) out.push(decoded);
      }
      return out;
    } catch {
      return [];
    }
  }

  activeSharedVoiceSecrets(): string[] {
    return this.#options.modelBridge.activeSharedSecretValues();
  }

  async #isLocalServerStarting(): Promise<boolean> {
    if (!this.#options.isLocalServerStarting) return false;
    try {
      return Boolean(await this.#options.isLocalServerStarting());
    } catch {
      return false;
    }
  }

  async #syncSharedVoiceKeysAndMaybeAutoEnable(): Promise<void> {
    const engine = this.#engine;
    if (!engine || this.#stopping) return;
    await this.#options.modelBridge.refreshSharedVoiceKeys();
    if (this.#engine !== engine || this.#stopping) return;
    const current = engine.getSettingsState();
    if (
      current.provider === "openai-compatible" ||
      current.provider === "anthropic"
    ) {
      engine.setModelAdapter(this.#options.modelBridge.createAdapter(current));
    }
    if (
      !this.#voiceModeExplicit &&
      current.voiceMode === "off" &&
      current.opensWithVoice &&
      this.#options.modelBridge.hasEffectiveXaiKey()
    ) {
      engine.updateSetting("voiceMode", "xai-live");
      await this.#refreshVoiceProxyUrl();
      if (this.#engine === engine && !this.#stopping) {
        await engine.reconfigureVoice();
        this.#persistSettingsFromEngine();
        this.#emitStatus();
      }
      return;
    }
    if (
      current.voiceMode === "xai-live" &&
      this.#options.modelBridge.hasEffectiveXaiKey() &&
      (engine.getStatus().error === "xai_missing_api_key" ||
        !engine.voice.isXaiConfigured)
    ) {
      await this.#refreshVoiceProxyUrl();
      if (this.#engine === engine && !this.#stopping) {
        await engine.reconfigureVoice();
        this.#emitStatus();
      }
    }
  }

  #requireEngine(): SkydiveEngine {
    if (!this.#engine) {
      throw new Error("SkydiveModule has not started");
    }
    return this.#engine;
  }

  #resolveExecutable(): string | undefined {
    const source = this.#options.executablePath;
    return typeof source === "function" ? source() : source;
  }

  async #queryLivePermissions(engine: SkydiveEngine): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        engine.off("permissions", onPermissions);
        resolve();
      }, PERMISSIONS_QUERY_TIMEOUT_MS);
      timer.unref();
      const onPermissions = (): void => {
        clearTimeout(timer);
        resolve();
      };
      engine.once("permissions", onPermissions);
      if (!engine.server.sendJson("permissions.get", {})) {
        clearTimeout(timer);
        engine.off("permissions", onPermissions);
        resolve();
      }
    });
  }

  async #ensureCompanionConnected(): Promise<boolean> {
    const engine = this.#requireEngine();
    if (engine.server.isClientConnected) return true;
    if (this.#stopping) return false;
    this.#startingCompanion ??= this.#spawnAndWaitForAuth().finally(() => {
      this.#startingCompanion = undefined;
    });
    return this.#startingCompanion;
  }

  async #spawnAndWaitForAuth(): Promise<boolean> {
    const engine = this.#requireEngine();
    const socketPath = this.#socketPath;
    const executablePath = this.#resolveExecutable();
    if (!socketPath || !executablePath) {
      throw new Error("Skydive companion executable or socket is unavailable");
    }
    if (!this.#options.spawnCompanion && !existsSync(executablePath)) {
      throw new Error(
        `Skydive companion binary not found at ${executablePath}`,
      );
    }

    if (this.#child && this.#child.exitCode === null && !this.#child.killed) {
      await this.#terminateChildBounded(this.#child);
    }

    this.#cleanupTokenFile();
    const tokenFile = path.join(path.dirname(socketPath), "control.token");
    mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
    writeFileSync(tokenFile, `${engine.authToken}\n`, { mode: 0o600 });
    this.#tokenFile = tokenFile;

    let authResolve!: (connected: boolean) => void;
    const authWait = new Promise<boolean>((resolve) => {
      authResolve = resolve;
    });
    const timer = setTimeout(() => {
      engine.off("companionAuthenticated", onAuth);
      authResolve(false);
    }, this.#options.companionConnectTimeoutMs ?? COMPANION_CONNECT_TIMEOUT_MS);
    timer.unref();

    const onAuth = (): void => {
      clearTimeout(timer);
      authResolve(true);
    };
    engine.once("companionAuthenticated", onAuth);

    let child: ChildProcess;
    try {
      child = this.#spawnCompanion({
        executablePath,
        socketPath,
        authToken: engine.authToken,
        tokenFile,
      });
    } catch (error) {
      clearTimeout(timer);
      engine.off("companionAuthenticated", onAuth);
      this.#cleanupTokenFile();
      this.#lastError = error instanceof Error ? error.message : String(error);
      this.#emitStatus();
      throw error;
    }

    this.#child = child;
    child.stderr?.on("data", (chunk: Buffer) => {
      const line = chunk.toString("utf8").trim();
      if (line) {
        this.#ctx?.log.warn("skydive.companion_stderr", {
          line: line.slice(0, 400),
        });
      }
    });
    child.once("exit", (code, signal) => {
      if (this.#child === child) {
        this.#child = undefined;
      }
      this.#cleanupTokenFile();
      clearTimeout(timer);
      engine.off("companionAuthenticated", onAuth);
      authResolve(false);
      if (!this.#stopping && code !== 0 && code !== null) {
        this.#lastError = `Skydive companion exited (${code})`;
        this.#ctx?.log.warn("skydive.companion_exited", { code, signal });
      }
      this.#emitStatus();
    });
    child.once("error", (error) => {
      if (this.#child === child) {
        this.#child = undefined;
      }
      this.#cleanupTokenFile();
      clearTimeout(timer);
      engine.off("companionAuthenticated", onAuth);
      authResolve(false);
      this.#lastError = error.message;
      this.#ctx?.log.warn("skydive.companion_error", { error: error.message });
      this.#emitStatus();
    });

    const connected = await authWait;
    if (!connected && !engine.server.isClientConnected) {
      this.#lastError = "Skydive companion failed to authenticate in time";
      await this.#terminateChildBounded(child);
      if (this.#child === child) {
        this.#child = undefined;
      }
      this.#cleanupTokenFile();
      this.#emitStatus();
      throw new Error(this.#lastError);
    }
    this.#lastError = undefined;
    this.#emitStatus();
    return true;
  }

  async #restartCompanion(): Promise<void> {
    const engine = this.#engine;
    if (engine?.server.isClientConnected) {
      engine.server.sendJson("session.stop", { reason: "user_stop" });
    }
    if (this.#child) {
      await this.#terminateChildBounded(this.#child);
    }
    await this.#ensureCompanionConnected();
  }

  async #refreshVoiceProxyUrl(): Promise<void> {
    if (!this.#options.resolveVoiceProxyUrl) return;
    try {
      this.#voiceProxyUrl = await this.#options.resolveVoiceProxyUrl();
    } catch {
      this.#voiceProxyUrl = undefined;
    }
  }

  async #terminateChildBounded(
    child: ChildProcess,
    budgetMs: number = STOP_GRACEFUL_MS + STOP_SIGTERM_MS + STOP_SIGKILL_MS,
  ): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    const total = Math.max(150, budgetMs);
    const gracefulMs = Math.min(STOP_GRACEFUL_MS, Math.floor(total * 0.45));
    const sigtermMs = Math.min(STOP_SIGTERM_MS, Math.floor(total * 0.35));
    const sigkillMs = Math.max(50, total - gracefulMs - sigtermMs);

    const waitExit = (timeoutMs: number): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve(true);
          return;
        }
        const timer = setTimeout(() => {
          child.off("exit", onExit);
          resolve(false);
        }, timeoutMs);
        timer.unref();
        const onExit = (): void => {
          clearTimeout(timer);
          resolve(true);
        };
        child.once("exit", onExit);
      });

    if (await waitExit(gracefulMs)) return;
    try {
      child.kill("SIGTERM");
    } catch {
      return;
    }
    if (await waitExit(sigtermMs)) return;
    try {
      child.kill("SIGKILL");
    } catch {
      return;
    }
    await waitExit(sigkillMs);
  }

  #cleanupTokenFile(): void {
    const tokenFile = this.#tokenFile;
    this.#tokenFile = undefined;
    if (!tokenFile) return;
    try {
      rmSync(tokenFile, { force: true });
    } catch {
      // Best-effort cleanup of ephemeral token file.
    }
  }

  #reconcilePermissions(
    permissions: SkydivePermissionsStatus,
  ): SkydivePermissionsStatus {
    const hostPermissions = this.#options.hostPermissions;
    if (!hostPermissions) return permissions;
    const companionConnected = this.#engine?.server.isClientConnected ?? false;
    const hostMic = mapMediaAccessState(hostPermissions.getMicrophoneStatus());
    const hostScreen =
      !companionConnected && hostPermissions.getScreenStatus
        ? mapMediaAccessState(hostPermissions.getScreenStatus())
        : undefined;
    const hostAccessibility =
      !companionConnected && hostPermissions.isAccessibilityTrusted
        ? hostPermissions.isAccessibilityTrusted()
          ? ("granted" as const)
          : ("denied" as const)
        : undefined;

    const nextScreen = hostScreen ?? permissions.screen_recording;
    const nextAccessibility = hostAccessibility ?? permissions.accessibility;
    const nextMic = hostMic ?? permissions.microphone;
    if (
      nextScreen === permissions.screen_recording &&
      nextAccessibility === permissions.accessibility &&
      nextMic === permissions.microphone
    ) {
      return permissions;
    }
    return {
      ...permissions,
      screen_recording: nextScreen,
      accessibility: nextAccessibility,
      microphone: nextMic,
    };
  }

  #persistSettingsFromEngine(): void {
    if (!this.#ctx || !this.#engine) return;
    const current = this.#engine.getSettingsState();
    const prev = this.#ctx.config.get().skydive;
    const enabled = this.#engine.getStatus().enabled;
    const nextConfig: SkydiveSettingsState & {
      readonly enabled: boolean;
      readonly voiceModeExplicit?: boolean;
    } = {
      ...current,
      enabled,
      ...(this.#voiceModeExplicit ? { voiceModeExplicit: true } : {}),
    };
    if (isDeepStrictEqual(prev, nextConfig)) {
      return;
    }
    this.#ctx.config.update({ skydive: nextConfig });
  }

  #emitStatus(): void {
    if (!this.#ctx) return;
    this.#ctx.bus.emit("skydive.changed", this.getStatus());
  }
}
