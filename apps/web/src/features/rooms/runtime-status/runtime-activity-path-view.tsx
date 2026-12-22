import {
  ArrowDown01Icon,
  ArrowDown02Icon,
  BubbleChatIcon,
  Clock01Icon,
  Loading03Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import type {
  TeamHubMessage,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ActivityMessageOutput } from "./activity-message-output";
import { ActivityThoughtBlock } from "./activity-thought-block";
import {
  activityStepTooltip,
  hasActivityDetails,
} from "./runtime-activity-details";
import {
  ActivityPureCard,
  ActivityStatusBadge,
  RuntimeActivityEntries,
} from "./runtime-activity-entries";
import { ActivityAccordion, ActivityMorphLine } from "./runtime-activity-morph";
import {
  buildActivityDisplayBlocks,
  projectRuntimeActivityPath,
  type ActivityClusterStep,
  type RuntimeActivityDisplayBlock,
  type RuntimeActivityLifecycle,
  type RuntimeActivityPathItem,
} from "./runtime-activity-path";
import {
  runtimeFailureDiagnostic,
  runtimeFailureMessage,
} from "./runtime-failure-message";
import {
  isAbnormalActivityOutcome,
  runtimeActivityOutcomeLabel,
  runtimeFollowUpWarning,
  runtimeQueueLabel,
  runtimeQueuedStatusLabel,
} from "./runtime-live-status";
import { runtimeStoppedEvent } from "./runtime-presentation-events";
import { runtimeStatusMessages as m } from "./runtime-status.messages";
import {
  activityPhaseLabel,
  toolGroupPresentation,
  toolPresentation,
} from "./runtime-tool-presentation";
import { TaskActivityBlock } from "./task-activity-block";
import {
  isTeamHubActivityEntries,
  teamHubErrorBadgeKind,
  teamHubOperationKey,
} from "./teamhub-error";

const EMPTY_MESSAGES: readonly TeamHubMessage[] = [];
const RECENT_BLOCK_LIMIT = 8;
const FOLLOW_BOTTOM_THRESHOLD_PX = 32;
const SCROLL_FAB_THRESHOLD_PX = 36;

function stripHiddenWaitingNotices(
  blocks: RuntimeActivityDisplayBlock[],
  hideWaitingStatusNotice: boolean,
): RuntimeActivityDisplayBlock[] {
  if (!hideWaitingStatusNotice) return blocks;
  return blocks.filter(
    (block) =>
      !(block.kind === "status_notice" && block.stateKind !== "thinking"),
  );
}

export function RuntimeActivityPath({
  messages = EMPTY_MESSAGES,
  records,
  lifecycle = "active",
  embedded = false,
  emptyLiveStatus,
  emptyLiveStatusWarning = false,
  hideWaitingStatusNotice = false,
  queueAhead,
  roomId,
  startedAt,
  updatedAt,
  useTaskQueueStatus = false,
  waitingForDecision = false,
  onSelectMessage,
}: {
  messages?: readonly TeamHubMessage[];
  lifecycle?: RuntimeActivityLifecycle;
  embedded?: boolean;
  emptyLiveStatus?: string;
  emptyLiveStatusWarning?: boolean;
  hideWaitingStatusNotice?: boolean;
  queueAhead?: number;
  roomId?: string;
  records: readonly TeamHubRuntimePresentationEventRecord[];
  startedAt?: string;
  updatedAt?: string;
  useTaskQueueStatus?: boolean;
  waitingForDecision?: boolean;
  onSelectMessage?: (messageId: string, roomId?: string) => void;
}) {
  const t = useT();
  const messagesById = useMemo(
    () => new Map(messages.map((message) => [message.id, message])),
    [messages],
  );
  const items = useMemo(() => {
    const path = projectRuntimeActivityPath(
      records,
      replyTextById(messages),
      waitingForDecision ? "paused" : lifecycle,
    );
    if (!waitingForDecision) return path;
    return path.flatMap((item): RuntimeActivityPathItem[] =>
      item.kind !== "outcome" || item.tone === "attention"
        ? [item]
        : item.unconfirmedFollowUps
          ? [{ key: item.key, kind: "outcome", tone: "attention" }]
          : [],
    );
  }, [messages, records, lifecycle, waitingForDecision]);
  const stopped = useMemo(() => runtimeStoppedEvent(records), [records]);
  const isRunActive = lifecycle === "active" && !waitingForDecision && !stopped;
  const frontierWaiting = useMemo(
    () =>
      isRunActive &&
      items.some(
        (item) =>
          item.kind === "status_notice" &&
          item.active &&
          item.stateKind !== "thinking",
      ),
    [isRunActive, items],
  );

  const containerRef = useRef<HTMLOListElement>(null);
  const shouldFollowLatestRef = useRef(true);
  const [showEarlier, setShowEarlier] = useState(false);
  const [showScrollFab, setShowScrollFab] = useState(false);

  const conciseBlocks = useMemo(
    () =>
      stripHiddenWaitingNotices(
        buildActivityDisplayBlocks(items, {
          includeIntermediate: false,
          isRunActive,
        }),
        hideWaitingStatusNotice,
      ),
    [items, isRunActive, hideWaitingStatusNotice],
  );
  const fullBlocks = useMemo(
    () =>
      stripHiddenWaitingNotices(
        buildActivityDisplayBlocks(items, {
          includeIntermediate: true,
          isRunActive,
        }),
        hideWaitingStatusNotice,
      ),
    [items, isRunActive, hideWaitingStatusNotice],
  );
  const blocks = showEarlier ? fullBlocks : conciseBlocks;
  const conciseTrailing = conciseBlocks.at(-1);
  const hasConciseTrailingLiveBlock =
    conciseTrailing?.kind === "phase" ||
    conciseTrailing?.kind === "status_notice";
  // Reserve one slot in the recent-history window when the fallback live notice
  // stands in for a trailing phase across split snapshots so row count and
  // "Show all activity" never jump during phase handoffs.
  const reserveFallbackSlot =
    isRunActive &&
    !frontierWaiting &&
    Boolean(emptyLiveStatus) &&
    !hasConciseTrailingLiveBlock &&
    !conciseBlocks.some(
      (block) =>
        (block.kind === "action_cluster" && block.live) ||
        ((block.kind === "thinking" || block.kind === "task") && block.active),
    );
  const recentLimit = reserveFallbackSlot
    ? RECENT_BLOCK_LIMIT - 1
    : RECENT_BLOCK_LIMIT;
  const recentBlocks = conciseBlocks.filter(
    (block, index) =>
      index >= conciseBlocks.length - recentLimit ||
      block.kind === "plan" ||
      (block.kind === "task" && isAbnormalActivityOutcome(block.outcome)) ||
      (block.kind === "action_cluster" &&
        (block.live ||
          block.steps.some(
            (step) =>
              isAbnormalActivityOutcome(step.outcome) &&
              !(
                step.outcome === "failed" &&
                isTeamHubActivityEntries(step.entries)
              ),
          ))),
  );
  const omittedOlderBlocks = conciseBlocks.length - recentBlocks.length;
  const omittedIntermediateSteps = Math.max(
    0,
    countDisplayEntries(fullBlocks) - countDisplayEntries(conciseBlocks),
  );
  const earlierCount = omittedOlderBlocks + omittedIntermediateSteps;
  const visibleBlocks = showEarlier ? fullBlocks : recentBlocks;
  const showLiveNotice =
    isRunActive &&
    !frontierWaiting &&
    Boolean(emptyLiveStatus) &&
    !visibleBlocks.some(
      (block) =>
        block.kind === "phase" ||
        block.kind === "status_notice" ||
        (block.kind === "action_cluster" && block.live) ||
        ((block.kind === "thinking" || block.kind === "task") && block.active),
    );
  const trailingBlock = visibleBlocks.at(-1);
  const hasTrailingLiveBlock =
    trailingBlock?.kind === "phase" || trailingBlock?.kind === "status_notice";
  const bodyBlocks = hasTrailingLiveBlock
    ? visibleBlocks.slice(0, -1)
    : visibleBlocks;
  const trailingLiveNotice =
    trailingBlock?.kind === "phase" || trailingBlock?.kind === "status_notice"
      ? liveNoticePresentation(t, trailingBlock, queueAhead, useTaskQueueStatus)
      : showLiveNotice && emptyLiveStatus
        ? {
            text: emptyLiveStatus,
            thinking: false,
            warning: emptyLiveStatusWarning,
          }
        : undefined;
  const latestKey = blocks.at(-1)?.key;

  const updateScrollState = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const distanceFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    shouldFollowLatestRef.current =
      distanceFromBottom <= FOLLOW_BOTTOM_THRESHOLD_PX;
    setShowScrollFab(!embedded && distanceFromBottom > SCROLL_FAB_THRESHOLD_PX);
  }, [embedded]);

  useEffect(() => {
    if (embedded) return;
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => updateScrollState());
    observer.observe(container);
    return () => observer.disconnect();
  }, [embedded, updateScrollState]);

  useEffect(() => {
    if (embedded || !shouldFollowLatestRef.current) return;
    const container = containerRef.current;
    if (!container) return;
    const animationFrame = requestAnimationFrame(() => {
      if (!container.lastElementChild) return;
      const reduceMotion =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const top = Math.max(0, container.scrollHeight - container.clientHeight);
      if (typeof container.scrollTo === "function") {
        container.scrollTo({
          behavior: reduceMotion ? "auto" : "smooth",
          top,
        });
      } else {
        container.scrollTop = top;
      }
      setShowScrollFab(false);
    });
    return () => cancelAnimationFrame(animationFrame);
  }, [latestKey, blocks.length, showLiveNotice, showEarlier, embedded]);

  const scrollToBottom = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    shouldFollowLatestRef.current = true;
    const reduceMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const top = Math.max(0, container.scrollHeight - container.clientHeight);
    if (typeof container.scrollTo === "function") {
      container.scrollTo({
        behavior: reduceMotion ? "auto" : "smooth",
        top,
      });
    } else {
      container.scrollTop = top;
    }
    setShowScrollFab(false);
  }, []);

  const list = (
    <ol
      aria-label={t(m.activityLog)}
      className={
        embedded
          ? "bg-card px-4 py-3 text-[13.5px] font-normal text-app-activity-muted"
          : "workspace-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain bg-card px-[26px] pt-2 pb-[76px] text-[13.5px] font-normal text-app-activity-muted"
      }
      onScroll={updateScrollState}
      ref={containerRef}
    >
      {startedAt &&
      !frontierWaiting &&
      !(showLiveNotice && emptyLiveStatusWarning) ? (
        <ActivityElapsedBar
          isRunActive={isRunActive}
          startedAt={startedAt}
          updatedAt={updatedAt}
        />
      ) : null}
      {earlierCount > 0 || showEarlier ? (
        <li className="mb-3">
          <button
            className="inline-flex min-h-7 cursor-pointer items-center rounded-md px-1 text-[12px] font-normal text-app-activity-muted transition-colors hover:bg-app-activity-hover hover:text-app-activity-muted-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus"
            onClick={() => {
              const next = !showEarlier;
              shouldFollowLatestRef.current = !next;
              setShowEarlier(next);
            }}
            type="button"
          >
            {showEarlier
              ? t(m.showLessActivity)
              : t(m.showAllActivity, { count: earlierCount })}
          </button>
        </li>
      ) : null}
      {bodyBlocks.map((block) => (
        <RuntimeActivityDisplayRow
          block={block}
          key={block.key}
          message={
            block.kind === "reply" && block.messageId
              ? messagesById.get(block.messageId)
              : undefined
          }
          onSelectMessage={onSelectMessage}
          queueAhead={queueAhead}
          roomId={roomId}
          useTaskQueueStatus={useTaskQueueStatus}
        />
      ))}
      {waitingForDecision ? (
        <li className="flex items-center gap-2 text-app-muted">
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full bg-app-warning motion-safe:animate-pulse"
          />
          {t(m.waitingForDecision)}
        </li>
      ) : null}
      {trailingLiveNotice ? (
        <ActivityStatusNotice
          key="live-status-notice"
          morphKey={trailingLiveNotice.morphKey}
          text={trailingLiveNotice.text}
          thinking={trailingLiveNotice.thinking}
          warning={trailingLiveNotice.warning}
        />
      ) : null}
    </ol>
  );

  if (embedded) return list;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-card">
      {list}
      <button
        aria-hidden={!showScrollFab || undefined}
        aria-label={t(m.scrollToBottom)}
        className={cn(
          "activity-scroll-fab absolute bottom-5 left-1/2 z-10 flex size-9 -translate-x-1/2 cursor-pointer items-center justify-center rounded-full border border-app-activity-hairline bg-card text-app-activity-muted-hover hover:text-app-ink active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus",
          showScrollFab
            ? "pointer-events-auto translate-y-0 scale-100 opacity-100"
            : "pointer-events-none translate-y-2.5 scale-[0.92] opacity-0",
        )}
        data-testid="activity-scroll-to-bottom"
        onClick={scrollToBottom}
        tabIndex={showScrollFab ? 0 : -1}
        title={t(m.scrollToBottom)}
        type="button"
      >
        <Icon icon={ArrowDown02Icon} size={16} />
      </button>
    </div>
  );
}

