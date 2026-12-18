import { Alert02Icon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localModelBenchMessages as b } from "./local-model-bench.messages";
import { ExpandableDetailsSection } from "./local-model-bench-details";
import {
  diagnosticLabel,
  formatContextK,
  formatOneDecimal,
  formatPercent,
  formatRounded,
  overallStatusLabel,
  statusPillTone,
} from "./local-model-bench-format";
import {
  isToolJsonBroken,
  type BenchAccuracySummary,
  type BenchContextSummary,
  type BenchPillarStatus,
  type BenchResultDocument,
  type BenchThroughputSummary,
  type MemoryBrakeInfo,
} from "./local-model-bench-parser";

function contextBadge(
  stopReason: string | null | undefined,
  status: BenchPillarStatus | null | undefined,
  t: Translate,
): { label: string; tone: "danger" | "neutral" | "success" | "warning" } {
  if (stopReason) {
    if (stopReason.startsWith("memory_brake:")) {
      return { label: t(b.contextStopMemoryBrake), tone: "warning" };
    }
    if (stopReason === "unclosed_think_truncation") {
      return { label: t(b.contextStopUnclosedThink), tone: "warning" };
    }
    if (stopReason === "zero_recall_collapse") {
      return { label: t(b.contextStopZeroRecall), tone: "warning" };
    }
    return { label: t(b.contextStopOther), tone: "neutral" };
  }
  if (status === "fail") {
    return { label: t(b.overallFail), tone: "danger" };
  }
  if (status === "warn") {
    return { label: t(b.overallWarn), tone: "warning" };
  }
  if (status === "skipped") {
    return { label: t(b.overallSkipped), tone: "neutral" };
  }
  return { label: t(b.contextStopCompleted), tone: "success" };
}

function MetricRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <span className="tabular-nums font-medium text-foreground">{value}</span>
    </div>
  );
}

