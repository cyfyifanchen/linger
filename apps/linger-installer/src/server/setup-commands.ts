// Headless commands the desktop setup page runs before anything is
// installed: which AI runtimes this computer has and whether they are signed
// in, installing one, its sign-in, pricing a local model picked in setup, and
// downloading the planned local model in the background. Each writes JSON lines on stdout; sign-in codes arrive
// on stdin and are never written back.
import type { spawnDaemonRuntimeLogin } from "@linger/local-installation/daemon-runtime-setup";
import {
  hasManagedHarness,
  inspectRuntime,
  inspectRuntimeDescriptors,
  prepareRuntime,
  runtimeEnvironmentFromDescriptors,
  type NativeRuntime,
} from "@linger/local-installation/managed-runtimes";
import type { InstallOutcome } from "@linger/local-installation/events";
import {
  PREPARE_EVENT_SCHEMA,
  runDaemonSetup,
  type DaemonSetupRun,
} from "@linger/local-installation/daemon-setup";
import { LIBRARY_MODEL_ID } from "@linger/local-installation/setup-plan";
import {
  checkSetupModel,
  type SetupModelCheck,
} from "@linger/local-installation/setup-models";
import { sleep } from "@linger/service-kit";
import {
  RuntimeLoginManager,
  runtimeCheckFailure,
  type LoginMethod,
  type RuntimeLoginInput,
} from "./runtime-login.js";

export const SETUP_RUNTIMES: readonly NativeRuntime[] = [
  "codex",
  "claude",
  "pi",
  "antigravity",
];
export function setupRuntime(value: string): NativeRuntime {
  if (!(SETUP_RUNTIMES as readonly string[]).includes(value))
    throw new Error("Invalid runtime.");
  return value as NativeRuntime;
}
export function libraryModel(value: string): string {
  if (!LIBRARY_MODEL_ID.test(value)) throw new Error("Invalid local model.");
  return value;
}
type Line = Record<string, unknown>;
type Write = (line: Line) => void;

export interface SetupRuntimeRow {
  runtime: NativeRuntime;
  installed: boolean;
  // Pi has no sign-in of its own; it is never signed in.
  signedIn: boolean;
  version?: string;
  // The check itself failed; the row is unknown, not missing.
  unknown?: true;
  checkMessage?: string;
}
/** Each runtime as the computer has it now, through its managed profile. */
export async function runtimeStatus(
  home: string,
  dependencies: { inspect?: typeof inspectRuntime } = {},
): Promise<{ runtimes: SetupRuntimeRow[] }> {
  const inspect = dependencies.inspect ?? inspectRuntime;
  const runtimes = await Promise.all(
    SETUP_RUNTIMES.map(async (runtime): Promise<SetupRuntimeRow> => {
      try {
        const state = await inspect(runtime, {
          home,
          env: process.env,
          signal: AbortSignal.timeout(90_000),
        });
        const version = state.descriptor.version;
        const failure = runtimeCheckFailure(state.descriptor);
        return {
          runtime,
          installed: state.installed,
          signedIn:
            !failure && runtime !== "pi" && state.installed && state.ready,
          ...(typeof version === "string" && version ? { version } : {}),
          ...(failure ? { checkMessage: failure.message } : {}),
        };
      } catch {
        return { runtime, installed: false, signedIn: false, unknown: true };
      }
    }),
  );
  return { runtimes };
}

/**
 * Installs one runtime the way an installation does (the harness plan and
 * apply), reusing one already installed. Byte progress goes out as
 * {"event":"progress"} lines, a few a second; the last line is the outcome.
 */
