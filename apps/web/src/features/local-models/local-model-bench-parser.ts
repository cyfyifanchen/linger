import { isRecord } from "@linger/service-kit";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

type Schemas = components["schemas"];
export type LocalModelBenchPillar = Schemas["LocalModelBenchPillar"];
export type LocalModelBenchPreset = Schemas["LocalModelBenchPreset"];

export type BenchPillarStatus = "fail" | "pass" | "skipped" | "warn";

export const ALL_BENCH_PILLARS: readonly LocalModelBenchPillar[] = [
  "throughput",
  "accuracy",
  "context",
];

export interface BenchThroughputSummary {
  decodeTokS: number | null;
  prefillTokS: number | null;
  ttfoMs: number | null;
  ttftMs: number | null;
  warmCacheHitPct: number | null;
}

export interface BenchThroughputTrialRow {
  decodeTokS: number | null;
  trial: number;
  ttftMs: number | null;
}

export interface BenchThroughputPrefillRow {
  actualPp: number | null;
  prefillTokS: number | null;
  requestedPp: number;
  ttftMs: number | null;
}

export interface BenchThroughputPillar {
  coldPrefill: readonly BenchThroughputPrefillRow[];
  shortDecode: readonly BenchThroughputTrialRow[];
  status: BenchPillarStatus | null;
  summary: BenchThroughputSummary;
}

export interface BenchAccuracySummary {
  diagnostics: readonly string[];
  passed: number;
  passRate: number | null;
  toolJsonBroken: boolean;
  total: number;
}

export interface BenchAccuracyCaseRow {
  diagnostics: readonly string[];
  id: string;
  passed: boolean;
}

export interface BenchAccuracyPillar {
  cases: readonly BenchAccuracyCaseRow[];
  status: BenchPillarStatus | null;
  summary: BenchAccuracySummary;
}

export interface BenchContextSummary {
  deployedContextTokens: number | null;
  meanRecallRate: number | null;
  probeCeilingTokens: number | null;
  rungsCompleted: number | null;
  rungsPlanned: number | null;
  stopReason: string | null;
  verifiedEffectiveCtx: number | null;
}

export interface BenchContextRungRow {
  recallRate: number | null;
  swapoutsDeltaMib: number | null;
  targetTokens: number;
  ttftMs: number | null;
  vramRatio: number | null;
}

export interface BenchContextPillar {
  rungs: readonly BenchContextRungRow[];
  status: BenchPillarStatus | null;
  summary: BenchContextSummary;
}

export interface BenchHostTelemetry {
  swapoutsDeltaMib: number | null;
  vramPeakRatio: number | null;
}

export interface BenchResultDocument {
  accuracy: BenchAccuracyPillar | null;
  context: BenchContextPillar | null;
  elapsedS: number | null;
  hostTelemetry: BenchHostTelemetry | null;
  overallStatus: BenchPillarStatus | null;
  raw: Record<string, unknown>;
  recommendations: readonly string[];
  tests: readonly LocalModelBenchPillar[];
  throughput: BenchThroughputPillar | null;
}

export interface MemoryBrakeInfo {
  recommendations: readonly string[];
  swapoutsDeltaMib: number | null;
  vramPeakRatio: number | null;
}

export type BenchStreamEvent =
  | {
      kind: "start";
      observedAt: string;
      preset: LocalModelBenchPreset | null;
      runId: string;
      seq: number;
      tests: readonly LocalModelBenchPillar[];
    }
  | {
      current: number;
      kind: "progress";
      message: string;
      percent: number;
      pillar: LocalModelBenchPillar;
      runId: string;
      seq: number;
      total: number;
    }
  | {
      accuracySummary?: BenchAccuracySummary;
      contextSummary?: BenchContextSummary;
      kind: "pillar_done";
      pillar: LocalModelBenchPillar;
      runId: string;
      seq: number;
      status: BenchPillarStatus | null;
      throughputSummary?: BenchThroughputSummary;
    }
  | {
      elapsedS: number | null;
      kind: "done";
      overallStatus: BenchPillarStatus | null;
      result: BenchResultDocument | null;
      runId: string;
      seq: number;
    }
  | {
      code: string;
      kind: "cancelled";
      runId: string;
      seq: number;
    }
  | {
      code: string;
      kind: "error";
      runId: string;
      seq: number;
    };

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function readPillar(value: unknown): LocalModelBenchPillar | null {
  return value === "throughput" || value === "accuracy" || value === "context"
    ? value
    : null;
}

