import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { promptRoot } from "../../src/memory/paths.js";
import type { MemoryModelChainRunner } from "../../src/memory/llm.js";
import {
  extractWindowBatch,
  FACT_BATCH_WINDOWS,
  factBatchKey,
  factUserMessage,
  factWindows,
  FACT_WINDOW_CHARS,
  normalizeExtractedFacts,
} from "../../src/memory/session-fact-extraction.js";
import { chunkSource } from "../../src/memory/search/chunks.js";
import {
  createRuntimeModelCall,
  ModelCallError,
  type ModelChain,
  type ModelChainSpec,
  type RuntimeModelGateway,
} from "../../src/runtime-model-call.js";

const message = (at: string, text: string) => `## ${at} · Ann\n\n${text}`;

// Han is its own detected script, so this pair must be Han text; code points
// keep the source file free of Han.
const HAN_SOURCE =
  "\u5468\u4e09\u548c\u5ba2\u6237\u786e\u8ba4\u4e86\u5408\u540c\uff0c\u4e0b\u5468\u4e00\u5f00\u59cb\u90e8\u7f72\u65b0\u7684\u8bb0\u5fc6\u68c0\u7d22\u670d\u52a1\u3002";
const HAN_FACT =
  "\u4e0b\u5468\u4e00\u5f00\u59cb\u90e8\u7f72\u8bb0\u5fc6\u68c0\u7d22\u670d\u52a1";
// Paraphrased Han summary sharing zero bigrams with HAN_SOURCE.
const HAN_PARAPHRASED_FACT =
  "\u56e2\u961f\u51b3\u5b9a\u4e8e\u4e8c\u96f6\u4e8c\u516d\u5e74\u5341\u4e8c\u6708\u4e0a\u7ebf\u5168\u65b0\u641c\u7d22\u7ec4\u4ef6";

