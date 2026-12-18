import {
  Alert02Icon,
  AlertCircleIcon,
  InformationCircleIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { SegmentedTabs } from "@/components/ui/segmented-tabs";
import { Spinner } from "@/components/ui/spinner";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localModelBenchMessages as b } from "./local-model-bench.messages";
import {
  formatContextK,
  formatOneDecimal,
  pillarLabel,
} from "./local-model-bench-format";
import {
  ALL_BENCH_PILLARS,
  type BenchAccuracySummary,
  type BenchContextSummary,
  type BenchPillarStatus,
  type BenchThroughputSummary,
  type LocalModelBenchPillar,
  type LocalModelBenchPreset,
} from "./local-model-bench-parser";
import type {
  BenchNoticeKind,
  DialogPhase,
  PillarProgressState,
} from "./local-model-bench-state";

function ElapsedTimer({ startedAtMs }: { startedAtMs: number }) {
  const t = useT();
  const [seconds, setSeconds] = useState(() =>
    Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
  );
  useEffect(() => {
    const sync = () => {
      setSeconds(Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)));
    };
    sync();
    const id = window.setInterval(sync, 1000);
    return () => window.clearInterval(id);
  }, [startedAtMs]);
  return (
    <span className="tabular-nums text-xs text-muted-foreground">
      {t(b.progressElapsed, { seconds })}
    </span>
  );
}

