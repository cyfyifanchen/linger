// Computes deterministic content-addressed input hashes for every V2 App Bundle
// and resolves which modules need to be rebuilt versus inherited from a previous
// Schema 3 app-manifest.json.
//
// Usage:
//   node apps/desktop/scripts/compute-bundle-inputs.mjs \
//     [--repo <path>] [--ref HEAD] [--prev-manifest <path>] \
//     [--target darwin-arm64] [--format json]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { NODE_SERVICES_EXTERNALS } from "./bundle-node-services.mjs";
import { RUNTIME_PACKAGES } from "./build-native-runtime.mjs";

const defaultRepoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

export const BUNDLE_IDS = Object.freeze(["web", "backend", "node-native-deps"]);

export const LOCALMODELS_BUNDLE_IDS = Object.freeze([
  "localmodels",
  "localmodels-python",
]);

export const ALL_BUNDLE_IDS = Object.freeze([
  ...BUNDLE_IDS,
  ...LOCALMODELS_BUNDLE_IDS,
]);

export const PLATFORM_TARGETS = Object.freeze([
  "darwin-arm64",
  "win32-x64",
  "linux-x64",
]);

const APP_VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const HEX40_RE = /^[0-9a-f]{40}$/;
const TOOL_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const CLI_CONTRACT_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SAFE_ARTIFACT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RUNTIME_PACKAGE_RE =
  /^@simplexai\/localmodels-python-[a-z0-9]+-[a-z0-9]+$/;

function isHttpsUrl(value) {
  if (typeof value !== "string" || !/^https:\/\//i.test(value)) return false;
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      Boolean(parsed.hostname) &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

function isSafeRelativePath(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !value.includes("\\") &&
    !value.includes("\0") &&
    !value.startsWith("/") &&
    !/^[A-Za-z]:/.test(value) &&
    value
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function normalizeStringRecord(value, label) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a string map`);
  }
  const sorted = {};
  for (const [k, v] of Object.entries(value).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (
      typeof k !== "string" ||
      k.length === 0 ||
      typeof v !== "string" ||
      v.length === 0
    ) {
      throw new Error(`${label} entries must be non-empty strings`);
    }
    sorted[k] = v;
  }
  return Object.keys(sorted).length > 0 ? sorted : undefined;
}

function normalizeMirrors(mirrors, label) {
  if (mirrors === undefined) return undefined;
  if (!Array.isArray(mirrors)) {
    throw new Error(`${label}.mirrors must be an array`);
  }
  for (const url of mirrors) {
    if (!isHttpsUrl(url)) {
      throw new Error(
        `${label}.mirrors contains non-https URL: ${String(url)}`,
      );
    }
  }
  return mirrors.length > 0 ? [...mirrors] : undefined;
}

function readDistributionJsonAtRef(repoRoot, target, { ref, useFs }) {
  const relPath = `apps/desktop/distribution/${target}.json`;
  let raw;
  if (!useFs && ref && hasGitRef(repoRoot, ref)) {
    try {
      raw = execFileSync("git", ["show", `${ref}:${relPath}`], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return null;
    }
  } else {
    const absPath = path.join(repoRoot, relPath);
    if (!existsSync(absPath)) return null;
    raw = readFileSync(absPath, "utf8");
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON in ${relPath}: ${error.message}`, {
      cause: error,
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${relPath} must contain a JSON object`);
  }
  return parsed;
}

function validateLocalmodelsTargetArtifact(target, raw, label, sizeField) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Missing ${label}`);
  }
  if (typeof raw.version !== "string" || !TOOL_VERSION_RE.test(raw.version)) {
    throw new Error(`Invalid ${label}.version: ${String(raw.version)}`);
  }
  if (!isHttpsUrl(raw.url)) {
    throw new Error(`Invalid ${label}.url: ${String(raw.url)}`);
  }
  if (typeof raw.sha256 !== "string" || !SHA256_RE.test(raw.sha256)) {
    throw new Error(`Invalid ${label}.sha256: ${String(raw.sha256)}`);
  }
  const size = raw[sizeField];
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new Error(`Invalid ${label}.${sizeField}: ${String(size)}`);
  }
  if (
    typeof raw.sourceCommit !== "string" ||
    !HEX40_RE.test(raw.sourceCommit)
  ) {
    throw new Error(
      `Invalid ${label}.sourceCommit: ${String(raw.sourceCommit)}`,
    );
  }
  if (
    typeof raw.manifestSha256 !== "string" ||
    !SHA256_RE.test(raw.manifestSha256)
  ) {
    throw new Error(
      `Invalid ${label}.manifestSha256: ${String(raw.manifestSha256)}`,
    );
  }
  if (
    raw.cliContract !== undefined &&
    (typeof raw.cliContract !== "string" ||
      !CLI_CONTRACT_RE.test(raw.cliContract))
  ) {
    throw new Error(`Invalid ${label}.cliContract: ${String(raw.cliContract)}`);
  }
  const mirrors = normalizeMirrors(raw.mirrors, label);
  const runtimeVersions = normalizeStringRecord(
    raw.runtimeVersions,
    `${label}.runtimeVersions`,
  );
  const runtimeBaselines = normalizeStringRecord(
    raw.runtimeBaselines,
    `${label}.runtimeBaselines`,
  );

  return {
    artifactId:
      typeof raw.artifactId === "string"
        ? raw.artifactId
        : `localmodels-${target}-${raw.sha256.slice(0, 12)}`,
    format: raw.format ?? "tar.gz",
    url: raw.url,
    ...(mirrors ? { mirrors } : {}),
    sha256: raw.sha256,
    size,
    version: raw.version,
    sourceCommit: raw.sourceCommit,
    manifestSha256: raw.manifestSha256,
    ...(raw.cliContract ? { cliContract: raw.cliContract } : {}),
    ...(runtimeVersions ? { runtimeVersions } : {}),
    ...(runtimeBaselines ? { runtimeBaselines } : {}),
  };
}

