import type { TeamHubRuntimePresentationEventRecord } from "@/features/teamhub/teamhub-types";

import { isRunInterruption } from "./runtime-failure-message";
import { isAbnormalActivityOutcome } from "./runtime-live-status";
import {
  isRuntimePhaseNotice,
  livePhasePriority,
  projectRuntimeChatPresentation,
  runtimeStoppedEvent,
  type ImageNotice,
  type RuntimeActivityEntry,
  type RuntimeActivityPresentation,
  type RuntimeExecutionFailure,
  type RuntimeOutputPresentation,
  type RuntimePlanPresentation,
} from "./runtime-presentation-events";
import {
  parseTaskCommand,
  createdTaskId,
  type TaskCommand,
} from "./task-command";
import { isTeamHubActivityEntries } from "./teamhub-error";

export type RuntimeActivityLifecycle =
  | "active"
  | "ended"
  | "interrupted"
  | "paused";

type ActivityOutcome = NonNullable<RuntimeActivityPresentation["outcome"]>;

interface RuntimeActivityNotice {
  active: true;
  key: string;
  kind: "status_notice";
  stateKind:
    | "thinking"
    | "loading_local_model"
    | "yielded"
    | "queued"
    | "waiting_background";
  queueAhead?: number;
}

export type RuntimeActivityPathItem =
  | RuntimeActivityNotice
  | { kind: "image_notice"; key: string; message: ImageNotice }
  | { kind: "phase"; key: string; activity: RuntimeActivityPresentation }
  | {
      active: boolean;
      kind: "thinking";
      key: string;
      title: string;
    }
  | {
      active: boolean;
      entries: readonly RuntimeActivityEntry[];
      key: string;
      kind: "command";
      endsCluster?: true;
      name: string;
      outcome?: ActivityOutcome;
      title: string;
      unconfirmed?: boolean;
    }
  | {
      active: boolean;
      activityKind: "interaction";
      entries: readonly RuntimeActivityEntry[];
      key: string;
      kind: "activity";
      endsCluster?: true;
      outcome?: ActivityOutcome;
      unconfirmed?: boolean;
      title: string;
    }
  | {
      calls: readonly RuntimeActivityPathToolCall[];
      kind: "tool_calls";
      endsCluster?: true;
      key: string;
    }
  | {
      active: boolean;
      command: TaskCommand;
      outcome?: ActivityOutcome;
      key: string;
      kind: "task";
      taskId?: string;
    }
  | {
      explanation?: string;
      key: string;
      kind: "plan";
      steps: RuntimePlanPresentation["steps"];
    }
  | {
      key: string;
      kind: "reply";
      outputId: string;
      outputKind: RuntimeOutputPresentation["kind"];
      messageId?: string;
      messageRoomId?: string;
      text?: string;
    }
  | {
      kind: "outcome";
      key: string;
      /** Why the Run failed, for the words the view shows. */
      failure?: RuntimeExecutionFailure;
      tone: "canceled" | "failed" | "attention";
      unconfirmedFollowUps?: true;
    };

export interface RuntimeActivityPathToolCall {
  active: boolean;
  entries: readonly RuntimeActivityEntry[];
  id: string;
  kind: RuntimeActivityPresentation["kind"];
  name: string;
  outcome?: ActivityOutcome;
  unconfirmed?: boolean;
}

const TOOL_KINDS = new Set<RuntimeActivityPresentation["kind"]>([
  "browse",
  "delegation",
  "file_change",
  "image",
  "message",
  "message_read",
  "read",
  "recovery",
  "response",
  "review",
  "search",
  "tool",
]);

