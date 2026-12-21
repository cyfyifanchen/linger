// Dual-channel Personal Profile + memory.md evolution trajectory benchmark on
// LoCoMo. Starts from a realistic baseline Profile seeded from session 1,
// seeds memory.md from that Profile, then replays subsequent LoCoMo sessions
// chronologically:
//   1. Runs production maintainUserMemory (cadence: "daily", with real quote
//      verification) on each session.
//   2. Accumulates the represented Human's own raw messages using the exact
//      Channel 2 thresholds & bounds from TeamHub activity_sync.go.
//   3. Whenever Channel 1 (memory.md delta) or Channel 2 (style threshold)
//      fires, runs the production TeamHub activity-sync.md prompt to merge into
//      the structured 5-module Profile and advances both watermarks.
//   4. Finishes with a simulated manual deletion on the Profile page to verify
//      bidirectional propagation back to memory.md without loops.
//
// Usage (from apps/node-services):
//   node --import tsx scripts/profile-evolution-benchmark.ts \
//     --out <dir> [--sample conv-26] [--sessions 10] [--model gpt-6-astra]
import fs from "node:fs/promises";
import path from "node:path";
import { datasetFile } from "./memory-benchmark/datasets.js";
import { createCodexModelCall } from "./codex-model-call.js";
import {
  emptyUserMemory,
  maintainUserMemory,
  renderUserMemory,
  type UserMemoryEdit,
  type UserMemoryRevision,
  type UserMemorySections,
  type UserMemoryStore,
} from "../src/memory/user-memory.js";
import { profileEvidence } from "../src/memory/user-memory-sync.js";
import { setMemoryModelCall } from "../src/memory/llm.js";

// Match apps/teamhub/internal/personalprofile/activity_sync.go constants.
const STYLE_MIN_MESSAGE_BYTES = 24;
const STYLE_MAX_MESSAGE_BYTES = 600;
const STYLE_SAMPLE_MAX_BYTES = 16 * 1024;
const STYLE_SAMPLE_LIMIT = 80;
const STYLE_MIN_COUNT = 25;
const STYLE_MIN_TOTAL_BYTES = 2400;
const STYLE_WEEKLY_INTERVAL_MS = 7 * 24 * 3600 * 1000;
const STYLE_WEEKLY_MIN_COUNT = 10;
const STYLE_WEEKLY_MIN_TOTAL_BYTES = 1200;
const ACTIVITY_SYNC_TARGET_BYTES = 10 * 1024;
const ACTIVITY_SYNC_MAX_BYTES = 12 * 1024;
const ACTIVITY_SYNC_MAX_MODULE_POINTS = 3;
const ACTIVITY_SYNC_MAX_BG_OVERVIEW_BYTES = 700;

interface ProfilePoint {
  title: string;
  text: string;
  items: string[];
}

interface ProfileModule {
  overview: string;
  points: ProfilePoint[];
}

interface TimelineEntry {
  kind: "employment" | "education";
  period: string;
  organization: string;
  place: string;
  role: string;
  description: string;
  details: string[];
}

interface PersonalProfileDocument {
  name: string;
  background: {
    overview: string;
    points: ProfilePoint[];
    timeline: TimelineEntry[];
  };
  communication_style: ProfileModule;
  working_style: ProfileModule;
  preferences: ProfileModule;
  writing_style: ProfileModule;
}

interface LocomoTurn {
  speaker: string;
  dia_id?: string;
  text: string;
}

interface LocomoSample {
  sample_id: string;
  conversation: Record<string, unknown> & {
    speaker_a: string;
    speaker_b: string;
  };
}

interface HumanMessage {
  id: string;
  text: string;
  createdAt: Date;
  isDirect: boolean;
}

interface StyleSampleMessage {
  context: "direct" | "group";
  created_at: string;
  text: string;
}

interface MemoryDeltaEdit {
  op: string;
  section: string;
  old?: string[];
  text: string;
  date: string;
  change_note?: string;
}

interface ModuleDiff {
  module: string;
  before: string;
  after: string;
}

interface RiskFlags {
  writingStyleMutatedWithoutSample: boolean;
  styleMutatedWithoutSampleOrEdit: boolean;
  backgroundOverviewWords: number;
  profileBytes: number;
  emptyModules: string[];
  validationIssues: string[];
}

interface TrajectoryStep {
  step: number;
  sessionId: string;
  date: string;
  rawDate: string;
  humanTurnCount: number;
  substantiveHumanTurns: number;
  memoryVersionBefore: number;
  memoryVersionAfter: number;
  memoryEdits: UserMemoryEdit[];
  memoryDroppedQuotes: number;
  memoryMarkdown: string;
  profileRevisionBefore: string;
  profileRevisionAfter: string;
  profileTrigger: "none" | "memory_delta" | "human_messages" | "both";
  styleStats: {
    pendingCount: number;
    pendingBytes: number;
    sampledCount: number;
    sampledBytes: number;
  };
  profileChanged: boolean;
  profileChangeSummary: string;
  profileDiffs: ModuleDiff[];
  riskFlags: RiskFlags;
  profileMarkdown: string;
  profileDocument: PersonalProfileDocument;
}

function parseCliArgs(argv: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      map.set(key, next);
      i++;
    } else {
      map.set(key, "true");
    }
  }
  return map;
}

