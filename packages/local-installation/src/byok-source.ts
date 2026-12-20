import { isIPv4 } from "node:net";
import path from "node:path";
import {
  isByokProtocol,
  validByokPath,
  type ByokProtocol,
} from "@linger/service-kit/byok-endpoint";
import { resolveBundledPi } from "./bundled-pi.js";
import { readPrivate } from "./instance.js";
import {
  runDaemonModelSource,
  type DaemonModelSourceOptions,
} from "./daemon-model-source.js";
import {
  ensureLocalmodelsTool,
  configuredDevTool,
  resolveInferenceToolSource,
  pinnedToolSource,
  localmodelsBaseDirectory,
  localmodelsStateDirectory,
  type runLocalmodels,
} from "./localmodels-tool.js";
import {
  prepareRuntime,
  type NativeRuntime,
  type RuntimeDependencies,
  type RuntimeDescriptor,
} from "./managed-runtimes.js";
import { redactLocalmodelsOutput } from "./localmodels-failure.js";
import { excerptLine, redact } from "./redaction.js";
import type { InstallOutcome, InstallerEvent } from "./events.js";

export type { ByokProtocol };

/**
 * Requests go to baseUrl + path + endpoint in protocol, and models are listed
 * at baseUrl + path + /models.
 */
export interface ByokEndpoint {
  baseUrl: string;
  path: string;
  endpoint: string;
  protocol: ByokProtocol;
  apiKey?: string;
}

export type ByokRuntime = "codex" | "claude" | "pi";

export interface ByokConfiguration extends ByokEndpoint {
  modelId: string;
  contextWindow?: number;
  runtime?: ByokRuntime;
}

export interface ByokCheckOutcome {
  ok: true;
  protocol: ByokProtocol;
  url: string;
  modelId: string;
  contextWindow: number;
}

export interface ByokModelListing {
  url: string;
  models: { id: string; name?: string; contextWindow?: number }[];
}

interface StoredModelSource {
  schema: "localmodels.model-source/v1";
  mode: "local" | "subscription" | "byok";
  runtime: NativeRuntime;
  runtime_model: string;
  model_label: string | null;
  gateway_url: string | null;
  environment: Record<string, string>;
  runtime_paths?: Partial<Record<NativeRuntime, string>>;
}

const PRIVATE_HOST_IPV4 =
  /^(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})$/;

const BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data.ec2.internal",
]);

function isDisallowedIpv4(host: string): boolean {
  if (!isIPv4(host)) return false;
  if (
    host === "100.100.100.200" ||
    host === "255.255.255.255" ||
    host.startsWith("0.") ||
    host.startsWith("169.254.")
  ) {
    return true;
  }
  const firstOctet = Number(host.split(".")[0]);
  return Number.isInteger(firstOctet) && firstOctet >= 224 && firstOctet <= 239;
}

function classifyIpv6Host(host: string): "blocked" | "private" | "public" {
  // WHATWG URL canonicalizes IPv4-mapped IPv6 addresses to `::ffff:xxxx:yyyy`.
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mappedHex) {
    const hi = Number.parseInt(mappedHex[1]!, 16);
    const lo = Number.parseInt(mappedHex[2]!, 16);
    const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    if (isDisallowedIpv4(ipv4)) return "blocked";
    return PRIVATE_HOST_IPV4.test(ipv4) ? "private" : "public";
  }
  const mappedDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
  if (mappedDotted) {
    const ipv4 = mappedDotted[1]!;
    if (isDisallowedIpv4(ipv4)) return "blocked";
    return PRIVATE_HOST_IPV4.test(ipv4) ? "private" : "public";
  }
  if (
    host === "::" ||
    host === "fd00:ec2::254" ||
    /^fe[89ab][0-9a-f]:/.test(host) ||
    /^ff[0-9a-f]{2}:/.test(host)
  ) {
    return "blocked";
  }
  if (host === "::1" || /^f[cd][0-9a-f]{2}:/.test(host)) {
    return "private";
  }
  return "public";
}

