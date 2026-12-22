import { createHash } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { Writable } from "node:stream";
import { isDeepStrictEqual } from "node:util";

import {
  DesktopActuatorLeaseManager,
  PROTECTED_MAC_BUNDLE_IDS,
  SKYDIVE_COMPANION_APP_NAME,
  SKYDIVE_COMPANION_EXECUTABLE,
  SKYDIVE_RESOURCES_EXECUTABLE_REL_PATH,
  SKYDIVE_TRUSTED_SYSTEM_PROXY_TOKEN,
  SkydiveEngine,
  cleanupStaleSkydiveSocketDirs,
  createSkydiveSettingsState,
  isLoopbackHostname,
  type ConnectorActionCatalog,
  type DelegationExecutionResult,
  type DelegationOperation,
  type DelegationTargetResource,
  type DelegationTier,
  type DelegationToolScope,
  type IssuedConfirmationToken,
  type RegisteredDelegationGrant,
  type RendererDelegationIntent,
  type SkydiveAnchor,
  type SkydiveCompanionTransport,
  type SkydiveDelegationHandler,
  type SkydiveHostEvent,
  type SkydiveLogger,
  type SkydivePermissionAction,
  type SkydivePermissionName,
  type SkydivePermissionsStatus,
  type SkydiveSettingsSection,
  type SkydiveSettingsState,
  type SkydiveSnapshotConsentState,
  type SkydiveStatus,
  type SkydiveStopReason,
} from "@open-skydive/core";

import type { SignedInHuman } from "./enrollment.js";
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
const ACCOUNT_LOOKUP_TIMEOUT_MS = 1_500;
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
  readonly tokenFd: number;
  readonly tokenFilePath?: string;
  readonly parentPid: number;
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
  readonly sessionCookies?: Electron.Cookies;
  readonly userData?: string;
  readonly resolveSignedInHuman?: (
    signal: AbortSignal,
  ) => Promise<SignedInHuman | undefined>;
  readonly executablePath?: string | (() => string | undefined);
  readonly platform?: NodeJS.Platform;
  readonly transport?: SkydiveCompanionTransport;
  readonly socketBaseDir?: string;
  readonly idleCaptureHibernateMs?: number;
  readonly modelBridge: SkydiveModelBridge;
  readonly resolveVoiceProxyUrl?: () => Promise<string | undefined>;
  readonly isLocalServerStarting?: () => boolean | Promise<boolean>;
  readonly probeSidecarHealth?: boolean;
  readonly hostPermissions?: SkydiveHostPermissions;
  readonly spawnCompanion?: CompanionSpawner;
  readonly onOpenSettings?: () => void;
  readonly turnTimeoutMs?: number;
  readonly companionConnectTimeoutMs?: number;
  readonly actuatorLeaseManager?: DesktopActuatorLeaseManager;
  readonly excludedWindowIds?: () => readonly number[];
  readonly delegationHandler?: SkydiveDelegationHandler & {
    cancelActive?: () => void;
    stop?: () => void;
  };
  readonly grantedWorkspaceRoots?: () => readonly string[];
  readonly connectorActionCatalog?: () => ConnectorActionCatalog;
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

export const SKYDIVE_TOKEN_PIPE_FD = 3;
const PROBE_CHUNK_BYTES = 64 * 1024;
const FD_TOKEN_MARKER = Buffer.from("SKYDIVE_CONTROL_TOKEN_FD", "utf8");
const PARENT_PID_MARKER = Buffer.from("--parent-pid", "utf8");

export interface CompanionBinaryCapabilities {
  readonly supportsFdToken: boolean;
  readonly supportsParentPidFlag: boolean;
}

const companionBinaryCapabilitiesCache = new Map<
  string,
  CompanionBinaryCapabilities
>();

/**
 * Streaming constant-memory (`64 KiB` sliding window) probe of a companion
 * executable for `SKYDIVE_CONTROL_TOKEN_FD` and `--parent-pid` support.
 * - Synthetic non-existent paths (unit tests supplying a custom `spawnCompanion`)
 *   default to modern FD mode (`true`, zero disk files).
 * - Existing binaries of ANY size are scanned without arbitrary size caps; if
 *   reading fails (e.g. execute-only `--x--x--x` permissions or I/O error),
 *   fails safe to `{ supportsFdToken: false, supportsParentPidFlag: false }`
 *   so legacy companions still authenticate via ephemeral `0600` token file.
 */