function readPreset(value: unknown): LocalModelBenchPreset | null {
  return value === "quick" || value === "thorough" ? value : null;
}

export function readPillarStatus(value: unknown): BenchPillarStatus | null {
  return value === "pass" ||
    value === "warn" ||
    value === "fail" ||
    value === "skipped"
    ? value
    : null;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const items: string[] = [];
  for (const item of value) {
    const text = readString(item);
    if (text) items.push(text);
  }
  return items;
}

function readPillarList(value: unknown): LocalModelBenchPillar[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<LocalModelBenchPillar>();
  const items: LocalModelBenchPillar[] = [];
  for (const item of value) {
    const pillar = readPillar(item);
    if (pillar && !seen.has(pillar)) {
      seen.add(pillar);
      items.push(pillar);
    }
  }
  return items;
}

function parseThroughputSummary(raw: unknown): BenchThroughputSummary | null {
  if (!isRecord(raw)) return null;
  const hitPct = readNumber(raw.warm_cache_hit_pct);
  const hitRatio = readNumber(raw.warm_cache_hit_ratio);
  const warmCacheHitPct =
    hitPct !== null
      ? hitPct
      : hitRatio !== null
        ? Math.round(hitRatio * 1000) / 10
        : null;
  return {
    decodeTokS: readNumber(raw.decode_tok_s),
    prefillTokS: readNumber(raw.prefill_tok_s),
    ttfoMs: readNumber(raw.ttfo_ms),
    ttftMs: readNumber(raw.ttft_ms),
    warmCacheHitPct,
  };
}

function parseAccuracySummary(raw: unknown): BenchAccuracySummary | null {
  if (!isRecord(raw)) return null;
  const passed = readNumber(raw.passed);
  const total = readNumber(raw.total);
  if (passed === null || total === null) return null;
  const diagnostics = readStringArray(raw.diagnostics);
  const toolJsonBrokenCount = readNumber(raw.tool_json_broken_count) ?? 0;
  return {
    diagnostics,
    passed: Math.max(0, Math.round(passed)),
    passRate: readNumber(raw.pass_rate),
    toolJsonBroken:
      readBoolean(raw.tool_json_broken) === true ||
      toolJsonBrokenCount > 0 ||
      diagnostics.includes("TOOL_JSON_BROKEN"),
    total: Math.max(0, Math.round(total)),
  };
}

function parseContextSummary(raw: unknown): BenchContextSummary | null {
  if (!isRecord(raw)) return null;
  return {
    deployedContextTokens: readNumber(raw.deployed_context_tokens),
    meanRecallRate: readNumber(raw.mean_recall_rate),
    probeCeilingTokens: readNumber(raw.probe_ceiling_tokens),
    rungsCompleted: readNumber(raw.rungs_completed),
    rungsPlanned: readNumber(raw.rungs_planned),
    stopReason: readString(raw.stop_reason),
    verifiedEffectiveCtx: readNumber(raw.verified_effective_ctx),
  };
}

