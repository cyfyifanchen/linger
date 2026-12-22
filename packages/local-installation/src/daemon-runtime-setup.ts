import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import {
  isAbsoluteForPlatform,
  resolveDaemonExecutable,
} from "./daemon-executable.js";
import type { InstallerEvent } from "./events.js";
import type { LocalmodelsComputerTool } from "./localmodels-computer.js";
import type { DaemonProbeRuntimeKind } from "./daemon-runtime-probe.js";
import { runProcess } from "./process.js";

export const DAEMON_RUNTIME_SETUP_SCHEMA = "linger.daemon.runtime-setup/v1";

export type DaemonRuntimeSetupRuntime = "codex" | "claude" | "antigravity";

/**
 * Subscription runtimes managed through `linger-computer-daemon runtime-setup`.
 * Pi is strictly Linger-managed for Local Models and BYOK via bundled Pi or
 * direct `localmodels harness` installation, never `runtime-setup`.
 */
export function isDaemonRuntimeSetupRuntime(
  runtime: DaemonProbeRuntimeKind,
): runtime is DaemonRuntimeSetupRuntime {
  return (
    runtime === "codex" || runtime === "claude" || runtime === "antigravity"
  );
}

export interface DaemonRuntimeSetupProgress {
  readonly completed: number;
  readonly total?: number;
}

export interface DaemonRuntimeSetupStatusPayload {
  readonly runtime: DaemonProbeRuntimeKind;
  readonly phase:
    | "idle"
    | "installing"
    | "installed"
    | "awaiting_oauth"
    | "completing"
    | "ready"
    | "failed";
  readonly auth_url?: string;
  readonly user_code?: string;
  readonly accepts_code?: boolean;
  readonly progress?: DaemonRuntimeSetupProgress;
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly retryable?: boolean;
  };
}

export interface DaemonRuntimeSetupEvent {
  readonly schema: typeof DAEMON_RUNTIME_SETUP_SCHEMA;
  readonly event: "status" | "result" | "error";
  readonly status?: DaemonRuntimeSetupStatusPayload;
  readonly browser_captured?: boolean;
  readonly executable?: string;
  readonly version?: string;
  readonly installed?: boolean;
  readonly authenticated?: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly retryable?: boolean;
}

export interface DaemonRuntimeInstallOptions {
  readonly runtime: DaemonProbeRuntimeKind;
  readonly harnessRoot: string;
  readonly tool?: LocalmodelsComputerTool;
  readonly nodeExecutable?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly daemonExecutable?: string;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly onEvent?: (event: InstallerEvent) => void;
  readonly run?: typeof runProcess;
}

export interface DaemonRuntimeInstallResult {
  readonly installed: boolean;
  readonly authenticated: boolean;
  readonly executable?: string;
  readonly version?: string;
  readonly status?: DaemonRuntimeSetupStatusPayload;
}

export function parseDaemonRuntimeSetupEvent(
  line: string,
): DaemonRuntimeSetupEvent | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const obj = parsed as Partial<DaemonRuntimeSetupEvent>;
  if (obj.schema !== DAEMON_RUNTIME_SETUP_SCHEMA) return undefined;
  if (
    obj.event !== "status" &&
    obj.event !== "result" &&
    obj.event !== "error"
  ) {
    return undefined;
  }
  return obj as DaemonRuntimeSetupEvent;
}

/**
 * Installs or updates a runtime by delegating to
 * `linger-computer-daemon runtime-setup install --jsonl`, reusing the exact
 * same Go `runtimesetup.Manager` and native installer as the
 * resident daemon. Returns `null` when no daemon executable is available.
 */
