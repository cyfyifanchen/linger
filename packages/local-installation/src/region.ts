import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { orderByRegion, sourceRegion, type Region } from "@linger/service-kit";
import {
  downloadVerified,
  type DownloadDiagnosticEvent,
  type DownloadTiming,
} from "./download.js";
import { npmMirrorRegistry, probeNpmRegistries } from "./npm-registry.js";
import { atomicPrivate, privateDirectory } from "./private-files.js";

export type { Region };

export type RegionResolutionMethod =
  | "env"
  | "user"
  | "cache"
  | "probe"
  | "default"
  | "fallback";

export type RegionRecordMethod = "env" | "user" | "probe" | "fallback";

export interface RegionProbeRate {
  registry: string;
  host: string;
  bytes: number;
  elapsedMs: number;
  bytesPerSecond: number;
}

export interface RegionResolutionInfo {
  region: Region;
  method: RegionResolutionMethod;
  ms: number;
  probes?: RegionProbeRate[];
}

export interface RegionResolvedEvent extends RegionResolutionInfo {
  kind: "region_resolved";
}

export interface RegionFallbackEvent {
  kind: "region_fallback";
  fromRegion: Region;
  toRegion: Region;
  host: string;
}

export type RegionDownloadEvent =
  | RegionResolvedEvent
  | DownloadDiagnosticEvent
  | RegionFallbackEvent;

/** Concise single-line summary of how the download region was chosen. */
export function formatRegionResolution(info: RegionResolutionInfo): string {
  const detail = info.probes?.length
    ? `; ${info.probes
        .map((probe) =>
          probe.bytes < 0
            ? `${probe.host} refused`
            : `${probe.host} ${Math.round(probe.bytesPerSecond / 1024)} KB/s`,
        )
        .join(", ")}`
    : "";
  return `Download region: ${info.region} (${info.method}, ${info.ms}ms${detail}).`;
}

/** Concise hostname-only log line for a region or mirror download event. */
export function formatRegionDownloadEvent(event: RegionDownloadEvent): string {
  if (event.kind === "region_resolved") return formatRegionResolution(event);
  if (event.kind === "slow_switch")
    return `Download slow on ${event.fromHost} (${Math.round(event.bytesPerSecond / 1024)} KB/s); switching to ${event.toHost}.`;
  if (event.kind === "host_switch")
    return `Download failed on ${event.fromHost} (${event.reason}); switching to ${event.toHost}.`;
  return `Download region fallback: ${event.fromRegion} -> ${event.toRegion} (${event.host}).`;
}

// Private Linger installer download-region cache: see scripts/installs/README.md.
export const REGION_SCHEMA = "linger.installer-region/v1";
export const LEGACY_REGION_SCHEMA = "simplex.region/v1";
/** A probe stays usable for this long. */
export const PROBE_TTL_MS = 6 * 60 * 60_000;
/** A fallback is a transient miss, not a day-long lock. */
export const FALLBACK_TTL_MS = 60 * 60_000;
const NETWORK_SWITCH_REASONS = new Set([
  "no connection",
  "no response",
  "stalled",
  "interrupted",
  "HTTP 408",
  "HTTP 504",
]);
const ACCEPTED_REGION_SCHEMAS = new Set<string>([
  REGION_SCHEMA,
  LEGACY_REGION_SCHEMA,
]);

export interface RegionRecord {
  schema: typeof REGION_SCHEMA | typeof LEGACY_REGION_SCHEMA;
  region: Region;
  /** ISO 8601 UTC. */
  resolved_at: string;
  method: RegionRecordMethod;
}

/** Where a home keeps the Linger installer's private download region cache. */
export function regionFile(home: string): string {
  return path.join(path.resolve(home), "installer", "region.json");
}

/** Legacy shared region cache path checked only for an explicit user choice. */
export function legacyRuntimeRegionFile(home: string): string {
  return path.join(path.resolve(home), "runtime", "region.json");
}

