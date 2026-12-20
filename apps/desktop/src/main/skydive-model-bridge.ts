import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";

import {
  localmodelsBaseDirectory,
  localmodelsStateDirectory,
} from "@linger/local-installation/localmodels-tool";
import { serviceCredential } from "@linger/service-kit/node";
import {
  OpenAiCompatibleSttAdapter,
  OpenAiCompatibleTtsAdapter,
  SKYDIVE_LOCAL_ASR_SAMPLE_RATE,
  SKYDIVE_LOCAL_TTS_SAMPLE_RATE,
  SKYDIVE_TRUSTED_SYSTEM_PROXY_TOKEN,
  SkydiveModelError,
  assertVisionSupport,
  createModelAdapter,
  createSkydiveSettingsState,
  isLoopbackHostname,
  loopbackFetch,
  normalizeLoopbackApiV1BaseUrl,
  parseLoopbackHttpUrl,
  validateVoiceProxyUrl,
  type CloudRealtimeProviderId,
  type ModelAdapter,
  type ModelAdapterConfig,
  type PlannerTurnInput,
  type SkydiveControlOption,
  type SkydiveModelProvider,
  type SkydiveSettingsState,
  type SkydiveVoiceRuntimeConfig,
} from "@open-skydive/core";
import { z } from "zod";

import { skydiveCodexRuntime, type SkydiveCodexRuntime } from "./config.js";
import { isPathWithinRoot } from "./local-models-storage.js";

export const SKYDIVE_SECRETS_FILENAME = "skydive-secrets.enc";
export const SKYDIVE_SECRET_PROVIDERS = [
  "openai",
  "anthropic",
  "gemini",
  "openai-compatible",
  "xai",
  "soniox",
] as const;
export type SkydiveSecretProvider = (typeof SKYDIVE_SECRET_PROVIDERS)[number];

const MAX_STATE_FILE_BYTES = 1024 * 1024;
const MAX_SECRETS_FILE_BYTES = 256 * 1024;
const MAX_SIDECAR_KEY_BYTES = 4 * 1024;

export interface SafeStorageCipher {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

const secretsPayloadSchema = z.record(z.string(), z.string());

interface PrivateReadOptions {
  readonly requireOwnerOnlyMode?: boolean;
}

function readPrivateBinaryFile(
  file: string,
  maxBytes: number,
  options?: PrivateReadOptions,
): Buffer | undefined {
  if (process.platform === "win32") {
    let preInfo;
    try {
      preInfo = lstatSync(file);
    } catch {
      return undefined;
    }
    if (preInfo.isSymbolicLink() || !preInfo.isFile()) {
      return undefined;
    }
  }
  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(file, openFlags);
  } catch {
    return undefined;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size === 0 || info.size > maxBytes) {
      return undefined;
    }
    if (process.platform !== "win32") {
      if (
        typeof process.getuid === "function" &&
        info.uid !== process.getuid()
      ) {
        return undefined;
      }
      const forbiddenMask = options?.requireOwnerOnlyMode ? 0o077 : 0o022;
      if ((info.mode & forbiddenMask) !== 0) {
        return undefined;
      }
    }
    const buf = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      const bytesRead = readSync(fd, buf, offset, info.size - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return offset > 0 ? buf.subarray(0, offset) : undefined;
  } catch {
    return undefined;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error on read-only FD.
    }
  }
}

function readPrivateRegularFile(
  file: string,
  maxBytes: number,
  options?: PrivateReadOptions,
): string | undefined {
  return readPrivateBinaryFile(file, maxBytes, options)?.toString("utf8");
}

/**
 * Opens `file` with `O_NOFOLLOW`, validates ownership + mode bits on the opened
 * FD, and verifies while holding the FD that `realpathSync(file)` resides within
 * `allowedRootDir` and refers to the exact `(dev, ino)` opened by `fd` (`R2-P0-06`).
 */
function readContainedRegularFile(
  file: string,
  allowedRootDir: string,
  maxBytes: number,
  options?: PrivateReadOptions,
): string | undefined {
  let rootInfo;
  let rootReal: string;
  try {
    rootInfo = lstatSync(allowedRootDir);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      return undefined;
    }
    rootReal = realpathSync(allowedRootDir);
  } catch {
    return undefined;
  }

  if (process.platform === "win32") {
    let preInfo;
    try {
      preInfo = lstatSync(file);
    } catch {
      return undefined;
    }
    if (preInfo.isSymbolicLink() || !preInfo.isFile()) {
      return undefined;
    }
  }

  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(file, openFlags);
  } catch {
    return undefined;
  }

  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size === 0 || info.size > maxBytes) {
      return undefined;
    }
    if (process.platform !== "win32") {
      if (
        typeof process.getuid === "function" &&
        info.uid !== process.getuid()
      ) {
        return undefined;
      }
      const forbiddenMask = options?.requireOwnerOnlyMode ? 0o077 : 0o022;
      if ((info.mode & forbiddenMask) !== 0) {
        return undefined;
      }
    }

    const fileReal = realpathSync(file);
    if (!isPathWithinRoot(rootReal, fileReal, process.platform)) {
      return undefined;
    }
    const postStat = lstatSync(fileReal);
    if (
      postStat.isSymbolicLink() ||
      postStat.dev !== info.dev ||
      postStat.ino !== info.ino
    ) {
      return undefined;
    }

    const buf = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      const bytesRead = readSync(fd, buf, offset, info.size - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return offset > 0 ? buf.subarray(0, offset).toString("utf8") : undefined;
  } catch {
    return undefined;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error on read-only FD.
    }
  }
}

/**
 * Stores Skydive provider API keys encrypted at rest via Electron's
 * `safeStorage` inside `<userData>/skydive-secrets.enc` (mode 0600).
 */
export class SkydiveSecretStore {
  readonly #file: string;
  readonly #cipher: SafeStorageCipher;
  #cache: Map<string, string> | undefined;

  constructor(file: string, cipher: SafeStorageCipher) {
    this.#file = file;
    this.#cipher = cipher;
  }

  get filePath(): string {
    return this.#file;
  }

  setSecret(provider: SkydiveSecretProvider, apiKey: string): void {
    const trimmed = apiKey.trim();
    if (!this.#cipher.isEncryptionAvailable()) {
      throw new SkydiveModelError(
        "MODEL_CONFIG_ERROR",
        "OS secure storage is unavailable to encrypt Skydive API keys",
      );
    }
    const secrets = this.#load();
    if (trimmed.length === 0) {
      secrets.delete(provider);
    } else {
      secrets.set(provider, trimmed);
    }
    this.#save(secrets);
  }

  getSecret(provider: SkydiveSecretProvider): string | undefined {
    return this.#load().get(provider);
  }

  hasSecret(provider: SkydiveSecretProvider): boolean {
    const val = this.getSecret(provider);
    return typeof val === "string" && val.length > 0;
  }

  listConfiguredProviders(): SkydiveSecretProvider[] {
    const loaded = this.#load();
    return SKYDIVE_SECRET_PROVIDERS.filter((provider) => {
      const value = loaded.get(provider);
      return typeof value === "string" && value.length > 0;
    });
  }

  /**
   * Returns non-empty stored secret values (>= 4 chars) strictly for main-process
   * diagnostic bundle scrubbing so echoed credentials are replaced with
   * `[REDACTED]` (`P2-01`, `A20`). Never expose over IPC.
   */
  listAllSecretValues(): string[] {
    const loaded = this.#load();
    const out: string[] = [];
    for (const val of loaded.values()) {
      const trimmed = val.trim();
      if (trimmed.length >= 4) {
        out.push(trimmed);
      }
    }
    return out;
  }

