import { readFileSync } from "node:fs";
import path from "node:path";

import { canonicalLfBytes, sha256Hex } from "../../sync-install-stack-pin.mjs";
import { discoverDistributionTargets, planUpdates } from "./pin-files.mjs";
import {
  STACK_PS1_PATH,
  STACK_PS1_TARGETS,
  STACK_SH_PATH,
  STACK_SH_TARGETS,
  parseStackPs1,
  parseStackSh,
} from "./stack-scripts.mjs";
import {
  CANONICAL_RELEASE_BASE_URL,
  expectedKitMirrors,
  expectedRuntimeMirrors,
} from "./url.mjs";
import { pep440ToNpmVersion, recordsEqual } from "./version.mjs";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const BOOTSTRAP_COMPARE_FIELDS = [
  "manifest",
  "inventory",
  "bytes",
  "files",
  "entries",
  "python",
  "modules",
  "rt_package",
  "rt_version",
  "rt_kit",
  "rt_manifest",
  "rt_bytes",
];

function buildSynthesizedKits(sh, ps1, allTargets, releaseBaseUrl, mismatches) {
  const kits = {};
  for (const target of allTargets) {
    const kitSha = ps1.kits[target] ?? sh.kits[target];
    const boot = ps1.bootstrap[target] ?? sh.bootstrap[target];
    if (!kitSha || !boot) {
      mismatches.push(`Missing stack pin metadata for target "${target}"`);
      continue;
    }
    const bytes = Number(boot.bytes);
    const rtBytes = Number(boot.rt_bytes);
    if (
      !SHA256_PATTERN.test(kitSha) ||
      !SHA256_PATTERN.test(boot.manifest ?? "") ||
      !SHA256_PATTERN.test(boot.rt_kit ?? "") ||
      !SHA256_PATTERN.test(boot.rt_manifest ?? "") ||
      !boot.rt_package ||
      !boot.rt_version ||
      !Number.isSafeInteger(bytes) ||
      !Number.isSafeInteger(rtBytes)
    ) {
      mismatches.push(
        `Invalid stack bootstrap metadata for target "${target}"`,
      );
      continue;
    }
    kits[target] = {
      url: `${releaseBaseUrl}/${target}.tgz`,
      mirrors: expectedKitMirrors(target, sh.npmVersion),
      sha256: kitSha,
      bytes,
      sourceCommit: sh.sourceCommit,
      manifestSha256: boot.manifest,
      pythonRuntime: {
        package: boot.rt_package,
        version: boot.rt_version,
        url: `${CANONICAL_RELEASE_BASE_URL}/python/${boot.rt_version}/${target}.tgz`,
        mirrors: expectedRuntimeMirrors(boot.rt_package, boot.rt_version),
        sha256: boot.rt_kit,
        bytes: rtBytes,
        manifestSha256: boot.rt_manifest,
        python: boot.python,
      },
    };
  }
  return kits;
}

export function checkLocalConsistency({
  root,
  distributionTargets = discoverDistributionTargets(root),
}) {
  const mismatches = [];
  const stackShBytes = canonicalLfBytes(
    readFileSync(path.join(root, STACK_SH_PATH)),
  );
  const stackPs1Bytes = canonicalLfBytes(
    readFileSync(path.join(root, STACK_PS1_PATH)),
  );
  const sh = parseStackSh(stackShBytes.toString("utf8"), STACK_SH_PATH);
  const ps1 = parseStackPs1(stackPs1Bytes.toString("utf8"), STACK_PS1_PATH);

  // Pi ships separately. All other pinned runtimes are installed by the Daemon.
  const lockPath =
    "apps/computer/local-daemon/internal/localmodels/subscription-lock.json";
  const lock = JSON.parse(readFileSync(path.join(root, lockPath), "utf8"));
  const subscriptions = { ...sh.runtimeVersions };
  delete subscriptions.pi;
  if (!recordsEqual(lock.versions ?? {}, subscriptions)) {
    mismatches.push(
      `${lockPath}: refresh versions and artifacts from the Kit runtime-lock.json to match ${STACK_SH_PATH}`,
    );
  }

  const expectedNpm = pep440ToNpmVersion(sh.version);
  if (!COMMIT_SHA_PATTERN.test(sh.sourceCommit))
    mismatches.push(`${STACK_SH_PATH}: invalid STACK_SOURCE_COMMIT`);
  if (!COMMIT_SHA_PATTERN.test(ps1.sourceCommit))
    mismatches.push(`${STACK_PS1_PATH}: invalid $StackSourceCommit`);
  if (sh.npmVersion !== expectedNpm)
    mismatches.push(`${STACK_SH_PATH}: STACK_NPM_VERSION mismatch`);
  if (sh.version !== ps1.version)
    mismatches.push(`${STACK_PS1_PATH}: $StackVersion mismatch`);
  if (sh.npmVersion !== ps1.npmVersion)
    mismatches.push(`${STACK_PS1_PATH}: $StackNpmVersion mismatch`);
  if (sh.sourceCommit !== ps1.sourceCommit)
    mismatches.push(`${STACK_PS1_PATH}: $StackSourceCommit mismatch`);

  for (const target of STACK_SH_TARGETS) {
    if (sh.kits[target] !== ps1.kits[target]) {
      mismatches.push(
        `${STACK_PS1_PATH}: $StackKits['${target}'] disagrees with ${STACK_SH_PATH}`,
      );
    }
    const shBoot = sh.bootstrap[target];
    const psBoot = ps1.bootstrap[target];
    if (!shBoot || !psBoot) {
      mismatches.push(`Missing bootstrap entry for ${target}`);
      continue;
    }
    for (const field of BOOTSTRAP_COMPARE_FIELDS) {
      if (shBoot[field] !== psBoot[field]) {
        mismatches.push(
          `${STACK_PS1_PATH}: $StackBootstrap['${target}'].${field} disagrees with ${STACK_SH_PATH}`,
        );
      }
    }
  }

  const releaseBaseUrl = `${CANONICAL_RELEASE_BASE_URL}/${sh.version}`;
  const kits = buildSynthesizedKits(
    sh,
    ps1,
    new Set([...distributionTargets, ...STACK_PS1_TARGETS]),
    releaseBaseUrl,
    mismatches,
  );
  const release = {
    version: sh.version,
    npmVersion: sh.npmVersion,
    sourceCommit: sh.sourceCommit,
    baseUrl: releaseBaseUrl,
    runtimeVersions: sh.runtimeVersions,
    runtimeBaselines: sh.runtimeBaselines,
    kits,
    stackShBytes,
    stackPs1Bytes,
    stackShSha256: sha256Hex(stackShBytes),
    stackPs1Sha256: sha256Hex(stackPs1Bytes),
  };
  const plans = distributionTargets.every((t) => Object.hasOwn(kits, t))
    ? planUpdates({ root, release, distributionTargets })
    : [];
  const drifted = plans.filter((entry) => entry.canonicalChanged);
  for (const plan of drifted) {
    const first = plan.diff?.samples?.[0];
    mismatches.push(
      `${plan.relativePath}: ${first ? `line ${first.line}: expected ${JSON.stringify(first.after)}, found ${JSON.stringify(first.before)}` : "content differs"}`,
    );
  }
  return {
    version: sh.version,
    npmVersion: sh.npmVersion,
    plans,
    driftedFiles: drifted.map((e) => e.relativePath),
    mismatches,
  };
}
