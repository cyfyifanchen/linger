import { ArrowRight01Icon } from "@hugeicons/core-free-icons";

import { AutoHeight } from "@/components/ui/auto-height";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { StatusPill } from "@/components/ui/status-pill";
import { useT, useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localModelBenchMessages as b } from "./local-model-bench.messages";
import {
  diagnosticLabel,
  formatContextK,
  formatOneDecimal,
  formatPercent,
  formatRounded,
} from "./local-model-bench-format";
import type {
  BenchAccuracyPillar,
  BenchContextPillar,
  BenchResultDocument,
  BenchThroughputPillar,
} from "./local-model-bench-parser";
import type { LocalModelBenchHistoryEntry } from "./local-model-bench-stream";

function formatShortTimestamp(iso: string, locale: string): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return iso;
  try {
    return new Intl.DateTimeFormat(locale, {
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      month: "short",
    }).format(new Date(time));
  } catch {
    return iso;
  }
}

function ThroughputDetailsTable({
  throughput,
}: {
  throughput: BenchThroughputPillar;
}) {
  const t = useT();
  return (
    <div className="space-y-1.5">
      <h4 className="text-xs font-medium text-foreground">
        {t(b.detailsThroughputHeading)}
      </h4>
      <div className="overflow-x-auto rounded-lg border border-border/60 bg-muted/15">
        <table className="w-full text-left text-xs">
          <thead>
            <tr className="border-b border-border/50 text-muted-foreground">
              <th className="px-3 py-1.5 font-medium">
                {t(b.detailsColumnProbe)}
              </th>
              <th className="px-3 py-1.5 text-right font-medium">
                {t(b.detailsColumnSpeed)}
              </th>
              <th className="px-3 py-1.5 text-right font-medium">
                {t(b.detailsColumnTtft)}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/40 tabular-nums">
            {throughput.shortDecode.map((row) => {
              const speed = formatOneDecimal(row.decodeTokS);
              const ttft = formatRounded(row.ttftMs);
              return (
                <tr key={`decode-${row.trial}`}>
                  <td className="whitespace-nowrap px-3 py-1.5 text-foreground">
                    {t(b.detailsDecodeTrial, { trial: row.trial })}
                  </td>
                  <td className="whitespace-nowrap px-3 py-1.5 text-right text-foreground">
                    {speed
                      ? t(b.metricDecode, { value: speed })
                      : t(b.metricUnavailable)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-1.5 text-right text-muted-foreground">
                    {ttft
                      ? t(b.metricMs, { value: ttft })
                      : t(b.metricUnavailable)}
                  </td>
                </tr>
              );
            })}
            {throughput.coldPrefill.map((row) => {
              const speed = formatOneDecimal(row.prefillTokS);
              const ttft = formatRounded(row.ttftMs);
              return (
                <tr key={`prefill-${row.requestedPp}`}>
                  <td className="whitespace-nowrap px-3 py-1.5 text-foreground">
                    {t(b.detailsColdPrefill, {
                      tokens:
                        row.actualPp && row.actualPp > 0
                          ? row.actualPp
                          : row.requestedPp,
                    })}
                  </td>
                  <td className="whitespace-nowrap px-3 py-1.5 text-right text-foreground">
                    {speed
                      ? t(b.metricDecode, { value: speed })
                      : t(b.metricUnavailable)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-1.5 text-right text-muted-foreground">
                    {ttft
                      ? t(b.metricMs, { value: ttft })
                      : t(b.metricUnavailable)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function AccuracyDetailsList({ accuracy }: { accuracy: BenchAccuracyPillar }) {
  const t = useT();
  return (
    <div className="space-y-1.5">
      <h4 className="text-xs font-medium text-foreground">
        {t(b.detailsAccuracyHeading)}
      </h4>
      <ul className="divide-y divide-border/40 rounded-lg border border-border/60 bg-muted/15 text-xs">
        {accuracy.cases.map((probe) => (
          <li
            className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5"
            key={probe.id}
          >
            <span className="min-w-0 font-mono text-[11px] text-foreground">
              {probe.id}
            </span>
            <span className="flex flex-wrap items-center gap-1.5">
              {!probe.passed && probe.diagnostics.length
                ? probe.diagnostics.map((code) => (
                    <span
                      className="rounded bg-[var(--app-status-warning-surface)] px-1.5 py-0.5 text-[11px] text-app-warning"
                      key={code}
                    >
                      {diagnosticLabel(code, t)}
                    </span>
                  ))
                : null}
              <span
                className={cn(
                  "font-medium",
                  probe.passed ? "text-app-success" : "text-app-danger",
                )}
              >
                {t(probe.passed ? b.detailsProbePass : b.detailsProbeFail)}
              </span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ContextRungsTable({ context }: { context: BenchContextPillar }) {
  const t = useT();
  return (
    <div className="space-y-1.5">
      <h4 className="text-xs font-medium text-foreground">
        {t(b.detailsContextHeading)}
      </h4>
      <div className="overflow-x-auto rounded-lg border border-border/60 bg-muted/15">
        <table className="w-full text-left text-xs">
          <thead>
            <tr className="border-b border-border/50 text-muted-foreground">
              <th className="px-3 py-1.5 font-medium">
                {t(b.detailsColumnRung)}
              </th>
              <th className="px-3 py-1.5 text-right font-medium">
                {t(b.detailsColumnRecall)}
              </th>
              <th className="px-3 py-1.5 text-right font-medium">
                {t(b.detailsColumnTtft)}
              </th>
              <th className="px-3 py-1.5 text-right font-medium">
                {t(b.detailsColumnSwapouts)}
              </th>
              <th className="px-3 py-1.5 text-right font-medium">
                {t(b.detailsColumnVram)}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/40 tabular-nums">
            {context.rungs.map((rung) => {
              const ttft = formatRounded(rung.ttftMs);
              const swapPositive =
                rung.swapoutsDeltaMib !== null && rung.swapoutsDeltaMib > 0;
              const vramHigh =
                rung.vramRatio !== null && rung.vramRatio >= 0.94;
              return (
                <tr key={`rung-${rung.targetTokens}`}>
                  <td className="whitespace-nowrap px-3 py-1.5 font-medium text-foreground">
                    {formatContextK(rung.targetTokens) ??
                      String(rung.targetTokens)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-1.5 text-right text-foreground">
                    {formatPercent(rung.recallRate) ?? t(b.metricUnavailable)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-1.5 text-right text-muted-foreground">
                    {ttft
                      ? t(b.metricMs, { value: ttft })
                      : t(b.metricUnavailable)}
                  </td>
                  <td
                    className={cn(
                      "whitespace-nowrap px-3 py-1.5 text-right",
                      swapPositive
                        ? "font-medium text-app-warning"
                        : "text-muted-foreground",
                    )}
                  >
                    {swapPositive && rung.swapoutsDeltaMib !== null
                      ? t(b.detailsSwapoutValue, {
                          mib: rung.swapoutsDeltaMib.toFixed(1),
                        })
                      : rung.swapoutsDeltaMib === 0
                        ? t(b.detailsNoSwapouts)
                        : t(b.metricUnavailable)}
                  </td>
                  <td
                    className={cn(
                      "whitespace-nowrap px-3 py-1.5 text-right",
                      vramHigh
                        ? "font-medium text-app-warning"
                        : "text-muted-foreground",
                    )}
                  >
                    {formatPercent(rung.vramRatio) ?? t(b.metricUnavailable)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function ExpandableDetailsSection({
  onToggle,
  open,
  result,
}: {
  onToggle: () => void;
  open: boolean;
  result: BenchResultDocument;
}) {
  const t = useT();
  const hasThroughputRows =
    (result.throughput?.shortDecode.length ?? 0) > 0 ||
    (result.throughput?.coldPrefill.length ?? 0) > 0;
  const hasAccuracyRows = (result.accuracy?.cases.length ?? 0) > 0;
  const hasContextRows = (result.context?.rungs.length ?? 0) > 0;

  if (!hasThroughputRows && !hasAccuracyRows && !hasContextRows) {
    return null;
  }

  return (
    <div className="border-t border-border/50 pt-3">
      <button
        aria-expanded={open}
        className="flex w-fit items-center gap-1.5 rounded-md px-1 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onToggle}
        type="button"
      >
        <Icon
          className={cn(
            "transition-transform duration-150 motion-reduce:transition-none",
            open && "rotate-90",
          )}
          icon={ArrowRight01Icon}
          size={14}
        />
        {t(b.detailsToggle)}
      </button>
      <AutoHeight open={open}>
        <div className="mt-3 space-y-4">
          {hasThroughputRows && result.throughput ? (
            <ThroughputDetailsTable throughput={result.throughput} />
          ) : null}
          {hasAccuracyRows && result.accuracy ? (
            <AccuracyDetailsList accuracy={result.accuracy} />
          ) : null}
          {hasContextRows && result.context ? (
            <ContextRungsTable context={result.context} />
          ) : null}
        </div>
      </AutoHeight>
    </div>
  );
}

export function RecentRunsSection({
  entries,
  error,
  loading,
  onToggle,
  open,
}: {
  entries: readonly LocalModelBenchHistoryEntry[] | null;
  error: boolean;
  loading: boolean;
  onToggle: () => void;
  open: boolean;
}) {
  const { language, t } = useTranslation();
  const visible = entries
    ? [...entries]
        .sort((a, z) => Date.parse(z.timestamp) - Date.parse(a.timestamp))
        .slice(0, 5)
    : [];

  return (
    <div className="border-t border-border/50 pt-3">
      <button
        aria-expanded={open}
        className="flex w-fit items-center gap-1.5 rounded-md px-1 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onToggle}
        type="button"
      >
        <Icon
          className={cn(
            "transition-transform duration-150 motion-reduce:transition-none",
            open && "rotate-90",
          )}
          icon={ArrowRight01Icon}
          size={14}
        />
        {t(b.recentRunsToggle)}
      </button>
      <AutoHeight open={open}>
        <div className="mt-2.5">
          {loading ? (
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner size={12} />
              {t(b.recentRunsLoading)}
            </p>
          ) : error ? (
            <p className="text-xs text-muted-foreground">
              {t(b.recentRunsError)}
            </p>
          ) : visible.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t(b.recentRunsEmpty)}
            </p>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-border/60 bg-muted/15">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border/50 text-muted-foreground">
                    <th className="px-3 py-1.5 font-medium">
                      {t(b.recentRunsColumnTime)}
                    </th>
                    <th className="px-3 py-1.5 font-medium">
                      {t(b.recentRunsColumnEngine)}
                    </th>
                    <th className="px-3 py-1.5 text-right font-medium">
                      {t(b.recentRunsColumnDecode)}
                    </th>
                    <th className="px-3 py-1.5 text-right font-medium">
                      {t(b.recentRunsColumnPrefill)}
                    </th>
                    <th className="px-3 py-1.5 text-right font-medium">
                      {t(b.recentRunsColumnContext)}
                    </th>
                    <th className="px-3 py-1.5 text-right font-medium">
                      {t(b.recentRunsColumnValidity)}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/40 tabular-nums">
                  {visible.map((item, index) => {
                    const decode = formatOneDecimal(item.decode_tok_s);
                    const prefill = formatOneDecimal(item.prefill_tok_s);
                    const verifiedCtx = formatContextK(item.context_tokens);
                    const deployedCtx = formatContextK(
                      item.deployed_context_tokens,
                    );
                    const validityTone =
                      item.validity === "valid"
                        ? "success"
                        : item.validity === "degraded"
                          ? "warning"
                          : "danger";
                    const validityLabel =
                      item.validity === "valid"
                        ? t(b.validityValid)
                        : item.validity === "degraded"
                          ? t(b.validityDegraded)
                          : t(b.validityInvalid);
                    return (
                      <tr
                        key={`${item.timestamp}-${item.engine}-${item.engine_version}-${index}`}
                      >
                        <td className="whitespace-nowrap px-3 py-1.5 text-muted-foreground">
                          {formatShortTimestamp(item.timestamp, language)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-1.5 text-foreground">
                          {item.engine} {item.engine_version}
                        </td>
                        <td className="whitespace-nowrap px-3 py-1.5 text-right font-medium text-foreground">
                          {decode
                            ? t(b.metricDecode, { value: decode })
                            : t(b.metricUnavailable)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-1.5 text-right text-muted-foreground">
                          {prefill
                            ? t(b.metricDecode, { value: prefill })
                            : t(b.metricUnavailable)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-1.5 text-right text-muted-foreground">
                          {verifiedCtx && deployedCtx
                            ? `${verifiedCtx} / ${deployedCtx}`
                            : t(b.metricUnavailable)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-1.5 text-right">
                          <StatusPill tone={validityTone}>
                            {validityLabel}
                          </StatusPill>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </AutoHeight>
    </div>
  );
}