  #load(): Map<string, string> {
    if (this.#cache) {
      return new Map(this.#cache);
    }
    const raw = readPrivateBinaryFile(this.#file, MAX_SECRETS_FILE_BYTES, {
      requireOwnerOnlyMode: true,
    });
    if (!raw) {
      this.#cache = new Map();
      return new Map();
    }
    if (!this.#cipher.isEncryptionAvailable()) {
      this.#cache = new Map();
      return new Map();
    }
    try {
      const plaintext = this.#cipher.decryptString(raw);
      const parsed = secretsPayloadSchema.safeParse(JSON.parse(plaintext));
      if (!parsed.success) {
        this.#cache = new Map();
        return new Map();
      }
      const next = new Map<string, string>();
      for (const [k, v] of Object.entries(parsed.data)) {
        if (v.trim().length > 0) next.set(k, v.trim());
      }
      this.#cache = next;
      return new Map(next);
    } catch {
      this.#cache = new Map();
      return new Map();
    }
  }

  #save(secrets: Map<string, string>): void {
    const obj: Record<string, string> = {};
    for (const [k, v] of secrets.entries()) {
      obj[k] = v;
    }
    const encrypted = this.#cipher.encryptString(JSON.stringify(obj));
    mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    const staged = `${this.#file}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(staged, encrypted, { mode: 0o600 });
    renameSync(staged, this.#file);
    this.#cache = new Map(secrets);
  }
}

const runtimeIndexModelSchema = z.object({
  id: z.string().min(1),
  state: z.string().optional(),
  base_url: z.string().url().optional(),
  api_key_file: z.string().optional(),
  supports_vision: z.boolean().optional(),
  vision: z.boolean().optional(),
  pi_spec: z
    .object({
      vision: z.boolean().optional(),
      thinking_control: z.string().optional(),
    })
    .optional(),
});

const sidecarEntrySchema = z.object({
  base_url: z.string().url().optional(),
  health_url: z.string().url().optional(),
  status_url: z.string().url().optional(),
  api_key_file: z.string().optional(),
  key_file: z.string().optional(),
  state: z.string().optional(),
  running: z.boolean().optional(),
  model: z.string().optional(),
  voice: z.string().optional(),
});

const runtimeIndexSchema = z.object({
  schema: z.literal("localmodels.runtime-index/v1"),
  models: z
    .union([
      z.array(runtimeIndexModelSchema),
      z.record(z.string(), runtimeIndexModelSchema),
    ])
    .optional(),
  sidecars: z
    .object({
      speech: sidecarEntrySchema.optional().catch(undefined),
      tts: sidecarEntrySchema.optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
});

const modelSourceSchema = z.object({
  schema: z.literal("localmodels.model-source/v1"),
  mode: z.string().optional(),
  runtime: z.string().optional(),
  runtime_model: z.string().optional(),
});

const byokModelEntrySchema = z.union([
  z.string().min(1),
  z.object({
    id: z.string().min(1),
    name: z.string().optional(),
    supports_vision: z.boolean().optional(),
    vision: z.boolean().optional(),
    input: z.array(z.string()).optional(),
  }),
]);

const byokProviderEntrySchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  label: z.string().optional(),
  protocol: z.enum(["openai-chat", "openai-responses", "anthropic"]).optional(),
  base_url: z.string().url().optional(),
  upstream_url: z.string().url().optional(),
  path: z.string().optional(),
  endpoint: z.string().optional(),
  api_key: z.string().optional(),
  model: z.string().optional(),
  model_id: z.string().optional(),
  models: z.array(byokModelEntrySchema).optional(),
  supports_vision: z.boolean().optional(),
  vision: z.boolean().optional(),
  thinking_control: z.string().optional(),
  supported_efforts: z.array(z.string()).optional(),
});

const byokStateSchema = byokProviderEntrySchema.extend({
  schema: z.string().optional(),
  providers: z
    .union([
      z.array(byokProviderEntrySchema),
      z.record(z.string(), byokProviderEntrySchema),
    ])
    .optional(),
});

const piAgentModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  input: z.array(z.string()).optional(),
  compat: z
    .object({
      thinkingFormat: z.string().optional(),
    })
    .optional(),
});

const piAgentModelsSchema = z.object({
  providers: z
    .record(
      z.string(),
      z.object({
        api: z.string().optional(),
        baseUrl: z.string().url().optional(),
        apiKey: z.string().optional(),
        models: z.array(piAgentModelSchema).optional(),
      }),
    )
    .optional(),
});

const openAiModelsResponseSchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string().min(1),
      }),
    )
    .optional(),
});

function joinBaseUrlAndPath(baseUrl: string, subPath?: string): string {
  const trimmedPath = subPath?.trim();
  if (!trimmedPath || trimmedPath === "/") {
    return baseUrl;
  }
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const normalizedPath = trimmedPath.replace(/^\/+|\/+$/g, "");
  return normalizedPath ? `${normalizedBase}/${normalizedPath}` : baseUrl;
}

function validateByokHttpBaseUrl(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl.trim());
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return undefined;
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

function urlsMatchNormalized(a: string, b: string): boolean {
  try {
    const ua = new URL(a.trim());
    const ub = new URL(b.trim());
    const normPort = (u: URL): string =>
      u.port || (u.protocol === "https:" ? "443" : "80");
    const normPath = (u: URL): string => u.pathname.replace(/\/+$/, "") || "/";
    return (
      ua.protocol === ub.protocol &&
      ua.hostname.toLowerCase() === ub.hostname.toLowerCase() &&
      normPort(ua) === normPort(ub) &&
      normPath(ua) === normPath(ub)
    );
  } catch {
    return false;
  }
}

function thinkingControlAdapterOptions(
  thinkingControl: string | undefined,
  supportedEfforts?: readonly string[],
): Pick<ModelAdapterConfig, "enableThinking" | "reasoningEffort"> {
  if (thinkingControl === "qwen_chat_template") {
    return { enableThinking: false };
  }
  if (thinkingControl === "reasoning_effort_none") {
    return { reasoningEffort: "none" };
  }
  if (
    !thinkingControl &&
    supportedEfforts?.some((e) => e.trim().toLowerCase() === "none")
  ) {
    return { reasoningEffort: "none" };
  }
  return {};
}

export interface DiscoveredLocalEndpoint {
  readonly modelId: string;
  readonly baseUrl: string;
  readonly supportsVision: boolean;
  readonly apiKey?: string;
  readonly thinkingControl?: string;
}

export interface DiscoveredByokEndpoint {
  readonly baseUrl: string;
  readonly protocol?: "openai-chat" | "openai-responses" | "anthropic";
  readonly model?: string;
  readonly providerLabel?: string;
  readonly apiKey?: string;
  /**
   * Present only when `byok.json` explicitly declares `supports_vision` or
   * `vision`. Standard Linger `localmodels.byok-credentials/v2` files omit
   * vision capability metadata, so callers fall back to `settings.supportsVision`.
   */
  readonly supportsVision?: boolean;
  readonly thinkingControl?: string;
  readonly supportedEfforts?: readonly string[];
}

export interface DiscoveredVoiceSidecar {
  readonly kind: "speech" | "tts";
  readonly baseUrl: string;
  readonly healthUrl: string;
  readonly statusUrl: string;
  readonly hasExplicitStatusUrl?: boolean;
  readonly apiKey?: string;
  readonly model?: string;
  readonly voice?: string;
}

export interface DiscoveredLocalModelsState {
  readonly activeMode?: string;
  readonly activeModel?: string;
  readonly localEndpoint?: DiscoveredLocalEndpoint;
  readonly localEndpoints?: readonly DiscoveredLocalEndpoint[];
  readonly localModelIds?: readonly {
    readonly id: string;
    readonly state?: string;
  }[];
  readonly byokEndpoint?: DiscoveredByokEndpoint;
  readonly byokEndpoints?: readonly DiscoveredByokEndpoint[];
  readonly speechSidecar?: DiscoveredVoiceSidecar;
  readonly ttsSidecar?: DiscoveredVoiceSidecar;
}

function resolveSameHostLoopbackUrl(
  candidate: string | undefined,
  fallbackUrl: string,
  expectedHost: string,
): string | undefined {
  const target = candidate?.trim() || fallbackUrl;
  try {
    const parsed = parseLoopbackHttpUrl(target);
    if (parsed.host.toLowerCase() !== expectedHost.toLowerCase()) {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function parseVoiceSidecarEntry(
  kind: "speech" | "tts",
  stateDir: string,
  entry: z.infer<typeof sidecarEntrySchema> | undefined,
): DiscoveredVoiceSidecar | undefined {
  if (!entry || !entry.base_url) return undefined;
  if (
    entry.running === false ||
    entry.state === "stopped" ||
    entry.state === "failed" ||
    entry.state === "unloaded"
  ) {
    return undefined;
  }
  let baseUrl: string;
  let parsedBase: URL;
  try {
    baseUrl = normalizeLoopbackApiV1BaseUrl(entry.base_url);
    parsedBase = parseLoopbackHttpUrl(baseUrl);
  } catch {
    return undefined;
  }
  const origin = parsedBase.origin;
  const healthUrl = resolveSameHostLoopbackUrl(
    entry.health_url,
    `${origin}/health`,
    parsedBase.host,
  );
  const statusUrl = resolveSameHostLoopbackUrl(
    entry.status_url,
    `${origin}/v1/${kind}/status`,
    parsedBase.host,
  );
  if (!healthUrl || !statusUrl) {
    return undefined;
  }

  const kindDir = path.join(stateDir, kind);
  const rawKeyRef = (entry.api_key_file ?? entry.key_file)?.trim();
  const candidateKeyPath = rawKeyRef
    ? path.resolve(kindDir, rawKeyRef)
    : path.join(kindDir, "api-key");
  const apiKey = readContainedRegularFile(
    candidateKeyPath,
    kindDir,
    MAX_SIDECAR_KEY_BYTES,
    { requireOwnerOnlyMode: true },
  )?.trim();

  return {
    kind,
    baseUrl,
    healthUrl,
    statusUrl,
    ...(entry.status_url?.trim() ? { hasExplicitStatusUrl: true } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(entry.model?.trim() ? { model: entry.model.trim() } : {}),
    ...(entry.voice?.trim() ? { voice: entry.voice.trim() } : {}),
  };
}

function discoverFallbackSidecar(
  kind: "speech" | "tts",
  stateDir: string,
): DiscoveredVoiceSidecar | undefined {
  const kindDir = path.join(stateDir, kind);
  const raw = readContainedRegularFile(
    path.join(kindDir, "runtime.json"),
    kindDir,
    MAX_STATE_FILE_BYTES,
  );
  if (!raw) return undefined;
  try {
    const parsed = sidecarEntrySchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return undefined;
    return parseVoiceSidecarEntry(kind, stateDir, parsed.data);
  } catch {
    return undefined;
  }
}

export interface DiscoverLocalModelsOptions {
  readonly stateDir?: string;
}

/**
 * Read-only fail-closed discovery of Linger's localmodels state files under
 * `<home>/runtime/localmodels/state/` (or an explicit `stateDir`, with pure-BYOK
 * fallback under `<home>/runtime/computer/state/model-source/`). Returns empty
 * defaults in remote-Server Desktop mode or when files are absent or invalid.
 */
export function discoverLocalModelsState(
  home: string | undefined,
  options?: DiscoverLocalModelsOptions,
): DiscoveredLocalModelsState {
  const explicitStateDir = options?.stateDir?.trim();
  if (!home && !explicitStateDir) return {};
  const localmodelsRoot = home
    ? localmodelsBaseDirectory(home)
    : path.dirname(explicitStateDir!);
  const stateDir =
    explicitStateDir ||
    (home
      ? localmodelsStateDirectory(home)
      : path.join(localmodelsRoot, "state"));
  const pureByokStateDir = home
    ? path.join(home, "runtime", "computer", "state", "model-source")
    : undefined;

  let activeMode: string | undefined;
  let activeModel: string | undefined;
  const rawModelSource =
    readPrivateRegularFile(
      path.join(stateDir, "model-source.json"),
      MAX_STATE_FILE_BYTES,
    ) ??
    (pureByokStateDir
      ? readPrivateRegularFile(
          path.join(pureByokStateDir, "model-source.json"),
          MAX_STATE_FILE_BYTES,
        )
      : undefined);
  if (rawModelSource) {
    try {
      const parsed = modelSourceSchema.safeParse(JSON.parse(rawModelSource));
      if (parsed.success) {
        activeMode = parsed.data.mode;
        activeModel = parsed.data.runtime_model;
      }
    } catch {
      // Fail closed on malformed JSON.
    }
  }

  let localEndpoint: DiscoveredLocalEndpoint | undefined;
  const localEndpoints: DiscoveredLocalEndpoint[] = [];
  const localModelIds: Array<{ readonly id: string; readonly state?: string }> =
    [];
  let speechSidecar: DiscoveredVoiceSidecar | undefined;
  let ttsSidecar: DiscoveredVoiceSidecar | undefined;
  const rawRuntimeIndex = readPrivateRegularFile(
    path.join(stateDir, "runtime-index.json"),
    MAX_STATE_FILE_BYTES,
  );
  if (rawRuntimeIndex) {
    try {
      const parsed = runtimeIndexSchema.safeParse(JSON.parse(rawRuntimeIndex));
      if (parsed.success) {
        if (parsed.data.models) {
          const list = Array.isArray(parsed.data.models)
            ? parsed.data.models
            : Object.values(parsed.data.models);
          for (const entry of list) {
            localModelIds.push({
              id: entry.id,
              ...(entry.state ? { state: entry.state } : {}),
            });
            if (!entry.base_url) continue;
            try {
              const safeBaseUrl = normalizeLoopbackApiV1BaseUrl(entry.base_url);
              const localKey = entry.api_key_file?.trim()
                ? readContainedRegularFile(
                    path.resolve(stateDir, entry.api_key_file.trim()),
                    localmodelsRoot,
                    MAX_SIDECAR_KEY_BYTES,
                    { requireOwnerOnlyMode: true },
                  )?.trim()
                : undefined;
              const localThinkingControl =
                entry.pi_spec?.thinking_control?.trim() || undefined;
              const discoveredLocal: DiscoveredLocalEndpoint = {
                modelId: entry.id,
                baseUrl: safeBaseUrl,
                supportsVision: Boolean(
                  entry.supports_vision ??
                  entry.vision ??
                  entry.pi_spec?.vision,
                ),
                ...(localKey ? { apiKey: localKey } : {}),
                ...(localThinkingControl
                  ? { thinkingControl: localThinkingControl }
                  : {}),
              };
              localEndpoints.push(discoveredLocal);
              if (!localEndpoint || entry.state === "loaded") {
                if (entry.state === "loaded" || !localEndpoint) {
                  localEndpoint = discoveredLocal;
                }
              }
            } catch {
              // Reject non-loopback or credentialed localEndpoint URLs (`P0-04`).
            }
          }
        }
        speechSidecar = parseVoiceSidecarEntry(
          "speech",
          stateDir,
          parsed.data.sidecars?.speech,
        );
        ttsSidecar = parseVoiceSidecarEntry(
          "tts",
          stateDir,
          parsed.data.sidecars?.tts,
        );
      }
    } catch {
      // Fail closed on malformed JSON.
    }
  }

  speechSidecar ??= discoverFallbackSidecar("speech", stateDir);
  ttsSidecar ??= discoverFallbackSidecar("tts", stateDir);

  let byokEndpoint: DiscoveredByokEndpoint | undefined;
  const byokEndpoints: DiscoveredByokEndpoint[] = [];
  const seenByokIndices = new Map<string, number>();
  const pushByokEndpoint = (ep: DiscoveredByokEndpoint): void => {
    const dedupeKey = `${ep.baseUrl.toLowerCase()}|${(ep.model ?? "").toLowerCase()}`;
    const existingIndex = seenByokIndices.get(dedupeKey);
    if (existingIndex !== undefined) {
      const existing = byokEndpoints[existingIndex]!;
      const merged: DiscoveredByokEndpoint = {
        ...existing,
        ...(existing.supportsVision === undefined &&
        ep.supportsVision !== undefined
          ? { supportsVision: ep.supportsVision }
          : {}),
        ...(!existing.thinkingControl && ep.thinkingControl
          ? { thinkingControl: ep.thinkingControl }
          : {}),
        ...(!existing.apiKey && ep.apiKey ? { apiKey: ep.apiKey } : {}),
      };
      byokEndpoints[existingIndex] = merged;
      if (byokEndpoint === existing) {
        byokEndpoint = merged;
      }
      return;
    }
    seenByokIndices.set(dedupeKey, byokEndpoints.length);
    byokEndpoints.push(ep);
  };
  const collectByokProvider = (
    entry: z.infer<typeof byokProviderEntrySchema>,
    fallbackLabel?: string,
  ): DiscoveredByokEndpoint | undefined => {
    const rawUrl = entry.base_url
      ? joinBaseUrlAndPath(entry.base_url, entry.path)
      : entry.upstream_url;
    const safeBaseUrl = rawUrl ? validateByokHttpBaseUrl(rawUrl) : undefined;
    if (!safeBaseUrl) return undefined;
    const providerLabel =
      entry.label?.trim() ||
      entry.name?.trim() ||
      entry.id?.trim() ||
      fallbackLabel;
    const explicitVision = entry.supports_vision ?? entry.vision;
    const thinkingControl = entry.thinking_control?.trim() || undefined;
    const supportedEfforts =
      entry.supported_efforts && entry.supported_efforts.length > 0
        ? entry.supported_efforts
        : undefined;
    const apiKey = entry.api_key?.trim() || undefined;
    const primaryModel = (entry.model ?? entry.model_id)?.trim() || undefined;

    const makeEndpoint = (
      modelId: string | undefined,
      modelVision?: boolean,
    ): DiscoveredByokEndpoint => ({
      baseUrl: safeBaseUrl,
      ...(entry.protocol ? { protocol: entry.protocol } : {}),
      ...(modelId ? { model: modelId } : {}),
      ...(providerLabel ? { providerLabel } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...((modelVision ?? explicitVision) !== undefined
        ? { supportsVision: modelVision ?? explicitVision }
        : {}),
      ...(thinkingControl ? { thinkingControl } : {}),
      ...(supportedEfforts ? { supportedEfforts } : {}),
    });

    let first: DiscoveredByokEndpoint | undefined;
    if (primaryModel || !entry.models || entry.models.length === 0) {
      first = makeEndpoint(primaryModel);
      pushByokEndpoint(first);
    }
    if (entry.models) {
      for (const item of entry.models) {
        const modelId = typeof item === "string" ? item.trim() : item.id.trim();
        if (!modelId) continue;
        const itemVision =
          typeof item === "string"
            ? undefined
            : (item.supports_vision ??
              item.vision ??
              (item.input ? item.input.includes("image") : undefined));
        const ep = makeEndpoint(modelId, itemVision);
        if (!first) first = ep;
        pushByokEndpoint(ep);
      }
    }
    return first;
  };

  const rawByok =
    readPrivateRegularFile(
      path.join(stateDir, "byok.json"),
      MAX_STATE_FILE_BYTES,
    ) ??
    (pureByokStateDir
      ? readPrivateRegularFile(
          path.join(pureByokStateDir, "byok.json"),
          MAX_STATE_FILE_BYTES,
        )
      : undefined);
  if (rawByok) {
    try {
      const parsed = byokStateSchema.safeParse(JSON.parse(rawByok));
      if (parsed.success) {
        byokEndpoint = collectByokProvider(parsed.data);
        if (parsed.data.providers) {
          const entries = Array.isArray(parsed.data.providers)
            ? parsed.data.providers.map((p) => [undefined, p] as const)
            : Object.entries(parsed.data.providers);
          for (const [key, providerEntry] of entries) {
            const ep = collectByokProvider(providerEntry, key);
            if (!byokEndpoint && ep) {
              byokEndpoint = ep;
            }
          }
        }
      }
    } catch {
      // Fail closed on malformed JSON.
    }
  }

  // Also discover additional provider/model pairs from Linger's Pi agent models.json.
  const piModelsDir = path.join(stateDir, "pi-home", ".pi", "agent");
  const rawPiModels = readContainedRegularFile(
    path.join(piModelsDir, "models.json"),
    piModelsDir,
    MAX_STATE_FILE_BYTES,
  );
  if (rawPiModels) {
    try {
      const parsed = piAgentModelsSchema.safeParse(JSON.parse(rawPiModels));
      if (parsed.success && parsed.data.providers) {
        for (const [providerName, provider] of Object.entries(
          parsed.data.providers,
        )) {
          const safeBaseUrl = provider.baseUrl
            ? validateByokHttpBaseUrl(provider.baseUrl)
            : undefined;
          if (!safeBaseUrl || !provider.models) continue;
          const protocol =
            provider.api === "anthropic-messages"
              ? ("anthropic" as const)
              : provider.api === "openai-responses"
                ? ("openai-responses" as const)
                : ("openai-chat" as const);
          for (const item of provider.models) {
            const modelId = item.id.trim();
            if (!modelId) continue;
            const thinkingControl =
              item.compat?.thinkingFormat === "qwen-chat-template"
                ? "qwen_chat_template"
                : undefined;
            const ep: DiscoveredByokEndpoint = {
              baseUrl: safeBaseUrl,
              protocol,
              model: modelId,
              providerLabel:
                providerName === "localmodels-byok"
                  ? "Linger BYOK"
                  : providerName,
              ...(provider.apiKey?.trim()
                ? { apiKey: provider.apiKey.trim() }
                : {}),
              ...(item.input
                ? { supportsVision: item.input.includes("image") }
                : {}),
              ...(thinkingControl ? { thinkingControl } : {}),
            };
            if (!byokEndpoint) byokEndpoint = ep;
            pushByokEndpoint(ep);
          }
        }
      }
    } catch {
      // Fail closed on malformed models.json.
    }
  }

  return {
    ...(activeMode ? { activeMode } : {}),
    ...(activeModel ? { activeModel } : {}),
    ...(localEndpoint ? { localEndpoint } : {}),
    ...(localEndpoints.length > 0 ? { localEndpoints } : {}),
    ...(localModelIds.length > 0 ? { localModelIds } : {}),
    ...(byokEndpoint ? { byokEndpoint } : {}),
    ...(byokEndpoints.length > 0 ? { byokEndpoints } : {}),
    ...(speechSidecar ? { speechSidecar } : {}),
    ...(ttsSidecar ? { ttsSidecar } : {}),
  };
}

class UnconfiguredModelAdapter implements ModelAdapter {
  readonly id: string;
  readonly provider: SkydiveModelProvider;
  readonly model: string;
  readonly supportsVision: boolean;
  readonly #reason: string;

  constructor(
    provider: SkydiveModelProvider,
    model: string,
    supportsVision: boolean,
    reason: string,
  ) {
    this.id = `${provider}:${model}`;
    this.provider = provider;
    this.model = model;
    this.supportsVision = supportsVision;
    this.#reason = reason;
  }

  planStream(
    input: PlannerTurnInput,
    _signal?: AbortSignal,
  ): AsyncIterable<string> {
    return {
      [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<string>> => {
          assertVisionSupport(this, input);
          await Promise.resolve();
          throw new SkydiveModelError("MODEL_CONFIG_ERROR", this.#reason);
        },
      }),
    };
  }
}

export interface SkydiveSharedVoiceKeys {
  readonly xaiApiKey?: string;
  readonly openaiApiKey?: string;
  readonly sonioxApiKey?: string;
}

const teamHubVoiceKeysSchema = z.object({
  xai_api_key: z.string().optional(),
  openai_api_key: z.string().optional(),
  soniox_api_key: z.string().optional(),
});

function isXaiHostUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === "api.x.ai" || host.endsWith(".x.ai");
  } catch {
    return false;
  }
}

/**
 * Fetches Linger's configured voice provider keys (e.g. the xAI Grok Live key
 * saved in `Settings -> Voice` or `<home>/instances/<instance>/user.env`) from
 * local TeamHub's `/internal/v1/voice/provider-keys` endpoint using the
 * derived `voice-runtime` service credential. Fails closed to `{}` and never
 * logs key material.
 */
export async function fetchLocalTeamHubVoiceKeys(options: {
  readonly home: string | undefined;
  readonly instance?: string;
  readonly teamHubPort?: number;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}): Promise<SkydiveSharedVoiceKeys> {
  if (!options.home) return {};
  const instanceName = options.instance ?? "desktop";
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(instanceName)) return {};
  const instanceDir = path.join(options.home, "instances", instanceName);

  let envXai: string | undefined;
  let envOpenai: string | undefined;
  let envSoniox: string | undefined;
  const rawUserEnv = readContainedRegularFile(
    path.join(instanceDir, "user.env"),
    instanceDir,
    MAX_STATE_FILE_BYTES,
  );
  if (rawUserEnv) {
    try {
      const parsed = parseEnv(rawUserEnv);
      envXai = parsed.XAI_API_KEY?.trim() || undefined;
      envOpenai = parsed.OPENAI_LIVE_API_KEY?.trim() || undefined;
      envSoniox = parsed.SONIOX_API_KEY?.trim() || undefined;
    } catch {
      // Ignore malformed user.env.
    }
  }

  let thXai: string | undefined;
  let thOpenai: string | undefined;
  let thSoniox: string | undefined;
  const port = options.teamHubPort;
  if (
    port !== undefined &&
    Number.isSafeInteger(port) &&
    port >= 1024 &&
    port <= 65535
  ) {
    const rawServicesEnv = readContainedRegularFile(
      path.join(instanceDir, "services.env"),
      instanceDir,
      MAX_STATE_FILE_BYTES,
    );
    let token: string | undefined;
    if (rawServicesEnv) {
      try {
        const parsed = parseEnv(rawServicesEnv);
        token = serviceCredential("voice-runtime", {
          LINGER_SECRET_SEED: parsed.LINGER_SECRET_SEED,
        });
      } catch {
        token = undefined;
      }
    }
    if (token) {
      const fetchFn = options.fetchImpl ?? loopbackFetch;
      try {
        const res = await fetchFn(
          `http://127.0.0.1:${port}/internal/v1/voice/provider-keys`,
          {
            method: "GET",
            headers: { authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(options.timeoutMs ?? 1_500),
          },
        );
        if (res.ok) {
          const parsed = teamHubVoiceKeysSchema.safeParse(
            await res.json().catch(() => undefined),
          );
          if (parsed.success) {
            thXai = parsed.data.xai_api_key?.trim() || undefined;
            thOpenai = parsed.data.openai_api_key?.trim() || undefined;
            thSoniox = parsed.data.soniox_api_key?.trim() || undefined;
          }
        } else {
          await res.body?.cancel().catch(() => undefined);
        }
      } catch {
        // Fail closed when local TeamHub is unreachable or starting up.
      }
    }
  }

  const xaiApiKey = envXai || thXai;
  const openaiApiKey = envOpenai || thOpenai;
  const sonioxApiKey = envSoniox || thSoniox;
  return {
    ...(xaiApiKey ? { xaiApiKey } : {}),
    ...(openaiApiKey ? { openaiApiKey } : {}),
    ...(sonioxApiKey ? { sonioxApiKey } : {}),
  };
}