export function projectRuntimeActivityPath(
  records: readonly TeamHubRuntimePresentationEventRecord[],
  replies: ReadonlyMap<string, string> = new Map(),
  lifecycle: RuntimeActivityLifecycle = "active",
): RuntimeActivityPathItem[] {
  const activeRun = lifecycle === "active" && !runtimeStoppedEvent(records);
  const activities = indexActivities(records);
  const items: RuntimeActivityPathItem[] = [];
  let frontier: RuntimeActivityPresentation | undefined;
  let notice: RuntimeActivityNotice | undefined;

  const markThinkingInactive = () => {
    const previous = items.at(-1);
    if (previous?.kind !== "thinking" || !previous.active) return;
    items[items.length - 1] = { ...previous, active: false };
  };

  const upsertThinking = (eventOrdinal: string, title: string) => {
    const previous = items.at(-1);
    if (previous?.kind === "thinking" && previous.title === title) {
      items[items.length - 1] = { ...previous, active: true };
      return;
    }
    if (previous?.kind === "thinking") {
      items[items.length - 1] = { ...previous, active: false };
    }
    items.push({
      active: true,
      kind: "thinking",
      key: `thinking:${eventOrdinal}`,
      title,
    });
  };

  for (const record of records) {
    const event = record.event;
    if (event.type === "status.changed") {
      if (
        event.status === "thinking" ||
        event.status === "queued" ||
        event.status === "waiting_background"
      ) {
        const title =
          event.status === "thinking" ? event.title?.trim() : undefined;
        if (title) {
          notice = undefined;
          upsertThinking(record.event_ordinal, title);
        } else {
          const previous = items.at(-1);
          if (
            event.status === "thinking" &&
            previous?.kind === "thinking" &&
            previous.active
          )
            continue;
          markThinkingInactive();
          sealLastAction(items);
          if (event.status === "queued") {
            frontier = undefined;
            settleQueuedItems(items);
          }
          notice = {
            active: true,
            key: notice?.key ?? `notice:${record.event_ordinal}`,
            kind: "status_notice",
            stateKind:
              event.status === "queued" && event.stage === "loading_local_model"
                ? "loading_local_model"
                : event.status === "queued" && event.stage === "yielded"
                  ? "yielded"
                  : event.status,
            ...(event.status === "queued" && event.queue_ahead !== undefined
              ? { queueAhead: event.queue_ahead }
              : {}),
          };
        }
        continue;
      }
      notice = undefined;
      markThinkingInactive();
      if (event.status === "stopped") {
        const unconfirmedFollowUps = Boolean(
          event.unconfirmed_input_ids?.length,
        );
        if (event.outcome !== "completed" || unconfirmedFollowUps) {
          items.push({
            kind: "outcome",
            key: `outcome:${record.segment_id}:${record.event_ordinal}`,
            ...(event.outcome === "failed" && event.failure
              ? { failure: event.failure }
              : {}),
            ...(unconfirmedFollowUps ? { unconfirmedFollowUps: true } : {}),
            tone:
              event.outcome === "completed"
                ? "attention"
                : event.outcome === "failed" &&
                    !isRunInterruption(event.failure)
                  ? "failed"
                  : "canceled",
          });
        }
      }
      continue;
    }
    if (event.type === "plan.updated") {
      notice = undefined;
      upsertPlan(items, event);
      continue;
    }
    if (event.type === "presentation.output_created") {
      notice = undefined;
      markThinkingInactive();
      const messageId =
        record.message_id ??
        (event.surface === "room_timeline" ? event.output_id : undefined);
      const text = messageId ? replies.get(messageId)?.trim() : undefined;
      items.push({
        key: `reply:${event.output_id}`,
        kind: "reply",
        outputId: event.output_id,
        outputKind: event.output_kind,
        messageId,
        ...(record.message_room_id
          ? { messageRoomId: record.message_room_id }
          : {}),
        ...(text ? { text } : {}),
      });
      continue;
    }
    if (event.type !== "activity.started") continue;
    notice = undefined;
    const activity = activities.get(event.activity_id);
    if (!activity) continue;
    markThinkingInactive();
    const priority = livePhasePriority(activity);
    if (priority) sealLastAction(items);
    if (activeRun && priority && activity.outcome === undefined) {
      if (!frontier || priority >= livePhasePriority(frontier))
        frontier = activity;
      continue;
    }
    if (
      activity.outcome === "succeeded" &&
      activity.kind !== "recovery" &&
      isRuntimePhaseNotice(activity)
    )
      continue;
    pushActivity(items, activity);
    if (priority) sealLastAction(items);
  }
  if (activeRun) {
    const waiting = Boolean(notice && notice.stateKind !== "thinking");
    if (frontier && !(frontier.kind === "response" && waiting)) {
      if (isRuntimePhaseNotice(frontier))
        items.push({
          kind: "phase",
          key: frontier.activityId,
          activity: frontier,
        });
      else pushActivity(items, frontier);
    } else if (notice) {
      if (waiting) {
        return [...items.map(downgradeInProgressPlanSteps), notice];
      }
      items.push(notice);
    }
    return items;
  }
  return items.map((item) => settleInactiveItem(item, { downgradePlan: true }));
}

