import { parseStackPs1 } from "./stack-ps1.mjs";
import {
  ALLOWED_BOOTSTRAP_FIELDS,
  STACK_PS1_PATH,
  STACK_PS1_TARGETS,
  STACK_SH_PATH,
  STACK_SH_TARGETS,
  stripManagedStackRegions,
} from "./stack-regions.mjs";
import { sortObjectKeys } from "./version.mjs";

export {
  ALLOWED_BOOTSTRAP_FIELDS,
  STACK_PS1_PATH,
  STACK_PS1_TARGETS,
  STACK_SH_PATH,
  STACK_SH_TARGETS,
  parseStackPs1,
  stripManagedStackRegions,
};

const SH_SCALAR_RE =
  /^(STACK_(?:VERSION|SOURCE_COMMIT|NPM_VERSION|RUNTIMES|RUNTIME_BASELINES))='([A-Za-z0-9._=: +-]+)'$/;
const SH_CAPABILITIES_RE = /^STACK_CAPABILITIES='(\{[A-Za-z0-9":,._-]*\})'$/;
const SH_KIT_RE = /^STACK_KIT_([a-z0-9_]+)='([0-9a-f]{64})'$/;
const SH_PIN_PREFIX_RE =
  /\bSTACK_(?:VERSION|SOURCE_COMMIT|NPM_VERSION|RUNTIMES|RUNTIME_BASELINES|CAPABILITIES|KIT_[a-z0-9_]+)=/;
const SH_BOOT_ARM_RE = /^\s*([a-z0-9-]+)\)\s+(.+?)\s+;;$/;
const SH_BOOT_PAIR_RE = /^([a-z_]+)='([A-Za-z0-9._/@:+-]*)'$/;
const SH_BOOT_DEFAULT_RE = /^\s*\*\) die 'release lacks bootstrap pins' ;;$/;

function parseRuntimeAssignmentMap(raw, label) {
  const result = {};
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`${label} is empty`);
  for (const token of trimmed.split(/\s+/)) {
    const match = /^([a-z0-9_-]+)=([^\s=]+)$/.exec(token);
    if (!match) {
      throw new Error(`Invalid runtime pin token "${token}" in ${label}`);
    }
    if (Object.hasOwn(result, match[1])) {
      throw new Error(`Duplicate runtime pin "${match[1]}" in ${label}`);
    }
    result[match[1]] = match[2];
  }
  return sortObjectKeys(result);
}

function requireScalar(scalars, name, file) {
  const value = scalars.get(name);
  if (!value) throw new Error(`Missing ${name} in ${file}`);
  return value;
}

function parseShBootstrapBlock(blockBody, file) {
  const lines = blockBody.split("\n");
  if (
    lines.length < 3 ||
    lines[0] !== 'case "$target" in' ||
    !SH_BOOT_DEFAULT_RE.test(lines[lines.length - 2]) ||
    lines[lines.length - 1] !== "esac"
  ) {
    throw new Error(
      `Unexpected syntax inside # >>> bootstrap targets of ${file}`,
    );
  }
  const bootstrap = {};
  for (let i = 1; i < lines.length - 2; i += 1) {
    const arm = SH_BOOT_ARM_RE.exec(lines[i]);
    if (!arm) {
      throw new Error(
        `Unexpected syntax inside # >>> bootstrap targets of ${file} (block line ${i + 1}): ${JSON.stringify(lines[i])}`,
      );
    }
    const target = arm[1];
    if (Object.hasOwn(bootstrap, target)) {
      throw new Error(`Duplicate bootstrap target "${target}" in ${file}`);
    }
    const fields = {};
    for (const token of arm[2].split(/;\s+/)) {
      const pair = SH_BOOT_PAIR_RE.exec(token);
      if (!pair) {
        throw new Error(
          `Unexpected syntax inside # >>> bootstrap targets of ${file} (block line ${i + 1}): ${JSON.stringify(token)}`,
        );
      }
      const [, field, value] = pair;
      if (!ALLOWED_BOOTSTRAP_FIELDS.has(field)) {
        throw new Error(
          `Disallowed bootstrap field "${field}" for "${target}" in ${file}`,
        );
      }
      if (Object.hasOwn(fields, field)) {
        throw new Error(
          `Duplicate bootstrap field "${field}" for "${target}" in ${file}`,
        );
      }
      fields[field] = value;
    }
    bootstrap[target] = fields;
  }
  return bootstrap;
}

export function parseStackSh(
  text,
  file = STACK_SH_PATH,
  { strictSyntax = false } = {},
) {
  const { blocks } = stripManagedStackRegions(text, "sh", file);
  const scalars = new Map();
  const kits = {};
  const pinLines = blocks.releasePin.split("\n");
  for (let i = 0; i < pinLines.length; i += 1) {
    const line = pinLines[i];
    if (line === "# shellcheck disable=SC2034") continue;
    const scalar = SH_SCALAR_RE.exec(line);
    if (scalar) {
      if (scalars.has(scalar[1])) {
        throw new Error(`Duplicate ${scalar[1]} in ${file}`);
      }
      scalars.set(scalar[1], scalar[2]);
      continue;
    }
    const caps = SH_CAPABILITIES_RE.exec(line);
    if (caps) {
      if (scalars.has("STACK_CAPABILITIES")) {
        throw new Error(`Duplicate STACK_CAPABILITIES in ${file}`);
      }
      scalars.set("STACK_CAPABILITIES", caps[1]);
      continue;
    }
    const kit = SH_KIT_RE.exec(line);
    if (kit) {
      const target = kit[1].replaceAll("_", "-");
      if (Object.hasOwn(kits, target)) {
        throw new Error(`Duplicate STACK_KIT_${kit[1]} in ${file}`);
      }
      kits[target] = kit[2];
      continue;
    }
    if (strictSyntax || SH_PIN_PREFIX_RE.test(line)) {
      throw new Error(
        `Unexpected syntax inside # >>> release pin of ${file} (block line ${i + 1}): ${JSON.stringify(line)}`,
      );
    }
  }
  return {
    version: requireScalar(scalars, "STACK_VERSION", file),
    sourceCommit: requireScalar(scalars, "STACK_SOURCE_COMMIT", file),
    npmVersion: requireScalar(scalars, "STACK_NPM_VERSION", file),
    runtimeVersions: parseRuntimeAssignmentMap(
      requireScalar(scalars, "STACK_RUNTIMES", file),
      `${file}:STACK_RUNTIMES`,
    ),
    runtimeBaselines: parseRuntimeAssignmentMap(
      requireScalar(scalars, "STACK_RUNTIME_BASELINES", file),
      `${file}:STACK_RUNTIME_BASELINES`,
    ),
    kits,
    bootstrap: parseShBootstrapBlock(blocks.bootstrapTargets, file),
  };
}