function validatePythonRuntimeTargetArtifact(target, rt, label, sizeField) {
  if (!rt || typeof rt !== "object" || Array.isArray(rt)) {
    throw new Error(`Invalid ${label}`);
  }
  if (typeof rt.package !== "string" || !RUNTIME_PACKAGE_RE.test(rt.package)) {
    throw new Error(`Invalid ${label}.package: ${String(rt.package)}`);
  }
  if (typeof rt.version !== "string" || !TOOL_VERSION_RE.test(rt.version)) {
    throw new Error(`Invalid ${label}.version: ${String(rt.version)}`);
  }
  if (!isHttpsUrl(rt.url)) {
    throw new Error(`Invalid ${label}.url: ${String(rt.url)}`);
  }
  if (typeof rt.sha256 !== "string" || !SHA256_RE.test(rt.sha256)) {
    throw new Error(`Invalid ${label}.sha256: ${String(rt.sha256)}`);
  }
  const size = rt[sizeField];
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new Error(`Invalid ${label}.${sizeField}: ${String(size)}`);
  }
  if (
    typeof rt.manifestSha256 !== "string" ||
    !SHA256_RE.test(rt.manifestSha256)
  ) {
    throw new Error(
      `Invalid ${label}.manifestSha256: ${String(rt.manifestSha256)}`,
    );
  }
  if (!isSafeRelativePath(rt.python)) {
    throw new Error(`Invalid ${label}.python: ${String(rt.python)}`);
  }
  const mirrors = normalizeMirrors(rt.mirrors, label);

  return {
    artifactId:
      typeof rt.artifactId === "string"
        ? rt.artifactId
        : `localmodels-python-${target}-${rt.sha256.slice(0, 12)}`,
    format: rt.format ?? "tar.gz",
    url: rt.url,
    ...(mirrors ? { mirrors } : {}),
    sha256: rt.sha256,
    size,
    package: rt.package,
    version: rt.version,
    manifestSha256: rt.manifestSha256,
    python: rt.python,
  };
}

/**
 * Strictly validates an external `localmodels` or `localmodels-python` bundle
 * entry inside a Schema 3 `app-manifest.json`, rejecting relative `bundles/`
 * URLs, invalid mirrors, malformed `cliContract`, and missing required fields.
 */
