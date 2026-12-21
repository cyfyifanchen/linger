import { canonicalLfBytes, sha256Hex } from "../../sync-install-stack-pin.mjs";
import {
  checkFieldMatches,
  checkReleaseLaunchers,
  checkReleaseRuntimes,
  checkRuntimeObject,
} from "./launcher-check.mjs";
import {
  PIN_ARCHIVE_LAYOUT,
  REQUIRED_DESKTOP_TARGETS,
  verifySignedPinManifest,
} from "./pin-policy.mjs";
import { STACK_PS1_TARGETS, STACK_SH_TARGETS } from "./stack-scripts.mjs";
import { CANONICAL_RELEASE_BASE_URL, publicHttpsUrlReason } from "./url.mjs";
import {
  isPlainObject,
  parseLocalmodelsVersion,
  readPositiveSafeInteger,
} from "./version.mjs";

function checkKitEntry(target, relKit, mKit, manifest, rawRt, errors) {
  const bytes = readPositiveSafeInteger(relKit.bytes ?? relKit.size);
  checkFieldMatches(
    `release.json kits.${target}`,
    [
      ["sha256", relKit.sha256, mKit.sha256],
      ["manifestSha256", relKit.manifestSha256, mKit.manifestSha256],
      ["bytes", bytes, mKit.bytes],
      ["sourceCommit", relKit.sourceCommit, mKit.sourceCommit],
    ],
    errors,
  );
  const urlReason = publicHttpsUrlReason(relKit.url);
  if (urlReason) {
    errors.push(`release.json kits.${target}.url: ${urlReason}`);
  } else {
    const p = new URL(relKit.url).pathname;
    const okNpm = p.endsWith(
      `/localmodels-${target}-${manifest.npmVersion}.tgz`,
    );
    const okCdn = p.endsWith(`/${manifest.version}/${target}.tgz`);
    if (!okNpm && !okCdn)
      errors.push(`release.json kits.${target}.url mismatch`);
  }
  const rt = relKit.pythonRuntime;
  if (!isPlainObject(rt)) {
    errors.push(`release.json kits.${target}.pythonRuntime is missing`);
  } else {
    checkRuntimeObject(
      `release.json kits.${target}.pythonRuntime`,
      rt,
      mKit.pythonRuntime,
      errors,
    );
    if (rt.python !== mKit.pythonRuntime.python) {
      errors.push(`release.json kits.${target}.pythonRuntime.python disagrees`);
    }
  }
  if (rawRt?.[target] !== undefined) {
    checkRuntimeObject(
      `release.json runtimes.${target}`,
      rawRt[target],
      mKit.pythonRuntime,
      errors,
    );
  }
}

function checkReleaseKits(rawRelease, manifest, targets, errors) {
  const rawRt = isPlainObject(rawRelease.runtimes)
    ? rawRelease.runtimes
    : undefined;
  if (rawRelease.runtimes !== undefined && !rawRt) {
    errors.push("release.json runtimes must be object");
  }
  if (!isPlainObject(rawRelease.kits)) {
    errors.push("release.json kits must be object");
    return;
  }
  for (const target of targets) {
    const relKit = rawRelease.kits[target];
    if (!isPlainObject(relKit))
      errors.push(`release.json missing kit "${target}"`);
    else
      checkKitEntry(
        target,
        relKit,
        manifest.kits[target],
        manifest,
        rawRt,
        errors,
      );
  }
}

export function validateReleaseBundle(input) {
  const {
    version,
    manifestBytes,
    manifestSignature,
    releaseJsonText,
    stackShBytes,
    stackPs1Bytes,
    distributionTargets = REQUIRED_DESKTOP_TARGETS,
    allowPrerelease = false,
    lingerVersion,
    daemonVersion,
    publicKeys,
  } = input;
  if (parseLocalmodelsVersion(version).isPrerelease && !allowPrerelease) {
    throw new Error(`Prerelease "${version}" requires --allow-prerelease`);
  }
  const targets = [
    ...new Set([
      ...distributionTargets,
      ...STACK_SH_TARGETS,
      ...STACK_PS1_TARGETS,
    ]),
  ].sort();
  const manifest = verifySignedPinManifest(manifestBytes, manifestSignature, {
    expectedVersion: version,
    allowPrerelease,
    lingerVersion,
    daemonVersion,
    publicKeys,
    requiredTargets: targets,
  });
  let rawRelease;
  try {
    rawRelease = JSON.parse(releaseJsonText);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`release.json invalid JSON: ${msg}`, { cause: error });
  }
  if (!isPlainObject(rawRelease))
    throw new Error("release.json must be object");

  const errors = [];
  const baseUrl = `${CANONICAL_RELEASE_BASE_URL}/${manifest.version}`;
  const actualBase =
    typeof rawRelease.baseUrl === "string"
      ? rawRelease.baseUrl.replace(/\/+$/, "")
      : "";
  checkFieldMatches(
    "release.json",
    [
      ["version", rawRelease.version, manifest.version],
      ["npmVersion", rawRelease.npmVersion, manifest.npmVersion],
      ["archiveLayout", rawRelease.archiveLayout, PIN_ARCHIVE_LAYOUT],
      ["sourceCommit", rawRelease.sourceCommit, manifest.sourceCommit],
      ["baseUrl", actualBase, baseUrl],
    ],
    errors,
  );
  checkReleaseRuntimes(rawRelease, manifest, errors);
  checkReleaseKits(rawRelease, manifest, targets, errors);

  const canonicalSh = canonicalLfBytes(stackShBytes);
  const canonicalPs1 = canonicalLfBytes(stackPs1Bytes);
  const stackShSha256 = sha256Hex(canonicalSh);
  const stackPs1Sha256 = sha256Hex(canonicalPs1);
  checkReleaseLaunchers(
    rawRelease,
    manifest,
    {
      stackShBytes: canonicalSh,
      stackShSha256,
      stackPs1Bytes: canonicalPs1,
      stackPs1Sha256,
    },
    errors,
  );
  if (errors.length > 0) {
    throw new Error(
      `Release consistency check failed for ${manifest.version}:\n- ${errors.join("\n- ")}`,
    );
  }
  return {
    version: manifest.version,
    npmVersion: manifest.npmVersion,
    channel: manifest.channel,
    keyId: manifest.keyId,
    sourceCommit: manifest.sourceCommit,
    baseUrl,
    runtimeVersions: manifest.runtimeVersions,
    runtimeBaselines: manifest.runtimeBaselines,
    kits: manifest.kits,
    manifest,
    manifestBytes: Buffer.from(manifestBytes),
    manifestSha256: sha256Hex(manifestBytes),
    manifestSignature: manifestSignature.trim(),
    stackShBytes: canonicalSh,
    stackPs1Bytes: canonicalPs1,
    stackShSha256,
    stackPs1Sha256,
  };
}