function countDisplayEntries(blocks: readonly RuntimeActivityDisplayBlock[]) {
  let count = 0;
  for (const block of blocks) {
    count += block.kind === "action_cluster" ? block.steps.length : 1;
  }
  return count;
}

function ActivityElapsedBar({
  isRunActive,
  startedAt,
  updatedAt,
}: {
  isRunActive: boolean;
  startedAt: string;
  updatedAt?: string;
}) {
  const t = useT();
  const startMs = Date.parse(startedAt);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!isRunActive || !Number.isFinite(startMs)) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isRunActive, startMs]);

  if (!Number.isFinite(startMs)) return null;

  const settledMs = updatedAt ? Date.parse(updatedAt) : Number.NaN;
  const endMs = !isRunActive && Number.isFinite(settledMs) ? settledMs : nowMs;
  const seconds = Math.max(0, Math.round((endMs - startMs) / 1000));

  return (
    <li
      className="mb-5 border-b border-dashed border-app-activity-dashed pb-3 text-[13px] leading-[1.4] font-normal text-app-activity-muted tabular-nums"
      data-testid="activity-elapsed-bar"
    >
      <span className={isRunActive ? "activity-shimmer" : undefined}>
        {isRunActive
          ? t(m.elapsedWorking, { seconds })
          : t(m.elapsedWorked, { seconds })}
      </span>
    </li>
  );
}

