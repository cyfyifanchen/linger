// Deterministic file-to-release classification and `compat.minShellVersion`
// resolution shared by production release CI (`scripts/ci/unified-release-plan.mjs`)
// and pre-flight release planning (`.agents/skills/linger-release/scripts/check-release-plan.mjs`).

import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BUNDLE_INPUT_SPECS,
  computeNativeDepsHash,
} from "../../apps/desktop/scripts/compute-bundle-inputs.mjs";
import { SOURCE_SKELETON_FILES } from "../prepare-source-archive.mjs";
import { compareSemver } from "./changelog.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?$/;

// Paths whose non-test changes require a full Desktop Shell upgrade
// (bumping `compat.minShellVersion`). Includes Electron shell, native
// packaging/distribution, bundled Computer Tools, bundled installer,
// @linger/local-installation, and offline source skeleton.
export const SHELL_REQUIRED_PREFIXES = [
  "apps/desktop/src/",
  "apps/desktop/packaging/",
  "apps/desktop/distribution/",
  "apps/desktop/resources/",
  "apps/linger-installer/",
  "packages/local-installation/",
  "apps/computer/tools/",
  "apps/computer/assets/cursor-themes/",
  "apps/computer/local-daemon/cmd/linger-pi-launcher/",
  "patches/playwright-core@",
];

// Exceptions under SHELL_REQUIRED_PREFIXES that ARE delivered by 2+1 bundles.
export const SHELL_REQUIRED_EXCEPTIONS = new Set([
  "packages/local-installation/src/v2-esm-resolve.mjs",
]);

export const SHELL_REQUIRED_EXACT = new Set([
  "apps/desktop/package.json",
  "apps/desktop/build.mjs",
  "apps/desktop/scripts/build-steps.mjs",
  "apps/desktop/scripts/build-shell-seed-manifest.mjs",
  "apps/desktop/scripts/stage-bundled-localmodels-kit.mjs",
  "apps/desktop/scripts/stage-computer-tools.mjs",
  "apps/desktop/scripts/diagnostics-upload-url.mjs",
  "apps/desktop/scripts/teamhub.sh",
  "apps/computer/scripts/bundle-computer-tools.mjs",
  "scripts/computer-tool-bundle.mjs",
  "scripts/local-computer-node-distributions.mjs",
  "scripts/prepare-local-computer-release.mjs",
  "scripts/prepare-source-archive.mjs",
  // apps/teamhub/go.mod is only a directory marker in the offline skeleton;
  // actual TeamHub Go dependency updates ship in the 2+1 backend bundle.
  ...SOURCE_SKELETON_FILES.filter((file) => file !== "apps/teamhub/go.mod"),
  ".node-version",
]);

export const SHELL_ADVISORY_PATHS = new Set([
  ".github/workflows/desktop-release.yml",
  "scripts/ci/desktop-release.sh",
]);

const TEST_OR_DOC_EXCLUDE = [
  /(?:^|\/)__tests__\//,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/,
  /_test\.go$/,
  /_test\.py$/,
  /(?:^|\/)test_[^/]+\.py$/,
  /\.d\.mts$/,
  /(?:^|\/)AGENTS\.md$/,
  /(?:^|\/)README\.md$/,
];

export function defaultGitExec(
  args,
  { cwd = REPO_ROOT, allowFailure = false } = {},
) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
    }).trim();
  } catch (error) {
    if (allowFailure) return "";
    throw error;
  }
}

export function isTestOrDoc(filePath) {
  return TEST_OR_DOC_EXCLUDE.some((re) => re.test(filePath));
}

export function matchesBundleSpec(filePath, spec) {
  if (spec.exclude?.some((re) => re.test(filePath))) return false;
  return spec.paths.some((p) => filePath === p || filePath.startsWith(`${p}/`));
}

const DISTRIBUTION_FILE_RE = /^apps\/desktop\/distribution\/[^/]+\.json$/;

function canonicalJson(value) {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort((a, b) => a.localeCompare(b));
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(",")}}`;
}

function splitDistributionSections(parsed) {
  const { localmodelsTool, ...shellPart } = parsed;
  if (
    !localmodelsTool ||
    typeof localmodelsTool !== "object" ||
    Array.isArray(localmodelsTool)
  ) {
    return {
      shellPart,
      localmodelsPart: undefined,
      pythonPart: undefined,
      hasLocalmodelsTool: false,
    };
  }
  const { pythonRuntime, ...localmodelsPart } = localmodelsTool;
  return {
    shellPart,
    localmodelsPart,
    pythonPart: pythonRuntime,
    hasLocalmodelsTool: true,
  };
}

/**
 * Inspects changed `apps/desktop/distribution/*.json` files between `sinceRef`
 * and `targetRef` to separate Shell-owned pins (`nativeSources`, `voiceTools`,
 * `platform`, `arch`, or any other non-`localmodelsTool` field) from
 * incremental `localmodels` and `localmodels-python` pin updates.
 *
 * Fails closed (`shellChanged: true`) on added/removed files, malformed JSON,
 * git read failures, or missing `localmodelsTool`.
 */
