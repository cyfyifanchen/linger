export const STACK_SH_PATH = "scripts/installs/stack.sh";
export const STACK_PS1_PATH = "scripts/installs/stack.ps1";
export const STACK_SH_TARGETS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
];
export const STACK_PS1_TARGETS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
  "win32-x64",
];
export const ALLOWED_BOOTSTRAP_FIELDS = new Set([
  "manifest",
  "inventory",
  "bytes",
  "files",
  "entries",
  "python",
  "modules",
  "rt_package",
  "rt_version",
  "rt_py_version",
  "rt_py_release",
  "rt_source_sha",
  "rt_kit",
  "rt_manifest",
  "rt_inventory",
  "rt_bytes",
  "rt_files",
  "rt_entries",
]);

const RELEASE_PIN_BLOCK_RE =
  /^# >>> release pin\n([\s\S]*?)\n# <<< release pin$/gm;
const BOOTSTRAP_BLOCK_RE =
  /^# >>> bootstrap targets\n([\s\S]*?)\n# <<< bootstrap targets$/gm;
const STRAY_MARKER_RE = /^# (?:>>>|<<<) (?:release pin|bootstrap targets)$/m;

function extractSingleBlock(text, pattern, label, file) {
  const matches = [...text.matchAll(pattern)];
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one ${label} block in ${file}, found ${matches.length}`,
    );
  }
  return matches[0];
}

export function stripManagedStackRegions(text, kind, file) {
  const lf = text.replace(/\r\n/g, "\n");
  const pinMatch = extractSingleBlock(
    lf,
    RELEASE_PIN_BLOCK_RE,
    "# >>> release pin",
    file,
  );
  let stripped =
    lf.slice(0, pinMatch.index) +
    "<MANAGED:release-pin>" +
    lf.slice(pinMatch.index + pinMatch[0].length);
  const blocks = { releasePin: pinMatch[1] };
  if (kind === "sh") {
    const bootMatch = extractSingleBlock(
      stripped,
      BOOTSTRAP_BLOCK_RE,
      "# >>> bootstrap targets",
      file,
    );
    stripped =
      stripped.slice(0, bootMatch.index) +
      "<MANAGED:bootstrap-targets>" +
      stripped.slice(bootMatch.index + bootMatch[0].length);
    blocks.bootstrapTargets = bootMatch[1];
  }
  const stray = STRAY_MARKER_RE.exec(stripped);
  if (stray) {
    throw new Error(
      `Unexpected stray managed marker ${JSON.stringify(stray[0])} in ${file}`,
    );
  }
  return { stripped, blocks };
}
