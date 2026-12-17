import { publicHttpsUrlReason, safeRelativeKitPath } from "./url.mjs";
import {
  isPlainObject,
  isValidSemver,
  readPositiveSafeInteger,
} from "./version.mjs";

export const MAX_KIT_ARCHIVE_BYTES = 5 * 1024 ** 3;
export const MAX_KIT_MIRRORS = 4;
export const SUPPORTED_ARCHIVE_LAYOUT_V1 = "npm-package-v1";
export const SUPPORTED_ARCHIVE_LAYOUT_V2 = "npm-package-v2";

const HEX40_PATTERN = /^[a-f0-9]{40}$/;
const HEX64_PATTERN = /^[a-f0-9]{64}$/;

const COMPATIBILITY_ERROR_CODES = new Set([
  "incompatible_cli_contract",
  "incompatible_archive_layout",
  "incompatible_linger_version",
  "incompatible_daemon_version",
  "incompatible_catalog_limit",
  "incompatible_disk_schema",
  "incompatible_http_contract",
  "incompatible_runtime_baseline",
  "unsupported_target",
]);

export class KitManifestError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = "KitManifestError";
    this.code = code;
  }
}

export function isKitCompatibilityError(error) {
  return (
    error instanceof KitManifestError &&
    COMPATIBILITY_ERROR_CODES.has(error.code)
  );
}

function assertPublicHttps(raw, label) {
  const reason = publicHttpsUrlReason(raw);
  if (reason) {
    throw new KitManifestError("invalid_kit", `${label}: ${reason}`);
  }
}

function parseMirrors(raw, label) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_KIT_MIRRORS) {
    throw new KitManifestError(
      "invalid_kit",
      `${label} must be an array of at most ${MAX_KIT_MIRRORS} URLs`,
    );
  }
  const mirrors = [];
  for (const url of raw) {
    if (typeof url !== "string") {
      throw new KitManifestError(
        "invalid_kit",
        `${label} url must be a string`,
      );
    }
    assertPublicHttps(url, `${label} url`);
    mirrors.push(url);
  }
  return mirrors.length > 0 ? mirrors : undefined;
}

function assertHexField(value, pattern, label) {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new KitManifestError(
      "invalid_kit",
      `${label} has invalid hex digest`,
    );
  }
}

function parsePythonRuntime(target, raw) {
  if (!isPlainObject(raw)) {
    throw new KitManifestError(
      "invalid_kit",
      "kit pythonRuntime must be an object",
    );
  }
  const expectedPkg = `@simplexai/localmodels-python-${target}`;
  if (raw.package !== expectedPkg) {
    throw new KitManifestError(
      "invalid_kit",
      `kit pythonRuntime package "${String(raw.package ?? "")}" does not match "${expectedPkg}"`,
    );
  }
  if (!isValidSemver(raw.version)) {
    throw new KitManifestError(
      "invalid_kit",
      "kit pythonRuntime.version must be semver",
    );
  }
  assertPublicHttps(raw.url, "kit pythonRuntime url");
  const mirrors = parseMirrors(raw.mirrors, "kit pythonRuntime mirror");
  assertHexField(raw.sha256, HEX64_PATTERN, "kit pythonRuntime.sha256");
  assertHexField(
    raw.manifestSha256,
    HEX64_PATTERN,
    "kit pythonRuntime.manifestSha256",
  );
  const bytes = readPositiveSafeInteger(raw.bytes);
  if (bytes === undefined || bytes > MAX_KIT_ARCHIVE_BYTES) {
    throw new KitManifestError(
      "invalid_kit",
      "kit pythonRuntime.bytes out of bounds",
    );
  }
  if (!safeRelativeKitPath(raw.python)) {
    throw new KitManifestError(
      "invalid_kit",
      "kit pythonRuntime.python path is invalid",
    );
  }
  return {
    package: raw.package,
    version: raw.version,
    url: raw.url,
    ...(mirrors ? { mirrors } : {}),
    sha256: raw.sha256,
    bytes,
    manifestSha256: raw.manifestSha256,
    python: raw.python,
  };
}

export function parseKitTargetEntry(target, raw, archiveLayout) {
  if (!isPlainObject(raw)) {
    throw new KitManifestError("invalid_kit", "kit entry must be an object");
  }
  assertPublicHttps(raw.url, "kit url");
  const mirrors = parseMirrors(raw.mirrors, "kit mirror");
  assertHexField(raw.sha256, HEX64_PATTERN, "kit sha256");
  assertHexField(raw.manifestSha256, HEX64_PATTERN, "kit manifestSha256");
  assertHexField(raw.sourceCommit, HEX40_PATTERN, "kit sourceCommit");
  const bytes = readPositiveSafeInteger(raw.bytes);
  if (bytes === undefined || bytes > MAX_KIT_ARCHIVE_BYTES) {
    throw new KitManifestError("invalid_kit", "kit bytes out of bounds");
  }
  let pythonRuntime;
  if (archiveLayout === SUPPORTED_ARCHIVE_LAYOUT_V2) {
    if (raw.pythonRuntime === undefined) {
      throw new KitManifestError(
        "invalid_kit",
        `archiveLayout "${SUPPORTED_ARCHIVE_LAYOUT_V2}" requires pythonRuntime for "${target}"`,
      );
    }
    pythonRuntime = parsePythonRuntime(target, raw.pythonRuntime);
  } else if (archiveLayout === SUPPORTED_ARCHIVE_LAYOUT_V1) {
    if (raw.pythonRuntime !== undefined) {
      throw new KitManifestError(
        "invalid_kit",
        `kit pythonRuntime is not allowed for archiveLayout "${archiveLayout}"`,
      );
    }
  } else if (raw.pythonRuntime !== undefined) {
    pythonRuntime = parsePythonRuntime(target, raw.pythonRuntime);
  }
  return {
    url: raw.url,
    ...(mirrors ? { mirrors } : {}),
    sha256: raw.sha256,
    bytes,
    sourceCommit: raw.sourceCommit,
    manifestSha256: raw.manifestSha256,
    ...(pythonRuntime ? { pythonRuntime } : {}),
  };
}
