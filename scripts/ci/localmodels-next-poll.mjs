#!/usr/bin/env node

import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { sha256Hex } from "../sync-install-stack-pin.mjs";
import { isDirectRun } from "./desktop-smoke-helpers.mjs";
import {
  DEFAULT_NEXT_CHANNEL_URL,
  NEXT_CHANNEL_RELATIVE_PATH,
  loadChannelManifest,
  resolveChannelUrl,
} from "./localmodels-pin/channel-fetch.mjs";
import {
  readCommittedDistributionVersion,
  readHostVersions,
} from "./localmodels-pin/host-state.mjs";
import { writeSummaryFile } from "./localmodels-pin/pin-files.mjs";
import { verifySignedPinManifest } from "./localmodels-pin/pin-policy.mjs";
import {
  STACK_PS1_TARGETS,
  STACK_SH_TARGETS,
} from "./localmodels-pin/stack-scripts.mjs";
import {
  compareKitVersion,
  parseLocalmodelsVersion,
} from "./localmodels-pin/version.mjs";

export {
  DEFAULT_NEXT_CHANNEL_URL,
  NEXT_CHANNEL_RELATIVE_PATH,
  loadChannelManifest,
  readCommittedDistributionVersion,
  readHostVersions,
  resolveChannelUrl,
};

const DEFAULT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const USAGE =
  "Usage: node scripts/ci/localmodels-next-poll.mjs [--json] [--channel-url <url> | --feed-base-url <url>] [--root <dir>] [--daemon-version <ver>] [--linger-version <ver>] [--json-summary <path>]\n";

const STRING_FLAGS = {
  "--channel-url": "channelUrl",
  "--feed-base-url": "feedBaseUrl",
  "--daemon-version": "daemonVersion",
  "--linger-version": "lingerVersion",
};
const PATH_FLAGS = { "--root": "root", "--json-summary": "jsonSummary" };
const BOOL_FLAGS = { "--json": "json", "--help": "help", "-h": "help" };

export function parsePollArgs(argv) {
  const opts = { root: DEFAULT_ROOT, json: false };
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
      opts[PATH_FLAGS[arg] ?? STRING_FLAGS[arg]] = Object.hasOwn(
        PATH_FLAGS,
        arg,
      )
        ? path.resolve(value)
        : value;
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (opts.channelUrl !== undefined && opts.feedBaseUrl !== undefined) {
    throw new Error("--channel-url cannot be combined with --feed-base-url");
  }
  return opts;
}

export async function pollNextChannel(options = {}) {
  const {
    root = DEFAULT_ROOT,
    channelUrl,
    feedBaseUrl,
    daemonVersion,
    lingerVersion,
    fetchImpl,
    publicKeys,
  } = options;
  const committed = readCommittedDistributionVersion(root);
  const host = readHostVersions(root, { daemonVersion, lingerVersion });
  const fetched = await loadChannelManifest({
    channelUrl,
    feedBaseUrl,
    fetchImpl,
  });
  const requiredTargets = [
    ...new Set([
      ...committed.targets,
      ...STACK_SH_TARGETS,
      ...STACK_PS1_TARGETS,
    ]),
  ].sort();

  const manifest = verifySignedPinManifest(
    fetched.manifestBytes,
    fetched.manifestSignature,
    {
      allowPrerelease: true,
      daemonVersion: host.daemonVersion,
      lingerVersion: host.lingerVersion,
      publicKeys,
      requiredTargets,
    },
  );
  if (manifest.channel !== "next") {
    throw new Error(
      `Expected v4/next channel manifest with channel "next", got "${manifest.channel}"`,
    );
  }

  const candidateParsed = parseLocalmodelsVersion(manifest.version);
  const cmp = compareKitVersion(manifest.version, committed.version);
  const shouldBump = cmp > 0;
  return {
    shouldBump,
    reason: shouldBump
      ? "newer_available"
      : cmp === 0
        ? "up_to_date"
        : "not_newer",
    channelUrl: fetched.channelUrl,
    channel: manifest.channel,
    currentVersion: committed.version,
    currentNpmVersion: committed.npmVersion,
    candidateVersion: manifest.version,
    candidateNpmVersion: candidateParsed.npmVersion,
    isPrerelease: candidateParsed.isPrerelease,
    sequence: manifest.sequence,
    publishedAt: manifest.publishedAt,
    sourceCommit: manifest.sourceCommit,
    keyId: manifest.keyId,
    manifestSha256: sha256Hex(fetched.manifestBytes),
    daemonVersion: host.daemonVersion,
    lingerVersion: host.lingerVersion,
  };
}

export async function runNextPoll(argv, deps = {}) {
  const opts = parsePollArgs(argv);
  if (opts.help) return { exitCode: 0, stdout: USAGE, stderr: "" };
  const result = await pollNextChannel({
    root: opts.root,
    channelUrl: opts.channelUrl,
    feedBaseUrl: opts.feedBaseUrl,
    daemonVersion: opts.daemonVersion,
    lingerVersion: opts.lingerVersion,
    fetchImpl: deps.fetchImpl,
    publicKeys: deps.publicKeys,
  });
  writeSummaryFile(opts.jsonSummary, result);
  const stdout = opts.json
    ? `${JSON.stringify(result, null, 2)}\n`
    : result.shouldBump
      ? `v4/next ${result.candidateVersion} is newer than pinned ${result.currentVersion} (bump recommended).\n`
      : `Already up to date at ${result.currentVersion}; v4/next is ${result.candidateVersion} (${result.reason}).\n`;
  return { exitCode: 0, stdout, stderr: "", result };
}

if (isDirectRun(import.meta.url)) {
  runNextPoll(process.argv.slice(2))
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
