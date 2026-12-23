import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ModelRunBudget } from "../runtime-model-call.js";
import type {
  LlmWikiBackend,
  LlmWikiGenerateRequest,
  LlmWikiGenerateResult,
  WikiInput,
} from "./backend.js";
import { ActorAssetError } from "./actor-wiki/actor-asset-client.js";
import { wikiLogger, writeWikiLog } from "./log.js";
import { isWikiQualityWarning } from "./wiki-candidate-recovery.js";
import { WikiCandidateValidationError } from "./wiki-candidate-validation.js";

// Runs allowed after a rejected first run. Bisecting down to one rejected
// source costs about 2*log2(n) runs; initial backfills may span many sources,
// while incremental updates cap retry amplification tightly.
const MAX_INITIALIZE_RETRY_RUNS = 32;
const MAX_UPDATE_RETRY_RUNS = 12;
// Consecutive single-source skips indicate a systemic failure rather than an
// isolated bad source; abort early and defer the remaining sources.
const MAX_CONSECUTIVE_SKIPS = 3;
/** Model running time one refresh may spend before no further task, step or
 * bisection run starts; waiting for a place does not count. What is left is
 * reported deferred: it stays pending without spending a try. */
export const WIKI_GENERATION_BUDGET_MS = 150 * 60_000;
/** TeamHub waits four hours for the whole request, waiting included, and
 * drops every accepted run past it. Past this no further step starts, so the
 * steps already running can finish and the accepted runs publish in time. */
const WIKI_GENERATION_WALL_CLOCK_MS = 210 * 60_000;

interface Source {
  input: WikiInput;
  modified: boolean;
  date: string;
}

/** Only errors whose fatal issues are all page-scoped (allowing page-less
 * quality warnings like `no_content_changes`) can be isolated by bisecting
 * individual sources; fatal page-less global failures cannot. */
function isBisectableValidationError(
  error: WikiCandidateValidationError,
): boolean {
  return (
    error.issues.some((issue) => issue.page !== undefined) &&
    error.issues.every(
      (issue) => issue.page !== undefined || isWikiQualityWarning(issue),
    )
  );
}

/** Splits healthy sources from blamed routed Session sources when every
 * page-scoped issue names a routed Session target in the batch, isolating bad
 * meetings in O(1) runs instead of halving. Entity or unknown pages fall back
 * to standard halving; `bisect` also falls back to halving if a targeted
 * split's healthy retry still fails before any sub-batch succeeds. */
function partitionBlamedSessionSources(
  batch: readonly Source[],
  error: WikiCandidateValidationError,
): { healthy: Source[]; blamed: Source[] } | undefined {
  if (!isBisectableValidationError(error)) return undefined;
  const pageIssues = error.issues.filter((issue) => issue.page !== undefined);
  if (pageIssues.length === 0) return undefined;
  const batchSessionTargets = new Set(
    batch
      .map((source) => source.input.session?.targetPath)
      .filter((target): target is string => Boolean(target)),
  );
  if (pageIssues.some((issue) => !batchSessionTargets.has(issue.page!)))
    return undefined;
  const blamedTargets = new Set(pageIssues.map((issue) => issue.page!));
  const healthy: Source[] = [];
  const blamed: Source[] = [];
  for (const source of batch) {
    const targetPath = source.input.session?.targetPath;
    if (targetPath && blamedTargets.has(targetPath)) blamed.push(source);
    else healthy.push(source);
  }
  return healthy.length > 0 && blamed.length > 0
    ? { healthy, blamed }
    : undefined;
}

/**
 * Keep one frozen generation and one publication. Every source goes to one
 * run, and the backend sizes its own model tasks to the model's context
 * window. When a candidate is rejected with bisectable page-scoped issues,
 * blamed routed Session sources are isolated directly on the first split and
 * fall back to binary halving if the healthy retry still fails, so one bad
 * source cannot hold every other frozen source of this refresh: a source still
 * rejected on its own is skipped. Fatal page-less validation errors skip
 * bisection, and consecutive single-source skips abort early as a systemic
 * failure, deferring the streak and remaining sources when earlier work
 * succeeded or throwing `WikiCandidateValidationError` when nothing was
 * accepted. Exhausting the run ceiling or spending the time budget before any
 * run succeeds or any source is skipped also fails closed (with
 * `WIKI_OPERATION_RETRYABLE` on pure budget exhaustion) rather than
 * republishing an unchanged base. Removals are applied once, by the first
 * accepted run. Original bytes remain files, never summaries or synthetic
 * replacement facts.
 */
