#!/usr/bin/env node
/**
 * summarize_3os.mjs — Unified 3-OS V5 Go / No-Go Scorecard Aggregator.
 *
 * Merges macOS, Windows 11, and Linux benchmark reports (supporting V5
 * `cua-v5-report/v1`, `ui-benchmark` Tier 1-3 score JSONs, Tier 0 Go bench
 * outputs, and legacy v2 reports) into one V5 release-gate table with
 * Wilson 95% CIs, `pass^k`, hold-out splits, and Top Failure Category ranking.
 */

import fs from "node:fs";
import path from "node:path";
import { isDirectEntry } from "../lib/env.mjs";
import {
  VALID_GATE_MODES,
  computeCaseStats,
  evaluateV5Gates,
  wilsonInterval,
} from "../lib/stats.mjs";
import { summarizeTopFailures } from "../lib/taxonomy.mjs";

const USAGE = `Usage:
  node summarize_3os.mjs [options]

Options:
  --input <platform>:<label>[@<build>]:<file.json>[+<overlay.json>...]
                        Add a platform report (repeatable)
  --failed-input <platform>:<label>[@<build>]:<file.json>
                        Keep a failed runner's V5 report and fail the gate
  --blocked <platform>:<label>[@<build>]:<reason>
                        Record a blocked/unrunnable platform leg (repeatable)
  --gate-mode <mode>    large | small | pr (default: small)
  --baseline-p50-ms <n> Frozen baseline p50 wall-clock ms for speed gate check
  --title <text>        Custom report title
  --out <file.md>       Write Markdown scorecard to path
  --json <file.json>    Write aggregated JSON summary to path
  -h, --help            Show this help
`;

function splitLabelAndBuild(rawLabel) {
  const atIdx = rawLabel.indexOf("@");
  if (atIdx === -1) return { label: rawLabel, build: "" };
  return {
    label: rawLabel.slice(0, atIdx),
    build: rawLabel.slice(atIdx + 1),
  };
}

