import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import postgres from "postgres";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { MemoryChunkIndex } from "../../src/memory/chunk-index.js";
import { searchRawSources } from "../../src/memory/search/raw-query.js";
import {
  documentRawSource,
  storePocketNoteSource,
} from "../../src/memory/search/source-store.js";
import { SessionFactIndex } from "../../src/memory/session-fact-index.js";
import { ModelCallError } from "../../src/runtime-model-call.js";
import {
  extractWindowBatch,
  factUserMessage,
  normalizeExtractedFacts,
  type ExtractedFact,
} from "../../src/memory/session-fact-extraction.js";
import { readTimelineEvents } from "../../src/memory/graph-visualization.js";

// Explicit opt-in: never reads TEAMHUB_DATABASE_URL or the application's .env.
// Explicit opt-in to a disposable database that TeamHub migrations created.
const databaseUrl = process.env.MEMORY_CHUNK_TEST_DATABASE_URL;
const identity = {
  agent_id: "agent_1",
  tenant_id: "tenant_1",
  user_artifact_owner_actor_id: "human_1",
};
const morning =
  "## 2026-05-24T01:00:00.000Z · Ann\n\nI cleaned my white Adidas last month and they look new.\n";
const afternoon = `${morning}\n## 2026-05-24T07:00:00.000Z · Ann\n\nMax is a Golden Retriever.\n`;
// Three messages of about 1,400 characters: the first two share one 3,000
// character extraction window, the third starts the next.
const long = (label: string) =>
  `${label} ${"The user described their week in more detail. ".repeat(28)}`;
const longDay = [
  "## 2026-05-24T01:00:00.000Z · Ann\n\nI cleaned my white Adidas last month and they look new. " +
    long("A"),
  "## 2026-05-24T02:00:00.000Z · Ann\n\n" + long("B"),
  "## 2026-05-24T03:00:00.000Z · Ann\n\n" + long("C"),
].join("\n\n");

