import { describe, expect, it } from "vitest";

import {
  advancePendingCard,
  channelChunks,
  channelIdempotencyKey,
  channelPlainText,
  channelText,
  DEFAULT_CHANNEL_PAIRED_GREETING,
  formatChannelPairedGreeting,
  formatPendingCard,
  formatUnsupportedCardNotice,
  isCardPlaceholderMessage,
  isReachableExternalUrl,
  matchQuotedRoomMessage,
  parseAtxHeading,
  parseNumberedAnswer,
  readBoundedBytes,
} from "./channel-bridge.js";

describe("channelPlainText", () => {
  it("strips markdown markers while preserving code and links", () => {
    const md = [
      "## Weekly Plan",
      "",
      "- Ship **WeChat** via `iLink`",
      "- Read [docs](https://example.com/docs)",
      "",
      "```ts",
      "const **keep** = 1;",
      "```",
    ].join("\n");

    expect(channelPlainText(md)).toBe(
      [
        "Weekly Plan",
        "",
        "- Ship WeChat via iLink",
        "- Read docs (https://example.com/docs)",
        "",
        "const **keep** = 1;",
      ].join("\n"),
    );

    expect(channelPlainText(md, { includeLinkUrls: false })).toContain(
      "- Read docs",
    );
    expect(channelPlainText(md, { includeLinkUrls: false })).not.toContain(
      "https://example.com/docs",
    );
  });

  it("preserves inline triple-backtick code spans and handles long unmatched emphasis linearly", () => {
    expect(channelPlainText("```npm test``` failed\n**Next** step")).toBe(
      "npm test failed\nNext step",
    );

    const pathological = "**a ".repeat(12_500);
    const started = performance.now();
    const out = channelPlainText(pathological);
    expect(out.length).toBeGreaterThan(40_000);
    expect(performance.now() - started).toBeLessThan(200);
  });
});

// A quadratic regex needs seconds on a 200 KB line; linear matching needs
// milliseconds, so the generous budget only fails on super-linear backtracking.
const ADVERSARIAL_LINES = [
  "x" + "`".repeat(200_000) + "a",
  "[a".repeat(100_000),
  "[a](".repeat(50_000),
  "[a](<".repeat(40_000),
  "**a ".repeat(50_000),
  "# a" + " ".repeat(200_000) + "a",
];