const MODEL_CATALOG_CACHE_TTL_MS = 30_000;
const MODEL_PROBE_TIMEOUT_MS = 1_500;
const MAX_PROBED_MODELS = 50;

const CURATED_PROVIDER_MODELS: Readonly<
  Record<SkydiveModelProvider, readonly SkydiveControlOption[]>
> = {
  "openai-compatible": [],
  "codex-cli": [
    { value: "gpt-6.3-astra", label: "gpt-6.3-astra" },
    { value: "gpt-6.1-terra", label: "gpt-6.1-terra" },
    { value: "gpt-6.2-sol", label: "gpt-6.2-sol" },
    { value: "gpt-5.4", label: "gpt-5.4" },
    { value: "o4-mini", label: "o4-mini" },
  ],
  openai: [
    { value: "gpt-5.4", label: "gpt-5.4" },
    { value: "gpt-4.1", label: "gpt-4.1" },
    { value: "gpt-4o", label: "gpt-4o" },
    { value: "o4-mini", label: "o4-mini" },
  ],
  anthropic: [
    { value: "claude-sonnet-5-5", label: "claude-sonnet-5-5" },
    { value: "claude-sonnet-4-5", label: "claude-sonnet-4-5" },
    { value: "claude-opus-4-5", label: "claude-opus-4-5" },
  ],
  gemini: [
    { value: "gemini-2.5-pro", label: "gemini-2.5-pro" },
    { value: "gemini-2.5-flash", label: "gemini-2.5-flash" },
  ],
  fake: [{ value: "fake-v1", label: "fake-v1" }],
};