describe.runIf(Boolean(databaseUrl))("Session facts in PostgreSQL", () => {
  let sql: postgres.Sql;
  // The indexes share one pool, like the Memory role's.
  let indexSql: postgres.Sql;
  let root: string;
  let chunks: MemoryChunkIndex;
  let facts: SessionFactIndex;
  const extracted: string[] = [];
  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (
      url.pathname !== "/memory_chunk_test" ||
      !["127.0.0.1", "localhost"].includes(url.hostname)
    )
      throw new Error("Use an isolated localhost memory_chunk_test database");
    sql = postgres(databaseUrl!, { max: 2 });
    indexSql = postgres(databaseUrl!, { max: 8 });
  });
  beforeEach(async () => {
    await sql.unsafe("TRUNCATE memory_index.sources CASCADE");
    root = await fs.mkdtemp(path.join(os.tmpdir(), "session-facts-sql-"));
    await fs.mkdir(path.join(root, identity.agent_id));
    chunks = new MemoryChunkIndex({
      dataRoot: root,
      sql: indexSql,
    });
    extracted.length = 0;
    facts = new SessionFactIndex({
      sql: indexSql,
      // Stand-in for the Hindsight-prompt model call, keyed on window text.
      extract: async (batch) =>
        new Map(
          batch.map(({ window }) => {
            extracted.push(window.text);
            return [
              window.sha256,
              [
                ...(window.text.includes("white Adidas") ? [shoes] : []),
                ...(window.text.includes("Golden Retriever") ? [dog] : []),
              ],
            ];
          }),
        ),
    });
    chunks.factIndex = facts;
  });
  afterEach(async () => {
    await chunks?.close();
    if (root) await fs.rm(root, { recursive: true, force: true });
  });
  afterAll(async () => {
    await sql?.end();
    await indexSql?.end();
  });

  // The day's Raw is one Pocket Note source whose text is the transcript.
  async function stageRaw(owner: typeof identity, markdown: string) {
    const sessions = path.join(
      root,
      owner.agent_id,
      "memory-state/evidence/2026-05-24/sessions",
    );
    await fs.mkdir(sessions, { recursive: true });
    await fs.writeFile(path.join(sessions, "pocket-note.md"), "# Note\n");
    await storePocketNoteSource(
      root,
      {
        agentManagementId: owner.agent_id,
        tenantId: owner.tenant_id,
        representedHumanActorId: owner.user_artifact_owner_actor_id,
      },
      "2026-05-24",
      markdown,
    );
  }
  // The fixtures are Room transcripts staged through the Pocket Note store;
  // marked Room so their message headings date and attribute facts.
  async function publishRaw(markdown: string) {
    await stageRaw(identity, markdown);
    await chunks.syncAgent(identity.agent_id);
    await sql`UPDATE memory_index.sources SET origin_kind = 'room'
      WHERE agent_id = ${identity.agent_id} AND origin_kind = 'pocket_note'`;
  }
  const shoes = {
    what: "User cleaned white Adidas sneakers in April 2026",
    when: "April 2026",
    where: "N/A",
    who: "user",
    why: "N/A",
    fact_kind: "event",
    fact_type: "world",
    occurred_start: "2026-04-01",
    occurred_end: "2026-04-30",
    entities: ["user", "white Adidas"],
  } satisfies ExtractedFact;
  const dog = {
    what: "Max (user's dog) is a Golden Retriever",
    when: "N/A",
    where: "N/A",
    who: "Max (user's dog)",
    why: "N/A",
    fact_kind: "conversation",
    fact_type: "world",
    entities: ["Max", "Golden Retriever"],
  } satisfies ExtractedFact;
  const shoesText =
    "User cleaned white Adidas sneakers in April 2026 | When: April 2026 | Involving: user";
  const dogText =
    "Max (user's dog) is a Golden Retriever | Involving: Max (user's dog)";

  it("keeps the upload time without crediting an attachment to its uploader", async () => {
    await publishRaw(
      "## 2026-05-24T01:00:00.000Z · Ann\n\nSee the report.\n\n" +
        "### Attachment: report.md\n\n" +
        "x".repeat(2700) +
        "\n\n# Report\n\nMax is a Golden Retriever.\n\n" +
        "y".repeat(500) +
        "\n\n## 2026-05-24T07:00:00.000Z · Bob\n\nI cleaned my white Adidas.",
    );
    expect(await facts.syncAgent(identity.agent_id)).toMatchObject({
      facts: 2,
      failed: 0,
    });
    const rows =
      await sql`SELECT speaker, mentioned_at FROM memory_index.session_facts ORDER BY mentioned_at`;
    expect([...rows]).toEqual([
      { speaker: null, mentioned_at: new Date("2026-05-24T01:00:00Z") },
      { speaker: "Bob", mentioned_at: new Date("2026-05-24T07:00:00Z") },
    ]);
  });

  it("attributes a chunk starting with blank lines to its first actual message", async () => {
    await publishRaw(
      "## 2026-05-24T01:00:00.000Z · Ann\n\nEarlier.".padEnd(2998, "x") +
        "\n\n\n\n## 2026-05-24T07:00:00.000Z · Bob\n\nMax is a Golden Retriever.",
    );
    expect(await facts.syncAgent(identity.agent_id)).toMatchObject({
      facts: 1,
      failed: 0,
    });
    const [row] =
      await sql`SELECT speaker, mentioned_at FROM memory_index.session_facts`;
    expect(row).toEqual({
      speaker: "Bob",
      mentioned_at: new Date("2026-05-24T07:00:00Z"),
    });
  });

  it("recalls attributed guesses without shifting the source message time per fact", async () => {
    await publishRaw(
      "## 2026-05-24T07:00:00.000Z · Assistant\n\n" +
        'Message metadata: {"author_kind":"agent"}\n\n' +
        "I guessed you like coffee and suggested a latte.",
    );
    const statements = [
      "Assistant guessed the user likes coffee",
      "Assistant suggested a coffee drink with milk",
    ];
    const index = new SessionFactIndex({
      sql: indexSql,
      extract: async (batch) =>
        new Map(
          batch.map(({ window }) => [
            window.sha256,
            statements.map((what) => ({
              ...dog,
              what,
              who: "user",
              entities: ["user", "coffee"],
              fact_type: "assistant" as const,
            })),
          ]),
        ),
    });
    chunks.factIndex = index;
    expect(await index.syncAgent(identity.agent_id)).toMatchObject({
      facts: 2,
      failed: 0,
    });
    const hits = await chunks.searchFacts({ ...identity, query: "coffee" });
    expect(hits).toHaveLength(2);
    for (const statement of statements)
      expect(hits).toContainEqual(
        expect.objectContaining({
          text: `${statement} | Involving: user`,
          factType: "assistant",
          mentionedAt: "2026-05-24T07:00:00.000Z",
        }),
      );
  });

  it("extracts facts from Raw windows with message time and recalls them by keywords in the event window", async () => {
    await publishRaw(morning);
    expect(await facts.syncAgent(identity.agent_id)).toMatchObject({
      sources: 1,
      windows: 1,
      extracted: 1,
      facts: 1,
      failed: 0,
    });
    const [row] = await sql<
      {
        chunk_id: string;
        mentioned_at: Date;
        speaker: string;
        occurred_start: string;
      }[]
    >`
      SELECT chunk_id, mentioned_at, speaker, occurred_start::text FROM memory_index.session_facts`;
    expect(row).toMatchObject({ speaker: "Ann", occurred_start: "2026-04-01" });
    expect(new Date(row!.mentioned_at).toISOString()).toBe(
      "2026-05-24T01:00:00.000Z",
    );
    const [hit] = await chunks.searchFacts({
      ...identity,
      query: "which Adidas did I clean",
      event_from: "2026-04-01",
      event_to: "2026-04-30",
    });
    expect(hit).toMatchObject({
      text: shoesText,
      entities: ["user", "white Adidas"],
      occurredStart: "2026-04-01",
      mentionedAt: "2026-05-24T01:00:00.000Z",
      evidenceId: expect.stringMatching(/^raw_[a-f0-9]{16}_[a-f0-9]{16}$/u),
      sectionId: row!.chunk_id,
    });
  });

  it("lists only current, owned, precisely dated past events in the timeline", async () => {
    await publishRaw(morning);
    await facts.syncAgent(identity.agent_id);
    await sql`UPDATE memory_index.session_facts SET occurred_start = '2001-04-01', occurred_end = '2001-04-30', mentioned_at = '2001-05-24'`;
    expect(
      await readTimelineEvents("tenant_1", "human_1", "agent_1", sql),
    ).toEqual([]);
    await sql`UPDATE memory_index.session_facts SET occurred_end = occurred_start`;
    const events = await readTimelineEvents(
      "tenant_1",
      "human_1",
      "agent_1",
      sql,
    );
    expect(events).toEqual([
      expect.objectContaining({ day: "2001-04-01", title: shoesText }),
    ]);
    expect(
      await readTimelineEvents("tenant_1", "other", "agent_1", sql),
    ).toEqual([]);
    expect(
      await readTimelineEvents("other", "human_1", "agent_1", sql),
    ).toEqual([]);
    expect(
      await readTimelineEvents("tenant_1", "human_1", "other", sql),
    ).toEqual([]);
    await sql`UPDATE memory_index.session_facts SET mentioned_at = '2001-03-01'`;
    expect(
      await readTimelineEvents("tenant_1", "human_1", "agent_1", sql),
    ).toEqual([]);
    await sql`UPDATE memory_index.session_facts SET mentioned_at = '2001-05-24'`;
    await sql`UPDATE memory_index.sources SET state = 'failed'`;
    expect(
      await readTimelineEvents("tenant_1", "human_1", "agent_1", sql),
    ).toEqual([]);
  });

  it("recalls facts through alternates", async () => {
    await publishRaw(afternoon);
    await facts.syncAgent(identity.agent_id);
    expect(await chunks.searchFacts({ ...identity, query: "puppy" })).toEqual(
      [],
    );
    const hits = await chunks.searchFacts({
      ...identity,
      query: "puppy",
      alternates: ["Golden Retriever"],
    });
    expect(hits.map(({ text }) => text)).toEqual([dogText]);
  });

  it("ranks keyword facts inside the event window first and never adds others", async () => {
    await publishRaw(afternoon);
    await facts.syncAgent(identity.agent_id);
    const search = (window: { event_from?: string; event_to?: string }) =>
      chunks.searchFacts({ ...identity, query: "Max Adidas", ...window });
    // The shoe event happened in April; the dog fact was only mentioned in May.
    expect(
      (await search({ event_from: "2026-04-01", event_to: "2026-04-30" })).map(
        ({ text }) => text,
      ),
    ).toEqual([shoesText, dogText]);
    expect(
      (
        await chunks.searchFacts({
          ...identity,
          query: "Retriever",
          event_from: "2026-04-01",
          event_to: "2026-04-30",
        })
      ).map(({ text }) => text),
    ).toEqual([dogText]);
  });

  it("ranks facts by when they happened, not when they were told", async () => {
    const mail = async (id: string, date: string, body: string) => {
      const markdown = `# Trip\n\n- Provider: gmail\n- Message ID: \`${id}\`\n- Thread ID: \`${id}\`\n- Timestamp: ${date}T01:00:00Z\n- Direction: outbound\n- Class: self_sent\n\n${body}\n`;
      await chunks.indexDatabaseSource(
        documentRawSource({
          identity,
          documentId: `document_${id}`,
          textSourceKind: "file_version",
          textSourceId: `version_${id}`,
          title: "Trip",
          filename: `${id}.md`,
          mediaType: "text/markdown",
          originKind: "mail",
          date,
          markdown,
        }),
        markdown,
      );
    };
    // Told in April about March; June repeats the words but plans ahead.
    await mail("april", "2026-04-10", "We went on the Kyoto trip last month.");
    await mail(
      "june",
      "2026-06-02",
      "Kyoto trip ideas: another Kyoto trip, Kyoto trip budget.",
    );
    const fact = (what: string, occurred?: string): ExtractedFact => ({
      what,
      when: occurred ?? "N/A",
      where: "Kyoto",
      who: "Ann",
      why: "N/A",
      fact_kind: occurred ? "event" : "conversation",
      fact_type: "world",
      entities: ["Ann", "Kyoto"],
      ...(occurred ? { occurred_start: occurred, occurred_end: occurred } : {}),
    });
    await new SessionFactIndex({
      sql: indexSql,
      extract: async (batch) =>
        new Map(
          batch.map(({ window }) => [
            window.sha256,
            [
              window.text.includes("last month")
                ? fact("Ann went on a Kyoto trip", "2026-03-12")
                : fact("Ann plans another Kyoto trip"),
            ],
          ]),
        ),
    }).syncAgent(identity.agent_id);
    const lead = async (time: Record<string, string>) =>
      (
        await chunks.searchFacts({ ...identity, query: "Kyoto trip", ...time })
      )[0]?.text;
    const went = /went on a Kyoto trip/u;
    const plans = /plans another Kyoto trip/u;
    // Told in April, the trip happened in March.
    expect(
      await lead({ event_from: "2026-03-01", event_to: "2026-03-31" }),
    ).toMatch(went);
    // Something said in June happened on its day.
    expect(
      await lead({ event_from: "2026-06-01", event_to: "2026-06-30" }),
    ).toMatch(plans);
    // A mention in April does not count for an April event window.
    const april = await chunks.searchFacts({
      ...identity,
      query: "Kyoto trip",
      event_from: "2026-04-01",
      event_to: "2026-04-30",
    });
    const none = await chunks.searchFacts({ ...identity, query: "Kyoto trip" });
    expect(april.map(({ text }) => text)).toEqual(none.map(({ text }) => text));
    // Original chunks take no event vote: their order is the keyword order.
    const order = async (time: Record<string, string>) =>
      (await chunks.search({ ...identity, query: "Kyoto trip", ...time })).map(
        ({ sourceId }) => sourceId,
      );
    expect(
      await order({ event_from: "2026-03-01", event_to: "2026-03-31" }),
    ).toEqual(await order({}));
  });

  it("ranks facts by the recorded window and nudges them toward as_of", async () => {
    const mail = async (id: string, date: string, body: string) => {
      const markdown = `# Gift\n\n- Provider: gmail\n- Message ID: \`${id}\`\n- Thread ID: \`${id}\`\n- Timestamp: ${date}T01:00:00Z\n- Direction: outbound\n- Class: self_sent\n\n${body}\n`;
      await chunks.indexDatabaseSource(
        documentRawSource({
          identity,
          documentId: `document_${id}`,
          textSourceKind: "file_version",
          textSourceId: `version_${id}`,
          title: "Gift",
          filename: `${id}.md`,
          mediaType: "text/markdown",
          originKind: "mail",
          date,
          markdown,
        }),
        markdown,
      );
    };
    // A year apart; the first states it more fully, so it leads on keywords.
    await mail("first", "2025-05-20", "Clara's share for Ben's gift is 1,500.");
    await mail(
      "later",
      "2026-05-28",
      "Clara's share for Ben's gift is now 1,800.",
    );
    // Weaker matches give the fused list its usual depth.
    for (const day of ["01", "02", "03", "04", "05", "06"])
      await mail(`call${day}`, `2025-03-${day}`, "Clara called about lunch.");
    const share = (amount: string): ExtractedFact => ({
      what: `Clara's share for Ben's gift is ${amount}`,
      when: "N/A",
      where: "N/A",
      who: "Clara",
      why: "N/A",
      fact_kind: "conversation",
      fact_type: "world",
      entities: ["Clara", "Ben"],
    });
    await new SessionFactIndex({
      sql: indexSql,
      extract: async (batch) =>
        new Map(
          batch.map(({ window }) => [
            window.sha256,
            [
              window.text.includes("1,800")
                ? share("1,800")
                : window.text.includes("1,500")
                  ? share("1,500, the gift share")
                  : { ...share(""), what: "Clara called about lunch" },
            ],
          ]),
        ),
    }).syncAgent(identity.agent_id);
    const first = async (time: Record<string, string>) =>
      (
        await chunks.searchFacts({
          ...identity,
          query: "Clara share gift",
          ...time,
        })
      ).flatMap(({ text }) => text.match(/1,[58]00/u) ?? []);
    // Both stay; each time parameter only decides which leads.
    expect(await first({})).toEqual(["1,500", "1,800"]);
    expect(await first({ as_of: "2026-05-30" })).toEqual(["1,800", "1,500"]);
    expect(await first({ as_of: "2025-05-25" })).toEqual(["1,500", "1,800"]);
    expect(
      await first({ date_from: "2025-05-01", date_to: "2025-05-22" }),
    ).toEqual(["1,500", "1,800"]);
    expect(
      await first({ date_from: "2026-05-26", date_to: "2026-05-31" }),
    ).toEqual(["1,800", "1,500"]);
  });

  it("keeps Raw candidates identical whether fact recall is on or off", async () => {
    await publishRaw(afternoon);
    await facts.syncAgent(identity.agent_id);
    const input = {
      ...identity,
      agent_actor_id: "actor_1",
      query: "Max Golden Retriever white Adidas",
      event_from: "2026-04-01",
      event_to: "2026-04-30",
    };
    const withFacts = await searchRawSources("unused", input, chunks);
    chunks.factIndex = undefined;
    const withoutFacts = await searchRawSources("unused", input, chunks);
    expect(withFacts).toEqual(withoutFacts);
  });

  it("sends an Agent's pending windows to its owner's Runtime in batches", async () => {
    const other = { ...identity, agent_id: "agent_2" };
    await fs.mkdir(path.join(root, other.agent_id));
    await stageRaw(other, longDay);
    await chunks.syncAgent(other.agent_id);
    const batches: number[] = [];
    const owners: unknown[] = [];
    const batched = new SessionFactIndex({
      sql: indexSql,
      extract: async (batch, owner) => {
        batches.push(batch.length);
        owners.push(owner);
        return new Map(batch.map(({ window }) => [window.sha256, []]));
      },
    });
    expect((await batched.syncAgent(other.agent_id)).extracted).toBe(2);
    expect(batches).toEqual([2]);
    expect(owners).toEqual([
      {
        tenantId: other.tenant_id,
        ownerActorId: other.user_artifact_owner_actor_id,
      },
    ]);
  });

  it("stores a window that repeats within one source once", async () => {
    // One pasted message whose paragraphs repeat word for word: each ~2,800
    // character paragraph is its own extraction window with the same text.
    const paragraph =
      "The export job retried the same batch and printed the same warning again. "
        .repeat(38)
        .trim();
    await publishRaw(
      `## 2026-05-24T01:00:00.000Z · Ann\n\nI cleaned my white Adidas last month. Here is the log.\n\n${Array.from({ length: 4 }, () => paragraph).join("\n\n")}`,
    );
    const repeating = new SessionFactIndex({
      sql: indexSql,
      extract: async (batch) =>
        new Map(
          batch.map(({ window }) => [
            window.sha256,
            window.text.includes("white Adidas") ? [shoes] : [dog],
          ]),
        ),
    });
    const first = await repeating.syncAgent(identity.agent_id);
    expect(first.failed).toBe(0);
    const windows = await sql<{ window_sha256: string }[]>`
      SELECT window_sha256 FROM memory_index.session_fact_windows`;
    expect(windows.length).toBeLessThan(first.windows);
    expect(new Set(windows.map((row) => row.window_sha256)).size).toBe(
      windows.length,
    );
    // Every stored window carries the one fact its extraction returned.
    const stored = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM memory_index.session_facts`;
    expect(stored[0]!.n).toBe(windows.length);
    expect(first.extracted).toBe(windows.length);
    expect((await repeating.syncAgent(identity.agent_id)).extracted).toBe(0);
  });

  it("stores a fact whose model date is not a calendar day without that date", async () => {
    await publishRaw(morning);
    // "Some day in April" and a day past the month's end, as a model writes them.
    const dated = new SessionFactIndex({
      sql: indexSql,
      extract: async (batch) =>
        new Map(
          batch.map(({ window }) => [
            window.sha256,
            normalizeExtractedFacts({
              facts: [
                { ...shoes, occurred_start: "2026-04-00" },
                { ...shoes, occurred_end: "2026-04-31" },
              ],
            }),
          ]),
        ),
    });
    expect(await dated.syncAgent(identity.agent_id)).toMatchObject({
      extracted: 1,
      facts: 2,
      failed: 0,
    });
    expect(
      await sql<
        { occurred_start: string | null; occurred_end: string | null }[]
      >`
        SELECT occurred_start::text, occurred_end::text
        FROM memory_index.session_facts ORDER BY ordinal`,
    ).toEqual([
      { occurred_start: null, occurred_end: null },
      { occurred_start: "2026-04-01", occurred_end: "2026-04-01" },
    ]);
  });

  it("keeps the other windows when one window's facts cannot be stored", async () => {
    await publishRaw(
      ["First", "Second", "Third"]
        .map(
          (label, index) =>
            `## 2026-05-24T0${index + 1}:00:00.000Z · Ann\n\n${long(label)}\n`,
        )
        .join("\n"),
    );
    // A fact type the table refuses, as an extraction that skips
    // normalizeExtractedFacts could return it.
    const refused = {
      ...dog,
      fact_type: "opinion",
    } as unknown as ExtractedFact;
    let refuse = true;
    const partial = new SessionFactIndex({
      sql: indexSql,
      extract: async (batch) =>
        new Map(
          batch.map(({ window }) => [
            window.sha256,
            // The first window fails after one of its facts was written.
            refuse && window.text.includes("First") ? [dog, refused] : [dog],
          ]),
        ),
    });
    expect(await partial.syncAgent(identity.agent_id)).toMatchObject({
      windows: 2,
      extracted: 1,
      facts: 1,
      failed: 1,
    });
    expect(partial.failures().items).toMatchObject([
      { failed_windows: 1, last_error_kind: "unknown" },
    ]);
    // Nothing of the refused window stayed; the later window was stored.
    const stored = await sql<{ windows: number }[]>`
      SELECT count(DISTINCT window_sha256)::int AS windows
      FROM memory_index.session_facts`;
    expect(stored[0]!.windows).toBe(1);
    // Only the refused window is asked again.
    refuse = false;
    expect(await partial.syncAgent(identity.agent_id)).toMatchObject({
      extracted: 1,
      facts: 1,
      failed: 0,
    });
    expect(partial.failures().total).toBe(0);
  });

  it("publishes the good split and retries only the window with invalid output", async () => {
    await publishRaw(longDay);
    let rejectSecond = true;
    const partial = new SessionFactIndex({
      sql: indexSql,
      extract: (batch, owner) =>
        extractWindowBatch(batch, owner, (_spec, body) =>
          body({
            signal: new AbortController().signal,
            call: async ({ input }) => {
              const windows = batch.filter(({ window }) =>
                input.includes(window.sha256),
              );
              if (rejectSecond && windows.some(({ index }) => index === 1))
                throw new ModelCallError("invalid_output", "bad second window");
              return {
                model: "test",
                output: {
                  windows: windows.map(({ window }) => ({
                    window_sha256: window.sha256,
                    facts: window.text.includes("white Adidas") ? [shoes] : [],
                  })),
                },
              };
            },
            text: async () => {
              throw new Error("unused");
            },
            workspace: async () => {
              throw new Error("unused");
            },
          }),
        ),
    });
    expect(await partial.syncAgent(identity.agent_id)).toMatchObject({
      windows: 2,
      extracted: 1,
      facts: 1,
      failed: 1,
    });
    expect(partial.failures().items).toMatchObject([
      { failed_windows: 1, last_error_kind: "invalid_output" },
    ]);
    expect(
      await chunks.searchFacts({ ...identity, query: "Adidas" }),
    ).toMatchObject([{ text: shoesText }]);
    rejectSecond = false;
    expect(await partial.syncAgent(identity.agent_id)).toMatchObject({
      extracted: 1,
      facts: 0,
      failed: 0,
    });
    expect(partial.failures().total).toBe(0);
    expect((await partial.syncAgent(identity.agent_id)).extracted).toBe(0);
  });

  it("extracts only changed windows and re-binds kept facts to a new Raw version", async () => {
    await publishRaw(longDay);
    expect(await facts.syncAgent(identity.agent_id)).toMatchObject({
      windows: 2,
      extracted: 2,
      facts: 1,
    });
    // Unchanged content is never extracted twice.
    expect((await facts.syncAgent(identity.agent_id)).extracted).toBe(0);

    // A new message changes only the last window; the first keeps its fact.
    await publishRaw(
      `${longDay}\n\n## 2026-05-24T07:00:00.000Z · Ann\n\nMax is a Golden Retriever.\n`,
    );
    extracted.length = 0;
    expect(await facts.syncAgent(identity.agent_id)).toMatchObject({
      windows: 2,
      extracted: 1,
      facts: 1,
    });
    expect(extracted).toHaveLength(1);
    expect(extracted[0]).toContain("Golden Retriever");
    const bound = await sql<{ text: string }[]>`
      SELECT fact.text FROM memory_index.session_facts fact
      JOIN memory_index.sources source
        ON source.id = fact.source_id AND source.active_sha256 = fact.source_sha256
      JOIN memory_index.chunks chunk
        ON chunk.id = fact.chunk_id AND chunk.source_sha256 = fact.source_sha256
      ORDER BY fact.text`;
    expect(bound.map(({ text }) => text)).toEqual([
      "Max (user's dog) is a Golden Retriever | Involving: Max (user's dog)",
      shoesText,
    ]);
  });
  it("extracts mail by class and whole threads the Human replied to", async () => {
    const mail = async (
      id: string,
      cls: string,
      thread: string,
      extra = "",
    ) => {
      const markdown = `# ${id}\n\n- Provider: gmail\n- Message ID: \`${id}\`\n- Thread ID: \`${thread}\`\n- Timestamp: 2026-05-24T01:00:00Z\n- Direction: inbound\n- From: a@example.test\n- To: me@example.test\n- Cc: \n- Class: ${cls}\n\nBody of ${id}.\n${extra}`;
      const source = documentRawSource({
        identity,
        documentId: `document_${id}`,
        textSourceKind: "file_version",
        textSourceId: `version_${id}`,
        title: id,
        filename: `${id}.md`,
        mediaType: "text/markdown",
        originKind: "mail",
        date: "2026-05-24",
        markdown,
      });
      await chunks.indexDatabaseSource(source, markdown);
    };
    // A body line shaped like a Room message heading must not date the fact.
    await mail(
      "person",
      "direct_inbound",
      "t1",
      "\n## 2030-01-01T00:00:00.000Z · Alice\n\nI cleaned my white Adidas.\n",
    );
    await mail("notice", "system_notification", "t2");
    await mail("promo", "marketing", "t3");
    await mail("digest", "subscription", "t4");
    await mail("sent", "self_sent", "t4");
    await facts.syncAgent(identity.agent_id);
    const bodies = extracted.map((text) => text.match(/Body of (\w+)/u)?.[1]);
    // The digest joins because the Human replied in its thread; the promotion stays chunk-only.
    expect(bodies.sort()).toEqual(["digest", "notice", "person", "sent"]);
    const [stored] = await sql<
      { mentioned_at: Date; speaker: string | null }[]
    >`
      SELECT mentioned_at, speaker FROM memory_index.session_facts`;
    expect(stored).toEqual({
      mentioned_at: new Date("2026-05-24T00:00:00Z"),
      speaker: null,
    });
  });
  it("dates mail facts by the day the mail was sent", async () => {
    // Sent late on Jul 2 in California, already Jul 3 in the tests' time zone;
    // syncMyPagesChunkSources dates the source by this header, not the import.
    const markdown =
      "# Revised plan\n\n- Provider: gmail\n- Message ID: `m1`\n- Thread ID: `t1`\n- Timestamp: Thu, 2 Jul 2026 15:30:00 -0800\n- Direction: inbound\n- From: tom@example.test\n- Class: direct_inbound\n\nPlease send the revised plan next Tuesday.\n";
    await chunks.indexDatabaseSource(
      documentRawSource({
        identity,
        documentId: "document_mail",
        textSourceKind: "file_version",
        textSourceId: "version_mail",
        title: "Revised plan",
        filename: "gmail-message-1.md",
        mediaType: "text/markdown",
        originKind: "mail",
        date: "2026-07-03",
        markdown,
      }),
      markdown,
    );
    const messages: string[] = [];
    const dated = new SessionFactIndex({
      sql: indexSql,
      extract: async (batch) =>
        new Map(
          batch.map((item) => {
            messages.push(
              factUserMessage(
                item.window,
                item.index,
                item.total,
                item.eventDate,
                item.context,
              ),
            );
            return [item.window.sha256, []];
          }),
        ),
    });
    expect((await dated.syncAgent(identity.agent_id)).extracted).toBe(1);
    // "Next Tuesday" is resolved against the send day at local midnight.
    expect(messages[0]).toContain(
      "Event Date: Friday, July 03, 2026 (2026-07-03T00:00:00+08:00)",
    );
  });
});
