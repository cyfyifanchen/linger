import type { TeamHubRuntimePresentationEventRecord } from "@/features/teamhub/teamhub-types";

type RuntimeEvent = TeamHubRuntimePresentationEventRecord["event"];

export function runtimeStoppedEvent(
  records: readonly TeamHubRuntimePresentationEventRecord[] | undefined,
) {
  if (!records) return undefined;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const event = records[i]?.event;
    if (event?.type === "status.changed" && event.status === "stopped")
      return event;
  }
  return undefined;
}

export type RuntimeExecutionFailure = NonNullable<
  Extract<RuntimeEvent, { status: "stopped" }>["failure"]
>;

export type RuntimeActivityProgress = NonNullable<
  Extract<RuntimeEvent, { type: "activity.started" }>["progress"]
>;

export type ImageNotice = "imageOmitted" | "imageRequestFailed";

function imageNoticeFor(
  event: Extract<RuntimeEvent, { type: "activity.started" }>,
): ImageNotice | undefined {
  if (event.kind !== "image") return;
  for (const block of event.content ?? []) {
    if (block.format !== "json") continue;
    try {
      const fields: unknown = JSON.parse(block.content);
      if (
        typeof fields !== "object" ||
        !fields ||
        !("code" in fields) ||
        fields.code !== "image_input_omitted" ||
        !("reason" in fields)
      )
        continue;
      if (fields.reason === "text_only") return "imageOmitted";
      if (fields.reason === "image_request_failed") return "imageRequestFailed";
    } catch {
      // Other image activities may include incomplete tool output.
    }
  }
}

export interface RuntimeActivityPresentation {
  imageNotice?: ImageNotice;
  activityId: string;
  detail?: string;
  entries?: readonly RuntimeActivityEntry[];
  kind: Extract<RuntimeEvent, { type: "activity.started" }>["kind"];
  outcome?: Extract<RuntimeEvent, { type: "activity.finished" }>["outcome"];
  progress?: RuntimeActivityProgress;
  title: string;
}

/** Blocking input, review and recovery take precedence over provider phases. */
export function livePhasePriority(activity: RuntimeActivityPresentation) {
  switch (activity.kind) {
    case "interaction":
      return 4;
    case "review":
      return 3;
    case "recovery":
      return 2;
    case "response":
      return activity.title === "responding" ||
        activity.title === "awaiting_model" ||
        activity.title === "prefilling_context"
        ? 1
        : 0;
    default:
      return 0;
  }
}

/** Machine phases that the Sidebar renders as a compact clock notice. */
export function isRuntimePhaseNotice(activity: RuntimeActivityPresentation) {
  return (
    (activity.kind === "response" && livePhasePriority(activity) > 0) ||
    (activity.kind === "review" &&
      (activity.title === "permission_review" ||
        activity.title === "stop_review")) ||
    (activity.kind === "recovery" &&
      (activity.title === "model_retry" ||
        activity.title === "context_compaction"))
  );
}

export type RuntimeActivityContentBlock = NonNullable<
  Extract<RuntimeEvent, { type: "activity.started" }>["content"]
>[number];

export type RuntimeActivityEntry =
  | { block: RuntimeActivityContentBlock; type: "content" }
  | { detail: string; type: "progress" };

export interface RuntimePlanPresentation {
  explanation?: string;
  steps: Extract<RuntimeEvent, { type: "plan.updated" }>["steps"];
}

/**
 * What the Room status line names, in the order it happened: thinking, with
 * its title when there is one, and each Activity that started.
 */
export type RuntimeStatusMark =
  | { key: string; title?: string; type: "thinking" }
  | { activityId: string; type: "activity" };

export interface RuntimeOutputPresentation {
  kind: Extract<
    RuntimeEvent,
    { type: "presentation.output_created" }
  >["output_kind"];
  outputId: string;
}

export type RuntimeStatusStage = "loading_local_model" | "yielded";

export type RuntimeChatPresentationItem =
  | {
      activities?: readonly RuntimeActivityPresentation[];
      key: string;
      marks?: readonly RuntimeStatusMark[];
      outputs?: readonly RuntimeOutputPresentation[];
      plan?: RuntimePlanPresentation;
      queueAhead?: number;
      segmentId: string;
      stage?: RuntimeStatusStage;
      status: "queued" | "working" | "thinking" | "waiting_background";
      terminalOutcome?: "canceled" | "completed" | "failed";
      failure?: RuntimeExecutionFailure;
      unconfirmedInputIds?: readonly string[];
      title?: string;
      type: "status";
    }
  | {
      key: string;
      messageId: string;
      segmentId: string;
      type: "message";
    };

export interface RuntimeChatPresentation {
  currentQueueAhead?: number;
  currentStage?: RuntimeStatusStage;
  currentStatus?: "queued" | "working" | "thinking" | "waiting_background";
  currentTitle?: string;
  items: readonly RuntimeChatPresentationItem[];
}