/**
 * Reads the top-level `model = "..."` setting from `<codexHome>/config.toml`
 * (read-only, bounded regular file) so Codex CLI model choices default to the
 * user's configured Codex model.
 */
export function discoverCodexConfigModel(
  codexHome?: string,
): string | undefined {
  const dir = codexHome?.trim() || path.join(os.homedir(), ".codex");
  const raw = readPrivateRegularFile(
    path.join(dir, "config.toml"),
    MAX_STATE_FILE_BYTES,
  );
  if (!raw) return undefined;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    // Stop scanning once a TOML [section] header begins.
    if (trimmed.startsWith("[")) break;
    const match = /^model\s*=\s*"([^"\r\n]+)"/.exec(trimmed);
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }
  return undefined;
}

export interface SkydiveModelBridgeOptions {
  readonly secretStore: SkydiveSecretStore;
  readonly home?: () => string | undefined;
  readonly stateDir?: () => string | undefined;
  readonly codexHome?: () => string | undefined;
  readonly codexRuntime?: () => SkydiveCodexRuntime;
  readonly resolveSharedVoiceKeys?: () => Promise<SkydiveSharedVoiceKeys>;
  readonly fetchImpl?: typeof fetch;
  readonly arch?: string;
  readonly platform?: NodeJS.Platform;
}

