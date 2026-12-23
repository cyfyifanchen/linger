#!/usr/bin/env node
/**
 * run_3os.mjs — Unified 3-OS (macOS + Windows 11 + Linux) Real-App
 * Evaluation Orchestrator.
 *
 * Runs local OS legs in-process/child-process and dispatches remote OS legs
 * (`windows`, `linux`, or remote `macos`) over SSH via `runRemoteEvalLeg`,
 * staging cross-compiled `localtools-bench` MCP hosts automatically.
 */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CODEX_EFFORT,
  DEFAULT_CODEX_MODEL,
  DEFAULT_LLAMA_BASE,
  DEFAULT_LOCAL_MODEL,
  detectPlatformName,
  isDirectEntry,
  normalizeEffort,
  resolveEvalOutDir,
  resolveRemoteHosts,
} from "../lib/env.mjs";
import { ensureLlamaServer, runRemoteEvalLeg } from "../lib/remote_lib.mjs";

const RUNNERS_DIR = path.dirname(fileURLToPath(import.meta.url));
const EVAL_ROOT_DIR = path.resolve(RUNNERS_DIR, "..");
const NODE_BIN = process.execPath;

const USAGE = `Usage:
  node run_3os.mjs [options]

Options:
  --os <csv>                 macos,windows,linux (default: macos,windows,linux)
  --runtime <mode>           codex | small-model (default: codex)
  --chain <mode>             component | product (default: component)
  --split <mode>             all | dev | holdout (default: all)
  --rounds <k>               Rounds per scenario (default: 3)
  --model <id>               Model ID (default: ${DEFAULT_CODEX_MODEL} or ${DEFAULT_LOCAL_MODEL})
  --effort <level>           Codex reasoning effort (default: ${DEFAULT_CODEX_EFFORT})
  --suites <csv|ALIAS>       Scenario selector passed to per-OS runners (default: ALL)
  --label <name>             Output folder tag under LINGER_EVAL_OUT_DIR/reports/
  --mcp-url <url>            Explicit local MCP endpoint URL override
  --live-cua                 Enable live TestUIBenchmarkHost CUA in small-model runs (default: true)
  --no-live-cua              Disable live CUA in small-model runs
  --auto-m5                  Auto-start remote M5 llama-server once for local small-model runs
  --llama-base <url>         Local llama-server URL (default: ${DEFAULT_LLAMA_BASE})
  --win-llama-base <url>     Windows 11 local PolyStrata/llama URL override (default: http://127.0.0.1:18101)
  --linux-llama-base <url>   Linux llama-server URL override
  --win-host <user@host>     Windows 11 SSH target (defaults to LINGER_WIN_HOST)
  --linux-host <u@host>      Linux SSH target (defaults to LINGER_LINUX_HOST)
  --m5-host <user@host>      macOS M5 SSH target (defaults to LINGER_M5_HOST)
  --remote-macos             Dispatch macOS leg to --m5-host over SSH even when running on macOS
  --timeout <sec>            Global per-trial timeout override
  --parallel                 Dispatch OS legs concurrently (default: sequential)
  --dry-run                  Validate plan & generate per-OS dry-run manifests without LLM calls
  -h, --help                 Show this help
`;

