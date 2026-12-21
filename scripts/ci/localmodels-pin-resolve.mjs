#!/usr/bin/env node

import process from "node:process";

import { isDirectRun } from "./desktop-smoke-helpers.mjs";
import { checkLocalConsistency } from "./localmodels-pin/check-local.mjs";
import { parseArgs } from "./localmodels-pin/cli-args.mjs";
import { discoverDistributionTargets } from "./localmodels-pin/distribution.mjs";
import { loadReleaseArtifacts } from "./localmodels-pin/fetch.mjs";
import {
  runApplyManifestMode,
  runManifestOnlyMode,
} from "./localmodels-pin/manifest-cli.mjs";
import {
  applyUpdates,
  formatDiffSummary,
  planUpdates,
  writeSummaryFile,
} from "./localmodels-pin/pin-files.mjs";
import { validateReleaseBundle } from "./localmodels-pin/release-bundle.mjs";
import { assertNoUnauthorizedScriptBodyChanges } from "./localmodels-pin/stack-guard.mjs";
import { parseLocalmodelsVersion } from "./localmodels-pin/version.mjs";

export { parseArgs };
export * from "./localmodels-pin/check-local.mjs";
export * from "./localmodels-pin/distribution.mjs";
export * from "./localmodels-pin/fetch.mjs";
export * from "./localmodels-pin/manifest.mjs";
export * from "./localmodels-pin/pin-files.mjs";
export * from "./localmodels-pin/pin-policy.mjs";
export * from "./localmodels-pin/release-bundle.mjs";
export * from "./localmodels-pin/stack-guard.mjs";
export * from "./localmodels-pin/stack-scripts.mjs";
export * from "./localmodels-pin/url.mjs";
export * from "./localmodels-pin/version.mjs";

const USAGE =
  "Usage: node scripts/ci/localmodels-pin-resolve.mjs " +
  "[--version <V> | --check | --manifest-only --version <V> | --apply-manifest <file> --sig <sig>]\n";

export async function runResolve(argv, deps = {}) {
  const opts = parseArgs(argv);
  if (opts.help) return { exitCode: 0, stdout: USAGE, stderr: "" };
  if (opts.applyManifest) return runApplyManifestMode(opts, deps);
  if (opts.manifestOnly) {
    if (!opts.version) {
      throw new Error("--manifest-only requires --version <version>");
    }
    return runManifestOnlyMode(opts, deps);
  }
  if (opts.check && !opts.version) {
    const result = checkLocalConsistency({ root: opts.root });
    const summary = {
      mode: "check-local",
      version: result.version,
      npmVersion: result.npmVersion,
      mismatches: result.mismatches,
    };
    writeSummaryFile(opts.jsonSummary, summary);
    if (result.mismatches.length > 0) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Local localmodels pin drift detected:\n- ${result.mismatches.join("\n- ")}\n`,
        summary,
      };
    }
    return {
      exitCode: 0,
      stdout: `Verified local localmodels pins (${result.version} / ${result.npmVersion}).\n`,
      stderr: "",
      summary,
    };
  }
  if (!opts.version) {
    throw new Error(
      "Missing --version <version> (or pass --check / --apply-manifest)",
    );
  }
  if (
    parseLocalmodelsVersion(opts.version).isPrerelease &&
    !opts.allowPrerelease
  ) {
    throw new Error(`Prerelease "${opts.version}" requires --allow-prerelease`);
  }

  const distributionTargets = discoverDistributionTargets(opts.root);
  const artifacts = await loadReleaseArtifacts({
    version: opts.version,
    feedBaseUrl: opts.feedBaseUrl,
    fetchImpl: deps.fetchImpl,
  });
  const release = validateReleaseBundle({
    ...artifacts,
    version: opts.version,
    distributionTargets,
    allowPrerelease: opts.allowPrerelease,
    lingerVersion: opts.lingerVersion,
    daemonVersion: opts.daemonVersion,
    publicKeys: deps.publicKeys,
  });
  const scriptBodyGuard = assertNoUnauthorizedScriptBodyChanges({
    root: opts.root,
    stackShBytes: release.stackShBytes,
    stackPs1Bytes: release.stackPs1Bytes,
    allowScriptBodyChanges: opts.allowScriptBodyChanges,
  });
  const plans = planUpdates({
    root: opts.root,
    release,
    distributionTargets,
  });
  const changedFiles = plans
    .filter((p) => p.canonicalChanged)
    .map((p) => p.relativePath);
  const summary = {
    mode: opts.check ? "check-remote" : opts.dryRun ? "dry-run" : "write",
    version: release.version,
    npmVersion: release.npmVersion,
    channel: release.channel,
    keyId: release.keyId,
    sourceCommit: release.sourceCommit,
    manifestSha256: release.manifestSha256,
    scriptBodyChangedFiles: scriptBodyGuard.changedScripts,
    changedFiles,
  };
  writeSummaryFile(opts.jsonSummary, summary);
  if (opts.check) {
    return changedFiles.length > 0
      ? {
          exitCode: 1,
          stdout: formatDiffSummary(plans, release.version),
          stderr: `Local pins differ from ${release.version}: ${changedFiles.join(", ")}\n`,
          summary,
        }
      : {
          exitCode: 0,
          stdout: `Local pins match verified localmodels ${release.version}.\n`,
          stderr: "",
          summary,
        };
  }
  if (!opts.dryRun) {
    applyUpdates(plans, {
      root: opts.root,
      syncScriptPath: deps.syncScriptPath,
      runNodeScript: deps.runNodeScript,
    });
  }
  return {
    exitCode: 0,
    stdout: formatDiffSummary(plans, release.version),
    stderr: "",
    summary,
  };
}

if (isDirectRun(import.meta.url)) {
  runResolve(process.argv.slice(2))
    .then((res) => {
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
      process.exitCode = res.exitCode;
    })
    .catch((err) => {
      process.stderr.write(
        `${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exitCode = 1;
    });
}
