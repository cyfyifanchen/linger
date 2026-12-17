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
};
const STRING_FLAGS = {
  "--version": "version",
  "--feed-base-url": "feedBaseUrl",
};
const BOOL_FLAGS = {
  "--dry-run": "dryRun",
  "--check": "check",
  "--allow-prerelease": "allowPrerelease",
  "--allow-script-body-changes": "allowScriptBodyChanges",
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
  return opts;
}
