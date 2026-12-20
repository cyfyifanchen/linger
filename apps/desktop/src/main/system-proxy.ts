import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import {
  SYSTEM_NO_PROXY_VARIABLE,
  SYSTEM_PROXY_VARIABLE,
  childProcessProxyEnv,
  httpProxyUrl,
  noProxyEntries,
  normalizeNoProxy,
  parseProxyUrl,
} from "@linger/local-installation/service-proxy";

// The voice websocket the services open; a PAC script is evaluated for it.
const SONIOX_URL = "wss://stt-rt.soniox.com/transcribe-websocket";
// A PAC, WPAD, or login-shell lookup can take seconds; startup never waits longer.
const RESOLVE_TIMEOUT_MS = 1_500;

const CHROMIUM_PROXY_SCHEMES: Readonly<Record<string, string>> = {
  "http:": "http:",
  "https:": "https:",
  "socks4:": "socks4:",
  "socks5:": "socks5:",
  "socks5h:": "socks5:",
};

const CHROMIUM_LOOPBACK_BYPASS = [
  "localhost",
  "127.0.0.1",
  "[::1]",
  "<local>",
] as const;

type BoundedOutcome<T> =
  | { readonly status: "resolved"; readonly value: T }
  | { readonly status: "rejected" }
  | { readonly status: "timeout" };

async function awaitBounded<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<BoundedOutcome<T>> {
  const timeout = new AbortController();
  // Always observe rejections so a late failure after timeout never surfaces
  // as an unhandled rejection.
  const settled: Promise<BoundedOutcome<T>> = promise.then(
    (value) => ({ status: "resolved", value }),
    () => ({ status: "rejected" }),
  );
  try {
    return await Promise.race([
      settled,
      delay(
        timeoutMs,
        { status: "timeout" as const },
        { ref: false, signal: timeout.signal },
      ),
    ]);
  } finally {
    timeout.abort();
  }
}

/**
 * The proxy URL for Chromium's first choice in a resolveProxy answer such as
 * "PROXY 127.0.0.1:7890; DIRECT". Only the daemon relay can tunnel through SOCKS.
 */
export function proxyUrlFromResolution(
  resolution: string,
  allowSocks = false,
): string | undefined {
  const [scheme, address] = (resolution.split(";")[0] ?? "")
    .trim()
    .split(/\s+/);
  if (!address) return undefined;
  if (scheme === "PROXY") return `http://${address}`;
  if (scheme === "HTTPS") return `https://${address}`;
  if (allowSocks && scheme === "SOCKS5") return `socks5h://${address}`;
  if (allowSocks && (scheme === "SOCKS" || scheme === "SOCKS4"))
    return `socks4://${address}`;
  return undefined;
}

export interface SystemProxy {
  /** Variables for the installer that starts the services. */
  readonly env: Record<string, string>;
  /** For the log only; never the address. */
  readonly source:
    | "environment"
    | "login shell"
    | "system"
    | "none"
    | "unavailable";
}

export interface SystemProxyOptions {
  /** Login shell environment resolved at startup, for Dock/Finder launches. */
  readonly loginShellEnv?: Promise<
    Readonly<Record<string, string>> | undefined
  >;
  /** Target URL evaluated against system proxy / PAC rules (defaults to Soniox). */
  readonly targetUrl?: string;
  /** Maximum wait for Chromium's `resolveProxy`. */
  readonly timeoutMs?: number;
  /** Maximum wait for `loginShellEnv` before falling back to Chromium. */
  readonly loginShellTimeoutMs?: number;
}

function hasEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  upperName: string,
): boolean {
  return Object.entries(env).some(
    ([key, value]) => key.toUpperCase() === upperName && Boolean(value?.trim()),
  );
}