function parseLocomoDate(raw: string): Date {
  // Format: "1:56 pm on 8 May, 2023"
  const match =
    /^(\d{1,2}):(\d{2})\s*(am|pm)\s+on\s+(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})$/iu.exec(
      raw.trim(),
    );
  if (!match) {
    const fallback = Date.parse(raw);
    if (Number.isFinite(fallback)) return new Date(fallback);
    throw new Error(`Unparseable LoCoMo date: ${raw}`);
  }
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  const meridiem = match[3]!.toLowerCase();
  const day = Number(match[4]);
  const monthName = match[5]!.toLowerCase().slice(0, 3);
  const year = Number(match[6]);
  const months = [
    "jan",
    "feb",
    "mar",
    "apr",
    "may",
    "jun",
    "jul",
    "aug",
    "sep",
    "oct",
    "nov",
    "dec",
  ];
  const monthIndex = months.indexOf(monthName);
  if (monthIndex < 0) throw new Error(`Unknown month in LoCoMo date: ${raw}`);
  if (meridiem === "pm" && hour !== 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;
  return new Date(Date.UTC(year, monthIndex, day, hour, minute, 0));
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  // Back off UTF-8 continuation bytes (10xxxxxx).
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8").trim();
}

function styleThresholdMet(
  count: number,
  totalBytes: number,
  lastSyncedAt: Date | null,
  now: Date,
): boolean {
  if (count >= STYLE_MIN_COUNT && totalBytes >= STYLE_MIN_TOTAL_BYTES) {
    return true;
  }
  const weeklyDue =
    lastSyncedAt === null ||
    now.getTime() >= lastSyncedAt.getTime() + STYLE_WEEKLY_INTERVAL_MS;
  return (
    weeklyDue &&
    count >= STYLE_WEEKLY_MIN_COUNT &&
    totalBytes >= STYLE_WEEKLY_MIN_TOTAL_BYTES
  );
}

function buildStyleSample(messagesNewestFirst: HumanMessage[]): {
  sample: StyleSampleMessage[];
  sampledBytes: number;
} {
  const selected: StyleSampleMessage[] = [];
  let usedBytes = 0;
  for (const msg of messagesNewestFirst.slice(0, STYLE_SAMPLE_LIMIT)) {
    const text = truncateUtf8Bytes(msg.text.trim(), STYLE_MAX_MESSAGE_BYTES);
    if (!text) continue;
    const len = Buffer.byteLength(text, "utf8");
    if (usedBytes + len > STYLE_SAMPLE_MAX_BYTES) break;
    usedBytes += len;
    selected.push({
      context: msg.isDirect ? "direct" : "group",
      created_at: msg.createdAt.toISOString(),
      text,
    });
  }
  selected.reverse();
  return { sample: selected, sampledBytes: usedBytes };
}

function documentSchema(): Record<string, unknown> {
  const str = { type: "string" };
  const textList = { type: "array", items: str };
  const obj = (properties: Record<string, unknown>) => ({
    type: "object",
    additionalProperties: false,
    required: Object.keys(properties).sort(),
    properties,
  });
  const point = obj({ title: str, text: str, items: textList });
  const points = { type: "array", items: point };
  const moduleSchema = obj({ overview: str, points });
  const entry = obj({
    kind: { type: "string", enum: ["employment", "education"] },
    period: str,
    organization: str,
    place: str,
    role: str,
    description: str,
    details: textList,
  });
  const background = obj({
    overview: str,
    points,
    timeline: { type: "array", items: entry },
  });
  return obj({
    name: str,
    background,
    communication_style: moduleSchema,
    working_style: moduleSchema,
    preferences: moduleSchema,
    writing_style: moduleSchema,
  });
}

function emptyProfileDoc(name: string): PersonalProfileDocument {
  return {
    name,
    background: { overview: "", points: [], timeline: [] },
    communication_style: { overview: "", points: [] },
    working_style: { overview: "", points: [] },
    preferences: { overview: "", points: [] },
    writing_style: { overview: "", points: [] },
  };
}

function emptyModuleNames(doc: PersonalProfileDocument): string[] {
  const empty: string[] = [];
  if (
    !doc.background.overview.trim() &&
    doc.background.points.length === 0 &&
    doc.background.timeline.length === 0
  )
    empty.push("background");
  if (
    !doc.communication_style.overview.trim() &&
    doc.communication_style.points.length === 0
  )
    empty.push("communication_style");
  if (
    !doc.working_style.overview.trim() &&
    doc.working_style.points.length === 0
  )
    empty.push("working_style");
  if (!doc.preferences.overview.trim() && doc.preferences.points.length === 0)
    empty.push("preferences");
  if (
    !doc.writing_style.overview.trim() &&
    doc.writing_style.points.length === 0
  )
    empty.push("writing_style");
  return empty;
}

function evaluateActivitySyncCapacity(
  doc: PersonalProfileDocument,
  allowMemoryModules: boolean,
  allowStyleOnlyModules: boolean,
) {
  const currentBytes = Buffer.byteLength(renderProfileMarkdown(doc), "utf8");
  const overBudgetModules: string[] = [];
  if (
    allowMemoryModules &&
    (doc.background.points.length > 0 ||
      Buffer.byteLength(doc.background.overview, "utf8") >
        ACTIVITY_SYNC_MAX_BG_OVERVIEW_BYTES)
  ) {
    overBudgetModules.push("background");
  }
  for (const [name, mod, mutable] of [
    ["communication_style", doc.communication_style, true],
    ["working_style", doc.working_style, true],
    ["preferences", doc.preferences, allowMemoryModules],
    ["writing_style", doc.writing_style, allowStyleOnlyModules],
  ] as const) {
    if (mutable && mod.points.length > ACTIVITY_SYNC_MAX_MODULE_POINTS) {
      overBudgetModules.push(name);
    }
  }
  return {
    current_bytes: currentBytes,
    target_bytes: ACTIVITY_SYNC_TARGET_BYTES,
    max_bytes: ACTIVITY_SYNC_MAX_BYTES,
    max_module_points: ACTIVITY_SYNC_MAX_MODULE_POINTS,
    compact:
      currentBytes > ACTIVITY_SYNC_TARGET_BYTES || overBudgetModules.length > 0,
    over_budget_modules: overBudgetModules,
  };
}

