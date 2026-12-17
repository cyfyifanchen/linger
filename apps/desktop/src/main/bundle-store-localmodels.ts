import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  removeRetrying,
  renameRetrying,
} from "@linger/local-installation/fs-retry";
import { localmodelsToolsRoot } from "@linger/local-installation/localmodels-active";
import {
  resolveSafeHomePath,
  type OptionalBundleModuleId,
} from "@linger/local-installation/release-descriptor";

export interface LocalmodelsDenylistEntry {
  readonly version: string;
  readonly sha256: string;
  readonly attempts: number;
  readonly permanent: boolean;
  readonly reason: string;
  readonly failedAt: string;
  readonly retryAfter?: string;
}

export interface LocalmodelsDenylistState {
  readonly schema: 1;
  readonly entries: readonly LocalmodelsDenylistEntry[];
}

export interface SignedManifestSnapshot {
  readonly rawBytes: Buffer;
  readonly signature: string;
}

const VERIFIED_MARKER = "verified.json";
export const LOCALMODELS_ARCHIVE_FILE = "archive.tgz";
export const LOCALMODELS_DENYLIST_FILE = "localmodels-denylist.json";
const LOCALMODELS_BACKOFF_BASE_MS = 5 * 60_000;
const LOCALMODELS_BACKOFF_MAX_MS = 6 * 60 * 60_000;
const LOCALMODELS_MAX_TRANSIENT_ATTEMPTS = 6;
const LOCALMODELS_MAX_DENYLIST_ENTRIES = 64;

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

async function writeJsonAtomic(
  filePath: string,
  value: unknown,
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await renameRetrying(tmp, filePath);
}

/**
 * Checks whether the content-addressed shared Python runtime for `sha256` has
 * actually been unpacked on disk under `<home>/tools/localmodels/python/<sha256>/runtime.json`.
 * Prevents skipping `localmodels-python` downloads on BYOK/Subscription installs
 * whose `shell-seed` recorded `source: "shell"` without unpacking archives.
 */
export function hasExtractedLocalmodelsPython(
  home: string,
  sha256: string,
): boolean {
  const normalized = sha256.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    return false;
  }
  const runtimeJson = path.join(
    localmodelsToolsRoot(home),
    "python",
    normalized,
    "runtime.json",
  );
  return existsSync(runtimeJson);
}

export async function hasVerifiedLocalmodelsArchive(
  moduleDir: string,
  artifactId: string,
  expectedSha256: string,
): Promise<boolean> {
  const markerPath = path.join(moduleDir, VERIFIED_MARKER);
  const archivePath = path.join(moduleDir, LOCALMODELS_ARCHIVE_FILE);
  if (!existsSync(archivePath)) return false;
  try {
    const raw = JSON.parse(await readFile(markerPath, "utf8")) as {
      artifactId?: string;
      sha256?: string;
      format?: string;
    };
    return (
      raw.artifactId === artifactId &&
      raw.sha256 === expectedSha256 &&
      raw.format === "tgz"
    );
  } catch {
    return false;
  }
}

export async function stageLocalmodelsArchive(
  moduleDir: string,
  moduleId: OptionalBundleModuleId,
  artifactId: string,
  archivePath: string,
  expectedSha256: string,
): Promise<string> {
  const finalArchivePath = path.join(moduleDir, LOCALMODELS_ARCHIVE_FILE);
  if (
    await hasVerifiedLocalmodelsArchive(moduleDir, artifactId, expectedSha256)
  ) {
    return finalArchivePath;
  }
  const actualSha = await sha256File(archivePath);
  if (actualSha !== expectedSha256) {
    throw new Error(
      `Archive digest mismatch for ${moduleId}/${artifactId}: expected ${expectedSha256}, got ${actualSha}`,
    );
  }
  const stagingDir = `${moduleDir}.staging-${process.pid}-${Date.now()}`;
  await mkdir(path.dirname(moduleDir), { recursive: true, mode: 0o700 });
  await removeRetrying(stagingDir);
  try {
    await mkdir(stagingDir, { recursive: true, mode: 0o700 });
    await copyFile(
      archivePath,
      path.join(stagingDir, LOCALMODELS_ARCHIVE_FILE),
    );
    await writeJsonAtomic(path.join(stagingDir, VERIFIED_MARKER), {
      artifactId,
      sha256: expectedSha256,
      format: "tgz",
      verifiedAt: new Date().toISOString(),
    });
    await removeRetrying(moduleDir);
    await renameRetrying(stagingDir, moduleDir);
    return finalArchivePath;
  } catch (error) {
    await removeRetrying(stagingDir).catch(() => undefined);
    throw error;
  }
}