/**
 * The proxy for the installer, as `LINGER_SYSTEM_HTTPS_PROXY` (and optional
 * `LINGER_SYSTEM_NO_PROXY`), which passes it only to TeamHub, node-services,
 * and daemon model-source calls.
 * Precedence: app environment (`process.env`) -> login shell HTTP(S) proxy ->
 * Chromium system proxy -> none.
 */
export async function systemProxy(
  env: NodeJS.ProcessEnv,
  resolveProxy: ((url: string) => Promise<string>) | undefined,
  options?: SystemProxyOptions,
): Promise<SystemProxy> {
  if (hasEnvValue(env, "HTTPS_PROXY"))
    return { env: {}, source: "environment" };

  const timeoutMs = options?.timeoutMs ?? RESOLVE_TIMEOUT_MS;
  const loginShellTimeoutMs = options?.loginShellTimeoutMs ?? timeoutMs;

  let shellEnv: Readonly<Record<string, string>> | undefined;
  if (options?.loginShellEnv) {
    const resolved = await awaitBounded(
      options.loginShellEnv,
      loginShellTimeoutMs,
    );
    if (resolved.status === "resolved") shellEnv = resolved.value;
  }

  const shellNoProxy =
    normalizeNoProxy(shellEnv?.NO_PROXY) ??
    normalizeNoProxy(shellEnv?.no_proxy);
  const shellProxy =
    httpProxyUrl(shellEnv?.HTTPS_PROXY) ?? httpProxyUrl(shellEnv?.https_proxy);
  if (shellProxy) {
    return {
      env: {
        [SYSTEM_PROXY_VARIABLE]: shellProxy,
        ...(shellNoProxy ? { [SYSTEM_NO_PROXY_VARIABLE]: shellNoProxy } : {}),
      },
      source: "login shell",
    };
  }

  if (!resolveProxy) return { env: {}, source: "none" };
  let resolutionPromise: Promise<string>;
  try {
    resolutionPromise = resolveProxy(options?.targetUrl ?? SONIOX_URL);
  } catch {
    return { env: {}, source: "unavailable" };
  }
  const resolution = await awaitBounded(resolutionPromise, timeoutMs);
  if (resolution.status !== "resolved")
    return { env: {}, source: "unavailable" };
  const proxy = proxyUrlFromResolution(resolution.value);
  return proxy
    ? {
        env: {
          [SYSTEM_PROXY_VARIABLE]: proxy,
          ...(shellNoProxy ? { [SYSTEM_NO_PROXY_VARIABLE]: shellNoProxy } : {}),
        },
        source: "system",
      }
    : { env: {}, source: "none" };
}

/**
 * Resolves the effective HTTP(S) CONNECT proxy URL for a direct TLS WebSocket
 * client (such as Skydive's `wss://api.x.ai/v1/realtime` session) using the
 * same precedence as `systemProxy`: process environment -> login shell ->
 * Chromium OS system proxy -> undefined.
 */
export async function resolveHttpsProxyUrl(
  env: NodeJS.ProcessEnv,
  resolveProxy: ((url: string) => Promise<string>) | undefined,
  options?: SystemProxyOptions,
): Promise<string | undefined> {
  const directEnvProxy =
    httpProxyUrl(env.HTTPS_PROXY) ?? httpProxyUrl(env.https_proxy);
  if (directEnvProxy) return directEnvProxy;
  const resolved = await systemProxy(env, resolveProxy, options);
  return resolved.env[SYSTEM_PROXY_VARIABLE];
}

function isDirectResolution(resolution: string): boolean {
  return (resolution.split(";")[0] ?? "").trim().toUpperCase() === "DIRECT";
}

function nonLoopbackProxyHost(rawUrl: string):
  | {
      readonly url: string;
      readonly host: string;
    }
  | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return undefined;
  }
  if (
    parsed.protocol !== "http:" &&
    parsed.protocol !== "https:" &&
    parsed.protocol !== "ws:" &&
    parsed.protocol !== "wss:"
  )
    return undefined;
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || host === "127.0.0.1" || host === "::1")
    return undefined;
  return { url: parsed.href, host };
}

