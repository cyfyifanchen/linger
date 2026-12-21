import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  canonicalLfBytes,
  renderInstallPinContent,
  renderPowershellBlock,
  renderShellBlock,
} from "../../sync-install-stack-pin.mjs";
import {
  atomicWritePreservingMode,
  buildDistributionContent,
  buildExpectedLocalmodelsTool,
  computeLineDiffs,
  discoverDistributionTargets,
  planDistributionUpdates,
  planTextFile,
} from "./distribution.mjs";
import {
  FIRST_RUN_DOC_PATH,
  LOCAL_MODELS_DOC_PATH,
  MODELS_SETUP_SPEC_PATH,
  STACK_README_PATH,
  buildFirstRunDocContent,
  buildLocalModelsDocContent,
  buildModelsSetupSpecContent,
  buildReadmeContent,
} from "./doc-pins.mjs";
import { STACK_PS1_PATH, STACK_SH_PATH } from "./stack-scripts.mjs";

export {
  buildDistributionContent,
  buildExpectedLocalmodelsTool,
  discoverDistributionTargets,
  planDistributionUpdates,
};

const INSTALL_SH_PATH = "scripts/install/install.sh";
const INSTALL_PS1_PATH = "scripts/install/install.ps1";
const DEFAULT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const DEFAULT_SYNC_SCRIPT = path.join(
  DEFAULT_ROOT,
  "scripts",
  "sync-install-stack-pin.mjs",
);

function planLauncherFile(root, relativePath, nextCanonicalBytes) {
  const fullPath = path.join(root, relativePath);
  if (!existsSync(fullPath))
    throw new Error(`Missing target file: ${relativePath}`);
  const currentBytes = readFileSync(fullPath);
  const currentCanonical = canonicalLfBytes(currentBytes);
  const canonicalChanged =
    Buffer.compare(currentCanonical, nextCanonicalBytes) !== 0;
  return {
    relativePath,
    fullPath,
    nextBytes: nextCanonicalBytes,
    changed: Buffer.compare(currentBytes, nextCanonicalBytes) !== 0,
    canonicalChanged,
    syncedByHelper: false,
    diff: canonicalChanged
      ? computeLineDiffs(
          currentCanonical.toString("utf8"),
          nextCanonicalBytes.toString("utf8"),
        )
      : undefined,
  };
}

export function planUpdates({
  root,
  release,
  distributionTargets = discoverDistributionTargets(root),
}) {
  const pins = {
    npmVersion: release.npmVersion,
    shSha256: release.stackShSha256,
    psSha256: release.stackPs1Sha256,
  };
  return [
    ...planDistributionUpdates({
      root,
      manifest: release,
      distributionTargets,
    }),
    planLauncherFile(root, STACK_SH_PATH, release.stackShBytes),
    planLauncherFile(root, STACK_PS1_PATH, release.stackPs1Bytes),
    planTextFile(
      root,
      INSTALL_SH_PATH,
      (c) =>
        renderInstallPinContent(c, INSTALL_SH_PATH, (eol) =>
          renderShellBlock(pins, eol),
        ).updated,
      { syncedByHelper: true },
    ),
    planTextFile(
      root,
      INSTALL_PS1_PATH,
      (c) =>
        renderInstallPinContent(c, INSTALL_PS1_PATH, (eol) =>
          renderPowershellBlock(pins, eol),
        ).updated,
      { syncedByHelper: true },
    ),
    planTextFile(root, STACK_README_PATH, (c) =>
      buildReadmeContent(c, release),
    ),
    planTextFile(root, FIRST_RUN_DOC_PATH, (c) =>
      buildFirstRunDocContent(c, release),
    ),
    planTextFile(root, LOCAL_MODELS_DOC_PATH, (c) =>
      buildLocalModelsDocContent(c, release),
    ),
    planTextFile(root, MODELS_SETUP_SPEC_PATH, (c) =>
      buildModelsSetupSpecContent(c, release),
    ),
  ];
}

export function writeSummaryFile(jsonSummary, payload) {
  if (!jsonSummary) return;
  mkdirSync(path.dirname(jsonSummary), { recursive: true });
  writeFileSync(jsonSummary, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

function defaultRunNodeScript(scriptPath, args, cwd) {
  execFileSync(process.execPath, [scriptPath, ...args], {
    cwd,
    stdio: "pipe",
    windowsHide: true,
  });
}

export function applyUpdates(
  plans,
  {
    root = DEFAULT_ROOT,
    syncScriptPath = DEFAULT_SYNC_SCRIPT,
    runNodeScript = defaultRunNodeScript,
  } = {},
) {
  plans
    .filter((entry) => entry.changed && !entry.syncedByHelper)
    .forEach((entry, index) =>
      atomicWritePreservingMode(entry.fullPath, entry.nextBytes, index),
    );
  runNodeScript(syncScriptPath, ["--write", "--root", root], root);
  runNodeScript(syncScriptPath, ["--check", "--root", root], root);
  return plans
    .filter((entry) => entry.changed)
    .map((entry) => entry.relativePath);
}

export function formatDiffSummary(plans, version) {
  const changed = plans.filter((entry) => entry.canonicalChanged);
  const lines = [
    `localmodels pin plan for ${version} (${changed.length}/${plans.length} files changed):`,
  ];
  for (const plan of plans) {
    if (!plan.canonicalChanged) {
      lines.push(`  [ok]     ${plan.relativePath}`);
      continue;
    }
    lines.push(
      `  [update] ${plan.relativePath} (${plan.diff?.changedLines ?? 0} changed line(s))`,
    );
    for (const sample of plan.diff?.samples ?? []) {
      if (sample.before !== undefined)
        lines.push(`    - L${sample.line}: ${sample.before}`);
      if (sample.after !== undefined)
        lines.push(`    + L${sample.line}: ${sample.after}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
