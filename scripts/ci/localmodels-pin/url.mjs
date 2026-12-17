import { nonPublicUrlReason } from "../check-localmodels-kit-downloads.mjs";
import { hasControlChar } from "./version.mjs";

export const CANONICAL_RELEASE_BASE_URL =
  "https://releases.heylinger.com/cli/localmodels";
export const DEFAULT_FEED_BASE_URL = CANONICAL_RELEASE_BASE_URL;

const EXTRA_INTERNAL_HOSTS = new Set(["instance-data.ec2.internal"]);
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export function safeRelativeKitPath(raw) {
  if (
    typeof raw !== "string" ||
    !raw ||
    raw.startsWith("/") ||
    raw.endsWith("/") ||
    raw.includes("\\") ||
    hasControlChar(raw)
  ) {
    return false;
  }
  for (const segment of raw.split("/")) {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.endsWith(".") ||
      segment.endsWith(" ") ||
      WINDOWS_RESERVED_NAME.test(segment)
    ) {
      return false;
    }
  }
  return true;
}

export function publicHttpsUrlReason(raw) {
  if (typeof raw !== "string" || !raw || raw.trim() !== raw) {
    return "URL must not be empty or contain surrounding whitespace";
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return "malformed URL";
  }
  if (parsed.protocol !== "https:") {
    return `scheme "${parsed.protocol}" is not https`;
  }
  const schemeSep = raw.indexOf("://");
  const afterScheme = schemeSep === -1 ? raw : raw.slice(schemeSep + 3);
  const slashIdx = afterScheme.indexOf("/");
  const authority =
    slashIdx === -1 ? afterScheme : afterScheme.slice(0, slashIdx);
  if (parsed.username || parsed.password || authority.includes("@")) {
    return "embedded credentials are forbidden";
  }
  if (parsed.search || parsed.hash || raw.includes("?") || raw.includes("#")) {
    return "query strings and fragments are forbidden";
  }
  const host = parsed.hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!host) return "missing hostname";
  if (host.includes("%")) return `non-public IP host "${host}"`;
  if (EXTRA_INTERNAL_HOSTS.has(host)) return `non-public host "${host}"`;
  return nonPublicUrlReason(raw);
}

export function expectedKitMirrors(target, npmVersion) {
  const pkg = `@simplexai/localmodels-${target}`;
  const tgz = `localmodels-${target}-${npmVersion}.tgz`;
  return [
    `https://registry.npmjs.org/${pkg}/-/${tgz}`,
    `https://cdn.npmmirror.com/packages/${pkg}/${npmVersion}/${tgz}`,
  ];
}

export function expectedRuntimeMirrors(pkg, version) {
  const unscoped = pkg.includes("/") ? pkg.split("/")[1] : pkg;
  const tgz = `${unscoped}-${version}.tgz`;
  return [
    `https://registry.npmjs.org/${pkg}/-/${tgz}`,
    `https://cdn.npmmirror.com/packages/${pkg}/${version}/${tgz}`,
  ];
}

function arraysEqual(a, b) {
  return (
    Array.isArray(a) &&
    Array.isArray(b) &&
    a.length === b.length &&
    a.every((entry, idx) => entry === b[idx])
  );
}

export function validateCanonicalKitUrls(manifest, targets) {
  const errors = [];
  const releasePrefix = `${CANONICAL_RELEASE_BASE_URL}/${manifest.version}`;
  for (const target of targets) {
    const kit = manifest.kits[target];
    if (!kit) continue;
    const expectedUrl = `${releasePrefix}/${target}.tgz`;
    if (kit.url !== expectedUrl) {
      errors.push(
        `kits.${target}.url "${kit.url}" must equal canonical "${expectedUrl}"`,
      );
    }
    const wantMirrors = expectedKitMirrors(target, manifest.npmVersion);
    if (!arraysEqual(kit.mirrors, wantMirrors)) {
      errors.push(
        `kits.${target}.mirrors does not match canonical npm/npmmirror URLs`,
      );
    }
    const rt = kit.pythonRuntime;
    if (!rt) continue;
    const expectedRtUrl = `${CANONICAL_RELEASE_BASE_URL}/python/${rt.version}/${target}.tgz`;
    if (rt.url !== expectedRtUrl) {
      errors.push(
        `kits.${target}.pythonRuntime.url "${rt.url}" must equal canonical "${expectedRtUrl}"`,
      );
    }
    const wantRtMirrors = expectedRuntimeMirrors(rt.package, rt.version);
    if (!arraysEqual(rt.mirrors, wantRtMirrors)) {
      errors.push(
        `kits.${target}.pythonRuntime.mirrors does not match canonical npm/npmmirror URLs`,
      );
    }
  }
  return errors;
}