export function validateExternalBundleEntry(
  bundleId,
  entry,
  label = `app-manifest.json#bundles.${bundleId}`,
) {
  if (!LOCALMODELS_BUNDLE_IDS.includes(bundleId)) {
    throw new Error(`Unsupported external bundle id: ${String(bundleId)}`);
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error(`Invalid ${label}`);
  }
  if (entry.arch !== "per-target") {
    throw new Error(`Invalid ${label}.arch: ${String(entry.arch)}`);
  }
  if (
    typeof entry.originAppVersion !== "string" ||
    !APP_VERSION_RE.test(entry.originAppVersion)
  ) {
    throw new Error(
      `Invalid ${label}.originAppVersion: ${String(entry.originAppVersion)}`,
    );
  }
  if (typeof entry.inputHash !== "string" || !SHA256_RE.test(entry.inputHash)) {
    throw new Error(`Invalid ${label}.inputHash: ${String(entry.inputHash)}`);
  }
  if (bundleId === "localmodels") {
    if (
      typeof entry.version !== "string" ||
      !TOOL_VERSION_RE.test(entry.version)
    ) {
      throw new Error(`Invalid ${label}.version: ${String(entry.version)}`);
    }
    if (
      entry.cliContract !== undefined &&
      (typeof entry.cliContract !== "string" ||
        !CLI_CONTRACT_RE.test(entry.cliContract))
    ) {
      throw new Error(
        `Invalid ${label}.cliContract: ${String(entry.cliContract)}`,
      );
    }
  }
  if (
    !entry.targets ||
    typeof entry.targets !== "object" ||
    Array.isArray(entry.targets)
  ) {
    throw new Error(`Invalid ${label}.targets`);
  }
  const targetEntries = Object.entries(entry.targets);
  if (targetEntries.length === 0) {
    throw new Error(`Manifest ${bundleId} bundle has no target entries`);
  }
  for (const [target, art] of targetEntries) {
    const targetLabel = `${label}.targets.${target}`;
    if (
      typeof art?.artifactId !== "string" ||
      !SAFE_ARTIFACT_ID_RE.test(art.artifactId)
    ) {
      throw new Error(
        `Invalid ${targetLabel}.artifactId: ${String(art?.artifactId)}`,
      );
    }
    if (art.format !== "tar.gz" && art.format !== "tar.zst") {
      throw new Error(`Invalid ${targetLabel}.format: ${String(art.format)}`);
    }
    if (bundleId === "localmodels") {
      validateLocalmodelsTargetArtifact(target, art, targetLabel, "size");
    } else {
      validatePythonRuntimeTargetArtifact(target, art, targetLabel, "size");
    }
  }
}

/**
 * Checks whether an external `localmodels` / `localmodels-python` bundle entry
 * matches its predecessor in `prevManifest` across every target pin.
 */
export function matchesPrevExternalBundle(
  entry,
  prevEntry,
  targets = Object.keys(entry?.targets ?? {}),
) {
  if (!entry || !prevEntry || prevEntry.inputHash !== entry.inputHash) {
    return false;
  }
  if (targets.length === 0) return false;
  return targets.every((target) => {
    const nextArt = entry.targets?.[target];
    const prevArt = prevEntry.targets?.[target];
    return (
      Boolean(prevArt?.sha256) &&
      prevArt.sha256 === nextArt?.sha256 &&
      prevArt.url === nextArt?.url &&
      prevArt.manifestSha256 === nextArt?.manifestSha256
    );
  });
}

function hashLocalmodelsTarget(hash, target, art) {
  hash.update(
    `target:${target}\nversion:${art.version}\nsha256:${art.sha256}\nbytes:${art.size}\nurl:${art.url}\n`,
  );
  for (const mirror of art.mirrors ?? []) {
    hash.update(`mirror:${mirror}\n`);
  }
  hash.update(
    `sourceCommit:${art.sourceCommit}\nmanifestSha256:${art.manifestSha256}\n`,
  );
  if (art.cliContract) {
    hash.update(`cliContract:${art.cliContract}\n`);
  }
  for (const [k, v] of Object.entries(art.runtimeVersions ?? {})) {
    hash.update(`runtimeVersion:${k}=${v}\n`);
  }
  for (const [k, v] of Object.entries(art.runtimeBaselines ?? {})) {
    hash.update(`runtimeBaseline:${k}=${v}\n`);
  }
}