describe("inline Markdown stays linear on adversarial lines", () => {
  it.each(ADVERSARIAL_LINES.map((line) => [line.slice(0, 6), line]))(
    "channelPlainText(%j...)",
    (_label, line) => {
      const start = performance.now();
      channelPlainText(line);
      expect(performance.now() - start).toBeLessThan(1_000);
    },
  );

  it("parses ATX headings and only trims a whitespace-separated closing run", () => {
    expect(parseAtxHeading("## Title ##")).toEqual({ level: 2, text: "Title" });
    expect(parseAtxHeading("### C# notes")).toEqual({
      level: 3,
      text: "C# notes",
    });
    expect(parseAtxHeading("# Issue #42")).toEqual({
      level: 1,
      text: "Issue #42",
    });
    expect(parseAtxHeading("# Issue #")).toEqual({ level: 1, text: "Issue" });
    expect(parseAtxHeading("#hashtag")).toBeUndefined();
    expect(parseAtxHeading("####### seven")).toBeUndefined();
    expect(channelPlainText("  ## Plan ##  ")).toBe("Plan");
  });

  it("keeps links with balanced parentheses, angle-bracket URLs, and multi-backtick code", () => {
    expect(
      channelPlainText(
        "See [Kyoto](https://en.wikipedia.org/wiki/Kyoto_(city)) now",
      ),
    ).toBe("See Kyoto (https://en.wikipedia.org/wiki/Kyoto_(city)) now");
    expect(channelPlainText("Open [docs](<https://example.com/a b>)")).toBe(
      "Open docs (https://example.com/a b)",
    );
    expect(channelPlainText("Run ``npm test`` and **ship** it")).toBe(
      "Run npm test and ship it",
    );
    expect(channelPlainText("Run `` echo `hi` `` and **keep**")).toBe(
      "Run echo `hi` and keep",
    );
    expect(channelPlainText("Keep ` ` and ``   `` and ` a` and ``foo`")).toBe(
      "Keep   and     and  a and ``foo`",
    );
  });

  it("handles alternating backtick runs in linear time without quadratic scanning", () => {
    const line = "` `` ".repeat(25_000);
    const start = performance.now();
    channelPlainText(line);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

describe("channelChunks", () => {
  it("splits on paragraph and sentence boundaries without cutting emoji graphemes", () => {
    const emoji = "\u{1F468}\u200D\u{1F4BB}";
    const chunks = channelChunks(`${emoji}${emoji}${emoji}`, 6);
    expect(chunks.join("")).toBe(`${emoji}${emoji}${emoji}`);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(6);
      expect(() => encodeURIComponent(chunk)).not.toThrow();
    }

    const skinTone = channelChunks("abc\u{1F468}\u{1F3FB}def", 5);
    expect(skinTone).toEqual(["abc", "\u{1F468}\u{1F3FB}d", "ef"]);

    const oversizedGrapheme = channelChunks(
      "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}",
      4,
    );
    for (const chunk of oversizedGrapheme) {
      expect(() => encodeURIComponent(chunk)).not.toThrow();
    }

    const paragraphs = channelText("First paragraph.\n\nSecond paragraph.", 20);
    expect(paragraphs).toEqual(["First paragraph.", "Second paragraph."]);

    const nanChunks = channelChunks("alpha\nbeta", Number.NaN);
    expect(nanChunks.length).toBeGreaterThan(1);
    for (const chunk of nanChunks) {
      expect(chunk.length).toBe(1);
    }
    expect(channelChunks("alpha beta", Number.POSITIVE_INFINITY)).toEqual([
      "alpha beta",
    ]);

    const pairAtOne = channelChunks("\u{1F600}\u{1F600}", 1);
    expect(pairAtOne).toEqual(["\u{1F600}", "\u{1F600}"]);
    for (const chunk of pairAtOne) {
      expect(() => encodeURIComponent(chunk)).not.toThrow();
    }

    expect(channelChunks("ab", 0)).toEqual(["a", "b"]);
    expect(channelChunks("ab", Number.NEGATIVE_INFINITY)).toEqual(["a", "b"]);
    const zwjAtOne = channelChunks("\u{1F468}\u200D\u{1F4BB}", 1);
    for (const chunk of zwjAtOne) {
      expect(() => encodeURIComponent(chunk)).not.toThrow();
    }
  });
});

describe("parseNumberedAnswer", () => {
  it("parses valid radio and checkbox replies and rejects invalid ones", () => {
    expect(parseNumberedAnswer("2", "radio", 3)).toEqual([2]);
    expect(parseNumberedAnswer("1, 3", "checkbox", 3)).toEqual([1, 3]);
    expect(parseNumberedAnswer("1,2", "radio", 3)).toBeUndefined();
    expect(parseNumberedAnswer("1,1", "checkbox", 3)).toBeUndefined();
    expect(parseNumberedAnswer("0", "radio", 3)).toBeUndefined();
    expect(parseNumberedAnswer("4", "radio", 3)).toBeUndefined();
    expect(parseNumberedAnswer("hello", "radio", 3)).toBeUndefined();
    expect(parseNumberedAnswer("999", "radio", Number.NaN)).toBeUndefined();
    expect(
      parseNumberedAnswer("999", "radio", Number.POSITIVE_INFINITY),
    ).toBeUndefined();
    expect(parseNumberedAnswer("1", "radio", 1.5)).toBeUndefined();
  });
});

describe("channelIdempotencyKey", () => {
  it("produces contract-safe keys and prevents unsafe-char and long-ID collisions", () => {
    const key = channelIdempotencyKey("wechat", "1234567890123456789");
    expect(key).toBe("im:wechat:1234567890123456789");
    expect(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(key)).toBe(true);
    const shortKey = channelIdempotencyKey("wx", "1");
    expect(shortKey.length).toBeGreaterThanOrEqual(8);
    expect(shortKey).toMatch(/^im:wx:h:[0-9a-f]{32}$/);

    // Distinct IDs differing only by unsafe characters never collide.
    const slashKey = channelIdempotencyKey("wechat", "a/b");
    const queryKey = channelIdempotencyKey("wechat", "a?b");
    const dashKey = channelIdempotencyKey("wechat", "a-b");
    expect(slashKey).toMatch(/^im:wechat:h:[0-9a-f]{32}$/);
    expect(queryKey).toMatch(/^im:wechat:h:[0-9a-f]{32}$/);
    expect(dashKey).toBe("im:wechat:a-b");
    expect(new Set([slashKey, queryKey, dashKey]).size).toBe(3);

    // Explicit `h:` prefix cannot collide with a hashed digest namespace.
    const rawDigest = slashKey.slice("im:wechat:h:".length);
    expect(channelIdempotencyKey("wechat", `h:${rawDigest}`)).not.toBe(
      slashKey,
    );

    const sharedPrefix = "a".repeat(140);
    const longA = channelIdempotencyKey("wechat", `${sharedPrefix}-1`);
    const longB = channelIdempotencyKey("wechat", `${sharedPrefix}-2`);
    expect(longA.length).toBeLessThanOrEqual(128);
    expect(longB.length).toBeLessThanOrEqual(128);
    expect(longA).not.toBe(longB);
  });
});

describe("multi-question, Other, and approval cards", () => {
  it("steps through multi-question cards and accepts both numbered and Other answers", () => {
    const formatted = formatPendingCard(
      {
        kind: "question",
        status: "pending",
        title: "Trip Deck",
        decision_id: "dec_multi",
        version: 1,
        decision_owner: { id: "act_h" },
        question: {
          questions: [
            {
              id: "q1",
              prompt: "Audience?",
              input: "radio",
              options: [
                { id: "o1", label: "Friends" },
                { id: "o2", label: "Team" },
              ],
            },
            {
              id: "q2",
              prompt: "Slide count?",
              input: "radio",
              options: [
                { id: "s1", label: "5 slides" },
                { id: "s2", label: "10 slides" },
              ],
            },
            {
              id: "q3",
              prompt: "Extras?",
              input: "checkbox",
              options: [
                { id: "e1", label: "Map" },
                { id: "e2", label: "Budget" },
              ],
            },
          ],
        },
      },
      "act_h",
    );
    expect(formatted?.text).toContain("Trip Deck (1/3)");
    expect(formatted?.text).toContain("1. Friends");

    const step1 = advancePendingCard(formatted!.state, "1");
    expect(step1.action).toBe("next_question");
    if (step1.action !== "next_question") throw new Error("expected step");
    expect(step1.nextPrompt).toContain("Trip Deck (2/3)");

    // Custom "Other..." text for question 2
    const step2 = advancePendingCard(step1.nextState, "Around 8 slides");
    expect(step2.action).toBe("next_question");
    if (step2.action !== "next_question") throw new Error("expected step");
    expect(step2.nextPrompt).toContain("Trip Deck (3/3)");

    // Checkbox multiple numbers for question 3
    const done = advancePendingCard(step2.nextState, "1, 2");
    expect(done).toEqual({
      action: "submit_question",
      decisionId: "dec_multi",
      version: 1,
      answers: {
        q1: "o1",
        q2: "Around 8 slides",
        q3: ["e1", "e2"],
      },
    });
  });

  it("formats approval cards and resolves approve/deny or passes through chat", () => {
    const formatted = formatPendingCard(
      {
        kind: "runtime_permission",
        status: "pending",
        title: "Run shell script",
        decision_id: "dec_perm",
        version: 4,
        decision_owner: { id: "act_h" },
        runtime_permission: {
          rationale: "Exports slides to PDF",
          tool: "shell",
        },
      },
      "act_h",
    );
    expect(formatted?.text).toContain("Run shell script");
    expect(formatted?.text).toContain("Exports slides to PDF");
    expect(formatted?.text).toContain("1. Approve");
    expect(formatted?.text).toContain("2. Deny");

    expect(advancePendingCard(formatted!.state, "1")).toEqual({
      action: "decide_approval",
      decisionId: "dec_perm",
      version: 4,
      decision: "approve",
    });
    expect(advancePendingCard(formatted!.state, "2")).toEqual({
      action: "decide_approval",
      decisionId: "dec_perm",
      version: 4,
      decision: "deny",
    });
    expect(advancePendingCard(formatted!.state, "what does it run?")).toEqual({
      action: "passthrough",
    });
  });

  it("rejects malformed decision cards and preserves surrogate pairs when truncating checkbox free text", () => {
    const baseQuestionCard = {
      kind: "question",
      status: "pending",
      title: "Pick",
      decision_id: "dec_1",
      version: 1,
      decision_owner: { id: "act_h" },
      question: {
        questions: [
          {
            id: "q1",
            prompt: "Choose",
            input: "checkbox",
            options: [{ id: "o1", label: "One" }],
          },
        ],
      },
    };

    expect(
      formatPendingCard(
        {
          ...baseQuestionCard,
          question: {
            questions: [
              {
                id: "q1",
                prompt: undefined as unknown as string,
                input: "radio",
                options: [{ id: "o1", label: "One" }],
              },
            ],
          },
        },
        "act_h",
      ),
    ).toBeUndefined();
    expect(
      formatPendingCard({ ...baseQuestionCard, version: 0 }, "act_h"),
    ).toBeUndefined();
    expect(
      formatPendingCard({ ...baseQuestionCard, version: 1.5 }, "act_h"),
    ).toBeUndefined();
    expect(
      formatPendingCard({ ...baseQuestionCard, version: -1 }, "act_h"),
    ).toBeUndefined();
    expect(
      formatPendingCard({ ...baseQuestionCard, title: "   " }, "act_h"),
    ).toBeUndefined();
    expect(
      formatPendingCard({ ...baseQuestionCard, decision_id: "   " }, "act_h"),
    ).toBeUndefined();
    expect(
      formatPendingCard(
        {
          ...baseQuestionCard,
          question: {
            questions: [
              {
                id: "   ",
                prompt: "Choose",
                input: "checkbox",
                options: [{ id: "o1", label: "One" }],
              },
            ],
          },
        },
        "act_h",
      ),
    ).toBeUndefined();
    expect(
      formatPendingCard(
        {
          ...baseQuestionCard,
          question: {
            questions: [
              {
                id: "q1",
                prompt: "Choose",
                input: "checkbox",
                options: [{ id: " ", label: "One" }],
              },
            ],
          },
        },
        "act_h",
      ),
    ).toBeUndefined();
    expect(
      formatPendingCard(
        {
          ...baseQuestionCard,
          question: {
            questions: [
              {
                id: "q1",
                prompt: "Choose",
                input: "checkbox",
                options: [{ id: "o1", label: "  " }],
              },
            ],
          },
        },
        "act_h",
      ),
    ).toBeUndefined();

    const valid = formatPendingCard(baseQuestionCard, "act_h");
    expect(valid).toBeDefined();
    const borderReply = `${"a".repeat(199)}\u{1F600}tail`;
    const result = advancePendingCard(valid!.state, borderReply);
    expect(result.action).toBe("submit_question");
    if (result.action !== "submit_question") throw new Error("expected submit");
    const saved = (result.answers.q1 as string[])[0]!;
    expect(saved.length).toBeLessThanOrEqual(200);
    expect(() => encodeURIComponent(saved)).not.toThrow();
  });

  it("suppresses localhost links and card placeholder bodies", () => {
    expect(isReachableExternalUrl("http://localhost:3000/t/1")).toBe(false);
    expect(isReachableExternalUrl("http://127.0.0.1:3000/t/1")).toBe(false);
    expect(isReachableExternalUrl("https://linger.example/t/1")).toBe(true);

    expect(
      formatUnsupportedCardNotice(
        { kind: "connection_auth", status: "pending", title: "Connect Gmail" },
        "http://localhost:3000/t/1/rooms/r1/chat",
      ),
    ).toBe("Open Linger to review: Connect Gmail");

    expect(
      isCardPlaceholderMessage("@owner Trip Deck", { title: "Trip Deck" }),
    ).toBe(true);
    expect(
      isCardPlaceholderMessage("@owner Approval needed: Run shell", {
        title: "Run shell",
      }),
    ).toBe(true);
    expect(
      isCardPlaceholderMessage("Let me confirm a few details.", {
        title: "Trip Deck",
      }),
    ).toBe(false);
  });
});

describe("matchQuotedRoomMessage", () => {
  it("matches exact text newest-first, ignoring Markdown and whitespace differences", () => {
    const messages = [
      { id: "m1", rawMessage: "Weather: **Cloudy**, bring an umbrella." },
      { id: "m2", rawMessage: "Earlier reply" },
      { id: "m3", rawMessage: "Weather: Cloudy, bring an umbrella." },
    ];
    expect(
      matchQuotedRoomMessage(messages, "Weather: Cloudy,   bring an umbrella."),
    ).toBe("m3");
  });

  it("matches attachment filenames and multi-chunk or partial substrings", () => {
    const messages = [
      {
        id: "m1",
        rawMessage: "Top priorities:\n1. Ship quote support\n2. Prepare deck",
      },
      {
        id: "m2",
        rawMessage: "",
        attachmentFilenames: ["q4-plan.pdf"],
      },
    ];
    expect(matchQuotedRoomMessage(messages, "1. Ship quote support")).toBe(
      "m1",
    );
    expect(matchQuotedRoomMessage(messages, "q4-plan.pdf")).toBe("m2");
    expect(matchQuotedRoomMessage(messages, "completely unrelated")).toBe(
      undefined,
    );
    expect(matchQuotedRoomMessage(messages, "   ")).toBeUndefined();
  });
});

describe("formatChannelPairedGreeting", () => {
  it("returns the shared default greeting or trimmed localized copy", () => {
    expect(formatChannelPairedGreeting()).toBe(DEFAULT_CHANNEL_PAIRED_GREETING);
    expect(formatChannelPairedGreeting("   ")).toBe(
      DEFAULT_CHANNEL_PAIRED_GREETING,
    );
    expect(formatChannelPairedGreeting("  Ready to chat!  ")).toBe(
      "Ready to chat!",
    );
  });
});

describe("readBoundedBytes", () => {
  it("copies each chunk so reused producer buffers do not corrupt earlier bytes", async () => {
    const shared = new Uint8Array(4);
    let step = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (step === 0) {
          shared.set([65, 66, 67, 68]); // "ABCD"
          controller.enqueue(shared);
          step += 1;
        } else if (step === 1) {
          shared.set([69, 70, 71, 72]); // overwrites shared buffer with "EFGH"
          controller.enqueue(shared);
          step += 1;
        } else {
          controller.close();
        }
      },
    });
    const bytes = await readBoundedBytes(new Response(stream), 16);
    expect(new TextDecoder().decode(bytes)).toBe("ABCDEFGH");
  });

  it("aborts and returns undefined when streamed body exceeds maxBytes", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        cancelled = true;
      },
    });
    const bytes = await readBoundedBytes(new Response(stream), 32);
    expect(bytes).toBeUndefined();
    expect(cancelled).toBe(true);
  });

  it("fast-rejects when Content-Length exceeds maxBytes", async () => {
    const res = new Response("hello", {
      headers: { "content-length": "999" },
    });
    expect(await readBoundedBytes(res, 10)).toBeUndefined();
  });
});

describe("channelIdempotencyKey provider parity", () => {
  it("collapses runs of unsafe provider chars to match Go buildInboundIdempotencyKey", () => {
    expect(channelIdempotencyKey("my  bot", "id-1")).toBe(
      "im:my-bot:h:d02caabd5fdfbc049d6e290271d8d677",
    );
    expect(channelIdempotencyKey("my  bot", "id/1")).toMatch(
      /^im:my-bot:h:[0-9a-f]{32}$/,
    );
  });
});