export function inspectDistributionDiffs(
  cwd,
  sinceRef,
  targetRef,
  changedFiles,
  gitExec = defaultGitExec,
) {
  const diffs = {};
  for (const file of changedFiles) {
    if (!DISTRIBUTION_FILE_RE.test(file)) continue;
    const beforeRaw = gitExec(["show", `${sinceRef}:${file}`], {
      cwd,
      allowFailure: true,
    });
    const afterRaw = gitExec(["show", `${targetRef}:${file}`], {
      cwd,
      allowFailure: true,
    });
    if (!beforeRaw || !afterRaw) {
      diffs[file] = {
        shellChanged: true,
        localmodelsChanged: false,
        localmodelsPythonChanged: false,
      };
      continue;
    }
    let before;
    let after;
    try {
      before = JSON.parse(beforeRaw);
      after = JSON.parse(afterRaw);
    } catch {
      diffs[file] = {
        shellChanged: true,
        localmodelsChanged: false,
        localmodelsPythonChanged: false,
      };
      continue;
    }
    if (
      !before ||
      typeof before !== "object" ||
      Array.isArray(before) ||
      !after ||
      typeof after !== "object" ||
      Array.isArray(after)
    ) {
      diffs[file] = {
        shellChanged: true,
        localmodelsChanged: false,
        localmodelsPythonChanged: false,
      };
      continue;
    }

    const prev = splitDistributionSections(before);
    const next = splitDistributionSections(after);
    const shellChanged =
      !next.hasLocalmodelsTool ||
      canonicalJson(prev.shellPart) !== canonicalJson(next.shellPart);
    const localmodelsChanged =
      canonicalJson(prev.localmodelsPart) !==
      canonicalJson(next.localmodelsPart);
    const localmodelsPythonChanged =
      canonicalJson(prev.pythonPart) !== canonicalJson(next.pythonPart);

    diffs[file] = {
      shellChanged,
      localmodelsChanged,
      localmodelsPythonChanged,
    };
  }
  return diffs;
}

export function classifyChangedFiles(
  files,
  { nativeDepsLockChanged = true, distributionDiffs = null } = {},
) {
  const shellRequired = [];
  const shellAdvisory = [];
  const migrations = [];
  const appBundles = {
    web: [],
    backend: [],
    "node-native-deps": [],
    localmodels: [],
    "localmodels-python": [],
  };
  const other = [];

  for (const file of files) {
    if (!file) continue;
    if (SHELL_ADVISORY_PATHS.has(file)) {
      shellAdvisory.push(file);
      continue;
    }
    if (isTestOrDoc(file)) {
      other.push(file);
      continue;
    }
    if (file.startsWith("apps/teamhub/migrations/") && file.endsWith(".sql")) {
      migrations.push(file);
    }

    if (
      DISTRIBUTION_FILE_RE.test(file) &&
      distributionDiffs &&
      Object.prototype.hasOwnProperty.call(distributionDiffs, file)
    ) {
      const diff = distributionDiffs[file];
      let matched = false;
      if (diff.shellChanged) {
        shellRequired.push(file);
        matched = true;
      }
      if (diff.localmodelsChanged) {
        appBundles.localmodels.push(file);
        matched = true;
      }
      if (diff.localmodelsPythonChanged) {
        appBundles["localmodels-python"].push(file);
        matched = true;
      }
      if (!matched) {
        other.push(file);
      }
      continue;
    }

    const isShellPath =
      !SHELL_REQUIRED_EXCEPTIONS.has(file) &&
      (SHELL_REQUIRED_EXACT.has(file) ||
        SHELL_REQUIRED_PREFIXES.some((prefix) => file.startsWith(prefix)));
    if (isShellPath) {
      shellRequired.push(file);
      // .node-version also affects node-native-deps
      if (file === ".node-version") {
        appBundles["node-native-deps"].push(file);
      }
      continue;
    }

    let matchedAnyBundle = false;
    for (const [bundleId, spec] of Object.entries(BUNDLE_INPUT_SPECS)) {
      const matchedLock =
        Boolean(spec.usesNativeDepsLock) &&
        file === "pnpm-lock.yaml" &&
        nativeDepsLockChanged;
      if (matchesBundleSpec(file, spec) || matchedLock) {
        appBundles[bundleId].push(file);
        matchedAnyBundle = true;
      }
    }
    if (!matchedAnyBundle) {
      other.push(file);
    }
  }

  return { shellRequired, shellAdvisory, migrations, appBundles, other };
}

export function readNodeMajorAtRef(cwd, ref, gitExec = defaultGitExec) {
  const raw = gitExec(["show", `${ref}:.node-version`], {
    cwd,
    allowFailure: true,
  });
  const match = /^v?(\d+)/.exec(raw.trim());
  return match ? match[1] : undefined;
}

