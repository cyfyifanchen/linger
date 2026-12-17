import { SUPPORTED_ARCHIVE_LAYOUT_V2 } from "./kit-parse.mjs";
import {
  validateLocalmodelsManifestCompatibility,
  verifyLocalmodelsManifestV2,
} from "./manifest.mjs";
import { validateCanonicalKitUrls } from "./url.mjs";
import { isValidSemver, parseLocalmodelsVersion } from "./version.mjs";

export const PIN_CLI_CONTRACT_MAJOR = 4;
export const PIN_ARCHIVE_LAYOUT = SUPPORTED_ARCHIVE_LAYOUT_V2;
export const REQUIRED_DESKTOP_TARGETS = [
  "darwin-arm64",
  "linux-x64",
  "win32-x64",
];

const REQUIRED_RUNTIMES = ["codex", "claude", "pi"];

export function verifySignedPinManifest(rawBytes, signature, options = {}) {
  const {
    expectedVersion,
    allowPrerelease = false,
    lingerVersion,
    daemonVersion,
    publicKeys,
    requiredTargets = REQUIRED_DESKTOP_TARGETS,
    minimumRuntimeBaselines,
  } = options;
  const manifest = verifyLocalmodelsManifestV2(rawBytes, signature, {
    publicKeys,
  });
  validateLocalmodelsManifestCompatibility(manifest, {
    lingerVersion,
    daemonVersion,
    allowMissingLingerVersion: lingerVersion === undefined,
    allowMissingDaemonVersion: daemonVersion === undefined,
    minimumRuntimeBaselines,
  });

  const parsedVersion = parseLocalmodelsVersion(manifest.version);
  if (expectedVersion !== undefined) {
    const expected = parseLocalmodelsVersion(expectedVersion);
    if (
      manifest.version !== expected.version ||
      manifest.npmVersion !== expected.npmVersion
    ) {
      throw new Error(
        `Signed manifest version "${manifest.version}" does not match requested "${expected.version}"`,
      );
    }
  }
  if (
    !allowPrerelease &&
    (parsedVersion.isPrerelease || manifest.channel !== "stable")
  ) {
    throw new Error(
      `Manifest version "${manifest.version}" (channel "${manifest.channel}") requires --allow-prerelease`,
    );
  }

  const cliMajor = Number.parseInt(
    manifest.compatibility.cliContract.split(".")[0],
    10,
  );
  if (cliMajor !== PIN_CLI_CONTRACT_MAJOR) {
    throw new Error(
      `Pin policy requires cliContract major ${PIN_CLI_CONTRACT_MAJOR}, got "${manifest.compatibility.cliContract}"`,
    );
  }
  if (manifest.compatibility.archiveLayout !== PIN_ARCHIVE_LAYOUT) {
    throw new Error(
      `Pin policy requires archiveLayout "${PIN_ARCHIVE_LAYOUT}", got "${manifest.compatibility.archiveLayout}"`,
    );
  }

  for (const rt of REQUIRED_RUNTIMES) {
    if (!isValidSemver(manifest.runtimeVersions[rt])) {
      throw new Error(`Signed manifest missing valid runtimeVersions.${rt}`);
    }
    if (!isValidSemver(manifest.runtimeBaselines[rt])) {
      throw new Error(`Signed manifest missing valid runtimeBaselines.${rt}`);
    }
  }
  for (const target of requiredTargets) {
    if (!Object.prototype.hasOwnProperty.call(manifest.kits, target)) {
      throw new Error(
        `Signed manifest missing required kit target "${target}"`,
      );
    }
  }
  const urlErrors = validateCanonicalKitUrls(manifest, requiredTargets);
  if (urlErrors.length > 0) {
    throw new Error(
      `Signed manifest pin URL policy failed:\n- ${urlErrors.join("\n- ")}`,
    );
  }
  return manifest;
}
