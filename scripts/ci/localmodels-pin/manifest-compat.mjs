import {
  KitManifestError,
  SUPPORTED_ARCHIVE_LAYOUT_V1,
  SUPPORTED_ARCHIVE_LAYOUT_V2,
  parseKitTargetEntry,
} from "./kit-parse.mjs";
import { compareSemver, isValidSemver } from "./version.mjs";

export const DEFAULT_MAX_CATALOG_MODELS = 1024;

const REQUIRED_DISK_SCHEMAS = Object.freeze({
  runtimeIndex: "localmodels.runtime-index/v1",
  libraryStatus: "localmodels.library-status/v1",
  libraryJob: "localmodels.library-job/v1",
  speechStatus: "localmodels.speech-status/v1",
  ttsStatus: "localmodels.tts-status/v1",
});
const REQUIRED_HTTP_CONTRACTS = Object.freeze({
  speechSidecar: 1,
  ttsSidecar: 1,
});
const MAJOR_MINOR_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function fail(code, message) {
  throw new KitManifestError(code, message);
}

function validateVersionRanges(compat, options) {
  if (!isValidSemver(compat.minLingerVersion)) {
    fail("incompatible_linger_version", "minLingerVersion must be semver");
  }
  if (compat.maxLingerVersion !== null) {
    if (!isValidSemver(compat.maxLingerVersion)) {
      fail("incompatible_linger_version", "maxLingerVersion must be semver");
    }
    if (compareSemver(compat.maxLingerVersion, compat.minLingerVersion) < 0) {
      fail(
        "incompatible_linger_version",
        "maxLingerVersion < minLingerVersion",
      );
    }
  }
  const lingerVer = options.lingerVersion?.trim() ?? "";
  if (!lingerVer) {
    if (!options.allowMissingLingerVersion) {
      fail("incompatible_linger_version", "current Linger version is missing");
    }
  } else {
    if (!isValidSemver(lingerVer)) {
      fail(
        "incompatible_linger_version",
        `Linger "${lingerVer}" invalid semver`,
      );
    }
    if (compareSemver(lingerVer, compat.minLingerVersion) < 0) {
      fail(
        "incompatible_linger_version",
        `Linger ${lingerVer} < ${compat.minLingerVersion}`,
      );
    }
    if (
      compat.maxLingerVersion !== null &&
      compareSemver(lingerVer, compat.maxLingerVersion) > 0
    ) {
      fail(
        "incompatible_linger_version",
        `Linger ${lingerVer} > ${compat.maxLingerVersion}`,
      );
    }
  }
  if (!isValidSemver(compat.minDaemonVersion)) {
    fail("incompatible_daemon_version", "minDaemonVersion must be semver");
  }
  const daemonVer = options.daemonVersion?.trim() ?? "";
  if (!daemonVer && !options.allowMissingDaemonVersion) {
    fail("incompatible_daemon_version", "current Daemon version is missing");
  }
  if (daemonVer && !isValidSemver(daemonVer)) {
    fail(
      "incompatible_daemon_version",
      `current Daemon version "${daemonVer}" is not valid semver`,
    );
  }
  if (daemonVer && compareSemver(daemonVer, compat.minDaemonVersion) < 0) {
    fail(
      "incompatible_daemon_version",
      `Daemon ${daemonVer} < ${compat.minDaemonVersion}`,
    );
  }
}

export function validateLocalmodelsManifestCompatibility(
  manifest,
  options = {},
) {
  const compat = manifest.compatibility;
  const cliMatch = MAJOR_MINOR_RE.exec(compat.cliContract.trim());
  const cliMajor = cliMatch ? Number.parseInt(cliMatch[1], 10) : Number.NaN;
  if (!cliMatch || (cliMajor !== 3 && cliMajor !== 4)) {
    fail(
      "incompatible_cli_contract",
      `cliContract "${compat.cliContract}" unsupported`,
    );
  }
  if (
    compat.archiveLayout !== SUPPORTED_ARCHIVE_LAYOUT_V1 &&
    compat.archiveLayout !== SUPPORTED_ARCHIVE_LAYOUT_V2
  ) {
    fail(
      "incompatible_archive_layout",
      `archiveLayout "${compat.archiveLayout}" unsupported`,
    );
  }
  if (!MAJOR_MINOR_RE.test(compat.kitPythonMinor)) {
    fail(
      "invalid_manifest",
      `kitPythonMinor "${compat.kitPythonMinor}" invalid`,
    );
  }
  validateVersionRanges(compat, options);

  const capLimit =
    options.maxCatalogModelsCap > 0
      ? options.maxCatalogModelsCap
      : DEFAULT_MAX_CATALOG_MODELS;
  if (compat.maxCatalogModels < 1 || compat.maxCatalogModels > capLimit) {
    fail(
      "incompatible_catalog_limit",
      `maxCatalogModels outside [1, ${capLimit}]`,
    );
  }
  for (const [k, want] of Object.entries(REQUIRED_DISK_SCHEMAS)) {
    if (compat.diskSchemas[k] !== want) {
      fail("incompatible_disk_schema", `diskSchemas.${k} must be "${want}"`);
    }
  }
  for (const [k, want] of Object.entries(REQUIRED_HTTP_CONTRACTS)) {
    if (compat.httpContracts[k] !== want) {
      fail("incompatible_http_contract", `httpContracts.${k} must be ${want}`);
    }
  }
  for (const [rt, minVer] of Object.entries(
    options.minimumRuntimeBaselines ?? {},
  )) {
    const base = manifest.runtimeBaselines[rt];
    const ver = manifest.runtimeVersions[rt];
    if (!base || !isValidSemver(base) || compareSemver(base, minVer) < 0) {
      fail(
        "incompatible_runtime_baseline",
        `runtimeBaselines.${rt} < ${minVer}`,
      );
    }
    if (!ver || !isValidSemver(ver) || compareSemver(ver, minVer) < 0) {
      fail(
        "incompatible_runtime_baseline",
        `runtimeVersions.${rt} < ${minVer}`,
      );
    }
  }
  const target = options.target?.trim();
  if (!target) return undefined;
  const kit = Object.prototype.hasOwnProperty.call(manifest.kits, target)
    ? manifest.kits[target]
    : undefined;
  if (!kit) fail("unsupported_target", `missing kit for target "${target}"`);
  return parseKitTargetEntry(target, kit, compat.archiveLayout);
}