function BenchBanner({
  action,
  body,
  title,
  tone,
}: {
  action?: ReactNode;
  body?: string;
  title: string;
  tone: "danger" | "info" | "neutral" | "warning";
}) {
  const surfaceClass = {
    danger:
      "border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)]",
    info: "border-[var(--app-card-info-border)] bg-[var(--app-mention-surface)]/55",
    neutral: "border-border/70 bg-muted/45",
    warning:
      "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]",
  }[tone];
  const titleClass = {
    danger: "text-app-danger",
    info: "text-app-info",
    neutral: "text-foreground",
    warning: "text-app-warning",
  }[tone];
  const icon =
    tone === "warning"
      ? Alert02Icon
      : tone === "danger"
        ? AlertCircleIcon
        : InformationCircleIcon;

  return (
    <div
      className={cn(
        "flex flex-col items-start justify-between gap-2.5 rounded-xl border px-3.5 py-2.5 text-xs sm:flex-row sm:items-center",
        surfaceClass,
      )}
      role="status"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <Icon
          className={cn(
            "mt-0.5 shrink-0",
            tone === "neutral" ? "text-muted-foreground" : titleClass,
          )}
          icon={icon}
          size={15}
        />
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className={cn("font-medium", titleClass)}>{title}</p>
          {body ? (
            <p className="leading-relaxed text-muted-foreground">{body}</p>
          ) : null}
        </div>
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

export function BenchActiveBanner({
  canStart,
  computerOffline,
  connectionState,
  hasAnyPillarResult,
  notice,
  onRetry,
  phase,
}: {
  canStart: boolean;
  computerOffline: boolean;
  connectionState: "connected" | "offline" | "reconnecting";
  hasAnyPillarResult: boolean;
  notice: BenchNoticeKind | null;
  onRetry: () => void;
  phase: DialogPhase;
}) {
  const t = useT();
  if (computerOffline) {
    return (
      <BenchBanner
        body={t(b.bannerOfflineBody)}
        title={t(b.bannerOfflineTitle)}
        tone="warning"
      />
    );
  }
  if (phase === "running" && connectionState !== "connected") {
    return (
      <BenchBanner
        title={t(
          connectionState === "offline"
            ? b.bannerStreamOffline
            : b.bannerReconnecting,
        )}
        tone="info"
      />
    );
  }
  if (!notice) return null;

  const config: Record<
    BenchNoticeKind,
    {
      body: string;
      retryable?: boolean;
      title: string;
      tone: "danger" | "info" | "neutral" | "warning";
    }
  > = {
    BENCH_UNSUPPORTED: {
      body: t(b.bannerUnsupportedBody),
      title: t(b.bannerUnsupportedTitle),
      tone: "neutral",
    },
    CANCELLED: {
      body: t(
        hasAnyPillarResult ? b.bannerCancelledBody : b.bannerCancelledNoResults,
      ),
      title: t(b.bannerCancelledTitle),
      tone: "neutral",
    },
    ERROR: {
      body: t(b.bannerErrorBody),
      retryable: true,
      title: t(b.bannerErrorTitle),
      tone: "danger",
    },
    INTERRUPTED: {
      body: t(b.bannerInterruptedBody),
      retryable: true,
      title: t(b.bannerInterruptedTitle),
      tone: "warning",
    },
    JOB_RUNNING: {
      body: t(b.bannerJobRunningBody),
      retryable: true,
      title: t(b.bannerJobRunningTitle),
      tone: "info",
    },
    MODEL_IDLE: {
      body: t(b.bannerModelIdleBody),
      title: t(b.bannerModelIdleTitle),
      tone: "warning",
    },
    OFFLINE: {
      body: t(b.bannerOfflineBody),
      title: t(b.bannerOfflineTitle),
      tone: "warning",
    },
    SLOTS_BUSY: {
      body: t(b.bannerSlotsBusyBody),
      retryable: true,
      title: t(b.bannerSlotsBusyTitle),
      tone: "warning",
    },
    TIMEOUT: {
      body: t(b.bannerTimeoutBody),
      retryable: true,
      title: t(b.bannerTimeoutTitle),
      tone: "warning",
    },
  };
  const item = config[notice];
  return (
    <BenchBanner
      action={
        item.retryable ? (
          <Button
            disabled={!canStart}
            onClick={onRetry}
            size="compact"
            tone="subtle"
          >
            {t(commonMessages.retry)}
          </Button>
        ) : undefined
      }
      body={item.body}
      title={item.title}
      tone={item.tone}
    />
  );
}

export function BenchControlsBar({
  disabled,
  onPresetChange,
  onTogglePillar,
  preset,
  selectedPillars,
}: {
  disabled: boolean;
  onPresetChange: (preset: LocalModelBenchPreset) => void;
  onTogglePillar: (pillar: LocalModelBenchPillar) => void;
  preset: LocalModelBenchPreset;
  selectedPillars: readonly LocalModelBenchPillar[];
}) {
  const t = useT();
  const presetItems = [
    { id: "quick" as const, label: t(b.presetQuick) },
    { id: "thorough" as const, label: t(b.presetThorough) },
  ];
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <SegmentedTabs
        disabled={disabled}
        items={presetItems}
        label={t(b.presetGroupLabel)}
        onChange={onPresetChange}
        value={preset}
      />
      <div
        aria-label={t(b.pillarsLabel)}
        className="flex flex-wrap items-center gap-1.5"
        role="group"
      >
        {ALL_BENCH_PILLARS.map((pillar) => {
          const selected = selectedPillars.includes(pillar);
          const lockedLast = selected && selectedPillars.length === 1;
          return (
            <button
              aria-pressed={selected}
              className={cn(
                "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none",
                selected
                  ? "border-foreground/20 bg-secondary text-foreground"
                  : "border-border/70 bg-transparent text-muted-foreground hover:border-foreground/15 hover:text-foreground",
              )}
              disabled={disabled}
              key={pillar}
              onClick={() => onTogglePillar(pillar)}
              title={lockedLast ? t(b.pillarsMinOneHint) : undefined}
              type="button"
            >
              {selected ? <Icon icon={Tick02Icon} size={12} /> : null}
              {pillarLabel(pillar, t)}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function PillarHeadlineSummary({
  accuracySummary,
  contextSummary,
  pillar,
  status,
  throughputSummary,
}: {
  accuracySummary: BenchAccuracySummary | null;
  contextSummary: BenchContextSummary | null;
  pillar: LocalModelBenchPillar;
  status?: BenchPillarStatus | null;
  throughputSummary: BenchThroughputSummary | null;
}) {
  const t = useT();
  if (status === "skipped") {
    return <span className="text-muted-foreground">{t(b.overallSkipped)}</span>;
  }
  if (pillar === "throughput" && throughputSummary) {
    const decode = formatOneDecimal(throughputSummary.decodeTokS);
    return decode ? (
      <span className="tabular-nums font-medium text-foreground">
        {t(b.metricDecode, { value: decode })}
      </span>
    ) : null;
  }
  if (pillar === "accuracy" && accuracySummary) {
    return (
      <span className="tabular-nums font-medium text-foreground">
        {t(b.accuracyPassedRatio, {
          passed: accuracySummary.passed,
          total: accuracySummary.total,
        })}
      </span>
    );
  }
  if (pillar === "context" && contextSummary) {
    const verified = formatContextK(contextSummary.verifiedEffectiveCtx);
    const deployed = formatContextK(contextSummary.deployedContextTokens);
    if (verified && deployed) {
      return (
        <span className="tabular-nums font-medium text-foreground">
          {t(b.contextVerifiedRatio, { deployed, verified })}
        </span>
      );
    }
  }
  return null;
}

export function LiveProgressChecklist({
  accuracySummary,
  activePillars,
  contextSummary,
  currentPillar,
  pillarProgress,
  startedAtMs,
  throughputSummary,
}: {
  accuracySummary: BenchAccuracySummary | null;
  activePillars: readonly LocalModelBenchPillar[];
  contextSummary: BenchContextSummary | null;
  currentPillar: LocalModelBenchPillar | null;
  pillarProgress: Partial<Record<LocalModelBenchPillar, PillarProgressState>>;
  startedAtMs: number | null;
  throughputSummary: BenchThroughputSummary | null;
}) {
  const t = useT();
  const pillars = activePillars.length ? activePillars : ALL_BENCH_PILLARS;
  const activePillar =
    currentPillar && !pillarProgress[currentPillar]?.done
      ? currentPillar
      : pillars.find((pillar) => !pillarProgress[pillar]?.done);

  return (
    <div
      className="overflow-hidden rounded-xl border border-border/70 bg-muted/20"
      data-bench-progress=""
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/50 px-3.5 py-2">
        <span className="flex items-center gap-2 text-xs font-medium text-foreground">
          <Spinner size={13} />
          {t(b.progressHeading)}
        </span>
        {startedAtMs !== null ? (
          <ElapsedTimer startedAtMs={startedAtMs} />
        ) : null}
      </div>
      <ul className="divide-y divide-border/50">
        {pillars.map((pillar) => {
          const item = pillarProgress[pillar];
          const done = Boolean(item?.done);
          const active = !done && pillar === activePillar;
          const pct = item?.percent ?? 0;
          const stepLabel =
            item?.message ||
            (item?.current !== undefined && item?.total !== undefined
              ? t(b.progressStepCounter, {
                  current: item.current,
                  total: item.total,
                })
              : t(b.progressRunning));

          return (
            <li
              className="space-y-1.5 px-3.5 py-2.5 text-xs"
              data-pillar-state={done ? "done" : active ? "active" : "pending"}
              key={pillar}
            >
              <div className="flex items-center justify-between gap-3">
                <span className="flex min-w-0 items-center gap-2">
                  {done ? (
                    <Icon
                      className={cn(
                        "shrink-0",
                        item?.status === "fail"
                          ? "text-app-danger"
                          : item?.status === "warn"
                            ? "text-app-warning"
                            : item?.status === "pass"
                              ? "text-app-success"
                              : "text-muted-foreground",
                      )}
                      icon={Tick02Icon}
                      size={14}
                    />
                  ) : (
                    <span
                      aria-hidden
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        active
                          ? "bg-app-info animate-pulse motion-reduce:animate-none"
                          : "bg-muted-foreground/35",
                      )}
                    />
                  )}
                  <span
                    className={cn(
                      "font-medium",
                      done || active
                        ? "text-foreground"
                        : "text-muted-foreground",
                    )}
                  >
                    {pillarLabel(pillar, t)}
                  </span>
                </span>
                <span className="min-w-0 truncate text-right text-muted-foreground">
                  {done ? (
                    <PillarHeadlineSummary
                      accuracySummary={accuracySummary}
                      contextSummary={contextSummary}
                      pillar={pillar}
                      status={item?.status}
                      throughputSummary={throughputSummary}
                    />
                  ) : active ? (
                    stepLabel
                  ) : (
                    t(b.progressPending)
                  )}
                </span>
              </div>
              {active ? (
                <span
                  aria-label={pillarLabel(pillar, t)}
                  aria-valuemax={100}
                  aria-valuemin={0}
                  aria-valuenow={Math.round(pct)}
                  className="block h-1 overflow-hidden rounded-full bg-muted"
                  role="progressbar"
                >
                  <span
                    className={cn(
                      "block h-full origin-left rounded-full bg-app-info transition-transform duration-200 motion-reduce:transition-none",
                      pct === 0 && "animate-pulse motion-reduce:animate-none",
                    )}
                    style={{
                      transform: `scaleX(${Math.max(0.08, pct / 100)})`,
                    }}
                  />
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
