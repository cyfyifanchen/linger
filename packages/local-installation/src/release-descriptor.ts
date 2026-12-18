import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import { atomicPrivate } from "./private-files.js";

export type UpdateChannel = "stable" | "beta" | "canary";

export type BundleModuleId = "web" | "backend";
export type OptionalBundleModuleId = "localmodels" | "localmodels-python";
export type AnyBundleModuleId = BundleModuleId | OptionalBundleModuleId;

export const RELEASE_DESCRIPTOR_SCHEMA = 1;
export const DENYLIST_SCHEMA = 1;

export interface ReleaseCompat {
  readonly minShellVersion: string;
  readonly maxShellVersion?: string;
  readonly minNativeDepsHash: string;
  readonly runnerGatewayProtocol: number;
  readonly dbSchemaEpoch: number;
  readonly rollbackSafe: boolean;
}

export interface ReleaseInfraPaths {
  readonly node: string;
  readonly postgres: string;
  readonly voiceTools: string;
  readonly nodeDeps: string;
}

export type ReleaseModuleSource = "store" | "shell";

export interface ReleaseModuleEntry {
  readonly artifactId: string;
  readonly originAppVersion: string;
  readonly sha256: string;
  readonly path: string;
  readonly inputHash?: string;
  readonly source?: ReleaseModuleSource;
  readonly version?: string;
}

export interface LocalReleaseDescriptor {
  readonly schema: 1;
  readonly appVersion: string;
  readonly channel: UpdateChannel;
  readonly installedAt: string;
  readonly source: "shell-seed" | "incremental-update";
  readonly compat: ReleaseCompat;
  readonly infra: ReleaseInfraPaths;
  readonly modules: Readonly<Record<BundleModuleId, ReleaseModuleEntry>> & {
    readonly localmodels?: ReleaseModuleEntry;
    readonly "localmodels-python"?: ReleaseModuleEntry;
  };
}

export interface ReleasePointer {
  readonly appVersion: string;
  readonly releaseFile: string;
  readonly updatedAt: string;
  readonly confirmedAt?: string;
  readonly dbBackupFile?: string;
  readonly abortedByShutdown?: boolean;
}

export interface DenylistEntry {
  readonly appVersion: string;
  readonly failedAt: string;
  readonly stage: "migrate" | "healthcheck" | "crash-watchdog";
  readonly reason: string;
}

export interface DenylistState {
  readonly schema: 1;
  readonly entries: readonly DenylistEntry[];
}

const CHANNELS = new Set<UpdateChannel>(["stable", "beta", "canary"]);
const MODULE_IDS: readonly BundleModuleId[] = ["web", "backend"];
const OPTIONAL_MODULE_IDS: readonly OptionalBundleModuleId[] = [
  "localmodels",
  "localmodels-python",
];
const SHA256_RE = /^[0-9a-f]{64}$/;

