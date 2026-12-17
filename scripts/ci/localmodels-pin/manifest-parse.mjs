import { KitManifestError, parseKitTargetEntry } from "./kit-parse.mjs";
import {
  canonicalKitNpmSemver,
  isPlainObject,
  isValidRfc3339,
  isValidSemver,
  toNpmSemver,
} from "./version.mjs";

const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const MAJOR_MINOR_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const HEX40_RE = /^[a-f0-9]{40}$/;
const TARGET_KEY_RE = /^[a-z0-9]+-[a-z0-9]+$/;

function invalid(message) {
  throw new KitManifestError("invalid_manifest", message);
}

function parseStringMap(raw, fieldName) {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) invalid(`manifest ${fieldName} must be an object`);
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string")
      invalid(`manifest ${fieldName}.${k} must be a string`);
    out[k] = v;
  }
  return out;
}

function parseCompatibility(raw) {
  if (!isPlainObject(raw)) invalid("manifest compatibility object is required");
  let maxLingerVersion = null;
  if (raw.maxLingerVersion !== undefined && raw.maxLingerVersion !== null) {
    if (typeof raw.maxLingerVersion !== "string") {
      invalid("compatibility.maxLingerVersion must be string or null");
    }
    maxLingerVersion = raw.maxLingerVersion;
  }
  if (!Number.isSafeInteger(raw.maxCatalogModels)) {
    invalid("compatibility.maxCatalogModels must be integer");
  }
  const httpContracts = {};
  if (raw.httpContracts !== undefined) {
    if (!isPlainObject(raw.httpContracts))
      invalid("compatibility.httpContracts must be object");
    for (const [k, v] of Object.entries(raw.httpContracts)) {
      if (!Number.isSafeInteger(v))
        invalid(`httpContracts.${k} must be integer`);
      httpContracts[k] = v;
    }
  }
  return {
    cliContract: typeof raw.cliContract === "string" ? raw.cliContract : "",
    archiveLayout:
      typeof raw.archiveLayout === "string" ? raw.archiveLayout : "",
    minLingerVersion:
      typeof raw.minLingerVersion === "string" ? raw.minLingerVersion : "",
    maxLingerVersion,
    minDaemonVersion:
      typeof raw.minDaemonVersion === "string" ? raw.minDaemonVersion : "",
    kitPythonMinor:
      typeof raw.kitPythonMinor === "string" ? raw.kitPythonMinor : "",
    maxCatalogModels: raw.maxCatalogModels,
    diskSchemas: parseStringMap(raw.diskSchemas, "compatibility.diskSchemas"),
    httpContracts,
  };
}

function parseOptionalMetadata(raw) {
  const out = {};
  if (raw.capabilities !== undefined) {
    if (!isPlainObject(raw.capabilities))
      invalid("manifest capabilities must be object");
    const capabilities = {};
    for (const [name, ver] of Object.entries(raw.capabilities)) {
      if (
        !name.trim() ||
        typeof ver !== "string" ||
        !MAJOR_MINOR_RE.test(ver)
      ) {
        invalid(`capability "${name}" is invalid`);
      }
      capabilities[name] = ver;
    }
    out.capabilities = capabilities;
  }
  if (raw.engines !== undefined) {
    if (!isPlainObject(raw.engines)) invalid("manifest engines must be object");
    const engines = {};
    for (const [name, eng] of Object.entries(raw.engines)) {
      const badPlatforms =
        eng?.platforms !== undefined &&
        (!Array.isArray(eng.platforms) ||
          eng.platforms.some((p) => typeof p !== "string"));
      if (
        !name.trim() ||
        !isPlainObject(eng) ||
        typeof eng.tag !== "string" ||
        !eng.tag.trim() ||
        typeof eng.version !== "string" ||
        !eng.version.trim() ||
        badPlatforms
      ) {
        invalid(`engine "${name}" is incomplete`);
      }
      engines[name] = {
        tag: eng.tag,
        version: eng.version,
        platforms: Array.isArray(eng.platforms) ? [...eng.platforms] : [],
      };
    }
    out.engines = engines;
  }
  if (raw.releaseNotes !== undefined) {
    if (!isPlainObject(raw.releaseNotes))
      invalid("manifest releaseNotes must be object");
    const releaseNotes = {};
    for (const [locale, notes] of Object.entries(raw.releaseNotes)) {
      if (!Array.isArray(notes) || notes.some((e) => typeof e !== "string")) {
        invalid(`releaseNotes "${locale}" must be string[]`);
      }
      releaseNotes[locale] = [...notes];
    }
    out.releaseNotes = releaseNotes;
  }
  return out;
}

export function parseManifestStructure(raw) {
  if (raw.channel !== "next" && raw.channel !== "stable") {
    invalid(`unsupported channel "${String(raw.channel)}"`);
  }
  if (!Number.isSafeInteger(raw.sequence) || raw.sequence < 1) {
    invalid("manifest sequence must be >= 1");
  }
  if (!isValidRfc3339(raw.publishedAt))
    invalid("manifest publishedAt must be RFC3339");
  if (typeof raw.version !== "string" || !VERSION_RE.test(raw.version)) {
    invalid("manifest version is invalid");
  }
  if (typeof raw.npmVersion !== "string" || !isValidSemver(raw.npmVersion)) {
    invalid("manifest npmVersion must be semver");
  }
  const mappedVersion = toNpmSemver(raw.version);
  if (
    !mappedVersion ||
    canonicalKitNpmSemver(mappedVersion) !==
      canonicalKitNpmSemver(raw.npmVersion)
  ) {
    invalid("manifest version does not match npmVersion");
  }
  if (
    typeof raw.sourceCommit !== "string" ||
    !HEX40_RE.test(raw.sourceCommit)
  ) {
    invalid("manifest sourceCommit must be 40 lowercase hex");
  }
  const compatibility = parseCompatibility(raw.compatibility);
  const r = raw.rollout;
  if (
    !isPlainObject(r) ||
    !Number.isSafeInteger(r.percent) ||
    r.percent < 0 ||
    r.percent > 100 ||
    typeof r.salt !== "string" ||
    !r.salt.trim() ||
    r.salt.length > 128
  ) {
    invalid("manifest rollout percent or salt is invalid");
  }
  if (!isPlainObject(raw.kits) || Object.keys(raw.kits).length === 0) {
    invalid("manifest kits map must be non-empty");
  }
  const kits = {};
  for (const [target, entry] of Object.entries(raw.kits)) {
    if (!TARGET_KEY_RE.test(target)) {
      throw new KitManifestError(
        "invalid_kit",
        `invalid kit target key "${target}"`,
      );
    }
    kits[target] = parseKitTargetEntry(
      target,
      entry,
      compatibility.archiveLayout,
    );
  }
  return {
    schema: 2,
    keyId: raw.keyId,
    channel: raw.channel,
    sequence: raw.sequence,
    publishedAt: raw.publishedAt,
    version: raw.version,
    npmVersion: raw.npmVersion,
    sourceCommit: raw.sourceCommit,
    compatibility,
    ...parseOptionalMetadata(raw),
    rollout: { percent: r.percent, salt: r.salt },
    runtimeVersions: parseStringMap(raw.runtimeVersions, "runtimeVersions"),
    runtimeBaselines: parseStringMap(raw.runtimeBaselines, "runtimeBaselines"),
    kits,
  };
}