function parseThroughputPillar(raw: unknown): BenchThroughputPillar | null {
  if (!isRecord(raw)) return null;
  const summary = parseThroughputSummary(raw.summary);
  if (!summary) return null;
  const shortDecode: BenchThroughputTrialRow[] = [];
  if (Array.isArray(raw.short_decode)) {
    for (const row of raw.short_decode) {
      if (!isRecord(row)) continue;
      shortDecode.push({
        decodeTokS: readNumber(row.decode_tok_s),
        trial: readNumber(row.trial) ?? shortDecode.length + 1,
        ttftMs: readNumber(row.ttft_ms),
      });
    }
  }
  const coldPrefill: BenchThroughputPrefillRow[] = [];
  if (Array.isArray(raw.cold_prefill)) {
    for (const row of raw.cold_prefill) {
      if (!isRecord(row)) continue;
      const requestedPp =
        readNumber(row.requested_pp) ?? readNumber(row.actual_pp);
      if (requestedPp === null) continue;
      coldPrefill.push({
        actualPp: readNumber(row.actual_pp),
        prefillTokS: readNumber(row.prefill_tok_s),
        requestedPp,
        ttftMs: readNumber(row.ttft_ms),
      });
    }
  }
  return {
    coldPrefill,
    shortDecode,
    status: readPillarStatus(raw.status),
    summary,
  };
}

function parseAccuracyPillar(raw: unknown): BenchAccuracyPillar | null {
  if (!isRecord(raw)) return null;
  const summary = parseAccuracySummary(raw.summary);
  if (!summary) return null;
  const cases: BenchAccuracyCaseRow[] = [];
  if (Array.isArray(raw.cases)) {
    for (const row of raw.cases) {
      if (!isRecord(row)) continue;
      const id = readString(row.id);
      if (!id) continue;
      cases.push({
        diagnostics: readStringArray(row.diagnostics),
        id,
        passed: readBoolean(row.passed) === true,
      });
    }
  }
  return {
    cases,
    status: readPillarStatus(raw.status),
    summary,
  };
}

function parseContextPillar(raw: unknown): BenchContextPillar | null {
  if (!isRecord(raw)) return null;
  const summary = parseContextSummary(raw.summary);
  if (!summary) return null;
  const rungs: BenchContextRungRow[] = [];
  if (Array.isArray(raw.rungs)) {
    for (const row of raw.rungs) {
      if (!isRecord(row)) continue;
      const targetTokens =
        readNumber(row.target_tokens) ?? readNumber(row.actual_prompt_tokens);
      if (targetTokens === null) continue;
      const snapshot = isRecord(row.memory_snapshot)
        ? row.memory_snapshot
        : null;
      rungs.push({
        recallRate: readNumber(row.recall_rate),
        swapoutsDeltaMib: snapshot
          ? readNumber(snapshot.swapouts_delta_mib)
          : readNumber(row.swapouts_delta_mib),
        targetTokens,
        ttftMs: readNumber(row.ttft_ms),
        vramRatio: snapshot
          ? readNumber(snapshot.vram_ratio)
          : readNumber(row.vram_ratio),
      });
    }
  }
  return {
    rungs,
    status: readPillarStatus(raw.status),
    summary,
  };
}

/** Strips any local credential fields from a bench-result/v1 copy payload. */
function sanitizeBenchResultForCopy(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...raw };
  if (isRecord(raw.target)) {
    const targetCopy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw.target)) {
      if (key === "api_key" || key === "api_key_file") continue;
      targetCopy[key] = value;
    }
    copy.target = targetCopy;
  }
  return copy;
}

export function parseBenchResult(raw: unknown): BenchResultDocument | null {
  if (!isRecord(raw)) return null;
  const pillars = isRecord(raw.pillars) ? raw.pillars : {};
  const telemetry = isRecord(raw.host_telemetry) ? raw.host_telemetry : null;
  return {
    accuracy: parseAccuracyPillar(pillars.accuracy),
    context: parseContextPillar(pillars.context),
    elapsedS: readNumber(raw.elapsed_s),
    hostTelemetry: telemetry
      ? {
          swapoutsDeltaMib: readNumber(telemetry.swapouts_delta_mib),
          vramPeakRatio: readNumber(telemetry.vram_peak_ratio),
        }
      : null,
    overallStatus: readPillarStatus(raw.overall_status),
    raw: sanitizeBenchResultForCopy(raw),
    recommendations: readStringArray(raw.recommendations),
    tests: readPillarList(raw.tests),
    throughput: parseThroughputPillar(pillars.throughput),
  };
}