export function probeCompanionBinaryCapabilities(
  executablePath: string,
): CompanionBinaryCapabilities {
  if (!existsSync(executablePath)) {
    return { supportsFdToken: true, supportsParentPidFlag: true };
  }
  let fd: number | undefined;
  try {
    const info = statSync(executablePath);
    if (!info.isFile() || info.size <= 0) {
      return { supportsFdToken: false, supportsParentPidFlag: false };
    }
    const cacheKey = `${executablePath}:${info.mtimeMs}:${info.size}`;
    const cached = companionBinaryCapabilitiesCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    fd = openSync(executablePath, "r");
    const overlapLen =
      Math.max(FD_TOKEN_MARKER.length, PARENT_PID_MARKER.length) - 1;
    const chunkBuf = Buffer.allocUnsafe(overlapLen + PROBE_CHUNK_BYTES);
    let carry = 0;
    let position = 0;
    let supportsFdToken = false;
    let supportsParentPidFlag = false;

    while (
      position < info.size &&
      (!supportsFdToken || !supportsParentPidFlag)
    ) {
      const bytesRead = readSync(
        fd,
        chunkBuf,
        carry,
        PROBE_CHUNK_BYTES,
        position,
      );
      if (bytesRead <= 0) break;
      const windowBuf = chunkBuf.subarray(0, carry + bytesRead);
      if (!supportsFdToken && windowBuf.includes(FD_TOKEN_MARKER)) {
        supportsFdToken = true;
      }
      if (!supportsParentPidFlag && windowBuf.includes(PARENT_PID_MARKER)) {
        supportsParentPidFlag = true;
      }
      const nextCarry = Math.min(overlapLen, windowBuf.length);
      if (nextCarry > 0) {
        windowBuf.copy(chunkBuf, 0, windowBuf.length - nextCarry);
      }
      carry = nextCarry;
      position += bytesRead;
    }

    const result: CompanionBinaryCapabilities = {
      supportsFdToken,
      supportsParentPidFlag,
    };
    companionBinaryCapabilitiesCache.set(cacheKey, result);
    return result;
  } catch {
    return { supportsFdToken: false, supportsParentPidFlag: false };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export function companionSupportsFdToken(executablePath: string): boolean {
  return probeCompanionBinaryCapabilities(executablePath).supportsFdToken;
}

// Keep the host's provider credentials and process hooks out of the native child.
function companionEnvironment(): NodeJS.ProcessEnv {
  return {
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    USER: process.env.USER,
    LANG: process.env.LANG,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  };
}

export function defaultCompanionSpawner(
  options: CompanionSpawnOptions,
): ChildProcess {
  const binaryCaps = probeCompanionBinaryCapabilities(options.executablePath);
  const cliArgs = ["--control-socket", options.socketPath];
  const environment: NodeJS.ProcessEnv = {
    ...companionEnvironment(),
    SKYDIVE_CONTROL_SOCKET: options.socketPath,
  };
  if (binaryCaps.supportsParentPidFlag) {
    cliArgs.push("--parent-pid", String(options.parentPid));
  }
  if (options.tokenFilePath) {
    return spawn(options.executablePath, cliArgs, {
      env: {
        ...environment,
        SKYDIVE_CONTROL_TOKEN_FILE: options.tokenFilePath,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  }
  const child = spawn(options.executablePath, cliArgs, {
    env: {
      ...environment,
      SKYDIVE_CONTROL_TOKEN_FD: String(options.tokenFd),
    },
    stdio: ["ignore", "pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const tokenStream = child.stdio[options.tokenFd] as
    | Writable
    | null
    | undefined;
  if (tokenStream && typeof tokenStream.end === "function") {
    tokenStream.on("error", () => {});
    tokenStream.end(`${options.authToken}\n`, "utf8");
  }
  return child;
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

// Electron emits a remove/add pair for ordinary renewal. Compare only
// these two events and never keep a session identifier after the pair.
function watchSessionBoundary(
  cookies: Electron.Cookies | undefined,
  server: () => string | undefined,
  invalidate: (signedOut: boolean) => void,
): () => void {
  if (!cookies) return () => {};
  let previous: string | undefined;
  let expiry: NodeJS.Immediate | undefined;
  const changed = (
    _: unknown,
    item: Electron.Cookie,
    cause: string,
    removed: boolean,
  ) => {
    const url = server();
    if (
      !url ||
      item.name !== "teamhub_session" ||
      !item.httpOnly ||
      !item.domain
    )
      return;
    const host = new URL(url).hostname;
    if (
      host !== item.domain &&
      !(
        item.domain.startsWith(".") &&
        (host === item.domain.slice(1) || host.endsWith(item.domain))
      )
    )
      return;
    if (expiry) clearImmediate(expiry);
    expiry = undefined;
    const replaced = previous;
    previous = undefined;
    if (removed && cause === "overwrite") {
      previous = createHash("sha256").update(item.value).digest("hex");
      expiry = setImmediate(() => {
        previous = undefined;
        expiry = undefined;
        invalidate(true);
      });
      return;
    }
    if (
      !removed &&
      replaced &&
      replaced === createHash("sha256").update(item.value).digest("hex")
    )
      return;
    invalidate(removed);
  };
  cookies.on("changed", changed);
  return () => {
    cookies.off("changed", changed);
    if (expiry) clearImmediate(expiry);
    previous = undefined;
  };
}

function accountDirectory(
  userData: string,
  server: string,
  human: SignedInHuman,
): string {
  const account = createHash("sha256")
    .update(JSON.stringify([server, human.tenantId, human.actorId]))
    .digest("hex");
  const checkDirectory = (directory: string, disallowed: number) => {
    const stat = lstatSync(directory);
    if (
      !stat.isDirectory() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & disallowed) !== 0
    )
      throw new Error("Unsafe Skydive storage directory");
  };
  // Electron owns the profile, which may be readable by other users.
  // Only its owner can redirect Skydive's private subdirectories.
  checkDirectory(userData, 0o022);
  let directory = userData;
  for (const part of ["skydive", account]) {
    directory = path.join(directory, part);
    try {
      mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    checkDirectory(directory, 0o077);
  }
  return directory;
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
  #socketPath: string | undefined;
  #stopping = false;
  #openRevision = 0;
  #inputRecovery?: {
    executable: string;
    confirm: () => boolean;
    running?: Promise<boolean>;
  };
  #accountRevision = 0;
  #accountLookup?: AbortController;
  #signedOut = false;
  #switching = false;
  #resumeAfterExit: (() => void) | undefined;
  #accountTransition: Promise<void> = Promise.resolve();
  #offAccountChanged: (() => void) | undefined;
  #publisher: { release: () => void } | undefined;
  #windowShareActive = false;
  #lastError: string | undefined;
  #startingCompanion: Promise<boolean> | undefined;
  #offEngineStatus: (() => void) | undefined;
  #offHostEvents: (() => void) | undefined;
  #offLocalServerChanged: (() => void) | undefined;
  #offVoiceWindowChanged: (() => void) | undefined;
  #offComputerUseChanged: (() => void) | undefined;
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
    this.#signedOut = false;
    const account = () => {
      const { tenantId, ownerActorId, computerId, localServer, serverUrl } =
        ctx.config.get();
      return JSON.stringify([
        localServer ? "local" : serverUrl && new URL(serverUrl).origin,
        tenantId,
        ownerActorId ?? computerId,
      ]);
    };
    let identity = account();
    this.#offComputerUseChanged = ctx.bus.on("computer_use.changed", (apps) => {
      void this.notifyWindowShareCaptureState(apps.length > 0);
    });
    const refresh = (force = false): void => {
      const next = account();
      if (
        this.#stopping ||
        (!force && next === identity && (this.#engine || this.#switching))
      )
        return;
      identity = next;
      const revision = ++this.#accountRevision;
      this.#accountLookup?.abort();
      this.#switching = true;
      this.#resumeAfterExit = undefined;
      this.#openRevision++;
      this.#options.delegationHandler?.cancelActive?.();
      this.#engine?.stopSession("shutdown");
      this.#accountTransition = this.#accountTransition
        .then(async () => {
          await this.#stopEngine();
          if (this.#stopping || revision !== this.#accountRevision) return;
          if (this.#child) {
            // A signal or a timeout is not an exit. Retry only after the
            // tracked process has actually exited, using the latest scope.
            this.#resumeAfterExit = () => refresh(true);
            this.#lastError = "Waiting for previous companion to exit";
            this.#emitStatus();
            return;
          }
          await this.#startEngine(ctx, revision, refresh);
        })
        .catch(async () => {
          await this.#stopEngine();
          this.#lastError = "Skydive account switch failed";
          ctx.log.warn("skydive.account_switch_failed");
          this.#emitStatus();
        })
        .finally(() => {
          if (revision === this.#accountRevision) this.#switching = false;
        });
    };
    const offComputer = ctx.bus.on("computer.changed", () => refresh());
    const serverChanged = () => {
      this.#signedOut = false;
      refresh(true);
    };
    const offServer = ctx.bus.on("server.changed", serverChanged);
    const offMoved = ctx.bus.on("server.moved", serverChanged);
    const offSession = watchSessionBoundary(
      this.#options.sessionCookies,
      () => ctx.config.get().serverUrl,
      (signedOut) => {
        this.#signedOut = signedOut;
        refresh(true);
      },
    );
    this.#offAccountChanged = () => {
      offComputer();
      offServer();
      offMoved();
      offSession();
      this.#resumeAfterExit = undefined;
    };
    this.#accountTransition = this.#startEngine(
      ctx,
      this.#accountRevision,
      refresh,
    );
    await this.#accountTransition;
  }

  async #storagePath(
    ctx: ModuleContext,
    revision: number,
  ): Promise<string | undefined> {
    const { userData, resolveSignedInHuman, sessionCookies } = this.#options;
    const { serverUrl, localServer, tenantId } = ctx.config.get();
    if (
      this.#platform !== "darwin" ||
      !userData ||
      !path.isAbsolute(userData) ||
      !sessionCookies ||
      !resolveSignedInHuman ||
      this.#signedOut ||
      !serverUrl ||
      this.#stopping ||
      revision !== this.#accountRevision
    )
      return undefined;
    const url = new URL(serverUrl);
    const loopback = isLoopbackHostname(url.hostname);
    if (
      url.username ||
      url.password ||
      (localServer && !loopback) ||
      (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))
    )
      return undefined;

    // A slow server or delayed cookie lookup must not resurrect a previous
    // account, hold up logout, or prevent startup with an in-memory ledger.
    const lookup = new AbortController();
    this.#accountLookup = lookup;
    const timer = setTimeout(() => lookup.abort(), ACCOUNT_LOOKUP_TIMEOUT_MS);
    try {
      const cancelled = new Promise<undefined>((resolve) => {
        lookup.signal.addEventListener("abort", () => resolve(undefined), {
          once: true,
        });
      });
      const human = await Promise.race([
        resolveSignedInHuman(lookup.signal),
        cancelled,
      ]);
      const current = ctx.config.get();
      if (
        lookup.signal.aborted ||
        this.#stopping ||
        revision !== this.#accountRevision ||
        current.serverUrl !== serverUrl ||
        current.localServer !== localServer ||
        current.tenantId !== tenantId ||
        !human?.tenantId ||
        !human.actorId ||
        human.tenantId.trim() !== human.tenantId ||
        human.actorId.trim() !== human.actorId ||
        (tenantId !== undefined && tenantId !== human.tenantId)
      )
        return undefined;
      return accountDirectory(
        userData,
        localServer ? "local" : url.origin,
        human,
      );
    } catch {
      ctx.log.warn("skydive.account_storage_unavailable");
      return undefined;
    } finally {
      clearTimeout(timer);
      lookup.abort();
      if (this.#accountLookup === lookup) this.#accountLookup = undefined;
    }
  }

  async #startEngine(
    ctx: ModuleContext,
    revision: number,
    refresh: (force: boolean) => void,
  ): Promise<void> {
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

    let waitingForLocalIdentity = Boolean(
      this.#options.resolveSignedInHuman &&
      !this.#signedOut &&
      ctx.config.get().localServer &&
      (await this.#isLocalServerStarting()),
    );
    const storagePath = waitingForLocalIdentity
      ? undefined
      : await this.#storagePath(ctx, revision);
    if (this.#stopping || revision !== this.#accountRevision) return;
    if (this.#platform === "darwin") {
      cleanupStaleSkydiveSocketDirs({
        baseDir: this.#options.socketBaseDir,
      });
    }

    const engine = new SkydiveEngine({
      enabled,
      allowHardwareVerifiedSpeakerFullDuplex: true,
      awaitCommandResults: true,
      // Preserve action receipts even outside a persisted account profile.
      ...(storagePath ? { storagePath } : { dbPath: ":memory:" }),
      transport: this.#options.transport,
      baseDir: this.#options.socketBaseDir,
      idleCaptureHibernateMs: this.#options.idleCaptureHibernateMs ?? 15_000,
      actuatorLeaseManager: this.#options.actuatorLeaseManager,
      excludedWindowIds: this.#options.excludedWindowIds?.(),
      delegationHandler: this.#options.delegationHandler,
      grantedWorkspaceRoots: () => this.#resolveGrantedWorkspaceRoots(),
      connectorActionCatalog: this.#options.connectorActionCatalog,
      hostEventExtraSecrets: () => [
        ...this.activeProxySecrets(),
        ...this.activeSharedVoiceSecrets(),
      ],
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
            trustedSystemProxyToken: SKYDIVE_TRUSTED_SYSTEM_PROXY_TOKEN,
            probeSidecarHealth: this.#options.probeSidecarHealth ?? true,
          },
        );
        // Avoid logging a transient missing-key warning on cold boot before
        // LocalServer finishes resuming TeamHub; `local-server.changed` re-syncs.
        if (
          cfg.configError === "xai_missing_api_key" &&
          !this.#engine?.transport.isClientConnected &&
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

    engine.on("openCancelled", () => {
      if (this.#engine === engine) this.#openRevision++;
    });
    engine.on("uiAction", (action: { readonly action: string }) => {
      if (this.#engine !== engine) return;
      if (action.action === "open_settings") {
        this.#options.onOpenSettings?.();
      }
    });

    engine.on("settingsUpdated", () => {
      if (this.#engine !== engine) return;
      this.#persistSettingsFromEngine();
      this.#emitStatus();
    });

    this.#offEngineStatus = engine.onStatus(() => {
      if (!engine.getStatus().enabled) this.#openRevision++;
      this.#persistSettingsFromEngine();
      this.#emitStatus();
    });
    this.#offHostEvents = engine.hostEvents.subscribe((ev) => {
      if (!this.#switching && this.#engine === engine)
        this.#ctx?.bus.emit("skydive.host_event", ev);
    });

    // A web publisher can outlive enrollment. Reserve before any companion
    // handshake so native hotkeys cannot race an ongoing call.
    const publisher = this.#publisher;
    if (publisher) {
      const release = await engine.tryReserveHostMicrophone();
      if (!release) {
        await engine.stop();
        throw new Error("Unable to carry host microphone reservation");
      }
      if (this.#publisher === publisher) {
        publisher.release();
        publisher.release = release;
      } else release();
    }
    if (this.#stopping || revision !== this.#accountRevision) {
      await engine.stop();
      return;
    }
    this.#engine = engine;
    if (this.#windowShareActive)
      void engine.notifyWindowShareCaptureState(true);
    if (initialSettings.supportsVision !== rawInitialSettings.supportsVision) {
      this.#persistSettingsFromEngine();
    }
    const serverReady = async () => {
      if (await this.#isLocalServerStarting()) return;
      if (
        this.#stopping ||
        revision !== this.#accountRevision ||
        this.#engine !== engine
      )
        return;
      if (waitingForLocalIdentity) {
        waitingForLocalIdentity = false;
        refresh(true);
        return;
      }
      await this.#syncSharedVoiceKeysAndMaybeAutoEnable();
    };
    this.#offLocalServerChanged = ctx.bus.on("local-server.changed", () => {
      void serverReady().catch(() => undefined);
    });
    this.#offVoiceWindowChanged = ctx.bus.on(
      "voice_window.changed",
      (winId) => {
        const fromProvider = this.#options.excludedWindowIds?.() ?? [];
        const merged =
          winId !== undefined ? [...fromProvider, winId] : [...fromProvider];
        this.#engine?.setExcludedWindowIds(merged);
      },
    );
    if (this.#platform === "darwin" || this.#options.transport !== undefined) {
      this.#socketPath = await engine.start();
    }
    void serverReady().catch(() => undefined);
    this.#emitStatus();
  }

  async stop(_reason: StopReason): Promise<void> {
    this.#stopping = true;
    this.#openRevision++;
    this.#accountRevision++;
    this.#accountLookup?.abort();
    this.#offAccountChanged?.();
    this.#offAccountChanged = undefined;
    this.#offComputerUseChanged?.();
    this.#offComputerUseChanged = undefined;
    this.#options.delegationHandler?.stop?.();
    await this.#accountTransition.catch(() => undefined);
    await this.#stopEngine();
  }

  async #stopEngine(): Promise<void> {
    this.#offEngineStatus?.();
    this.#offEngineStatus = undefined;
    this.#offHostEvents?.();
    this.#offHostEvents = undefined;
    this.#offLocalServerChanged?.();
    this.#offLocalServerChanged = undefined;
    this.#offVoiceWindowChanged?.();
    this.#offVoiceWindowChanged = undefined;
    this.#startingCompanion = undefined;
    this.#voiceProxyUrl = undefined;
    this.#lastPermissionsQueryAt = 0;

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
    const revision = ++this.#openRevision;
    const engine = this.#requireEngine();
    const current = () =>
      revision === this.#openRevision &&
      !this.#stopping &&
      this.#engine === engine &&
      engine.getStatus().enabled;
    if (!this.isAvailable()) {
      throw new Error("Skydive companion is not available on this platform");
    }
    if (!engine.getStatus().enabled) {
      engine.setEnabled(true);
      this.#persistSettingsFromEngine();
    }
    if (this.#inputRecovery && !(await this.#verifyExitedInput())) {
      throw new Error(
        "Input release could not be verified. Check the device before continuing.",
      );
    }
    if (!current()) return;
    await this.#syncSharedVoiceKeysAndMaybeAutoEnable();
    if (!current()) return;
    if (engine.getSettingsState().voiceMode === "xai-live") {
      await this.#refreshVoiceProxyUrl();
      if (!current()) return;
    }
    await engine.reconfigureVoice();
    if (!current()) return;
    await this.#ensureCompanionConnected();
    if (!current()) return;
    engine.open(anchor, true);
    this.#emitStatus();
  }

  async hide(): Promise<void> {
    this.#openRevision++;
    const engine = this.#requireEngine();
    engine.hide();
    this.#emitStatus();
  }

  async tryReserveHostMicrophone(): Promise<(() => void) | undefined> {
    const engine = this.#engine;
    if (!engine || this.#stopping || this.#switching || this.#publisher)
      return undefined;
    const revision = this.#accountRevision;
    const release = await engine.tryReserveHostMicrophone();
    if (!release) return;
    if (
      this.#stopping ||
      engine !== this.#engine ||
      revision !== this.#accountRevision
    ) {
      release();
      return undefined;
    }
    const publisher = { release };
    this.#publisher = publisher;
    return () => {
      if (this.#publisher !== publisher) return;
      this.#publisher = undefined;
      publisher.release();
    };
  }

  notifyWindowShareCaptureState(active: boolean) {
    this.#windowShareActive = active;
    return this.#engine?.notifyWindowShareCaptureState(active);
  }

  getCapturePowerSnapshot() {
    return this.#engine?.getCapturePowerSnapshot();
  }

  async stopSession(reason: SkydiveStopReason = "user_stop"): Promise<void> {
    this.#openRevision++;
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
        await engine.reconfigureModelAdapter(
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
      await engine.reconfigureModelAdapter(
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
    if (engine.transport.isClientConnected) {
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
      if (engine.transport.isClientConnected) {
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
      if (engine.transport.isClientConnected) {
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
      if (engine.transport.isClientConnected) {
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
      !engine.transport.isClientConnected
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

  getHostEvents(targetRoomId?: string): readonly SkydiveHostEvent[] {
    if (this.#switching) return [];
    return this.#engine?.getRetainedHostEvents(targetRoomId) ?? [];
  }

  getSnapshotConsent(): SkydiveSnapshotConsentState {
    if (this.#switching) return { granted: false };
    return this.#engine?.getSnapshotConsent() ?? { granted: false };
  }

  setSnapshotConsent(options: {
    readonly granted: boolean;
    readonly ttlMs?: number;
    readonly allowedRoomId?: string;
  }): SkydiveSnapshotConsentState {
    const engine = this.#requireEngine();
    return engine.setSnapshotConsent(options);
  }

  async executeDelegation(
    request: unknown,
    options?: {
      readonly enforceActiveSession?: boolean;
      readonly requireMainProcessProvenance?: boolean;
    },
  ): Promise<DelegationExecutionResult> {
    const engine = this.#requireEngine();
    return engine.executeDelegation(request, options);
  }

  registerVerifiedDelegationGrant(params: {
    readonly turnId: string;
    readonly rawUserUtterance: string;
    readonly tier: DelegationTier;
    readonly allowedToolScopes: readonly DelegationToolScope[];
    readonly targetResource: DelegationTargetResource;
    readonly operation: DelegationOperation;
    readonly mintedBeforeObservation?: boolean;
    readonly ttlMs?: number;
    readonly grantId?: string;
  }): RegisteredDelegationGrant {
    const engine = this.#requireEngine();
    return engine.registerVerifiedDelegationGrant(params);
  }

  issueDelegationConfirmationToken(params: {
    readonly turnId: string;
    readonly ttlMs?: number;
  }): IssuedConfirmationToken {
    const engine = this.#requireEngine();
    return engine.issueDelegationConfirmationToken(params);
  }

  async executeRendererDelegationIntent(
    intent: RendererDelegationIntent,
  ): Promise<DelegationExecutionResult> {
    const engine = this.#requireEngine();
    return engine.executeRendererDelegationIntent(intent);
  }

  getSessionId(): string | undefined {
    return this.#engine?.sessionId;
  }

  #resolveGrantedWorkspaceRoots(): readonly string[] {
    if (this.#options.grantedWorkspaceRoots) {
      return this.#options.grantedWorkspaceRoots();
    }
    return this.#ctx?.config.get().workspaceGrants.map((g) => g.path) ?? [];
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
    if (!this.#engine || this.#switching || this.#stopping) {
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
      if (!engine.transport.sendJson("permissions.get", {})) {
        clearTimeout(timer);
        engine.off("permissions", onPermissions);
        resolve();
      }
    });
  }

  async #ensureCompanionConnected(): Promise<boolean> {
    const engine = this.#requireEngine();
    if (engine.transport.isClientConnected) return true;
    if (this.#stopping) return false;
    if (
      engine.transport.kind !== "uds" ||
      (this.#options.transport !== undefined &&
        this.#options.spawnCompanion === undefined)
    ) {
      return false;
    }
    this.#startingCompanion ??= this.#spawnAndWaitForAuth().finally(() => {
      if (this.#engine === engine) this.#startingCompanion = undefined;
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

    if (
      this.#child &&
      this.#child.exitCode === null &&
      this.#child.signalCode === null
    ) {
      await this.#terminateChildBounded(this.#child);
      if (this.#engine !== engine || this.#stopping) return false;
      if (this.#child) throw new Error("Previous companion has not exited");
    }

    const useFdToken = companionSupportsFdToken(executablePath);
    const legacyTokenFilePath = useFdToken
      ? undefined
      : path.join(path.dirname(socketPath), "control.token");
    const cleanupLegacyTokenFile = (): void => {
      if (!legacyTokenFilePath) return;
      try {
        rmSync(legacyTokenFilePath, { force: true });
      } catch {
        // Ignore cleanup races.
      }
    };
    if (legacyTokenFilePath) {
      cleanupLegacyTokenFile();
      writeFileSync(legacyTokenFilePath, `${engine.authToken}\n`, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
    }

    let authResolve!: (connected: boolean) => void;
    const authWait = new Promise<boolean>((resolve) => {
      authResolve = resolve;
    });
    const timer = setTimeout(() => {
      cleanupLegacyTokenFile();
      // Stop waiting, but keep tracking this child until it actually exits.
      authResolve(false);
    }, this.#options.companionConnectTimeoutMs ?? COMPANION_CONNECT_TIMEOUT_MS);
    timer.unref();

    const childSessions = new Set<string>();
    const onAuth = (auth: { pid: number }): void => {
      if (child.pid !== undefined && child.pid !== auth.pid) return;
      childSessions.add(engine.sessionId);
      cleanupLegacyTokenFile();
      clearTimeout(timer);
      authResolve(true);
    };
    engine.on("companionAuthenticated", onAuth);

    let child: ChildProcess;
    try {
      child = this.#spawnCompanion({
        executablePath,
        socketPath,
        authToken: engine.authToken,
        tokenFd: SKYDIVE_TOKEN_PIPE_FD,
        ...(legacyTokenFilePath ? { tokenFilePath: legacyTokenFilePath } : {}),
        parentPid: process.pid,
      });
    } catch (error) {
      cleanupLegacyTokenFile();
      clearTimeout(timer);
      engine.off("companionAuthenticated", onAuth);
      this.#lastError = error instanceof Error ? error.message : String(error);
      this.#emitStatus();
      throw error;
    }

    this.#child = child;
    child.stderr?.on("data", (chunk: Buffer) => {
      // Native diagnostics can include paths or provider errors.
      if (chunk.length)
        this.#ctx?.log.warn("skydive.companion_stderr", {
          bytes: chunk.length,
        });
    });
    child.once("exit", (code, signal) => {
      for (const session of childSessions) {
        const confirm = engine.notifyCompanionExited(session);
        if (confirm && !this.#stopping) {
          this.#inputRecovery = { executable: executablePath, confirm };
          void this.#verifyExitedInput();
        }
      }
      cleanupLegacyTokenFile();
      if (this.#child === child) {
        this.#child = undefined;
        this.#resumeAfterExit?.();
      }
      clearTimeout(timer);
      engine.off("companionAuthenticated", onAuth);
      authResolve(false);
      if (
        this.#engine === engine &&
        !this.#stopping &&
        code !== 0 &&
        code !== null
      ) {
        this.#lastError = `Skydive companion exited (${code})`;
        this.#ctx?.log.warn("skydive.companion_exited", { code, signal });
      }
      this.#emitStatus();
    });
    child.once("error", (error) => {
      cleanupLegacyTokenFile();
      if (this.#child === child && child.pid === undefined) {
        this.#child = undefined;
      }
      clearTimeout(timer);
      if (child.pid === undefined) engine.off("companionAuthenticated", onAuth);
      authResolve(false);
      this.#lastError = error.message;
      this.#ctx?.log.warn("skydive.companion_error", { error: error.message });
      this.#emitStatus();
    });

    const connected = await authWait;
    cleanupLegacyTokenFile();
    if (this.#engine !== engine || this.#stopping) return false;
    if (!connected && !engine.transport.isClientConnected) {
      this.#lastError = "Skydive companion failed to authenticate in time";
      await this.#terminateChildBounded(child);
      if (this.#engine !== engine || this.#stopping) return false;
      this.#emitStatus();
      throw new Error(this.#lastError);
    }
    this.#lastError = undefined;
    this.#emitStatus();
    return true;
  }

  // Only an observed child exit can create a recovery. A disconnect,
  // timeout or unverified key state keeps the original reservation pinned.
  #verifyExitedInput(): Promise<boolean> {
    const pending = this.#inputRecovery;
    if (!pending) return Promise.resolve(true);
    pending.running ??= new Promise<boolean>((resolve) => {
      execFile(
        pending.executable,
        ["--verify-input-idle"],
        {
          windowsHide: true,
          timeout: 8_000,
          maxBuffer: 256,
          env: companionEnvironment(),
        },
        (error, stdout) => {
          if (this.#inputRecovery !== pending) return resolve(false);
          if (
            !error &&
            stdout.trim() === "skydive-input-idle-v1" &&
            pending.confirm()
          ) {
            this.#inputRecovery = undefined;
            return resolve(true);
          }
          pending.running = undefined;
          if (!this.#stopping) {
            this.#lastError =
              "Input release could not be verified. Check the device before continuing.";
            this.#emitStatus();
          }
          resolve(false);
        },
      );
    });
    return pending.running;
  }

  async #restartCompanion(): Promise<void> {
    const engine = this.#engine;
    if (engine?.transport.isClientConnected) {
      engine.transport.sendJson("session.stop", { reason: "user_stop" });
    }
    if (this.#child) {
      await this.#terminateChildBounded(this.#child);
    }
    if (this.#engine === engine && !this.#stopping)
      await this.#ensureCompanionConnected();
  }

  async #refreshVoiceProxyUrl(): Promise<void> {
    if (!this.#options.resolveVoiceProxyUrl) return;
    const revision = this.#accountRevision;
    try {
      const url = await this.#options.resolveVoiceProxyUrl();
      if (revision === this.#accountRevision) this.#voiceProxyUrl = url;
    } catch {
      if (revision === this.#accountRevision) this.#voiceProxyUrl = undefined;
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

  #reconcilePermissions(
    permissions: SkydivePermissionsStatus,
  ): SkydivePermissionsStatus {
    const hostPermissions = this.#options.hostPermissions;
    if (!hostPermissions) return permissions;
    const companionConnected =
      this.#engine?.transport.isClientConnected ?? false;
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
