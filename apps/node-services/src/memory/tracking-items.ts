import { localDateWindow, localTimeZone } from "./date.js";
// Memory reconciles authorized raw Sessions; TeamHub owns item mutations.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createTeamHubTrackingItemClient } from "@linger/wire-contracts/teamhub-internal/client";
import type { components } from "@linger/wire-contracts/teamhub-internal/types";
import { loadAnotherMeSubjects } from "./collector.js";
import { requestMemoryStructuredOutput } from "./llm.js";
import { promptRoot } from "./paths.js";
import { writeMemoryLog } from "./run-telemetry.js";
import {
  loadPocketNote,
  pocketNoteSessionContent,
} from "./pocket-note-source.js";
import {
  SESSION_PATH_PATTERN,
  pocketNoteSessionPath,
} from "./session-source.js";
import { teamHubContentAccess } from "./teamhub-content.js";
import { teamHubFetch } from "./teamhub-transport.js";
import { sessionParts } from "./session-parts.js";

type S = components["schemas"];
export type TrackingItem = S["TrackingItem"];
export type TrackingItemCreate = S["TrackingItemCreate"];
export interface TrackingOwner {
  tenantId: string;
  ownerActorId: string;
}
export interface TrackingSession {
  path: string;
  content: string;
}
export interface TrackingItemStore {
  list(owner: TrackingOwner): Promise<TrackingItem[]>;
  apply(
    owner: TrackingOwner,
    changes: S["TrackingItemChanges"],
  ): Promise<S["TrackingItemResult"]>;
  /** Asks the Human's AnotherMe to plan Routines for these open items. */
  plan(owner: TrackingOwner, itemIds: readonly string[]): Promise<void>;
}
type Evidence = Pick<
  TrackingItem,
  "kind" | "content" | "due_at" | "due_text" | "source_ref"