export function parseBenchEventRecord(raw: string): BenchStreamEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const seq = readNumber(parsed.seq) ?? 0;
  const recordRunId = readString(parsed.run_id) ?? "";
  const observedAt = readString(parsed.observed_at) ?? "";
  const event = isRecord(parsed.event) ? parsed.event : parsed;
  const eventType = readString(parsed.event_type) ?? readString(event.type);
  const runId = recordRunId || readString(event.run_id) || "";

  switch (eventType) {
    case "start":
      return {
        kind: "start",
        observedAt,
        preset: readPreset(event.preset),
        runId,
        seq,
        tests: readPillarList(event.tests),
      };
    case "progress": {
      const pillar = readPillar(event.pillar);
      if (!pillar) return null;
      return {
        current: Math.max(0, Math.round(readNumber(event.current) ?? 0)),
        kind: "progress",
        message: readString(event.message) ?? "",
        percent: Math.min(100, Math.max(0, readNumber(event.percent) ?? 0)),
        pillar,
        runId,
        seq,
        total: Math.max(1, Math.round(readNumber(event.total) ?? 1)),
      };
    }
    case "pillar_done": {
      const pillar = readPillar(event.pillar);
      if (!pillar) return null;
      return {
        ...(pillar === "throughput"
          ? {
              throughputSummary:
                parseThroughputSummary(event.summary) ?? undefined,
            }
          : pillar === "accuracy"
            ? {
                accuracySummary:
                  parseAccuracySummary(event.summary) ?? undefined,
              }
            : {
                contextSummary: parseContextSummary(event.summary) ?? undefined,
              }),
        kind: "pillar_done",
        pillar,
        runId,
        seq,
        status: readPillarStatus(event.status),
      };
    }
    case "done":
      return {
        elapsedS: readNumber(event.elapsed_s),
        kind: "done",
        overallStatus: readPillarStatus(event.overall_status),
        result: parseBenchResult(event.result),
        runId,
        seq,
      };
    case "cancelled":
      return {
        code: readString(event.code) ?? "CANCELLED",
        kind: "cancelled",
        runId,
        seq,
      };
    case "error":
      return {
        code: readString(event.code) ?? "BENCH_FAILED",
        kind: "error",
        runId,
        seq,
      };
    default:
      return null;
  }
}

export function detectMemoryBrake(
  result: BenchResultDocument | null,
  contextSummary?: BenchContextSummary | null,
): MemoryBrakeInfo | null {
  const effectiveContext = contextSummary ?? result?.context?.summary ?? null;
  const stopTriggered = Boolean(
    effectiveContext?.stopReason?.startsWith("memory_brake:"),
  );

  let maxSwapouts = result?.hostTelemetry?.swapoutsDeltaMib ?? 0;
  let maxVram = result?.hostTelemetry?.vramPeakRatio ?? 0;
  for (const rung of result?.context?.rungs ?? []) {
    if (rung.swapoutsDeltaMib !== null && rung.swapoutsDeltaMib > maxSwapouts) {
      maxSwapouts = rung.swapoutsDeltaMib;
    }
    if (rung.vramRatio !== null && rung.vramRatio > maxVram) {
      maxVram = rung.vramRatio;
    }
  }
  const swapTriggered = maxSwapouts > 0;
  const vramTriggered = maxVram >= 0.94;
  if (!stopTriggered && !swapTriggered && !vramTriggered) return null;
  return {
    recommendations: result?.recommendations ?? [],
    swapoutsDeltaMib: maxSwapouts > 0 ? maxSwapouts : null,
    vramPeakRatio: maxVram > 0 ? maxVram : null,
  };
}

export function isToolJsonBroken(
  summary: BenchAccuracySummary | null | undefined,
): boolean {
  return Boolean(
    summary &&
    (summary.toolJsonBroken ||
      summary.diagnostics.includes("TOOL_JSON_BROKEN")),
  );
}
