import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { nonPublicUrlReason } from "../check-localmodels-kit-downloads.mjs";
import { DEFAULT_FEED_BASE_URL } from "./url.mjs";
import { parseLocalmodelsVersion } from "./version.mjs";

const FETCH_TIMEOUT_MS = 30_000;

function isLoopbackHost(hostname) {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized.endsWith(".localhost")
  );
}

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

async function fetchArtifactBytes(url, fetchImpl) {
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

  let parsedBase;
  try {
    parsedBase = new URL(feedBaseUrl);
  } catch {
    throw new Error(`Invalid --feed-base-url: ${feedBaseUrl}`);
  }
  if (parsedBase.protocol === "file:") {
    const dir = path.join(fileURLToPath(parsedBase), version);
    return { files: readLocalArtifacts(dir, names), sourceLabel: dir };
  }
  if (parsedBase.protocol === "http:") {
    if (!isLoopbackHost(parsedBase.hostname)) {
      throw new Error(
        `Refusing non-loopback HTTP --feed-base-url "${feedBaseUrl}": use public HTTPS, file:, or loopback HTTP`,
      );
    }
  } else if (parsedBase.protocol === "https:") {
    const reason = nonPublicUrlReason(feedBaseUrl, { allowLoopback: true });
    if (reason) {
      throw new Error(`Refusing --feed-base-url "${feedBaseUrl}": ${reason}`);
    }
  } else {
    throw new Error(
      `Refusing unsupported --feed-base-url "${feedBaseUrl}": use https:, file:, or loopback http:`,
    );
  }
  if (parsedBase.search || parsedBase.hash) {
    throw new Error(
      `--feed-base-url must not contain query or fragment: ${feedBaseUrl}`,
    );
  }
  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch is unavailable in this Node runtime");
  }

  const prefix = `${feedBaseUrl.replace(/\/+$/, "")}/${version}`;
  const buffers = await Promise.all(
    names.map((name) => fetchArtifactBytes(`${prefix}/${name}`, fetchImpl)),
  );
  const files = {};
  names.forEach((name, idx) => {
    files[name] = buffers[idx];
  });
  return { files, sourceLabel: prefix };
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
