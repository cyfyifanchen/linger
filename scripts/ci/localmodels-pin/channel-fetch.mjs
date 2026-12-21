import { existsSync, readFileSync } from "node:fs";

import { fetchArtifactBytes } from "./fetch.mjs";
import { DEFAULT_FEED_BASE_URL, validateFeedUrl } from "./url.mjs";

export const NEXT_CHANNEL_RELATIVE_PATH = "channels/v4/next/manifest.json";
export const DEFAULT_NEXT_CHANNEL_URL = `${DEFAULT_FEED_BASE_URL}/${NEXT_CHANNEL_RELATIVE_PATH}`;

const MAX_SIGNATURE_BYTES = 4096;
const FORBIDDEN_STABLE_CHANNEL_RE =
  /(?:^|\/)channels\/(?:v\d+\/)?stable(?:\/|$)/i;

function assertNotStableChannelPath(pathname, rawUrl) {
  if (FORBIDDEN_STABLE_CHANNEL_RE.test(pathname.replace(/\\/g, "/"))) {
    throw new Error(
      `Refusing stable channel URL "${rawUrl}": polling must target channels/v4/next, never stable`,
    );
  }
}

export function resolveChannelUrl({
  channelUrl,
  feedBaseUrl = DEFAULT_FEED_BASE_URL,
} = {}) {
  const rawUrl =
    channelUrl !== undefined
      ? String(channelUrl).trim()
      : `${String(feedBaseUrl).trim().replace(/\/+$/, "")}/${NEXT_CHANNEL_RELATIVE_PATH}`;
  const resolved = validateFeedUrl(rawUrl, "channel URL");
  assertNotStableChannelPath(
    resolved.filePath ?? resolved.parsed.pathname,
    resolved.url,
  );
  return resolved;
}

export async function loadChannelManifest({
  channelUrl,
  feedBaseUrl = DEFAULT_FEED_BASE_URL,
  fetchImpl = globalThis.fetch,
} = {}) {
  const resolved = resolveChannelUrl({ channelUrl, feedBaseUrl });
  if (resolved.filePath !== undefined) {
    const sigPath = `${resolved.filePath}.sig`;
    if (!existsSync(resolved.filePath)) {
      throw new Error(`Missing channel manifest: ${resolved.filePath}`);
    }
    if (!existsSync(sigPath)) {
      throw new Error(`Missing channel manifest signature: ${sigPath}`);
    }
    const manifestBytes = readFileSync(resolved.filePath);
    const sigBytes = readFileSync(sigPath);
    if (sigBytes.length > MAX_SIGNATURE_BYTES) {
      throw new Error(
        `Channel manifest signature exceeds ${MAX_SIGNATURE_BYTES} bytes`,
      );
    }
    return {
      channelUrl: resolved.url,
      manifestBytes,
      manifestSignature: sigBytes.toString("utf8"),
    };
  }
  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch is unavailable in this Node runtime");
  }
  const [manifestBytes, sigBytes] = await Promise.all([
    fetchArtifactBytes(resolved.url, fetchImpl),
    fetchArtifactBytes(`${resolved.url}.sig`, fetchImpl),
  ]);
  if (sigBytes.length > MAX_SIGNATURE_BYTES) {
    throw new Error(
      `Channel manifest signature exceeds ${MAX_SIGNATURE_BYTES} bytes`,
    );
  }
  return {
    channelUrl: resolved.url,
    manifestBytes,
    manifestSignature: sigBytes.toString("utf8"),
  };
}