function ActivityStatusNotice({
  morphKey,
  text,
  thinking = false,
  warning = false,
}: {
  morphKey?: string;
  text: string;
  thinking?: boolean;
  warning?: boolean;
}) {
  return (
    <li className="mb-5 last:mb-0">
      <ActivityMorphLine
        className={warning ? "text-app-warning" : undefined}
        icon={thinking ? Loading03Icon : Clock01Icon}
        morphKey={morphKey}
        shimmer={!warning}
        text={text}
      />
    </li>
  );
}

function liveNoticePresentation(
  t: ReturnType<typeof useT>,
  block: Extract<
    RuntimeActivityDisplayBlock,
    { kind: "phase" | "status_notice" }
  >,
  queueAhead?: number,
  useTaskQueueStatus = false,
): { morphKey?: string; text: string; thinking: boolean; warning: boolean } {
  if (block.kind === "phase") {
    return {
      morphKey:
        block.activity.kind === "response" &&
        block.activity.title === "prefilling_context"
          ? `prefilling_context:${block.activity.activityId}`
          : undefined,
      text: activityPhaseLabel(t, block.activity) ?? block.activity.title,
      thinking: false,
      warning: false,
    };
  }
  const state = block.stateKind;
  return {
    text:
      state === "queued"
        ? useTaskQueueStatus
          ? runtimeQueuedStatusLabel(t, block.queueAhead ?? queueAhead)
          : runtimeQueueLabel(t, block.queueAhead ?? queueAhead)
        : state === "yielded"
          ? runtimeQueuedStatusLabel(t, block.queueAhead)
          : t(
              state === "thinking"
                ? m.stateThinking
                : state === "loading_local_model"
                  ? m.loadingLocalModel
                  : m.stateWaitingBackground,
            ),
    thinking: state === "thinking",
    warning:
      useTaskQueueStatus &&
      (state === "queued" ||
        state === "yielded" ||
        state === "loading_local_model"),
  };
}