/** SIMPLEX_REGION when it names a region; undefined for `auto` or unset. */
export function forcedRegion(
  environment: NodeJS.ProcessEnv = process.env,
): Region | undefined {
  const value = environment.SIMPLEX_REGION?.trim() || "auto";
  if (value === "auto") return undefined;
  if (value === "cn" || value === "global") return value;
  throw new Error("SIMPLEX_REGION must be auto, global or cn.");
}

type StoredRegionRecord = RegionRecord & Record<string, unknown>;

function isRegion(value: unknown): value is Region {
  return value === "cn" || value === "global";
}

function isRecordMethod(value: unknown): value is RegionRecordMethod {
  return (
    value === "env" ||
    value === "user" ||
    value === "probe" ||
    value === "fallback"
  );
}

async function readRecord(
  file: string,
): Promise<StoredRegionRecord | undefined> {
  const info = await lstat(file).catch(() => undefined);
  // A symlink must not choose the region or be written through.
  if (!info?.isFile()) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  // Unknown keys are tolerated on read for forward compatibility across versions.
  return typeof record.schema === "string" &&
    ACCEPTED_REGION_SCHEMAS.has(record.schema) &&
    isRegion(record.region) &&
    isRecordMethod(record.method) &&
    typeof record.resolved_at === "string"
    ? (record as StoredRegionRecord)
    : undefined;
}

async function readLegacyUserRecord(
  home: string,
): Promise<StoredRegionRecord | undefined> {
  const legacy = await readRecord(legacyRuntimeRegionFile(home));
  return legacy?.method === "user" ? legacy : undefined;
}

function fresh(record: RegionRecord, now: number): boolean {
  if (record.method === "user" || record.method === "env") return true;
  const limit = record.method === "fallback" ? FALLBACK_TTL_MS : PROBE_TTL_MS;
  const age = now - Date.parse(record.resolved_at);
  return age >= 0 && age < limit;
}

/**
 * Returns the cached download region saved in `<home>/installer/region.json`
 * (or a legacy `method: "user"` preference in `<home>/runtime/region.json`)
 * without performing any network probe. A user record does not expire. A
 * probe expires after 6 hours and a fallback after 1 hour. A method:env record
 * is ignored unless the process environment still forces that region.
 */
