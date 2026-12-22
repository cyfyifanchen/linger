import { resolveDaemonExecutable } from "./daemon-executable.js";
import { runProcess } from "./process.js";
import {
  childProcessProxyEnv,
  mergeCaseInsensitiveEnv,
} from "./service-proxy.js";

export type ModelSourceMode = "local" | "subscription" | "byok";

export interface DaemonModelSourceOptions {
  readonly daemonExecutable?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly input?: string;
  readonly run?: typeof runProcess;
}

// Pre-direct-Pi linger-computer-daemon binaries reject the `model-source`
// subcommand with empty stdout and an argument/config error on stderr.
const UNSUPPORTED_MODEL_SOURCE_SUBCOMMAND =
  /requires --config|unknown command|flag provided but not defined/i;

/**
 * Delegates stateless model-source operations (`status`, `check`, `models`,
 * `apply`) to `linger-computer-daemon model-source ...`. BYOK probes use the
 * selected native Kit. Returns `null` when no compatible
 * daemon executable is available in this environment.
 */
export async function runDaemonModelSource(
  args: string[],
  options: DaemonModelSourceOptions = {},
): Promise<Awaited<ReturnType<typeof runProcess>> | null> {
  options.signal?.throwIfAborted();
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const daemon = options.run
    ? (options.daemonExecutable ?? env.LINGER_COMPUTER_DAEMON ?? null)
    : resolveDaemonExecutable(env, options.daemonExecutable, platform);
  if (!daemon) return null;

  const run = options.run ?? runProcess;
  const proxyEnv = childProcessProxyEnv(env);
  const result = await run(daemon, ["model-source", ...args], {
    env:
      Object.keys(proxyEnv).length > 0
        ? mergeCaseInsensitiveEnv(env, proxyEnv)
        : env,
    signal: options.signal,
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
    ...(options.idleTimeoutMs === undefined
      ? {}
      : { idleTimeoutMs: options.idleTimeoutMs }),
    ...(options.input === undefined ? {} : { input: options.input }),
  });
  if (
    result.code !== 0 &&
    !result.stdout.trim() &&
    UNSUPPORTED_MODEL_SOURCE_SUBCOMMAND.test(result.stderr)
  ) {
    return null;
  }
  return result;
}