export function isAllowedByokUrl(raw: string): boolean {
  try {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes("?") || trimmed.includes("#"))
      return false;
    const url = new URL(trimmed);
    if (
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      !url.hostname ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return false;
    const host = url.hostname
      .toLowerCase()
      .replace(/^\[\s*|\s*\]$/g, "")
      .replace(/\.+$/, "");
    if (!host || BLOCKED_METADATA_HOSTS.has(host)) return false;
    if (host.includes(":")) {
      const cls = classifyIpv6Host(host);
      if (cls === "blocked") return false;
      return url.protocol === "https:" || cls === "private";
    }
    if (isDisallowedIpv4(host)) return false;
    if (url.protocol === "https:") return true;
    return (
      host === "localhost" ||
      host.endsWith(".local") ||
      !host.includes(".") ||
      PRIVATE_HOST_IPV4.test(host)
    );
  } catch {
    return false;
  }
}

function byokRecord(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid BYOK configuration.");
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record))
    if (!keys.includes(key)) throw new Error("Invalid BYOK configuration.");
  return record;
}

function byokEndpointFields(record: Record<string, unknown>): ByokEndpoint {
  if (
    typeof record.baseUrl !== "string" ||
    record.baseUrl.length > 2048 ||
    !isAllowedByokUrl(record.baseUrl)
  )
    throw new Error(
      "Endpoint URL must use HTTPS, or HTTP on localhost / a private network.",
    );
  for (const [label, value] of [
    ["Path", record.path],
    ["Endpoint", record.endpoint],
  ] as const)
    if (typeof value !== "string" || !validByokPath(value))
      throw new Error(`${label} must be empty or a path such as /v1.`);
  if (!isByokProtocol(record.protocol))
    throw new Error("Invalid BYOK wire format.");
  const apiKey = record.apiKey;
  if (
    apiKey !== undefined &&
    (typeof apiKey !== "string" ||
      apiKey.length > 4096 ||
      [...apiKey].some((c) => c.charCodeAt(0) <= 32 || c.charCodeAt(0) === 127))
  )
    throw new Error("API key format is invalid.");
  return {
    baseUrl: record.baseUrl.trim().replace(/\/+$/, ""),
    path: record.path as string,
    endpoint: record.endpoint as string,
    protocol: record.protocol,
    ...(apiKey !== undefined ? { apiKey } : {}),
  };
}

const BYOK_ENDPOINT_KEYS = [
  "baseUrl",
  "path",
  "endpoint",
  "protocol",
  "apiKey",
] as const;

export function validateByokEndpoint(value: unknown): ByokEndpoint {
  return byokEndpointFields(byokRecord(value, BYOK_ENDPOINT_KEYS));
}

export function validateByokConfiguration(value: unknown): ByokConfiguration {
  const record = byokRecord(value, [
    ...BYOK_ENDPOINT_KEYS,
    "modelId",
    "contextWindow",
    "runtime",
  ]);
  const endpoint = byokEndpointFields(record);
  if (
    typeof record.modelId !== "string" ||
    !/^[-a-zA-Z0-9_./:@]{1,256}$/.test(record.modelId.trim())
  )
    throw new Error("Model ID is invalid.");
  const contextWindow = record.contextWindow;
  if (
    contextWindow !== undefined &&
    (!Number.isSafeInteger(contextWindow) ||
      Number(contextWindow) < 1 ||
      Number(contextWindow) > 2_147_483_647)
  )
    throw new Error("Context window must be a positive integer.");
  const runtime = record.runtime;
  if (
    runtime !== undefined &&
    runtime !== "claude" &&
    runtime !== "codex" &&
    runtime !== "pi"
  )
    throw new Error("Invalid BYOK runtime selection.");
  return {
    ...endpoint,
    modelId: record.modelId.trim(),
    ...(contextWindow !== undefined
      ? { contextWindow: Number(contextWindow) }
      : {}),
    ...(runtime !== undefined ? { runtime } : {}),
  };
}

// The API key travels on stdin, never in argv. An empty path or endpoint is
// sent too: it appends nothing, which localmodels tells apart from a missing
// field.
function byokStdin(config: ByokEndpoint & Partial<ByokConfiguration>): string {
  return JSON.stringify({
    baseUrl: config.baseUrl,
    path: config.path,
    endpoint: config.endpoint,
    protocol: config.protocol,
    ...(config.apiKey !== undefined ? { apiKey: config.apiKey } : {}),
    ...(config.modelId !== undefined ? { modelId: config.modelId } : {}),
    ...(config.contextWindow !== undefined
      ? { contextWindow: config.contextWindow }
      : {}),
  });
}

