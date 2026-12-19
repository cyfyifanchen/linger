import { usesBrowserOAuth } from "@linger/local-installation/runtime-login-mode";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import {
  inspectRuntime,
  type NativeRuntime,
  type RuntimeDescriptor,
} from "@linger/local-installation/managed-runtimes";
import {
  parseDaemonRuntimeSetupEvent,
  spawnDaemonRuntimeLogin,
} from "@linger/local-installation/daemon-runtime-setup";
import { managedRuntimeEnvironment } from "@linger/local-installation/managed-codex";
import { windowsTreeTermination } from "@linger/local-installation/process";
import type { components } from "@linger/wire-contracts/linger-installer/types";

type Snapshot = components["schemas"]["RuntimeLogin"];
/** Codex's two logins: the one that calls back to this computer, or a device code. */
export type LoginMethod = "browser" | "device";
export interface RuntimeLoginInput {
  instance: string;
  home: string;
  root: string;
  runtime: NativeRuntime;
}
type Input = RuntimeLoginInput;
interface Session {
  runtime: NativeRuntime;
  method: LoginMethod | undefined;
  snapshot: Snapshot;
  child: ChildProcess;
  timer: ReturnType<typeof setTimeout>;
  killTimer?: ReturnType<typeof setTimeout>;
}

const PROBE_TIMEOUT_MS = 45_000;
const CANCEL_GRACE_MS = 1_500;

export function runtimeCheckFailure(
  descriptor: RuntimeDescriptor,
): { reason: "incompatible" | "probe_error"; message: string } | undefined {
  if (descriptor.status === "incompatible") {
    const { version, requiredVersion } = descriptor;
    return {
      reason: "incompatible",
      message:
        descriptor.diagnostic ||
        (version && requiredVersion
          ? `Runtime version ${version} is incompatible. Linger requires a supported build of ${requiredVersion} or newer.`
          : "The runtime is incompatible. Update it, then retry."),
    };
  }
  if (descriptor.status === "error") {
    return {
      reason: "probe_error",
      message: descriptor.diagnostic
        ? `${descriptor.diagnostic} Check that the runtime starts, then retry.`
        : "The runtime check failed. Check that the runtime starts, then retry.",
    };
  }
  return undefined;
}

function isSafeHttpsAuthUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) {
    return false;
  }
  try {
    return new URL(raw).protocol === "https:";
  } catch {
    return false;
  }
}

