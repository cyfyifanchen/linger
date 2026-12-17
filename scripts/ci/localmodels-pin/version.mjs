export const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const PEP440_STRICT_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:(a|b|rc)(0|[1-9]\d*)|\.dev(0|[1-9]\d*))?$/;
const PEP440_DEV_PATTERN = /^(\d+\.\d+\.\d+)\.dev(\d+(?:\.\d+)*)$/;
const PEP440_PRE_PATTERN = /^(\d+\.\d+\.\d+)(a|b|rc)(\d+(?:\.\d+)*)$/;
const NPM_STYLE_PRERELEASE_HINT = /^\d+\.\d+\.\d+-(a|b|rc|dev)\.\d+$/;
const RFC3339_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function hasControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function sortObjectKeys(record) {
  const out = {};
  for (const key of Object.keys(record).sort()) {
    out[key] = record[key];
  }
  return out;
}

export function recordsEqual(a, b) {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key, idx) => key === keysB[idx] && a[key] === b[key]);
}

export function readPositiveSafeInteger(value) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    return undefined;
  }
  return value;
}

export function isValidRfc3339(raw) {
  if (typeof raw !== "string" || !RFC3339_PATTERN.test(raw)) return false;
  return Number.isFinite(Date.parse(raw));
}

export function isValidSemver(raw) {
  return typeof raw === "string" && SEMVER_PATTERN.test(raw.trim());
}

export function toNpmSemver(raw) {
  if (typeof raw !== "string") return undefined;
  let trimmed = raw.trim();
  if (!trimmed) return undefined;
  const devMatch = PEP440_DEV_PATTERN.exec(trimmed);
  if (devMatch) {
    trimmed = `${devMatch[1]}-dev.${devMatch[2]}`;
  } else {
    const preMatch = PEP440_PRE_PATTERN.exec(trimmed);
    if (preMatch) {
      trimmed = `${preMatch[1]}-${preMatch[2]}.${preMatch[3]}`;
    }
  }
  return isValidSemver(trimmed) ? trimmed : undefined;
}

export function parseLocalmodelsVersion(raw) {
  if (typeof raw !== "string") {
    throw new Error("localmodels version must be a string");
  }
  const version = raw.trim();
  if (NPM_STYLE_PRERELEASE_HINT.test(version)) {
    throw new Error(
      `Invalid localmodels version "${version}": pass the PEP 440 release version (e.g. 0.2.5rc1), not the npm SemVer form`,
    );
  }
  const match = PEP440_STRICT_PATTERN.exec(version);
  if (!match) {
    throw new Error(
      `Invalid localmodels version "${version}" (expected PEP 440 such as 0.2.5, 0.2.5rc1, 0.2.5a1, or 0.2.5.dev1)`,
    );
  }
  const [, major, minor, patch, preTag, preNum, devNum] = match;
  if (preTag !== undefined) {
    return {
      version,
      npmVersion: `${major}.${minor}.${patch}-${preTag}.${preNum}`,
      isPrerelease: true,
    };
  }
  if (devNum !== undefined) {
    return {
      version,
      npmVersion: `${major}.${minor}.${patch}-dev.${devNum}`,
      isPrerelease: true,
    };
  }
  return {
    version,
    npmVersion: `${major}.${minor}.${patch}`,
    isPrerelease: false,
  };
}

export function pep440ToNpmVersion(version) {
  return parseLocalmodelsVersion(version).npmVersion;
}

function parseSemver(raw) {
  const match = SEMVER_PATTERN.exec(raw.trim());
  if (!match) {
    throw new Error(`Invalid semver "${raw}"`);
  }
  return {
    core: [BigInt(match[1]), BigInt(match[2]), BigInt(match[3])],
    pre: match[4] ? match[4].split(".") : [],
  };
}

function compareSemverPrerelease(a, b) {
  const limit = Math.min(a.length, b.length);
  for (let i = 0; i < limit; i += 1) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) {
      const nx = BigInt(x);
      const ny = BigInt(y);
      if (nx !== ny) return nx < ny ? -1 : 1;
      continue;
    }
    if (xNum) return -1;
    if (yNum) return 1;
    return x < y ? -1 : 1;
  }
  if (a.length !== b.length) {
    return a.length < b.length ? -1 : 1;
  }
  return 0;
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i] < pb.core[i]) return -1;
    if (pa.core[i] > pb.core[i]) return 1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  return compareSemverPrerelease(pa.pre, pb.pre);
}

export function canonicalKitNpmSemver(npmVersion) {
  const dash = npmVersion.indexOf("-");
  if (dash < 0) return npmVersion;
  const core = npmVersion.slice(0, dash);
  const pre = npmVersion.slice(dash + 1);
  if (pre.startsWith("alpha.")) {
    return `${core}-a.${pre.slice("alpha.".length)}`;
  }
  if (pre.startsWith("beta.")) {
    return `${core}-b.${pre.slice("beta.".length)}`;
  }
  return npmVersion;
}

function pep440PrereleaseRank(tag) {
  switch (tag.toLowerCase()) {
    case "dev":
      return 0;
    case "a":
    case "alpha":
      return 1;
    case "b":
    case "beta":
      return 2;
    case "rc":
      return 3;
    default:
      return undefined;
  }
}

export function compareKitVersion(a, b) {
  const na = toNpmSemver(a);
  if (!na) throw new Error(`Invalid kit version "${a}"`);
  const nb = toNpmSemver(b);
  if (!nb) throw new Error(`Invalid kit version "${b}"`);
  const pa = parseSemver(na);
  const pb = parseSemver(nb);
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i] < pb.core[i]) return -1;
    if (pa.core[i] > pb.core[i]) return 1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const rankA = pep440PrereleaseRank(pa.pre[0]);
  const rankB = pep440PrereleaseRank(pb.pre[0]);
  if (rankA !== undefined && rankB !== undefined) {
    if (rankA !== rankB) {
      return rankA < rankB ? -1 : 1;
    }
    return compareSemverPrerelease(pa.pre.slice(1), pb.pre.slice(1));
  }
  return compareSemver(na, nb);
}
