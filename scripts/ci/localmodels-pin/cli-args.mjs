import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_FEED_BASE_URL } from "./url.mjs";

const DEFAULT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const PATH_FLAGS = {
  "--root": "root",
  "--json-summary": "jsonSummary",
  "--write-manifest-dir": "writeManifestDir",
  "--apply-manifest": "applyManifest",
  "--sig": "sigPath",
};
const STRING_FLAGS = {
  "--version": "version",
  "--feed-base-url": "feedBaseUrl",
  "--linger-version": "lingerVersion",
  "--daemon-version": "daemonVersion",
  "--expected-manifest-sha256": "expectedManifestSha256",
  "--expected-version": "expectedVersion",
};
const BOOL_FLAGS = {
  "--dry-run": "dryRun",
  "--check": "check",
  "--allow-prerelease": "allowPrerelease",
  "--allow-script-body-changes": "allowScriptBodyChanges",
  "--manifest-only": "manifestOnly",
  "--apply-distributions": "applyDistributions",
  "--help": "help",
  "-h": "help",
};

export function parseArgs(argv) {
  const opts = { feedBaseUrl: DEFAULT_FEED_BASE_URL, root: DEFAULT_ROOT };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (Object.hasOwn(BOOL_FLAGS, arg)) {
      opts[BOOL_FLAGS[arg]] = true;
    } else if (
      Object.hasOwn(PATH_FLAGS, arg) ||
      Object.hasOwn(STRING_FLAGS, arg)
    ) {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(`${arg} requires a value`);
      }
      if (Object.hasOwn(PATH_FLAGS, arg)) {
        opts[PATH_FLAGS[arg]] = path.resolve(value);
      } else {
        opts[STRING_FLAGS[arg]] = value;
      }
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (opts.dryRun && opts.check) {
    throw new Error("--dry-run cannot be combined with --check");
  }
  if (opts.manifestOnly && opts.applyManifest) {
    throw new Error("--manifest-only cannot be combined with --apply-manifest");
  }
  if (opts.check && (opts.applyManifest || opts.manifestOnly)) {
    throw new Error(
      "--check cannot be combined with --apply-manifest or --manifest-only",
    );
  }
  if (opts.dryRun && opts.writeManifestDir) {
    throw new Error("--dry-run cannot be combined with --write-manifest-dir");
  }
  if (opts.applyManifest && opts.version) {
    throw new Error(
      "--apply-manifest cannot be combined with --version (use --expected-version)",
    );
  }
  if (
    opts.allowScriptBodyChanges &&
    (opts.applyManifest || opts.manifestOnly)
  ) {
    throw new Error(
      "--allow-script-body-changes cannot be combined with --apply-manifest or --manifest-only",
    );
  }
  if (opts.applyManifest && !opts.sigPath) {
    throw new Error("--apply-manifest requires --sig <manifest.json.sig>");
  }
  if (opts.sigPath && !opts.applyManifest) {
    throw new Error("--sig requires --apply-manifest <manifest.json>");
  }
  if (
    (opts.writeManifestDir || opts.applyDistributions) &&
    !opts.manifestOnly
  ) {
    throw new Error(
      "--write-manifest-dir and --apply-distributions require --manifest-only",
    );
  }
  if (
    (opts.expectedManifestSha256 || opts.expectedVersion) &&
    !opts.applyManifest
  ) {
    throw new Error(
      "--expected-manifest-sha256 and --expected-version require --apply-manifest",
    );
  }
  return opts;
}
