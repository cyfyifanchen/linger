import {
  STACK_PS1_TARGETS,
  STACK_SH_TARGETS,
  parseStackPs1,
  parseStackSh,
} from "./stack-scripts.mjs";
import {
  isPlainObject,
  isValidSemver,
  readPositiveSafeInteger,
  recordsEqual,
  sortObjectKeys,
} from "./version.mjs";

const SHA256_RE = /^[0-9a-f]{64}$/;

export function checkReleaseRuntimes(rawRelease, manifest, errors) {
  for (const field of ["runtimeVersions", "runtimeBaselines"]) {
    const raw = rawRelease[field];
    if (!isPlainObject(raw)) {
      errors.push(`release.json ${field} must be an object`);
      continue;
    }
    const parsed = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!isValidSemver(v))
        errors.push(`release.json ${field}.${k} must be semver`);
      else parsed[k] = v;
    }
    if (!recordsEqual(sortObjectKeys(parsed), manifest[field])) {
      errors.push(`release.json ${field} mismatch`);
    }
  }
}

export function checkRuntimeObject(label, obj, mRt, errors) {
  if (!isPlainObject(obj)) return void errors.push(`${label} must be object`);
  const pairs = [
    ["package", obj.package, mRt.package],
    ["version", obj.version, mRt.version],
    ["sha256", obj.sha256, mRt.sha256],
    ["manifestSha256", obj.manifestSha256, mRt.manifestSha256],
    ["bytes", readPositiveSafeInteger(obj.bytes ?? obj.size), mRt.bytes],
  ];
  if (obj.python !== undefined) pairs.push(["python", obj.python, mRt.python]);
  if (obj.cdnUrl !== undefined) pairs.push(["cdnUrl", obj.cdnUrl, mRt.url]);
  checkFieldMatches(label, pairs, errors);
}

export function checkFieldMatches(label, pairs, errors) {
  for (const [field, actual, expected] of pairs) {
    if (actual !== expected) {
      errors.push(`${label}.${field} disagrees with signed manifest.json`);
    }
  }
}

function checkParsedLauncher(name, parsed, targets, manifest, errors) {
  checkFieldMatches(
    name,
    [
      ["version", parsed.version, manifest.version],
      ["npmVersion", parsed.npmVersion, manifest.npmVersion],
      ["sourceCommit", parsed.sourceCommit, manifest.sourceCommit],
    ],
    errors,
  );
  if (
    parsed.runtimeVersions &&
    !recordsEqual(parsed.runtimeVersions, manifest.runtimeVersions)
  ) {
    errors.push(`${name} runtimeVersions disagrees with signed manifest`);
  }
  if (
    parsed.runtimeBaselines &&
    !recordsEqual(parsed.runtimeBaselines, manifest.runtimeBaselines)
  ) {
    errors.push(`${name} runtimeBaselines disagrees with signed manifest`);
  }
  for (const target of targets) {
    const kit = manifest.kits[target];
    if (parsed.kits[target] !== kit.sha256) {
      errors.push(`${name} kit sha256 for ${target} disagrees`);
    }
    const boot = parsed.bootstrap[target];
    if (!boot) {
      errors.push(`${name} missing bootstrap pin for ${target}`);
      continue;
    }
    checkFieldMatches(
      `${name} bootstrap[${target}]`,
      [
        ["manifest", boot.manifest, kit.manifestSha256],
        ["bytes", boot.bytes, String(kit.bytes)],
        ["python", boot.python, kit.pythonRuntime.python],
        ["rt_package", boot.rt_package, kit.pythonRuntime.package],
        ["rt_version", boot.rt_version, kit.pythonRuntime.version],
        ["rt_kit", boot.rt_kit, kit.pythonRuntime.sha256],
        ["rt_manifest", boot.rt_manifest, kit.pythonRuntime.manifestSha256],
        ["rt_bytes", boot.rt_bytes, String(kit.pythonRuntime.bytes)],
      ],
      errors,
    );
  }
}

export function checkReleaseLaunchers(
  rawRelease,
  manifest,
  { stackShBytes, stackShSha256, stackPs1Bytes, stackPs1Sha256 },
  errors,
) {
  // release.json is unsigned; this cross-checks fetched stack.{sh,ps1} digests
  // and pin headers, while bodies outside pin blocks are gated by stack-guard.mjs.
  if (!isPlainObject(rawRelease.launchers)) {
    errors.push("release.json launchers object is required");
  }
  const entries = [
    {
      name: "stack.sh",
      parseFn: parseStackSh,
      targets: STACK_SH_TARGETS,
      bytes: stackShBytes,
      sha: stackShSha256,
    },
    {
      name: "stack.ps1",
      parseFn: parseStackPs1,
      targets: STACK_PS1_TARGETS,
      bytes: stackPs1Bytes,
      sha: stackPs1Sha256,
    },
  ];
  for (const { name, parseFn, targets, bytes, sha } of entries) {
    const meta = rawRelease.launchers?.[name];
    if (!isPlainObject(meta)) {
      errors.push(`release.json launchers.${name} is required`);
    } else {
      if (
        meta.version !== manifest.version ||
        meta.sourceCommit !== manifest.sourceCommit
      ) {
        errors.push(`release.json launchers.${name} metadata disagrees`);
      }
      if (
        typeof meta.sha256 !== "string" ||
        !SHA256_RE.test(meta.sha256) ||
        meta.sha256 !== sha
      ) {
        errors.push(
          `Fetched ${name} SHA-256 ${sha} != release.json ${String(meta.sha256)}`,
        );
      }
      if (readPositiveSafeInteger(meta.bytes) !== bytes.length) {
        errors.push(
          `Fetched ${name} size ${bytes.length} != release.json ${String(meta.bytes)}`,
        );
      }
    }
    try {
      const parsed = parseFn(bytes.toString("utf8"), name);
      checkParsedLauncher(name, parsed, targets, manifest, errors);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
}