export interface ResolveVoiceConfigOptions {
  readonly proxyUrl?: string;
  readonly trustedSystemProxyToken?: typeof SKYDIVE_TRUSTED_SYSTEM_PROXY_TOKEN;
  readonly probeSidecarHealth?: boolean;
  readonly healthTimeoutMs?: number;
  readonly cloudProvider?: CloudRealtimeProviderId;
  readonly allowNativeFallback?: boolean;
}

function isUrlLoopback(rawUrl: string | undefined): boolean {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

async function probeLocalVoiceSidecar(
  sidecar: DiscoveredVoiceSidecar,
  timeoutMs = 350,
): Promise<boolean> {
  const headers: Record<string, string> = {};
  if (sidecar.apiKey) {
    headers.Authorization = `Bearer ${sidecar.apiKey}`;
  }
  try {
    const healthRes = await loopbackFetch(sidecar.healthUrl, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!healthRes.ok) {
      return false;
    }
    if (sidecar.hasExplicitStatusUrl) {
      const statusRes = await loopbackFetch(sidecar.statusUrl, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!statusRes.ok) {
        return false;
      }
      const body = (await statusRes.json().catch(() => undefined)) as
        | Record<string, unknown>
        | undefined;
      if (
        body &&
        (body.loaded === false ||
          body.ready === false ||
          body.running === false ||
          body.state === "stopped" ||
          body.state === "unloaded" ||
          body.state === "failed")
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves Skydive model and voice adapters across both pure-local Desktop mode
 * (read-only localmodels discovery) and remote-Server Desktop mode
 * (`safeStorage`-encrypted provider keys).
 */
export class SkydiveModelBridge {
  readonly #secretStore: SkydiveSecretStore;
  readonly #home: (() => string | undefined) | undefined;
  readonly #stateDir: (() => string | undefined) | undefined;
  readonly #codexHome: (() => string | undefined) | undefined;
  readonly #codexRuntime: () => SkydiveCodexRuntime;
  readonly #resolveSharedVoiceKeys:
    | (() => Promise<SkydiveSharedVoiceKeys>)
    | undefined;
  readonly #fetchImpl: typeof fetch;
  readonly #arch: string;
  readonly #platform: NodeJS.Platform;
  #cachedSharedVoiceKeys: SkydiveSharedVoiceKeys = {};
  #probedModelsCache = new Map<
    string,
    { readonly fetchedAt: number; readonly models: readonly string[] }
  >();

  constructor(options: SkydiveModelBridgeOptions) {
    this.#secretStore = options.secretStore;
    this.#home = options.home;
    this.#stateDir = options.stateDir;
    this.#codexHome = options.codexHome;
    this.#codexRuntime = options.codexRuntime ?? skydiveCodexRuntime;
    this.#resolveSharedVoiceKeys = options.resolveSharedVoiceKeys;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#arch = options.arch ?? process.arch;
    this.#platform = options.platform ?? process.platform;
  }

  discoverLocalState(): DiscoveredLocalModelsState {
    return discoverLocalModelsState(this.#home?.(), {
      stateDir: this.#stateDir?.(),
    });
  }

  async refreshSharedVoiceKeys(): Promise<SkydiveSharedVoiceKeys> {
    if (!this.#resolveSharedVoiceKeys) {
      return this.#cachedSharedVoiceKeys;
    }
    try {
      const next = await this.#resolveSharedVoiceKeys();
      this.#cachedSharedVoiceKeys = next;
      return next;
    } catch {
      return this.#cachedSharedVoiceKeys;
    }
  }

  hasEffectiveXaiKey(): boolean {
    return (
      this.#secretStore.hasSecret("xai") ||
      Boolean(this.#cachedSharedVoiceKeys.xaiApiKey)
    );
  }

  getReusedVoiceKeyProvider(): "xai" | "openai" | undefined {
    if (
      !this.#secretStore.hasSecret("xai") &&
      this.#cachedSharedVoiceKeys.xaiApiKey
    ) {
      return "xai";
    }
    if (
      !this.#secretStore.hasSecret("openai") &&
      this.#cachedSharedVoiceKeys.openaiApiKey
    ) {
      return "openai";
    }
    return undefined;
  }

  activeSharedSecretValues(): string[] {
    const discovered = this.discoverLocalState();
    const seen = new Set<string>();
    const out: string[] = [];
    const candidates: Array<string | undefined> = [
      this.#cachedSharedVoiceKeys.xaiApiKey,
      this.#cachedSharedVoiceKeys.openaiApiKey,
      this.#cachedSharedVoiceKeys.sonioxApiKey,
      discovered.byokEndpoint?.apiKey,
      discovered.localEndpoint?.apiKey,
      ...(discovered.byokEndpoints?.map((ep) => ep.apiKey) ?? []),
      ...(discovered.localEndpoints?.map((ep) => ep.apiKey) ?? []),
      ...SKYDIVE_SECRET_PROVIDERS.map((p) => this.#secretStore.getSecret(p)),
    ];
    for (const raw of candidates) {
      const trimmed = raw?.trim();
      if (trimmed && trimmed.length >= 4 && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
    return out;
  }

  /**
   * Non-blocking, TTL-cached `/models` probe against configured OpenAI-compatible
   * BYOK / local endpoints so Settings › Skydive lists all live server models.
   */
  async refreshModelCatalog(settings: SkydiveSettingsState): Promise<void> {
    const discovered = this.discoverLocalState();
    const targets: Array<{
      readonly baseUrl: string;
      readonly apiKey?: string;
    }> = [];
    const seenUrls = new Set<string>();
    const addTarget = (baseUrl: string | undefined, apiKey?: string): void => {
      const normalized = baseUrl?.trim().replace(/\/+$/, "");
      if (!normalized || seenUrls.has(normalized.toLowerCase())) return;
      seenUrls.add(normalized.toLowerCase());
      targets.push({ baseUrl: normalized, apiKey });
    };
    const explicitUrl =
      settings.provider === "openai-compatible" ? settings.baseUrl.trim() : "";
    if (explicitUrl) {
      const safe = validateByokHttpBaseUrl(explicitUrl);
      if (safe) {
        addTarget(safe, this.#secretStore.getSecret("openai-compatible"));
      }
    }
    if (
      discovered.byokEndpoint &&
      discovered.byokEndpoint.protocol !== "anthropic"
    ) {
      addTarget(
        discovered.byokEndpoint.baseUrl,
        discovered.byokEndpoint.apiKey,
      );
    }
    for (const ep of discovered.byokEndpoints ?? []) {
      if (ep.protocol !== "anthropic") {
        addTarget(ep.baseUrl, ep.apiKey);
      }
    }
    for (const ep of discovered.localEndpoints ?? []) {
      addTarget(ep.baseUrl, ep.apiKey);
    }
    const now = Date.now();
    await Promise.all(
      targets.slice(0, 4).map(async (target) => {
        const key = target.baseUrl.toLowerCase();
        const cached = this.#probedModelsCache.get(key);
        if (cached && now - cached.fetchedAt < MODEL_CATALOG_CACHE_TTL_MS) {
          return;
        }
        try {
          const modelsUrl = `${target.baseUrl}/models`;
          const headers: Record<string, string> = {};
          if (target.apiKey) {
            headers.Authorization = `Bearer ${target.apiKey}`;
          }
          const fetchFn = isUrlLoopback(modelsUrl)
            ? loopbackFetch
            : this.#fetchImpl;
          const res = await fetchFn(modelsUrl, {
            method: "GET",
            headers,
            signal: AbortSignal.timeout(MODEL_PROBE_TIMEOUT_MS),
          });
          if (!res.ok) {
            await res.body?.cancel().catch(() => undefined);
            return;
          }
          const parsed = openAiModelsResponseSchema.safeParse(
            await res.json().catch(() => undefined),
          );
          if (!parsed.success || !parsed.data.data) return;
          const ids: string[] = [];
          const seen = new Set<string>();
          for (const item of parsed.data.data) {
            const id = item.id.trim();
            if (!id || seen.has(id)) continue;
            seen.add(id);
            ids.push(id);
            if (ids.length >= MAX_PROBED_MODELS) break;
          }
          this.#probedModelsCache.set(key, { fetchedAt: now, models: ids });
        } catch {
          // Best-effort discovery; static BYOK/local entries remain available.
        }
      }),
    );
  }

  getProviderChoices(
    settings: SkydiveSettingsState,
  ): readonly SkydiveControlOption[] {
    const discovered = this.discoverLocalState();
    const codexDefault = discoverCodexConfigModel(this.#codexHome?.());
    const byokHost = (() => {
      const url =
        discovered.byokEndpoint?.baseUrl ?? discovered.localEndpoint?.baseUrl;
      if (!url) return undefined;
      try {
        return new URL(url).host;
      } catch {
        return undefined;
      }
    })();

    const choices: SkydiveControlOption[] = [
      {
        value: "openai-compatible",
        label: "Linger Local / BYOK",
        needsApiKey: false,
        caption: byokHost
          ? `Configured · ${byokHost}`
          : discovered.localModelIds && discovered.localModelIds.length > 0
            ? "Local models"
            : "Local & custom endpoints",
      },
      {
        value: "codex-cli",
        label: "Codex",
        needsApiKey: false,
        caption: codexDefault ? `Default · ${codexDefault}` : "Local Codex CLI",
      },
      {
        value: "openai",
        label: "OpenAI",
        needsApiKey: !this.#secretStore.hasSecret("openai"),
        caption: this.#secretStore.hasSecret("openai")
          ? "API key saved"
          : "API key required",
      },
      {
        value: "anthropic",
        label: "Anthropic",
        needsApiKey:
          !this.#secretStore.hasSecret("anthropic") &&
          discovered.byokEndpoint?.protocol !== "anthropic",
        caption: this.#secretStore.hasSecret("anthropic")
          ? "API key saved"
          : discovered.byokEndpoint?.protocol === "anthropic"
            ? "Reuses Linger BYOK"
            : "API key required",
      },
      {
        value: "gemini",
        label: "Google Gemini",
        needsApiKey: !this.#secretStore.hasSecret("gemini"),
        caption: this.#secretStore.hasSecret("gemini")
          ? "API key saved"
          : "API key required",
      },
    ];
    if (settings.provider === "fake") {
      choices.push({
        value: "fake",
        label: "Fake (Deterministic Scripted)",
        needsApiKey: false,
      });
    }
    return choices;
  }

  getModelChoicesForProvider(
    provider: SkydiveModelProvider,
    settings: SkydiveSettingsState,
    discovered: DiscoveredLocalModelsState = this.discoverLocalState(),
  ): readonly SkydiveControlOption[] {
    const out: SkydiveControlOption[] = [];
    const seen = new Set<string>();
    const groupLabel =
      provider === "openai-compatible"
        ? "Linger Local / BYOK"
        : provider === "codex-cli"
          ? "Codex"
          : provider === "openai"
            ? "OpenAI"
            : provider === "anthropic"
              ? "Anthropic"
              : provider === "gemini"
                ? "Google Gemini"
                : "Fake";
    const needsApiKey =
      provider === "openai"
        ? !this.#secretStore.hasSecret("openai")
        : provider === "anthropic"
          ? !this.#secretStore.hasSecret("anthropic") &&
            discovered.byokEndpoint?.protocol !== "anthropic"
          : provider === "gemini"
            ? !this.#secretStore.hasSecret("gemini")
            : false;

    const add = (value: string | undefined, caption?: string): void => {
      const trimmed = value?.trim();
      if (!trimmed || trimmed === "fake-v1" || seen.has(trimmed)) return;
      seen.add(trimmed);
      out.push({
        value: trimmed,
        label: trimmed,
        group: groupLabel,
        provider,
        needsApiKey,
        ...(caption ? { caption } : {}),
      });
    };

    if (provider === "openai-compatible") {
      if (discovered.byokEndpoint?.model) {
        add(
          discovered.byokEndpoint.model,
          discovered.byokEndpoint.providerLabel ?? "Linger BYOK",
        );
      }
      for (const ep of discovered.byokEndpoints ?? []) {
        if (!ep.model) continue;
        let hostCaption = ep.providerLabel;
        if (!hostCaption) {
          try {
            hostCaption = new URL(ep.baseUrl).host;
          } catch {
            hostCaption = "BYOK";
          }
        }
        add(ep.model, hostCaption);
      }
      const probedBaseUrls = new Set<string>();
      if (
        settings.provider === "openai-compatible" &&
        settings.baseUrl.trim()
      ) {
        probedBaseUrls.add(
          settings.baseUrl.trim().replace(/\/+$/, "").toLowerCase(),
        );
      }
      if (discovered.byokEndpoint) {
        probedBaseUrls.add(discovered.byokEndpoint.baseUrl.toLowerCase());
      }
      for (const ep of discovered.byokEndpoints ?? []) {
        probedBaseUrls.add(ep.baseUrl.toLowerCase());
      }
      for (const ep of discovered.localEndpoints ?? []) {
        probedBaseUrls.add(ep.baseUrl.toLowerCase());
      }
      for (const urlKey of probedBaseUrls) {
        const cached = this.#probedModelsCache.get(urlKey);
        if (!cached) continue;
        for (const id of cached.models) {
          add(id, "Server catalog");
        }
      }
      const localStateById = new Map(
        (discovered.localModelIds ?? []).map((item) => [item.id, item.state]),
      );
      for (const ep of discovered.localEndpoints ?? []) {
        const st = localStateById.get(ep.modelId);
        add(ep.modelId, st === "loaded" ? "Local · Loaded" : "Local");
      }
      for (const item of discovered.localModelIds ?? []) {
        add(item.id, item.state === "loaded" ? "Local · Loaded" : "Local");
      }
    } else if (provider === "codex-cli") {
      const codexDefault = discoverCodexConfigModel(this.#codexHome?.());
      if (codexDefault) {
        add(codexDefault, "Codex default");
      }
      for (const option of CURATED_PROVIDER_MODELS["codex-cli"]) {
        add(option.value, option.caption);
      }
    } else if (provider === "fake") {
      return CURATED_PROVIDER_MODELS.fake.map((option) => ({
        ...option,
        group: groupLabel,
        provider: "fake",
        needsApiKey: false,
      }));
    } else {
      for (const option of CURATED_PROVIDER_MODELS[provider]) {
        add(option.value, option.caption);
      }
    }

    if (
      settings.provider === provider &&
      settings.modelName.trim() &&
      settings.modelName !== "fake-v1" &&
      !seen.has(settings.modelName.trim())
    ) {
      add(settings.modelName.trim(), "Custom");
    }
    return out;
  }

  getModelChoices(
    settings: SkydiveSettingsState,
  ): readonly SkydiveControlOption[] {
    if (settings.provider === "fake") {
      return this.getModelChoicesForProvider("fake", settings);
    }
    const discovered = this.discoverLocalState();
    const providerOrder: readonly SkydiveModelProvider[] = [
      "openai-compatible",
      "codex-cli",
      "openai",
      "anthropic",
      "gemini",
    ];
    return providerOrder.flatMap((provider) =>
      this.getModelChoicesForProvider(provider, settings, discovered),
    );
  }

  getDefaultModelForProvider(
    provider: SkydiveModelProvider,
  ): string | undefined {
    const probeSettings = createSkydiveSettingsState({
      provider,
      modelName: "",
      baseUrl: "",
    });
    return this.getModelChoicesForProvider(provider, probeSettings)[0]?.value;
  }

  /**
   * Returns a sanitized, secret-free display label (model name or host) when
   * Skydive's active planner resolves through Linger's BYOK configuration.
   */
  getReusedByokSummary(settings: SkydiveSettingsState): string | undefined {
    const discovered = this.discoverLocalState();
    const byok = discovered.byokEndpoint;
    if (!byok) return undefined;
    const explicitUrl = settings.baseUrl.trim();
    const formatLabel = (): string => {
      const modelLabel = byok.model?.trim();
      if (modelLabel) return modelLabel;
      try {
        return new URL(byok.baseUrl).host;
      } catch {
        return "Linger BYOK";
      }
    };
    if (settings.provider === "openai-compatible") {
      if (explicitUrl.length > 0) {
        return urlsMatchNormalized(explicitUrl, byok.baseUrl)
          ? formatLabel()
          : undefined;
      }
      if (discovered.activeMode === "byok" || !discovered.localEndpoint) {
        return formatLabel();
      }
      return undefined;
    }
    if (
      settings.provider === "anthropic" &&
      byok.protocol === "anthropic" &&
      !this.#secretStore.hasSecret("anthropic") &&
      (!explicitUrl || urlsMatchNormalized(explicitUrl, byok.baseUrl))
    ) {
      return formatLabel();
    }
    return undefined;
  }

  setSecret(provider: SkydiveSecretProvider, apiKey: string): void {
    this.#secretStore.setSecret(provider, apiKey);
  }

  resolveAdapterConfig(settings: SkydiveSettingsState): ModelAdapterConfig {
    const model =
      settings.modelName === "fake-v1" || !settings.modelName.trim()
        ? undefined
        : settings.modelName.trim();

    switch (settings.provider) {
      case "fake":
        return {
          provider: "fake",
          model: settings.modelName,
          supportsVision: settings.supportsVision,
        };

      case "openai":
        return {
          provider: "openai",
          model,
          apiKey: this.#secretStore.getSecret("openai"),
          baseUrl: settings.baseUrl || undefined,
          supportsVision: settings.supportsVision,
        };

      case "anthropic": {
        const storedKey = this.#secretStore.getSecret("anthropic");
        const explicitUrl = settings.baseUrl.trim();
        if (!storedKey) {
          const byok = this.discoverLocalState().byokEndpoint;
          if (
            byok?.protocol === "anthropic" &&
            (!explicitUrl || urlsMatchNormalized(explicitUrl, byok.baseUrl))
          ) {
            return {
              provider: "anthropic",
              model: model ?? byok.model,
              apiKey: byok.apiKey,
              baseUrl: explicitUrl || byok.baseUrl,
              supportsVision: byok.supportsVision ?? true,
            };
          }
        }
        return {
          provider: "anthropic",
          model,
          apiKey: storedKey,
          baseUrl: explicitUrl || undefined,
          supportsVision: settings.supportsVision,
        };
      }

      case "gemini":
        return {
          provider: "gemini",
          model,
          apiKey: this.#secretStore.getSecret("gemini"),
          baseUrl: settings.baseUrl || undefined,
          supportsVision: settings.supportsVision,
        };

      case "openai-compatible": {
        const storedKey = this.#secretStore.getSecret("openai-compatible");
        const explicitUrl = settings.baseUrl.trim();
        const discovered = this.discoverLocalState();
        if (explicitUrl.length > 0) {
          const matchedByok =
            discovered.byokEndpoint &&
            urlsMatchNormalized(explicitUrl, discovered.byokEndpoint.baseUrl)
              ? discovered.byokEndpoint
              : undefined;
          const xaiFallbackKey =
            !storedKey && !matchedByok?.apiKey && isXaiHostUrl(explicitUrl)
              ? (this.#secretStore.getSecret("xai") ??
                this.#cachedSharedVoiceKeys.xaiApiKey)
              : undefined;
          return {
            provider: "openai-compatible",
            model: model ?? matchedByok?.model,
            baseUrl: explicitUrl,
            apiKey: storedKey ?? matchedByok?.apiKey ?? xaiFallbackKey,
            supportsVision:
              matchedByok !== undefined
                ? (matchedByok.supportsVision ?? true)
                : settings.supportsVision,
            ...(matchedByok
              ? thinkingControlAdapterOptions(
                  matchedByok.thinkingControl,
                  matchedByok.supportedEfforts,
                )
              : {}),
          };
        }
        const selectLocal = (
          ep: DiscoveredLocalEndpoint | undefined = discovered.localEndpoint,
        ): ModelAdapterConfig | undefined => {
          if (!ep) return undefined;
          // Never attach BYOK `storedKey` to discovered local endpoints (`P0-04`).
          return {
            provider: "openai-compatible",
            model: model ?? ep.modelId,
            baseUrl: ep.baseUrl,
            apiKey: ep.apiKey,
            supportsVision: ep.supportsVision,
            ...thinkingControlAdapterOptions(ep.thinkingControl),
          };
        };
        const selectByok = (
          byok: DiscoveredByokEndpoint | undefined = discovered.byokEndpoint,
        ): ModelAdapterConfig | undefined => {
          if (!byok) return undefined;
          const supportsVision = byok.supportsVision ?? true;
          if (byok.protocol === "anthropic") {
            return {
              provider: "anthropic",
              model: model ?? byok.model,
              baseUrl: byok.baseUrl,
              apiKey: storedKey ?? byok.apiKey,
              supportsVision,
            };
          }
          return {
            provider: "openai-compatible",
            model: model ?? byok.model,
            baseUrl: byok.baseUrl,
            apiKey: storedKey ?? byok.apiKey,
            supportsVision,
            ...thinkingControlAdapterOptions(
              byok.thinkingControl,
              byok.supportedEfforts,
            ),
          };
        };
        if (model) {
          const matchedLocal = discovered.localEndpoints?.find(
            (ep) => ep.modelId === model,
          );
          if (matchedLocal) {
            return selectLocal(matchedLocal)!;
          }
          const matchedByok = discovered.byokEndpoints?.find(
            (ep) => ep.model === model,
          );
          if (matchedByok) {
            return selectByok(matchedByok)!;
          }
        }
        const endpointConfig =
          discovered.activeMode === "byok"
            ? (selectByok() ?? selectLocal())
            : (selectLocal() ?? selectByok());
        if (endpointConfig) {
          return endpointConfig;
        }
        return {
          provider: "openai-compatible",
          model,
          baseUrl: undefined,
          apiKey: storedKey,
          supportsVision: settings.supportsVision,
        };
      }

      case "codex-cli":
        return {
          provider: "codex-cli",
          ...this.#codexRuntime(),
          model,
          supportsVision: settings.supportsVision,
        };
    }
  }

  isPlannerEndpointRemote(settings: SkydiveSettingsState): boolean {
    switch (settings.provider) {
      case "fake":
        return false;
      case "anthropic":
      case "gemini":
      case "codex-cli":
        return true;
      case "openai":
        return (
          !settings.baseUrl.trim() || !isUrlLoopback(settings.baseUrl.trim())
        );
      case "openai-compatible": {
        const cfg = this.resolveAdapterConfig(settings);
        return Boolean(cfg.baseUrl && !isUrlLoopback(cfg.baseUrl));
      }
    }
  }

  resolveVoiceConfig(
    settings: SkydiveSettingsState,
    options?: ResolveVoiceConfigOptions,
  ): SkydiveVoiceRuntimeConfig {
    // Explicit `"off"` has top priority and never falls back to legacy `voiceSttEnabled` (`R2-P0-05`).
    if (settings.voiceMode === "off") {
      return { voiceMode: "off", handsFree: false };
    }
    const effectiveMode = settings.voiceMode;

    const discovered = this.discoverLocalState();
    const useIntelOrNativeFallback =
      this.#platform === "darwin" &&
      (this.#arch === "x64" || options?.allowNativeFallback === true);
    const makeLocalStt = (sidecar: DiscoveredVoiceSidecar) =>
      new OpenAiCompatibleSttAdapter({
        baseUrl: sidecar.baseUrl,
        apiKey: sidecar.apiKey,
        ...(sidecar.model ? { model: sidecar.model } : {}),
        preferredSampleRate: SKYDIVE_LOCAL_ASR_SAMPLE_RATE,
        loopbackOnly: true,
      });
    const makeLocalTts = (sidecar: DiscoveredVoiceSidecar) =>
      new OpenAiCompatibleTtsAdapter({
        baseUrl: sidecar.baseUrl,
        apiKey: sidecar.apiKey,
        ...(sidecar.model ? { model: sidecar.model } : {}),
        ...(sidecar.voice ? { voice: sidecar.voice } : {}),
        defaultSampleRate: SKYDIVE_LOCAL_TTS_SAMPLE_RATE,
        loopbackOnly: true,
      });

    if (effectiveMode === "local-live") {
      // Fail-closed local-only mode (`A07`): NEVER fall back to cloud STT/TTS or xAI keys.
      // On Intel Mac (`darwin-x64`, `arch === "x64"`), Apple Silicon MLX sidecars are not
      // shipped, so gracefully resolve to Track 3 (`fallbackTrack: "native"`) on-device
      // macOS `SFSpeechRecognizer` + `AVSpeechSynthesizer` with zero error [D3-06].
      if (!discovered.speechSidecar) {
        if (useIntelOrNativeFallback) {
          return {
            voiceMode: "local-live",
            handsFree: true,
            fallbackTrack: "native",
          };
        }
        return {
          voiceMode: "local-live",
          handsFree: true,
          configError: "local_voice_sidecar_unavailable",
        };
      }
      return {
        voiceMode: "local-live",
        handsFree: true,
        sttAdapter: makeLocalStt(discovered.speechSidecar),
        ...(discovered.ttsSidecar
          ? { ttsAdapter: makeLocalTts(discovered.ttsSidecar) }
          : {}),
      };
    }

    if (effectiveMode === "xai-live") {
      let validatedProxyUrl: string | undefined;
      try {
        validatedProxyUrl = validateVoiceProxyUrl(options?.proxyUrl, {
          trustedSystemProxyToken: options?.trustedSystemProxyToken,
        });
      } catch {
        return {
          voiceMode: "xai-live",
          handsFree: true,
          configError: "realtime_invalid_proxy_url",
        };
      }
      if (options?.cloudProvider === "openai") {
        const openaiLiveKey =
          this.#cachedSharedVoiceKeys.openaiApiKey ||
          this.#secretStore.getSecret("openai");
        if (!openaiLiveKey) {
          return {
            voiceMode: "xai-live",
            handsFree: true,
            configError: "openai_missing_api_key",
          };
        }
        return {
          voiceMode: "xai-live",
          handsFree: true,
          realtimeConfig: {
            provider: "openai",
            model: "gpt-live-1.1",
            apiKey: openaiLiveKey,
            ...(settings.systemPrompt.trim()
              ? { instructions: settings.systemPrompt.trim() }
              : {}),
            ...(validatedProxyUrl
              ? {
                  proxyUrl: validatedProxyUrl,
                  ...(options?.trustedSystemProxyToken
                    ? {
                        trustedSystemProxyToken:
                          options.trustedSystemProxyToken,
                      }
                    : {}),
                }
              : {}),
          },
        };
      }
      const xaiKey =
        this.#secretStore.getSecret("xai") ||
        this.#cachedSharedVoiceKeys.xaiApiKey;
      if (!xaiKey) {
        if (this.#cachedSharedVoiceKeys.openaiApiKey) {
          return {
            voiceMode: "xai-live",
            handsFree: true,
            realtimeConfig: {
              provider: "openai",
              model: "gpt-live-1.1",
              apiKey: this.#cachedSharedVoiceKeys.openaiApiKey,
              ...(settings.systemPrompt.trim()
                ? { instructions: settings.systemPrompt.trim() }
                : {}),
              ...(validatedProxyUrl
                ? {
                    proxyUrl: validatedProxyUrl,
                    ...(options?.trustedSystemProxyToken
                      ? {
                          trustedSystemProxyToken:
                            options.trustedSystemProxyToken,
                        }
                      : {}),
                  }
                : {}),
            },
          };
        }
        return {
          voiceMode: "xai-live",
          handsFree: true,
          configError: "xai_missing_api_key",
        };
      }
      return {
        voiceMode: "xai-live",
        handsFree: true,
        xaiConfig: {
          apiKey: xaiKey,
          voice: settings.xaiVoice,
          ...(settings.systemPrompt.trim()
            ? { instructions: settings.systemPrompt.trim() }
            : {}),
          ...(validatedProxyUrl
            ? {
                proxyUrl: validatedProxyUrl,
                ...(options?.trustedSystemProxyToken
                  ? {
                      trustedSystemProxyToken: options.trustedSystemProxyToken,
                    }
                  : {}),
              }
            : {}),
        },
      };
    }

    // `push-to-talk`: prefer local Speech sidecar (`loopbackOnly: true`) when available,
    // otherwise use OpenAI STT if configured, or macOS native fallback on Intel `darwin-x64`.
    if (discovered.speechSidecar) {
      return {
        voiceMode: "push-to-talk",
        handsFree: false,
        sttAdapter: makeLocalStt(discovered.speechSidecar),
        ...(discovered.ttsSidecar
          ? { ttsAdapter: makeLocalTts(discovered.ttsSidecar) }
          : {}),
      };
    }
    const openaiKey =
      this.#secretStore.getSecret("openai") ||
      this.#cachedSharedVoiceKeys.openaiApiKey;
    if (openaiKey) {
      return {
        voiceMode: "push-to-talk",
        handsFree: false,
        sttAdapter: new OpenAiCompatibleSttAdapter({
          apiKey: openaiKey,
          baseUrl:
            settings.provider === "openai" && settings.baseUrl.trim()
              ? settings.baseUrl.trim()
              : undefined,
          preferredSampleRate: 24_000,
        }),
        ...(discovered.ttsSidecar
          ? { ttsAdapter: makeLocalTts(discovered.ttsSidecar) }
          : {}),
      };
    }
    if (useIntelOrNativeFallback) {
      return {
        voiceMode: "push-to-talk",
        handsFree: false,
        fallbackTrack: "native",
      };
    }
    return {
      voiceMode: "push-to-talk",
      handsFree: false,
      configError: "ptt_stt_unconfigured",
    };
  }

  async resolveVoiceConfigAsync(
    settings: SkydiveSettingsState,
    options?: ResolveVoiceConfigOptions,
  ): Promise<SkydiveVoiceRuntimeConfig> {
    if (settings.voiceMode === "off") {
      return { voiceMode: "off", handsFree: false };
    }
    if (
      settings.voiceMode === "xai-live" ||
      settings.voiceMode === "push-to-talk"
    ) {
      await this.refreshSharedVoiceKeys();
    }
    if (options?.probeSidecarHealth === false) {
      return this.resolveVoiceConfig(settings, options);
    }
    if (settings.voiceMode === "xai-live") {
      return this.resolveVoiceConfig(settings, options);
    }

    const discovered = this.discoverLocalState();
    const useIntelOrNativeFallback =
      this.#platform === "darwin" &&
      (this.#arch === "x64" || options?.allowNativeFallback === true);
    const timeoutMs = options?.healthTimeoutMs ?? 350;
    const [speechAlive, ttsAlive] = await Promise.all([
      discovered.speechSidecar
        ? probeLocalVoiceSidecar(discovered.speechSidecar, timeoutMs)
        : Promise.resolve(false),
      discovered.ttsSidecar
        ? probeLocalVoiceSidecar(discovered.ttsSidecar, timeoutMs)
        : Promise.resolve(false),
    ]);

    const liveSpeech =
      speechAlive && discovered.speechSidecar
        ? discovered.speechSidecar
        : undefined;
    const liveTts =
      ttsAlive && discovered.ttsSidecar ? discovered.ttsSidecar : undefined;

    const makeLocalStt = (sidecar: DiscoveredVoiceSidecar) =>
      new OpenAiCompatibleSttAdapter({
        baseUrl: sidecar.baseUrl,
        apiKey: sidecar.apiKey,
        ...(sidecar.model ? { model: sidecar.model } : {}),
        preferredSampleRate: SKYDIVE_LOCAL_ASR_SAMPLE_RATE,
        loopbackOnly: true,
      });
    const makeLocalTts = (sidecar: DiscoveredVoiceSidecar) =>
      new OpenAiCompatibleTtsAdapter({
        baseUrl: sidecar.baseUrl,
        apiKey: sidecar.apiKey,
        ...(sidecar.model ? { model: sidecar.model } : {}),
        ...(sidecar.voice ? { voice: sidecar.voice } : {}),
        defaultSampleRate: SKYDIVE_LOCAL_TTS_SAMPLE_RATE,
        loopbackOnly: true,
      });

    if (settings.voiceMode === "local-live") {
      if (!liveSpeech) {
        if (useIntelOrNativeFallback) {
          return {
            voiceMode: "local-live",
            handsFree: true,
            fallbackTrack: "native",
          };
        }
        return {
          voiceMode: "local-live",
          handsFree: true,
          configError: "local_voice_sidecar_unavailable",
        };
      }
      return {
        voiceMode: "local-live",
        handsFree: true,
        sttAdapter: makeLocalStt(liveSpeech),
        ...(liveTts ? { ttsAdapter: makeLocalTts(liveTts) } : {}),
      };
    }

    // `push-to-talk`
    if (liveSpeech) {
      return {
        voiceMode: "push-to-talk",
        handsFree: false,
        sttAdapter: makeLocalStt(liveSpeech),
        ...(liveTts ? { ttsAdapter: makeLocalTts(liveTts) } : {}),
      };
    }
    const openaiKey =
      this.#secretStore.getSecret("openai") ||
      this.#cachedSharedVoiceKeys.openaiApiKey;
    if (openaiKey) {
      return {
        voiceMode: "push-to-talk",
        handsFree: false,
        sttAdapter: new OpenAiCompatibleSttAdapter({
          apiKey: openaiKey,
          baseUrl:
            settings.provider === "openai" && settings.baseUrl.trim()
              ? settings.baseUrl.trim()
              : undefined,
          preferredSampleRate: 24_000,
        }),
        ...(liveTts ? { ttsAdapter: makeLocalTts(liveTts) } : {}),
      };
    }
    if (useIntelOrNativeFallback) {
      return {
        voiceMode: "push-to-talk",
        handsFree: false,
        fallbackTrack: "native",
      };
    }
    return {
      voiceMode: "push-to-talk",
      handsFree: false,
      configError: "ptt_stt_unconfigured",
    };
  }

  createAdapter(settings: SkydiveSettingsState): ModelAdapter {
    const config = this.resolveAdapterConfig(settings);
    try {
      return createModelAdapter(config);
    } catch (error) {
      if (
        error instanceof SkydiveModelError &&
        error.code === "MODEL_CONFIG_ERROR"
      ) {
        return new UnconfiguredModelAdapter(
          config.provider,
          config.model ?? settings.modelName,
          config.supportsVision ?? settings.supportsVision,
          error.message,
        );
      }
      throw error;
    }
  }
}

export interface ResolveLingerByokOptions {
  readonly home?: string;
  readonly stateDir?: string;
  readonly settings?: Partial<SkydiveSettingsState>;
}

/**
 * Pure Node.js read-only helper resolving Skydive's model adapter config
 * directly from Linger's persisted BYOK state (`byok.json` / `model-source.json`)
 * without requiring Electron `safeStorage`. Returns `undefined` when no valid
 * Linger BYOK endpoint is configured.
 */
export function resolveLingerByokAdapterConfig(
  options: ResolveLingerByokOptions = {},
): ModelAdapterConfig | undefined {
  const discovered = discoverLocalModelsState(options.home, {
    stateDir: options.stateDir,
  });
  if (!discovered.byokEndpoint) {
    return undefined;
  }
  const inertCipher: SafeStorageCipher = {
    isEncryptionAvailable: () => false,
    encryptString: () => {
      throw new Error("Read-only BYOK bridge cannot encrypt secrets");
    },
    decryptString: () => {
      throw new Error("Read-only BYOK bridge cannot decrypt secrets");
    },
  };
  const secretStore = new SkydiveSecretStore(
    path.join(options.stateDir ?? options.home ?? ".", "__unused__.enc"),
    inertCipher,
  );
  const bridge = new SkydiveModelBridge({
    secretStore,
    home: () => options.home,
    stateDir: () => options.stateDir,
  });
  const settings = createSkydiveSettingsState({
    provider: "openai-compatible",
    modelName: "fake-v1",
    baseUrl: "",
    supportsVision: true,
    ...options.settings,
  });
  const config = bridge.resolveAdapterConfig(settings);
  return config.baseUrl ? config : undefined;
}
