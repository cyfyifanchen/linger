import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { localModelBenchMessages as b } from "./local-model-bench.messages";
import type {
  BenchPillarStatus,
  LocalModelBenchPillar,
} from "./local-model-bench-parser";

export function formatContextK(
  tokens: number | null | undefined,
): string | null {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens)) {
    return null;
  }
  if (tokens <= 0) return "0";
  if (tokens >= 1024 && tokens % 1024 === 0) {
    return `${tokens / 1024}K`;
  }
  if (tokens >= 1000) {
    return `${Math.round(tokens / 1024)}K`;
  }
  return String(Math.round(tokens));
}

export function formatOneDecimal(
  value: number | null | undefined,
): string | null {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return null;
  }
  return value.toFixed(1);
}

export function formatRounded(value: number | null | undefined): string | null {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return null;
  }
  return String(Math.round(value));
}

export function formatPercent(ratio: number | null | undefined): string | null {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) {
    return null;
  }
  return `${Math.round(ratio * 100)}%`;
}

export function pillarLabel(
  pillar: LocalModelBenchPillar,
  t: Translate,
): string {
  switch (pillar) {
    case "throughput":
      return t(b.pillarThroughput);
    case "accuracy":
      return t(b.pillarAccuracy);
    case "context":
      return t(b.pillarContext);
  }
}

export function statusPillTone(
  status: BenchPillarStatus | null | undefined,
): "danger" | "neutral" | "success" | "warning" {
  switch (status) {
    case "pass":
      return "success";
    case "warn":
      return "warning";
    case "fail":
      return "danger";
    default:
      return "neutral";
  }
}

export function overallStatusLabel(
  status: BenchPillarStatus,
  t: Translate,
): string {
  switch (status) {
    case "pass":
      return t(b.overallPass);
    case "warn":
      return t(b.overallWarn);
    case "fail":
      return t(b.overallFail);
    case "skipped":
      return t(b.overallSkipped);
  }
}

const diagnosticMessages: Record<string, Message<string>> = {
  GARBLED_OUTPUT: b.diagGarbledOutput,
  HTTP_ERROR: b.diagHttpError,
  RAW_TAG_LEAK: b.diagRawTagLeak,
  REPETITION_LOOP: b.diagRepetitionLoop,
  THINK_TRUNCATED: b.diagThinkTruncated,
  TOOL_JSON_BROKEN: b.diagToolJsonBroken,
  TRUNCATED: b.diagTruncated,
  VISION_FAILED: b.diagVisionFailed,
};

export function diagnosticLabel(code: string, t: Translate): string {
  const message = diagnosticMessages[code];
  return message ? t(message) : code;
}