export async function prepareSetupRuntime(
  home: string,
  runtime: NativeRuntime,
  options: {
    signal: AbortSignal;
    write: Write;
    prepare?: typeof prepareRuntime;
  },
): Promise<{ installed: boolean; signedIn: boolean; message?: string }> {
  let sent = 0;
  const outcome = await (options.prepare ?? prepareRuntime)(runtime, {
    home,
    signal: options.signal,
    reuseInstalled: true,
    onEvent: (event) => {
      const progress = event.progress;
      if (event.kind !== "stage" || progress?.unit !== "bytes") return;
      const done = progress.total === progress.completed;
      if (!done && Date.now() - sent < 250) return;
      sent = Date.now();
      options.write({
        event: "progress",
        completed: progress.completed,
        ...(progress.total ? { total: progress.total } : {}),
      });
    },
  }).catch((error: unknown): InstallOutcome => {
    options.signal.throwIfAborted();
    return {
      code: 1,
      state: "failed",
      message: error instanceof Error ? error.message : String(error),
    };
  });
  const code = (outcome.details as { code?: unknown } | undefined)?.code;
  const installed = outcome.code === 0 || code === "RUNTIME_AUTH_REQUIRED";
  return {
    installed,
    signedIn: outcome.code === 0 && runtime !== "pi",
    ...(installed ? {} : { message: outcome.message.slice(0, 600) }),
  };
}

/**
 * Runs one runtime's own sign-in before any installation exists. Snapshots
 * go out as lines whenever they change, until it is signed in or ends; each
 * stdin line is a code the vendor's page showed. Aborting stops the login.
 */
export async function setupRuntimeLogin(
  home: string,
  runtime: NativeRuntime,
  options: {
    signal: AbortSignal;
    write: Write;
    codes?: AsyncIterable<string>;
    method?: LoginMethod;
    pollMs?: number;
    manager?: RuntimeLoginManager;
    inspect?: typeof inspectRuntime;
    inspectDescriptors?: typeof inspectRuntimeDescriptors;
    spawnDaemonLogin?: typeof spawnDaemonRuntimeLogin;
  },
): Promise<void> {
  // Resolve the runtime's environment once per login invocation rather than
  // re-probing descriptors on every status poll.
  let environmentPromise: Promise<NodeJS.ProcessEnv> | undefined;
  const environment = () => {
    environmentPromise ??= hasManagedHarness(home, runtime)
      .then((managed) =>
        managed
          ? (options.inspectDescriptors ?? inspectRuntimeDescriptors)(home, {
              runtime,
              env: process.env,
            })
          : [],
      )
      .then((rows) =>
        runtimeEnvironmentFromDescriptors(
          rows.filter((row) => row.runtime === runtime),
        ),
      )
      .catch((error: unknown) => {
        environmentPromise = undefined;
        throw error;
      });
    return environmentPromise;
  };
  const manager =
    options.manager ??
    new RuntimeLoginManager(
      options.inspect ?? inspectRuntime,
      process.platform,
      15 * 60_000,
      environment,
      options.spawnDaemonLogin,
    );
  const input: RuntimeLoginInput = {
    instance: "setup",
    home,
    root: home,
    runtime,
  };
  let last = "";
  let ended = false;
  const send = (snapshot: Line) => {
    const text = JSON.stringify(snapshot);
    if (text !== last) options.write(snapshot);
    last = text;
    if (snapshot.state === "ready" || snapshot.state === "failed") ended = true;
  };
  const isTimeout = (error: unknown): boolean => {
    let current: unknown = error;
    for (
      let depth = 0;
      depth < 4 && current && typeof current === "object";
      depth++
    ) {
      const value = current as {
        name?: unknown;
        code?: unknown;
        cause?: unknown;
      };
      if (value.name === "TimeoutError" || value.code === "COMMAND_TIMEOUT")
        return true;
      current = value.cause;
    }
    return false;
  };
  const failed = (error: unknown): Line =>
    isTimeout(error)
      ? {
          state: "failed",
          reason: "timed_out",
          message: "Sign-in timed out. Retry or sign in later.",
        }
      : {
          state: "failed",
          reason: "probe_error",
          message:
            error instanceof Error ? error.message : "Sign-in could not start.",
        };
  const stopped = new Promise<void>((resolve) => {
    if (options.signal.aborted) resolve();
    options.signal.addEventListener("abort", () => resolve(), { once: true });
  });
  try {
    send(
      await manager
        .start(input, undefined, options.method)
        .catch((error: unknown) => failed(error)),
    );
    if (options.codes)
      void (async () => {
        for await (const raw of options.codes!) {
          const code = raw.trim();
          if (!code || ended || options.signal.aborted) continue;
          send(
            await manager
              .start(input, code)
              .catch((error: unknown) => failed(error)),
          );
        }
      })().catch(() => undefined);
    while (!ended && !options.signal.aborted) {
      await Promise.race([
        stopped,
        new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 1500)),
      ]);
      if (options.signal.aborted) break;
      send(
        await manager.status(input).catch((error: unknown) => failed(error)),
      );
    }
  } finally {
    if (!ended) manager.cancel(input.instance);
    manager.close();
  }
}