export async function generateWikiCandidate(
  runtime: LlmWikiBackend,
  input: LlmWikiGenerateRequest,
): Promise<Pick<LlmWikiGenerateResult, "unsettled" | "deferred">> {
  const request = {
    ...input,
    budget:
      input.budget ??
      new ModelRunBudget(WIKI_GENERATION_BUDGET_MS, {
        wallClockMs: WIKI_GENERATION_WALL_CLOCK_MS,
      }),
  };
  let rejected: WikiCandidateValidationError;
  try {
    const { unsettled, deferred } = await runtime.generate(request);
    return { unsettled, deferred };
  } catch (error) {
    if (!(error instanceof WikiCandidateValidationError)) throw error;
    await rm(request.outputDirectory, { recursive: true, force: true });
    rejected = error;
  }
  if (!isBisectableValidationError(rejected)) {
    writeWikiLog(
      "wiki_bisection_aborted",
      {
        mode: request.mode,
        reason: "non_bisectable",
        completed_sources: 0,
        retry_runs: 0,
        codes: [...new Set(rejected.issues.map((issue) => issue.code))],
      },
      "ERROR",
    );
    throw rejected;
  }
  const modified = new Set(request.changes.modified);
  // Establish document/entity context first, then replay dated Sessions
  // chronologically. IDs, bytes and source provenance never change.
  const sources: Source[] = [
    ...request.changes.added,
    ...request.changes.modified,
  ]
    .map((input) => ({
      input,
      modified: modified.has(input),
      date: input.session?.date ?? "",
    }))
    .sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        a.input.contentPath.localeCompare(b.input.contentPath),
    );
  await mkdir(dirname(request.outputDirectory), { recursive: true });
  const scratch = await mkdtemp(
    join(dirname(request.outputDirectory), ".bisect-"),
  );
  const maxRetryRuns =
    request.mode === "update"
      ? MAX_UPDATE_RETRY_RUNS
      : MAX_INITIALIZE_RETRY_RUNS;
  let previous = request.existingOutputDirectory;
  let completed = 0;
  let removedApplied = false;
  let attempt = 0;
  let consecutiveSkips = 0;
  let consecutiveTargetedSplits = 0;
  const skippedStreak: Source[] = [];
  let abortedReason: "systemic_failure" | "non_bisectable" | undefined;
  let lastSkip: WikiCandidateValidationError | undefined;
  const unsettled = new Set<string>();
  const deferred = new Set<string>();
  const deferBatch = (
    batch: Source[],
    reason: "systemic_failure" | "non_bisectable" | "retry_runs" | "budget",
    codes?: readonly string[],
  ) => {
    // Not a failure of these sources: they spend none of their tries.
    for (const source of batch) deferred.add(source.input.assetKey);
    writeWikiLog(
      "wiki_sources_deferred",
      {
        mode: request.mode,
        asset_keys: batch.map((source) => source.input.assetKey),
        reason,
        retry_runs: attempt,
        ...(codes?.length ? { codes } : {}),
      },
      "ERROR",
    );
  };
  // A single source with deterministic invalid output would fail again; keep
  // the other sources and continue without its rejected pages. Its frozen
  // version still settles, so a later refresh is not held by it. When
  // consecutive skips trip the systemic breaker, move the streak into deferred
  // so healthy sources caught in a systemic outage are not settled unwritten.
  const skip = (batch: Source[], error: WikiCandidateValidationError) => {
    lastSkip = error;
    const codes = [...new Set(error.issues.map((issue) => issue.code))];
    writeWikiLog(
      "wiki_sources_skipped",
      {
        mode: request.mode,
        asset_keys: batch.map((source) => source.input.assetKey),
        codes,
      },
      "ERROR",
    );
    skippedStreak.push(...batch);
    consecutiveSkips += 1;
    if (consecutiveSkips >= MAX_CONSECUTIVE_SKIPS && !abortedReason) {
      abortedReason = "systemic_failure";
      writeWikiLog(
        "wiki_bisection_aborted",
        {
          mode: request.mode,
          reason: "systemic_failure",
          consecutive_skips: consecutiveSkips,
          completed_sources: completed,
          retry_runs: attempt,
          codes,
        },
        "ERROR",
      );
      deferBatch(skippedStreak.splice(0), "systemic_failure", codes);
    }
  };
  const run = async (batch: Source[]): Promise<void> => {
    request.signal?.throwIfAborted();
    // Past an abort trigger, run ceiling, or time budget, bisection stops: the
    // sources not yet run stay pending for a later refresh, and the accepted
    // runs still publish.
    if (
      abortedReason !== undefined ||
      attempt >= maxRetryRuns ||
      request.budget.spent
    ) {
      deferBatch(
        batch,
        abortedReason ?? (attempt >= maxRetryRuns ? "retry_runs" : "budget"),
      );
      return;
    }
    const stage = join(scratch, String(++attempt));
    const inputs = join(stage, "inputs");
    await mkdir(inputs, { recursive: true });
    for (const source of batch) {
      const target = join(inputs, source.input.contentPath);
      await mkdir(dirname(target), { recursive: true });
      await cp(join(request.inputsDirectory, source.input.contentPath), target);
    }
    const output = join(stage, "wiki");
    try {
      const result = await runtime.generate({
        ...request,
        mode: completed === 0 ? request.mode : "update",
        changes: {
          added: batch.filter((s) => !s.modified).map((s) => s.input),
          modified: batch.filter((s) => s.modified).map((s) => s.input),
          removed: removedApplied ? [] : request.changes.removed,
        },
        inputsDirectory: inputs,
        existingOutputDirectory: previous,
        outputDirectory: output,
      });
      for (const key of result.unsettled) unsettled.add(key);
      for (const key of result.deferred) deferred.add(key);
    } catch (error) {
      if (!(error instanceof WikiCandidateValidationError)) throw error;
      if (!isBisectableValidationError(error)) {
        const codes = [...new Set(error.issues.map((issue) => issue.code))];
        abortedReason = "non_bisectable";
        lastSkip = error;
        writeWikiLog(
          "wiki_bisection_aborted",
          {
            mode: request.mode,
            reason: "non_bisectable",
            completed_sources: completed,
            retry_runs: attempt,
            codes,
          },
          "ERROR",
        );
        deferBatch(batch, "non_bisectable", codes);
        return;
      }
      if (batch.length > 1) {
        // A smaller run often succeeds where a larger one did not, for
        // example a missing target page; never carry rejected pages into the
        // baseline. Isolate blamed Session sources when possible, otherwise
        // bisect so one rejected source costs log2(n) runs, not n.
        await bisect(batch, error);
        return;
      }
      skip(batch, error);
      return;
    }
    consecutiveSkips = 0;
    consecutiveTargetedSplits = 0;
    skippedStreak.length = 0;
    previous = output;
    removedApplied = true;
    completed += batch.length;
    wikiLogger().log("info", "wiki_generation.half_completed", {
      completed_sources: completed,
      total_sources: sources.length,
    });
  };
  const bisect = async (
    batch: Source[],
    error: WikiCandidateValidationError,
  ) => {
    // Allow at most one targeted split before an accepted run resets the
    // counter; if the healthy retry still fails, fall back to binary halving
    // so rolling blame or batch-size failures shrink exponentially.
    const targeted =
      consecutiveTargetedSplits === 0
        ? partitionBlamedSessionSources(batch, error)
        : undefined;
    if (targeted) {
      consecutiveTargetedSplits += 1;
      await run(targeted.healthy);
      await run(targeted.blamed);
      return;
    }
    const half = Math.ceil(batch.length / 2);
    await run(batch.slice(0, half));
    await run(batch.slice(half));
  };
  try {
    // Repeating the rejected run would fail again; isolate blamed Session
    // sources directly or start from its halves.
    if (sources.length > 1) await bisect(sources, rejected);
    else if (sources.length === 1) skip(sources, rejected);
    // Without an accepted run there is no Wiki to initialize from, pending
    // removals were never applied, and an aborted, exhausted, or purely
    // budget-starved bisection cannot publish an unchanged base; an update
    // with only isolated skipped sources republishes its base.
    if (
      completed === 0 &&
      (abortedReason !== undefined ||
        attempt >= maxRetryRuns ||
        (request.budget.spent && !lastSkip) ||
        request.mode === "initialize" ||
        request.changes.removed.length > 0)
    ) {
      if (lastSkip) throw lastSkip;
      if (attempt >= maxRetryRuns) throw rejected;
      throw new ActorAssetError(
        "WIKI_OPERATION_RETRYABLE",
        "Wiki generation ran out of its budget before any run was accepted",
      );
    }
    // Expose a complete candidate only after every frozen source settled or
    // was left pending.
    await cp(previous, request.outputDirectory, { recursive: true });
    return {
      unsettled: [...unsettled],
      deferred: [...deferred].filter((key) => !unsettled.has(key)),
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