export function isSafeRelativePath(value: string): boolean {
  return (
    value.length > 0 &&
    !value.includes("\\") &&
    !value.includes("\0") &&
    !path.posix.isAbsolute(value) &&
    !/^[A-Za-z]:/.test(value) &&
    value
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

export function resolveSafeHomePath(
  home: string,
  relativePath: string,
): string {
  if (!isSafeRelativePath(relativePath)) {
    throw new Error(
      `Unsafe relative path in release descriptor: ${relativePath}`,
    );
  }
  const root = path.resolve(home);
  const resolved = path.resolve(root, ...relativePath.split("/"));
  const rel = path.relative(root, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Resolved path escapes home directory: ${relativePath}`);
  }
  return resolved;
}

export function parseLocalReleaseDescriptor(
  value: unknown,
): LocalReleaseDescriptor {
  const raw = value as Partial<LocalReleaseDescriptor> | null | undefined;
  if (
    !raw ||
    typeof raw !== "object" ||
    raw.schema !== RELEASE_DESCRIPTOR_SCHEMA ||
    typeof raw.appVersion !== "string" ||
    raw.appVersion.length === 0 ||
    !CHANNELS.has(raw.channel as UpdateChannel) ||
    typeof raw.installedAt !== "string" ||
    (raw.source !== "shell-seed" && raw.source !== "incremental-update") ||
    !raw.compat ||
    typeof raw.compat.minShellVersion !== "string" ||
    typeof raw.compat.minNativeDepsHash !== "string" ||
    !Number.isInteger(raw.compat.runnerGatewayProtocol) ||
    !Number.isInteger(raw.compat.dbSchemaEpoch) ||
    typeof raw.compat.rollbackSafe !== "boolean" ||
    !raw.infra ||
    !isSafeRelativePath(raw.infra.node ?? "") ||
    !isSafeRelativePath(raw.infra.postgres ?? "") ||
    !isSafeRelativePath(raw.infra.voiceTools ?? "") ||
    !isSafeRelativePath(raw.infra.nodeDeps ?? "") ||
    !raw.modules
  ) {
    throw new Error("Invalid V2 LocalReleaseDescriptor");
  }

  const validateModuleEntry = (
    mod: string,
    entry: ReleaseModuleEntry | undefined,
  ) => {
    if (
      !entry ||
      typeof entry.artifactId !== "string" ||
      entry.artifactId.length === 0 ||
      typeof entry.originAppVersion !== "string" ||
      !SHA256_RE.test(entry.sha256 ?? "") ||
      !isSafeRelativePath(entry.path ?? "") ||
      (entry.inputHash !== undefined &&
        (typeof entry.inputHash !== "string" ||
          entry.inputHash.length === 0)) ||
      (entry.source !== undefined &&
        entry.source !== "store" &&
        entry.source !== "shell") ||
      (entry.version !== undefined &&
        (typeof entry.version !== "string" || entry.version.length === 0))
    ) {
      throw new Error(
        `Invalid module entry '${mod}' in LocalReleaseDescriptor`,
      );
    }
  };

  for (const mod of MODULE_IDS) {
    validateModuleEntry(mod, raw.modules[mod]);
  }
  for (const mod of OPTIONAL_MODULE_IDS) {
    if (raw.modules[mod] !== undefined) {
      validateModuleEntry(mod, raw.modules[mod]);
    }
  }

  return raw as LocalReleaseDescriptor;
}

export function parseReleasePointer(value: unknown): ReleasePointer {
  const raw = value as Partial<ReleasePointer> | null | undefined;
  if (
    !raw ||
    typeof raw !== "object" ||
    typeof raw.appVersion !== "string" ||
    raw.appVersion.length === 0 ||
    !isSafeRelativePath(raw.releaseFile ?? "") ||
    typeof raw.updatedAt !== "string" ||
    (raw.dbBackupFile !== undefined && !isSafeRelativePath(raw.dbBackupFile)) ||
    (raw.abortedByShutdown !== undefined &&
      typeof raw.abortedByShutdown !== "boolean")
  ) {
    throw new Error("Invalid ReleasePointer");
  }
  return raw as ReleasePointer;
}

export function parseDenylistState(value: unknown): DenylistState {
  const raw = value as Partial<DenylistState> | null | undefined;
  if (
    !raw ||
    typeof raw !== "object" ||
    raw.schema !== DENYLIST_SCHEMA ||
    !Array.isArray(raw.entries)
  ) {
    throw new Error("Invalid DenylistState");
  }
  for (const entry of raw.entries) {
    if (
      !entry ||
      typeof entry.appVersion !== "string" ||
      typeof entry.failedAt !== "string" ||
      !["migrate", "healthcheck", "crash-watchdog"].includes(entry.stage) ||
      typeof entry.reason !== "string"
    ) {
      throw new Error("Invalid DenylistEntry");
    }
  }
  return raw as DenylistState;
}

/**
 * Writes JSON crash-safely via private temporary file + fsync + cross-platform
 * retrying rename (`atomicPrivate`).
 */
export async function writeJsonAtomic(
  targetPath: string,
  value: unknown,
): Promise<void> {
  await mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  await atomicPrivate(targetPath, payload);
}

export async function readJsonIfExists<T>(
  filePath: string,
  parser: (value: unknown) => T,
): Promise<T | undefined> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  return parser(JSON.parse(raw));
}