/** Native output is private and ephemeral. Never attach it to persisted jobs or logs. */
export class RuntimeLoginManager {
  private sessions = new Map<string, Session>();
  private starting = new Map<string, AbortController>();
  private closed = false;
  constructor(
    private inspect: typeof inspectRuntime = inspectRuntime,
    private platform: NodeJS.Platform = process.platform,
    private timeoutMs = 15 * 60_000,
    // The runtime's managed profile. An installed instance names its chosen
    // runtime; setup, before any instance, asks for one runtime's own.
    private environment: (input: Input) => Promise<NodeJS.ProcessEnv> = (
      input,
    ) => managedRuntimeEnvironment(input.home, input.root),
    private spawnDaemonLogin: typeof spawnDaemonRuntimeLogin = spawnDaemonRuntimeLogin,
  ) {}
  private async probe(input: Input, signal?: AbortSignal) {
    const env = {
      ...process.env,
      ...(await this.environment(input)),
    };
    signal?.throwIfAborted();
    const state = await this.inspect(input.runtime, {
      home: input.home,
      env,
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)])
        : AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return { env, state };
  }
  async status(input: Input): Promise<Snapshot> {
    const activeSession = this.sessions.get(input.instance);
    const active =
      activeSession?.runtime === input.runtime &&
      (activeSession.snapshot.state === "starting" ||
        activeSession.snapshot.state === "waiting_user");
    let state;
    try {
      ({ state } = await this.probe(input));
    } catch (error) {
      if (active) {
        const current = this.sessions.get(input.instance);
        return structuredClone(
          current?.runtime === input.runtime
            ? current.snapshot
            : { state: "idle" },
        );
      }
      throw error;
    }
    if (state.ready) {
      // The native CLI may write credentials before serving its final browser
      // callback. Let it exit naturally; killing it here races that response.
      return { state: "ready" };
    }
    const session = this.sessions.get(input.instance);
    return structuredClone(
      session?.runtime === input.runtime ? session.snapshot : { state: "idle" },
    );
  }
  /**
   * Starts the daemon-backed runtime OAuth login, or forwards a pasted code
   * over stdin JSONL. `method` picks Codex's browser or device-code flow.
   */
  async start(
    input: Input,
    code?: string,
    method?: LoginMethod,
  ): Promise<Snapshot> {
    if (code !== undefined) {
      const session = this.sessions.get(input.instance);
      const stdin = session?.child.stdin;
      if (
        session?.runtime !== input.runtime ||
        !session.snapshot.acceptsCode ||
        !stdin?.writable ||
        !/^[A-Za-z0-9._~+/#=-]{1,4096}$/.test(code)
      )
        throw new Error("Invalid authorization code or inactive login");
      const payload = `${JSON.stringify({ action: "submit_code", code })}\n`;
      await new Promise<void>((resolve, reject) => {
        stdin.write(payload, (error) => {
          if (error)
            reject(
              new Error(
                "Native sign-in could not accept the authorization code. Retry or sign in later.",
              ),
            );
          else resolve();
        });
      });
      return structuredClone(session.snapshot);
    }
    if (this.closed) return { state: "idle" };
    this.starting.get(input.instance)?.abort();
    const controller = new AbortController();
    this.starting.set(input.instance, controller);
    let result;
    try {
      result = await this.probe(input, controller.signal);
    } catch (error) {
      if (this.starting.get(input.instance) === controller)
        this.starting.delete(input.instance);
      if (controller.signal.aborted) return { state: "idle" };
      throw error;
    }
    if (this.starting.get(input.instance) !== controller)
      return { state: "idle" };
    this.starting.delete(input.instance);
    const { env, state } = result;
    const login: LoginMethod | undefined =
      input.runtime === "codex"
        ? (method ?? (usesBrowserOAuth(this.platform) ? "browser" : "device"))
        : undefined;
    const existing = this.sessions.get(input.instance);
    if (
      existing &&
      (existing.runtime !== input.runtime || existing.method !== login)
    )
      this.stop(input.instance);
    if (state.ready) return { state: "ready" };
    if (
      existing &&
      existing.runtime === input.runtime &&
      existing.method === login &&
      ["starting", "waiting_user"].includes(existing.snapshot.state)
    )
      return structuredClone(existing.snapshot);
    this.stop(input.instance);
    if (input.runtime === "pi")
      return {
        state: "failed",
        reason: "unavailable",
        message:
          "Native browser sign-in is unavailable for this runtime. You can sign in later.",
      };
    const checkFailure = runtimeCheckFailure(state.descriptor);
    if (checkFailure) return { state: "failed", ...checkFailure };
    if (!state.installed)
      return {
        state: "failed",
        reason: "not_installed",
        message:
          "The runtime executable was not found. Install it, then retry.",
      };
    const harnessRoot = path.join(
      path.resolve(input.home),
      "runtime",
      "harness",
    );
    const daemonChild = this.spawnDaemonLogin({
      runtime: input.runtime,
      harnessRoot,
      ...(state.executable && path.isAbsolute(state.executable)
        ? { executable: state.executable }
        : {}),
      ...(login ? { method: login } : {}),
      env,
      platform: this.platform,
    });
    if (!daemonChild) {
      return {
        state: "failed",
        reason: "daemon_missing",
        message:
          "The Linger Computer executable is missing or cannot run. Reinstall Linger, then retry.",
      };
    }
    const session: Session = {
      runtime: input.runtime,
      method: login,
      child: daemonChild,
      snapshot: { state: "starting" },
      timer: setTimeout(() => {
        this.stop(input.instance);
        session.snapshot = {
          state: "failed",
          reason: "timed_out",
          message: "Sign-in timed out. Retry or sign in later.",
        };
        this.sessions.set(input.instance, session);
      }, this.timeoutMs),
    };
    session.timer.unref();
    this.sessions.set(input.instance, session);
    let lineBuf = "";
    const handleDaemonLine = (rawLine: string) => {
      if (session.snapshot.state === "failed") return;
      const event = parseDaemonRuntimeSetupEvent(rawLine);
      if (!event) return;
      if (event.event === "status" && event.status) {
        const st = event.status;
        if (st.phase === "awaiting_oauth" && isSafeHttpsAuthUrl(st.auth_url)) {
          session.snapshot = {
            ...session.snapshot,
            state: "waiting_user",
            url: st.auth_url,
            ...(st.user_code ? { deviceCode: st.user_code } : {}),
            acceptsCode: st.accepts_code === true,
            ...(event.browser_captured ? { browserCaptured: true } : {}),
          };
        } else if (st.phase === "ready") {
          session.snapshot = { state: "ready" };
        } else if (st.phase === "failed") {
          session.snapshot = {
            state: "failed",
            reason:
              st.error?.code === "RUNTIME_LOGIN_TIMEOUT"
                ? "timed_out"
                : "ended",
            message:
              st.error?.message ||
              "Sign-in was not completed. Retry or sign in later.",
          };
        }
        return;
      }
      if (event.event === "error") {
        session.snapshot = {
          state: "failed",
          reason:
            event.code === "RUNTIME_LOGIN_TIMEOUT" ? "timed_out" : "ended",
          message:
            event.message ||
            "Sign-in was not completed. Retry or sign in later.",
        };
      }
    };
    // Drain stderr so verbose CLI/daemon diagnostic output cannot fill the pipe buffer.
    daemonChild.stderr?.resume();
    daemonChild.stdout?.on("data", (chunk: Buffer) => {
      lineBuf += chunk.toString("utf8");
      for (;;) {
        const nl = lineBuf.indexOf("\n");
        if (nl < 0) break;
        handleDaemonLine(lineBuf.slice(0, nl));
        lineBuf = lineBuf.slice(nl + 1);
      }
    });
    const timedOut = () => session.snapshot.reason === "timed_out";
    const failed = () => {
      if (
        session.snapshot.state === "ready" ||
        session.snapshot.state === "failed"
      )
        return;
      session.snapshot = {
        state: "failed",
        reason: "ended",
        message: "Native sign-in ended. Retry or sign in later.",
      };
    };
    daemonChild.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "EACCES") {
        session.snapshot = {
          state: "failed",
          reason: "daemon_missing",
          message:
            "The Linger Computer executable is missing or cannot run. Reinstall Linger, then retry.",
        };
      } else failed();
    });
    daemonChild.stdin?.on("error", failed);
    daemonChild.once("close", () => {
      clearTimeout(session.timer);
      if (session.killTimer) clearTimeout(session.killTimer);
      if (lineBuf.trim()) handleDaemonLine(lineBuf);
      lineBuf = "";
      if (
        this.closed ||
        this.sessions.get(input.instance) !== session ||
        session.snapshot.state === "ready" ||
        timedOut()
      ) {
        return;
      }
      void this.probe(input)
        .then(({ state: nextState }) => {
          if (this.closed || this.sessions.get(input.instance) !== session) {
            return;
          }
          if (nextState.ready) session.snapshot = { state: "ready" };
          else if (!timedOut() && session.snapshot.state !== "failed")
            session.snapshot = {
              state: "failed",
              reason: "ended",
              message: "Sign-in was not completed. Retry or sign in later.",
            };
        })
        .catch(failed);
    });
    return structuredClone(session.snapshot);
  }
  /** Stops a login this manager started, such as when the person cancels it. */
  cancel(instance: string): Snapshot {
    this.starting.get(instance)?.abort();
    this.starting.delete(instance);
    this.stop(instance);
    return { state: "idle" };
  }
  private stop(instance: string) {
    const session = this.sessions.get(instance);
    if (!session) return;
    clearTimeout(session.timer);
    if (session.killTimer) clearTimeout(session.killTimer);
    const child = session.child;
    if (child.exitCode === null && child.pid) {
      const killChild = () => {
        if (child.exitCode !== null || child.signalCode !== null || !child.pid)
          return;
        try {
          if (process.platform === "win32") {
            const invocation = windowsTreeTermination(child);
            if (!invocation) return;
            const cleanup = spawn(invocation.command, invocation.args, {
              shell: false,
              windowsHide: true,
              stdio: "ignore",
            });
            cleanup.once("error", () => {
              try {
                child.kill("SIGTERM");
              } catch {
                /* Owned login already exited. */
              }
            });
            return;
          }
          process.kill(-child.pid, "SIGTERM");
        } catch {
          /* Owned login already exited. */
        }
      };
      const stdin = child.stdin;
      if (stdin && stdin.writable && !stdin.destroyed) {
        // Send a graceful cancel command over stdin first so the daemon stops
        // its OAuth child process group and removes temporary hook directories
        // cleanly (critical on Windows where SIGTERM is TerminateProcess).
        try {
          stdin.end(`${JSON.stringify({ action: "cancel" })}\n`);
          session.killTimer = setTimeout(killChild, CANCEL_GRACE_MS);
          session.killTimer.unref();
        } catch {
          killChild();
        }
      } else {
        killChild();
      }
    }
    this.sessions.delete(instance);
  }
  close() {
    this.closed = true;
    for (const controller of this.starting.values()) controller.abort();
    this.starting.clear();
    for (const name of this.sessions.keys()) this.stop(name);
  }
}