function validateProfileDocument(doc: PersonalProfileDocument): string[] {
  const issues: string[] = [];
  const checkPlain = (field: string, value: string) => {
    if (value.toLowerCase().includes("<script"))
      issues.push(`${field}: contains <script`);
    if (value.includes("![")) issues.push(`${field}: contains image syntax`);
    for (const line of value.split("\n")) {
      if (line.trimStart().startsWith("#"))
        issues.push(`${field}: contains markdown heading`);
    }
  };
  if (!doc.name.trim()) issues.push("name: empty");
  checkPlain("name", doc.name);
  checkPlain("background.overview", doc.background.overview);
  if (doc.background.points.length > 0)
    issues.push(
      `background.points: expected empty, got ${doc.background.points.length}`,
    );
  for (const [i, entry] of doc.background.timeline.entries()) {
    if (!entry.period.trim() || !entry.organization.trim())
      issues.push(`background.timeline[${i}]: missing period or organization`);
    if (entry.details.length > 3)
      issues.push(`background.timeline[${i}].details: >3 items`);
  }
  for (const [name, mod] of [
    ["communication_style", doc.communication_style],
    ["working_style", doc.working_style],
    ["preferences", doc.preferences],
    ["writing_style", doc.writing_style],
  ] as const) {
    checkPlain(`${name}.overview`, mod.overview);
    if (mod.points.length > 3)
      issues.push(`${name}.points: ${mod.points.length} (>3)`);
    for (const [i, p] of mod.points.entries()) {
      checkPlain(`${name}.points[${i}].title`, p.title);
      checkPlain(`${name}.points[${i}].text`, p.text);
      if (!p.text.trim() && p.items.length === 0)
        issues.push(`${name}.points[${i}]: empty`);
    }
  }
  if (emptyModuleNames(doc).length === 5)
    issues.push("profile: all 5 modules empty");
  return issues;
}

function renderProfileMarkdown(doc: PersonalProfileDocument): string {
  const lines: string[] = [`# ${doc.name}`];
  const hasBg =
    Boolean(doc.background.overview.trim()) ||
    doc.background.timeline.length > 0 ||
    doc.background.points.length > 0;
  if (hasBg) {
    lines.push("", "## Background");
    if (doc.background.overview.trim()) {
      lines.push("", doc.background.overview.trim());
    }
    const renderTimeline = (heading: string, entries: TimelineEntry[]) => {
      if (!entries.length) return;
      lines.push("", `### ${heading}`, "");
      for (const e of entries) {
        const head = `- ${e.period} · ${e.organization}${e.place ? ` · ${e.place}` : ""}`;
        lines.push(head);
        const sub = [e.role, e.description].filter(Boolean).join(" | ");
        if (sub) lines.push(`  ${sub}`);
        for (const d of e.details) lines.push(`  - ${d}`);
      }
    };
    renderTimeline(
      "Employment",
      doc.background.timeline.filter((e) => e.kind === "employment"),
    );
    renderTimeline(
      "Education",
      doc.background.timeline.filter((e) => e.kind === "education"),
    );
  }
  const renderModule = (heading: string, mod: ProfileModule) => {
    if (!mod.overview.trim() && mod.points.length === 0) return;
    lines.push("", `## ${heading}`);
    if (mod.overview.trim()) lines.push("", mod.overview.trim());
    for (const p of mod.points) {
      lines.push("", `### ${p.title}`);
      if (p.text.trim()) lines.push("", p.text.trim());
      if (p.items.length) {
        lines.push("");
        for (const item of p.items) lines.push(`- ${item}`);
      }
    }
  };
  renderModule("Communication Style", doc.communication_style);
  renderModule("Working Style", doc.working_style);
  renderModule("Preferences", doc.preferences);
  renderModule("Writing Style", doc.writing_style);
  return `${lines.join("\n").trimEnd()}\n`;
}

function renderModuleText(mod: ProfileModule): string {
  const parts: string[] = [];
  if (mod.overview.trim()) parts.push(mod.overview.trim());
  for (const p of mod.points) {
    const items = p.items.map((i) => `  - ${i}`).join("\n");
    parts.push(
      `- **${p.title}**${p.text.trim() ? `: ${p.text.trim()}` : ""}${items ? `\n${items}` : ""}`,
    );
  }
  return parts.join("\n");
}

function renderBackgroundText(
  bg: PersonalProfileDocument["background"],
): string {
  const parts: string[] = [];
  if (bg.overview.trim()) parts.push(bg.overview.trim());
  for (const t of bg.timeline) {
    parts.push(
      `- [${t.kind}] ${t.period} · ${t.organization}${t.role ? ` (${t.role})` : ""}${t.description ? `: ${t.description}` : ""}`,
    );
  }
  return parts.join("\n");
}

function diffProfiles(
  before: PersonalProfileDocument,
  after: PersonalProfileDocument,
): ModuleDiff[] {
  const diffs: ModuleDiff[] = [];
  const check = (moduleName: string, a: string, b: string) => {
    if (a !== b) diffs.push({ module: moduleName, before: a, after: b });
  };
  check(
    "background",
    renderBackgroundText(before.background),
    renderBackgroundText(after.background),
  );
  check(
    "communication_style",
    renderModuleText(before.communication_style),
    renderModuleText(after.communication_style),
  );
  check(
    "working_style",
    renderModuleText(before.working_style),
    renderModuleText(after.working_style),
  );
  check(
    "preferences",
    renderModuleText(before.preferences),
    renderModuleText(after.preferences),
  );
  check(
    "writing_style",
    renderModuleText(before.writing_style),
    renderModuleText(after.writing_style),
  );
  return diffs;
}