export async function readCachedRegion(
  home: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<Region | undefined> {
  const saved = await readRecord(regionFile(home));
  if (saved?.method === "user") return saved.region;
  const legacyUser = await readLegacyUserRecord(home);
  if (legacyUser) return legacyUser.region;
  // A leftover method:env record is not a preference. The live environment
  // is checked by forcedRegion; this read must not keep it after unset.
  return usableSaved(saved, Date.now(), environment)?.region;
}

function usableSaved(
  saved: StoredRegionRecord | undefined,
  now: number,
  environment: NodeJS.ProcessEnv = process.env,
): StoredRegionRecord | undefined {
  if (!saved || !fresh(saved, now)) return undefined;
  // env is re-read from the process environment; a leftover file must not
  // skip a probe after that variable is unset.
  if (saved.method === "env" && !forcedRegion(environment)) return undefined;
  return saved;
}

// The record only saves a later probe; a home that cannot hold it still
// downloads. A user preference is never replaced by a probe or fallback.
async function save(
  file: string,
  region: Region,
  method: RegionRecord["method"],
) {
  const existing = await readRecord(file);
  if (existing?.method === "user") return;
  const record: RegionRecord = {
    schema: REGION_SCHEMA,
    region,
    resolved_at: new Date().toISOString(),
    method,
  };
  try {
    await privateDirectory(path.dirname(file));
    await atomicPrivate(file, `${JSON.stringify(record)}\n`);
  } catch {
    // Best effort, as above.
  }
}

interface SettledResolution {
  info: RegionResolutionInfo;
  recordMethod: RegionRecordMethod | "default";
  resolvedAtMs: number;
}

// One resolution per home and process, so concurrent downloads share a probe.
interface Resolution {
  promise: Promise<RegionResolutionInfo>;
  settled?: SettledResolution;
  controller: AbortController | undefined;
  waiters: number;
}
const resolutions = new Map<string, Resolution>();

async function settlementUsable(
  home: string,
  file: string,
  settled: SettledResolution,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const saved = await readRecord(file);
  if (saved?.method === "user") {
    return (
      saved.region === settled.info.region && settled.recordMethod === "user"
    );
  }
  const legacyUser = await readLegacyUserRecord(home);
  if (legacyUser) {
    return (
      legacyUser.region === settled.info.region &&
      settled.recordMethod === "user"
    );
  }
  if (saved) {
    if (!usableSaved(saved, Date.now(), environment)) return false;
    return (
      saved.region === settled.info.region &&
      saved.method === settled.recordMethod
    );
  }
  // An unsaved default must not stick for the life of a long-running process.
  if (settled.recordMethod !== "default") return false;
  const age = Date.now() - settled.resolvedAtMs;
  return age >= 0 && age < FALLBACK_TTL_MS;
}

function forget(file: string) {
  resolutions.delete(file);
}

async function resolveDetail(
  home: string,
  file: string,
  signal: AbortSignal,
  fetcher: typeof fetch,
): Promise<{
  info: RegionResolutionInfo;
  recordMethod: RegionRecordMethod | "default";
}> {
  const startedAt = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - startedAt));
  const forced = forcedRegion();
  const saved = await readRecord(file);
  if (forced) {
    // The environment is checked on every call. Writing it would replace a
    // user preference and leave a non-expiring record after the variable is unset.
    return {
      info: { region: forced, method: "env", ms: elapsed() },
      recordMethod: "env",
    };
  }
  if (saved?.method === "user") {
    return {
      info: { region: saved.region, method: "user", ms: elapsed() },
      recordMethod: "user",
    };
  }
  const legacyUser = await readLegacyUserRecord(home);
  if (legacyUser) {
    return {
      info: { region: legacyUser.region, method: "user", ms: elapsed() },
      recordMethod: "user",
    };
  }
  const cached = usableSaved(saved, Date.now());
  if (cached)
    return {
      info: {
        region: cached.region,
        method: "cache",
        ms: elapsed(),
      },
      recordMethod: cached.method,
    };
  const results = await probeNpmRegistries(signal, fetcher);
  const probes: RegionProbeRate[] = results.map((entry) => ({
    registry: entry.registry,
    host: new URL(entry.registry).hostname,
    bytes: entry.bytes,
    elapsedMs: Math.max(0, Math.round(entry.elapsedMs)),
    bytesPerSecond:
      entry.bytes > 0
        ? Math.round((entry.bytes * 1000) / Math.max(entry.elapsedMs, 1))
        : 0,
  }));
  const [best] = results;
  // Neither registry answered: global for now, probed again next run.
  if (!best || best.bytes <= 0)
    return {
      info: { region: "global", method: "default", ms: elapsed(), probes },
      recordMethod: "default",
    };
  const region = best.registry === npmMirrorRegistry ? "cn" : "global";
  await save(file, region, "probe");
  return {
    info: { region, method: "probe", ms: elapsed(), probes },
    recordMethod: "probe",
  };
}

function startResolution(
  home: string,
  file: string,
  fetcher: typeof fetch,
): Resolution {
  const existing = resolutions.get(file);
  if (existing) return existing;
  const controller = new AbortController();
  const detail = resolveDetail(home, file, controller.signal, fetcher);
  const resolution: Resolution = {
    promise: Promise.resolve({
      region: "global",
      method: "default",
      ms: 0,
    }),
    controller,
    waiters: 0,
  };
  resolution.promise = detail.then(
    (result) => {
      resolution.controller = undefined;
      resolution.settled = {
        info: result.info,
        recordMethod: result.recordMethod,
        resolvedAtMs: Date.now(),
      };
      return result.info;
    },
    (error: unknown) => {
      resolution.controller = undefined;
      if (resolutions.get(file) === resolution) resolutions.delete(file);
      throw error;
    },
  );
  resolutions.set(file, resolution);
  return resolution;
}

