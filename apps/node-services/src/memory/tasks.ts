import path from "node:path";
import type { GenerateMeetingSummary } from "../meeting-summary.js";
import { loadAnotherMeSubjects } from "./collector.js";
import {
  concurrencyLimit,
  createSubjectLane,
  type SubjectLane,
} from "./concurrency.js";
import { runDailyCli } from "./daily-cli.js";
import { localDate } from "./date.js";
import {
  describeSubjectFailure,
  recordSubjectFailure,
  recordWikiRefresh,
  type MemorySubjectFailure,
} from "./run-telemetry.js";
import type { MemoryScheduledTask } from "./scheduler.js";
import {
  followMeetingInTrackingItems,
  runWikiSessionSources,
  runWeeklyCli,
  type StagedMeeting,
} from "./sync-runners.js";
import {
  filesystemMemoryTaskState,
  type MemoryTaskState,
} from "./task-state.js";
import { runWikiSyncCli, type WikiSyncResult } from "./wiki-sync-cli.js";

// TeamHub admits one refresh per owner. Only the owner's next recording
// may poll for admission. Summary staging and Tracking Items stay independent.
const recordingWikiLane = createSubjectLane();

const taskSteps = {
  daily: runDailyCli,
  wiki: runWikiSessionSources,
  weekly: runWeeklyCli,
  wikiSync: runWikiSyncCli,
};

export interface MemoryTaskRuntime {
  listSubjects?: () => Promise<string[]>;
  generateMeetingSummary?: GenerateMeetingSummary;
  onMeetingReady?: (subject: string, captureId: string) => void;
  /** Indexes a subject's Session Raw before its Wiki refresh; the Wiki reads
   * Sessions from the index. */
  indexSessionRaw?: (agentId: string) => Promise<unknown>;
  indexPeriodReports?: (
    memorySubjectKey: string,
    kind: "daily" | "weekly",
  ) => Promise<void>;
  /** The task is a rebuild step; see WikiSyncRuntime.subjectResult. */
  rebuild?: boolean;
  /** The scheduled midnight slot, including delayed or recovered attempts. */
  nightly?: boolean;
  /** Serializes each fanned-out subject with that subject's other work. */
  subjectLane?: SubjectLane;
}