function MemoryBrakeCallout({ info }: { info: MemoryBrakeInfo }) {
  const t = useT();
  const observations: string[] = [];
  if (info.swapoutsDeltaMib !== null && info.swapoutsDeltaMib > 0) {
    observations.push(
      t(b.memoryBrakeSwapouts, { mib: info.swapoutsDeltaMib.toFixed(1) }),
    );
  }
  if (info.vramPeakRatio !== null && info.vramPeakRatio > 0) {
    observations.push(
      t(b.memoryBrakeVramPeak, {
        percent: Math.round(info.vramPeakRatio * 100),
      }),
    );
  }
  return (
    <div
      className="rounded-xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3.5 py-3 text-xs"
      data-memory-brake=""
      role="alert"
    >
      <div className="flex items-start gap-2">
        <Icon
          className="mt-0.5 shrink-0 text-app-warning"
          icon={Alert02Icon}
          size={15}
        />
        <div className="min-w-0 flex-1 space-y-1.5">
          <p className="font-medium text-app-warning">
            {t(b.memoryBrakeTitle)}
          </p>
          {observations.length ? (
            <p className="tabular-nums font-medium text-foreground">
              {observations.join(" · ")}
            </p>
          ) : null}
          {info.recommendations.length ? (
            <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
              {info.recommendations.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          ) : null}
          <p className="text-muted-foreground">{t(b.memoryBrakeUnchanged)}</p>
        </div>
      </div>
    </div>
  );
}

function ThroughputCard({
  status,
  summary,
}: {
  status?: BenchPillarStatus | null;
  summary: BenchThroughputSummary;
}) {
  const t = useT();
  const decode = formatOneDecimal(summary.decodeTokS);
  const prefill = formatOneDecimal(summary.prefillTokS);
  const useTtfo =
    summary.ttfoMs !== null &&
    (summary.ttftMs === null || summary.ttfoMs > summary.ttftMs + 5);
  const latencyValue = useTtfo
    ? formatRounded(summary.ttfoMs)
    : formatRounded(summary.ttftMs);
  const warmHit = formatRounded(summary.warmCacheHitPct);

  return (
    <section
      className="flex min-w-0 flex-col justify-between gap-3 rounded-xl border border-border/70 bg-card px-3.5 py-3"
      data-bench-card="throughput"
    >
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-medium text-muted-foreground">
            {t(b.pillarThroughput)}
          </h3>
          {status === "skipped" ? (
            <StatusPill tone="neutral">{t(b.overallSkipped)}</StatusPill>
          ) : status ? (
            <span
              aria-hidden
              className={cn(
                "size-2 shrink-0 rounded-full",
                status === "fail"
                  ? "bg-app-danger"
                  : status === "warn"
                    ? "bg-app-warning"
                    : "bg-app-success",
              )}
            />
          ) : null}
        </div>
        <p className="tabular-nums text-lg font-semibold tracking-tight text-foreground">
          {decode
            ? t(b.metricDecode, { value: decode })
            : t(b.metricUnavailable)}
        </p>
      </div>
      <div className="space-y-1 border-t border-border/50 pt-2">
        <MetricRow
          label={t(b.metricPrefill)}
          value={
            prefill
              ? t(b.metricDecode, { value: prefill })
              : t(b.metricUnavailable)
          }
        />
        <MetricRow
          label={t(useTtfo ? b.metricTtfo : b.metricTtft)}
          value={
            latencyValue
              ? t(b.metricMs, { value: latencyValue })
              : t(b.metricUnavailable)
          }
        />
        <MetricRow
          label={t(b.metricWarmCache)}
          value={
            warmHit
              ? t(b.metricCacheHit, { percent: warmHit })
              : t(b.metricUnavailable)
          }
        />
      </div>
    </section>
  );
}

function AccuracyCard({
  status,
  summary,
}: {
  status?: BenchPillarStatus | null;
  summary: BenchAccuracySummary;
}) {
  const t = useT();
  const toolBroken = isToolJsonBroken(summary);
  // Avoid repeating TOOL_JSON_BROKEN below when it already headlines the pill.
  const failedDiagnostics = summary.diagnostics.filter(
    (code) =>
      code !== "ALL_CHECKS_OK" && !(toolBroken && code === "TOOL_JSON_BROKEN"),
  );
  const badgeTone: "danger" | "neutral" | "success" | "warning" =
    status === "skipped"
      ? "neutral"
      : toolBroken
        ? "warning"
        : status === "fail"
          ? "danger"
          : status === "warn" || summary.passed < summary.total
            ? "warning"
            : "success";
  const badgeLabel =
    status === "skipped"
      ? t(b.overallSkipped)
      : toolBroken
        ? t(b.accuracyToolJsonBroken)
        : badgeTone === "success"
          ? t(b.accuracyHealthy)
          : t(b.accuracyDegraded);

  return (
    <section
      className="flex min-w-0 flex-col justify-between gap-3 rounded-xl border border-border/70 bg-card px-3.5 py-3"
      data-bench-card="accuracy"
    >
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <h3 className="text-xs font-medium text-muted-foreground">
            {t(b.pillarAccuracy)}
          </h3>
          <StatusPill tone={badgeTone}>{badgeLabel}</StatusPill>
        </div>
        <p className="tabular-nums text-lg font-semibold tracking-tight text-foreground">
          {t(b.accuracyPassedRatio, {
            passed: summary.passed,
            total: summary.total,
          })}
        </p>
      </div>
      {failedDiagnostics.length > 0 ? (
        <div className="flex flex-wrap gap-1 border-t border-border/50 pt-2">
          {failedDiagnostics.map((code) => (
            <span
              className="inline-flex items-center rounded-md border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-1.5 py-0.5 text-[11px] font-medium text-app-warning"
              key={code}
            >
              {diagnosticLabel(code, t)}
            </span>
          ))}
        </div>
      ) : (
        <div className="space-y-1 border-t border-border/50 pt-2">
          <MetricRow
            label={t(b.accuracyPassRate)}
            value={
              formatPercent(
                summary.passRate ??
                  (summary.total > 0 ? summary.passed / summary.total : null),
              ) ?? t(b.metricUnavailable)
            }
          />
        </div>
      )}
    </section>
  );
}

function ContextCard({
  deployedFallback,
  status,
  summary,
}: {
  deployedFallback?: number;
  status?: BenchPillarStatus | null;
  summary: BenchContextSummary;
}) {
  const t = useT();
  const verified = formatContextK(summary.verifiedEffectiveCtx) ?? "0";
  const deployed =
    formatContextK(summary.deployedContextTokens ?? deployedFallback) ??
    t(b.metricUnavailable);
  const meanRecall = formatPercent(summary.meanRecallRate);
  const badge = contextBadge(summary.stopReason, status, t);
  const rungsRatio =
    summary.rungsCompleted !== null && summary.rungsPlanned !== null
      ? t(b.contextRungsRatio, {
          completed: summary.rungsCompleted,
          planned: summary.rungsPlanned,
        })
      : null;
  const probeCeiling =
    rungsRatio === null ? formatContextK(summary.probeCeilingTokens) : null;

  return (
    <section
      className="flex min-w-0 flex-col justify-between gap-3 rounded-xl border border-border/70 bg-card px-3.5 py-3"
      data-bench-card="context"
    >
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <h3 className="text-xs font-medium text-muted-foreground">
            {t(b.pillarContext)}
          </h3>
          <StatusPill tone={badge.tone}>{badge.label}</StatusPill>
        </div>
        <p className="tabular-nums text-lg font-semibold tracking-tight text-foreground">
          {t(b.contextVerifiedRatio, { deployed, verified })}
        </p>
      </div>
      <div className="space-y-1 border-t border-border/50 pt-2">
        <MetricRow
          label={t(b.contextMeanRecall)}
          value={meanRecall ?? t(b.metricUnavailable)}
        />
        {rungsRatio ? (
          <MetricRow label={t(b.contextRungsLabel)} value={rungsRatio} />
        ) : probeCeiling ? (
          <MetricRow
            label={t(b.contextProbeCeilingLabel)}
            value={probeCeiling}
          />
        ) : null}
      </div>
    </section>
  );
}

export function BenchResultsSection({
  accuracyStatus,
  accuracySummary,
  contextStatus,
  contextSummary,
  deployedContextFallback,
  detailsOpen,
  elapsedS,
  isPartial,
  memoryBrake,
  onToggleDetails,
  overallStatus,
  result,
  throughputStatus,
  throughputSummary,
}: {
  accuracyStatus?: BenchPillarStatus | null;
  accuracySummary: BenchAccuracySummary | null;
  contextStatus?: BenchPillarStatus | null;
  contextSummary: BenchContextSummary | null;
  deployedContextFallback?: number;
  detailsOpen: boolean;
  elapsedS: number | null;
  isPartial: boolean;
  memoryBrake: MemoryBrakeInfo | null;
  onToggleDetails: () => void;
  overallStatus: BenchPillarStatus | null;
  result: BenchResultDocument | null;
  throughputStatus?: BenchPillarStatus | null;
  throughputSummary: BenchThroughputSummary | null;
}) {
  const t = useT();
  const overallBadge = isPartial ? (
    <StatusPill tone="warning">{t(b.partialBadge)}</StatusPill>
  ) : overallStatus ? (
    <StatusPill tone={statusPillTone(overallStatus)}>
      {overallStatusLabel(overallStatus, t)}
    </StatusPill>
  ) : null;

  return (
    <div className="space-y-3" data-bench-results="">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-foreground">
            {t(b.summaryHeading)}
          </span>
          {overallBadge}
        </div>
        {elapsedS !== null ? (
          <span className="tabular-nums text-xs text-muted-foreground">
            {t(b.elapsedTotal, { seconds: elapsedS.toFixed(1) })}
          </span>
        ) : null}
      </div>

      {memoryBrake ? <MemoryBrakeCallout info={memoryBrake} /> : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {throughputSummary ? (
          <ThroughputCard
            status={throughputStatus}
            summary={throughputSummary}
          />
        ) : null}
        {accuracySummary ? (
          <AccuracyCard status={accuracyStatus} summary={accuracySummary} />
        ) : null}
        {contextSummary ? (
          <ContextCard
            deployedFallback={deployedContextFallback}
            status={contextStatus}
            summary={contextSummary}
          />
        ) : null}
      </div>

      {result ? (
        <ExpandableDetailsSection
          onToggle={onToggleDetails}
          open={detailsOpen}
          result={result}
        />
      ) : null}
    </div>
  );
}
