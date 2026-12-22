import { AsyncLocalStorage } from "node:async_hooks";
import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import lockfile from "proper-lockfile";

import { isNodeError } from "@linger/service-kit";

export class UnsafeDirectoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeDirectoryError";
  }
}

const ownership = new AsyncLocalStorage<{ error?: Error }>();

/** Fence publication if a heartbeat discovers that another process owns the lock. */
export function assertDirectoryLock(): void {
  const error = ownership.getStore()?.error;
  if (error) throw error;
}

const operations = new Map<string, Promise<unknown>>();

export function comparablePath(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

export function hasFileIdentity(stat: {
  readonly dev?: bigint;
  readonly ino?: bigint;
}): stat is { readonly dev: bigint; readonly ino: bigint } {
  return (
    typeof stat.dev === "bigint" &&
    typeof stat.ino === "bigint" &&
    stat.dev !== 0n &&
    stat.ino !== 0n
  );
}

function isWindowsShortName(name: string): boolean {
  const dot = name.indexOf(".");
  const stem = dot === -1 ? name : name.slice(0, dot);
  const ext = dot === -1 ? "" : name.slice(dot + 1);
  if (ext.includes(".") || ext.length > 3 || stem.length > 8) return false;
  return /^[^\\/:*?"<>|]+~\d+$/u.test(stem);
}

async function verifyCanonicalEntry(
  candidate: string,
  expectedKind: "directory" | "file",
  errorMessage: string,
  knownCanonicalParent?: string,
): Promise<{ readonly path: string; readonly stat: BigIntStats }> {
  if (candidate.trim() === "") {
    throw new UnsafeDirectoryError(errorMessage);
  }
  // Resolve first so trailing slashes cannot follow a symlink during lstat on POSIX.
  const resolved = path.resolve(candidate);
  const metadata = await fs.lstat(resolved, { bigint: true });
  const matchesKind = (stat: BigIntStats) =>
    expectedKind === "directory" ? stat.isDirectory() : stat.isFile();
  if (!matchesKind(metadata) || metadata.isSymbolicLink()) {
    throw new UnsafeDirectoryError(errorMessage);
  }
  try {
    // Some Windows reparse points report isSymbolicLink=false.
    await fs.readlink(resolved);
    throw new UnsafeDirectoryError(errorMessage);
  } catch (error) {
    const nonLinkError =
      isNodeError(error, "EINVAL") ||
      (process.platform === "win32" &&
        (isNodeError(error, "UNKNOWN") || isNodeError(error, "ENOTSUP")));
    if (!nonLinkError) throw error;
  }
  const canonicalParent =
    knownCanonicalParent ?? (await fs.realpath(path.dirname(resolved)));
  const canonical = await fs.realpath(resolved);
  // Compare the target entry's canonical parent, file identity, and entry name.
  // Ancestor symlinks, platform aliases such as macOS /var, and Windows 8.3
  // short names for the same inode are allowed; sibling reparse points are not.
  if (
    comparablePath(path.resolve(path.dirname(canonical))) !==
    comparablePath(path.resolve(canonicalParent))
  ) {
    throw new UnsafeDirectoryError(errorMessage);
  }
  const canonicalMetadata = await fs.lstat(canonical, { bigint: true });
  if (!matchesKind(canonicalMetadata) || canonicalMetadata.isSymbolicLink()) {
    throw new UnsafeDirectoryError(errorMessage);
  }
  const metaHasId = hasFileIdentity(metadata);
  const canonicalHasId = hasFileIdentity(canonicalMetadata);
  if (
    metaHasId !== canonicalHasId ||
    (metaHasId &&
      canonicalHasId &&
      (metadata.dev !== canonicalMetadata.dev ||
        metadata.ino !== canonicalMetadata.ino))
  ) {
    throw new UnsafeDirectoryError(errorMessage);
  }
  const sameFileIdentity =
    metaHasId &&
    canonicalHasId &&
    metadata.dev === canonicalMetadata.dev &&
    metadata.ino === canonicalMetadata.ino;
  const resolvedName = path.basename(resolved);
  const canonicalName = path.basename(canonical);
  const allowShortName =
    process.platform === "win32" &&
    sameFileIdentity &&
    isWindowsShortName(resolvedName);
  const allowDarwinCaseFold =
    process.platform === "darwin" &&
    sameFileIdentity &&
    canonicalName.toLowerCase() === resolvedName.toLowerCase();
  if (
    !allowShortName &&
    !allowDarwinCaseFold &&
    comparablePath(canonicalName) !== comparablePath(resolvedName)
  ) {
    throw new UnsafeDirectoryError(errorMessage);
  }
  return { path: canonical, stat: metadata };
}

/** Resolve a directory only when the entry itself is real and stays in its canonical parent. */
export async function canonicalRealDirectory(
  candidate: string,
  errorMessage: string,
  knownCanonicalParent?: string,
): Promise<string> {
  return (
    await verifyCanonicalEntry(
      candidate,
      "directory",
      errorMessage,
      knownCanonicalParent,
    )
  ).path;
}

/** Resolve a regular file only when the entry itself is real and stays in its canonical parent. */
export async function canonicalRealFile(
  candidate: string,
  errorMessage: string,
  knownCanonicalParent?: string,
): Promise<{ readonly path: string; readonly stat: BigIntStats }> {
  return verifyCanonicalEntry(
    candidate,
    "file",
    errorMessage,
    knownCanonicalParent,
  );
}

/** One lock protocol for HTTP workers and standalone Wiki/Raw CLIs. */
export async function withDirectoryLock<T>(
  directory: string,
  operation: () => Promise<T>,
): Promise<T> {
  if (directory.trim() === "") {
    throw new UnsafeDirectoryError("A Wiki write directory cannot be empty");
  }
  const resolved = path.resolve(directory);
  const queueKey = comparablePath(resolved);
  const previous = operations.get(queueKey) ?? Promise.resolve();
  const current = previous
    .catch(() => undefined)
    .then(async () => {
      await fs.mkdir(resolved, { recursive: true });
      const canonical = await canonicalRealDirectory(
        resolved,
        "A Wiki write directory cannot be a symbolic link",
      );
      const state: { error?: Error } = {};
      const release = await lockfile.lock(canonical, {
        stale: 120_000,
        update: 10_000,
        retries: {
          retries: 3_600,
          factor: 1,
          minTimeout: 1_000,
          maxTimeout: 1_000,
        },
        onCompromised: (error) => {
          state.error = error;
        },
      });
      try {
        return await ownership.run(state, async () => {
          const result = await operation();
          assertDirectoryLock();
          return result;
        });
      } finally {
        if (!state.error) await release();
      }
    });
  operations.set(queueKey, current);
  try {
    return await current;
  } finally {
    if (operations.get(queueKey) === current) operations.delete(queueKey);
  }
}