export function parse3OsArgs(argv) {
  const hosts = resolveRemoteHosts();
  const cfg = {
    oses: ["macos", "windows", "linux"],
    runtime: "codex",
    chain: "component",
    split: "all",
    rounds: 3,
    model: "",
    rawEffort: DEFAULT_CODEX_EFFORT,
    suites: "ALL",
    label: "",
    mcpUrl: "",
    liveCua: true,
    autoM5: false,
    llamaBase: DEFAULT_LLAMA_BASE,
    winLlamaBase: process.env.LINGER_WIN_LLAMA_BASE || "http://127.0.0.1:18101",
    linuxLlamaBase: process.env.LINGER_LINUX_LLAMA_BASE || "",
    winHost: hosts.winHost,
    linuxHost: hosts.linuxHost,
    m5Host: hosts.m5Host,
    remoteMacos: false,
    timeoutSec: 0,
    parallel: false,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      cfg.help = true;
      return cfg;
    } else if (a === "--os" && argv[i + 1]) {
      cfg.oses = argv[++i]
        .split(",")
        .map((s) => detectPlatformName(s))
        .filter(Boolean);
    } else if (a === "--runtime" && argv[i + 1]) {
      cfg.runtime = argv[++i].toLowerCase();
    } else if (a === "--chain" && argv[i + 1]) {
      cfg.chain = argv[++i].toLowerCase();
    } else if (a === "--split" && argv[i + 1]) {
      cfg.split = argv[++i].toLowerCase();
    } else if (a === "--rounds" && argv[i + 1]) {
      cfg.rounds = Math.max(1, Number(argv[++i]) || 3);
    } else if (a === "--model" && argv[i + 1]) cfg.model = argv[++i];
    else if (a === "--effort" && argv[i + 1]) cfg.rawEffort = argv[++i];
    else if (a === "--suites" && argv[i + 1]) cfg.suites = argv[++i];
    else if (a === "--label" && argv[i + 1]) cfg.label = argv[++i];
    else if (a === "--mcp-url" && argv[i + 1]) cfg.mcpUrl = argv[++i];
    else if (a === "--live-cua") cfg.liveCua = true;
    else if (a === "--no-live-cua") cfg.liveCua = false;
    else if (a === "--auto-m5") cfg.autoM5 = true;
    else if (a === "--llama-base" && argv[i + 1]) cfg.llamaBase = argv[++i];
    else if (a === "--win-llama-base" && argv[i + 1]) {
      cfg.winLlamaBase = argv[++i];
    } else if (a === "--linux-llama-base" && argv[i + 1]) {
      cfg.linuxLlamaBase = argv[++i];
    } else if (a === "--win-host" && argv[i + 1]) cfg.winHost = argv[++i];
    else if (a === "--linux-host" && argv[i + 1]) cfg.linuxHost = argv[++i];
    else if (a === "--m5-host" && argv[i + 1]) cfg.m5Host = argv[++i];
    else if (a === "--remote-macos") cfg.remoteMacos = true;
    else if (a === "--timeout" && argv[i + 1]) {
      cfg.timeoutSec = Math.max(30, Number(argv[++i]) || 0);
    } else if (a === "--parallel") cfg.parallel = true;
    else if (a === "--dry-run") cfg.dryRun = true;
    else throw new Error(`Unknown flag: ${a}. Use --help.`);
  }

  if (!["codex", "small-model"].includes(cfg.runtime)) {
    throw new Error(`--runtime must be "codex" or "small-model"`);
  }
  if (!["component", "product"].includes(cfg.chain)) {
    throw new Error(`--chain must be "component" or "product"`);
  }
  if (!cfg.model) {
    cfg.model =
      cfg.runtime === "codex" ? DEFAULT_CODEX_MODEL : DEFAULT_LOCAL_MODEL;
  }
  const eff = normalizeEffort(cfg.rawEffort);
  cfg.effort = cfg.runtime === "codex" ? eff.effort : null;
  return cfg;
}

function spawnChild(label, args, env) {
  return new Promise((resolve) => {
    const child = spawn(NODE_BIN, args, { env, stdio: "inherit" });
    child.on("error", (err) =>
      resolve({ label, code: -1, signal: null, error: err.message }),
    );
    child.on("close", (code, signal) => resolve({ label, code, signal }));
  });
}