interface DaemonProxy {
  readonly env: Record<string, string>;
  readonly source: "environment" | "system";
  readonly close?: () => void;
}

// A Runtime can reach multiple providers and custom gateways in one process.
// A single proxy URL in its environment must therefore route each connection
// independently. CONNECT carries the authority only; TLS stays end to end.
export async function openDaemonProxy(
  env: Readonly<Record<string, string | undefined>>,
  resolveProxy: (url: string) => Promise<string>,
  directUrls: readonly string[],
  timeoutMs = RESOLVE_TIMEOUT_MS,
): Promise<DaemonProxy> {
  if (hasEnvValue(env, "HTTPS_PROXY") || hasEnvValue(env, "ALL_PROXY"))
    return { env: {}, source: "environment" };

  const lookup = (url: string) =>
    awaitBounded(
      Promise.resolve().then(() => resolveProxy(url)),
      timeoutMs,
    );
  const targets = new Map<string, string>();
  for (const raw of directUrls) {
    const target = nonLoopbackProxyHost(raw);
    if (target) targets.set(target.host, target.url);
  }
  // Detached jobs and the daemon's guarded Go clients keep their existing
  // system proxy. Only runtime children can depend on this listener.
  const [background, bypass] = await Promise.all([
    systemProxy(env, resolveProxy, { timeoutMs }),
    Promise.all(
      [...targets].map(async ([host, url]) => {
        const result = await lookup(url);
        return result.status === "resolved" && isDirectResolution(result.value)
          ? host
          : undefined;
      }),
    ),
  ]);

  const { RequestError, Server } = await import("proxy-chain");
  const password = randomBytes(24).toString("hex");
  const server = new Server({
    host: "127.0.0.1",
    port: 0,
    async prepareRequestFunction({
      request,
      username,
      password: supplied,
      hostname,
      port,
      isHttp,
    }) {
      if (username !== "linger" || supplied !== password)
        return { requestAuthentication: true };
      const origin = new URL(
        `${isHttp ? "http" : "https"}://${hostname}:${port}`,
      ).origin;
      const result = await lookup(origin);
      if (request.socket.destroyed || result.status !== "resolved")
        throw new RequestError("System proxy lookup failed", 502);
      if (isDirectResolution(result.value)) return {};
      const upstreamProxyUrl = proxyUrlFromResolution(result.value, true);
      if (!upstreamProxyUrl)
        throw new RequestError("Unsupported system proxy", 502);
      // DNS family selection does not apply to literal IP addresses.
      if (upstreamProxyUrl.startsWith("socks4:") && hostname.startsWith("["))
        throw new RequestError("SOCKS4 requires an IPv4 destination", 502);
      return { upstreamProxyUrl };
    },
  });
  await server.listen();
  const proxy = `http://linger:${password}@127.0.0.1:${server.port}`;
  const serviceProxy = background.env[SYSTEM_PROXY_VARIABLE];
  const childEnv = childProcessProxyEnv(
    {
      ...env,
      [SYSTEM_PROXY_VARIABLE]: serviceProxy ?? proxy,
      [SYSTEM_NO_PROXY_VARIABLE]: undefined,
    },
    bypass.filter((host) => host !== undefined),
  );
  childEnv.LINGER_RUNTIME_HTTPS_PROXY = proxy;
  if (childEnv.HTTP_PROXY) childEnv.LINGER_RUNTIME_HTTP_PROXY = proxy;
  if (!serviceProxy) {
    delete childEnv.HTTPS_PROXY;
    delete childEnv.HTTP_PROXY;
  }
  return {
    env: childEnv,
    source: "system",
    close: () => {
      void server.close(true);
    },
  };
}