async function joinResolution(
  pending: Resolution,
  file: string,
  signal: AbortSignal | undefined,
  onResolved: ((info: RegionResolutionInfo) => void) | undefined,
): Promise<Region> {
  pending.waiters++;
  let onAbort: (() => void) | undefined;
  try {
    const info = signal
      ? await Promise.race([
          pending.promise,
          new Promise<never>((_resolve, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener("abort", onAbort, { once: true });
          }),
        ])
      : await pending.promise;
    onResolved?.(info);
    return info.region;
  } finally {
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    pending.waiters--;
    // A cancelled setup leaves the shared probe running for other setups.
    if (pending.waiters === 0 && pending.controller) {
      if (resolutions.get(file) === pending) resolutions.delete(file);
      pending.controller.abort();
    }
  }
}

/**
 * Returns the download region for `home` only when already known without
 * probing npm registries: `SIMPLEX_REGION` when forced, a settled in-process
 * resolution that still matches a fresh `region.json`, or that file itself.
 * Returns `undefined` when a network probe would be needed. A settled result
 * expires with the file, and a deleted or edited file is not reused.
 */
export async function cachedRegion(
  home: string,
  options: {
    signal?: AbortSignal;
    onResolved?: (info: RegionResolutionInfo) => void;
  } = {},
): Promise<Region | undefined> {
  const signal = options.signal;
  signal?.throwIfAborted();
  const startedAt = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - startedAt));
  const file = regionFile(home);
  const forced = forcedRegion();
  if (forced) {
    signal?.throwIfAborted();
    options.onResolved?.({ region: forced, method: "env", ms: elapsed() });
    return forced;
  }
  const pending = resolutions.get(file);
  if (pending?.settled) {
    const ok = await settlementUsable(home, file, pending.settled);
    signal?.throwIfAborted();
    if (ok && resolutions.get(file) === pending) {
      options.onResolved?.(pending.settled.info);
      return pending.settled.info.region;
    }
    if (resolutions.get(file) === pending) forget(file);
  }
  // A probe still running must not hide a region.json another writer saved.
  const rawSaved = await readRecord(file);
  signal?.throwIfAborted();
  if (rawSaved?.method === "user") {
    options.onResolved?.({
      region: rawSaved.region,
      method: "user",
      ms: elapsed(),
    });
    return rawSaved.region;
  }
  const legacyUser = await readLegacyUserRecord(home);
  signal?.throwIfAborted();
  if (legacyUser) {
    options.onResolved?.({
      region: legacyUser.region,
      method: "user",
      ms: elapsed(),
    });
    return legacyUser.region;
  }
  const saved = usableSaved(rawSaved, Date.now());
  if (saved) {
    options.onResolved?.({
      region: saved.region,
      method: "cache",
      ms: elapsed(),
    });
    return saved.region;
  }
  return undefined;
}

/**
 * The download region of `home`: SIMPLEX_REGION when it names one, else a
 * fresh installer/region.json (user does not expire; probe lasts 6 hours;
 * fallback lasts 1 hour) or a legacy runtime/region.json user preference, else
 * the npm registry probe (cn when the China mirror wins). A settled result is
 * reused only while that file is still fresh.
 */
export async function resolveRegion(
  home: string,
  options: {
    signal?: AbortSignal;
    fetcher?: typeof fetch;
    onResolved?: (info: RegionResolutionInfo) => void;
  } = {},
): Promise<Region> {
  const signal = options.signal;
  signal?.throwIfAborted();
  const file = regionFile(home);
  let pending = resolutions.get(file);
  const settled = pending?.settled;
  if (pending && settled) {
    const current = pending;
    const ok = await settlementUsable(home, file, settled);
    signal?.throwIfAborted();
    if (resolutions.get(file) === current && !ok) resolutions.delete(file);
    pending = resolutions.get(file);
  }
  if (!pending) pending = startResolution(home, file, options.fetcher ?? fetch);
  return joinResolution(pending, file, signal, options.onResolved);
}

/**
 * Records that a download fell back to `region` because the preferred one
 * failed on the network or was slower. A region forced through SIMPLEX_REGION,
 * and a `method: "user"` preference, stay as they are.
 */