export async function runMemoryTask(
  memoryRoot: string,
  input: MemoryScheduledTask,
  steps: typeof taskSteps = taskSteps,
  taskState: MemoryTaskState = filesystemMemoryTaskState,
  runtime: MemoryTaskRuntime = {},
): Promise<void> {
  if (!input.memorySubjectKey) {
    const allSubjectKeys = await (
      runtime.listSubjects ?? listMemorySubjectKeys
    )();
    if (allSubjectKeys.length === 0) {
      throw new Error(
        "No AnotherMe memory subjects matched the supplied options",
      );
    }
    const held =
      "heldMemorySubjectKeys" in input ? input.heldMemorySubjectKeys : [];
    const subjectKeys = allSubjectKeys.filter((key) => !held?.includes(key));
    if (subjectKeys.length === 0) return;
    const lane: SubjectLane = runtime.subjectLane ?? ((_, work) => work());
    // A slot is taken inside the lane, so a subject waiting behind its own
    // earlier work does not hold one of the `concurrency` slots.
    const limit = concurrencyLimit(input.concurrency);
    const runOne = (memorySubjectKey: string) =>
      lane(memorySubjectKey, () =>
        limit(() =>
          runMemoryTask(
            memoryRoot,
            scopedTask(input, memorySubjectKey),
            steps,
            taskState,
            runtime,
          ),
        ),
      );
    // A deployment has one account and so normally one subject.
    if (subjectKeys.length === 1) {
      await runOne(subjectKeys[0]!);
      return;
    }
    await runIsolatedSubjects(subjectKeys, runOne);
    return;
  }

  const rootArgs = ["--memory-root", memoryRoot];
  const scopeArgs = ["--memory-subject-key", input.memorySubjectKey];
  switch (input.task) {
    case "wiki": {
      // The marker survives a crash between staging Session sources and
      // publishing them to the Wiki.
      const wikiPending =
        input.resumeDownstream ||
        (await taskState.hasWikiPending(
          memoryRoot,
          input.date,
          input.memorySubjectKey,
        ));
      const args = [
        "run",
        "--date",
        input.date,
        "--concurrency",
        String(input.concurrency),
        ...rootArgs,
        ...scopeArgs,
        ...(input.roomId ? ["--room-id", input.roomId] : []),
        ...(input.recordingId ? ["--recording-id", input.recordingId] : []),
      ];
      const subject = input.memorySubjectKey;
      // The trigger retains its durable claim until both follow-ups settle.
      // Only local writes need the subject lane. Never hold it while waiting
      // for an older publication, indexing, or reconciling personal items.
      const serialized = <T>(work: () => Promise<T>) =>
        input.recordingId && runtime.subjectLane
          ? runtime.subjectLane(subject, work)
          : work();
      const meetings: StagedMeeting[] = [];
      const result = await serialized(async () => {
        const staged = await steps.wiki(
          args,
          runtime.generateMeetingSummary,
          input.recordingId ? (meeting) => meetings.push(meeting) : undefined,
        );
        if (staged.updatedSessionCount > 0)
          await taskState.markWikiPending(memoryRoot, input.date, subject);
        return staged;
      });
      if (
        input.recordingId &&
        runtime.generateMeetingSummary &&
        result.updatedSessionCount > 0
      )
        runtime.onMeetingReady?.(subject, input.recordingId);
      if (input.recordingId && input.stageOnly) return;
      if (runtime.nightly || wikiPending || result.updatedSessionCount > 0) {
        // Raw is staged and indexed on every run; only a meeting and the run
        // that closes a day ask for a Wiki refresh. The Wiki reads Sessions
        // from the index, so the sync indexes before it asks. No refresh is
        // awaited: the Daily reads the raw conversations, not the Wiki.
        const closesDay =
          runtime.nightly || (runtime.rebuild && input.date < localDate());
        const sync = () =>
          runWikiSyncStep(steps, runtime, [
            "--date",
            input.date,
            ...rootArgs,
            ...scopeArgs,
            ...(input.recordingId
              ? ["--capture-id", input.recordingId]
              : closesDay
                ? []
                : ["--index-only"]),
          ]);
        const settled = await Promise.allSettled([
          input.recordingId
            ? recordingWikiLane(path.join(memoryRoot, subject), sync)
            : sync(),
          ...meetings.map((meeting) =>
            followMeetingInTrackingItems(memoryRoot, input.date, meeting),
          ),
        ]);
        for (const outcome of settled)
          if (outcome.status === "rejected") throw outcome.reason;
        await serialized(async () => {
          // A Session that arrives for a closed date brings that date's Daily
          // up to date. Calendar hourly work does not re-run Daily here.
          if (
            input.date < localDate() &&
            (input.roomId || input.recordingId || input.resumeDownstream)
          ) {
            const daily = await steps.daily([
              "run",
              "--date",
              input.date,
              ...rootArgs,
              ...scopeArgs,
            ]);
            if (daily.processedSubjectCount > 0) {
              await runtime.indexPeriodReports?.(subject, "daily");
            }
          }
          await taskState.clearWikiPending(memoryRoot, input.date, subject);
        });
      }
      return;
    }
    case "daily": {
      const args = ["run", "--date", input.date, ...rootArgs, ...scopeArgs];
      const result = await steps.daily(args);
      if (result.processedSubjectCount === 0) return;
      await runtime.indexPeriodReports?.(input.memorySubjectKey, "daily");
      return;
    }
    case "weekly": {
      const result = await steps.weekly([
        "run",
        "--week-start",
        input.weekStart,
        "--concurrency",
        String(input.concurrency),
        ...rootArgs,
        ...scopeArgs,
      ]);
      if (result.processedSubjectCount === 0) return;
      await runtime.indexPeriodReports?.(input.memorySubjectKey, "weekly");
      return;
    }
    default:
      // Rebuild init/index steps are dispatched by the service, not here.
      throw new Error(`Unsupported Memory task: ${input.task}`);
  }
}

async function runWikiSyncStep(
  steps: typeof taskSteps,
  runtime: MemoryTaskRuntime,
  args: string[],
): Promise<void> {
  const results: WikiSyncResult[] =
    steps !== taskSteps
      ? await steps.wikiSync(args)
      : await runWikiSyncCli(args, {
          indexSessionRaw: runtime.indexSessionRaw,
          subjectResult: runtime.rebuild,
        });
  for (const result of results) {
    recordWikiRefresh({
      ...(result.refresh_id ? { id: result.refresh_id } : {}),
      memory_subject_key: result.memory_subject_key,
      status: result.refresh_status,
    });
  }
}

async function listMemorySubjectKeys(): Promise<string[]> {
  return (await loadAnotherMeSubjects()).map(
    (subject) => subject.memorySubjectKey,
  );
}

function scopedTask(
  input: MemoryScheduledTask,
  memorySubjectKey: string,
): MemoryScheduledTask {
  return { ...input, memorySubjectKey };
}

/** Each subject runs on its own lane, at most `concurrency` at once; one
 * failure does not stop the others. */
async function runIsolatedSubjects(
  subjectKeys: string[],
  runOne: (memorySubjectKey: string) => Promise<void>,
): Promise<void> {
  const failures: MemorySubjectFailure[] = [];
  await Promise.all(
    subjectKeys.map(async (memorySubjectKey) => {
      try {
        await runOne(memorySubjectKey);
      } catch (error) {
        const failure = describeSubjectFailure(memorySubjectKey, error);
        failures.push(failure);
        recordSubjectFailure(failure);
      }
    }),
  );
  if (failures.length > 0) {
    throw new Error(
      `${failures.length === subjectKeys.length ? "All" : "Some"} ${failures.length} AnotherMe refreshes failed: ${failures
        .map(
          ({ memory_subject_key, error }) => `${memory_subject_key}: ${error}`,
        )
        .join("; ")}`,
    );
  }
}