function RuntimeActivityDisplayRow({
  block,
  message,
  onSelectMessage,
  queueAhead,
  roomId,
  useTaskQueueStatus = false,
}: {
  block: RuntimeActivityDisplayBlock;
  message?: TeamHubMessage;
  onSelectMessage?: (messageId: string, roomId?: string) => void;
  queueAhead?: number;
  roomId?: string;
  useTaskQueueStatus?: boolean;
}) {
  const t = useT();
  if (block.kind === "image_notice") {
    return (
      <li className="mb-3 text-app-ink last:mb-0">
        <p role="status">{t(m[block.message])}</p>
      </li>
    );
  }
  if (block.kind === "phase" || block.kind === "status_notice") {
    const notice = liveNoticePresentation(
      t,
      block,
      queueAhead,
      useTaskQueueStatus,
    );
    return (
      <ActivityStatusNotice
        morphKey={notice.morphKey}
        text={notice.text}
        thinking={notice.thinking}
        warning={notice.warning}
      />
    );
  }
  if (block.kind === "thinking") {
    return (
      <ActivityThoughtBlock
        active={block.active}
        className="mb-3 last:mb-0"
        text={block.title}
      />
    );
  }
  if (block.kind === "action_cluster") {
    return <ActionClusterRow block={block} />;
  }
  if (block.kind === "task") {
    return (
      <TaskActivityBlock
        active={block.active}
        command={block.command}
        outcome={block.outcome}
        taskId={block.taskId}
      />
    );
  }
  if (block.kind === "plan") {
    return <PlanRow item={block} />;
  }
  if (block.kind === "reply") {
    return (
      <ReplyRow
        item={block}
        message={message}
        onSelectMessage={onSelectMessage}
        roomId={roomId}
      />
    );
  }
  return <OutcomeRow item={block} />;
}