function hashPythonRuntimeTarget(hash, target, art) {
  hash.update(
    `target:${target}\npackage:${art.package}\nversion:${art.version}\nsha256:${art.sha256}\nbytes:${art.size}\nurl:${art.url}\n`,
  );
  for (const mirror of art.mirrors ?? []) {
    hash.update(`mirror:${mirror}\n`);
  }
  hash.update(`manifestSha256:${art.manifestSha256}\npython:${art.python}\n`);
}

/**
 * Resolves deterministic content-addressed `localmodels` and optional
 * `localmodels-python` bundle descriptors directly from
 * `apps/desktop/distribution/<target>.json`. Returns `null` when no
 * distribution files exist (e.g. minimal synthetic test repos), and fails
 * closed on partial or malformed pins.
 */
export function computeLocalmodelsBundleSpecs(
  repoRoot,
  { ref = null, useFs = false, targets = PLATFORM_TARGETS } = {},
) {
  const sortedTargets = [...targets].sort((a, b) => a.localeCompare(b));
  const found = [];
  const missing = [];
  for (const target of sortedTargets) {
    const dist = readDistributionJsonAtRef(repoRoot, target, { ref, useFs });
    if (dist === null) {
      missing.push(target);
    } else {
      found.push({ target, dist });
    }
  }
  if (found.length === 0) return null;
  if (missing.length > 0) {
    throw new Error(
      `Incomplete apps/desktop/distribution/*.json set; missing targets: ${missing.join(", ")}`,
    );
  }

  const localmodelsTargets = {};
  const pythonTargets = {};
  let sharedKitVersion = null;
  let sharedCliContract = undefined;
  let hasUniformCliContract = true;
  let pythonPresentCount = 0;

  const kitHash = createHash("sha256");
  kitHash.update("bundle:localmodels\narch:per-target\n");

  const pyHash = createHash("sha256");
  pyHash.update("bundle:localmodels-python\narch:per-target\n");

  for (const { target, dist } of found) {
    const label = `apps/desktop/distribution/${target}.json#localmodelsTool`;
    const tool = dist.localmodelsTool;
    const normalizedKit = validateLocalmodelsTargetArtifact(
      target,
      tool,
      label,
      "bytes",
    );
    if (sharedKitVersion === null) {
      sharedKitVersion = normalizedKit.version;
    } else if (sharedKitVersion !== normalizedKit.version) {
      throw new Error(
        `Mismatched localmodelsTool.version across targets: expected ${sharedKitVersion}, got ${normalizedKit.version} for ${target}`,
      );
    }
    if (sharedCliContract === undefined) {
      sharedCliContract = normalizedKit.cliContract ?? null;
    } else if (sharedCliContract !== (normalizedKit.cliContract ?? null)) {
      hasUniformCliContract = false;
    }

    localmodelsTargets[target] = normalizedKit;
    hashLocalmodelsTarget(kitHash, target, normalizedKit);

    if (tool.pythonRuntime !== undefined) {
      pythonPresentCount += 1;
      const normalizedPy = validatePythonRuntimeTargetArtifact(
        target,
        tool.pythonRuntime,
        `${label}.pythonRuntime`,
        "bytes",
      );
      pythonTargets[target] = normalizedPy;
      hashPythonRuntimeTarget(pyHash, target, normalizedPy);
    }
  }

  if (pythonPresentCount > 0 && pythonPresentCount !== found.length) {
    throw new Error(
      "Incomplete localmodelsTool.pythonRuntime across apps/desktop/distribution/*.json targets",
    );
  }

  const result = {
    localmodels: {
      bundleId: "localmodels",
      arch: "per-target",
      inputHash: kitHash.digest("hex"),
      fileCount: found.length,
      version: sharedKitVersion,
      ...(hasUniformCliContract && sharedCliContract
        ? { cliContract: sharedCliContract }
        : {}),
      targets: localmodelsTargets,
    },
  };

  if (pythonPresentCount === found.length) {
    result["localmodels-python"] = {
      bundleId: "localmodels-python",
      arch: "per-target",
      inputHash: pyHash.digest("hex"),
      fileCount: found.length,
      targets: pythonTargets,
    };
  }

  return result;
}