/**
 * Whether the local model picked in setup fits this computer now: the same
 * offline plan the install makes, priced and then thrown away.
 */
export async function checkLocalModel(
  home: string,
  model: string,
  options: {
    signal: AbortSignal;
    runDaemon?: DaemonSetupRun;
    daemonStateDirectory?: string;
  },
): Promise<SetupModelCheck> {
  return checkSetupModel(home, model, {
    signal: options.signal,
    ...(options.runDaemon ? { runDaemon: options.runDaemon } : {}),
    ...(options.daemonStateDirectory
      ? { daemonStateDirectory: options.daemonStateDirectory }
      : {}),
  });
}

/**
 * Downloads a model into the model library, as Settings › Models does,
 * without loading it. Progress goes out as {"event":"progress"} lines; the
 * last line is the outcome. A busy library (`JOB_RUNNING`) is retried a few
 * times, since an installation that just stopped may still hold it.
 */
export async function downloadLocalModel(
  home: string,
  model: string,
  options: {
    signal: AbortSignal;
    write: Write;
    runDaemon?: DaemonSetupRun;
    daemonStateDirectory?: string;
    retryMs?: number;
  },
): Promise<{ state: "done" | "failed"; code?: string; message?: string }> {
  let sent = 0;
  for (let attempt = 0; ; attempt++) {
    let buffer = "";
    let error: { code?: string; message?: string } | undefined;
    let result = false;
    const line = (text: string) => {
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }
      if (
        event?.schema !== PREPARE_EVENT_SCHEMA &&
        event?.schema !== "localmodels.library-event/v1"
      )
        return;
      if (event.event === "progress") {
        const count = (value: unknown) =>
          typeof value === "number" && Number.isFinite(value) && value >= 0
            ? Math.round(value)
            : undefined;
        const completed = count(event.done);
        const total = count(event.total);
        if (completed === undefined) return;
        if (Date.now() - sent < 500 && completed !== total) return;
        sent = Date.now();
        const rate = count(event.bytes_per_second);
        options.write({
          event: "progress",
          phase: event.phase === "verify" ? "verify" : "download",
          completed,
          ...(total ? { total } : {}),
          ...(rate !== undefined ? { bytesPerSecond: rate } : {}),
        });
      } else if (event.event === "result") {
        result = event.ok !== false;
      } else if (event.event === "error") {
        error = {
          ...(typeof event.code === "string" ? { code: event.code } : {}),
          ...(typeof event.detail === "string"
            ? { message: event.detail.slice(0, 300) }
            : {}),
        };
      }
    };
    const outcome = await runDaemonSetup(
      ["prepare", model, "--jsonl", "--download-only"],
      {
        home,
        signal: options.signal,
        ...(options.runDaemon ? { run: options.runDaemon } : {}),
        ...(options.daemonStateDirectory
          ? { daemonStateDirectory: options.daemonStateDirectory }
          : {}),
        capture: false,
        onOutput: (chunk) => {
          buffer += chunk;
          if (buffer.length > 128000) buffer = buffer.slice(-64000);
          for (;;) {
            const newline = buffer.indexOf("\n");
            if (newline < 0) break;
            line(buffer.slice(0, newline).trim());
            buffer = buffer.slice(newline + 1);
          }
        },
      },
    );
    if (!outcome) {
      return {
        state: "failed",
        message: "The Computer daemon could not prepare the local model.",
      };
    }
    if (buffer.trim()) line(buffer.trim());
    if (outcome.code === 0 && (result || !error)) return { state: "done" };
    if (error?.code === "JOB_RUNNING" && attempt < 5) {
      await sleep(options.retryMs ?? 3000, options.signal);
      options.signal.throwIfAborted();
      continue;
    }
    return {
      state: "failed",
      ...(error?.code ? { code: error.code } : {}),
      message:
        error?.message ?? `The model download stopped (exit ${outcome.code}).`,
    };
  }
}