function ActionClusterRow({
  block,
}: {
  block: Extract<RuntimeActivityDisplayBlock, { kind: "action_cluster" }>;
}) {
  const t = useT();
  const panelId = useId();
  const [open, setOpen] = useState(false);

  const presentedSteps = block.steps.map((step) => ({
    step,
    presentation: toolPresentation(t, step.kind, step.name, step.entries, {
      activityId: step.id,
      active: step.active,
      outcome: step.outcome,
    }),
  }));

  const isRetriedTeamHubStep = (index: number) => {
    const current = block.steps[index];
    if (
      !current ||
      current.outcome !== "failed" ||
      !isTeamHubActivityEntries(current.entries)
    ) {
      return false;
    }
    const opKey = teamHubOperationKey(current.entries);
    if (!opKey) return false;
    return block.steps
      .slice(index + 1)
      .some(
        (later) =>
          later.outcome === "succeeded" &&
          teamHubOperationKey(later.entries) === opKey,
      );
  };

  if (block.live) {
    const activeSteps = presentedSteps.filter((entry) => entry.step.active);
    const frontierEntry = activeSteps.at(-1) ?? presentedSteps.at(-1)!;
    const singleStep =
      presentedSteps.length === 1 ? presentedSteps[0] : undefined;
    const canPeek =
      presentedSteps.length > 1 ||
      (singleStep !== undefined &&
        hasActivityDetails(
          singleStep.step.entries,
          singleStep.step.kind,
          singleStep.step.outcome,
        ));

    return (
      <li className="mb-5 last:mb-0" data-activity-live="true">
        <button
          aria-controls={canPeek ? panelId : undefined}
          aria-expanded={canPeek ? open : undefined}
          className="-ml-0.5 inline-flex max-w-full cursor-pointer items-center rounded-[6px] py-[1px] pr-1.5 pl-0.5 text-left transition-colors duration-150 hover:bg-app-activity-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus disabled:cursor-default disabled:hover:bg-transparent"
          disabled={!canPeek}
          onClick={() => {
            if (canPeek) setOpen((current) => !current);
          }}
          type="button"
        >
          <ActivityMorphLine
            messageDelivery={frontierEntry.step.kind === "message"}
            icon={frontierEntry.presentation.glyph}
            liveLabel={activeSteps.length ? t(m.inProgress) : undefined}
            shimmer={activeSteps.length > 0}
            text={frontierEntry.presentation.summary}
          />
          {activeSteps.length > 1 ? (
            <span className="ml-2 shrink-0 text-xs text-app-activity-muted">
              {t(m.parallelToolsActive, { count: activeSteps.length })}
            </span>
          ) : null}
        </button>
        {canPeek ? (
          <ActivityAccordion id={panelId} open={open}>
            {singleStep ? (
              <RuntimeActivityEntries
                entries={singleStep.step.entries}
                kind={singleStep.step.kind}
                outcome={singleStep.step.outcome}
                title={t(m.labeled, {
                  label: singleStep.presentation.label,
                  value: singleStep.step.tool,
                })}
                tool={singleStep.step.tool}
              />
            ) : (
              <ul className="flex flex-col gap-2 pt-1.5">
                {presentedSteps.map(({ step, presentation }, index) => (
                  <SettledStepRow
                    key={step.id}
                    presentation={presentation}
                    retried={isRetriedTeamHubStep(index)}
                    step={step}
                  />
                ))}
              </ul>
            )}
          </ActivityAccordion>
        ) : null}
      </li>
    );
  }

  // Settled single tool call: show directly without redundant group wrapper.
  if (presentedSteps.length === 1) {
    const only = presentedSteps[0]!;
    return (
      <SettledStepRow
        className="mb-5 last:mb-0"
        presentation={only.presentation}
        step={only.step}
      />
    );
  }

  // Settled multi-step cluster: default-collapsed to one quiet summary row.
  const firstStep = presentedSteps[0];
  const leadStep =
    firstStep && isAbnormalActivityOutcome(firstStep.step.outcome)
      ? (presentedSteps.find(
          (entry) =>
            !isAbnormalActivityOutcome(entry.step.outcome) &&
            entry.step.kind === firstStep.step.kind,
        ) ??
        presentedSteps.find(
          (entry) => !isAbnormalActivityOutcome(entry.step.outcome),
        ) ??
        firstStep)
      : firstStep;
  const groupPresentations = leadStep
    ? [
        leadStep.presentation,
        ...presentedSteps
          .filter((entry) => entry !== leadStep)
          .map((entry) => entry.presentation),
      ]
    : [];
  const { glyph: groupGlyph, label: groupLabel } = toolGroupPresentation(
    t,
    groupPresentations,
  );

  return (
    <li className="mb-5 last:mb-0">
      <button
        aria-controls={panelId}
        aria-expanded={open}
        className="group -ml-0.5 inline-flex max-w-full cursor-pointer items-center gap-[7px] rounded-[6px] py-[3px] pr-1.5 pl-0.5 text-left text-[13.5px] leading-[21px] font-normal text-app-activity-muted transition-[background-color,color] duration-150 hover:bg-app-activity-hover hover:text-app-activity-muted-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
        onClick={() => setOpen((current) => !current)}
        title={groupLabel}
        type="button"
      >
        <span className="inline-flex size-[15px] shrink-0 items-center justify-center text-app-activity-muted transition-colors duration-150 group-hover:text-app-activity-muted-hover">
          <Icon icon={groupGlyph} size={14} />
        </span>
        <span className="min-w-0 truncate">{groupLabel}</span>
        <span
          aria-hidden="true"
          className={cn(
            "inline-flex size-[14px] shrink-0 items-center justify-center text-app-activity-chevron transition-[transform,color] duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)] group-hover:text-app-activity-muted-hover motion-reduce:transition-none",
            open && "rotate-180",
          )}
        >
          <Icon icon={ArrowDown01Icon} size={13} />
        </span>
      </button>
      <ActivityAccordion id={panelId} open={open}>
        <ul className="flex flex-col gap-2 pt-1.5">
          {presentedSteps.map(({ step, presentation }, index) => (
            <SettledStepRow
              key={step.id}
              presentation={presentation}
              retried={isRetriedTeamHubStep(index)}
              step={step}
            />
          ))}
        </ul>
      </ActivityAccordion>
    </li>
  );
}