// Source ownership table for the 2+1 bundle architecture:
//   - web (noarch): frontend SPA + static-host
//   - backend (per-target): unified atomic backend (teamhub + node-services/voice-runtime + skills/prompts + computer-daemon/teamhub-cli + installer)
//   - node-native-deps (per-target): cached external native node_modules
// Changes outside a bundle's owned paths never invalidate its inputHash.
export const BUNDLE_INPUT_SPECS = Object.freeze({
  web: {
    arch: "noarch",
    paths: [
      "apps/web",
      "packages/document-files",
      "packages/document-model",
      "packages/knowledge-format",
      "packages/service-kit",
      "contracts/generated/typescript",
      "apps/desktop/scripts/build-native-runtime.mjs",
    ],
    exclude: [
      /^apps\/web\/e2e\//,
      /(?:^|\/)__tests__\//,
      /\.(?:test|spec)\.[cm]?[jt]sx?$/,
    ],
  },
  backend: {
    arch: "per-target",
    paths: [
      "apps/teamhub/cmd/teamhub",
      "apps/teamhub/cmd/migrate",
      "apps/teamhub/cmd/account",
      "apps/teamhub/internal",
      "apps/teamhub/migrations",
      "apps/teamhub/go.mod",
      "apps/teamhub/go.sum",
      "apps/node-services/src",
      "apps/node-services/prompts",
      "apps/node-services/scripts/dev-supervisor.ts",
      "apps/node-services/package.json",
      "apps/voice-runtime/src",
      "apps/voice-runtime/package.json",
      "apps/computer/local-daemon",
      "apps/computer/package.json",
      "apps/computer/tools",
      "apps/computer/scripts",
      "apps/teamhub-cli/src",
      "apps/teamhub-cli/scripts",
      "apps/teamhub-cli/bin",
      "apps/teamhub-cli/package.json",
      "apps/linger-installer/src",
      "apps/linger-installer/scripts",
      "apps/linger-installer/package.json",
      "packages/local-installation/src",
      "packages/local-installation/package.json",
      "packages/document-files",
      "packages/document-model",
      "packages/knowledge-format",
      "packages/service-kit",
      "contracts/generated/go",
      "contracts/generated/typescript",
      "skills/embed.go",
      "skills/go.mod",
      "skills/builtin",
      "apps/desktop/scripts/build-teamhub.mjs",
      "apps/desktop/scripts/build-daemon.mjs",
      "apps/desktop/scripts/bundle-node-services.mjs",
      "patches/@hocuspocus__server@4.3.0.patch",
      "patches/deepagents@1.12.0.patch",
      "patches/playwright-core@1.66.0-alpha-2026-11-18.patch",
    ],
    exclude: [
      /_test\.go$/,
      /(?:^|\/)__tests__\//,
      /\.(?:test|spec)\.[cm]?[jt]sx?$/,
    ],
  },
  "node-native-deps": {
    arch: "per-target",
    paths: [
      "apps/desktop/scripts/bundle-node-services.mjs",
      "apps/desktop/scripts/build-native-runtime.mjs",
      "patches/@livekit__agents@1.7.1.patch",
      ".node-version",
    ],
    exclude: [],
    usesNativeDepsLock: true,
  },
});

const matchesExternalPattern = (pkgName, pattern) => {
  if (pattern.endsWith("/*")) {
    return pkgName.startsWith(pattern.slice(0, -1));
  }
  if (pattern.endsWith("-*")) {
    return pkgName.startsWith(pattern.slice(0, -1));
  }
  return pkgName === pattern;
};

/**
 * Extracts normalized `{ name, version, integrity }` records for native/external
 * runtime dependencies from pnpm-lock.yaml and computes a deterministic hash.
 * Pure JS/TS business edits do not alter this hash.
 */