function chromiumProxyServer(value: string | undefined): string | undefined {
  const parsed = parseProxyUrl(value);
  // Chromium ProxyConfig.proxyRules does not carry embedded credentials; fall
  // back to the default session (which can use OS proxy auth) instead of
  // sending unauthenticated fixed-server rules.
  if (!parsed || parsed.username || parsed.password) return undefined;
  const scheme = CHROMIUM_PROXY_SCHEMES[parsed.protocol];
  return scheme ? `${scheme}//${parsed.host}` : undefined;
}

function chromiumBypassRule(entry: string): string {
  // Bare IPv6 literals such as `::1` need brackets in Chromium bypass rules,
  // while CIDR ranges (`fd00::/8`) and `host:port` stay as written.
  if (
    !entry.startsWith("[") &&
    !entry.includes("/") &&
    entry.split(":").length > 2
  )
    return `[${entry}]`;
  return entry;
}

function envNoProxyEntries(
  env: Readonly<Record<string, string | undefined>> | undefined,
): string[] {
  if (!env) return [];
  const upper = noProxyEntries(env.NO_PROXY);
  return upper.length > 0 ? upper : noProxyEntries(env.no_proxy);
}

export interface ChromiumProxyConfig {
  readonly mode: "fixed_servers";
  readonly proxyRules: string;
  readonly proxyBypassRules: string;
}

/**
 * Builds an Electron/Chromium `ProxyConfig` from `HTTPS_PROXY`/`https_proxy`
 * (and optional `HTTP_PROXY`/`http_proxy` and `NO_PROXY`/`no_proxy`). Returns
 * undefined when no valid HTTPS proxy is set so the caller keeps the OS system
 * proxy.
 */
export function chromiumProxyConfigFromEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
  fallbackNoProxyEnv?: Readonly<Record<string, string | undefined>>,
): ChromiumProxyConfig | undefined {
  if (!env) return undefined;
  const httpsProxy =
    chromiumProxyServer(env.HTTPS_PROXY) ??
    chromiumProxyServer(env.https_proxy);
  if (!httpsProxy) return undefined;
  const httpProxy =
    chromiumProxyServer(env.HTTP_PROXY) ?? chromiumProxyServer(env.http_proxy);
  const proxyRules = httpProxy
    ? `https=${httpsProxy};http=${httpProxy}`
    : `https=${httpsProxy}`;
  const bypass = [
    ...envNoProxyEntries(fallbackNoProxyEnv),
    ...envNoProxyEntries(env),
  ].map(chromiumBypassRule);
  return {
    mode: "fixed_servers",
    proxyRules,
    proxyBypassRules: [
      ...new Set([...bypass, ...CHROMIUM_LOOPBACK_BYPASS]),
    ].join(","),
  };
}

export interface ProxyFetchSession {
  setProxy(config: ChromiumProxyConfig): Promise<void>;
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
}

export interface ProxiedFetchOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly loginShellEnv?: Promise<
    Readonly<Record<string, string>> | undefined
  >;
  readonly loginShellTimeoutMs?: number;
  /** Chromium default-session fetch (e.g. `net.fetch`), honoring OS proxy. */
  readonly defaultFetch: (
    input: string | Request,
    init?: RequestInit,
  ) => Promise<Response>;
  /** Lazily creates an isolated in-memory Session for explicit env/shell proxy. */
  readonly createProxySession: () => ProxyFetchSession;
  /** Logged once when proxy routing settles; never receives the proxy address. */
  readonly onResolved?: (info: {
    readonly source: "environment" | "login shell" | "system";
    readonly ms: number;
  }) => void;
  /** Called if configuring the isolated proxy session fails before falling back. */
  readonly onError?: (error: unknown) => void;
}

type ElectronFetch = (
  input: string | Request,
  init?: RequestInit,
) => Promise<Response>;

