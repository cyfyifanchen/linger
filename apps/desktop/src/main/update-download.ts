import { createHash, type Hash } from "node:crypto";
import { createReadStream, type RmOptions } from "node:fs";
import { mkdir, open, rm, stat, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

import { renameRetrying } from "@linger/local-installation/fs-retry";

import { abortReason, updateFetch } from "./update-fetch.js";
import type { UpdatePackage } from "./update-manifest.js";

export class UpdateError extends Error {}

export class RequiredKitUpdateError extends UpdateError {}

class FatalDownloadError extends UpdateError {}

class TruncatedDownloadError extends UpdateError {}

class HttpDownloadError extends UpdateError {
  readonly status: number;
  readonly retryable: boolean;

  constructor(pathname: string, status: number) {
    super(`${pathname} returned ${status}`);
    this.status = status;
    this.retryable = RETRYABLE_HTTP_STATUSES.has(status);
  }
}

export interface ShellDownloadProgress {
  readonly version: string;
  readonly bytesDownloaded: number;
  readonly bytesTotal: number;
}

export interface DownloadUpdatePackageOptions {
  readonly url: URL;
  readonly file: string;
  readonly partFile: string;
  readonly pkg: UpdatePackage;
  readonly platform: string;
  readonly signal: AbortSignal;
  readonly fetch?: (url: URL, init?: RequestInit) => Promise<Response>;
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
  readonly rmOptions?: RmOptions;
  readonly onProgress?: (
    bytesDownloaded: number,
    bytesTotal: number,
    force: boolean,
  ) => void;
}

const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_RETRY_DELAY_MS = 1_500;
const MAX_SUB_RANGE_CONTINUES = 1_024;
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const CONTENT_RANGE_RE = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i;

export function partFilePath(file: string, pkg: UpdatePackage): string {
  return `${file}.${pkg.sha256.slice(0, 16)}.part`;
}

async function hashPrefix(
  filePath: string,
  expectedLength: number,
  signal: AbortSignal,
): Promise<Hash | undefined> {
  if (signal.aborted) throw abortReason(signal);
  const hash = createHash("sha256");
  let read = 0;
  try {
    for await (const chunk of createReadStream(filePath, { signal })) {
      if (signal.aborted) throw abortReason(signal);
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      read += buf.length;
      if (read > expectedLength) return undefined;
      hash.update(buf);
    }
  } catch (error) {
    if (signal.aborted)
      throw error instanceof Error ? error : abortReason(signal);
    return undefined;
  }
  return read === expectedLength ? hash : undefined;
}

async function sleepForRetry(
  delayMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  if (delayMs <= 0) {
    await Promise.resolve();
    return !signal.aborted;
  }
  await new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return !signal.aborted;
}

/**
 * Streams an update package into a sha256-keyed `.part` file with HTTP `Range`
 * + strong-`ETag` `If-Range` resume and bounded transient-network retries,
 * verifying the complete SHA-256 before promoting `partFile` to `file` with
 * Windows lock retries. Abort and non-corrupt HTTP failures keep `.part` so a
 * subsequent check resumes from the bytes already flushed to disk.
 */
export async function downloadUpdatePackage(
  options: DownloadUpdatePackageOptions,
): Promise<void> {
  const { url, file, partFile, pkg, platform, signal, rmOptions, onProgress } =
    options;
  if (signal.aborted) return;

  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await rm(file, rmOptions).catch(() => undefined);

  const fetcher = options.fetch ?? updateFetch;
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const baseRetryDelayMs = Math.max(
    0,
    options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
  );
  let etag: string | undefined;
  let rangeResetsRemaining = 2;
  let subRangeContinues = 0;
  let cachedHash: { length: number; hash: Hash } | undefined;

  for (let attempt = 1; attempt <= maxAttempts; ) {
    if (signal.aborted) return;

    let handle: FileHandle | undefined;
    let activeBody: ReadableStream<Uint8Array> | null = null;
    try {
      let offset = 0;
      const partStat = await stat(partFile).catch(() => undefined);
      if (partStat?.isFile()) {
        if (partStat.size > pkg.size) {
          cachedHash = undefined;
          await rm(partFile, rmOptions).catch(() => undefined);
        } else if (partStat.size === pkg.size) {
          const fullHash =
            cachedHash?.length === pkg.size
              ? cachedHash.hash
              : await hashPrefix(partFile, pkg.size, signal);
          cachedHash = undefined;
          if (fullHash && fullHash.digest("hex") === pkg.sha256) {
            onProgress?.(pkg.size, pkg.size, true);
            await renameRetrying(partFile, file, {
              platform: platform as NodeJS.Platform,
              signal,
            });
            return;
          }
          await rm(partFile, rmOptions).catch(() => undefined);
        } else {
          offset = partStat.size;
        }
      } else {
        cachedHash = undefined;
      }

      onProgress?.(offset, pkg.size, true);

      const response = await fetcher(
        url,
        offset > 0
          ? {
              headers: {
                range: `bytes=${offset}-`,
                ...(etag ? { "if-range": etag } : {}),
              },
              signal,
            }
          : { signal },
      );

      if (signal.aborted) {
        await response.body?.cancel().catch(() => undefined);
        return;
      }

      if (offset > 0 && response.status === 416) {
        await response.body?.cancel().catch(() => undefined);
        cachedHash = undefined;
        await rm(partFile, rmOptions).catch(() => undefined);
        etag = undefined;
        if (rangeResetsRemaining > 0) {
          rangeResetsRemaining -= 1;
          continue;
        }
        throw new HttpDownloadError(url.pathname, 416);
      }

      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        throw new HttpDownloadError(url.pathname, response.status);
      }
      activeBody = response.body;

      const rawEtag = response.headers.get("etag")?.trim();
      const strongEtag =
        rawEtag && !rawEtag.startsWith("W/") ? rawEtag : undefined;

      const priorOffset = offset;
      let hash: Hash;
      let append = false;
      let expectedEnd = pkg.size - 1;
      let declaredLength: number | undefined;
      if (offset > 0 && response.status === 206) {
        const contentRange = response.headers.get("content-range") ?? "";
        const match = CONTENT_RANGE_RE.exec(contentRange.trim());
        const start = match ? Number(match[1]) : -1;
        const end = match ? Number(match[2]) : -1;
        const total = match && match[3] !== "*" ? Number(match[3]) : pkg.size;
        const validRange =
          Boolean(match) &&
          start === offset &&
          end >= offset &&
          end < pkg.size &&
          total === pkg.size;
        const prefixHash = validRange
          ? cachedHash?.length === offset
            ? cachedHash.hash
            : await hashPrefix(partFile, offset, signal)
          : undefined;
        cachedHash = undefined;
        if (!prefixHash) {
          activeBody = null;
          await response.body.cancel().catch(() => undefined);
          await rm(partFile, rmOptions).catch(() => undefined);
          etag = undefined;
          if (rangeResetsRemaining > 0) {
            rangeResetsRemaining -= 1;
            continue;
          }
          throw new FatalDownloadError(
            "Update package does not match its checksum",
          );
        }
        hash = prefixHash;
        append = true;
        expectedEnd = end;
        etag = strongEtag ?? etag;
      } else {
        const rawLength = response.headers.get("content-length")?.trim();
        declaredLength =
          rawLength && /^\d+$/.test(rawLength) ? Number(rawLength) : undefined;
        if (declaredLength !== undefined && declaredLength > pkg.size) {
          activeBody = null;
          await response.body.cancel().catch(() => undefined);
          throw new FatalDownloadError(
            "Update package is larger than announced",
          );
        }
        if (declaredLength !== undefined && declaredLength !== pkg.size) {
          activeBody = null;
          await response.body.cancel().catch(() => undefined);
          throw new FatalDownloadError(
            "Update package does not match its checksum",
          );
        }
        offset = 0;
        cachedHash = undefined;
        hash = createHash("sha256");
        etag = strongEtag;
        onProgress?.(0, pkg.size, true);
      }

      handle = await open(partFile, append ? "a" : "w", 0o600);
      const bodyStream = Readable.fromWeb(response.body as never);
      activeBody = null;
      let received = offset;
      for await (const rawChunk of bodyStream) {
        if (signal.aborted) {
          await handle.close().catch(() => undefined);
          handle = undefined;
          return;
        }
        const chunk = Buffer.isBuffer(rawChunk)
          ? rawChunk
          : Buffer.from(rawChunk);
        if (chunk.length === 0) continue;
        received += chunk.length;
        if (received > pkg.size) {
          throw new FatalDownloadError(
            "Update package is larger than announced",
          );
        }
        let written = 0;
        while (written < chunk.length) {
          const { bytesWritten } = await handle.write(
            chunk,
            written,
            chunk.length - written,
          );
          written += bytesWritten;
        }
        hash.update(chunk);
        cachedHash = { length: received, hash };
        onProgress?.(received, pkg.size, false);
      }
      await handle.close();
      handle = undefined;

      if (signal.aborted) return;

      // Some CDNs cap individual 206 responses to fixed byte windows; advance
      // straight to the next sub-range without discarding `.part`.
      if (
        append &&
        expectedEnd < pkg.size - 1 &&
        received === expectedEnd + 1 &&
        subRangeContinues < MAX_SUB_RANGE_CONTINUES
      ) {
        subRangeContinues += 1;
        continue;
      }

      if (received < pkg.size) {
        if (!append && priorOffset > 0 && declaredLength === undefined) {
          throw new FatalDownloadError(
            "Update package does not match its checksum",
          );
        }
        throw new TruncatedDownloadError(
          `Update package download ended early (${received}/${pkg.size} bytes)`,
        );
      }

      cachedHash = undefined;
      if (hash.digest("hex") !== pkg.sha256) {
        await rm(partFile, rmOptions).catch(() => undefined);
        etag = undefined;
        if (append && rangeResetsRemaining > 0) {
          rangeResetsRemaining -= 1;
          continue;
        }
        throw new FatalDownloadError(
          "Update package does not match its checksum",
        );
      }

      onProgress?.(pkg.size, pkg.size, true);
      await rm(file, rmOptions).catch(() => undefined);
      await renameRetrying(partFile, file, {
        platform: platform as NodeJS.Platform,
        signal,
      });
      return;
    } catch (error) {
      if (activeBody) {
        await activeBody.cancel().catch(() => undefined);
      }
      if (handle) {
        await handle.close().catch(() => undefined);
        handle = undefined;
      }
      if (signal.aborted) return;
      if (error instanceof FatalDownloadError) {
        await rm(partFile, rmOptions).catch(() => undefined);
        throw error;
      }
      if (error instanceof HttpDownloadError && !error.retryable) {
        if (error.status === 416) {
          await rm(partFile, rmOptions).catch(() => undefined);
        }
        throw error;
      }
      if (attempt >= maxAttempts) {
        throw error;
      }
      const delayMs = baseRetryDelayMs * 2 ** (attempt - 1);
      attempt += 1;
      const keepGoing = await sleepForRetry(delayMs, signal);
      if (!keepGoing) return;
    }
  }
}
