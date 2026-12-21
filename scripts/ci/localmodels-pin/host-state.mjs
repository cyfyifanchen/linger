import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { discoverDistributionTargets } from "./distribution.mjs";
import {
  compareSemver,
  isPlainObject,
  isValidSemver,
  parseLocalmodelsVersion,
} from "./version.mjs";

export function readCommittedDistributionVersion(root) {
  const targets = discoverDistributionTargets(root);
  const versionsByTarget = {};
  for (const target of targets) {
    const relPath = `apps/desktop/distribution/${target}.json`;
    const fullPath = path.join(root, relPath);
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(fullPath, "utf8"));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`${relPath}: invalid JSON (${msg})`, { cause: error });
    }
    if (!isPlainObject(parsed)) {
      throw new Error(`${relPath} must be a JSON object`);
    }
    const declaredTarget = `${String(parsed.platform)}-${String(parsed.arch)}`;
    if (declaredTarget !== target) {
      throw new Error(`${relPath} declares target "${declaredTarget}"`);
    }
    if (
      !isPlainObject(parsed.localmodelsTool) ||
      typeof parsed.localmodelsTool.version !== "string"
    ) {
      throw new Error(`${relPath} is missing localmodelsTool.version`);
    }
    const parsedVersion = parseLocalmodelsVersion(
      parsed.localmodelsTool.version,
    );
    versionsByTarget[target] = parsedVersion.version;
  }
  const unique = [...new Set(Object.values(versionsByTarget))];
  if (unique.length !== 1) {
    const summary = targets
      .map((target) => `${target}=${versionsByTarget[target]}`)
      .join(", ");
    throw new Error(
      `Inconsistent localmodelsTool.version across apps/desktop/distribution/*.json: ${summary}`,
    );
  }
  const parsedVersion = parseLocalmodelsVersion(unique[0]);
  return {
    version: parsedVersion.version,
    npmVersion: parsedVersion.npmVersion,
    isPrerelease: parsedVersion.isPrerelease,
    targets,
  };
}

function assertValidHostSemver(value, label) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!isValidSemver(trimmed) || trimmed === "0.0.0") {
    throw new Error(
      `Invalid ${label} "${String(value)}" (expected non-placeholder SemVer)`,
    );
  }
  return trimmed;
}

function readJsonFile(fullPath, relLabel) {
  if (!existsSync(fullPath)) {
    throw new Error(`Missing ${relLabel}: ${fullPath}`);
  }
  try {
    return JSON.parse(readFileSync(fullPath, "utf8"));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`${relLabel}: invalid JSON (${msg})`, { cause: error });
  }
}

export function readHostVersions(root, overrides = {}) {
  let daemonVersion;
  if (overrides.daemonVersion !== undefined) {
    daemonVersion = assertValidHostSemver(
      overrides.daemonVersion,
      "--daemon-version",
    );
  } else {
    const pkg = readJsonFile(
      path.join(root, "apps", "computer", "package.json"),
      "apps/computer/package.json",
    );
    daemonVersion = assertValidHostSemver(
      isPlainObject(pkg) ? pkg.version : undefined,
      "apps/computer/package.json version",
    );
  }

  let lingerVersion;
  if (overrides.lingerVersion !== undefined) {
    lingerVersion = assertValidHostSemver(
      overrides.lingerVersion,
      "--linger-version",
    );
  } else {
    // docs/changelog/releases.json tracks the authoritative Linger product
    // version on main; root package.json is a 0.0.0 placeholder and
    // apps/desktop/package.json keeps a static template version independent of
    // desktop-vX.Y.Z release tags.
    const doc = readJsonFile(
      path.join(root, "docs", "changelog", "releases.json"),
      "docs/changelog/releases.json",
    );
    if (
      !isPlainObject(doc) ||
      !Array.isArray(doc.releases) ||
      doc.releases.length === 0
    ) {
      throw new Error(
        "docs/changelog/releases.json must contain a non-empty releases array",
      );
    }
    let highest;
    for (const entry of doc.releases) {
      const candidate = assertValidHostSemver(
        isPlainObject(entry) ? entry.version : undefined,
        "docs/changelog/releases.json entry version",
      );
      if (!highest || compareSemver(candidate, highest) > 0) {
        highest = candidate;
      }
    }
    lingerVersion = highest;
  }

  return { daemonVersion, lingerVersion };
}