>;
const fields = {
  kind: { type: "string", enum: ["todo", "question", "meeting"] },
  content: { type: "string", minLength: 1, maxLength: 200 },
  due_at: { type: ["string", "null"] },
  due_text: { type: ["string", "null"] },
  source_ref: { type: "string" },
};
const objectSchema = (properties: Record<string, object>) => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});
const arrayOf = (items: object) => ({ type: "array", maxItems: 200, items });
const TRACKING_EXTRACT_SCHEMA = objectSchema({
  create: arrayOf(objectSchema(fields)),
});
// Static schemas keep the prompt/tool prefix cacheable across pages and days;
// per-page ID and source_ref membership is enforced in validate callbacks.
const TRACKING_RECONCILE_SCHEMA = objectSchema({
  matched: arrayOf({ type: "string", minLength: 1 }),
  update: arrayOf(
    objectSchema({
      ...fields,
      source_ref: { type: "string", minLength: 1 },
      id: { type: "string", minLength: 1 },
      status: { type: "string", enum: ["open", "done"] },
    }),
  ),
});
const TRACKING_RETRACT_SCHEMA = objectSchema({
  retract: arrayOf({ type: "string", minLength: 1 }),
});
function evidence(
  value: Evidence,
  refs: Map<string, string>,
  date: string,
): S["TrackingItemFields"] {
  const source = refs.get(value.source_ref);
  if (!source) throw new Error("Unknown Tracking Item source");
  if (
    !["todo", "question", "meeting"].includes(value.kind) ||
    !value.content?.trim() ||
    [...value.content.trim()].length > 200
  )
    throw new Error(
      "Tracking Item content must be 1-200 characters with a valid kind",
    );
  if (
    value.due_text !== null &&
    (typeof value.due_text !== "string" ||
      !value.due_text.trim() ||
      // Counted in characters like content, not UTF-16 code units.
      [...value.due_text].length > 500)
  )
    throw new Error("Invalid due_text");
  let due = value.due_at;
  if (due !== null) {
    if (
      typeof due !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/u.test(due) ||
      !Number.isFinite(Date.parse(due)) ||
      // Date.parse rolls a day the month does not have into the next month.
      new Date(`${due.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) !==
        due.slice(0, 10)
    )
      throw new Error("Tracking Item due_at is not an ISO time");
    due = new Date(due).toISOString();
  }
  return {
    kind: value.kind,
    content: value.content.trim(),
    due_at: due,
    due_text: value.due_text,
    source_ref: source,
    source_date: date,
    source_timezone: localTimeZone(),
  };
}
// Sends are evidence for the Agent to look up, never evidence of an outcome.
function promptItems(items: readonly TrackingItem[]) {
  return items.map(({ notified_message_ids: _ids, ...item }) => item);
}

// Revisit on the local monthly anniversary from month three onwards.
// Clamp the day for shorter months without treating a review as progress.
function dueForReview(item: TrackingItem, day: Date): boolean {
  if (
    item.status !== "open" ||
    item.routines.length ||
    (item.due_at && Date.parse(item.due_at) > day.getTime())
  )
    return false;
  const updated = new Date(item.updated_at);
  const months =
    12 * (day.getFullYear() - updated.getFullYear()) +
    day.getMonth() -
    updated.getMonth();
  const lastDay = new Date(day.getFullYear(), day.getMonth() + 1, 0).getDate();
  return months >= 3 && day.getDate() === Math.min(updated.getDate(), lastDay);
}

export async function updateTrackingItems(
  input: {
    owner: TrackingOwner;
    humanName: string;
    date: string;
    sessions: readonly TrackingSession[];
    /** Open items to delete with their Routines, left out of the comparison. */
    retract?: readonly TrackingItem[];
    /** Nightly maintenance reviews stale open items and prunes old completions. */
    prune?: boolean;
  },
  store: TrackingItemStore,
  request: typeof requestMemoryStructuredOutput = requestMemoryStructuredOutput,
): Promise<{
  created: number;
  updated: number;
  deleted: number;
  planned: number;
}> {
  // Retained completions prevent re-creation during reconciliation.
  const retracted = new Set(input.retract?.map((item) => item.id));
  const items = new Map(
    (await store.list(input.owner))
      .filter((item) => !retracted.has(item.id))
      .map((item) => [item.id, item]),
  );
  const creates = new Map<string, TrackingItemCreate>();
  const updates = new Map<string, S["TrackingItemUpdate"]>();
  const system = await fs.readFile(
    path.join(promptRoot, "tracking", "tracking-items.md"),
    "utf8",
  );
  for (const part of sessionParts(input.sessions)) {
    const refs = new Map(part.map((s, i) => [`S${i + 1}`, s.path]));
    const context = {
      human: input.humanName,
      date: input.date,
      timezone: localTimeZone(),
      sessions: part.map((s, i) => ({
        source_ref: `S${i + 1}`,
        content: s.content,
      })),
    };
    const extracted = (await request({
      owner: input.owner,
      system,
      user: JSON.stringify({ ...context, phase: "extract" }),
      schemaName: "tracking_extract",
      schema: TRACKING_EXTRACT_SCHEMA,
      reasoningEffort: "low",
    })) as { create: Evidence[] };
    if (!Array.isArray(extracted.create) || extracted.create.length > 200)
      throw new Error("Invalid Tracking Item extraction");
    const candidates = new Map(
      extracted.create.map((v, i) => [
        `C${i + 1}`,
        evidence(v, refs, input.date),
      ]),
    );
    // Order open items before done items. When there are no candidates, done
    // items cannot change status and are skipped completely. Every returned
    // done item participates when candidates remain so recovery after delayed
    // pruning does not recreate closed items, while trailing done-only pages
    // omit raw Sessions and stop once all candidates match.
    const openItems: TrackingItem[] = [];
    const doneItems: TrackingItem[] = [];
    for (const item of items.values()) {
      if (item.status === "done") doneItems.push(item);
      else openItems.push(item);
    }
    const existing =
      candidates.size > 0 ? [...openItems, ...doneItems] : openItems;
    for (let offset = 0; offset < existing.length; offset += 100) {
      const page = existing.slice(offset, offset + 100);
      const openIds = page
        .filter((item) => item.status !== "done")
        .map((item) => item.id);
      const doneOnlyPage = openIds.length === 0;
      if (doneOnlyPage && candidates.size === 0) break;
      const sessionRefs = new Set(refs.keys());
      const openIdSet = new Set(openIds);
      const candidateIds = new Set(candidates.keys());
      const pathRefs = new Map([...refs].map(([ref, path]) => [path, ref]));
      const reconcileContext = doneOnlyPage
        ? {
            human: context.human,
            date: context.date,
            timezone: context.timezone,
          }
        : context;
      const result = (await request({
        owner: input.owner,
        system,
        user: JSON.stringify({
          ...reconcileContext,
          phase: "reconcile",
          current_items: promptItems(page),
          candidates: [...candidates].map(([candidate_id, item]) => ({
            candidate_id,
            ...item,
            source_ref: pathRefs.get(item.source_ref) ?? item.source_ref,
          })),
        }),
        schemaName: "tracking_reconcile",
        schema: TRACKING_RECONCILE_SCHEMA,
        reasoningEffort: "low",
        validate: (output) => {
          const matched = output.matched;
          const update = output.update;
          if (!Array.isArray(matched) || !Array.isArray(update))
            return "matched and update must be arrays";
          if (candidateIds.size === 0 && matched.length > 0)
            return "matched must be empty when there are no candidates";
          for (const id of matched) {
            if (typeof id !== "string" || !candidateIds.has(id))
              return `unknown matched candidate_id: ${String(id)}`;
          }
          if (update.length > 100) return "update exceeds page limit of 100";
          if (openIdSet.size === 0 && update.length > 0)
            return "update must be empty on a page with no open items";
          for (const entry of update as Array<
            Evidence & { id?: unknown; status?: unknown }
          >) {
            if (typeof entry.id !== "string" || !openIdSet.has(entry.id))
              return `unknown or closed update id: ${String(entry.id)}`;
            if (entry.status !== "open" && entry.status !== "done")
              return `invalid status for ${entry.id}: ${String(entry.status)}`;
            if (
              typeof entry.source_ref !== "string" ||
              !sessionRefs.has(entry.source_ref)
            )
              return `unknown source_ref for ${entry.id}: ${String(entry.source_ref)}`;
            try {
              evidence(entry, refs, input.date);
            } catch (error) {
              return error instanceof Error ? error.message : String(error);
            }
          }
          return undefined;
        },
      })) as {
        matched: string[];
        update: (Evidence & { id: string; status: "open" | "done" })[];
      };
      if (
        !Array.isArray(result.matched) ||
        !Array.isArray(result.update) ||
        result.update.length > 100
      )
        throw new Error("Invalid Tracking Item reconciliation");
      for (const id of new Set(result.matched)) candidates.delete(id);
      const changed = new Set<string>();
      for (const update of result.update) {
        const original = page.find((item) => item.id === update.id);
        if (!original) throw new Error("Unknown Tracking Item update");
        if (update.status !== "open" && update.status !== "done")
          throw new Error("Invalid Tracking Item status");
        // A repeated update or a done item edit is ignored: done items are
        // never reopened or modified, and one reply must not fail the night.
        if (changed.has(update.id) || original.status === "done") continue;
        changed.add(update.id);
        const next = evidence(update, refs, input.date);
        // A replayed observation must not schedule another plan for the same facts.
        if (
          update.status === "open" &&
          original.content === next.content &&
          original.kind === next.kind &&
          original.due_text === next.due_text &&
          (original.due_at ? new Date(original.due_at).toISOString() : null) ===
            next.due_at
        )
          continue;
        items.set(update.id, { ...original, ...next, status: update.status });
        const pending = creates.get(update.id);
        if (pending) {
          if (update.status === "done") creates.delete(update.id);
          else
            creates.set(update.id, {
              ...next,
              idempotency_key: pending.idempotency_key,
            });
        } else if (!update.id.startsWith("new_"))
          updates.set(update.id, {
            ...next,
            id: update.id,
            status: update.status,
            expected_revision: original.revision,
          });
      }
    }
    for (const item of candidates.values()) {
      const key = createHash("sha256")
        .update(JSON.stringify([item.source_ref, item.kind, item.content]))
        .digest("hex");
      const id = `new_${key}`;
      if (items.has(id)) continue;
      creates.set(id, { ...item, idempotency_key: key });
      items.set(id, {
        ...item,
        id,
        status: "open",
        revision: 1,
        created_at: localDateWindow(input.date).startIso,
        updated_at: localDateWindow(input.date).startIso,
        routines: [],
      });
    }
  }
  const idle: S["TrackingItemVersion"][] = [];
  if (input.prune ?? true) {
    const day = new Date(Date.parse(localDateWindow(input.date).endIso) - 1);
    const review = [...items.values()].filter(
      (item) =>
        !creates.has(item.id) &&
        !updates.has(item.id) &&
        // Older servers cannot guard review decisions against a new Routine.
        Array.isArray(item.notified_message_ids) &&
        dueForReview(item, day),
    );
    for (let offset = 0; offset < review.length; offset += 100) {
      const page = review.slice(offset, offset + 100);
      const result = (await request({
        owner: input.owner,
        system,
        user: JSON.stringify({
          phase: "review",
          human: input.humanName,
          date: input.date,
          timezone: localTimeZone(),
          current_items: promptItems(page),
        }),
        schemaName: "tracking_review",
        schema: objectSchema({
          close: arrayOf({ type: "string", enum: page.map((item) => item.id) }),
        }),
        reasoningEffort: "medium",
      })) as { close: string[] };
      if (!Array.isArray(result.close))
        throw new Error("Invalid Tracking Item review");
      for (const id of new Set(result.close)) {
        const item = page.find((entry) => entry.id === id);
        if (!item) throw new Error("Unknown Tracking Item review target");
        idle.push({ id, expected_revision: item.revision });
      }
    }
  }
  const commands: Array<{
    create?: TrackingItemCreate;
    update?: S["TrackingItemUpdate"];
    review?: S["TrackingItemVersion"];
  }> = [
    ...[...creates.values()].map((create) => ({ create })),
    ...[...updates.values()].map((update) => ({ update })),
    ...idle.map((review) => ({ review })),
  ];
  let deleted = 0;
  const changed = new Set<string>();
  let closedByReview = 0;
  const retractions = (input.retract ?? []).map((item) => ({
    id: item.id,
    expected_revision: item.revision,
  }));
  // Even an empty day performs cleanup, after retaining done evidence above.
  for (let offset = 0; offset < Math.max(1, commands.length); offset += 200) {
    const batch = commands.slice(offset, offset + 200);
    const review = batch.flatMap((c) => (c.review ? [c.review] : []));
    const result = await store.apply(input.owner, {
      ...(review.length ? { close_if_idle: review } : {}),
      create: batch.flatMap((c) => (c.create ? [c.create] : [])),
      update: batch.flatMap((c) => (c.update ? [c.update] : [])),
      delete: offset === 0 ? retractions : [],
      prune: (input.prune ?? true) && offset + 200 >= commands.length,
    });
    deleted += result.deleted.length;
    const legacyPlan: string[] = [];
    for (const item of result.items) {
      if (item.status === "open" && !result.deleted.includes(item.id)) {
        changed.add(item.id);
        if (!result.planned) legacyPlan.push(item.id);
      } else if (review.some((candidate) => candidate.id === item.id)) {
        closedByReview++;
      }
    }
    // An older TeamHub ignores the header. Finish each such batch before
    // attempting another write, so later conflicts cannot strand this plan.
    if (legacyPlan.length) await store.plan(input.owner, legacyPlan);
    for (const id of result.deleted) changed.delete(id);
  }
  return {
    created: creates.size,
    updated: updates.size + closedByReview,
    deleted,
    planned: changed.size,
  };
}
/**
 * The daytime refresh after the Human changed today's Pocket Note. Only the
 * note is read: open items it gave that it no longer mentions are deleted with
 * their Routines, and the rest is the nightly comparison against every item.
 * The midnight Daily still reads the whole day.
 */
export async function refreshPocketNoteTrackingItems(
  input: {
    owner: TrackingOwner;
    humanName: string;
    date: string;
    /** The note as it is now; undefined when the page is empty or deleted. */
    note: string | undefined;
  },
  store: TrackingItemStore,
  request: typeof requestMemoryStructuredOutput = requestMemoryStructuredOutput,
): ReturnType<typeof updateTrackingItems> {
  const notePath = pocketNoteSessionPath(input.date);
  const fromNote = (await store.list(input.owner)).filter(
    (item) => item.status === "open" && item.source_ref === notePath,
  );
  const text = input.note?.trim();
  const base = {
    owner: input.owner,
    humanName: input.humanName,
    date: input.date,
    prune: false,
  };
  if (!text)
    return updateTrackingItems(
      { ...base, sessions: [], retract: fromNote },
      store,
      request,
    );
  const session = {
    path: notePath,
    content: pocketNoteSessionContent(input.date, text),
  };
  let retract: TrackingItem[] = [];
  if (fromNote.length) {
    const fromNoteIds = new Set(fromNote.map((item) => item.id));
    const result = (await request({
      owner: input.owner,
      system: await fs.readFile(
        path.join(promptRoot, "tracking", "tracking-items.md"),
        "utf8",
      ),
      user: JSON.stringify({
        human: input.humanName,
        date: input.date,
        timezone: localTimeZone(),
        // In the order the extract call that follows sends them, so the
        // model does not read the note a second time.
        sessions: [{ source_ref: "S1", content: session.content }],
        phase: "retract",
        current_items: promptItems(fromNote),
      }),
      schemaName: "tracking_retract",
      schema: TRACKING_RETRACT_SCHEMA,
      reasoningEffort: "low",
      validate: (output) => {
        const ids = output.retract;
        if (!Array.isArray(ids)) return "retract must be an array";
        for (const id of ids) {
          if (typeof id !== "string" || !fromNoteIds.has(id))
            return `unknown retract item id: ${String(id)}`;
        }
        return undefined;
      },
    })) as { retract: string[] };
    if (!Array.isArray(result.retract))
      throw new Error("Invalid Tracking Item retraction");
    const ids = new Set(result.retract);
    retract = fromNote.filter((item) => ids.has(item.id));
  }
  return updateTrackingItems(
    { ...base, sessions: [session], retract },
    store,
    request,
  );
}

/** Runs the daytime Pocket Note refresh for the Human's AnotherMe, if any. */
export async function updatePocketNoteTrackingItems(
  tenantId: string,
  ownerActorId: string,
  date: string,
): Promise<void> {
  const subject = (await loadAnotherMeSubjects()).find(
    (candidate) =>
      candidate.tenantId === tenantId &&
      candidate.representedHumanActorId === ownerActorId,
  );
  if (!subject) {
    writeMemoryLog("memory_pocket_note_tracking_skipped", {
      tenant_id: tenantId,
      owner_actor_id: ownerActorId,
      date,
      reason: "no_another_me",
    });
    return;
  }
  const result = await refreshPocketNoteTrackingItems(
    {
      owner: { tenantId, ownerActorId },
      humanName: subject.representedHumanDisplayName,
      date,
      note: await loadPocketNote(subject, date),
    },
    teamHubTrackingItemStore(),
  );
  writeMemoryLog("memory_pocket_note_tracking_updated", {
    memory_subject_key: subject.memorySubjectKey,
    date,
    ...result,
  });
}

export function trackingSessionPath(logicalPath: string): string {
  const relative = logicalPath.slice(logicalPath.indexOf("/") + 1);
  if (!SESSION_PATH_PATTERN.test(relative))
    throw new Error(`Not a Session path: ${logicalPath}`);
  return relative;
}
/** A concurrent edit invalidated the model's reconciliation snapshot. */
export class TrackingRevisionConflict extends Error {}

export function teamHubTrackingItemStore(
  access = teamHubContentAccess(),
): TrackingItemStore {
  const send = teamHubFetch(access.fetch);
  const client = (plan = false, prune = false) =>
    createTeamHubTrackingItemClient({
      baseUrl: access.baseUrl,
      serviceToken: access.token,
      fetch: plan
        ? (url, init) => {
            const headers = new Headers(init?.headers);
            headers.set("X-TeamHub-Plan-On-Apply", "true");
            if (prune) headers.set("X-TeamHub-Prune-Closed", "true");
            return send(url, { ...init, headers });
          }
        : send,
    });
  return {
    async list(owner) {
      const items: TrackingItem[] = [];
      let cursor = "";
      do {
        const response = await client().list(
          owner.ownerActorId,
          { limit: 200, cursor, include_closed: true },
          AbortSignal.timeout(30_000),
        );
        if (!response.ok)
          throw new Error(`Tracking Item list failed: ${response.status}`);
        const page = (await response.json()) as S["TrackingItemPage"];
        items.push(...page.items);
        cursor = page.next_cursor;
      } while (cursor);
      return items;
    },
    async apply(owner, changes) {
      // Legacy servers delete overdue open items for prune=true. They
      // ignore the new header and still commit the rest of this batch.
      const response = await client(true, changes.prune).apply(
        owner.ownerActorId,
        { ...changes, prune: false },
        AbortSignal.timeout(30_000),
      );
      if (response.status === 409)
        throw new TrackingRevisionConflict("Tracking Item command failed: 409");
      if (!response.ok)
        throw new Error(`Tracking Item command failed: ${response.status}`);
      return (await response.json()) as S["TrackingItemResult"];
    },
    async plan(owner, itemIds) {
      const response = await client().plan(
        owner.ownerActorId,
        { item_ids: [...itemIds] },
        AbortSignal.timeout(30_000),
      );
      if (!response.ok)
        throw new Error(`Tracking Item plan failed: ${response.status}`);
    },
  };
}
/** The nightly step after the day read: Tracking Items from the day's
 * Sessions, reconciled against the Human's open items. A meeting's own
 * update reads only its transcript and leaves the cleanup to the night. */
export async function updateDailyTrackingItems(
  memorySubjectKey: string,
  date: string,
  sessionFiles: readonly { path: string; content: string }[],
  scope: "day" | "meeting" = "day",
): Promise<void> {
  const subject = (await loadAnotherMeSubjects()).find(
    (candidate) => candidate.memorySubjectKey === memorySubjectKey,
  );
  if (!subject)
    throw new Error(
      `No AnotherMe subject for Tracking Items: ${memorySubjectKey}`,
    );
  const sessions = sessionFiles.map((file) => ({
    path: trackingSessionPath(file.path),
    content: file.content,
  }));
  const result = await updateTrackingItems(
    {
      owner: {
        tenantId: subject.tenantId,
        ownerActorId: subject.representedHumanActorId,
      },
      humanName: subject.representedHumanDisplayName,
      date,
      sessions,
      prune: scope === "day",
    },
    teamHubTrackingItemStore(),
  );
  writeMemoryLog("memory_tracking_items_updated", {
    memory_subject_key: memorySubjectKey,
    date,
    scope,
    ...result,
  });
}
