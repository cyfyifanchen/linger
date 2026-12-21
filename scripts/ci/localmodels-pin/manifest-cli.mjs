import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { sha256Hex } from "../../sync-install-stack-pin.mjs";
import {
  applyDistributionUpdates,
  discoverDistributionTargets,
  planDistributionUpdates,
} from "./distribution.mjs";
import { loadManifestArtifacts } from "./fetch.mjs";
import { formatDiffSummary, writeSummaryFile } from "./pin-files.mjs";
import { verifySignedPinManifest } from "./pin-policy.mjs";
import { parseLocalmodelsVersion } from "./version.mjs";

const SHA256_RE = /^[0-9a-f]{64}$/;

function buildManifestSummary(mode, manifest, manifestSha256, extra) {
  return {
    mode,
    version: manifest.version,
    npmVersion: manifest.npmVersion,
    channel: manifest.channel,
    keyId: manifest.keyId,
    sourceCommit: manifest.sourceCommit,
    manifestSha256,
    ...extra,
  };
}

function verifyAndPlanDistributions(
  manifestBytes,
  manifestSignature,
  opts,
  deps,
  expectedVersion,
) {
  const targets = discoverDistributionTargets(opts.root);
  const manifest = verifySignedPinManifest(manifestBytes, manifestSignature, {
    expectedVersion,
    allowPrerelease: opts.allowPrerelease,
    lingerVersion: opts.lingerVersion,
    daemonVersion: opts.daemonVersion,
    publicKeys: deps.publicKeys,
    requiredTargets: targets,
  });
  const plans = planDistributionUpdates({
    root: opts.root,
    manifest,
    distributionTargets: targets,
  });
  return { manifest, plans, manifestSha256: sha256Hex(manifestBytes) };
}

export async function runManifestOnlyMode(opts, deps) {
  if (
    parseLocalmodelsVersion(opts.version).isPrerelease &&
    !opts.allowPrerelease
  ) {
    throw new Error(`Prerelease "${opts.version}" requires --allow-prerelease`);
  }
  const artifacts = await loadManifestArtifacts({
    version: opts.version,
    feedBaseUrl: opts.feedBaseUrl,
    fetchImpl: deps.fetchImpl,
  });
  const { manifest, plans, manifestSha256 } = verifyAndPlanDistributions(
    artifacts.manifestBytes,
    artifacts.manifestSignature,
    opts,
    deps,
    opts.version,
  );
  if (opts.writeManifestDir) {
    mkdirSync(opts.writeManifestDir, { recursive: true });
    writeFileSync(
      path.join(opts.writeManifestDir, "manifest.json"),
      artifacts.manifestBytes,
    );
    writeFileSync(
      path.join(opts.writeManifestDir, "manifest.json.sig"),
      `${artifacts.manifestSignature.trim()}\n`,
      "utf8",
    );
  }
  const updatedFiles =
    opts.applyDistributions && !opts.dryRun
      ? applyDistributionUpdates(plans)
      : [];
  const summary = buildManifestSummary(
    "manifest-only",
    manifest,
    manifestSha256,
    {
      updatedFiles,
      changedFiles: plans
        .filter((p) => p.canonicalChanged)
        .map((p) => p.relativePath),
    },
  );
  writeSummaryFile(opts.jsonSummary, summary);
  return {
    exitCode: 0,
    stdout: formatDiffSummary(plans, manifest.version),
    stderr: "",
    summary,
  };
}

export function runApplyManifestMode(opts, deps) {
  if (!existsSync(opts.applyManifest)) {
    throw new Error(`Missing manifest: ${opts.applyManifest}`);
  }
  if (!existsSync(opts.sigPath)) {
    throw new Error(`Missing signature: ${opts.sigPath}`);
  }
  const manifestBytes = readFileSync(opts.applyManifest);
  const manifestSignature = readFileSync(opts.sigPath, "utf8");
  const actualSha = sha256Hex(manifestBytes);
  if (opts.expectedManifestSha256) {
    const want = opts.expectedManifestSha256.trim().toLowerCase();
    if (!SHA256_RE.test(want) || actualSha !== want) {
      throw new Error(
        `manifest.json SHA-256 mismatch: expected ${opts.expectedManifestSha256}, got ${actualSha}`,
      );
    }
  }
  const { manifest, plans, manifestSha256 } = verifyAndPlanDistributions(
    manifestBytes,
    manifestSignature,
    opts,
    deps,
    opts.expectedVersion,
  );
  const updatedFiles = opts.dryRun ? [] : applyDistributionUpdates(plans);
  const summary = buildManifestSummary(
    "apply-manifest",
    manifest,
    manifestSha256,
    { updatedFiles },
  );
  writeSummaryFile(opts.jsonSummary, summary);
  return {
    exitCode: 0,
    stdout: `Applied verified localmodels ${manifest.version} manifest (${updatedFiles.length} distribution file(s) updated).\n`,
    stderr: "",
    summary,
  };
}
