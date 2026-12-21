import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";

import { REQUIRED_DESKTOP_TARGETS } from "./pin-policy.mjs";
import { isPlainObject, sortObjectKeys } from "./version.mjs";

export function discoverDistributionTargets(root) {
  const distDir = path.join(root, "apps", "desktop", "distribution");
  if (!existsSync(distDir)) {
    throw new Error(`Missing desktop distribution directory: ${distDir}`);
  }
  const targets = readdirSync(distDir)
    .filter((entry) => entry.endsWith(".json"))
    .map((entry) => entry.slice(0, -".json".length))
    .sort();
  for (const required of REQUIRED_DESKTOP_TARGETS) {
    if (!targets.includes(required)) {
      throw new Error(
        `Missing required desktop distribution: apps/desktop/distribution/${required}.json`,
      );
    }
  }
  return targets;
}

export function buildExpectedLocalmodelsTool(target, source) {
  const kit = source.kits[target];
  if (!kit) throw new Error(`Missing kit for desktop target "${target}"`);
  return {
    version: source.version,
    url: kit.url,
    mirrors: [...kit.mirrors],
    sha256: kit.sha256,
    bytes: kit.bytes,
    sourceCommit: kit.sourceCommit,
    manifestSha256: kit.manifestSha256,
    pythonRuntime: {
      package: kit.pythonRuntime.package,
      version: kit.pythonRuntime.version,
      url: kit.pythonRuntime.url,
      mirrors: [...kit.pythonRuntime.mirrors],
      sha256: kit.pythonRuntime.sha256,
      bytes: kit.pythonRuntime.bytes,
      manifestSha256: kit.pythonRuntime.manifestSha256,
      python: kit.pythonRuntime.python,
    },
    runtimeVersions: sortObjectKeys(source.runtimeVersions),
    runtimeBaselines: sortObjectKeys(source.runtimeBaselines),
  };
}

export function buildDistributionContent(currentText, target, source) {
  const eol = currentText.includes("\r\n") ? "\r\n" : "\n";
  const parsed = JSON.parse(currentText);
  if (!isPlainObject(parsed)) {
    throw new Error(
      `apps/desktop/distribution/${target}.json must be a JSON object`,
    );
  }
  const actualTarget = `${String(parsed.platform)}-${String(parsed.arch)}`;
  if (actualTarget !== target) {
    throw new Error(
      `apps/desktop/distribution/${target}.json declares "${actualTarget}"`,
    );
  }
  const nextTool = buildExpectedLocalmodelsTool(target, source);
  const nextDoc = {};
  let replaced = false;
  for (const [key, value] of Object.entries(parsed)) {
    if (key === "localmodelsTool") {
      nextDoc[key] = nextTool;
      replaced = true;
    } else {
      nextDoc[key] = value;
    }
  }
  if (!replaced) {
    throw new Error(
      `Missing localmodelsTool in apps/desktop/distribution/${target}.json`,
    );
  }
  return JSON.stringify(nextDoc, null, 2).replace(/\n/g, eol) + eol;
}

export function computeLineDiffs(currentText, nextText, maxSamples = 12) {
  const oldLines = currentText.split(/\r?\n/);
  const newLines = nextText.split(/\r?\n/);
  const limit = Math.max(oldLines.length, newLines.length);
  let changedLines = 0;
  const samples = [];
  for (let i = 0; i < limit; i += 1) {
    if (oldLines[i] === newLines[i]) continue;
    changedLines += 1;
    if (samples.length < maxSamples) {
      samples.push({ line: i + 1, before: oldLines[i], after: newLines[i] });
    }
  }
  return { changedLines, samples };
}

export function planTextFile(
  root,
  relativePath,
  transform,
  { syncedByHelper = false } = {},
) {
  const fullPath = path.join(root, relativePath);
  if (!existsSync(fullPath))
    throw new Error(`Missing target file: ${relativePath}`);
  const currentBytes = readFileSync(fullPath);
  const currentText = currentBytes.toString("utf8");
  const nextText = transform(currentText);
  const nextBytes = Buffer.from(nextText, "utf8");
  const changed = Buffer.compare(currentBytes, nextBytes) !== 0;
  return {
    relativePath,
    fullPath,
    nextBytes,
    changed,
    canonicalChanged: changed,
    syncedByHelper,
    diff: changed ? computeLineDiffs(currentText, nextText) : undefined,
  };
}

export function planDistributionUpdates({
  root,
  manifest,
  distributionTargets = discoverDistributionTargets(root),
}) {
  return distributionTargets.map((target) =>
    planTextFile(root, `apps/desktop/distribution/${target}.json`, (current) =>
      buildDistributionContent(current, target, manifest),
    ),
  );
}

export function atomicWritePreservingMode(fullPath, nextBytes, index) {
  const mode = statSync(fullPath).mode & 0o777;
  const tempPath = `${fullPath}.tmp-${process.pid}-${Date.now()}-${index}`;
  try {
    writeFileSync(tempPath, nextBytes, { mode });
    chmodSync(tempPath, mode);
    renameSync(tempPath, fullPath);
  } catch (error) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // Ignore cleanup failure; rethrow original error.
    }
    throw error;
  }
}

export function applyDistributionUpdates(plans) {
  const changed = plans.filter((entry) => entry.changed);
  changed.forEach((entry, index) =>
    atomicWritePreservingMode(entry.fullPath, entry.nextBytes, index),
  );
  return changed.map((entry) => entry.relativePath);
}
