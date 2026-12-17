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
import path from "node:path";

import {
  OpenAiCompatibleSttAdapter,
  OpenAiCompatibleTtsAdapter,
  SkydiveModelError,
  assertVisionSupport,
  createModelAdapter,
  isLoopbackHostname,
  loopbackFetch,
  normalizeLoopbackApiV1BaseUrl,
  parseLoopbackHttpUrl,
  type ModelAdapter,
  type ModelAdapterConfig,
  type PlannerTurnInput,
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

const byokStateSchema = z.object({
  base_url: z.string().url().optional(),
  path: z.string().optional(),
  api_key: z.string().optional(),
  model: z.string().optional(),
  model_id: z.string().optional(),
  supports_vision: z.boolean().optional(),
  vision: z.boolean().optional(),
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

export interface DiscoveredLocalEndpoint {
  readonly modelId: string;
  readonly baseUrl: string;
  readonly supportsVision: boolean;
  readonly apiKey?: string;
}

export interface DiscoveredByokEndpoint {
  readonly baseUrl: string;
  readonly model?: string;
  readonly apiKey?: string;
  readonly supportsVision: boolean;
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
  readonly byokEndpoint?: DiscoveredByokEndpoint;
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

/**
 * Read-only fail-closed discovery of Linger's localmodels state files under
 * `<home>/runtime/localmodels/state/`. Returns empty defaults in remote-Server
 * Desktop mode or when files are absent or invalid.
 */
export function discoverLocalModelsState(
  home: string | undefined,
): DiscoveredLocalModelsState {
  if (!home) return {};
  const localmodelsRoot = path.join(home, "runtime", "localmodels");
  const stateDir = path.join(localmodelsRoot, "state");

  let activeMode: string | undefined;
  let activeModel: string | undefined;
  const rawModelSource = readPrivateRegularFile(
    path.join(stateDir, "model-source.json"),
    MAX_STATE_FILE_BYTES,
  );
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
          const loaded =
            list.find((m) => m.state === "loaded" && m.base_url) ??
            list.find((m) => Boolean(m.base_url));
          if (loaded?.base_url) {
            try {
              const safeBaseUrl = normalizeLoopbackApiV1BaseUrl(
                loaded.base_url,
              );
              const localKey = loaded.api_key_file?.trim()
                ? readContainedRegularFile(
                    path.resolve(stateDir, loaded.api_key_file.trim()),
                    localmodelsRoot,
                    MAX_SIDECAR_KEY_BYTES,
                    { requireOwnerOnlyMode: true },
                  )?.trim()
                : undefined;
              localEndpoint = {
                modelId: loaded.id,
                baseUrl: safeBaseUrl,
                supportsVision: Boolean(
                  loaded.supports_vision ??
                  loaded.vision ??
                  loaded.pi_spec?.vision,
                ),
                ...(localKey ? { apiKey: localKey } : {}),
              };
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
  const rawByok = readPrivateRegularFile(
    path.join(stateDir, "byok.json"),
    MAX_STATE_FILE_BYTES,
  );
  if (rawByok) {
    try {
      const parsed = byokStateSchema.safeParse(JSON.parse(rawByok));
      if (parsed.success && parsed.data.base_url) {
        byokEndpoint = {
          baseUrl: joinBaseUrlAndPath(parsed.data.base_url, parsed.data.path),
          model: parsed.data.model ?? parsed.data.model_id,
          apiKey: parsed.data.api_key?.trim() || undefined,
          supportsVision: Boolean(
            parsed.data.supports_vision ?? parsed.data.vision,
          ),
        };
      }
    } catch {
      // Fail closed on malformed JSON.
    }
  }

  return {
    ...(activeMode ? { activeMode } : {}),
    ...(activeModel ? { activeModel } : {}),
    ...(localEndpoint ? { localEndpoint } : {}),
    ...(byokEndpoint ? { byokEndpoint } : {}),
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

export interface SkydiveModelBridgeOptions {
  readonly secretStore: SkydiveSecretStore;
  readonly home?: () => string | undefined;
  readonly codexRuntime?: () => SkydiveCodexRuntime;
}

export interface ResolveVoiceConfigOptions {
  readonly proxyUrl?: string;
  readonly probeSidecarHealth?: boolean;
  readonly healthTimeoutMs?: number;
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
  readonly #codexRuntime: () => SkydiveCodexRuntime;

  constructor(options: SkydiveModelBridgeOptions) {
    this.#secretStore = options.secretStore;
    this.#home = options.home;
    this.#codexRuntime = options.codexRuntime ?? skydiveCodexRuntime;
  }

  discoverLocalState(): DiscoveredLocalModelsState {
    return discoverLocalModelsState(this.#home?.());
  }

  setSecret(provider: SkydiveSecretProvider, apiKey: string): void {
    this.#secretStore.setSecret(provider, apiKey);
  }

  resolveAdapterConfig(settings: SkydiveSettingsState): ModelAdapterConfig {
    const model =
      settings.modelName === "fake-v1" ? undefined : settings.modelName;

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

      case "anthropic":
        return {
          provider: "anthropic",
          model,
          apiKey: this.#secretStore.getSecret("anthropic"),
          baseUrl: settings.baseUrl || undefined,
          supportsVision: settings.supportsVision,
        };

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
        if (explicitUrl.length > 0) {
          return {
            provider: "openai-compatible",
            model,
            baseUrl: explicitUrl,
            apiKey: storedKey,
            supportsVision: settings.supportsVision,
          };
        }
        const discovered = this.discoverLocalState();
        const selectLocal = (): ModelAdapterConfig | undefined => {
          if (!discovered.localEndpoint) return undefined;
          // Never attach BYOK `storedKey` to discovered local endpoints (`P0-04`).
          return {
            provider: "openai-compatible",
            model: model ?? discovered.localEndpoint.modelId,
            baseUrl: discovered.localEndpoint.baseUrl,
            apiKey: discovered.localEndpoint.apiKey,
            supportsVision: discovered.localEndpoint.supportsVision,
          };
        };
        const selectByok = (): ModelAdapterConfig | undefined => {
          if (!discovered.byokEndpoint) return undefined;
          return {
            provider: "openai-compatible",
            model: model ?? discovered.byokEndpoint.model,
            baseUrl: discovered.byokEndpoint.baseUrl,
            apiKey: storedKey ?? discovered.byokEndpoint.apiKey,
            supportsVision: discovered.byokEndpoint.supportsVision,
          };
        };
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
    const makeLocalStt = (sidecar: DiscoveredVoiceSidecar) =>
      new OpenAiCompatibleSttAdapter({
        baseUrl: sidecar.baseUrl,
        apiKey: sidecar.apiKey,
        model: sidecar.model ?? "whisper-1",
        preferredSampleRate: 16_000,
        loopbackOnly: true,
      });
    const makeLocalTts = (sidecar: DiscoveredVoiceSidecar) =>
      new OpenAiCompatibleTtsAdapter({
        baseUrl: sidecar.baseUrl,
        apiKey: sidecar.apiKey,
        model: sidecar.model ?? "tts-1",
        voice: sidecar.voice ?? "alloy",
        defaultSampleRate: 24_000,
        loopbackOnly: true,
      });

    if (effectiveMode === "local-live") {
      // Fail-closed local-only mode (`A07`): NEVER fall back to cloud STT/TTS or xAI keys.
      if (!discovered.speechSidecar) {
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
      const xaiKey = this.#secretStore.getSecret("xai");
      if (!xaiKey) {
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
          ...(options?.proxyUrl ? { proxyUrl: options.proxyUrl } : {}),
        },
      };
    }

    // `push-to-talk`: prefer local Speech sidecar (`loopbackOnly: true`) when available,
    // otherwise use OpenAI STT if configured.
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
    const openaiKey = this.#secretStore.getSecret("openai");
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
    if (options?.probeSidecarHealth === false) {
      return this.resolveVoiceConfig(settings, options);
    }
    if (settings.voiceMode === "xai-live") {
      return this.resolveVoiceConfig(settings, options);
    }

    const discovered = this.discoverLocalState();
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
        model: sidecar.model ?? "whisper-1",
        preferredSampleRate: 16_000,
        loopbackOnly: true,
      });
    const makeLocalTts = (sidecar: DiscoveredVoiceSidecar) =>
      new OpenAiCompatibleTtsAdapter({
        baseUrl: sidecar.baseUrl,
        apiKey: sidecar.apiKey,
        model: sidecar.model ?? "tts-1",
        voice: sidecar.voice ?? "alloy",
        defaultSampleRate: 24_000,
        loopbackOnly: true,
      });

    if (settings.voiceMode === "local-live") {
      if (!liveSpeech) {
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
    const openaiKey = this.#secretStore.getSecret("openai");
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