function downgradeInProgressPlanSteps(
  item: RuntimeActivityPathItem,
): RuntimeActivityPathItem {
  if (
    item.kind !== "plan" ||
    !item.steps.some((step) => step.status === "in_progress")
  ) {
    return item;
  }
  return {
    ...item,
    steps: item.steps.map((step) =>
      step.status === "in_progress"
        ? { ...step, status: "pending" as const }
        : step,
    ),
  };
}

function settleInactiveItem(
  item: RuntimeActivityPathItem,
  { downgradePlan }: { downgradePlan: boolean },
): RuntimeActivityPathItem {
  if (item.kind === "tool_calls") {
    return {
      ...item,
      calls: item.calls.map((call) => ({
        ...call,
        active: false,
        unconfirmed: call.outcome === undefined,
      })),
    };
  }
  if (item.kind === "command" || item.kind === "activity") {
    return {
      ...item,
      active: false,
      unconfirmed: item.outcome === undefined,
    };
  }
  if (item.kind === "thinking" || item.kind === "task") {
    return { ...item, active: false };
  }
  if (downgradePlan) {
    return downgradeInProgressPlanSteps(item);
  }
  return item;
}

/** Stops spinners and marks unfinished work unconfirmed when a Run yields back into the queue. */
function settleQueuedItems(items: RuntimeActivityPathItem[]) {
  for (let i = 0; i < items.length; i += 1) {
    items[i] = settleInactiveItem(items[i]!, { downgradePlan: false });
  }
}

/** Notices, phases and replaced plans can leave the path while their boundary remains. */
function sealLastAction(items: RuntimeActivityPathItem[]) {
  const last = items.at(-1);
  if (
    last?.kind === "tool_calls" ||
    last?.kind === "activity" ||
    last?.kind === "command"
  ) {
    last.endsCluster = true;
  }
}

function upsertPlan(
  items: RuntimeActivityPathItem[],
  event: Extract<
    TeamHubRuntimePresentationEventRecord["event"],
    { type: "plan.updated" }
  >,
) {
  const plan: RuntimeActivityPathItem = {
    ...(event.explanation === undefined
      ? {}
      : { explanation: event.explanation }),
    key: "plan",
    kind: "plan",
    steps: event.steps.map((step) => ({ ...step })),
  };
  const index = items.findIndex((item) => item.kind === "plan");
  if (index >= 0) {
    sealLastAction(items);
    items[index] = plan;
    return;
  }
  items.push(plan);
}

function indexActivities(
  records: readonly TeamHubRuntimePresentationEventRecord[],
) {
  const activities = new Map<string, RuntimeActivityPresentation>();
  for (const item of projectRuntimeChatPresentation(records).items) {
    if (item.type !== "status") continue;
    for (const activity of item.activities ?? []) {
      activities.set(activity.activityId, activity);
    }
  }
  return activities;
}