export async function writeSignedManifestSnapshot(
  home: string,
  appVersion: string,
  rawBytes: Buffer,
  signature: string,
): Promise<void> {
  const dir = resolveSafeHomePath(home, `releases/${appVersion}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const manifestTmp = path.join(
    dir,
    `app-manifest.json.tmp-${process.pid}-${Date.now()}`,
  );
  const sigTmp = path.join(
    dir,
    `app-manifest.json.sig.tmp-${process.pid}-${Date.now()}`,
  );
  await writeFile(manifestTmp, rawBytes, { mode: 0o600 });
  await renameRetrying(manifestTmp, path.join(dir, "app-manifest.json"));
  await writeFile(sigTmp, `${signature.trim()}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await renameRetrying(sigTmp, path.join(dir, "app-manifest.json.sig"));
}

export async function readSignedManifestSnapshot(
  home: string,
  appVersion: string,
): Promise<SignedManifestSnapshot | undefined> {
  const dir = resolveSafeHomePath(home, `releases/${appVersion}`);
  const manifestPath = path.join(dir, "app-manifest.json");
  const sigPath = path.join(dir, "app-manifest.json.sig");
  if (!existsSync(manifestPath) || !existsSync(sigPath)) return undefined;
  try {
    const [rawBytes, sigText] = await Promise.all([
      readFile(manifestPath),
      readFile(sigPath, "utf8"),
    ]);
    const signature = sigText.trim();
    if (rawBytes.length === 0 || !signature) return undefined;
    return { rawBytes, signature };
  } catch {
    return undefined;
  }
}

export async function readLocalmodelsDenylist(
  denylistPath: string,
): Promise<LocalmodelsDenylistState> {
  if (!existsSync(denylistPath)) return { schema: 1, entries: [] };
  try {
    const parsed = JSON.parse(await readFile(denylistPath, "utf8")) as {
      schema?: unknown;
      entries?: unknown;
    };
    if (parsed.schema !== 1 || !Array.isArray(parsed.entries)) {
      return { schema: 1, entries: [] };
    }
    const entries: LocalmodelsDenylistEntry[] = [];
    for (const raw of parsed.entries) {
      if (
        raw &&
        typeof raw === "object" &&
        typeof (raw as { version?: unknown }).version === "string" &&
        typeof (raw as { sha256?: unknown }).sha256 === "string" &&
        typeof (raw as { attempts?: unknown }).attempts === "number" &&
        typeof (raw as { permanent?: unknown }).permanent === "boolean" &&
        typeof (raw as { reason?: unknown }).reason === "string" &&
        typeof (raw as { failedAt?: unknown }).failedAt === "string"
      ) {
        const item = raw as LocalmodelsDenylistEntry;
        entries.push({
          version: item.version,
          sha256: item.sha256.toLowerCase(),
          attempts: item.attempts,
          permanent: item.permanent,
          reason: item.reason,
          failedAt: item.failedAt,
          ...(typeof item.retryAfter === "string"
            ? { retryAfter: item.retryAfter }
            : {}),
        });
      }
    }
    return { schema: 1, entries };
  } catch {
    return { schema: 1, entries: [] };
  }
}

export async function isLocalmodelsBlocked(
  denylistPath: string,
  version: string,
  sha256: string,
  nowMs = Date.now(),
): Promise<boolean> {
  const normalizedSha = sha256.toLowerCase();
  const list = await readLocalmodelsDenylist(denylistPath);
  const entry = list.entries.find(
    (item) => item.version === version && item.sha256 === normalizedSha,
  );
  if (!entry) return false;
  if (entry.permanent) return true;
  if (!entry.retryAfter) return false;
  const retryMs = Date.parse(entry.retryAfter);
  return Number.isFinite(retryMs) && nowMs < retryMs;
}

export async function recordLocalmodelsFailure(
  denylistPath: string,
  options: {
    readonly version: string;
    readonly sha256: string;
    readonly reason: string;
    readonly permanent?: boolean;
    readonly nowMs?: number;
  },
): Promise<LocalmodelsDenylistEntry> {
  const nowMs = options.nowMs ?? Date.now();
  const normalizedSha = options.sha256.toLowerCase();
  const existing = await readLocalmodelsDenylist(denylistPath);
  const prior = existing.entries.find(
    (item) => item.version === options.version && item.sha256 === normalizedSha,
  );
  const attempts = (prior?.attempts ?? 0) + 1;
  const permanent =
    Boolean(options.permanent) ||
    Boolean(prior?.permanent) ||
    attempts >= LOCALMODELS_MAX_TRANSIENT_ATTEMPTS;
  const delayMs = Math.min(
    LOCALMODELS_BACKOFF_BASE_MS * 2 ** Math.min(attempts - 1, 8),
    LOCALMODELS_BACKOFF_MAX_MS,
  );
  const nextEntry: LocalmodelsDenylistEntry = {
    version: options.version,
    sha256: normalizedSha,
    attempts,
    permanent,
    reason: options.reason.slice(0, 500),
    failedAt: new Date(nowMs).toISOString(),
    ...(permanent
      ? {}
      : { retryAfter: new Date(nowMs + delayMs).toISOString() }),
  };
  const filtered = existing.entries.filter(
    (item) =>
      !(item.version === options.version && item.sha256 === normalizedSha),
  );
  const entries = [...filtered, nextEntry].slice(
    -LOCALMODELS_MAX_DENYLIST_ENTRIES,
  );
  await writeJsonAtomic(denylistPath, {
    schema: 1,
    entries,
  } satisfies LocalmodelsDenylistState);
  return nextEntry;
}

export async function clearLocalmodelsFailure(
  denylistPath: string,
  version: string,
  sha256: string,
): Promise<void> {
  const normalizedSha = sha256.toLowerCase();
  const existing = await readLocalmodelsDenylist(denylistPath);
  const filtered = existing.entries.filter(
    (item) => !(item.version === version && item.sha256 === normalizedSha),
  );
  if (filtered.length === existing.entries.length) return;
  await writeJsonAtomic(denylistPath, {
    schema: 1,
    entries: filtered,
  } satisfies LocalmodelsDenylistState);
}
