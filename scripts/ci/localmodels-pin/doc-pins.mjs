export const STACK_README_PATH = "scripts/installs/README.md";
export const FIRST_RUN_DOC_PATH =
  ".agents/skills/verify-linger/features/first-run-local-model-setup.md";
export const LOCAL_MODELS_DOC_PATH =
  ".agents/skills/verify-linger/features/local-models-and-byok.md";
export const MODELS_SETUP_SPEC_PATH =
  ".agents/skills/verify-linger/models-setup.spec.ts";

const README_STACK_BEGIN = "<!-- >>> llm-inference-lab: stack -->";
const README_STACK_END = "<!-- <<< llm-inference-lab: stack -->";

function replaceExactly(text, pattern, replacement, expectedCount, label) {
  const flags = pattern.flags.includes("g")
    ? pattern.flags
    : `${pattern.flags}g`;
  const globalPattern = new RegExp(pattern.source, flags);
  const matches = [...text.matchAll(globalPattern)];
  if (matches.length !== expectedCount) {
    throw new Error(
      `Expected ${expectedCount} match(es) for ${label}, found ${matches.length}`,
    );
  }
  return text.replace(globalPattern, replacement);
}

function splitMarkdownTableRow(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) return undefined;
  const inner = trimmed.slice(1, -1);
  const cells = [];
  let current = "";
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === "\\" && inner[i + 1] === "|") {
      current += "\\|";
      i += 1;
      continue;
    }
    if (inner[i] === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += inner[i];
  }
  cells.push(current.trim());
  return cells;
}

function isSeparatorRow(cells) {
  return (
    cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()))
  );
}

function formatSeparatorCell(rawCell, width) {
  const left = rawCell.startsWith(":");
  const right = rawCell.endsWith(":");
  const dashes = Math.max(3, width - (left ? 1 : 0) - (right ? 1 : 0));
  return `${left ? ":" : ""}${"-".repeat(dashes)}${right ? ":" : ""}`;
}

function updateMarkdownTablePinRow(text, targetRowPrefix, version, fileLabel) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const rowIndex = lines.findIndex((line) => line.startsWith(targetRowPrefix));
  if (rowIndex < 0)
    throw new Error(`Missing table row "${targetRowPrefix}" in ${fileLabel}`);
  let start = rowIndex;
  while (start > 0 && lines[start - 1].trim().startsWith("|")) start -= 1;
  let end = rowIndex;
  while (end + 1 < lines.length && lines[end + 1].trim().startsWith("|"))
    end += 1;
  const rows = [];
  for (let i = start; i <= end; i += 1) {
    const cells = splitMarkdownTableRow(lines[i]);
    if (!cells)
      throw new Error(`Malformed Markdown table row ${i + 1} in ${fileLabel}`);
    rows.push(cells);
  }
  const cols = rows[0].length;
  if (rows.some((r) => r.length !== cols))
    throw new Error(`Inconsistent columns in ${fileLabel}`);
  const relRow = rowIndex - start;
  let count = 0;
  rows[relRow] = rows[relRow].map((cell, idx) => {
    if (idx === 0) return cell;
    count += [...cell.matchAll(/pinned `[^`]+`/g)].length;
    return cell.replace(/pinned `[^`]+`/g, `pinned \`${version}\``);
  });
  if (count !== 3)
    throw new Error(`Expected 3 pinned cells in ${fileLabel}, found ${count}`);
  const widths = new Array(cols).fill(3);
  for (const row of rows) {
    if (isSeparatorRow(row)) continue;
    for (let c = 0; c < cols; c += 1)
      widths[c] = Math.max(widths[c], row[c].length);
  }
  for (let i = 0; i < rows.length; i += 1) {
    const formatted = isSeparatorRow(rows[i])
      ? rows[i].map((cell, c) => formatSeparatorCell(cell, widths[c]))
      : rows[i].map((cell, c) => cell.padEnd(widths[c], " "));
    lines[start + i] = `| ${formatted.join(" | ")} |`;
  }
  return lines.join(eol);
}

export function buildReadmeContent(currentText, release) {
  const begin = currentText.indexOf(README_STACK_BEGIN);
  const end = currentText.indexOf(README_STACK_END);
  if (begin < 0 || end < 0 || end <= begin) {
    throw new Error(`Missing stack README markers in ${STACK_README_PATH}`);
  }
  let section = currentText.slice(begin, end + README_STACK_END.length);
  const replacements = [
    [
      /https:\/\/cdn\.jsdelivr\.net\/npm\/@simplexai\/localmodels@[^/\s]+\/stack\.sh/,
      `https://cdn.jsdelivr.net/npm/@simplexai/localmodels@${release.npmVersion}/stack.sh`,
      "jsDelivr stack.sh",
    ],
    [
      /https:\/\/releases\.heylinger\.com\/cli\/localmodels\/[^/\s]+\/stack\.sh/,
      `${release.baseUrl}/stack.sh`,
      "CDN stack.sh",
    ],
    [
      /https:\/\/cdn\.jsdelivr\.net\/npm\/@simplexai\/localmodels@[^/\s]+\/stack\.ps1/,
      `https://cdn.jsdelivr.net/npm/@simplexai/localmodels@${release.npmVersion}/stack.ps1`,
      "jsDelivr stack.ps1",
    ],
    [
      /https:\/\/releases\.heylinger\.com\/cli\/localmodels\/[^/\s]+\/stack\.ps1/,
      `${release.baseUrl}/stack.ps1`,
      "CDN stack.ps1",
    ],
  ];
  for (const [pattern, target, label] of replacements) {
    section = replaceExactly(
      section,
      pattern,
      target,
      1,
      `${STACK_README_PATH} ${label}`,
    );
  }
  return (
    currentText.slice(0, begin) +
    section +
    currentText.slice(end + README_STACK_END.length)
  );
}

export function buildFirstRunDocContent(currentText, release) {
  return replaceExactly(
    currentText,
    /(`localmodelsTool` `)([^`]+)(`)/,
    `$1${release.version}$3`,
    1,
    `${FIRST_RUN_DOC_PATH} version`,
  );
}

export function buildLocalModelsDocContent(currentText, release) {
  const intro = replaceExactly(
    currentText,
    /(currently pinned at `)([^`]+)(` in `apps\/desktop\/distribution\/\*\.json`)/,
    `$1${release.version}$3`,
    1,
    `${LOCAL_MODELS_DOC_PATH} intro`,
  );
  return updateMarkdownTablePinRow(
    intro,
    "| Shipped targets & `localmodels` kit",
    release.version,
    LOCAL_MODELS_DOC_PATH,
  );
}

export function buildModelsSetupSpecContent(currentText, release) {
  return replaceExactly(
    currentText,
    /(and localmodels kit )([^\s;]+)(; run verify-models-setup-live\.mjs)/,
    `$1${release.version}$3`,
    1,
    `${MODELS_SETUP_SPEC_PATH} version`,
  );
}