export function hasNativeDepsLockChanged(
  cwd,
  sinceRef,
  targetRef,
  changedFiles,
  gitExec = defaultGitExec,
) {
  if (!changedFiles.includes("pnpm-lock.yaml")) return true;
  const refLock = gitExec(["show", `${targetRef}:pnpm-lock.yaml`], {
    cwd,
    allowFailure: true,
  });
  const sinceLock = gitExec(["show", `${sinceRef}:pnpm-lock.yaml`], {
    cwd,
    allowFailure: true,
  });
  if (!refLock || !sinceLock) return true;
  const prevNative = computeNativeDepsHash(sinceLock, {
    nodeMajor: readNodeMajorAtRef(cwd, sinceRef, gitExec) ?? "26",
  });
  const nextNative = computeNativeDepsHash(refLock, {
    nodeMajor: readNodeMajorAtRef(cwd, targetRef, gitExec) ?? "26",
  });
  return prevNative.hash !== nextNative.hash;
}

/**
 * Resolves `compat.minShellVersion` for a unified `desktop-v<version>` release.
 */
export function resolveUnifiedMinShellVersion({
  inputMinShell = "auto",
  releaseVersion,
  prevManifest = null,
  changedFilesSincePrevMin = [],
  prevMinTagFound = true,
  nativeDepsLockChanged = true,
  distributionDiffs = null,
}) {
  if (typeof releaseVersion !== "string" || !SEMVER_RE.test(releaseVersion)) {
    throw new Error(`Invalid release version: ${String(releaseVersion)}`);
  }

  const normalizedInput =
    typeof inputMinShell === "string" ? inputMinShell.trim() : "";
  if (normalizedInput && normalizedInput !== "auto") {
    if (!SEMVER_RE.test(normalizedInput)) {
      throw new Error(`Invalid min_shell_version: ${normalizedInput}`);
    }
    return {
      minShellVersion: normalizedInput,
      reason: "explicit",
      shellRequiredFiles: [],
    };
  }

  const prevMin = prevManifest?.compat?.minShellVersion;
  if (typeof prevMin !== "string" || !SEMVER_RE.test(prevMin.trim())) {
    return {
      minShellVersion: releaseVersion,
      reason: "initial-baseline",
      shellRequiredFiles: [],
    };
  }
  const trimmedPrevMin = prevMin.trim();

  if (compareSemver(trimmedPrevMin, releaseVersion) > 0) {
    return {
      minShellVersion: releaseVersion,
      reason: "release-below-prev-min",
      shellRequiredFiles: [],
    };
  }

  if (!prevMinTagFound) {
    return {
      minShellVersion: releaseVersion,
      reason: "prev-min-tag-missing",
      shellRequiredFiles: [],
    };
  }

  const classified = classifyChangedFiles(changedFilesSincePrevMin, {
    nativeDepsLockChanged,
    distributionDiffs,
  });
  if (classified.shellRequired.length > 0) {
    return {
      minShellVersion: releaseVersion,
      reason: "shell-changed",
      shellRequiredFiles: classified.shellRequired,
    };
  }

  return {
    minShellVersion: trimmedPrevMin,
    reason: "inherited",
    shellRequiredFiles: [],
  };
}

/**
 * Resolves `compat.minShellVersion` against a git checkout by diffing
 * `desktop-v<prevMinShell>..ref` when a prior verified Schema 3 manifest exists.
 */
export function resolveUnifiedMinShellFromGit({
  repoRoot = REPO_ROOT,
  ref = "HEAD",
  releaseVersion,
  inputMinShell = "auto",
  prevManifest = null,
  tagPrefix = "desktop-v",
  gitExec = defaultGitExec,
}) {
  const normalizedInput =
    typeof inputMinShell === "string" ? inputMinShell.trim() : "";
  const prevMin = prevManifest?.compat?.minShellVersion?.trim();
  if (!prevMin || (normalizedInput && normalizedInput !== "auto")) {
    return resolveUnifiedMinShellVersion({
      inputMinShell: normalizedInput || "auto",
      releaseVersion,
      prevManifest,
    });
  }

  const prevMinTag = `${tagPrefix}${prevMin}`;
  const resolvedTag = gitExec(
    ["rev-parse", "--verify", `${prevMinTag}^{commit}`],
    {
      cwd: repoRoot,
      allowFailure: true,
    },
  );
  if (!resolvedTag) {
    return resolveUnifiedMinShellVersion({
      inputMinShell: normalizedInput || "auto",
      releaseVersion,
      prevManifest,
      prevMinTagFound: false,
    });
  }

  const diffOut = gitExec(
    ["diff", "--name-only", "--no-renames", `${prevMinTag}..${ref}`],
    { cwd: repoRoot },
  );
  const changedFilesSincePrevMin = diffOut
    ? diffOut.split("\n").filter(Boolean)
    : [];

  const nativeDepsLockChanged = hasNativeDepsLockChanged(
    repoRoot,
    prevMinTag,
    ref,
    changedFilesSincePrevMin,
    gitExec,
  );
  const distributionDiffs = inspectDistributionDiffs(
    repoRoot,
    prevMinTag,
    ref,
    changedFilesSincePrevMin,
    gitExec,
  );

  return resolveUnifiedMinShellVersion({
    inputMinShell: normalizedInput || "auto",
    releaseVersion,
    prevManifest,
    changedFilesSincePrevMin,
    prevMinTagFound: true,
    nativeDepsLockChanged,
    distributionDiffs,
  });
}