function pushActivity(
  items: RuntimeActivityPathItem[],
  activity: RuntimeActivityPresentation,
) {
  if (activity.imageNotice) {
    items.push({
      key: activity.activityId,
      kind: "image_notice",
      message: activity.imageNotice,
    });
    return;
  }
  const entries = activity.entries ?? [];
  const active = activity.outcome === undefined;
  if (
    activity.kind === "response" &&
    (!livePhasePriority(activity) || active || activity.outcome === "succeeded")
  )
    return;
  // The Computer names a TeamHub command by what it does, so a Task step can
  // arrive as any kind; its `teamhub task` command line is what marks it.
  const input = inputBlock(entries);
  const task = parseTaskCommand(commandText(input));
  if (task) {
    const taskId =
      task.taskId ??
      (task.operation === "create"
        ? createdTaskId(outputText(entries, input))
        : undefined);
    items.push({
      active,
      command: task,
      ...(activity.outcome === undefined ? {} : { outcome: activity.outcome }),
      key: activity.activityId,
      kind: "task",
      ...(taskId ? { taskId } : {}),
    });
    return;
  }
  if (activity.kind === "command") {
    items.push({
      active,
      entries,
      key: activity.activityId,
      kind: "command",
      name: commandSummary(activity),
      title: activity.title,
      ...(activity.outcome === undefined ? {} : { outcome: activity.outcome }),
    });
    return;
  }
  if (activity.kind === "interaction") {
    items.push({
      active,
      activityKind: activity.kind,
      entries,
      key: activity.activityId,
      kind: "activity",
      title: activity.title,
      ...(activity.outcome === undefined ? {} : { outcome: activity.outcome }),
    });
    return;
  }
  if (!TOOL_KINDS.has(activity.kind)) return;
  const call: RuntimeActivityPathToolCall = {
    active,
    entries,
    id: activity.activityId,
    kind: activity.kind,
    name: activity.title,
    ...(activity.outcome === undefined ? {} : { outcome: activity.outcome }),
  };
  const previous = items.at(-1);
  if (previous?.kind === "tool_calls" && !previous.endsCluster) {
    items[items.length - 1] = {
      ...previous,
      calls: [...previous.calls, call],
    };
    return;
  }
  items.push({
    calls: [call],
    kind: "tool_calls",
    key: `tools:${activity.activityId}`,
  });
}

/** An Activity's input: its first code or JSON block. */
function inputBlock(entries: readonly RuntimeActivityEntry[]) {
  return entries.find(
    (entry) =>
      entry.type === "content" &&
      (entry.block.format === "code" || entry.block.format === "json"),
  );
}

/** The command line an Activity ran, from its input block. */
function commandText(block: RuntimeActivityEntry | undefined) {
  if (block?.type !== "content") return "";
  if (block.block.format === "code") return block.block.content;
  try {
    const input = JSON.parse(block.block.content) as {
      cmd?: unknown;
      command?: unknown;
    };
    const command = input.cmd ?? input.command;
    if (typeof command === "string") return command;
    if (Array.isArray(command)) return command.join(" ");
  } catch {
    // An unreadable input is not a Task command.
  }
  return "";
}

/** What the Activity published besides its input, such as a CLI receipt. */
function outputText(
  entries: readonly RuntimeActivityEntry[],
  input: RuntimeActivityEntry | undefined,
) {
  return entries
    .map((entry) =>
      entry !== input && entry.type === "content" ? entry.block.content : "",
    )
    .join("\n");
}

function commandSummary(activity: RuntimeActivityPresentation) {
  const codeBlock = activity.entries?.find(
    (entry) =>
      entry.type === "content" &&
      (entry.block.format === "code" || entry.block.format === "json"),
  );
  if (codeBlock?.type === "content") {
    const firstLine = codeBlock.block.content.split("\n", 1)[0]?.trim();
    if (firstLine) return truncateCommand(firstLine);
  }
  return activity.detail ?? activity.title;
}

function truncateCommand(value: string) {
  return value.length > 88 ? `${value.slice(0, 85).trimEnd()}...` : value;
}

/** One flattened action call inside a consecutive tool-call cluster. */
export interface ActivityClusterStep {
  active: boolean;
  entries: readonly RuntimeActivityEntry[];
  id: string;
  kind: RuntimeActivityPresentation["kind"];
  name: string;
  outcome?: ActivityOutcome;
  tool: string;
  unconfirmed?: boolean;
}

export type RuntimeActivityDisplayBlock =
  | {
      active: boolean;
      key: string;
      kind: "thinking";
      title: string;
    }
  | {
      key: string;
      kind: "action_cluster";
      live: boolean;
      steps: readonly ActivityClusterStep[];
    }
  | Extract<
      RuntimeActivityPathItem,
      {
        kind:
          | "task"
          | "plan"
          | "reply"
          | "outcome"
          | "status_notice"
          | "phase"
          | "image_notice";
      }
    >;