function SettledStepRow({
  className,
  presentation,
  retried = false,
  step,
}: {
  className?: string;
  presentation: ReturnType<typeof toolPresentation>;
  retried?: boolean;
  step: ActivityClusterStep;
}) {
  const t = useT();
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const expandable = hasActivityDetails(step.entries, step.kind, step.outcome);
  const labeledName = t(m.labeled, {
    label: presentation.label,
    value: step.tool,
  });
  const outcomeLabel = (() => {
    if (!isAbnormalActivityOutcome(step.outcome)) return undefined;
    if (step.outcome === "failed" && isTeamHubActivityEntries(step.entries)) {
      const badgeKind = teamHubErrorBadgeKind(step.entries);
      if (badgeKind === "skipped") return t(m.outcomeSkipped);
      if (badgeKind === "waiting") return t(m.outcomeWaiting);
      if (retried) return t(m.outcomeRetried);
    }
    return runtimeActivityOutcomeLabel(t, step.outcome);
  })();
  const status = outcomeLabel ? (
    <ActivityStatusBadge label={outcomeLabel} />
  ) : null;

  const messageDelivery = step.kind === "message";
  if (!expandable) {
    return (
      <li className={cn("min-w-0", className)}>
        <div
          className={cn(
            "-ml-0.5 inline-flex max-w-full cursor-default items-center gap-[7px] rounded-[6px] py-[3px] pr-1.5 pl-0.5 text-left text-[13.5px] leading-[21px] font-normal",
            messageDelivery ? "text-app-ink" : "text-app-activity-muted",
          )}
          title={activityStepTooltip(step.entries, step.kind) ?? labeledName}
        >
          <span
            aria-label={presentation.label}
            className="inline-flex size-[15px] shrink-0 items-center justify-center"
            role="img"
          >
            <Icon icon={presentation.glyph} size={14} />
          </span>
          <span className="min-w-0 truncate">{presentation.summary}</span>
          {status}
          {step.unconfirmed ? (
            <span className="shrink-0 text-[11px] text-app-activity-muted">
              {t(m.unconfirmed)}
            </span>
          ) : null}
        </div>
      </li>
    );
  }

  return (
    <li className={cn("min-w-0", className)}>
      <button
        aria-controls={panelId}
        aria-expanded={open}
        className={cn(
          "group -ml-0.5 inline-flex max-w-full cursor-pointer items-center gap-[7px] rounded-[6px] py-[3px] pr-1.5 pl-0.5 text-left text-[13.5px] leading-[21px] font-normal transition-[background-color,color] duration-150 hover:bg-app-activity-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus",
          messageDelivery
            ? "text-app-ink"
            : "text-app-activity-muted hover:text-app-activity-muted-hover",
        )}
        onClick={() => setOpen((current) => !current)}
        title={labeledName}
        type="button"
      >
        <span
          aria-label={presentation.label}
          className="inline-flex size-[15px] shrink-0 items-center justify-center"
          role="img"
        >
          <Icon icon={presentation.glyph} size={14} />
        </span>
        <span className="min-w-0 truncate">{presentation.summary}</span>
        {status}
        {step.unconfirmed ? (
          <span className="shrink-0 text-[11px] text-app-activity-muted">
            {t(m.unconfirmed)}
          </span>
        ) : null}
        <span
          aria-hidden="true"
          className={cn(
            "inline-flex size-[14px] shrink-0 items-center justify-center text-app-activity-chevron transition-[transform,color] duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)] group-hover:text-app-activity-muted-hover motion-reduce:transition-none",
            open && "rotate-180",
          )}
        >
          <Icon icon={ArrowDown01Icon} size={13} />
        </span>
      </button>
      <ActivityAccordion id={panelId} open={open}>
        <RuntimeActivityEntries
          entries={step.entries}
          kind={step.kind}
          outcome={step.outcome}
          title={labeledName}
          tool={step.tool}
        />
      </ActivityAccordion>
    </li>
  );
}