export async function recordRegionFallback(
  home: string,
  region: Region,
): Promise<boolean> {
  if (forcedRegion()) return false;
  const file = regionFile(home);
  const saved = await readRecord(file);
  if (saved?.method === "user") return false;
  if (await readLegacyUserRecord(home)) return false;
  const usable = usableSaved(saved, Date.now());
  if (usable?.region === region && usable.method === "fallback") return false;
  const info: RegionResolutionInfo = { region, method: "fallback", ms: 0 };
  resolutions.set(file, {
    promise: Promise.resolve(info),
    settled: {
      info,
      recordMethod: "fallback",
      resolvedAtMs: Date.now(),
    },
    controller: undefined,
    waiters: 0,
  });
  await save(file, region, "fallback");
  return true;
}

/**
 * Region passed to a localmodels child: an explicit env or a user preference
 * (from installer/region.json or legacy runtime/region.json), otherwise auto
 * so the child owns its private cache in $LOCALMODELS_STATE/region.json.
 */
export async function localmodelsRegionValue(
  home: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<Region | "auto"> {
  const forced = forcedRegion(environment);
  if (forced) return forced;
  const saved = await readRecord(regionFile(home));
  if (saved?.method === "user") return saved.region;
  const legacyUser = await readLegacyUserRecord(home);
  return legacyUser ? legacyUser.region : "auto";
}

function networkSwitch(reason: string): boolean {
  return NETWORK_SWITCH_REASONS.has(reason);
}

function shouldRecordRegionFallback(
  events: readonly DownloadDiagnosticEvent[],
  region: Region,
  sources: readonly string[],
): boolean {
  const preferred = new Set(
    sources
      .filter((source) => sourceRegion(source) === region)
      .map((source) => new URL(source).hostname),
  );
  const left = events.filter((event) => preferred.has(event.fromHost));
  if (
    left.some(
      (event) =>
        event.kind === "slow_switch" ||
        (event.kind === "host_switch" && networkSwitch(event.reason)),
    )
  )
    return true;
  // A missing package alone is not evidence the region is wrong.
  if (
    left.some(
      (event) =>
        event.kind === "host_switch" && event.reason.startsWith("HTTP "),
    )
  )
    return false;
  // No classified failure: the other region served the bytes.
  return left.length === 0;
}

/**
 * downloadVerified with the sources in the home's region first. Only a
 * download offered by both regions resolves the region, so one served from
 * a single region never probes. A mirror HTTP 404 is a missing package, not
 * a reason to lock the other region; only a slow transfer or a connection
 * failure records a fallback, and never over a user preference or forced env.
 */
export async function downloadInRegion(
  home: string,
  options: Parameters<typeof downloadVerified>[0] & {
    onEvent?: (event: RegionDownloadEvent) => void;
  },
  fetcher: typeof fetch = fetch,
  timing?: DownloadTiming,
): Promise<string> {
  const sources = [options.url, ...(options.mirrors ?? [])];
  const diagnostics: DownloadDiagnosticEvent[] = [];
  const onDiagnostic = (event: DownloadDiagnosticEvent) => {
    diagnostics.push(event);
    options.onDiagnostic?.(event);
    options.onEvent?.(event);
  };
  if (new Set(sources.map(sourceRegion)).size < 2)
    return downloadVerified({ ...options, onDiagnostic }, fetcher, timing);
  const region = await resolveRegion(home, {
    signal: options.signal,
    fetcher,
    onResolved: (info) =>
      options.onEvent?.({ kind: "region_resolved", ...info }),
  });
  const [url, ...mirrors] = orderByRegion(region, sources);
  const served = await downloadVerified(
    {
      ...options,
      url: url!,
      mirrors,
      onDiagnostic,
    },
    fetcher,
    timing,
  );
  const servedRegion = sourceRegion(served);
  if (
    servedRegion !== region &&
    shouldRecordRegionFallback(diagnostics, region, sources)
  ) {
    const recorded = await recordRegionFallback(home, servedRegion);
    if (recorded) {
      options.onEvent?.({
        kind: "region_fallback",
        fromRegion: region,
        toRegion: servedRegion,
        host: new URL(served).hostname,
      });
    }
  }
  return served;
}