describe("Session fact extraction", () => {
  it("uses Hindsight's concise prompt with an invented first example", async () => {
    const prompt = await fs.readFile(
      path.join(promptRoot, "facts", "fact-extraction.md"),
      "utf8",
    );
    expect(prompt).toContain(
      "Extract SIGNIFICANT facts from text. Be SELECTIVE",
    );
    expect(prompt).toContain("QUALITY OVER QUANTITY");
    // Hindsight's Example 1 overlapped a public benchmark and is replaced.
    expect(prompt).not.toMatch(/rooftop|married Sarah/u);
    expect(prompt).toContain("cello lessons");
  });

  it("groups consecutive chunks into windows of at most 3,000 characters", () => {
    const content = [1, 2, 3]
      .map((n) => message(`2026-05-24T0${n}:00:00.000Z`, `${n} `.repeat(650)))
      .join("\n\n");
    const windows = factWindows(chunkSource(content));
    expect(windows.length).toBeGreaterThan(1);
    expect(
      windows.every(
        (window) =>
          window.text.length <= FACT_WINDOW_CHARS || window.chunks.length === 1,
      ),
    ).toBe(true);
    expect(windows.flatMap((w) => w.chunks)).toHaveLength(
      chunkSource(content).length,
    );
  });

  it("builds Hindsight's user message", () => {
    expect(
      factUserMessage(
        { text: "Content here" },
        0,
        2,
        new Date("2024-03-14T09:00:00Z"),
        "Conversation session on 2024-03-14",
      ),
    ).toBe(
      "Extract facts from the following chunk.\n\nChunk: 1/2\nEvent Date: Thursday, March 14, 2024 (2024-03-14T17:00:00+08:00)\nContext: Conversation session on 2024-03-14\n\nContent:\nContent here",
    );
  });

  it("dates a message by the Human's day, not by UTC", () => {
    // 01:30 on Thursday in the tests' time zone is still Wednesday in UTC.
    expect(
      factUserMessage(
        { text: "See you tomorrow." },
        0,
        1,
        new Date("2024-03-13T17:30:00Z"),
        "",
      ),
    ).toContain(
      "Event Date: Thursday, March 14, 2024 (2024-03-14T01:30:00+08:00)",
    );
  });

  it("post-processes facts as Hindsight does", () => {
    const base = {
      when: "N/A",
      where: "",
      who: "user",
      why: "N/A",
      fact_type: "world",
      entities: ["user", 3, "./documents/" + "x".repeat(90) + ".html"],
    };
    expect(
      normalizeExtractedFacts({
        facts: [
          {
            ...base,
            what: "Likes tea",
            fact_kind: "conversation",
            occurred_start: "2024-01-01",
          },
          {
            ...base,
            what: "Ran a 5K",
            fact_kind: "event",
            occurred_start: "2024-03-10T08:00:00Z",
            occurred_end: null,
          },
          {
            ...base,
            what: "Moved house",
            fact_kind: "event",
            occurred_start: "2024-02-01",
            occurred_end: "2024-01-01",
          },
          { ...base, what: " ", fact_kind: "event" },
        ],
      }),
    ).toEqual([
      expect.objectContaining({
        what: "Likes tea",
        fact_kind: "conversation",
        where: "N/A",
        entities: ["user"],
      }),
      expect.objectContaining({
        what: "Ran a 5K",
        occurred_start: "2024-03-10",
        occurred_end: "2024-03-10",
      }),
      expect.objectContaining({
        what: "Moved house",
        occurred_end: "2024-02-01",
      }),
    ]);
    expect(
      normalizeExtractedFacts({
        facts: [{ ...base, what: "Likes tea", fact_kind: "conversation" }],
      })[0],
    ).not.toHaveProperty("occurred_start");
  });

  it("keeps only dates that are calendar days", () => {
    const base = {
      what: "Cleaned the sneakers",
      when: "April 2026",
      where: "N/A",
      who: "user",
      why: "N/A",
      fact_kind: "event",
      fact_type: "world",
      entities: [],
    };
    const dates = (occurred_start: string, occurred_end: string | null) => {
      const [fact] = normalizeExtractedFacts({
        facts: [{ ...base, occurred_start, occurred_end }],
      });
      return [fact!.what, fact!.occurred_start, fact!.occurred_end];
    };
    // A day that does not exist gives a fact without dates, not a lost fact.
    for (const start of [
      "2026-04-00",
      "2026-00-00",
      "2026-13-01",
      "2026-02-30",
      "0000-01-01",
    ])
      expect(dates(start, "2026-04-30")).toEqual([
        base.what,
        undefined,
        undefined,
      ]);
    // An end that does not exist falls back to the start.
    expect(dates("2026-04-01", "2026-04-31")).toEqual([
      base.what,
      "2026-04-01",
      "2026-04-01",
    ]);
    expect(dates("2024-02-29", "2024-03-01T08:00:00Z")).toEqual([
      base.what,
      "2024-02-29",
      "2024-03-01",
    ]);
  });

  const fact = (what: string) => ({
    what,
    when: "N/A",
    where: "N/A",
    who: "Ann",
    why: "N/A",
    fact_kind: "conversation",
    occurred_start: null,
    occurred_end: null,
    fact_type: "world",
    entities: [],
  });
  const owner = { tenantId: "tenant_1", ownerActorId: "human_1" };
  const batchOf = (...texts: string[]) =>
    texts.map((text, index) => ({
      window: factWindows(
        chunkSource(
          message(
            `2026-05-24T${String(index + 1).padStart(2, "0")}:00:00.000Z`,
            text,
          ),
        ),
      )[0]!,
      index,
      total: texts.length,
      eventDate: undefined,
      context: "none",
    }));
  type RequestArgs = Parameters<ModelChain["call"]>[0];
  const unused = () => Promise.reject(new Error("unused chain call"));
  /** Runs the chain body against handler, recording each chain's spec. */
  const chainOf =
    (
      handler: (args: RequestArgs) => Promise<Record<string, unknown>>,
      specs: ModelChainSpec[] = [],
    ): MemoryModelChainRunner =>
    (spec, body) => {
      specs.push(spec);
      return body({
        signal: new AbortController().signal,
        call: async (args) => {
          const output = await handler(args);
          const problem = await args.validate?.(output);
          if (problem) throw new ModelCallError("invalid_output", problem);
          return { output, model: "test" };
        },
        text: unused,
        workspace: unused,
      });
    };

  it("sends speaker and uncertainty rules with the Room evidence", async () => {
    const batch = batchOf(
      'Message metadata: {"author_kind":"agent"}\n\nI suspect you prefer dark mode.',
    );
    const requests: RequestArgs[] = [];
    await extractWindowBatch(
      batch,
      owner,
      chainOf(async (request) => {
        requests.push(request);
        return {
          windows: [{ window_sha256: batch[0]!.window.sha256, facts: [] }],
        };
      }),
    );
    expect(requests).toHaveLength(1);
    const { instructions, input } = requests[0]!;
    expect(instructions).toContain('identify the speaker in "what"');
    expect(instructions).toContain("unless the user confirms it");
    expect(instructions).toContain(
      "The uploader is not necessarily the author",
    );
    expect(instructions).toContain("infer the speaker from nearby turns");
    expect(instructions).toContain("only one speaker");
    expect(instructions).toContain('unknown speaker in both "what" and "who"');
    expect(input).toContain('"author_kind":"agent"');
    expect(input).toContain("I suspect you prefer dark mode.");
  });

  it("asks once for a window that repeats within a batch", async () => {
    const [window] = batchOf(
      "Ann volunteers at the youth center every weekend.",
    );
    const batch = [window!, { ...window!, index: 1 }];
    const requests: RequestArgs[] = [];
    const request = async (args: RequestArgs) => {
      requests.push(args);
      return {
        windows: [
          {
            window_sha256: window!.window.sha256,
            facts: [fact("Ann volunteers")],
          },
        ],
      };
    };
    const facts = await extractWindowBatch(batch, owner, chainOf(request));
    const schema = requests[0]!.outputSchema as {
      properties: {
        windows: {
          maxItems: number;
          items: { properties: { window_sha256: Record<string, unknown> } };
        };
      };
    };
    expect(schema.properties.windows.maxItems).toBe(FACT_BATCH_WINDOWS);
    expect(schema.properties.windows.items.properties.window_sha256).toEqual({
      type: "string",
      minLength: 1,
    });
    expect(
      requests[0]!.input.split(
        `=== window_sha256: ${window!.window.sha256} ===`,
      ),
    ).toHaveLength(2);
    expect(facts.get(window!.window.sha256)?.map(({ what }) => what)).toEqual([
      "Ann volunteers",
    ]);
  });

  it("extracts a batch of windows in one call keyed by window_sha256", async () => {
    const batch = batchOf(
      "Ann volunteers at the youth center every weekend.",
      "Ann adopted a Golden Retriever named Max.",
      "Ann plans a trip to Kyoto in April.",
    );
    const requests: RequestArgs[] = [];
    const request = async (args: RequestArgs) => {
      requests.push(args);
      return {
        windows: [
          {
            window_sha256: batch[1]!.window.sha256,
            facts: [fact("Ann adopted Max")],
          },
          {
            window_sha256: batch[0]!.window.sha256,
            facts: [fact("Ann volunteers")],
          },
        ],
      };
    };
    const specs: ModelChainSpec[] = [];
    const facts = await extractWindowBatch(
      batch,
      owner,
      chainOf(request, specs),
    );
    // One chain per batch, named by its windows in any order.
    expect(specs).toEqual([
      { kind: "memory", owner, key: factBatchKey(batch) },
    ]);
    expect(factBatchKey([...batch].reverse())).toBe(factBatchKey(batch));
    expect(factBatchKey(batch)).toMatch(/^memory\.facts:[a-f0-9]{64}$/u);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      step: "first",
      schemaName: "fact_extraction",
      effort: "low",
    });
    for (const item of batch)
      expect(requests[0]!.input).toContain(
        `=== window_sha256: ${item.window.sha256} ===`,
      );
    const schema = requests[0]!.outputSchema as {
      properties: {
        windows: {
          maxItems: number;
          items: { properties: { window_sha256: Record<string, unknown> } };
        };
      };
    };
    expect(schema.properties.windows.maxItems).toBe(FACT_BATCH_WINDOWS);
    expect(schema.properties.windows.items.properties.window_sha256).toEqual({
      type: "string",
      minLength: 1,
    });
    expect(facts.get(batch[0]!.window.sha256)?.map(({ what }) => what)).toEqual(
      ["Ann volunteers"],
    );
    expect(facts.get(batch[1]!.window.sha256)?.map(({ what }) => what)).toEqual(
      ["Ann adopted Max"],
    );
    // A window the answer left out is extracted again by the next sync.
    expect(facts.has(batch[2]!.window.sha256)).toBe(false);
  });

  it("keeps paraphrased summaries and minority-script verbatim facts in a single call without drift retries", async () => {
    const minorityVerbatim =
      "Internationalization documentation requires comprehensive reorganization.";
    const mixedWindow = `${HAN_SOURCE}${HAN_SOURCE} ${minorityVerbatim}`;
    const batch = batchOf(HAN_SOURCE, mixedWindow);
    const [hanSha, mixedSha] = batch.map((item) => item.window.sha256);
    const steps: string[] = [];
    const request = async ({ step }: RequestArgs) => {
      steps.push(step);
      return {
        windows: [
          {
            window_sha256: hanSha,
            facts: [fact(HAN_PARAPHRASED_FACT), fact(HAN_FACT)],
          },
          {
            window_sha256: mixedSha,
            facts: [fact(minorityVerbatim)],
          },
        ],
      };
    };
    const facts = await extractWindowBatch(batch, owner, chainOf(request));
    expect(steps).toEqual(["first"]);
    expect(facts.get(hanSha!)?.map(({ what }) => what)).toEqual([
      HAN_PARAPHRASED_FACT,
      HAN_FACT,
    ]);
    expect(facts.get(mixedSha!)?.map(({ what }) => what)).toEqual([
      minorityVerbatim,
    ]);
  });

  it("retries a batch whose answer stays invalid as two halves", async () => {
    const batch = batchOf("part 1", "part 2");
    const calls: string[] = [];
    const steps: string[] = [];
    let running = 0;
    let mostRunning = 0;
    const request = async ({ input: user, step }: RequestArgs) => {
      calls.push(user);
      steps.push(step);
      running += 1;
      mostRunning = Math.max(mostRunning, running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running -= 1;
      if (user.includes("part 1") && user.includes("part 2"))
        throw new ModelCallError("invalid_output", "not valid JSON");
      const item = batch.find(({ window }) => user.includes(window.sha256))!;
      return {
        windows: [
          {
            window_sha256: item.window.sha256,
            facts: [fact(user.includes("part 1") ? "First" : "Second")],
          },
        ],
      };
    };
    const facts = await extractWindowBatch(batch, owner, chainOf(request));
    expect(
      [...facts.values()]
        .flat()
        .map(({ what }) => what)
        .sort(),
    ).toEqual(["First", "Second"]);
    expect(calls).toHaveLength(3);
    // The halves are steps of the same chain, not chains of their own, and the
    // chain runs them one after the other.
    expect(steps).toEqual(["first", "split-0", "split-1"]);
    expect(mostRunning).toBe(1);
  });

  it("rejects hallucinated or oversized window_sha256 batches via validate and splits", async () => {
    const batch = batchOf("part 1", "part 2");
    const steps: string[] = [];
    const request = async ({ input: user, step }: RequestArgs) => {
      steps.push(step);
      if (user.includes("part 1") && user.includes("part 2")) {
        return {
          windows: [
            { window_sha256: "truncated-sha", facts: [fact("Invented")] },
          ],
        };
      }
      const item = batch.find(({ window }) => user.includes(window.sha256))!;
      return {
        windows: [
          {
            window_sha256: item.window.sha256,
            facts: [fact(user.includes("part 1") ? "First" : "Second")],
          },
        ],
      };
    };
    const facts = await extractWindowBatch(batch, owner, chainOf(request));
    expect(steps).toEqual(["first", "split-0", "split-1"]);
    expect(
      [...facts.values()]
        .flat()
        .map(({ what }) => what)
        .sort(),
    ).toEqual(["First", "Second"]);
  });

  it.each([0, 2])(
    "keeps valid siblings when split window %i stays invalid",
    async (bad) => {
      const batch = batchOf("First", "Second", "Third", "Fourth");
      const invalid = batch[bad]!.window.sha256;
      const facts = await extractWindowBatch(
        batch,
        owner,
        chainOf(async ({ input }) => {
          if (input.includes(invalid))
            throw new ModelCallError("invalid_output", "not valid JSON");
          return {
            windows: batch
              .filter(({ window }) => input.includes(window.sha256))
              .map(({ window, index }) => ({
                window_sha256: window.sha256,
                facts: index === 1 ? [] : [fact(String(index))],
              })),
          };
        }),
      );
      expect([...facts.keys()]).toEqual(
        batch
          .filter((_, index) => index !== bad)
          .map(({ window }) => window.sha256),
      );
      expect(facts.get(batch[1]!.window.sha256)).toEqual([]);
    },
  );

  it("still rejects a batch when neither half produced valid output", async () => {
    const invalid = new ModelCallError("invalid_output", "not valid JSON");
    await expect(
      extractWindowBatch(
        batchOf("first", "second"),
        owner,
        chainOf(async () => {
          throw invalid;
        }),
      ),
    ).rejects.toBe(invalid);
  });

  // Exercise the real correction loop. A fake chain cannot count model attempts.
  const runtime = (invokeModel: RuntimeModelGateway["invokeModel"]) =>
    createRuntimeModelCall({
      placements: async () => [
        {
          ...owner,
          agentId: "agent",
          computerId: "computer",
          runtimeType: "pi",
        },
      ],
      gateway: {
        invokeModel,
        supportsModelInvoke: () => true,
        runtimeModels: () => [],
        acquireModelCall: async () => ({
          release() {},
          borrow: () => ({ release() {} }),
          suspend() {},
          resume: async () => {},
        }),
      },
    });

  it("corrects only the original fact batch when every answer is invalid", async () => {
    const batch = batchOf(
      ...Array.from({ length: FACT_BATCH_WINDOWS }, (_, i) => String(i)),
    );
    const attempts: string[] = [];
    const model = runtime(async (_, { queue }) => {
      attempts.push(queue.key.split("/").at(-1)!);
      return { outcome: "completed", text: "bad response", duration_ms: 1 };
    });
    await expect(
      extractWindowBatch(batch, owner, model.chain),
    ).rejects.toMatchObject({ kind: "invalid_output" });
    expect(attempts.slice(0, 3)).toEqual(["first", "first", "first"]);
    expect(attempts).toHaveLength(11);
    expect(new Set(attempts).size).toBe(9);
  });

  it.each([
    { capacity: 4, attempts: 11 },
    { capacity: 2, attempts: 17 },
  ])(
    "keeps invalid-output splits bounded across overflows at capacity $capacity",
    async ({ capacity, attempts }) => {
      const batch = batchOf(...Array.from({ length: 16 }, (_, i) => String(i)));
      let calls = 0;
      const model = runtime(async (_, { input }) => {
        calls++;
        const items = batch.filter(({ window }) =>
          input.includes(window.sha256),
        );
        if (items.length > capacity)
          return { outcome: "context_too_long", duration_ms: 1 };
        return { outcome: "completed", text: "bad response", duration_ms: 1 };
      });
      await expect(
        extractWindowBatch(batch, owner, model.chain),
      ).rejects.toMatchObject({ kind: "invalid_output" });
      expect(calls).toBe(attempts);
    },
  );

  it.each(["invalid_output", "context_too_long"])(
    "splits oversized inputs immediately after the first half fails with %s",
    async (failure) => {
      const batch = batchOf("first", "second", "third", "fourth");
      const calls: number[][] = [];
      const model = runtime(async (_, { input }) => {
        const items = batch.filter(({ window }) =>
          input.includes(window.sha256),
        );
        calls.push(items.map(({ index }) => index));
        if (
          failure === "invalid_output" &&
          items.every(({ index }) => index < 2)
        )
          return { outcome: "completed", text: "{}", duration_ms: 1 };
        if (items.length > 1 || items[0]!.index < 2)
          return { outcome: "context_too_long", duration_ms: 1 };
        return {
          outcome: "completed",
          text: JSON.stringify({
            windows: [{ window_sha256: items[0]!.window.sha256, facts: [] }],
          }),
          duration_ms: 1,
        };
      });
      const facts = await extractWindowBatch(batch, owner, model.chain);
      expect(calls).toEqual([[0, 1, 2, 3], [0, 1], [0], [1], [2, 3], [2], [3]]);
      expect([...facts.keys()]).toEqual(
        batch.slice(2).map(({ window }) => window.sha256),
      );
    },
  );

  it("stops at one distinct window when repeated input exceeds the context", async () => {
    const [item] = batchOf("repeated");
    let calls = 0;
    const model = runtime(async () => {
      calls++;
      return { outcome: "context_too_long", duration_ms: 1 };
    });
    await expect(
      extractWindowBatch(
        Array.from({ length: FACT_BATCH_WINDOWS }, () => item!),
        owner,
        model.chain,
      ),
    ).rejects.toMatchObject({ runtimeOutcome: "context_too_long" });
    expect(calls).toBe(1);
  });

  it("does not split unrelated invalid requests", async () => {
    const error = new ModelCallError("invalid_request", "invalid request");
    const steps: string[] = [];
    await expect(
      extractWindowBatch(
        batchOf("first", "second"),
        owner,
        chainOf(async ({ step }) => {
          steps.push(step);
          throw error;
        }),
      ),
    ).rejects.toBe(error);
    expect(steps).toEqual(["first"]);
  });

  it("still tries a healthy second half after the entire first half fails", async () => {
    const batch = batchOf("first", "second", "third", "fourth");
    const result = await extractWindowBatch(
      batch,
      owner,
      chainOf(async ({ step }) => {
        if (step !== "split-1")
          throw new ModelCallError("invalid_output", "unreadable");
        return {
          windows: batch.slice(2).map(({ window }) => ({
            window_sha256: window.sha256,
            facts: [],
          })),
        };
      }),
    );
    expect([...result.keys()]).toEqual(
      batch.slice(2).map(({ window }) => window.sha256),
    );
  });

  it.each(["split-0", "split-1"])(
    "preserves the error from %s when the other half omits every window",
    async (stepWithError) => {
      const invalid = new ModelCallError("invalid_output", "invalid leaf");
      await expect(
        extractWindowBatch(
          batchOf("first", "second"),
          owner,
          chainOf(async ({ step }) => {
            if (step === "first")
              throw new ModelCallError("invalid_output", "split required");
            if (step === stepWithError) throw invalid;
            return { windows: [] };
          }),
        ),
      ).rejects.toBe(invalid);
    },
  );

  it("propagates an offline failure during a split", async () => {
    const offline = new ModelCallError("computer_offline", "offline");
    await expect(
      extractWindowBatch(
        batchOf("first", "second"),
        owner,
        chainOf(async ({ step }) => {
          if (step === "first")
            throw new ModelCallError("invalid_output", "invalid");
          throw offline;
        }),
      ),
    ).rejects.toBe(offline);
  });

  it("lets an offline Computer fail the batch so every window waits", async () => {
    const offline = new ModelCallError("computer_offline", "offline");
    await expect(
      extractWindowBatch(
        batchOf("part 1", "part 2"),
        owner,
        chainOf(async () => {
          throw offline;
        }),
      ),
    ).rejects.toBe(offline);
  });
});