class InMemoryUserMemoryStore implements UserMemoryStore {
  readonly history: Array<{
    version: number;
    sections: UserMemorySections;
    baseProfileRevisionId: string | null;
    source: string;
    changeNote: string;
    edits: UserMemoryEdit[];
    date: string;
  }> = [];

  async latest(): Promise<UserMemoryRevision | null> {
    const last = this.history.at(-1);
    if (!last) return null;
    return {
      version: last.version,
      sections: structuredClone(last.sections),
      baseProfileRevisionId: last.baseProfileRevisionId,
    };
  }

  async save(
    _owner: { tenantId: string; ownerActorId: string },
    base: UserMemoryRevision | null,
    next: {
      sections: UserMemorySections;
      baseProfileRevisionId: string | null;
      source: "profile" | "daily" | "weekly" | "rollback";
      changeNote: string;
      evidence: readonly unknown[];
    },
  ): Promise<UserMemoryRevision> {
    const version = (base?.version ?? 0) + 1;
    const firstEvidence = next.evidence[0] as
      | { edits?: UserMemoryEdit[] }
      | undefined;
    this.history.push({
      version,
      sections: structuredClone(next.sections),
      baseProfileRevisionId: next.baseProfileRevisionId,
      source: next.source,
      changeNote: next.changeNote,
      edits: firstEvidence?.edits ?? [],
      date: new Date().toISOString().slice(0, 10),
    });
    return {
      version,
      sections: structuredClone(next.sections),
      baseProfileRevisionId: next.baseProfileRevisionId,
    };
  }

