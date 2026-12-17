import { createPublicKey, verify, type KeyObject } from "node:crypto";

import { isSafeRelativePath } from "./release-descriptor.js";

export const APP_MANIFEST_SCHEMA_VERSION = 3;

// Pinned Desktop release Ed25519 signing key (SPKI DER base64 + PEM).
// Single TypeScript source of truth shared by apps/desktop update-manifest.ts
// and packages/local-installation localmodels-active.ts (kept in lockstep with
// DefaultDesktopUpdatePublicKeySPKIBase64 in kit_manifest.go).
export const DESKTOP_UPDATE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA985QJ8UAvzK0ZLPW6YPaIkiCS2A+qPbEaZvi0aAccR4=
-----END PUBLIC KEY-----`;
export const DESKTOP_UPDATE_PUBLIC_KEY_SPKI_BASE64 =
  DESKTOP_UPDATE_PUBLIC_KEY_PEM.replace(
    /-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s+/g,
    "",
  );

export const DESKTOP_APP_VERSION_PATTERN =
  /^\d+\.\d+\.\d+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;
export const CLI_CONTRACT_MAJOR_MINOR_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const TOOL_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
export const RUNTIME_PACKAGE_PATTERN =
  /^@simplexai\/localmodels-python-[a-z0-9]+-[a-z0-9]+$/;
export const HEX40_PATTERN = /^[0-9a-f]{40}$/;
export const HEX64_PATTERN = /^[0-9a-f]{64}$/;

const STRICT_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_DESKTOP_APP_MANIFEST_BYTES = 256 * 1024;
const MAX_EXTERNAL_ARCHIVE_BYTES = 5 * 1024 ** 3;
const MAX_EXTERNAL_MIRRORS = 4;

export type DesktopAppManifestErrorCode =
  | "manifest_too_large"
  | "invalid_json"
  | "unknown_key_id"
  | "invalid_signature"
  | "unsupported_schema"
  | "invalid_manifest"
  | "incompatible_cli_contract"
  | "incompatible_linger_version"
  | "incompatible_runtime_baseline"
  | "unsupported_target"
  | "invalid_kit";

export class DesktopAppManifestError extends Error {
  readonly code: DesktopAppManifestErrorCode;

  constructor(code: DesktopAppManifestErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "DesktopAppManifestError";
    this.code = code;
  }
}

export interface VerifiedDesktopAppPythonRuntime {
  readonly package: string;
  readonly version: string;
  readonly url: string;
  readonly mirrors?: string[];
  readonly sha256: string;
  readonly bytes: number;
  readonly manifestSha256: string;
  readonly python: string;
}

export interface VerifiedDesktopAppLocalmodelsTarget {
  readonly appVersion: string;
  readonly channel: "stable" | "beta" | "canary";
  readonly publishedAt: string;
  readonly minShellVersion: string;
  readonly maxShellVersion?: string;
  readonly target: string;
  readonly kitVersion: string;
  readonly sourceCommit: string;
  readonly cliContract: string;
  readonly url: string;
  readonly mirrors?: string[];
  readonly sha256: string;
  readonly bytes: number;
  readonly manifestSha256: string;
  readonly runtimeVersions: Record<string, string>;
  readonly runtimeBaselines: Record<string, string>;
  readonly pythonRuntime?: VerifiedDesktopAppPythonRuntime;
}

export interface VerifyDesktopAppLocalmodelsOptions {
  readonly desktopPublicKey?: KeyObject | string;
  readonly target: string;
  readonly lingerVersion?: string;
  readonly allowMissingLingerVersion?: boolean;
  readonly supportedCliContractMajors: readonly number[];
  readonly minimumRuntimeBaselines: Readonly<Record<string, string>>;
  readonly managedHarnessRuntimes: readonly string[];
  readonly isValidSemver: (value: string) => boolean;
  readonly compareSemver: (a: string, b: string) => -1 | 0 | 1;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function resolveDesktopUpdatePublicKey(
  keySpec: KeyObject | string = DESKTOP_UPDATE_PUBLIC_KEY_PEM,
): KeyObject {
  if (typeof keySpec !== "string") {
    return keySpec;
  }
  const trimmed = keySpec.trim();
  if (!trimmed) {
    throw new DesktopAppManifestError(
      "unknown_key_id",
      "desktop update Ed25519 public key is empty",
    );
  }
  try {
    if (trimmed.includes("-----BEGIN PUBLIC KEY-----")) {
      return createPublicKey(trimmed);
    }
    const der = Buffer.from(trimmed, "base64");
    return createPublicKey({ key: der, format: "der", type: "spki" });
  } catch {
    throw new DesktopAppManifestError(
      "unknown_key_id",
      "desktop update Ed25519 public key is invalid",
    );
  }
}

function decodeStrictEd25519Signature(signature: string): Buffer {
  const trimmed = signature.trim();
  if (
    !trimmed ||
    trimmed.length % 4 !== 0 ||
    !STRICT_BASE64_PATTERN.test(trimmed)
  ) {
    throw new DesktopAppManifestError(
      "invalid_signature",
      "manifest signature must be valid base64",
    );
  }
  const bytes = Buffer.from(trimmed, "base64");
  if (bytes.length !== 64) {
    throw new DesktopAppManifestError(
      "invalid_signature",
      `manifest signature must decode to 64 bytes (got ${bytes.length})`,
    );
  }
  return bytes;
}

export function verifyDesktopAppManifestSignatureAndParseJson(
  rawInput: Uint8Array | string,
  signature: string,
  publicKey: KeyObject | string = DESKTOP_UPDATE_PUBLIC_KEY_PEM,
): unknown {
  const rawBytes =
    typeof rawInput === "string"
      ? Buffer.from(rawInput, "utf8")
      : Buffer.from(rawInput);
  if (
    rawBytes.length === 0 ||
    rawBytes.length > MAX_DESKTOP_APP_MANIFEST_BYTES
  ) {
    throw new DesktopAppManifestError(
      "manifest_too_large",
      `app manifest size must be between 1 and ${MAX_DESKTOP_APP_MANIFEST_BYTES} bytes`,
    );
  }
  const pubKey = resolveDesktopUpdatePublicKey(publicKey);
  const sigBytes = decodeStrictEd25519Signature(signature);
  if (!verify(null, rawBytes, pubKey, sigBytes)) {
    throw new DesktopAppManifestError(
      "invalid_signature",
      "app manifest Ed25519 signature verification failed",
    );
  }
  try {
    return JSON.parse(rawBytes.toString("utf8")) as unknown;
  } catch {
    throw new DesktopAppManifestError(
      "invalid_json",
      "app manifest is not valid JSON",
    );
  }
}

export function isValidHttpsExternalUrl(raw: string): boolean {
  if (!raw || raw.trim() !== raw) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    parsed.hostname.length > 0 &&
    !parsed.username &&
    !parsed.password
  );
}

export function validateHttpsExternalArtifactUrl(
  raw: unknown,
  label = "artifact url",
): string {
  if (typeof raw !== "string" || !isValidHttpsExternalUrl(raw)) {
    throw new DesktopAppManifestError(
      "invalid_kit",
      `${label} must be a valid https URL without embedded credentials`,
    );
  }
  return raw;
}

function validateExternalMirrors(
  rawMirrors: unknown,
  label: string,
): string[] | undefined {
  if (rawMirrors === undefined) {
    return undefined;
  }
  if (!Array.isArray(rawMirrors) || rawMirrors.length > MAX_EXTERNAL_MIRRORS) {
    throw new DesktopAppManifestError(
      "invalid_kit",
      `${label} mirrors must be an array within limit`,
    );
  }
  return rawMirrors.map((entry) =>
    validateHttpsExternalArtifactUrl(entry, `${label} mirror`),
  );
}

function parseNonEmptyStringMap(value: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!isPlainRecord(value)) {
    return result;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string" && entry.trim()) {
      result[key] = entry.trim();
    }
  }
  return result;
}

function validateDesktopEnvelope(
  parsed: unknown,
  options: VerifyDesktopAppLocalmodelsOptions,
): {
  readonly doc: Record<string, unknown>;
  readonly appVersion: string;
  readonly channel: "stable" | "beta" | "canary";
  readonly minShellVersion: string;
  readonly maxShellVersion?: string;
  readonly publishedAt: string;
} {
  if (!isPlainRecord(parsed)) {
    throw new DesktopAppManifestError(
      "invalid_json",
      "app manifest must be a JSON object",
    );
  }
  if (parsed.schema !== APP_MANIFEST_SCHEMA_VERSION) {
    throw new DesktopAppManifestError(
      "unsupported_schema",
      `unsupported app manifest schema "${String(parsed.schema)}"`,
    );
  }
  const appVersion =
    typeof parsed.appVersion === "string" ? parsed.appVersion : "";
  if (!options.isValidSemver(appVersion)) {
    throw new DesktopAppManifestError(
      "invalid_manifest",
      `invalid appVersion "${appVersion}"`,
    );
  }
  if (
    parsed.channel !== "stable" &&
    parsed.channel !== "beta" &&
    parsed.channel !== "canary"
  ) {
    throw new DesktopAppManifestError(
      "invalid_manifest",
      `unsupported app manifest channel "${String(parsed.channel)}"`,
    );
  }
  const compat = isPlainRecord(parsed.compat) ? parsed.compat : undefined;
  const rawMinShell = compat?.minShellVersion;
  const minShellVersion =
    typeof rawMinShell === "string" ? rawMinShell.trim() : "";
  if (!minShellVersion || !options.isValidSemver(minShellVersion)) {
    throw new DesktopAppManifestError(
      "incompatible_linger_version",
      `app manifest minShellVersion "${minShellVersion}" must be valid semver`,
    );
  }
  // Validate maxShellVersion syntax and ordering when present, but do NOT
  // compare lingerVersion (release.appVersion) against maxShellVersion: in
  // Desktop V2 3+1 releases, maxShellVersion bounds the Electron Shell version
  // (enforced by BundleUpdater.evaluateShellCompatibility), whereas
  // LINGER_APP_VERSION advances to release.appVersion on hot updates.
  const rawMaxShell = compat?.maxShellVersion;
  if (
    rawMaxShell !== undefined &&
    rawMaxShell !== null &&
    typeof rawMaxShell !== "string"
  ) {
    throw new DesktopAppManifestError(
      "incompatible_linger_version",
      "app manifest maxShellVersion must be valid semver",
    );
  }
  const maxShellVersion =
    typeof rawMaxShell === "string" ? rawMaxShell.trim() : "";
  if (maxShellVersion) {
    if (!options.isValidSemver(maxShellVersion)) {
      throw new DesktopAppManifestError(
        "incompatible_linger_version",
        `app manifest maxShellVersion "${maxShellVersion}" must be valid semver`,
      );
    }
    if (options.compareSemver(maxShellVersion, minShellVersion) < 0) {
      throw new DesktopAppManifestError(
        "incompatible_linger_version",
        "app manifest maxShellVersion must be >= minShellVersion",
      );
    }
  }
  const lingerVersion = options.lingerVersion?.trim() ?? "";
  if (!lingerVersion) {
    if (!options.allowMissingLingerVersion) {
      throw new DesktopAppManifestError(
        "incompatible_linger_version",
        "current Linger version is missing",
      );
    }
  } else {
    if (!options.isValidSemver(lingerVersion)) {
      throw new DesktopAppManifestError(
        "incompatible_linger_version",
        `current Linger version "${lingerVersion}" is not valid semver`,
      );
    }
    if (options.compareSemver(lingerVersion, minShellVersion) < 0) {
      throw new DesktopAppManifestError(
        "incompatible_linger_version",
        `Linger ${lingerVersion} is below app manifest minShellVersion ${minShellVersion}`,
      );
    }
  }
  return {
    doc: parsed,
    appVersion,
    channel: parsed.channel,
    minShellVersion,
    ...(maxShellVersion ? { maxShellVersion } : {}),
    publishedAt:
      typeof parsed.publishedAt === "string" ? parsed.publishedAt : "",
  };
}

function validateCliContract(
  rawKit: Record<string, unknown>,
  lmBundle: Record<string, unknown>,
  supportedMajors: readonly number[],
): string {
  const cliContract =
    typeof rawKit.cliContract === "string" && rawKit.cliContract.trim()
      ? rawKit.cliContract.trim()
      : typeof lmBundle.cliContract === "string"
        ? lmBundle.cliContract.trim()
        : "";
  if (!cliContract) {
    return "";
  }
  const match = CLI_CONTRACT_MAJOR_MINOR_PATTERN.exec(cliContract);
  const major = match ? Number.parseInt(match[1]!, 10) : Number.NaN;
  if (!match || !supportedMajors.includes(major)) {
    throw new DesktopAppManifestError(
      "incompatible_cli_contract",
      `unsupported localmodels cliContract "${cliContract}"`,
    );
  }
  return cliContract;
}

function validateRuntimeBaselines(
  rawBaselines: unknown,
  options: VerifyDesktopAppLocalmodelsOptions,
): Record<string, string> {
  const runtimeBaselines = parseNonEmptyStringMap(rawBaselines);
  for (const rt of options.managedHarnessRuntimes) {
    const minVer = options.minimumRuntimeBaselines[rt]?.trim();
    const gotVer = runtimeBaselines[rt];
    if (minVer && gotVer) {
      if (
        !options.isValidSemver(gotVer) ||
        options.compareSemver(gotVer, minVer) < 0
      ) {
        throw new DesktopAppManifestError(
          "incompatible_runtime_baseline",
          `runtime baseline ${rt}="${gotVer}" is below minimum ${minVer}`,
        );
      }
    }
  }
  return runtimeBaselines;
}

function validatePythonRuntimeTarget(
  rawPy: unknown,
  target: string,
): VerifiedDesktopAppPythonRuntime | undefined {
  if (!isPlainRecord(rawPy)) {
    return undefined;
  }
  const expectedPkg = `@simplexai/localmodels-python-${target}`;
  const pyPkg = typeof rawPy.package === "string" ? rawPy.package : "";
  const pyVer = typeof rawPy.version === "string" ? rawPy.version : "";
  const pySha = typeof rawPy.sha256 === "string" ? rawPy.sha256 : "";
  const pyManifestSha =
    typeof rawPy.manifestSha256 === "string" ? rawPy.manifestSha256 : "";
  const pySize = typeof rawPy.size === "number" ? rawPy.size : -1;
  const pyExec = typeof rawPy.python === "string" ? rawPy.python : "";
  if (
    pyPkg !== expectedPkg ||
    !TOOL_VERSION_PATTERN.test(pyVer) ||
    !HEX64_PATTERN.test(pySha) ||
    !HEX64_PATTERN.test(pyManifestSha) ||
    !Number.isSafeInteger(pySize) ||
    pySize <= 0 ||
    pySize > MAX_EXTERNAL_ARCHIVE_BYTES ||
    !isSafeRelativePath(pyExec)
  ) {
    throw new DesktopAppManifestError(
      "invalid_kit",
      "localmodels-python target metadata is invalid",
    );
  }
  const url = validateHttpsExternalArtifactUrl(
    rawPy.url,
    "localmodels-python url",
  );
  const mirrors = validateExternalMirrors(rawPy.mirrors, "localmodels-python");
  return {
    package: pyPkg,
    version: pyVer,
    url,
    ...(mirrors && mirrors.length > 0 ? { mirrors } : {}),
    sha256: pySha,
    bytes: pySize,
    manifestSha256: pyManifestSha,
    python: pyExec,
  };
}

export function verifyDesktopAppManifestLocalmodelsTarget(
  rawInput: Uint8Array | string,
  signature: string,
  options: VerifyDesktopAppLocalmodelsOptions,
): VerifiedDesktopAppLocalmodelsTarget {
  const parsed = verifyDesktopAppManifestSignatureAndParseJson(
    rawInput,
    signature,
    options.desktopPublicKey ?? DESKTOP_UPDATE_PUBLIC_KEY_PEM,
  );
  const envelope = validateDesktopEnvelope(parsed, options);
  const bundles = isPlainRecord(envelope.doc.bundles)
    ? envelope.doc.bundles
    : undefined;
  const lmBundle = isPlainRecord(bundles?.localmodels)
    ? bundles.localmodels
    : undefined;
  const lmTargets = isPlainRecord(lmBundle?.targets)
    ? lmBundle.targets
    : undefined;
  const rawKit = lmTargets ? lmTargets[options.target] : undefined;
  if (!lmBundle || lmBundle.arch !== "per-target" || !isPlainRecord(rawKit)) {
    throw new DesktopAppManifestError(
      "unsupported_target",
      `app manifest has no localmodels target for "${options.target}"`,
    );
  }

  const kitVersion =
    typeof rawKit.version === "string" && rawKit.version.trim()
      ? rawKit.version.trim()
      : typeof lmBundle.version === "string"
        ? lmBundle.version.trim()
        : "";
  const sha256 = typeof rawKit.sha256 === "string" ? rawKit.sha256 : "";
  const manifestSha256 =
    typeof rawKit.manifestSha256 === "string" ? rawKit.manifestSha256 : "";
  const sourceCommit =
    typeof rawKit.sourceCommit === "string" ? rawKit.sourceCommit : "";
  const size = typeof rawKit.size === "number" ? rawKit.size : -1;
  if (
    !TOOL_VERSION_PATTERN.test(kitVersion) ||
    !HEX64_PATTERN.test(sha256) ||
    !HEX64_PATTERN.test(manifestSha256) ||
    !HEX40_PATTERN.test(sourceCommit) ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > MAX_EXTERNAL_ARCHIVE_BYTES
  ) {
    throw new DesktopAppManifestError(
      "invalid_kit",
      "localmodels target metadata has invalid version, sha256, manifestSha256, sourceCommit, or size",
    );
  }

  const url = validateHttpsExternalArtifactUrl(rawKit.url, "localmodels url");
  const mirrors = validateExternalMirrors(rawKit.mirrors, "localmodels");
  const cliContract = validateCliContract(
    rawKit,
    lmBundle,
    options.supportedCliContractMajors,
  );
  const runtimeBaselines = validateRuntimeBaselines(
    rawKit.runtimeBaselines,
    options,
  );
  const runtimeVersions = parseNonEmptyStringMap(rawKit.runtimeVersions);

  const pyBundle = isPlainRecord(bundles?.["localmodels-python"])
    ? bundles["localmodels-python"]
    : undefined;
  const pyTargets = isPlainRecord(pyBundle?.targets)
    ? pyBundle.targets
    : undefined;
  const pythonRuntime = validatePythonRuntimeTarget(
    pyTargets ? pyTargets[options.target] : undefined,
    options.target,
  );

  return {
    appVersion: envelope.appVersion,
    channel: envelope.channel,
    publishedAt: envelope.publishedAt,
    minShellVersion: envelope.minShellVersion,
    ...(envelope.maxShellVersion
      ? { maxShellVersion: envelope.maxShellVersion }
      : {}),
    target: options.target,
    kitVersion,
    sourceCommit,
    cliContract,
    url,
    ...(mirrors && mirrors.length > 0 ? { mirrors } : {}),
    sha256,
    bytes: size,
    manifestSha256,
    runtimeVersions,
    runtimeBaselines,
    ...(pythonRuntime ? { pythonRuntime } : {}),
  };
}