function lastStderrLine(stderr?: string, secret?: string): string | undefined {
  if (!stderr) return undefined;
  let cleaned = redactLocalmodelsOutput(stderr);
  const trimmedSecret = secret?.trim();
  if (trimmedSecret && trimmedSecret.length >= 6) {
    cleaned = cleaned.split(trimmedSecret).join("[redacted]");
  }
  const lines = cleaned
    .split(/[\r\n]+/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const last = lines.at(-1);
  return last ? excerptLine(last, 500) : undefined;
}

function endpointFailure(
  parsed: Record<string, unknown> | undefined,
  fallback: string,
  fallbackCode: string,
  stderr?: string,
  secret?: string,
): Error {
  const parsedMessage =
    typeof parsed?.message === "string" ? parsed.message.trim() : "";
  const message = parsedMessage
    ? parsedMessage
    : !parsed
      ? (lastStderrLine(stderr, secret) ?? fallback)
      : fallback;
  const code = typeof parsed?.code === "string" ? parsed.code : fallbackCode;
  return Object.assign(new Error(message), { code });
}

/**
 * Extracts the final top-level JSON object from stdout, handling sequential
 * mixes of JSONL progress lines and pretty-printed multi-line JSON objects.
 */
export function lastJsonObject(
  stdout: string,
): Record<string, unknown> | undefined {
  let last: Record<string, unknown> | undefined;
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  let retries = 0;
  for (let i = 0; i < stdout.length; i += 1) {
    const ch = stdout[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      if (depth > 0) inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        try {
          const parsed = JSON.parse(stdout.slice(start, i + 1)) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            last = parsed as Record<string, unknown>;
          }
        } catch {
          if (retries < 64) {
            retries += 1;
            i = start;
          }
        }
        start = -1;
      }
    }
    if (i === stdout.length - 1 && depth > 0 && start >= 0 && retries < 64) {
      retries += 1;
      i = start;
      depth = 0;
      start = -1;
      inString = false;
      escaped = false;
    }
  }
  return last;
}

function parseToolJson(stdout: string): Record<string, unknown> | undefined {
  return lastJsonObject(stdout);
}

// One-shot commands run before the resident Computer can supply a Kit.
// Resolve the same signed installation and pass paths, never credentials, in argv.
async function inferenceToolArgs(
  home: string,
  signal: AbortSignal,
  options: {
    withState?: boolean;
    onEvent?: (event: InstallerEvent) => void;
  } = {},
): Promise<string[]> {
  const source = pinnedToolSource();
  if (!source) return [];
  if (!configuredDevTool())
    await resolveInferenceToolSource(home, source, signal);
  const tool = await ensureLocalmodelsTool(home, {
    signal,
    onEvent: options.onEvent,
  });
  return [
    ...(options.withState
      ? ["--state-dir", localmodelsStateDirectory(home)]
      : []),
    "--python",
    tool.python,
    "--module-dir",
    tool.moduleDir,
    "--base-dir",
    localmodelsBaseDirectory(home),
  ];
}