export async function main(argv = process.argv.slice(2)) {
  const cfg = parse3OsArgs(argv);
  if (cfg.help) {
    process.stdout.write(USAGE);
    return;
  }

  const outDir = resolveEvalOutDir();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const modelTag = cfg.model
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24);
  const runDir = path.join(
    outDir,
    "reports",
    cfg.label
      ? `3os-${cfg.label}-${stamp}`
      : `3os-${cfg.runtime}-${modelTag}-${stamp}`,
  );
  fs.mkdirSync(runDir, { recursive: true });

  const localOs = detectPlatformName();
  let llamaHandle = { llamaBase: cfg.llamaBase, async stop() {} };
  if (
    cfg.runtime === "small-model" &&
    cfg.chain === "component" &&
    cfg.autoM5 &&
    !cfg.dryRun &&
    cfg.oses.includes(localOs) &&
    !(localOs === "macos" && cfg.remoteMacos)
  ) {
    llamaHandle = await ensureLlamaServer({
      modelId: cfg.model,
      llamaBase: cfg.llamaBase,
      autoRemote: true,
      remoteHost: cfg.m5Host,
    });
  }

  const runnerRelPath =
    cfg.runtime === "codex"
      ? "runners/run_ab.mjs"
      : "runners/run_small_model.mjs";
  const runnerScript = path.join(EVAL_ROOT_DIR, runnerRelPath);

  const validInputs = [];
  const blockedInputs = [];
  let hadFailure = false;

  try {
    const jobs = [];
    for (const osName of cfg.oses) {
      const isLocalLeg =
        cfg.dryRun ||
        (osName === localOs && !(osName === "macos" && cfg.remoteMacos));
      const targetHost =
        osName === "windows"
          ? cfg.winHost
          : osName === "linux"
            ? cfg.linuxHost
            : cfg.m5Host;

      if (!isLocalLeg && !targetHost) {
        const envHint =
          osName === "windows"
            ? "LINGER_WIN_HOST"
            : osName === "linux"
              ? "LINGER_LINUX_HOST"
              : "LINGER_M5_HOST";
        blockedInputs.push(
          `${osName}:${cfg.runtime}:${envHint} not configured`,
        );
        hadFailure = true;
        continue;
      }

      const outJson = path.join(runDir, `${osName}-${cfg.runtime}.json`);
      const baseArgs = [
        "--platform",
        osName,
        "--suites",
        cfg.suites,
        "--split",
        cfg.split,
        "--rounds",
        String(cfg.rounds),
        "--chain",
        cfg.chain,
        "--model",
        cfg.model,
      ];
      if (cfg.runtime === "codex" && cfg.effort) {
        baseArgs.push("--effort", cfg.effort);
      }
      if (cfg.runtime === "small-model") {
        const legLlamaBase = isLocalLeg
          ? llamaHandle.llamaBase
          : osName === "windows"
            ? cfg.winLlamaBase
            : cfg.linuxLlamaBase || cfg.llamaBase;
        baseArgs.push("--llama-base", legLlamaBase);
        if (cfg.liveCua) baseArgs.push("--live-cua");
      }
      if (cfg.mcpUrl && isLocalLeg) {
        baseArgs.push("--mcp-url", cfg.mcpUrl);
      }
      if (cfg.timeoutSec > 0) {
        baseArgs.push("--timeout", String(cfg.timeoutSec));
      }
      if (cfg.dryRun) {
        baseArgs.push("--dry-run");
      }

      if (isLocalLeg) {
        jobs.push(async () => {
          const res = await spawnChild(
            `${osName}-${cfg.runtime}`,
            [runnerScript, ...baseArgs, "--out", outJson],
            process.env,
          );
          if (!fs.existsSync(outJson)) {
            hadFailure = true;
            blockedInputs.push(
              `${osName}:${cfg.runtime}:Runner exited code=${res.code} without report`,
            );
          } else {
            if (res.code !== 0) hadFailure = true;
            validInputs.push({ osName, outJson, exitCode: res.code });
          }
        });
      } else {
        jobs.push(async () => {
          try {
            const remoteRes = await runRemoteEvalLeg({
              targetOs: osName,
              host: targetHost,
              evalRootDir: EVAL_ROOT_DIR,
              runnerRelPath,
              runnerArgs: baseArgs,
              localOutJson: outJson,
            });
            if (!fs.existsSync(outJson)) {
              hadFailure = true;
              blockedInputs.push(
                `${osName}:${cfg.runtime}:Remote runner exited code=${remoteRes.exitCode} without report`,
              );
            } else {
              if (remoteRes.exitCode !== 0) hadFailure = true;
              validInputs.push({
                osName,
                outJson,
                exitCode: remoteRes.exitCode,
              });
            }
          } catch (err) {
            hadFailure = true;
            blockedInputs.push(
              `${osName}:${cfg.runtime}:${err instanceof Error ? err.message : String(err)}`,
            );
          }
        });
      }
    }

    if (cfg.parallel) {
      await Promise.all(jobs.map((fn) => fn()));
    } else {
      for (const fn of jobs) {
        await fn();
      }
    }
  } finally {
    await llamaHandle.stop();
  }

  const gateMode = cfg.runtime === "codex" ? "large" : "small";
  const sumArgs = [
    path.join(RUNNERS_DIR, "summarize_3os.mjs"),
    "--gate-mode",
    gateMode,
  ];
  for (const item of validInputs) {
    const flag =
      !cfg.dryRun && item.exitCode !== 0 ? "--failed-input" : "--input";
    sumArgs.push(flag, `${item.osName}:${cfg.runtime}:${item.outJson}`);
  }
  for (const blk of blockedInputs) {
    sumArgs.push("--blocked", blk);
  }
  if (validInputs.length > 0 || blockedInputs.length > 0) {
    sumArgs.push(
      "--out",
      path.join(runDir, "3os-scorecard.md"),
      "--json",
      path.join(runDir, "3os-scorecard.json"),
    );
    const sumRes = await spawnChild("summarize-3os", sumArgs, process.env);
    if (sumRes.code !== 0) hadFailure = true;
  }

  if (hadFailure && !cfg.dryRun) {
    process.exitCode = 1;
  }
}

if (isDirectEntry(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(
      `run_3os error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