type MutableActivity = RuntimeActivityPresentation & {
  readonly activityEntries: RuntimeActivityEntry[];
  readonly startOrdinal: bigint;
};

interface MutableSegment {
  activityIds: Set<string>;
  marks: RuntimeStatusMark[];
  messageId?: string;
  outputs: RuntimeOutputPresentation[];
  plan?: RuntimePlanPresentation;
  queueAhead?: number;
  segmentId: string;
  stage?: RuntimeStatusStage;
  status?: "queued" | "working" | "thinking" | "waiting_background";
  terminalOutcome?: "canceled" | "completed" | "failed";
  failure?: RuntimeExecutionFailure;
  unconfirmedInputIds?: readonly string[];
  title?: string;
}

export function projectRuntimeChatPresentation(
  records: readonly TeamHubRuntimePresentationEventRecord[],
): RuntimeChatPresentation {
  const placedMessageIds = new Set<string>();
  const items: RuntimeChatPresentationItem[] = [];
  const activities = new Map<string, MutableActivity>();
  let currentPlan: RuntimePlanPresentation | undefined;
  let currentQueueAhead: number | undefined;
  let currentStage: RuntimeStatusStage | undefined;
  let currentStatus:
    | "queued"
    | "working"
    | "thinking"
    | "waiting_background"
    | undefined;
  let currentTitle: string | undefined;
  let segment: MutableSegment | undefined;

  const flushSegment = () => {
    if (!segment) return;
    const segmentActivities = [...segment.activityIds]
      .map((activityId) => activities.get(activityId))
      .filter((activity): activity is MutableActivity => Boolean(activity))
      .sort((left, right) =>
        left.startOrdinal < right.startOrdinal
          ? -1
          : left.startOrdinal > right.startOrdinal
            ? 1
            : 0,
      )
      .map((activity) => ({
        activityId: activity.activityId,
        ...(activity.imageNotice ? { imageNotice: activity.imageNotice } : {}),
        ...(activity.imageNotice || activity.activityEntries.length === 0
          ? {}
          : {
              entries: activity.activityEntries.map((entry) =>
                entry.type === "content"
                  ? { block: { ...entry.block }, type: entry.type }
                  : { ...entry },
              ),
            }),
        ...(activity.detail === undefined ? {} : { detail: activity.detail }),
        kind: activity.kind,
        ...(activity.outcome === undefined
          ? {}
          : { outcome: activity.outcome }),
        ...(activity.progress === undefined
          ? {}
          : { progress: { ...activity.progress } }),
        title: activity.title,
      }));
    items.push({
      key: segment.segmentId,
      segmentId: segment.segmentId,
      ...(segment.queueAhead === undefined
        ? {}
        : { queueAhead: segment.queueAhead }),
      ...(segment.stage === undefined ? {} : { stage: segment.stage }),
      status: segment.status ?? "working",
      ...(segment.title === undefined ? {} : { title: segment.title }),
      ...(segment.failure ? { failure: segment.failure } : {}),
      ...(segment.unconfirmedInputIds?.length
        ? { unconfirmedInputIds: segment.unconfirmedInputIds }
        : {}),
      ...(segment.terminalOutcome === undefined
        ? {}
        : { terminalOutcome: segment.terminalOutcome }),
      ...(segmentActivities.length === 0
        ? {}
        : { activities: segmentActivities }),
      ...(segment.marks.length === 0
        ? {}
        : { marks: segment.marks.map((mark) => ({ ...mark })) }),
      ...(segment.outputs.length === 0
        ? {}
        : { outputs: segment.outputs.map((output) => ({ ...output })) }),
      ...(segment.plan === undefined ? {} : { plan: segment.plan }),
      type: "status",
    });
    if (segment.messageId && !placedMessageIds.has(segment.messageId)) {
      placedMessageIds.add(segment.messageId);
      items.push({
        key: `output:${segment.segmentId}:${segment.messageId}`,
        messageId: segment.messageId,
        segmentId: segment.segmentId,
        type: "message",
      });
    }
    segment = undefined;
  };

  const selectSegment = (record: TeamHubRuntimePresentationEventRecord) => {
    if (segment?.segmentId === record.segment_id) return segment;
    flushSegment();
    segment = {
      activityIds: new Set(
        [...activities.values()]
          .filter((activity) => activity.outcome === undefined)
          .map((activity) => activity.activityId),
      ),
      ...(currentPlan === undefined ? {} : { plan: currentPlan }),
      marks: [],
      outputs: [],
      segmentId: record.segment_id,
      ...(currentQueueAhead === undefined
        ? {}
        : { queueAhead: currentQueueAhead }),
      ...(currentStage === undefined ? {} : { stage: currentStage }),
      ...(currentStatus === undefined ? {} : { status: currentStatus }),
      ...(currentTitle === undefined ? {} : { title: currentTitle }),
    };
    return segment;
  };

  for (const record of records) {
    const event = record.event;
    const selected = selectSegment(record);
    if (event.type === "status.changed") {
      if (event.status === "stopped") {
        selected.status ??= currentStatus ?? "working";
        selected.title ??= currentTitle;
        selected.stage = undefined;
        selected.queueAhead = undefined;
        selected.terminalOutcome = event.outcome;
        selected.unconfirmedInputIds = event.unconfirmed_input_ids;
        selected.failure =
          event.outcome === "failed" ? event.failure : undefined;
        currentStage = undefined;
        currentQueueAhead = undefined;
        currentStatus = undefined;
        currentTitle = undefined;
      } else {
        currentStatus = event.status;
        currentQueueAhead =
          event.status === "queued" ? event.queue_ahead : undefined;
        currentStage = event.status === "queued" ? event.stage : undefined;
        const continuedThought =
          selected.status === "thinking" &&
          selected.marks.at(-1)?.type === "thinking";
        currentTitle =
          event.status === "thinking"
            ? event.title?.trim() ||
              (continuedThought ? currentTitle : undefined)
            : event.status === "queued"
              ? event.title
              : undefined;
        selected.status = currentStatus;
        selected.stage = currentStage;
        selected.queueAhead = currentQueueAhead;
        selected.title = currentTitle;
        if (event.status === "thinking") {
          selected.marks.push({
            key: `thinking:${record.event_ordinal}`,
            ...(currentTitle === undefined ? {} : { title: currentTitle }),
            type: "thinking",
          });
        }
      }
      continue;
    }
    if (
      (currentStatus === "queued" || currentStatus === "waiting_background") &&
      (event.type === "activity.started" ||
        event.type === "plan.updated" ||
        event.type === "presentation.output_created")
    ) {
      currentStatus = selected.status = "working";
      currentQueueAhead = selected.queueAhead = undefined;
      currentStage = selected.stage = undefined;
      currentTitle = selected.title = undefined;
    }
    if (event.type === "plan.updated") {
      currentPlan = {
        ...(event.explanation === undefined
          ? {}
          : { explanation: event.explanation }),
        steps: event.steps.map((step) => ({ ...step })),
      };
      selected.plan = currentPlan;
      continue;
    }
    if (event.type === "activity.started") {
      const imageNotice = imageNoticeFor(event);
      activities.set(event.activity_id, {
        imageNotice,
        activityEntries:
          event.content?.map((block) => ({
            block: { ...block },
            type: "content" as const,
          })) ?? [],
        activityId: event.activity_id,
        kind: event.kind,
        ...(event.progress === undefined
          ? {}
          : { progress: { ...event.progress } }),
        startOrdinal: BigInt(record.event_ordinal),
        title: imageNotice ? "" : event.title,
      });
      selected.activityIds.add(event.activity_id);
      selected.marks.push({ activityId: event.activity_id, type: "activity" });
      continue;
    }
    if (event.type === "activity.updated") {
      const activity = activities.get(event.activity_id);
      if (activity) {
        activity.detail = event.detail;
        if (event.progress !== undefined) {
          activity.progress = { ...event.progress };
        }
        const isTransientPrefillTick =
          activity.kind === "response" &&
          activity.title === "prefilling_context" &&
          event.progress !== undefined;
        const latestEntry = activity.activityEntries.at(-1);
        if (
          !isTransientPrefillTick &&
          (latestEntry?.type !== "progress" ||
            latestEntry.detail !== event.detail)
        ) {
          activity.activityEntries.push({
            detail: event.detail,
            type: "progress",
          });
        }
      }
      selected.activityIds.add(event.activity_id);
      continue;
    }
    if (event.type === "activity.finished") {
      const activity = activities.get(event.activity_id);
      if (activity) {
        activity.outcome = event.outcome;
        if (event.content) {
          activity.activityEntries.push(
            ...event.content.map((block) => ({
              block: { ...block },
              type: "content" as const,
            })),
          );
        }
      }
      selected.activityIds.add(event.activity_id);
      continue;
    }
    if (event.type === "presentation.output_created") {
      selected.outputs.push({
        kind: event.output_kind,
        outputId: event.output_id,
      });
      if (record.message_id) selected.messageId ??= record.message_id;
    }
  }

  flushSegment();
  return {
    ...(currentQueueAhead === undefined ? {} : { currentQueueAhead }),
    ...(currentStage === undefined ? {} : { currentStage }),
    ...(currentStatus === undefined ? {} : { currentStatus }),
    ...(currentTitle === undefined ? {} : { currentTitle }),
    items,
  };
}