  advanceBaseProfileRevisionId(version: number, revisionId: string): void {
    const entry = this.history.find((item) => item.version === version);
    if (entry) entry.baseProfileRevisionId = revisionId;
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const outDir = path.resolve(
    args.get("out") ?? ".local/profile-evolution-benchmark/run",
  );
  const sampleId = args.get("sample") ?? "conv-26";
  const maxSessions = Number(args.get("sessions") ?? "10");
  const model = args.get("model") ?? "gpt-6-astra";
  const coldStart = args.get("cold-start") === "true";
  const dataDir = path.resolve(".local/memory-benchmark/data");

  await fs.mkdir(outDir, { recursive: true });
  const locomoPath = await datasetFile("locomo", dataDir);
  const rows = JSON.parse(
    await fs.readFile(locomoPath, "utf8"),
  ) as LocomoSample[];
  const sample = rows.find((r) => r.sample_id === sampleId);
  if (!sample) {
    throw new Error(
      `LoCoMo sample ${sampleId} not found (available: ${rows.map((r) => r.sample_id).join(", ")})`,
    );
  }
  const human = sample.conversation.speaker_a;
  const partner = sample.conversation.speaker_b;

  const sessionIndices = Object.keys(sample.conversation)
    .map((key) => /^session_(\d+)$/u.exec(key)?.[1])
    .filter((v): v is string => Boolean(v))
    .map(Number)
    .sort((a, b) => a - b)
    .slice(0, maxSessions);

  const sessions = sessionIndices.map((idx) => {
    const rawDate = String(sample.conversation[`session_${idx}_date_time`]);
    const turns = sample.conversation[`session_${idx}`] as LocomoTurn[];
    const parsedDate = parseLocomoDate(rawDate);
    return {
      idx,
      id: `session_${idx}`,
      rawDate,
      date: parsedDate,
      dateStr: isoDate(parsedDate),
      turns,
    };
  });

  if (sessions.length < 2) {
    throw new Error("Need at least 2 sessions to seed and replay");
  }

  const repoRoot = path.resolve(import.meta.dirname, "../../..");
  const activitySyncPrompt = (
    await fs.readFile(
      path.join(
        repoRoot,
        "apps/teamhub/internal/personalprofile/prompts/activity-sync.md",
      ),
      "utf8",
    )
  ).trim();

  const { modelCall, records, close } = await createCodexModelCall({
    binary: process.env.CODEX_BIN ?? "codex",
    model,
    concurrency: 2,
  });
  setMemoryModelCall(() => modelCall);

  const owner = { tenantId: "tenant_bench", ownerActorId: "actor_human" };
  const memoryStore = new InMemoryUserMemoryStore();

  try {
    console.log(
      `Running LoCoMo profile evolution benchmark on ${sampleId} (${human} & ${partner}), ${sessions.length} sessions, mode=${coldStart ? "cold-start" : "seeded"}, model=${model}`,
    );

    const seedSession = sessions[0]!;
    let currentProfile: PersonalProfileDocument = emptyProfileDoc(human);
    let currentProfileRev = 0;
    const profileHistory = new Map<string, PersonalProfileDocument>();
    let syncedMemoryVersion = 0;
    let syncedStyleAt: Date | null = null;
    let replayStartIdx = 0;

    if (!coldStart) {
      // Day 0: Build an initial baseline Personal Profile from session 1.
      const seedTranscript = seedSession.turns
        .map((t) => `${t.speaker}: ${t.text}`)
        .join("\n");
      const seedRes = await modelCall.call({
        kind: "profile",
        key: `bench:seed-profile:${sampleId}`,
        owner,
        instructions:
          "Build a concise initial 5-module Personal Profile JSON in English (third person, plain text, no Markdown headings or raw quotes) for the named subject from the supplied opening conversation. Populate every module concisely (2-3 sentences overview, 0-2 short points); leave background.points empty and only include dated employment/education entries supported by the text.",
        input: JSON.stringify({
          subject_display_name: human,
          opening_date: seedSession.dateStr,
          conversation: seedTranscript,
        }),
        schemaName: "initial_personal_profile",
        outputSchema: documentSchema(),
        effort: "low",
      });

      currentProfile = seedRes.output as unknown as PersonalProfileDocument;
      currentProfileRev = 1;
      profileHistory.set(`rev_1`, structuredClone(currentProfile));

      // Seed memory.md from the initial Profile via production maintainUserMemory.
      await maintainUserMemory(
        {
          owner,
          human,
          date: seedSession.dateStr,
          cadence: "profile",
          parts: [
            profileEvidence(
              {
                id: `rev_1`,
                markdown: renderProfileMarkdown(currentProfile),
              },
              null,
            ),
          ],
          profileRevisionId: `rev_1`,
        },
        memoryStore,
      );

      syncedMemoryVersion = (await memoryStore.latest())?.version ?? 0;
      syncedStyleAt = seedSession.date;
      replayStartIdx = 1;
      console.log(
        `[Seed ${seedSession.dateStr}] rev_1 created; memory.md v${syncedMemoryVersion} seeded`,
      );
    } else {
      console.log(
        `[Cold-start] starting from empty Profile (rev_0) and empty memory.md (v0)`,
      );
    }

    const allHumanMessages: HumanMessage[] = [];
    const steps: TrajectoryStep[] = [];

    const initialMemoryMd = renderUserMemory(
      (await memoryStore.latest())?.sections ?? emptyUserMemory(),
    );

    // Replay sessions chronologically.
    for (let i = replayStartIdx; i < sessions.length; i++) {
      const s = sessions[i]!;
      const memBefore = (await memoryStore.latest())?.version ?? 0;
      const revBefore = `rev_${currentProfileRev}`;

      // Format session as production Session Evidence.
      const sessionContent = s.turns
        .map((t, turnIdx) => {
          const ts = new Date(
            s.date.getTime() + turnIdx * 60_000,
          ).toISOString();
          return `## ${ts} · ${t.speaker}\n\n${t.text}`;
        })
        .join("\n\n");

      // Record Human's own messages (Channel 2 raw pool).
      let humanTurnCount = 0;
      let substantiveHumanTurns = 0;
      s.turns.forEach((t, turnIdx) => {
        if (t.speaker !== human) return;
        humanTurnCount++;
        const trimmed = t.text.trim();
        if (Buffer.byteLength(trimmed, "utf8") >= STYLE_MIN_MESSAGE_BYTES) {
          substantiveHumanTurns++;
          allHumanMessages.push({
            id: `${s.id}_${turnIdx}`,
            text: trimmed,
            createdAt: new Date(s.date.getTime() + turnIdx * 60_000),
            isDirect: false,
          });
        }
      });

      // Step A: Production nightly memory.md update (with quote verification).
      const memResult = await maintainUserMemory(
        {
          owner,
          human,
          date: s.dateStr,
          cadence: "daily",
          parts: [
            [
              {
                ref: s.id,
                kind: "session",
                content: sessionContent,
                source: `locomo/${sampleId}/${s.id}`,
              },
            ],
          ],
        },
        memoryStore,
      );

      const latestMem = await memoryStore.latest();
      const memAfter = latestMem?.version ?? memBefore;
      const memoryMarkdown = renderUserMemory(
        latestMem?.sections ?? emptyUserMemory(),
      );

      // Step B: Evaluate Channel 1 (unsynced daily/weekly memory.md edits).
      const unsyncedRevs = memoryStore.history.filter(
        (h) =>
          h.version > syncedMemoryVersion &&
          (h.source === "daily" || h.source === "weekly"),
      );
      const memoryDelta: MemoryDeltaEdit[] = [];
      for (const rev of unsyncedRevs) {
        for (const edit of rev.edits) {
          memoryDelta.push({
            op: edit.op,
            section: edit.section,
            old: Array.isArray(edit.old)
              ? edit.old
              : edit.old
                ? [edit.old]
                : undefined,
            text: edit.text,
            date: s.dateStr,
            change_note: rev.changeNote || undefined,
          });
        }
      }

      // Step C: Evaluate Channel 2 (Human raw messages after syncedStyleAt).
      const pendingStyleMsgs = allHumanMessages.filter(
        (m) =>
          syncedStyleAt === null ||
          m.createdAt.getTime() > syncedStyleAt.getTime(),
      );
      const pendingCount = pendingStyleMsgs.length;
      const pendingBytes = pendingStyleMsgs.reduce(
        (sum, m) =>
          sum +
          Math.min(Buffer.byteLength(m.text, "utf8"), STYLE_MAX_MESSAGE_BYTES),
        0,
      );
      const newestMsgAt = pendingStyleMsgs.at(-1)?.createdAt ?? null;
      const styleTriggered =
        newestMsgAt !== null &&
        styleThresholdMet(pendingCount, pendingBytes, syncedStyleAt, s.date);

      let styleSample: StyleSampleMessage[] = [];
      let sampledBytes = 0;
      if (styleTriggered) {
        const built = buildStyleSample([...pendingStyleMsgs].reverse());
        styleSample = built.sample;
        sampledBytes = built.sampledBytes;
      }

      const trigger: TrajectoryStep["profileTrigger"] =
        memoryDelta.length > 0 && styleSample.length > 0
          ? "both"
          : memoryDelta.length > 0
            ? "memory_delta"
            : styleSample.length > 0
              ? "human_messages"
              : "none";

      let profileChanged = false;
      let profileChangeSummary = "";
      let profileDiffs: ModuleDiff[] = [];

      if (trigger !== "none") {
        const mergeRes = await modelCall.call({
          kind: "profile",
          key: `bench:activity-sync:${sampleId}:${s.id}`,
          owner,
          instructions:
            activitySyncPrompt +
            "\n\nThe selected output language is en (BCP 47).",
          input: JSON.stringify({
            subject_display_name: human,
            baseline_profile: currentProfile,
            capacity: evaluateActivitySyncCapacity(
              currentProfile,
              memoryDelta.length > 0,
              styleSample.length > 0,
            ),
            memory_delta: memoryDelta,
            current_memory: memoryMarkdown,
            human_messages: styleSample,
          }),
          schemaName: "personal_profile_activity_sync",
          outputSchema: {
            type: "object",
            additionalProperties: false,
            required: [
              "changed",
              "translated_read_only",
              "change_summary",
              "profile",
            ],
            properties: {
              changed: { type: "boolean" },
              translated_read_only: {
                type: "array",
                items: {
                  type: "string",
                  enum: ["background", "preferences", "writing_style"],
                },
              },
              change_summary: { type: "string" },
              profile: documentSchema(),
            },
          },
          effort: "low",
        });

        const parsed = mergeRes.output as unknown as {
          changed: boolean;
          change_summary: string;
          profile: PersonalProfileDocument;
        };
        profileChangeSummary = parsed.change_summary ?? "";
        if (parsed.changed) {
          profileDiffs = diffProfiles(currentProfile, parsed.profile);
          if (profileDiffs.length > 0) {
            profileChanged = true;
            currentProfile = parsed.profile;
            currentProfileRev++;
            profileHistory.set(
              `rev_${currentProfileRev}`,
              structuredClone(currentProfile),
            );
            // Mirror commitActivitySync: publish with syncMemory=false and
            // advance user_memory_revisions.base_profile_revision_id.
            memoryStore.advanceBaseProfileRevisionId(
              memAfter,
              `rev_${currentProfileRev}`,
            );
          }
        }
        // Advance both watermarks once a Profile exists (matches commitActivitySync).
        if (currentProfileRev > 0) {
          syncedMemoryVersion = memAfter;
          if (styleTriggered && newestMsgAt) {
            syncedStyleAt = newestMsgAt;
          }
        }
      }

      const latestEdits =
        memAfter > memBefore
          ? (memoryStore.history.find((h) => h.version === memAfter)?.edits ??
            [])
          : [];
      const hasStyleMemEdit = memoryDelta.some(
        (e) => e.section === "communication_and_working_style",
      );
      const changedModules = new Set(profileDiffs.map((d) => d.module));
      const profileMarkdown =
        currentProfileRev > 0 ? renderProfileMarkdown(currentProfile) : "";
      const riskFlags: RiskFlags = {
        writingStyleMutatedWithoutSample:
          trigger === "memory_delta" && changedModules.has("writing_style"),
        styleMutatedWithoutSampleOrEdit:
          trigger === "memory_delta" &&
          !hasStyleMemEdit &&
          (changedModules.has("communication_style") ||
            changedModules.has("writing_style")),
        backgroundOverviewWords: currentProfile.background.overview
          .trim()
          .split(/\s+/u)
          .filter(Boolean).length,
        profileBytes: Buffer.byteLength(profileMarkdown, "utf8"),
        emptyModules: emptyModuleNames(currentProfile),
        validationIssues:
          currentProfileRev > 0 ? validateProfileDocument(currentProfile) : [],
      };

      const stepRecord: TrajectoryStep = {
        step: coldStart ? i + 1 : i,
        sessionId: s.id,
        date: s.dateStr,
        rawDate: s.rawDate,
        humanTurnCount,
        substantiveHumanTurns,
        memoryVersionBefore: memBefore,
        memoryVersionAfter: memAfter,
        memoryEdits: latestEdits,
        memoryDroppedQuotes: memResult.dropped,
        memoryMarkdown,
        profileRevisionBefore: revBefore,
        profileRevisionAfter: `rev_${currentProfileRev}`,
        profileTrigger: trigger,
        styleStats: {
          pendingCount,
          pendingBytes,
          sampledCount: styleSample.length,
          sampledBytes,
        },
        profileChanged,
        profileChangeSummary,
        profileDiffs,
        riskFlags,
        profileMarkdown,
        profileDocument: structuredClone(currentProfile),
      };
      steps.push(stepRecord);
      console.log(
        `[Step ${stepRecord.step}/${coldStart ? sessions.length : sessions.length - 1} ${s.dateStr}] mem v${memBefore}->v${memAfter} (edits=${latestEdits.length}, dropped=${memResult.dropped}) | trigger=${trigger} | profile ${revBefore}->rev_${currentProfileRev} (changed=${profileChanged}, modules=${profileDiffs.map((d) => d.module).join(",") || "-"}, bgWords=${riskFlags.backgroundOverviewWords}, issues=${riskFlags.validationIssues.length})`,
      );
    }

    // Final check: simulate a Human deleting a preference point on the Profile
    // page (rev_N -> rev_N+1) using production baseProfileRevisionId selection
    // and verify the deleted fact was present before, absent after, and causes
    // zero bounce-back on a subsequent snapshot-diff sweep.
    let manualEditCheck: {
      removedText: string;
      baseProfileRevisionIdBefore: string | null;
      baseProfileRevisionIdAfter: string | null;
      presentInMemoryBefore: boolean;
      presentInMemoryAfter: boolean;
      memoryVersionBefore: number;
      memoryVersionAfter: number;
      memoryEdits: UserMemoryEdit[];
      loopedBackToProfile: boolean;
    } | null = null;
    if (currentProfile.preferences.points.length > 0) {
      const latestBefore = await memoryStore.latest();
      const baseProfileRevisionIdBefore =
        latestBefore?.baseProfileRevisionId ?? null;
      const baseProfileDoc = baseProfileRevisionIdBefore
        ? profileHistory.get(baseProfileRevisionIdBefore)
        : undefined;
      const baseProfileMd = baseProfileDoc
        ? renderProfileMarkdown(baseProfileDoc)
        : "";
      const memoryBeforeMd = renderUserMemory(
        latestBefore?.sections ?? emptyUserMemory(),
      );
      const editedProfile = structuredClone(currentProfile);
      const removed = editedProfile.preferences.points.pop()!;
      const removedText = `${removed.title}: ${removed.text || removed.items.join("; ")}`;
      const probeToken = (removed.text || removed.items[0] || removed.title)
        .split(/\s+/u)
        .find((w) => w.replace(/[^a-zA-Z0-9]/gu, "").length >= 5)
        ?.replace(/[^a-zA-Z0-9]/gu, "")
        .toLowerCase();
      const presentInMemoryBefore = Boolean(
        probeToken && memoryBeforeMd.toLowerCase().includes(probeToken),
      );
      currentProfileRev++;
      const nextRevId = `rev_${currentProfileRev}`;
      const nextProfileMd = renderProfileMarkdown(editedProfile);
      profileHistory.set(nextRevId, structuredClone(editedProfile));
      const memBefore = latestBefore?.version ?? 0;

      await maintainUserMemory(
        {
          owner,
          human,
          date: sessions.at(-1)!.dateStr,
          cadence: "profile",
          parts: [
            profileEvidence(
              { id: nextRevId, markdown: nextProfileMd },
              baseProfileRevisionIdBefore && baseProfileMd
                ? { id: baseProfileRevisionIdBefore, markdown: baseProfileMd }
                : null,
            ),
          ],
          profileRevisionId: nextRevId,
        },
        memoryStore,
      );
      const latestAfter = await memoryStore.latest();
      const memAfter = latestAfter?.version ?? memBefore;
      const memoryAfterMd = renderUserMemory(
        latestAfter?.sections ?? emptyUserMemory(),
      );
      const presentInMemoryAfter = Boolean(
        probeToken && memoryAfterMd.toLowerCase().includes(probeToken),
      );
      const latestEntry = memoryStore.history.find(
        (h) => h.version === memAfter,
      );
      const unsyncedAfterManual = memoryStore.history.filter(
        (h) =>
          h.version > syncedMemoryVersion &&
          (h.source === "daily" ||
            h.source === "weekly" ||
            h.source === "rollback"),
      );
      manualEditCheck = {
        removedText,
        baseProfileRevisionIdBefore,
        baseProfileRevisionIdAfter: latestAfter?.baseProfileRevisionId ?? null,
        presentInMemoryBefore,
        presentInMemoryAfter,
        memoryVersionBefore: memBefore,
        memoryVersionAfter: memAfter,
        memoryEdits: latestEntry?.edits ?? [],
        loopedBackToProfile: unsyncedAfterManual.length > 0,
      };
    }

    // Write JSON + Markdown trajectory artifacts.
    const summary = {
      sampleId,
      human,
      partner,
      model,
      mode: coldStart ? "cold-start" : "seeded",
      sessionsReplayed: steps.length,
      seedDate: seedSession.dateStr,
      initialProfile: profileHistory.get("rev_1"),
      initialMemoryMarkdown: initialMemoryMd,
      steps,
      riskAudit: {
        totalSteps: steps.length,
        skippedSteps: steps.filter((s) => s.profileTrigger === "none").length,
        memoryDeltaOnlySteps: steps.filter(
          (s) => s.profileTrigger === "memory_delta",
        ).length,
        styleTriggeredSteps: steps.filter(
          (s) =>
            s.profileTrigger === "human_messages" ||
            s.profileTrigger === "both",
        ).length,
        profilePublishes: steps.filter((s) => s.profileChanged).length,
        writingStyleViolations: steps.filter(
          (s) => s.riskFlags.writingStyleMutatedWithoutSample,
        ).length,
        styleViolations: steps.filter(
          (s) => s.riskFlags.styleMutatedWithoutSampleOrEdit,
        ).length,
        maxBackgroundOverviewWords: Math.max(
          0,
          ...steps.map((s) => s.riskFlags.backgroundOverviewWords),
        ),
        finalProfileBytes: steps.at(-1)?.riskFlags.profileBytes ?? 0,
        validationIssueSteps: steps.filter(
          (s) => s.riskFlags.validationIssues.length > 0,
        ).length,
      },
      manualEditCheck,
      modelCalls: {
        total: records.length,
        ok: records.filter((r) => r.ok).length,
        totalMs: records.reduce((s, r) => s + r.ms, 0),
        inputTokens: records.reduce((s, r) => s + r.inputTokens, 0),
        outputTokens: records.reduce((s, r) => s + r.outputTokens, 0),
      },
    };

    const jsonPath = path.join(outDir, "trajectory.json");
    const mdPath = path.join(outDir, "trajectory.md");
    await fs.writeFile(jsonPath, `${JSON.stringify(summary, null, 2)}\n`);
    await fs.writeFile(mdPath, renderTrajectoryMarkdown(summary));
    console.log(`Wrote trajectory report:\n- ${mdPath}\n- ${jsonPath}`);
  } finally {
    await close();
  }
}

function renderTrajectoryMarkdown(summary: {
  sampleId: string;
  human: string;
  partner: string;
  model: string;
  sessionsReplayed: number;
  seedDate: string;
  initialProfile: PersonalProfileDocument | undefined;
  initialMemoryMarkdown: string;
  steps: TrajectoryStep[];
  manualEditCheck: {
    removedText: string;
    memoryVersionBefore: number;
    memoryVersionAfter: number;
    memoryEdits: UserMemoryEdit[];
    loopedBackToProfile: boolean;
  } | null;
  modelCalls: {
    total: number;
    ok: number;
    totalMs: number;
    inputTokens: number;
    outputTokens: number;
  };
}): string {
  const lines: string[] = [
    `# LoCoMo Profile & memory.md Evolution Trajectory (${summary.sampleId})`,
    "",
    `- **Subject (Human)**: ${summary.human} (conversing with ${summary.partner})`,
    `- **Model**: \`${summary.model}\``,
    `- **Seed Session**: \`session_1\` (${summary.seedDate})`,
    `- **Replayed Sessions**: ${summary.sessionsReplayed}`,
    `- **Model Calls**: ${summary.modelCalls.total} (${summary.modelCalls.ok} ok, ${(summary.modelCalls.totalMs / 1000).toFixed(1)}s total, ${summary.modelCalls.inputTokens} in / ${summary.modelCalls.outputTokens} out tokens)`,
    "",
    "## Evolution Summary Table",
    "",
    "| Step | Session | Date | memory.md | mem edits | Trigger | Style Pending / Sampled | Profile Rev | Changed Modules | Summary |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];

  for (const s of summary.steps) {
    const mods = s.profileDiffs.map((d) => d.module).join(", ") || "-";
    const styleCol = `${s.styleStats.pendingCount} (${s.styleStats.pendingBytes}B) / ${s.styleStats.sampledCount}`;
    lines.push(
      `| ${s.step} | ${s.sessionId} | ${s.date} | v${s.memoryVersionBefore} -> v${s.memoryVersionAfter} | ${s.memoryEdits.length} | \`${s.profileTrigger}\` | ${styleCol} | ${s.profileRevisionBefore} -> ${s.profileRevisionAfter} | ${mods} | ${s.profileChangeSummary.replace(/\|/gu, "\\|") || "-"} |`,
    );
  }

  lines.push(
    "",
    "## Seed Baseline (`session_1`)",
    "",
    "### Initial Profile (`rev_1`)",
    "",
    "```markdown",
    summary.initialProfile
      ? renderProfileMarkdown(summary.initialProfile).trimEnd()
      : "",
    "```",
    "",
    "### Initial `memory.md` (`v1`)",
    "",
    "```markdown",
    summary.initialMemoryMarkdown.trimEnd(),
    "```",
    "",
    "## Step-by-Step Evolution Trajectory",
  );

  for (const s of summary.steps) {
    lines.push(
      "",
      `### Step ${s.step}: ${s.sessionId} (${s.date})`,
      "",
      `- **Human turns**: ${s.humanTurnCount} total, ${s.substantiveHumanTurns} substantive (>=${STYLE_MIN_MESSAGE_BYTES}B)`,
      `- **memory.md**: \`v${s.memoryVersionBefore} -> v${s.memoryVersionAfter}\` (${s.memoryEdits.length} applied edits, ${s.memoryDroppedQuotes} dropped by quote check)`,
      `- **Profile sync trigger**: \`${s.profileTrigger}\` (style window: ${s.styleStats.pendingCount} msgs / ${s.styleStats.pendingBytes}B; sampled: ${s.styleStats.sampledCount} msgs / ${s.styleStats.sampledBytes}B)`,
      `- **Profile result**: \`${s.profileRevisionBefore} -> ${s.profileRevisionAfter}\` (changed: \`${s.profileChanged}\`${s.profileChangeSummary ? ` — ${s.profileChangeSummary}` : ""})`,
    );
    if (s.memoryEdits.length > 0) {
      lines.push("", "**memory.md edits applied:**");
      for (const e of s.memoryEdits) {
        const oldText = Array.isArray(e.old) ? e.old.join(" | ") : e.old;
        lines.push(
          `- \`[${e.op}]\` \`${e.section}\`: ${oldText ? `~~${oldText}~~ -> ` : ""}${e.text || "(deleted)"}`,
        );
      }
    }
    if (s.profileDiffs.length > 0) {
      lines.push("", "**Profile module diffs:**");
      for (const d of s.profileDiffs) {
        lines.push(
          "",
          `#### \`${d.module}\``,
          "- **Before:**",
          ...d.before.split("\n").map((l) => `  > ${l}`),
          "- **After:**",
          ...d.after.split("\n").map((l) => `  > ${l}`),
        );
      }
    }
  }

  const finalStep = summary.steps.at(-1);
  if (finalStep) {
    lines.push(
      "",
      `## Final State After Step ${finalStep.step}`,
      "",
      `### Final Profile (\`${finalStep.profileRevisionAfter}\`)`,
      "",
      "```markdown",
      finalStep.profileMarkdown.trimEnd(),
      "```",
      "",
      `### Final \`memory.md\` (\`v${finalStep.memoryVersionAfter}\`)`,
      "",
      "```markdown",
      finalStep.memoryMarkdown.trimEnd(),
      "```",
    );
  }

  if (summary.manualEditCheck) {
    const m = summary.manualEditCheck;
    lines.push(
      "",
      "## Manual Deletion Round-Trip & Loop Check",
      "",
      `- **Simulated manual Profile deletion**: ${m.removedText}`,
      `- **Profile -> memory.md sync**: \`v${m.memoryVersionBefore} -> v${m.memoryVersionAfter}\` (${m.memoryEdits.length} edits)`,
      `- **Triggered reverse sync loop back to Profile**: \`${m.loopedBackToProfile}\` (expected \`false\`)`,
    );
    for (const e of m.memoryEdits) {
      const oldText = Array.isArray(e.old) ? e.old.join(" | ") : e.old;
      lines.push(
        `- \`[${e.op}]\` \`${e.section}\`: ${oldText ? `~~${oldText}~~ -> ` : ""}${e.text || "(deleted)"}`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

main().catch((error: unknown) => {
  console.error(
    error instanceof Error ? (error.stack ?? error.message) : error,
  );
  process.exitCode = 1;
});