/** Groups actions between narrative beats, keeping running siblings in one frontier. */
export function buildActivityDisplayBlocks(
  items: readonly RuntimeActivityPathItem[],
  options: { isRunActive: boolean; includeIntermediate?: boolean },
): RuntimeActivityDisplayBlock[] {
  const { isRunActive, includeIntermediate = false } = options;
  const lastReplyKey = [...items]
    .reverse()
    .find((item) => item.kind === "reply")?.key;

  const blocks: RuntimeActivityDisplayBlock[] = [];

  let group: ActivityClusterStep[] = [];

  function flushCluster(trailing = false) {
    if (!group.length) return;
    const groupKey = `cluster:${group[0]!.id}`;
    const steps = includeIntermediate
      ? group
      : group.filter(
          (step, index) =>
            step.kind !== "tool" ||
            !step.id.startsWith("phase-") ||
            step.outcome !== "succeeded" ||
            (isRunActive && trailing && index === group.length - 1),
        );
    group = [];
    const live =
      isRunActive &&
      (steps.some((step) => step.active) ||
        (trailing &&
          steps.every(
            (step) =>
              !isAbnormalActivityOutcome(step.outcome) && !step.unconfirmed,
          )));
    let siblings: ActivityClusterStep[] = [];
    function appendSiblings() {
      if (!siblings.length) return;
      const segment = siblings;
      siblings = [];
      const hasAbnormal = segment.some((step) =>
        isAbnormalActivityOutcome(step.outcome),
      );
      const hasExecutionProgress = segment.some(
        (step) =>
          !step.id.startsWith("phase-") &&
          (step.active || step.outcome === "succeeded"),
      );
      if (!hasAbnormal || hasExecutionProgress) {
        blocks.push({
          key: live ? groupKey : `cluster:${segment[0]!.id}`,
          kind: "action_cluster",
          live,
          steps: segment,
        });
        return;
      }
      // Without forward execution progress in this sub-segment, keep each
      // abnormal step visible individually rather than collapsing failures.
      let pending: ActivityClusterStep[] = [];
      const flushPending = () => {
        if (!pending.length) return;
        blocks.push({
          key: `cluster:${pending[0]!.id}`,
          kind: "action_cluster",
          live: isRunActive && pending.some((step) => step.active),
          steps: pending,
        });
        pending = [];
      };
      for (const step of segment) {
        if (isAbnormalActivityOutcome(step.outcome)) {
          flushPending();
          blocks.push({
            key: `outcome-step:${step.id}`,
            kind: "action_cluster",
            live: false,
            steps: [step],
          });
        } else {
          pending.push(step);
        }
      }
      flushPending();
    }
    for (const step of steps) {
      const deferTeamHubFailure =
        step.outcome === "failed" && isTeamHubActivityEntries(step.entries);
      if (isAbnormalActivityOutcome(step.outcome) && !deferTeamHubFailure) {
        if (!live) appendSiblings();
        blocks.push({
          key: `outcome-step:${step.id}`,
          kind: "action_cluster",
          live: false,
          steps: [step],
        });
      } else {
        siblings.push(step);
      }
    }
    appendSiblings();
  }

  function appendStep(step: ActivityClusterStep) {
    if (
      step.kind === "message" &&
      !isAbnormalActivityOutcome(step.outcome) &&
      !step.unconfirmed
    ) {
      flushCluster();
      if (includeIntermediate) {
        group.push(step);
        flushCluster();
      }
      return;
    }
    group.push(step);
  }

  for (const item of items) {
    if (item.kind === "command" || item.kind === "activity") {
      appendStep({
        active: item.active,
        entries: item.entries,
        id: item.key,
        kind: item.kind === "command" ? "command" : item.activityKind,
        name: item.kind === "command" ? item.name : item.title,
        tool: item.title,
        ...(item.outcome === undefined ? {} : { outcome: item.outcome }),
        ...(item.unconfirmed ? { unconfirmed: true } : {}),
      });
    } else if (item.kind === "tool_calls") {
      for (const call of item.calls) {
        appendStep({ ...call, tool: call.name });
      }
    } else {
      flushCluster();
      if (
        item.kind !== "reply" ||
        includeIntermediate ||
        item.key === lastReplyKey
      ) {
        blocks.push(item);
      }
      continue;
    }
    if (item.endsCluster) flushCluster();
  }
  flushCluster(true);
  return blocks;
}