/** Sends one request to the endpoint's address from this computer. */
export async function checkByokEndpoint(
  home: string,
  config: ByokConfiguration,
  signal: AbortSignal,
  dependencies: {
    runDaemon?: typeof runDaemonModelSource;
    daemonExecutable?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
): Promise<ByokCheckOutcome> {
  const validated = validateByokConfiguration(config);
  signal.throwIfAborted();
  const input = byokStdin(validated);
  const result = await (dependencies.runDaemon ?? runDaemonModelSource)(
    [
      "check",
      "--config-stdin",
      "--json",
      ...(await inferenceToolArgs(home, signal, { withState: true })),
    ],
    {
      signal,
      timeoutMs: 45_000,
      input,
      daemonExecutable: dependencies.daemonExecutable,
      env: dependencies.env,
      platform: dependencies.platform,
    },
  );
  if (!result)
    throw endpointFailure(
      undefined,
      "The Computer daemon is unavailable to verify the BYOK endpoint.",
      "BYOK_CHECK_FAILED",
    );
  const parsed = parseToolJson(result.stdout);
  if (
    result.code !== 0 ||
    parsed?.ok !== true ||
    !isByokProtocol(parsed.protocol) ||
    typeof parsed.url !== "string"
  )
    throw endpointFailure(
      parsed,
      "Could not verify the BYOK endpoint. Check the URL, API key, model ID and network.",
      "BYOK_CHECK_FAILED",
      result.stderr,
      validated.apiKey,
    );
  return {
    ok: true,
    protocol: parsed.protocol,
    url: parsed.url,
    modelId:
      typeof parsed.model_id === "string" ? parsed.model_id : validated.modelId,
    contextWindow:
      typeof parsed.context_window === "number" && parsed.context_window > 0
        ? parsed.context_window
        : (validated.contextWindow ?? 131_072),
  };
}

/** Lists the models the endpoint serves at baseUrl + path + /models. */
export async function listByokModels(
  home: string,
  endpoint: ByokEndpoint,
  signal: AbortSignal,
  dependencies: {
    runDaemon?: typeof runDaemonModelSource;
    daemonExecutable?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
): Promise<ByokModelListing> {
  const validated = validateByokEndpoint(endpoint);
  signal.throwIfAborted();
  const input = byokStdin(validated);
  const result = await (dependencies.runDaemon ?? runDaemonModelSource)(
    [
      "models",
      "--config-stdin",
      "--json",
      ...(await inferenceToolArgs(home, signal, { withState: true })),
    ],
    {
      signal,
      timeoutMs: 30_000,
      input,
      daemonExecutable: dependencies.daemonExecutable,
      env: dependencies.env,
      platform: dependencies.platform,
    },
  );
  if (!result)
    throw endpointFailure(
      undefined,
      "The Computer daemon is unavailable to list BYOK models.",
      "BYOK_MODELS_FAILED",
    );
  const parsed = parseToolJson(result.stdout);
  if (
    result.code !== 0 ||
    parsed?.ok !== true ||
    typeof parsed.url !== "string" ||
    !Array.isArray(parsed.models)
  )
    throw endpointFailure(
      parsed,
      "Could not list the endpoint's models. Check the URL, API key and network.",
      "BYOK_MODELS_FAILED",
      result.stderr,
      validated.apiKey,
    );
  const models: ByokModelListing["models"] = [];
  for (const row of parsed.models as unknown[]) {
    if (!row || typeof row !== "object") continue;
    const { id, name, context_window } = row as Record<string, unknown>;
    if (typeof id !== "string" || !id) continue;
    models.push({
      id,
      ...(typeof name === "string" && name ? { name } : {}),
      ...(typeof context_window === "number" && context_window > 0
        ? { contextWindow: context_window }
        : {}),
    });
  }
  return { url: parsed.url, models };
}

// A local-model apply that reports progress is bounded only by silence so
// large downloads or server startups are not cut off by a fixed wall clock.
const SOURCE_APPLY_IDLE_TIMEOUT_MS = 240_000;

// The installer switches the source through `linger-computer-daemon model-source`,
// so Go is the sole atomic writer of model-source.json (including non-harness
// runtime_paths filtering and persistence) with zero TypeScript post-write.
async function applySource(
  home: string,
  mode: "local" | "subscription" | "byok",
  runtime: NativeRuntime,
  options: {
    signal: AbortSignal;
    model?: string;
    timeoutMs?: number;
    idleTimeoutMs?: number;
    input?: string;
    onEvent?: (event: InstallerEvent) => void;
    descriptor?: RuntimeDescriptor;
    env?: NodeJS.ProcessEnv;
  },
  dependencies: {
    runDaemon?: typeof runDaemonModelSource;
    daemonExecutable?: string;
    platform?: NodeJS.Platform;
    resolveBundledPi?: typeof resolveBundledPi;
  } = {},
) {
  const effectiveRuntime: NativeRuntime = mode === "byok" ? "pi" : runtime;
  const stateDir = localmodelsStateDirectory(home);
  const platform = dependencies.platform ?? process.platform;
  const daemonOptions: DaemonModelSourceOptions = {
    signal: options.signal,
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
    ...(options.idleTimeoutMs === undefined
      ? {}
      : { idleTimeoutMs: options.idleTimeoutMs }),
    ...(options.input === undefined ? {} : { input: options.input }),
    daemonExecutable: dependencies.daemonExecutable,
    env: options.env,
    platform: dependencies.platform,
  };
  const baseDaemonArgs = [
    "apply",
    "--state-dir",
    stateDir,
    "--mode",
    mode,
    "--runtime",
    effectiveRuntime,
    ...(options.model ? ["--model", options.model] : []),
    ...(options.input === undefined ? [] : ["--config-stdin"]),
    "--json",
  ];
  const runtimePathArgs: string[] = [];
  if (
    options.descriptor?.installed &&
    options.descriptor.executable &&
    options.descriptor.argvPrefix.length === 0
  ) {
    runtimePathArgs.push(
      `--${options.descriptor.runtime}-path`,
      options.descriptor.executable,
    );
  }
  const bundledPiExe = (
    await (dependencies.resolveBundledPi ?? resolveBundledPi)({ platform })
  )?.executable;
  if (bundledPiExe) {
    runtimePathArgs.push("--bundled-pi-path", bundledPiExe);
  }
  if (mode === "byok") {
    baseDaemonArgs.push(
      ...(await inferenceToolArgs(home, options.signal, {
        onEvent: options.onEvent,
      })),
    );
  } else if (mode === "local") {
    const tool = await ensureLocalmodelsTool(home, {
      signal: options.signal,
      onEvent: options.onEvent,
    }).catch(() => undefined);
    if (tool) {
      baseDaemonArgs.push(
        "--python",
        tool.python,
        "--module-dir",
        tool.moduleDir,
        "--base-dir",
        localmodelsBaseDirectory(home),
      );
    }
  }
  const startedAt = Date.now();
  const runDaemon = dependencies.runDaemon ?? runDaemonModelSource;
  let daemonResult: Awaited<ReturnType<typeof runDaemonModelSource>>;
  try {
    daemonResult = await runDaemon(
      [...baseDaemonArgs, ...runtimePathArgs],
      daemonOptions,
    );
    if (
      runtimePathArgs.length > 0 &&
      daemonResult?.code === 2 &&
      lastJsonObject(daemonResult.stdout)?.code === "MODEL_SOURCE_INVALID"
    ) {
      // Older daemon binaries reject unknown runtime-path flags with exit 2 and
      // MODEL_SOURCE_INVALID; retry once without them.
      daemonResult = await runDaemon(baseDaemonArgs, daemonOptions);
    }
  } catch (error) {
    if (!options.signal.aborted) {
      const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
      const detail = excerptLine(
        redact(error instanceof Error ? error.message : String(error)),
      );
      options.onEvent?.({
        kind: "log",
        stage: "runtime",
        message: `model-source apply (${mode}/${effectiveRuntime}) failed after ${elapsed}s: ${detail}\n`,
      });
    }
    throw error;
  }
  return (
    daemonResult ?? {
      code: 1,
      stdout: JSON.stringify({
        code: "MODEL_SOURCE_UNAVAILABLE",
        message:
          "The Computer daemon is unavailable to configure the model source.",
      }),
      stderr: "",
    }
  );
}

const SOURCE_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

function sourceApplyFailure(
  stdout: string,
  message: string,
  code: string,
  stderr?: string,
  secret?: string,
): InstallOutcome {
  let detail = message;
  let detailCode = code;
  const errDoc = lastJsonObject(stdout);
  const errMessage =
    typeof errDoc?.message === "string" ? errDoc.message.trim() : "";
  if (errMessage) {
    detail = errMessage;
  } else if (!errDoc) {
    detail = lastStderrLine(stderr, secret) ?? message;
  }
  if (
    typeof errDoc?.code === "string" &&
    SOURCE_ERROR_CODE_PATTERN.test(errDoc.code)
  )
    detailCode = errDoc.code;
  return {
    code: 1,
    state: "failed",
    message: detail,
    details: { code: detailCode },
  };
}

/**
 * Installs the runtime a BYOK source drives. BYOK needs no runtime sign-in,
 * so a pending one is not a failure. Returns the outcome only on failure.
 */
export async function prepareByokNativeRuntime(
  runtime: NativeRuntime,
  options: {
    home: string;
    signal: AbortSignal;
    onEvent: (event: InstallerEvent) => void;
    env?: NodeJS.ProcessEnv;
    resolveEnv?: () => Promise<NodeJS.ProcessEnv>;
    reuseInstalled?: boolean;
    reuseInstalledIfCompatible?: boolean;
    onDescriptor?: (descriptor: RuntimeDescriptor) => void;
  },
  dependencies: {
    localmodels?: typeof runLocalmodels;
    prepareNative?: typeof prepareRuntime;
    run?: RuntimeDependencies["run"];
    probeRuntimes?: RuntimeDependencies["probeRuntimes"];
    resolveBundledPi?: RuntimeDependencies["resolveBundledPi"];
  } = {},
): Promise<InstallOutcome | undefined> {
  const runtimeDependencies: RuntimeDependencies = {
    ...(dependencies.localmodels
      ? { localmodels: dependencies.localmodels }
      : {}),
    ...(dependencies.run ? { run: dependencies.run } : {}),
    ...(dependencies.probeRuntimes
      ? { probeRuntimes: dependencies.probeRuntimes }
      : {}),
    ...(dependencies.resolveBundledPi
      ? { resolveBundledPi: dependencies.resolveBundledPi }
      : {}),
  };
  const outcome = await (dependencies.prepareNative ?? prepareRuntime)(
    runtime,
    {
      home: options.home,
      signal: options.signal,
      onEvent: options.onEvent,
      env: options.env,
      ...(options.resolveEnv ? { resolveEnv: options.resolveEnv } : {}),
      skipHarnessWhenBundledPiMatches: runtime === "pi",
      managedHarness: true,
      ...(options.reuseInstalled ? { reuseInstalled: true } : {}),
      ...(options.reuseInstalledIfCompatible
        ? { reuseInstalledIfCompatible: true }
        : {}),
      ...(options.onDescriptor ? { onDescriptor: options.onDescriptor } : {}),
    },
    runtimeDependencies,
  );
  return outcome.code === 0 ||
    (outcome.details as { code?: string } | undefined)?.code ===
      "RUNTIME_AUTH_REQUIRED"
    ? undefined
    : outcome;
}

export async function prepareByokRuntime(
  config: ByokConfiguration,
  options: {
    home: string;
    signal: AbortSignal;
    onEvent: (event: InstallerEvent) => void;
    env?: NodeJS.ProcessEnv;
    resolveEnv?: () => Promise<NodeJS.ProcessEnv>;
    reuseInstalledIfCompatible?: boolean;
    onDescriptor?: (descriptor: RuntimeDescriptor) => void;
  },
  dependencies: {
    localmodels?: typeof runLocalmodels;
    runDaemon?: typeof runDaemonModelSource;
    daemonExecutable?: string;
    platform?: NodeJS.Platform;
    prepareNative?: typeof prepareRuntime;
    run?: RuntimeDependencies["run"];
    probeRuntimes?: RuntimeDependencies["probeRuntimes"];
    resolveBundledPi?: RuntimeDependencies["resolveBundledPi"];
  } = {},
): Promise<InstallOutcome> {
  const validated = validateByokConfiguration(config);
  // BYOK always runs on Linger's bundled Pi runtime; legacy caller selections
  // are normalized transparently.
  const runtime: NativeRuntime = "pi";
  let preparedDescriptor: RuntimeDescriptor | undefined;
  const nativeStartedAt = Date.now();
  const nativeFailure = await prepareByokNativeRuntime(
    runtime,
    {
      ...options,
      onDescriptor: (descriptor) => {
        preparedDescriptor = descriptor;
        options.onDescriptor?.(descriptor);
      },
    },
    dependencies,
  );
  const nativeSeconds = ((Date.now() - nativeStartedAt) / 1000).toFixed(1);
  if (nativeFailure) {
    options.onEvent({
      kind: "log",
      stage: "runtime",
      message: `BYOK native runtime (${runtime}) preparation ended in ${nativeSeconds}s.\n`,
    });
    return nativeFailure;
  }

  options.onEvent({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: "Configuring direct BYOK profile for Pi…",
  });
  const startedAt = Date.now();
  // A log line, not a stage event: the job appends and persists every stage
  // event, and other stages may run concurrently with this one.
  const heartbeat = setInterval(() => {
    options.onEvent({
      kind: "log",
      stage: "runtime",
      message: `Configuring BYOK endpoint (${Math.floor((Date.now() - startedAt) / 1000)}s elapsed).\n`,
    });
  }, 10_000);
  heartbeat.unref?.();
  let result;
  try {
    result = await applySource(
      options.home,
      "byok",
      runtime,
      {
        signal: options.signal,
        idleTimeoutMs: SOURCE_APPLY_IDLE_TIMEOUT_MS,
        input: byokStdin(validated),
        onEvent: options.onEvent,
        env: options.env,
        ...(preparedDescriptor ? { descriptor: preparedDescriptor } : {}),
      },
      {
        runDaemon: dependencies.runDaemon,
        daemonExecutable: dependencies.daemonExecutable,
        platform: dependencies.platform,
        resolveBundledPi: dependencies.resolveBundledPi,
      },
    );
  } finally {
    clearInterval(heartbeat);
    const configSeconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    options.onEvent({
      kind: "log",
      stage: "runtime",
      message: `BYOK preparation timings (s): runtime ${nativeSeconds}, profile ${configSeconds}.\n`,
    });
  }
  if (result.code !== 0)
    return sourceApplyFailure(
      result.stdout,
      "BYOK configuration failed. Check the endpoint settings and retry.",
      "BYOK_GATEWAY_FAILED",
      result.stderr,
      validated.apiKey,
    );
  options.onEvent({
    kind: "stage",
    stage: "runtime",
    state: "succeeded",
    message: "BYOK endpoint and Pi profile are ready.",
  });
  return {
    code: 0,
    state: "ready",
    message: "BYOK endpoint and Pi profile are ready.",
  };
}

/**
 * Makes a local-model or subscription setup the Computer's model source, which
 * also ends a BYOK source left from an earlier setup. Returns a failed outcome
 * when the apply fails.
 */
export async function applyNativeSource(
  home: string,
  mode: "local" | "subscription",
  runtime: NativeRuntime,
  options: {
    signal: AbortSignal;
    model?: string;
    onEvent?: (event: InstallerEvent) => void;
    env?: NodeJS.ProcessEnv;
  },
  dependencies: {
    runDaemon?: typeof runDaemonModelSource;
    daemonExecutable?: string;
    platform?: NodeJS.Platform;
    resolveBundledPi?: typeof resolveBundledPi;
  } = {},
): Promise<InstallOutcome | undefined> {
  const result = await applySource(
    home,
    mode,
    runtime,
    {
      signal: options.signal,
      idleTimeoutMs: SOURCE_APPLY_IDLE_TIMEOUT_MS,
      ...(options.model ? { model: options.model } : {}),
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      ...(options.env ? { env: options.env } : {}),
    },
    dependencies,
  );
  return result.code === 0
    ? undefined
    : sourceApplyFailure(
        result.stdout,
        "Could not set the model source. Retry setup.",
        "MODEL_SOURCE_FAILED",
        result.stderr,
      );
}

export async function readByokEnvironment(home: string): Promise<
  | {
      mode: "local" | "subscription" | "byok";
      runtime: NativeRuntime;
      runtimeModel: string;
      environment: Record<string, string>;
      gatewayUrl: string | undefined;
    }
  | undefined
> {
  try {
    const raw = await readPrivate(
      path.join(localmodelsStateDirectory(home), "model-source.json"),
    );
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<StoredModelSource>;
    if (
      parsed.schema !== "localmodels.model-source/v1" ||
      !parsed.mode ||
      !["local", "subscription", "byok"].includes(parsed.mode) ||
      !parsed.runtime ||
      !["claude", "codex", "pi", "antigravity"].includes(parsed.runtime)
    )
      return undefined;
    const environment: Record<string, string> = {};
    if (parsed.environment && typeof parsed.environment === "object") {
      // Only Pi uses a Daemon-managed profile directory; never forward legacy
      // Bifrost CODEX_HOME or CLAUDE_CONFIG_DIR entries from pre-upgrade state.
      const val = parsed.environment.PI_CODING_AGENT_DIR;
      if (typeof val === "string" && path.isAbsolute(val))
        environment.PI_CODING_AGENT_DIR = val;
    }
    const runtime: NativeRuntime =
      parsed.mode === "subscription" && parsed.runtime === "pi"
        ? "claude"
        : parsed.runtime;
    return {
      mode: parsed.mode,
      runtime,
      runtimeModel:
        typeof parsed.runtime_model === "string" ? parsed.runtime_model : "",
      environment,
      gatewayUrl: loopbackGatewayUrl(parsed.gateway_url),
    };
  } catch {
    return undefined;
  }
}

// Only a loopback gateway is probed, so a tampered state file cannot point
// the resume's health check at another host.
function loopbackGatewayUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const url = new URL(raw);
    if (
      url.protocol !== "http:" ||
      (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") ||
      !url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return undefined;
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

/**
 * Unified managed Pi agent directory under `<home>/runtime/localmodels/state`
 * shared by loaded local models and direct-Pi BYOK profiles.
 */
export function managedPiAgentDirectory(home: string): string {
  return path.join(localmodelsStateDirectory(home), "pi-home", ".pi", "agent");
}

/**
 * Reports whether a saved BYOK source already targets Linger's unified
 * direct-Pi profile. Standard BYOK endpoints clear `gateway_url`, while
 * custom-path endpoints retain a loopback `gateway_url` alongside
 * `PI_CODING_AGENT_DIR` pointing at `<state>/pi-home/.pi/agent` (legacy
 * Bifrost BYOK pointed at `byok-home/.pi/agent` or `gateway-home/.pi/agent`).
 */
export function isDirectPiByokSource(
  home: string,
  source: {
    runtime: NativeRuntime;
    gatewayUrl: string | undefined;
    environment?: Record<string, string>;
  },
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (source.runtime !== "pi") return false;
  if (!source.gatewayUrl) return true;
  const configured = source.environment?.PI_CODING_AGENT_DIR;
  if (!configured || !path.isAbsolute(configured)) return false;
  const target = path.resolve(managedPiAgentDirectory(home));
  const current = path.resolve(configured);
  return platform === "win32"
    ? current.toLowerCase() === target.toLowerCase()
    : current === target;
}

/** Why a saved BYOK source could not be reconciled on resume. */
export interface ByokGatewayFailure {
  code: string;
  message: string;
}

/**
 * Reconciles a saved BYOK source on resume. Direct-Pi BYOK needs no separate
 * gateway process, so a state already pointing directly at Pi returns
 * immediately without spawning any process. Legacy Bifrost or non-Pi BYOK
 * state is migrated once to direct Pi.
 */
export async function mountSavedByokSource(
  home: string,
  source: {
    runtime: NativeRuntime;
    gatewayUrl: string | undefined;
    environment?: Record<string, string>;
  },
  options: { signal: AbortSignal; onEvent: (event: InstallerEvent) => void },
  dependencies: {
    runDaemon?: typeof runDaemonModelSource;
    daemonExecutable?: string;
    platform?: NodeJS.Platform;
    resolveBundledPi?: typeof resolveBundledPi;
  } = {},
): Promise<ByokGatewayFailure | undefined> {
  options.signal.throwIfAborted();
  // Already migrated to direct-Pi BYOK: no Bifrost gateway to start.
  // Custom-path BYOK endpoints still record a loopback gateway_url, so check
  // PI_CODING_AGENT_DIR against the unified pi-home profile as well.
  if (isDirectPiByokSource(home, source, dependencies.platform)) {
    return undefined;
  }
  options.onEvent({
    kind: "stage",
    stage: "runtime",
    state: "running",
    message: "Migrating saved BYOK endpoint to direct Pi profile…",
  });
  const fallback = "The saved BYOK profile could not be prepared.";
  let failure: InstallOutcome | undefined;
  try {
    const result = await applySource(
      home,
      "byok",
      "pi",
      { signal: options.signal, timeoutMs: 90_000, onEvent: options.onEvent },
      {
        runDaemon: dependencies.runDaemon,
        daemonExecutable: dependencies.daemonExecutable,
        platform: dependencies.platform,
        resolveBundledPi: dependencies.resolveBundledPi,
      },
    );
    if (result.code !== 0)
      failure = sourceApplyFailure(
        result.stdout,
        fallback,
        "BYOK_GATEWAY_FAILED",
        result.stderr,
      );
  } catch (error) {
    options.signal.throwIfAborted();
    failure = sourceApplyFailure(
      "",
      error instanceof Error && error.message ? error.message : fallback,
      "BYOK_GATEWAY_FAILED",
    );
  }
  if (!failure) {
    options.onEvent({
      kind: "stage",
      stage: "runtime",
      state: "succeeded",
      message: "BYOK profile is ready.",
    });
    return undefined;
  }
  return {
    code:
      (failure.details as { code?: string } | undefined)?.code ??
      "BYOK_GATEWAY_FAILED",
    message: failure.message,
  };
}
