import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { DEFAULT_FEED_BASE_URL, validateFeedUrl } from "./url.mjs";
import { parseLocalmodelsVersion } from "./version.mjs";

export const FETCH_TIMEOUT_MS = 30_000;

function readLocalArtifacts(dir, names) {
  const out = {};
  for (const name of names) {
    const fullPath = path.join(dir, name);
    if (!existsSync(fullPath)) {
      throw new Error(`Missing release artifact: ${fullPath}`);
    }
    out[name] = readFileSync(fullPath);
  }
  return out;
}

export async function fetchArtifactBytes(url, fetchImpl = globalThis.fetch) {
  let response;
  try {
    response = await fetchImpl(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to fetch ${url}: ${message}`, { cause: error });
  }
  if (!response.ok) {
    throw new Error(
      `Failed to fetch ${url}: HTTP ${response.status} ${response.statusText}`.trim(),
    );
  }
  return Buffer.from(await response.arrayBuffer());
}

async function loadNamedArtifacts(
  names,
  {
    version,
    feedBaseUrl = DEFAULT_FEED_BASE_URL,
    fetchImpl = globalThis.fetch,
  },
) {
  parseLocalmodelsVersion(version);

  const resolved = validateFeedUrl(feedBaseUrl, "--feed-base-url");
  if (resolved.filePath !== undefined) {
    const dir = path.join(resolved.filePath, version);
    return { files: readLocalArtifacts(dir, names), sourceLabel: dir };
  }
  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch is unavailable in this Node runtime");
  }

  const prefix = `${resolved.url.replace(/\/+$/, "")}/${version}`;
  const buffers = await Promise.all(
    names.map((name) => fetchArtifactBytes(`${prefix}/${name}`, fetchImpl)),
  );
  const files = {};
  names.forEach((name, idx) => {
    files[name] = buffers[idx];
  });
  return { files, sourceLabel: prefix };
}

export async function loadManifestArtifacts(options) {
  const { files, sourceLabel } = await loadNamedArtifacts(
    ["manifest.json", "manifest.json.sig"],
    options,
  );
  return {
    manifestBytes: files["manifest.json"],
    manifestSignature: files["manifest.json.sig"].toString("utf8"),
    sourceLabel,
  };
}

export async function loadReleaseArtifacts(options) {
  const { files, sourceLabel } = await loadNamedArtifacts(
    [
      "manifest.json",
      "manifest.json.sig",
      "release.json",
      "stack.sh",
      "stack.ps1",
    ],
    options,
  );
  return {
    manifestBytes: files["manifest.json"],
    manifestSignature: files["manifest.json.sig"].toString("utf8"),
    releaseJsonText: files["release.json"].toString("utf8"),
    stackShBytes: files["stack.sh"],
    stackPs1Bytes: files["stack.ps1"],
    sourceLabel,
  };
}