export async function installRuntimeWithDaemon(
  options: DaemonRuntimeInstallOptions,
): Promise<DaemonRuntimeInstallResult | null> {
  options.signal?.throwIfAborted();
  if (!isDaemonRuntimeSetupRuntime(options.runtime)) return null;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const daemon = options.run
    ? (options.daemonExecutable ?? env.LINGER_COMPUTER_DAEMON ?? null)
    : resolveDaemonExecutable(env, options.daemonExecutable, platform);
  if (!daemon) return null;

  const args: string[] = [
    "runtime-setup",
    "install",
    "--runtime",
    options.runtime,
    "--harness-root",
    path.resolve(options.harnessRoot),
    "--jsonl",
  ];
  if (options.tool) {
    args.push(
      "--python",
      options.tool.python,
      "--module-dir",
      options.tool.moduleDirectory,
      "--state-dir",
      options.tool.stateDirectory,
    );
    if (options.tool.baseDirectory) {
      args.push("--base-dir", options.tool.baseDirectory);
    }
  }
  if (
    options.nodeExecutable &&
    isAbsoluteForPlatform(options.nodeExecutable, platform)
  ) {
    args.push("--node", options.nodeExecutable);
  }

  let buffer = "";
  let finalResult: DaemonRuntimeInstallResult | undefined;
  let lastError: { code?: string; message?: string } | undefined;

  const consumeLine = (rawLine: string) => {
    const event = parseDaemonRuntimeSetupEvent(rawLine);
    if (!event) return;
    if (event.event === "status" && event.status) {
      const progress = event.status.progress;
      if (
        event.status.phase === "installing" &&
        progress &&
        typeof progress.completed === "number"
      ) {
        options.onEvent?.({
          kind: "stage",
          stage: "runtime",
          state: "running",
          message: `Installing ${options.runtime}…`,
          progress: {
            unit: "bytes",
            completed: progress.completed,
            ...(typeof progress.total === "number" && progress.total > 0
              ? { total: progress.total }
              : {}),
            subject: "harness",
            name: options.runtime,
          },
        });
      }
      return;
    }
    if (event.event === "result") {
      finalResult = {
        installed: event.installed === true,
        authenticated: event.authenticated === true,
        ...(event.executable ? { executable: event.executable } : {}),
        ...(event.version ? { version: event.version } : {}),
        ...(event.status ? { status: event.status } : {}),
      };
      return;
    }
    if (event.event === "error") {
      lastError = {
        ...(event.code ? { code: event.code } : {}),
        ...(event.message ? { message: event.message } : {}),
      };
    }
  };

  const run = options.run ?? runProcess;
  const outcome = await run(daemon, args, {
    env,
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? 20 * 60_000,
    capture: false,
    onStdout: (chunk) => {
      buffer += chunk;
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        consumeLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    },
  });
  if (buffer.trim()) consumeLine(buffer);
  options.signal?.throwIfAborted();

  if (outcome.code !== 0) {
    const code = lastError?.code ?? "RUNTIME_ACTION_FAILED";
    const message =
      lastError?.message ??
      `Runtime ${options.runtime} setup failed (exit ${outcome.code}).`;
    throw Object.assign(new Error(message), { code });
  }
  if (!finalResult?.installed || !finalResult.executable) {
    throw Object.assign(
      new Error(
        `Runtime ${options.runtime} did not report an installed executable.`,
      ),
      { code: "RUNTIME_ACTION_FAILED" },
    );
  }
  return finalResult;
}

export interface DaemonRuntimeLoginSpawnOptions {
  readonly runtime: DaemonProbeRuntimeKind;
  readonly harnessRoot?: string;
  readonly executable?: string;
  readonly method?: "browser" | "device";
  readonly env?: NodeJS.ProcessEnv;
  readonly daemonExecutable?: string;
  readonly platform?: NodeJS.Platform;
}

/**
 * Spawns `linger-computer-daemon runtime-setup login --jsonl` so Desktop Setup
 * and Linger Installer run the exact same OAuth capture engine as Web Settings.
 * Returns `null` when no daemon executable is available.
 */
export function spawnDaemonRuntimeLogin(
  options: DaemonRuntimeLoginSpawnOptions,
): ChildProcess | null {
  if (!isDaemonRuntimeSetupRuntime(options.runtime)) return null;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const daemon = resolveDaemonExecutable(
    env,
    options.daemonExecutable,
    platform,
  );
  if (!daemon) return null;

  const args: string[] = [
    "runtime-setup",
    "login",
    "--runtime",
    options.runtime,
    "--jsonl",
  ];
  if (
    options.harnessRoot &&
    isAbsoluteForPlatform(options.harnessRoot, platform)
  ) {
    args.push("--harness-root", options.harnessRoot);
  }
  if (
    options.executable &&
    isAbsoluteForPlatform(options.executable, platform)
  ) {
    args.push("--executable", options.executable);
  }
  if (options.method) {
    args.push("--method", options.method);
  }

  return spawn(daemon, args, {
    env,
    shell: false,
    detached: platform !== "win32",
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
}