function ReplyRow({
  item,
  message,
  onSelectMessage,
  roomId,
}: {
  item: Extract<RuntimeActivityPathItem, { kind: "reply" }>;
  message?: TeamHubMessage;
  onSelectMessage?: (messageId: string, roomId?: string) => void;
  roomId?: string;
}) {
  const t = useT();
  const { text, messageId, outputKind } = item;
  const selectMessage =
    onSelectMessage && messageId
      ? () =>
          onSelectMessage(
            messageId,
            item.messageRoomId ?? message?.room_id ?? roomId,
          )
      : undefined;
  if (text) {
    return <ActivityMessageOutput className="mb-5 last:mb-0" text={text} />;
  }

  const label = t(outputKind === "card" ? m.sentCard : m.preparedReply);
  const filenames = message ? replyFilenames(message) : "";
  const rowClass =
    "-ml-0.5 inline-flex max-w-full items-center gap-[7px] rounded-[6px] py-[3px] pr-1.5 pl-0.5 text-left text-[13.5px] leading-[21px] font-normal text-app-ink";
  const interactiveClass =
    "cursor-pointer transition-colors duration-150 hover:bg-app-activity-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus";
  const summary = (
    <>
      <span className="inline-flex size-[15px] shrink-0 items-center justify-center">
        <Icon icon={BubbleChatIcon} size={14} />
      </span>
      <span className="min-w-0 truncate">{label}</span>
      {filenames ? (
        <span className="min-w-0 truncate" title={filenames}>
          {filenames}
        </span>
      ) : null}
    </>
  );

  return (
    <li className="mb-5 last:mb-0">
      {selectMessage ? (
        <button
          className={cn(rowClass, interactiveClass)}
          onClick={selectMessage}
          type="button"
        >
          {summary}
        </button>
      ) : (
        <span className={rowClass}>{summary}</span>
      )}
    </li>
  );
}

function PlanRow({
  item,
}: {
  item: Extract<RuntimeActivityPathItem, { kind: "plan" }>;
}) {
  const t = useT();
  return (
    <li className="activity-stage-enter mb-5 last:mb-0">
      <ActivityPureCard headerText={t(m.plan)}>
        <div className="px-4 py-3">
          {item.explanation ? (
            <p className="mb-2.5 text-[13px] leading-[1.55] whitespace-pre-wrap break-words text-app-activity-muted">
              {item.explanation}
            </p>
          ) : null}
          <ol aria-label={t(m.runPlan)} className="flex flex-col gap-2">
            {item.steps.map((step) => (
              <li
                className="flex min-w-0 items-start gap-2 text-[13px] leading-[1.5]"
                key={`${step.status}:${step.content}`}
              >
                <PlanMark status={step.status} />
                <span className="min-w-0 break-words">{step.content}</span>
              </li>
            ))}
          </ol>
        </div>
      </ActivityPureCard>
    </li>
  );
}

