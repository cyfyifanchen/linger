import {
  ALLOWED_BOOTSTRAP_FIELDS,
  STACK_PS1_PATH,
  stripManagedStackRegions,
} from "./stack-regions.mjs";

const PS1_SCALAR_RE =
  /^(\$Stack(?:Version|SourceCommit|NpmVersion)) = '([A-Za-z0-9._+-]+)'$/;
const PS1_PIN_VAR_RE =
  /\$(?:\{)?(?:[A-Za-z]+:)?Stack(?:Version|SourceCommit|NpmVersion|Kits|Bootstrap)\b/i;
const PS1_KIT_ENTRY_RE = /^\s+'([a-z0-9-]+)' = '([0-9a-f]{64})'$/;
const PS1_BOOT_TARGET_RE = /^\s+'([a-z0-9-]+)' = @\{$/;
const PS1_BOOT_FIELD_RE = /^\s+([a-z_]+) = '([A-Za-z0-9._/@:+-]*)'$/;

function requireScalar(scalars, name, file) {
  const value = scalars.get(name);
  if (!value) throw new Error(`Missing ${name} in ${file}`);
  return value;
}

export function parseStackPs1(
  text,
  file = STACK_PS1_PATH,
  { strictSyntax = false } = {},
) {
  const { blocks } = stripManagedStackRegions(text, "ps1", file);
  const scalars = new Map();
  const kits = {};
  const bootstrap = {};
  let sawKits = false;
  let sawBootstrap = false;
  let state = "top";
  let currentTarget = null;
  let currentFields = null;

  const lines = blocks.releasePin.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (state === "top") {
      const scalar = PS1_SCALAR_RE.exec(line);
      if (scalar) {
        if (scalars.has(scalar[1])) {
          throw new Error(`Duplicate ${scalar[1]} in ${file}`);
        }
        scalars.set(scalar[1], scalar[2]);
        continue;
      }
      if (line === "$StackKits = @{") {
        if (sawKits) throw new Error(`Duplicate $StackKits block in ${file}`);
        sawKits = true;
        state = "kits";
        continue;
      }
      if (line === "$StackBootstrap = @{") {
        if (sawBootstrap) {
          throw new Error(`Duplicate $StackBootstrap block in ${file}`);
        }
        sawBootstrap = true;
        state = "bootstrap";
        continue;
      }
      if (strictSyntax || PS1_PIN_VAR_RE.test(line)) {
        throw new Error(
          `Unexpected syntax inside # >>> release pin of ${file} (block line ${i + 1}): ${JSON.stringify(line)}`,
        );
      }
    } else if (state === "kits") {
      if (line === "}") {
        state = "top";
        continue;
      }
      const entry = PS1_KIT_ENTRY_RE.exec(line);
      if (!entry) {
        throw new Error(
          `Unexpected syntax inside $StackKits of ${file} (block line ${i + 1}): ${JSON.stringify(line)}`,
        );
      }
      if (Object.hasOwn(kits, entry[1])) {
        throw new Error(`Duplicate $StackKits target "${entry[1]}" in ${file}`);
      }
      kits[entry[1]] = entry[2];
    } else if (state === "bootstrap") {
      if (line === "}") {
        state = "top";
        continue;
      }
      const entry = PS1_BOOT_TARGET_RE.exec(line);
      if (!entry) {
        throw new Error(
          `Unexpected syntax inside $StackBootstrap of ${file} (block line ${i + 1}): ${JSON.stringify(line)}`,
        );
      }
      if (Object.hasOwn(bootstrap, entry[1])) {
        throw new Error(
          `Duplicate $StackBootstrap target "${entry[1]}" in ${file}`,
        );
      }
      currentTarget = entry[1];
      currentFields = {};
      bootstrap[currentTarget] = currentFields;
      state = "bootstrapTarget";
    } else {
      if (/^\s+\}$/.test(line)) {
        currentTarget = null;
        currentFields = null;
        state = "bootstrap";
        continue;
      }
      const fieldMatch = PS1_BOOT_FIELD_RE.exec(line);
      if (!fieldMatch) {
        throw new Error(
          `Unexpected syntax inside $StackBootstrap['${currentTarget}'] of ${file} (block line ${i + 1}): ${JSON.stringify(line)}`,
        );
      }
      const [, field, value] = fieldMatch;
      if (!ALLOWED_BOOTSTRAP_FIELDS.has(field)) {
        throw new Error(
          `Disallowed bootstrap field "${field}" for "${currentTarget}" in ${file}`,
        );
      }
      if (Object.hasOwn(currentFields, field)) {
        throw new Error(
          `Duplicate bootstrap field "${field}" for "${currentTarget}" in ${file}`,
        );
      }
      currentFields[field] = value;
    }
  }
  if (state !== "top") {
    throw new Error(`Unclosed ${state} block in # >>> release pin of ${file}`);
  }
  if (!sawKits) throw new Error(`Missing $StackKits block in ${file}`);
  if (!sawBootstrap) {
    throw new Error(`Missing $StackBootstrap block in ${file}`);
  }
  return {
    version: requireScalar(scalars, "$StackVersion", file),
    sourceCommit: requireScalar(scalars, "$StackSourceCommit", file),
    npmVersion: requireScalar(scalars, "$StackNpmVersion", file),
    kits,
    bootstrap,
  };
}