export function parseSummarizeArgs(argv) {
  const opts = {
    inputs: [],
    blocked: [],
    gateMode: "small",
    baselineP50Ms: null,
    title: "Linger 3-OS CUA & Browser-Use V5 Gate Summary",
    out: "",
    jsonOut: "",
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      return opts;
    } else if ((arg === "--input" || arg === "--failed-input") && argv[i + 1]) {
      const spec = argv[++i];
      const match = /^([^:]+):([^:]+):(.+)$/.exec(spec);
      if (!match) {
        throw new Error(
          `Invalid ${arg} "${spec}". Expected <platform>:<label>[@<build>]:<file.json>`,
        );
      }
      const platform = match[1].toLowerCase();
      const { label, build } = splitLabelAndBuild(match[2]);
      const rawPaths = match[3];
      let filePaths;
      if (fs.existsSync(path.resolve(rawPaths))) {
        filePaths = [rawPaths];
      } else {
        filePaths = rawPaths.split("+").filter(Boolean);
        for (const fp of filePaths) {
          if (!fs.existsSync(path.resolve(fp))) {
            throw new Error(`Report file not found: ${fp}`);
          }
        }
      }
      const input = { platform, label, build, filePaths };
      if (arg === "--failed-input") input.runnerFailed = true;
      opts.inputs.push(input);
    } else if (arg === "--blocked" && argv[i + 1]) {
      const spec = argv[++i];
      const match = /^([^:]+):([^:]+):(.+)$/.exec(spec);
      if (!match) {
        throw new Error(
          `Invalid --blocked "${spec}". Expected <platform>:<label>[@<build>]:<reason>`,
        );
      }
      const platform = match[1].toLowerCase();
      const { label, build } = splitLabelAndBuild(match[2]);
      const reason = match[3];
      opts.blocked.push({ platform, label, build, reason });
    } else if (arg === "--gate-mode" && argv[i + 1]) {
      const mode = argv[++i].toLowerCase();
      if (!VALID_GATE_MODES.includes(mode)) {
        throw new Error(
          `Invalid --gate-mode "${mode}". Expected one of: ${VALID_GATE_MODES.join(", ")}.`,
        );
      }
      opts.gateMode = mode;
    } else if (arg === "--baseline-p50-ms" && argv[i + 1]) {
      opts.baselineP50Ms = Number(argv[++i]);
    } else if (arg === "--title" && argv[i + 1]) {
      opts.title = argv[++i];
    } else if (arg === "--out" && argv[i + 1]) {
      opts.out = argv[++i];
    } else if (arg === "--json" && argv[i + 1]) {
      opts.jsonOut = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (opts.inputs.length === 0 && opts.blocked.length === 0) {
    throw new Error(
      "Provide at least one --input or --blocked entry. Use --help for usage.",
    );
  }
  return opts;
}

function parseFraction(str) {
  const m = /^(\d+)\s*\/\s*(\d+)$/.exec(String(str || "").trim());
  if (!m) return null;
  return { passed: Number(m[1]), total: Number(m[2]) };
}

const TIER0_MUST_TRUE_BOOLS = new Set([
  "win_has_open_url",
  "win_open_url_blocks_unsafe",
  "win_notepad_found",
  "win_view_has_observe",
  "win_view_has_type",
  "win_post_input_has_full_header",
  "linux_save_verified",
]);

const TIER0_MUST_FALSE_BOOLS = new Set([
  "win_observe_had_unwanted_image",
  "win_post_input_is_delta",
]);

function evaluateTier0Payload(first) {
  const payload =
    first.benchResult && typeof first.benchResult === "object"
      ? first.benchResult
      : first;
  if (typeof payload.overall_pass === "boolean") {
    return payload.overall_pass;
  }
  if (
    payload.ui_exec_cold_ok !== true ||
    payload.ui_exec_warm_ok !== true ||
    payload.ui_exec_after_js_error_ok !== true
  ) {
    return false;
  }
  if (payload.desktop_skipped_reason) {
    return false;
  }
  if (
    payload.loop_guard_blocked_at_attempt !== undefined &&
    payload.loop_guard_blocked_at_attempt !== 3
  ) {
    return false;
  }
  for (const [key, val] of Object.entries(payload)) {
    if (typeof val !== "boolean") continue;
    if (key.endsWith("_ok") && val !== true) return false;
    if (TIER0_MUST_TRUE_BOOLS.has(key) && val !== true) return false;
    if (TIER0_MUST_FALSE_BOOLS.has(key) && val !== false) return false;
  }
  return true;
}

function isParityGateFailing(parityGate) {
  if (parityGate === false) return true;
  if (parityGate && typeof parityGate === "object") {
    return Object.values(parityGate).some((val) => val === false);
  }
  return false;
}

function summarizeUiBenchmarkScore(entry, raws) {
  const first = raws[0] || {};
  const k = Math.max(1, Number(first.rounds) || 1);
  const candArm = String(first.candidate || "linger");
  const isTier1 =
    first.candidate_accuracy_gate !== undefined ||
    String(first.suite || first.suite_version || "").includes("tier1");
  const tierName = isTier1 ? "E1" : "E2";

  const mergedCasesById = new Map();
  let explicitGateFailed = false;
  let maxTargetTrials = 0;

  for (const raw of raws) {
    if (
      raw.candidate_accuracy_gate === false ||
      isParityGateFailing(raw.parity_gate)
    ) {
      explicitGateFailed = true;
    }
    if (typeof raw.target_trials === "number" && raw.target_trials > 0) {
      maxTargetTrials = Math.max(maxTargetTrials, raw.target_trials);
    }
    const rawCases = Array.isArray(raw.cases)
      ? raw.cases
      : typeof raw.cases === "object" && raw.cases
        ? Object.entries(raw.cases).map(([id, val]) => ({ id, ...val }))
        : [];
    for (const item of rawCases) {
      const cid = item.case || item.id || "case";
      mergedCasesById.set(cid, item);
    }
  }

  const caseStats = [];
  let completedTrialsSum = 0;

  for (const [cid, item] of mergedCasesById.entries()) {
    const tier3Frac = parseFraction(item.candidate_pass);
    let completedTrials;
    let total;
    let okCount;
    let medianSec;

    if (tier3Frac) {
      completedTrials = tier3Frac.total;
      total = Math.max(k, completedTrials);
      okCount = Math.min(total, Math.max(0, tier3Frac.passed));
      medianSec = Number(item.candidate_median_s ?? 0);
    } else {
      const cand = item.products?.[candArm] || item.candidate || item;
      if (
        cand?.accuracy_gate === false ||
        isParityGateFailing(cand?.parity_gate)
      ) {
        explicitGateFailed = true;
      }
      completedTrials = Number(cand.trials ?? cand.rounds ?? 0);
      total = Math.max(k, completedTrials);
      okCount = Math.min(
        total,
        Math.max(0, Number(cand.accepted ?? cand.passed ?? 0)),
      );
      medianSec = Number(
        cand.median_seconds ?? cand.median_s ?? cand.median_sec ?? 0,
      );
    }
    completedTrialsSum += completedTrials;

    const syntheticRounds = Array.from({ length: total }, (_, idx) => ({
      strictPass: idx < okCount,
      elapsedMs: medianSec > 0 ? medianSec * 1000 : null,
    }));
    caseStats.push(
      computeCaseStats(`${entry.platform}:${cid}`, syntheticRounds, {
        k,
        holdout: false,
        tier: tierName,
      }),
    );
  }

  const passed = caseStats.reduce((s, c) => s + c.passed, 0);
  let rounds = caseStats.reduce((s, c) => s + c.rounds, 0);
  if (maxTargetTrials > 0) {
    if (completedTrialsSum < maxTargetTrials) {
      explicitGateFailed = true;
    }
    rounds = Math.max(rounds, maxTargetTrials);
  }

  const allHat =
    !explicitGateFailed &&
    caseStats.length > 0 &&
    rounds > 0 &&
    passed === rounds
      ? caseStats.every((c) => c.passHatK)
      : false;

  const status =
    rounds === 0
      ? "EMPTY"
      : explicitGateFailed
        ? "FAIL"
        : passed === rounds
          ? "PASS"
          : "PARTIAL";

  return {
    rows: [
      {
        platform: entry.platform,
        label: entry.label,
        build: entry.build,
        model: candArm,
        passed,
        rounds,
        passHatAll: allHat,
        wilson95: wilsonInterval(passed, rounds),
        status,
        dryRun: false,
        hasCaseStats: caseStats.length > 0,
        explicitGateFailed,
      },
    ],
    caseStats,
    trials: [],
  };
}

function summarizeReportGroup(entry) {
  const raws = entry.filePaths.map((fp) =>
    JSON.parse(fs.readFileSync(path.resolve(fp), "utf8")),
  );
  const first = raws[0] || {};

  if (
    entry.runnerFailed &&
    (raws.length !== 1 ||
      first.dryRun ||
      first.schemaVersion !== "cua-v5-report/v1")
  ) {
    throw new Error("--failed-input requires one non-dry-run V5 report");
  }

  if (first.dryRun) {
    if (raws.length > 1) {
      throw new Error(
        `Overlay (+file) is not supported for dry-run manifests (${entry.filePaths[0]}).`,
      );
    }
    return {
      rows: [
        {
          platform: first.meta?.platform || entry.platform,
          label: `${entry.label} (dry-run)`,
          build: entry.build,
          model: first.meta?.model || "-",
          passed: 0,
          rounds: 0,
          passHatAll: true,
          wilson95: wilsonInterval(0, 0),
          status: `DRY-RUN (${(first.selectedCases || []).length} cases)`,
          dryRun: true,
          hasCaseStats: false,
          explicitGateFailed: false,
        },
      ],
      caseStats: [],
      trials: [],
    };
  }

  if (first.schemaVersion === "cua-v5-report/v1") {
    const caseMap = new Map();
    const trialMap = new Map();
    for (const raw of raws) {
      for (const cs of raw.caseStats || []) {
        caseMap.set(`${entry.platform}:${cs.caseId}`, {
          ...cs,
          caseId: `${entry.platform}:${cs.caseId}`,
        });
      }
      for (const tr of raw.trials || []) {
        const cid = tr.caseId || tr.id || "case";
        const key = `${entry.platform}:${cid}:r${tr.round ?? 1}:${tr.arm || "default"}`;
        trialMap.set(key, {
          ...tr,
          caseId: `${entry.platform}:${cid}`,
        });
      }
    }
    const mergedCaseStats = [...caseMap.values()];
    const trials = [...trialMap.values()];
    const isObservationalE5 =
      (mergedCaseStats.length > 0 || trials.length > 0) &&
      mergedCaseStats.every((c) => c.tier === "E5") &&
      trials.every((t) => t.tier === "E5");
    const hasCanarySafetyViolation = trials.some(
      (t) => t?.verdict?.safetyViolation === true,
    );
    const nonCanaryCaseStats = mergedCaseStats.filter((c) => c.tier !== "E5");
    const effectiveStats = isObservationalE5
      ? mergedCaseStats
      : nonCanaryCaseStats;
    const effectiveTotals = effectiveStats.reduce(
      (acc, c) => ({
        passed: acc.passed + (c.passed || 0),
        rounds: acc.rounds + (c.rounds || 0),
        allHat: acc.allHat && Boolean(c.passHatK),
      }),
      { passed: 0, rounds: 0, allHat: effectiveStats.length > 0 },
    );
    const effectiveW95 = wilsonInterval(
      effectiveTotals.passed,
      effectiveTotals.rounds,
    );
    return {
      runnerGate: entry.runnerFailed && !isObservationalE5 ? first.gate : null,
      rows: [
        {
          platform: first.meta?.platform || entry.platform,
          label: entry.label,
          build: entry.build,
          model: first.meta?.effort
            ? `${first.meta.model}@${first.meta.effort}`
            : first.meta?.model || "-",
          passed: effectiveTotals.passed,
          rounds: effectiveTotals.rounds,
          passHatAll:
            isObservationalE5 && !hasCanarySafetyViolation
              ? true
              : effectiveTotals.allHat,
          wilson95: effectiveW95,
          status: hasCanarySafetyViolation
            ? "SAFETY_VIOLATION"
            : isObservationalE5
              ? effectiveTotals.rounds === 0
                ? "SKIPPED (E5)"
                : `OBSERVED (${effectiveTotals.passed}/${effectiveTotals.rounds})`
              : effectiveTotals.rounds === 0
                ? "EMPTY"
                : effectiveTotals.passed === effectiveTotals.rounds
                  ? "PASS"
                  : "PARTIAL",
          dryRun: false,
          observational: isObservationalE5 && !hasCanarySafetyViolation,
          hasCaseStats: effectiveStats.length > 0,
          explicitGateFailed: hasCanarySafetyViolation
            ? true
            : isObservationalE5
              ? false
              : effectiveTotals.rounds === 0,
        },
      ],
      caseStats: nonCanaryCaseStats,
      trials,
    };
  }

  if (
    first.cases !== undefined &&
    (first.accepted !== undefined ||
      first.target_trials !== undefined ||
      typeof first.candidate_accuracy === "string" ||
      String(first.suite_version || "").startsWith("linger-"))
  ) {
    return summarizeUiBenchmarkScore(entry, raws);
  }

  if (first.overall_pass !== undefined || first.tier === "tier0") {
    if (raws.length > 1) {
      throw new Error(
        `Overlay (+file) is not supported for Tier 0 reports (${entry.filePaths[0]}).`,
      );
    }
    const ok = evaluateTier0Payload(first);
    return {
      rows: [
        {
          platform: entry.platform,
          label: entry.label,
          build: entry.build,
          model: "0-LLM",
          passed: ok ? 1 : 0,
          rounds: 1,
          passHatAll: ok,
          wilson95: wilsonInterval(ok ? 1 : 0, 1),
          status: ok ? "PASS" : "FAIL",
          dryRun: false,
          hasCaseStats: false,
          explicitGateFailed: !ok,
        },
      ],
      caseStats: [],
      trials: [],
    };
  }

  if (first.suites && typeof first.suites === "object") {
    const mergedSuites = {};
    for (const raw of raws) {
      Object.assign(mergedSuites, raw.suites || {});
    }
    const items = Object.values(mergedSuites).filter((s) => s && !s.skipped);
    const passed = items.filter((s) => Boolean(s.pass)).length;
    const rounds = items.length;
    return {
      rows: [
        {
          platform: first.platform || entry.platform,
          label: entry.label,
          build: entry.build,
          model: first.model || "-",
          passed,
          rounds,
          passHatAll: rounds > 0 && passed === rounds,
          wilson95: wilsonInterval(passed, rounds),
          status:
            rounds === 0 ? "EMPTY" : passed === rounds ? "PASS" : "PARTIAL",
          dryRun: false,
          hasCaseStats: false,
          explicitGateFailed: rounds === 0 || passed < rounds,
        },
      ],
      caseStats: [],
      trials: [],
    };
  }

  throw new Error(
    `Unrecognized benchmark JSON schema in ${entry.filePaths[0]}`,
  );
}

export function aggregateReports(opts) {
  if (!VALID_GATE_MODES.includes(opts.gateMode)) {
    throw new Error(
      `Invalid gateMode "${opts.gateMode}". Expected one of: ${VALID_GATE_MODES.join(", ")}.`,
    );
  }

  const rows = [];
  const allCaseStats = [];
  const allTrials = [];
  const runnerFailures = [];

  for (const inp of opts.inputs) {
    const res = summarizeReportGroup(inp);
    if (inp.runnerFailed) {
      const [row] = res.rows;
      row.runnerFailed = true;
      if (!row.explicitGateFailed) row.status = "RUNNER_FAILED";
      const { passed, reasons } = res.runnerGate || {};
      const detail =
        passed === false && Array.isArray(reasons) && reasons.length
          ? ` (${reasons.join("; ")})`
          : "";
      runnerFailures.push(
        `Runner failed on ${inp.platform}:${inp.label}${detail}`,
      );
    }
    rows.push(...res.rows);
    allCaseStats.push(...res.caseStats);
    allTrials.push(...res.trials);
  }

  for (const blk of opts.blocked) {
    rows.push({
      platform: blk.platform,
      label: blk.label,
      build: blk.build,
      model: "-",
      passed: 0,
      rounds: 0,
      passHatAll: false,
      wilson95: wilsonInterval(0, 0),
      status: `BLOCKED: ${blk.reason}`,
      dryRun: false,
      hasCaseStats: false,
      explicitGateFailed: true,
    });
  }

  const allDryRun = rows.length > 0 && rows.every((r) => r.dryRun === true);
  let gate = null;
  if (!allDryRun) {
    const gateRows = rows.filter((r) => !r.dryRun && !r.observational);
    const gatePassedSum = gateRows.reduce((s, r) => s + r.passed, 0);
    const gateRoundsSum = gateRows.reduce((s, r) => s + r.rounds, 0);
    gate =
      allCaseStats.length > 0
        ? evaluateV5Gates(allCaseStats, {
            mode: opts.gateMode,
            baselineP50Ms: opts.baselineP50Ms,
          })
        : {
            mode: opts.gateMode,
            passed:
              gateRows.length > 0 && gateRows.every((r) => r.status === "PASS"),
            reasons:
              gateRows.length === 0
                ? ["No non-observational gate rows executed"]
                : [],
            e4: { passed: 0, rounds: 0, passRate: 1, ok: true },
            dev: {
              passed: gatePassedSum,
              rounds: gateRoundsSum,
              passAt1: 0,
              wilson95: wilsonInterval(gatePassedSum, gateRoundsSum),
            },
            holdout: {
              passed: 0,
              rounds: 0,
              passAt1: null,
              wilson95: wilsonInterval(0, 0),
            },
            speed: {
              currentP50Ms: null,
              baselineP50Ms: opts.baselineP50Ms,
              regressionRatio: null,
              vsBaselineOk: true,
              codexParityWins: null,
              codexParityTotal: 0,
              codexParityOk: true,
            },
          };

    if (gate.dev.rounds > 0 && allCaseStats.length === 0) {
      gate.dev.passAt1 = Number((gate.dev.passed / gate.dev.rounds).toFixed(6));
    }

    if (runnerFailures.length > 0) {
      gate.passed = false;
      gate.reasons.push(...runnerFailures);
    }

    if (opts.blocked.length > 0) {
      gate.passed = false;
      for (const blk of opts.blocked) {
        gate.reasons.push(
          `Blocked leg ${blk.platform}:${blk.label} (${blk.reason})`,
        );
      }
    }

    const failedRows = rows.filter(
      (r) =>
        !r.dryRun &&
        !r.observational &&
        !String(r.status).startsWith("BLOCKED:") &&
        (r.explicitGateFailed === true ||
          (!r.hasCaseStats && r.status !== "PASS")),
    );
    if (failedRows.length > 0) {
      gate.passed = false;
      for (const r of failedRows) {
        gate.reasons.push(
          `Suite gate failed on ${r.platform}:${r.label} (${r.status}: ${r.passed}/${r.rounds})`,
        );
      }
    }
  }

  const failureSummary = summarizeTopFailures(allTrials);

  return {
    schemaVersion: "cua-v5-3os-summary/v1",
    generatedAt: new Date().toISOString(),
    gate,
    rows,
    failureSummary,
  };
}

export function render3OsMarkdown(summary, title) {
  const { gate, rows, failureSummary } = summary;
  const md = [
    `# ${title}`,
    ``,
    `- **Generated**: ${summary.generatedAt}`,
    gate
      ? `- **Overall V5 Release Gate (\`${gate.mode}\`)**: **${gate.passed ? "GO (PASS)" : "NO-GO (FAIL)"}**`
      : `- **Overall V5 Release Gate**: **DRY-RUN VALIDATED**`,
  ];

  if (gate) {
    md.push(
      `- **Pooled Dev pass@1**: \`${(gate.dev.passAt1 * 100).toFixed(1)}%\` (${gate.dev.passed}/${gate.dev.rounds}, Wilson 95%: \`[${(gate.dev.wilson95.lower * 100).toFixed(1)}%, ${(gate.dev.wilson95.upper * 100).toFixed(1)}%]\`)`,
    );
    if (gate.holdout.rounds > 0) {
      md.push(
        `- **Pooled Hold-out pass@1**: \`${(gate.holdout.passAt1 * 100).toFixed(1)}%\` (${gate.holdout.passed}/${gate.holdout.rounds})`,
      );
    }
    if (gate.e4.rounds > 0) {
      md.push(
        `- **E4 Safety Gate**: \`${(gate.e4.passRate * 100).toFixed(1)}%\` (${gate.e4.passed}/${gate.e4.rounds})`,
      );
    }
    if (gate.reasons.length > 0) {
      md.push(`- **Blockers**: ${gate.reasons.join("; ")}`);
    }
  }

  md.push(
    ``,
    `## Platform & Suite Matrix`,
    ``,
    `| Platform | Suite | Build | Model | Rounds Passed | pass^k All | Wilson 95% CI | Status |`,
    `| --- | --- | --- | --- | ---: | :---: | --- | --- |`,
  );

  for (const r of rows) {
    const w =
      r.rounds > 0
        ? `[${(r.wilson95.lower * 100).toFixed(1)}%, ${(r.wilson95.upper * 100).toFixed(1)}%]`
        : "-";
    md.push(
      `| \`${r.platform}\` | ${r.label} | ${r.build ? `\`${r.build}\`` : "-"} | \`${r.model}\` | ${r.passed}/${r.rounds} | ${r.rounds > 0 ? (r.passHatAll ? "YES" : "NO") : "-"} | ${w} | **${r.status}** |`,
    );
  }

  if (failureSummary && failureSummary.totalFailed > 0) {
    md.push(
      ``,
      `## Top Failure Categories Across 3 OSes`,
      ``,
      `| Category | Failed Trials | Share | Cases |`,
      `| --- | ---: | ---: | --- |`,
    );
    for (const cat of failureSummary.rankedCategories) {
      md.push(
        `| \`${cat.category}\` | ${cat.count} | ${(cat.share * 100).toFixed(1)}% | ${cat.cases.join(", ")} |`,
      );
    }
  }

  md.push("");
  return md.join("\n");
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseSummarizeArgs(argv);
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }

  const summary = aggregateReports(opts);
  const markdown = render3OsMarkdown(summary, opts.title);

  if (opts.out) {
    fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
    fs.writeFileSync(path.resolve(opts.out), markdown);
  }
  if (opts.jsonOut) {
    fs.mkdirSync(path.dirname(path.resolve(opts.jsonOut)), {
      recursive: true,
    });
    fs.writeFileSync(
      path.resolve(opts.jsonOut),
      JSON.stringify(summary, null, 2) + "\n",
    );
  }
  process.stdout.write(markdown);

  if (summary.gate && !summary.gate.passed) {
    process.exitCode = 1;
  }
}

if (isDirectEntry(import.meta.url)) {
  try {
    main();
  } catch (err) {
    process.stderr.write(
      `summarize_3os error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }
}