/**
 * Returns a `typeof fetch` for Desktop outbound HTTPS calls that follow
 * redirects natively (such as `UpdaterModule`), backed by Chromium's network
 * stack. Honors `process.env` proxy, then bounded `loginShellEnv` proxy via an
 * isolated in-memory Electron session, then the OS system proxy via
 * `defaultFetch` (`net.fetch`). Do not wire to `redirect: "manual"` callers
 * such as `followHttps`: Electron's `net.fetch` rejects 3xx responses under
 * `redirect: "manual"`.
 */
export function createProxiedFetch(options: ProxiedFetchOptions): typeof fetch {
  const env = options.env ?? process.env;
  const timeoutMs = options.loginShellTimeoutMs ?? RESOLVE_TIMEOUT_MS;
  let settled:
    | { readonly kind: "default" }
    | {
        readonly kind: "proxy";
        readonly session: Promise<ProxyFetchSession | undefined>;
      }
    | undefined;
  let initialShellWait: Promise<void> | undefined;
  let shellTimedOut = false;
  let reported = false;

  const report = (
    source: "environment" | "login shell" | "system",
    ms: number,
  ): void => {
    if (reported) return;
    reported = true;
    options.onResolved?.({ source, ms });
  };

  const configureProxy = (
    config: ChromiumProxyConfig,
    source: "environment" | "login shell",
    startedAt: number,
  ): Promise<ProxyFetchSession | undefined> => {
    let ses: ProxyFetchSession;
    try {
      ses = options.createProxySession();
    } catch (error) {
      options.onError?.(error);
      return Promise.resolve(undefined);
    }
    return ses.setProxy(config).then(
      () => {
        report(source, Date.now() - startedAt);
        return ses;
      },
      (error) => {
        options.onError?.(error);
        return undefined;
      },
    );
  };

  const resolveFetcher = async (): Promise<ElectronFetch> => {
    if (!settled) {
      const hasEnvHttpsProxy = Boolean(
        env.HTTPS_PROXY?.trim() || env.https_proxy?.trim(),
      );
      const envConfig = chromiumProxyConfigFromEnv(env);
      if (envConfig) {
        settled = {
          kind: "proxy",
          session: configureProxy(envConfig, "environment", Date.now()),
        };
      } else if (hasEnvHttpsProxy || !options.loginShellEnv) {
        settled = { kind: "default" };
        report("system", 0);
      } else if (shellTimedOut) {
        // Yield one microtask so a loginShellEnv that already resolved in the
        // current turn upgrades `settled` before falling back, without waiting
        // another timeout window.
        await Promise.resolve();
      } else {
        if (!initialShellWait) {
          const startedAt = Date.now();
          // Observe loginShellEnv once in the background so a slow shell still
          // upgrades `settled` once it finishes without stalling later fetches.
          const shellSettled = options.loginShellEnv.then(
            (shellEnv) => {
              const shellConfig = chromiumProxyConfigFromEnv(shellEnv, env);
              if (shellConfig) {
                settled = {
                  kind: "proxy",
                  session: configureProxy(
                    shellConfig,
                    "login shell",
                    startedAt,
                  ),
                };
              } else {
                settled = { kind: "default" };
                report("system", Date.now() - startedAt);
              }
            },
            () => {
              settled = { kind: "default" };
              report("system", Date.now() - startedAt);
            },
          );
          initialShellWait = awaitBounded(shellSettled, timeoutMs).then(
            (outcome) => {
              if (outcome.status === "timeout") shellTimedOut = true;
            },
          );
        }
        await initialShellWait;
      }
    }
    if (settled?.kind === "proxy") {
      const ses = await settled.session;
      if (ses) return (input, init) => ses.fetch(input, init);
    }
    return options.defaultFetch;
  };

  return (async (input, init) => {
    const fetcher = await resolveFetcher();
    const target = input instanceof URL ? input.toString() : input;
    const requestInit: RequestInit =
      init?.credentials !== undefined ? init : { ...init, credentials: "omit" };
    return fetcher(target, requestInit);
  }) as typeof fetch;
}