export function computeNativeDepsHash(
  lockfileText,
  {
    target = "all",
    nodeMajor = "26",
    externals = NODE_SERVICES_EXTERNALS,
    runtimePackages = RUNTIME_PACKAGES,
    extraSalts = [],
  } = {},
) {
  const packagesBlockStart = lockfileText.indexOf("\npackages:\n");
  const packagesBlock =
    packagesBlockStart >= 0
      ? lockfileText.slice(packagesBlockStart)
      : lockfileText;
  const entryRegex =
    /\n {2}'?([^'\n:]+?)@([^'\n:]+?)'?:\n(?: {4}[^\n]+\n)*? {4}resolution: \{integrity: (sha\d+-[A-Za-z0-9+/=]+)\}/g;

  const matched = [];
  for (const match of packagesBlock.matchAll(entryRegex)) {
    const [, rawName, rawVersion, integrity] = match;
    const pkgName = rawName;
    const isExternal =
      externals.some((p) => matchesExternalPattern(pkgName, p)) ||
      runtimePackages.includes(pkgName);
    if (isExternal) {
      matched.push({ name: pkgName, version: rawVersion, integrity });
    }
  }
  matched.sort((a, b) =>
    a.name === b.name
      ? a.version.localeCompare(b.version)
      : a.name.localeCompare(b.name),
  );

  const hash = createHash("sha256");
  hash.update(`schema:1\nnodeMajor:${nodeMajor}\ntarget:${target}\n`);
  for (const salt of [...extraSalts].sort()) {
    hash.update(`salt:${salt}\n`);
  }
  for (const item of matched) {
    hash.update(`${item.name}@${item.version}=${item.integrity}\n`);
  }
  const digest = hash.digest("hex");
  return {
    hash: `sha256:${digest}`,
    shortId: `nd-${digest.slice(0, 16)}`,
    packageCount: matched.length,
    packages: matched,
  };
}

function readNodeMajor(repoRoot) {
  const file = path.join(repoRoot, ".node-version");
  if (!existsSync(file)) return "26";
  const raw = readFileSync(file, "utf8").trim();
  const match = /^v?(\d+)/.exec(raw);
  return match ? match[1] : "26";
}

/**
 * Derives the latest PostgreSQL schema epoch from the highest numbered SQL
 * migration prefix under `apps/teamhub/migrations/` (e.g. `00896_*.sql` -> 896).
 * Falls back cleanly to `fallback` (default 0) when the migrations directory is
 * absent or contains no numbered SQL migrations.
 */
export function resolveDbSchemaEpoch(repoRoot = defaultRepoRoot, fallback = 0) {
  const migrationsDir = path.join(repoRoot, "apps", "teamhub", "migrations");
  let entries;
  try {
    entries = readdirSync(migrationsDir);
  } catch {
    return fallback;
  }
  let highest = -1;
  for (const name of entries) {
    const match = /^(\d+)_.*\.sql$/i.exec(name);
    if (!match) continue;
    const epoch = Number.parseInt(match[1], 10);
    if (Number.isSafeInteger(epoch) && epoch > highest) {
      highest = epoch;
    }
  }
  return highest >= 0 ? highest : fallback;
}

function listTreeEntriesFromGit(repoRoot, ref, ownedPaths) {
  const existing = ownedPaths.filter((p) => {
    try {
      const out = execFileSync("git", ["ls-tree", "-r", ref, "--", p], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      return out.trim().length > 0;
    } catch {
      return false;
    }
  });
  if (existing.length === 0) return [];
  const raw = execFileSync("git", ["ls-tree", "-r", ref, "--", ...existing], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const results = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    const [meta, relPath] = line.split("\t");
    if (!meta || !relPath) continue;
    const [mode, type, sha] = meta.split(" ");
    if (type !== "blob") continue;
    results.push({ path: relPath, blobId: `${mode}:${sha}` });
  }
  return results;
}

function listTreeEntriesFromFs(repoRoot, ownedPaths) {
  const results = [];
  const walk = (absPath, relPath) => {
    const info = statSync(absPath);
    if (info.isDirectory()) {
      for (const name of readdirSync(absPath).sort()) {
        if (name === "node_modules" || name === ".git" || name === "dist")
          continue;
        walk(path.join(absPath, name), `${relPath}/${name}`);
      }
      return;
    }
    if (info.isFile()) {
      const digest = createHash("sha256")
        .update(readFileSync(absPath))
        .digest("hex");
      results.push({
        path: relPath.split(path.sep).join("/"),
        blobId: `fs:${digest}`,
      });
    }
  };
  for (const owned of ownedPaths) {
    const abs = path.join(repoRoot, owned);
    if (!existsSync(abs)) continue;
    walk(abs, owned.split(path.sep).join("/"));
  }
  return results;
}

function hasGitRef(repoRoot, ref) {
  try {
    execFileSync("git", ["rev-parse", "--verify", `${ref}^{tree}`], {
      cwd: repoRoot,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

export function computeBundleInputHash(
  repoRoot,
  bundleId,
  {
    ref = null,
    target = null,
    targets = PLATFORM_TARGETS,
    toolchain = {},
    lockfileText = null,
    useFs = false,
    distributionsFromFs = false,
  } = {},
) {
  if (LOCALMODELS_BUNDLE_IDS.includes(bundleId)) {
    const resolved = computeLocalmodelsBundleSpecs(repoRoot, {
      ref,
      useFs: useFs || distributionsFromFs,
      targets: target ? [target] : targets,
    });
    const entry = resolved?.[bundleId];
    if (!entry) {
      throw new Error(
        `Cannot compute ${bundleId} inputHash: apps/desktop/distribution/*.json pins are absent`,
      );
    }
    return {
      bundleId: entry.bundleId,
      arch: entry.arch,
      inputHash: entry.inputHash,
      fileCount: entry.fileCount,
      ...(entry.version ? { version: entry.version } : {}),
    };
  }

  const spec = BUNDLE_INPUT_SPECS[bundleId];
  if (!spec) throw new Error(`Unknown bundle id: ${bundleId}`);

  const entries =
    !useFs && ref && hasGitRef(repoRoot, ref)
      ? listTreeEntriesFromGit(repoRoot, ref, spec.paths)
      : listTreeEntriesFromFs(repoRoot, spec.paths);

  const filtered = entries
    .filter((entry) => !spec.exclude.some((re) => re.test(entry.path)))
    .sort((a, b) => a.path.localeCompare(b.path));

  const hash = createHash("sha256");
  hash.update(`bundle:${bundleId}\narch:${spec.arch}\n`);
  if (spec.arch === "per-target" && target) {
    hash.update(`target:${target}\n`);
  }
  for (const [k, v] of Object.entries(toolchain).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    hash.update(`toolchain:${k}=${v}\n`);
  }
  for (const entry of filtered) {
    hash.update(`${entry.path}\0${entry.blobId}\n`);
  }

  let nativeDepsInfo = null;
  if (spec.usesNativeDepsLock || bundleId === "backend") {
    const lock =
      lockfileText ??
      (existsSync(path.join(repoRoot, "pnpm-lock.yaml"))
        ? readFileSync(path.join(repoRoot, "pnpm-lock.yaml"), "utf8")
        : "");
    nativeDepsInfo = computeNativeDepsHash(lock, {
      target: spec.arch === "per-target" ? (target ?? "all") : "all",
      nodeMajor: toolchain.nodeMajor ?? readNodeMajor(repoRoot),
    });
    if (spec.usesNativeDepsLock) {
      hash.update(`nativeDeps:${nativeDepsInfo.hash}\n`);
    }
  }

  return {
    bundleId,
    arch: spec.arch,
    inputHash: hash.digest("hex"),
    fileCount: filtered.length,
    ...(nativeDepsInfo
      ? {
          nativeDepsHash: nativeDepsInfo.hash,
          nativeDepsShortId: nativeDepsInfo.shortId,
        }
      : {}),
  };
}

/**
 * Plans which bundles must be built vs reused from a previous Schema 3 manifest.
 * Unchanged bundles inherit their exact previous artifactId/url/sha256/originAppVersion.
 */
export function planBundleBuilds(
  repoRoot,
  {
    ref = "HEAD",
    useFs = false,
    distributionsFromFs = false,
    targets = PLATFORM_TARGETS,
    prevManifest = null,
    toolchain = {},
    lockfileText = null,
  } = {},
) {
  const plan = {};
  const nodeMajor = toolchain.nodeMajor ?? readNodeMajor(repoRoot);
  const lock =
    lockfileText ??
    (existsSync(path.join(repoRoot, "pnpm-lock.yaml"))
      ? readFileSync(path.join(repoRoot, "pnpm-lock.yaml"), "utf8")
      : "");

  const globalNativeDeps = computeNativeDepsHash(lock, {
    target: "all",
    nodeMajor,
  });

  for (const bundleId of BUNDLE_IDS) {
    const spec = BUNDLE_INPUT_SPECS[bundleId];
    const computed = computeBundleInputHash(repoRoot, bundleId, {
      ref,
      useFs,
      toolchain: { ...toolchain, nodeMajor },
      lockfileText: lock,
    });
    const prevEntry = prevManifest?.bundles?.[bundleId];
    const sameInput =
      prevEntry !== undefined &&
      prevEntry.inputHash === computed.inputHash &&
      (bundleId !== "backend" ||
        prevEntry.nativeDepsHash === globalNativeDeps.hash) &&
      (spec.arch === "noarch"
        ? Boolean(prevEntry.artifact?.sha256)
        : targets.every((t) => Boolean(prevEntry.targets?.[t]?.sha256)));

    plan[bundleId] = {
      bundleId,
      arch: spec.arch,
      action: sameInput ? "REUSED" : "BUILD",
      inputHash: computed.inputHash,
      fileCount: computed.fileCount,
      ...(bundleId === "backend" || bundleId === "node-native-deps"
        ? {
            nativeDepsHash: globalNativeDeps.hash,
            nativeDepsShortId: globalNativeDeps.shortId,
          }
        : {}),
      ...(sameInput ? { inherited: prevEntry } : {}),
    };
  }

  const localmodelsSpecs = computeLocalmodelsBundleSpecs(repoRoot, {
    ref,
    useFs: useFs || distributionsFromFs,
    targets,
  });
  if (localmodelsSpecs) {
    for (const bundleId of LOCALMODELS_BUNDLE_IDS) {
      const resolved = localmodelsSpecs[bundleId];
      if (!resolved) continue;
      const prevEntry = prevManifest?.bundles?.[bundleId];
      const sameInput = matchesPrevExternalBundle(resolved, prevEntry, targets);

      plan[bundleId] = {
        bundleId,
        arch: "per-target",
        action: sameInput ? "REUSED" : "EXTERNAL",
        external: true,
        inputHash: resolved.inputHash,
        fileCount: resolved.fileCount,
        ...(resolved.version ? { version: resolved.version } : {}),
        ...(resolved.cliContract ? { cliContract: resolved.cliContract } : {}),
        targets: resolved.targets,
        ...(sameInput ? { inherited: prevEntry } : {}),
      };
    }
  }

  return {
    schema: 1,
    ref: useFs ? "worktree" : ref,
    nativeDepsHash: globalNativeDeps.hash,
    nativeDepsShortId: globalNativeDeps.shortId,
    bundles: plan,
    toBuild: Object.values(plan)
      .filter((b) => b.action === "BUILD")
      .map((b) => b.bundleId),
    external: Object.values(plan)
      .filter((b) => b.action === "EXTERNAL")
      .map((b) => b.bundleId),
    reused: Object.values(plan)
      .filter((b) => b.action === "REUSED")
      .map((b) => b.bundleId),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flag = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const repoRoot = path.resolve(flag("--repo") ?? defaultRepoRoot);
  const ref = flag("--ref") ?? "HEAD";
  const useFs = args.includes("--fs");
  const distributionsFromFs = args.includes("--distributions-from-fs");
  const prevPath = flag("--prev-manifest");
  const prevManifest = prevPath
    ? JSON.parse(readFileSync(path.resolve(prevPath), "utf8"))
    : null;
  const targetsArg = flag("--targets");
  const targets = targetsArg
    ? targetsArg.split(",").filter(Boolean)
    : PLATFORM_TARGETS;

  const result = planBundleBuilds(repoRoot, {
    ref,
    useFs,
    distributionsFromFs,
    targets,
    prevManifest,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