function PlanMark({
  status,
}: {
  status: Extract<
    RuntimeActivityPathItem,
    { kind: "plan" }
  >["steps"][number]["status"];
}) {
  if (status === "completed") {
    return (
      <Icon
        className="mt-[3px] shrink-0 text-app-activity-muted"
        icon={Tick02Icon}
        size={13}
      />
    );
  }
  if (status === "in_progress") {
    return (
      <Icon
        className="mt-[3px] shrink-0 animate-spin text-app-activity-muted motion-reduce:animate-none"
        icon={Loading03Icon}
        size={13}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="mt-[7px] size-1.5 shrink-0 rounded-full bg-app-activity-dot-pending"
    />
  );
}

function OutcomeRow({
  item,
}: {
  item: Extract<RuntimeActivityPathItem, { kind: "outcome" }>;
}) {
  const t = useT();
  const technicalId = useId();
  // The Runtime's raw error is for whoever diagnoses it; the message above
  // already says what happened in words. An interrupted Run did not fail, so
  // it has nothing to diagnose.
  const [technicalOpen, setTechnicalOpen] = useState(false);
  const failed = item.tone === "failed";
  const detail = failed ? item.failure?.detail?.trim() : undefined;
  const diagnostic = failed
    ? runtimeFailureDiagnostic(item.failure)
    : undefined;
  const baseMessage =
    item.tone === "failed" || item.failure
      ? runtimeFailureMessage(t, item.failure)
      : t(m.runCanceled);
  const message =
    item.tone === "attention"
      ? t(m.followUpUnconfirmed)
      : item.unconfirmedFollowUps
        ? runtimeFollowUpWarning(t, baseMessage)
        : baseMessage;

  return (
    <li className="activity-stage-enter mb-5 last:mb-0">
      <ActivityPureCard>
        <div className="px-4 py-3">
          <p
            className={cn(
              "text-[13px] leading-[1.5]",
              item.tone === "failed"
                ? "text-app-danger"
                : item.tone === "attention"
                  ? "flex items-center gap-2 text-app-activity-muted"
                  : "text-app-activity-muted",
            )}
          >
            {item.tone === "attention" ? (
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full bg-app-warning"
              />
            ) : null}
            {message}
          </p>
          {diagnostic || detail ? (
            <div className="mt-1.5">
              <button
                aria-controls={technicalId}
                aria-expanded={technicalOpen}
                className="group -ml-0.5 inline-flex cursor-pointer items-center gap-1 rounded-[6px] py-0.5 pr-1 pl-0.5 text-[12px] leading-4 text-app-activity-muted transition-[background-color,color] duration-150 hover:bg-app-activity-hover hover:text-app-activity-muted-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
                onClick={() => setTechnicalOpen((current) => !current)}
                type="button"
              >
                {t(m.technicalDetails)}
                <span
                  aria-hidden="true"
                  className={cn(
                    "inline-flex size-[13px] shrink-0 items-center justify-center text-app-activity-chevron transition-[transform,color] duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)] group-hover:text-app-activity-muted-hover motion-reduce:transition-none",
                    technicalOpen && "rotate-180",
                  )}
                >
                  <Icon icon={ArrowDown01Icon} size={12} />
                </span>
              </button>
              <ActivityAccordion id={technicalId} open={technicalOpen}>
                {diagnostic ? (
                  <p
                    className="mt-1 font-mono text-[11.5px] leading-4 text-app-activity-muted select-text"
                    data-runtime-failure-diagnostic=""
                  >
                    {diagnostic}
                  </p>
                ) : null}
                {detail ? (
                  <p
                    className={cn(
                      diagnostic
                        ? "mt-2 border-t border-app-activity-hairline-inner pt-2"
                        : "mt-1",
                      "font-mono text-[12px] leading-[1.6] break-words text-app-body",
                    )}
                    data-runtime-failure-detail=""
                  >
                    {detail}
                  </p>
                ) : null}
              </ActivityAccordion>
            </div>
          ) : null}
        </div>
      </ActivityPureCard>
    </li>
  );
}

function replyTextById(messages: readonly TeamHubMessage[]) {
  return new Map(
    messages.map((message) => [
      message.id,
      message.raw_message.trim() ||
        message.segments
          .flatMap((segment) =>
            segment.type === "text" ? [segment.content] : [],
          )
          .join("\n")
          .trim(),
    ]),
  );
}

function replyFilenames(message: TeamHubMessage) {
  const names = [
    ...message.attachments.map((attachment) => attachment.filename),
    ...message.segments.flatMap((segment) =>
      segment.type === "file"
        ? [segment.filename ?? segment.content]
        : segment.type === "document"
          ? [segment.content]
          : [],
    ),
  ];
  const cleaned = names.flatMap((name) => {
    const trimmed = name.trim();
    return trimmed ? [trimmed] : [];
  });
  return [...new Set(cleaned)].join(", ");
}
