import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

type Handler = (...args: unknown[]) => unknown;

interface MaskEdit {
  type: string;
  targetId: string;
  replacement: {
    content: Array<{ type: string; text: string }>;
  };
}

interface MaskTurnEndResult {
  entries: MaskEdit[];
}

interface SyntheticCompaction {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  details?: {
    zeroLlmUiCompaction?: boolean;
    maskedUiObservations?: number;
    readFiles?: string[];
    modifiedFiles?: string[];
  };
}

interface PiMcpExports {
  THINKING_GEAR_REACTION_TOKENS: number;
  resolveUiFeatures: (raw: unknown) => Record<string, boolean>;
  buildUiObservationMaskStub: (entry: Record<string, unknown>) => string;
  buildZeroLlmUiCompaction: (
    event: unknown,
    ctx: unknown,
    opts?: Record<string, unknown>,
  ) => SyntheticCompaction | undefined;
  registerThinkingBudgetGears: (
    pi: unknown,
    opts?: Record<string, unknown>,
  ) => boolean;
  registerUiObservationMasking: (
    pi: unknown,
    opts?: Record<string, unknown>,
  ) => boolean;
}

interface PiUiObsMetaExports {
  isLocalManagedModel: (model: unknown) => boolean;
  stripLeadingUiInvalidateBaselinesDirectives: (code: unknown) => string;
  extractUiExecObservationMeta: (event: unknown) => {
    windowObs: Array<{
      windowKey: string;
      snapshotId: string;
      baselineId: string | null;
      kind: string;
    }>;
  };
}

async function loadPiMcp(): Promise<PiMcpExports> {
  const url = new URL("../tools/pi-mcp.mjs", import.meta.url).href;
  return (await import(url)) as PiMcpExports;
}

async function loadPiUiObsMeta(): Promise<PiUiObsMetaExports> {
  const url = new URL("../tools/pi-ui-obs-meta.mjs", import.meta.url).href;
  return (await import(url)) as PiUiObsMetaExports;
}

it("masks historical ui_exec observations at watermark while preserving latest, unknown receipts, and zero-LLM synthetic compaction", async () => {
  const {
    buildUiObservationMaskStub,
    buildZeroLlmUiCompaction,
    registerUiObservationMasking,
  } = await loadPiMcp();

  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    getSettings() {
      return { compaction: { enabled: true, reserveTokens: 4000 } };
    },
  };

  expect(registerUiObservationMasking(pi, { enabled: true })).toBe(true);

  const bigObs = (idx: number, extra: Record<string, unknown> = {}) => ({
    role: "toolResult",
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      { type: "text", text: `Window obs #${idx} ` + "x".repeat(4000) },
      {
        type: "text",
        text: JSON.stringify({
          generation: 1,
          receipts: [
            { server: "computer", method: "click", status: "confirmed" },
          ],
          ...extra,
        }),
      },
    ],
  });

  const obs1 = bigObs(1, {
    app_hint:
      "Finder (com.apple.finder): use await v.openItem(nameOrIdx) instead of Return.",
  });
  const obsUnknown = bigObs(2, {
    receipts: [{ server: "computer", method: "click", status: "unknown" }],
  });
  const obs3 = bigObs(3, {
    ui_state_ledger: "<ui_state_ledger>\nmemo.total=5192\n</ui_state_ledger>",
  });

  const turnEnd = handlers.get("turn_end")?.[0];
  expect(turnEnd).toBeTypeOf("function");
  const res = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 15000, output: 100 } },
      toolResults: [obs3],
      toolResultEntryIds: ["e3"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: obs1 },
            messages: [obs1],
          },
          {
            sourceEntry: { id: "e2", type: "message", message: obsUnknown },
            messages: [obsUnknown],
          },
          {
            sourceEntry: { id: "e3", type: "message", message: obs3 },
            messages: [obs3],
          },
        ],
        contextMessages: [obs1, obsUnknown, obs3],
      },
    },
    {
      model: { contextWindow: 24000 },
      getContextUsage: () => ({ tokens: 19000 }),
    },
  ) as MaskTurnEndResult | undefined;

  // Only e1 should be masked at emergency watermark; e2 has unknown receipt and e3 is current turn.
  expect(res?.entries.length).toBe(1);
  const firstEdit = res?.entries[0];
  expect(firstEdit?.targetId).toBe("e1");
  expect(firstEdit?.replacement.content[0]?.text).toContain(
    "ui_exec obs #1 masked",
  );
  expect(firstEdit?.replacement.content[0]?.text).toContain(
    "Active app hint: Finder (com.apple.finder)",
  );

  // Anti-KV-thrash epochal gate: between watermark (85%) and emergency (94%), a single
  // modest historical observation (<3 entries and <2000 saved tokens) does not bust KV cache.
  const deferred = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 17000, output: 100 } },
      toolResults: [obs3],
      toolResultEntryIds: ["e3"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: obs1 },
            messages: [obs1],
          },
          {
            sourceEntry: { id: "e3", type: "message", message: obs3 },
            messages: [obs3],
          },
        ],
        contextMessages: [obs1, obs3],
      },
    },
    {
      model: { contextWindow: 24000 },
      getContextUsage: () => ({ tokens: 17500 }),
    },
  ) as MaskTurnEndResult | undefined;
  expect(deferred).toBeUndefined();

  // Once 3 historical observations accumulate above watermark, one epochal sweep masks them together.
  const obs4 = bigObs(4);
  const obs5 = bigObs(5);
  const batched = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 17000, output: 100 } },
      toolResults: [obs5],
      toolResultEntryIds: ["e5"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: obs1 },
            messages: [obs1],
          },
          {
            sourceEntry: { id: "e3", type: "message", message: obs3 },
            messages: [obs3],
          },
          {
            sourceEntry: { id: "e4", type: "message", message: obs4 },
            messages: [obs4],
          },
          {
            sourceEntry: { id: "e5", type: "message", message: obs5 },
            messages: [obs5],
          },
        ],
        contextMessages: [obs1, obs3, obs4, obs5],
      },
    },
    {
      model: { contextWindow: 24000 },
      getContextUsage: () => ({ tokens: 17500 }),
    },
  ) as MaskTurnEndResult | undefined;
  expect(batched?.entries.map((e) => e.targetId)).toEqual(["e1", "e3", "e4"]);

  // Masking must never register a before_provider_request hook that returns a bogus payload.
  expect(handlers.get("before_provider_request")).toBeUndefined();

  // Dual-hook zero-LLM compaction produces deterministic summary preserving user prompts, app hints, and state ledger.
  const synthetic = buildZeroLlmUiCompaction(
    {
      reason: "threshold",
      preparation: {
        messagesToSummarize: [
          { role: "user", content: "Export the report to /tmp/out.txt" },
          {
            role: "assistant",
            content: [{ type: "text", text: "Using CSV format per request." }],
          },
          obs1,
          obs3,
        ],
        firstKeptEntryId: "e3",
        tokensBefore: 18500,
      },
    },
    {},
    { enabled: true },
  );
  expect(synthetic).toBeDefined();
  expect(synthetic!.summary).toContain("Zero-LLM UI observation compaction");
  expect(synthetic!.summary).toContain("Export the report to /tmp/out.txt");
  expect(synthetic!.summary).toContain("Using CSV format per request.");
  expect(synthetic!.summary).toContain("<ui_state_ledger>");
  expect(synthetic!.summary).toContain("memo.total=5192");
  expect(synthetic!.summary).toContain(
    "Active app hint: Finder (com.apple.finder)",
  );
  expect(synthetic!.firstKeptEntryId).toBe("e3");

  // Mixed histories containing non-UI tool results defer to Pi's standard LLM compaction.
  expect(
    buildZeroLlmUiCompaction(
      {
        reason: "threshold",
        preparation: {
          messagesToSummarize: [
            obs1,
            {
              role: "toolResult",
              toolName: "bash",
              isError: false,
              content: [{ type: "text", text: "important shell output" }],
            },
          ],
          firstKeptEntryId: "e3",
          tokensBefore: 18500,
        },
      },
      {},
      { enabled: true },
    ),
  ).toBeUndefined();

  // Split-turn compaction inspects turnPrefixMessages, preserves fileOps, and caps previousSummary.
  const longPreviousSummary = "PREV_HEAD_" + "p".repeat(3000) + "_PREV_TAIL";
  const splitSynthetic = buildZeroLlmUiCompaction(
    {
      reason: "threshold",
      preparation: {
        isSplitTurn: true,
        previousSummary: longPreviousSummary,
        messagesToSummarize: [obs1],
        turnPrefixMessages: [
          { role: "user", content: "Continue filling invoice #42" },
          obs3,
        ],
        fileOps: {
          read: new Set(["/tmp/input.csv", "/tmp/report.txt"]),
          written: new Set(["/tmp/report.txt"]),
          edited: new Set(["/tmp/notes.md"]),
        },
        firstKeptEntryId: "e4",
        tokensBefore: 21000,
      },
    },
    {},
    { enabled: true },
  );
  expect(splitSynthetic).toBeDefined();
  expect(splitSynthetic!.summary).toContain("Continue filling invoice #42");
  expect(splitSynthetic!.summary).toContain("memo.total=5192");
  expect(splitSynthetic!.summary).toContain("_PREV_TAIL");
  expect(splitSynthetic!.summary).not.toContain("PREV_HEAD_");
  expect(splitSynthetic!.summary).toContain("<read-files>");
  expect(splitSynthetic!.summary).toContain("<modified-files>");
  expect(splitSynthetic!.details?.readFiles).toEqual(["/tmp/input.csv"]);
  expect(splitSynthetic!.details?.modifiedFiles).toEqual([
    "/tmp/notes.md",
    "/tmp/report.txt",
  ]);

  // Split-turn with non-UI tool or oversized prose in turnPrefixMessages defers to LLM compaction.
  expect(
    buildZeroLlmUiCompaction(
      {
        reason: "threshold",
        preparation: {
          isSplitTurn: true,
          messagesToSummarize: [obs1],
          turnPrefixMessages: [
            {
              role: "toolResult",
              toolName: "bash",
              isError: false,
              content: [{ type: "text", text: "shell build output" }],
            },
          ],
          firstKeptEntryId: "e4",
          tokensBefore: 21000,
        },
      },
      {},
      { enabled: true },
    ),
  ).toBeUndefined();
  expect(
    buildZeroLlmUiCompaction(
      {
        reason: "threshold",
        preparation: {
          isSplitTurn: true,
          messagesToSummarize: [obs1],
          turnPrefixMessages: [{ role: "user", content: "w".repeat(3300) }],
          firstKeptEntryId: "e4",
          tokensBefore: 21000,
        },
      },
      {},
      { enabled: true },
    ),
  ).toBeUndefined();

  // Rollback (enabled: false) disables both masking and zero-LLM synthetic compaction.
  expect(registerUiObservationMasking(pi, { enabled: false })).toBe(false);
  expect(
    buildZeroLlmUiCompaction(
      { reason: "threshold", preparation: { messagesToSummarize: [obs1] } },
      {},
      { enabled: false },
    ),
  ).toBeUndefined();

  const stub = buildUiObservationMaskStub({
    seq: 1,
    charLen: 4200,
    imageCount: 1,
    isError: false,
    receipts: ["computer.click:confirmed"],
    generation: 2,
    summaryParsed: true,
  });
  expect(stub).toContain("computer.click:confirmed");
});

it("reads pre-resolved Go UI feature JSON with safe off fallback", async () => {
  const { resolveUiFeatures } = await loadPiMcp();
  expect(resolveUiFeatures(undefined).human_page_bg).toBe(true);
  expect(resolveUiFeatures("off").human_page_bg).toBe(false);
  expect(resolveUiFeatures(undefined).mask).toBe(true);
  expect(resolveUiFeatures("off").mask).toBe(false);
  expect(resolveUiFeatures("off").think_gears).toBe(false);
  const parsed = resolveUiFeatures(
    JSON.stringify({
      mask: false,
      think_gears: true,
      app_hints: false,
      human_page_bg: false,
    }),
  );
  expect(parsed.mask).toBe(false);
  expect(parsed.think_gears).toBe(true);
  expect(parsed.app_hints).toBe(false);
  expect(parsed.human_page_bg).toBe(false);
  expect(parsed.guide_v2).toBe(true);
});

it("applies reaction-gear thinking budgets only on local reasoning backends after clean ui_exec and never on BYOK or Turn 0", async () => {
  const { THINKING_GEAR_REACTION_TOKENS, registerThinkingBudgetGears } =
    await loadPiMcp();

  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
  };
  const bindBudget = (model: string, field = "fixture_budget") =>
    registerThinkingBudgetGears(pi, {
      enabled: true,
      budget: { model, field },
    });
  expect(registerThinkingBudgetGears(pi, { enabled: true })).toBe(false);
  expect(bindBudget("localmodels-lib-inkling/inkling-2-mini", "messages")).toBe(
    false,
  );
  expect(bindBudget("localmodels-lib-inkling/inkling-2-mini")).toBe(true);

  const emit = (event: string, payload: unknown, ctx?: unknown) => {
    let last: unknown;
    for (const fn of handlers.get(event) ?? []) {
      last = fn(payload, ctx);
    }
    return last;
  };

  const localCtx = {
    model: {
      provider: "localmodels-lib-inkling",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:18101/v1",
      id: "inkling-2-mini",
      reasoning: true,
    },
  };
  const cloudCtx = {
    model: { provider: "openai", id: "gpt-6.2-sol", reasoning: true },
  };
  const byokCtx = {
    model: {
      provider: "localmodels-byok",
      id: "claude-sonnet-4-6",
      reasoning: true,
    },
  };
  const legacyByokCtx = {
    model: {
      provider: "localmodels",
      id: "localmodels-byok",
      reasoning: true,
    },
  };
  const cleanUiResult = {
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      { type: "text", text: "window_id=1 ok" },
      { type: "text", text: JSON.stringify({ generation: 1, receipts: [] }) },
    ],
  };

  // Turn 0 is untouched for cloud, BYOK, and local models alike (preserves reasoning_effort).
  for (const ctx of [cloudCtx, byokCtx, legacyByokCtx, localCtx]) {
    expect(
      emit("before_provider_request", { payload: { max_tokens: 4096 } }, ctx),
    ).toBeUndefined();
  }
  emit("message_end", {
    message: { role: "assistant", stopReason: "toolUse" },
  });

  // Non-UI tool runs (e.g. bash) leave local requests untouched.
  emit("tool_result", {
    toolName: "bash",
    isError: false,
    content: [{ type: "text", text: "ok" }],
  });
  expect(
    emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ),
  ).toBeUndefined();

  // After a clean ui_exec result, local backend shifts to reaction gear (96), while cloud and BYOK stay untouched.
  emit("tool_result", cleanUiResult);
  for (const ctx of [cloudCtx, byokCtx, legacyByokCtx]) {
    expect(
      emit("before_provider_request", { payload: { max_tokens: 4096 } }, ctx),
    ).toBeUndefined();
  }

  for (const model of [
    { ...localCtx.model, baseUrl: "https://remote.invalid/v1" },
    { ...localCtx.model, id: "different" },
    { ...localCtx.model, provider: "polystrata" },
    { ...localCtx.model, api: "openai-responses" },
  ]) {
    expect(
      emit("before_provider_request", { payload: {} }, { model }),
    ).toBeUndefined();
  }
  expect(
    emit(
      "before_provider_request",
      { payload: { fixture_budget: 128 } },
      localCtx,
    ),
  ).toBeUndefined();
  const turn1 = emit(
    "before_provider_request",
    { payload: { max_tokens: 4096, messages: [] } },
    localCtx,
  ) as Record<string, unknown>;
  expect(turn1.fixture_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
  expect(turn1.max_tokens).toBe(4096);
  expect("payload" in turn1).toBe(false);
  emit("message_end", {
    message: { role: "assistant", stopReason: "toolUse" },
  });

  // After a bot_wall / error result, returns to unmodified planning effort (no reasoning_budget injected).
  emit("tool_result", {
    toolName: "mcp__computer__ui_exec",
    isError: true,
    content: [{ type: "text", text: "COMPUTER_BOT_WALL detected" }],
  });
  expect(
    emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ),
  ).toBeUndefined();

  // After recovery with a clean ui_exec, reaction gear resumes and HTTP 400 auto-disables that model.
  emit("tool_result", cleanUiResult);
  const turn3 = emit(
    "before_provider_request",
    { payload: { max_tokens: 4096 } },
    localCtx,
  ) as Record<string, unknown>;
  expect(turn3.fixture_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
  emit("after_provider_response", { status: 400, headers: {} });
  emit("message_end", {
    message: { role: "assistant", stopReason: "error" },
  });
  expect(
    emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ),
  ).toBeUndefined();

  // OpenAI-compatible SDK throws HTTP 400 before after_provider_response fires: message_end structured status auto-disables.
  const localCtx2 = {
    model: {
      provider: "localmodels-lib-vllm",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:18102/v1",
      id: "qwen3-8b",
      reasoning: true,
    },
  };
  handlers.clear();
  expect(bindBudget("localmodels-lib-vllm/qwen3-8b")).toBe(true);
  emit("tool_result", cleanUiResult);
  const firstVllm = emit(
    "before_provider_request",
    { payload: { max_tokens: 4096 } },
    localCtx2,
  ) as Record<string, unknown>;
  expect(firstVllm.fixture_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
  emit("message_end", {
    message: {
      role: "assistant",
      stopReason: "error",
      errorMessage: '400 {"error":{"code":"invalid_request_error"}}',
    },
  });
  expect(
    emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx2,
    ),
  ).toBeUndefined();

  // Legacy provider aliases cannot opt in without an exact Kit selector.
  emit("tool_result", cleanUiResult);
  expect(
    emit(
      "before_provider_request",
      { payload: {} },
      { model: { ...localCtx.model, provider: "localmodels" } },
    ),
  ).toBeUndefined();

  // Rollback disables gears cleanly.
  expect(registerThinkingBudgetGears(pi, { enabled: false })).toBe(false);
});

it("skips keepOne masking in real Pi when post-edit fallback would trigger premature threshold auto-compaction", async () => {
  const { registerUiObservationMasking } = await loadPiMcp();
  const piModule = (await import(
    new URL(
      "../node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js",
      import.meta.url,
    ).href
  )) as {
    createAgentSession: (opts: Record<string, unknown>) => Promise<{
      session: {
        agent: { streamFunction: unknown };
        subscribe: (
          fn: (event: { type: string; reason?: string }) => void,
        ) => void;
        prompt: (text: string) => Promise<void>;
        dispose: () => Promise<void> | void;
      };
    }>;
    DefaultResourceLoader: new (opts: Record<string, unknown>) => {
      reload: () => Promise<void>;
    };
    SessionManager: {
      create: (
        cwd: string,
        sessionDir: string,
      ) => {
        getBranch: () => Array<{ type: string; targetId?: string }>;
      };
    };
    SettingsManager: {
      inMemory: (settings: Record<string, unknown>) => unknown;
    };
  };

  const root = mkdtempSync(path.join(os.tmpdir(), "linger-pi-keepone-"));
  try {
    const agentDir = path.join(root, "agent");
    const sessionDir = path.join(root, "sessions");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          localmodels: {
            baseUrl: "http://127.0.0.1:1/v1",
            api: "openai-completions",
            apiKey: "fixture",
            models: [
              { id: "test-model", contextWindow: 16000, maxTokens: 2048 },
            ],
          },
        },
      }),
    );

    const model = {
      id: "test-model",
      name: "test-model",
      api: "openai-completions",
      provider: "localmodels",
      baseUrl: "http://127.0.0.1:1/v1",
      reasoning: false,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 16000,
      maxTokens: 2048,
    };

    let toolCallSeq = 0;
    const uiExecAndMaskingExtension = (pi: {
      on: (event: string, fn: Handler) => void;
      getSettings?: () => unknown;
      registerTool: (def: Record<string, unknown>) => void;
    }) => {
      pi.registerTool({
        name: "mcp__computer__ui_exec",
        label: "ui_exec",
        description: "Test UI observation tool",
        parameters: { type: "object", properties: {} },
        async execute() {
          toolCallSeq += 1;
          const payload =
            toolCallSeq === 1
              ? "Observation #1 " + "alpha ".repeat(1400)
              : "Observation #2 " + "beta ".repeat(4000);
          return {
            content: [
              { type: "text", text: payload },
              ...(toolCallSeq === 2
                ? [
                    { type: "image", data: "AA==", mimeType: "image/png" },
                    { type: "image", data: "AA==", mimeType: "image/png" },
                    { type: "image", data: "AA==", mimeType: "image/png" },
                    { type: "image", data: "AA==", mimeType: "image/png" },
                    { type: "image", data: "AA==", mimeType: "image/png" },
                  ]
                : []),
              {
                type: "text",
                text: JSON.stringify({
                  generation: toolCallSeq,
                  receipts: [
                    {
                      server: "computer",
                      method: "observe",
                      status: "confirmed",
                    },
                  ],
                }),
              },
            ],
          };
        },
      });
      registerUiObservationMasking(pi, { enabled: true });
    };

    const resourceLoader = new piModule.DefaultResourceLoader({
      cwd: root,
      agentDir,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [uiExecAndMaskingExtension],
    });
    await resourceLoader.reload();

    const sessionManager = piModule.SessionManager.create(root, sessionDir);
    // compactThreshold = 16000 - 2000 = 14000; watermark = 11900; emergency = 13160.
    const settingsManager = piModule.SettingsManager.inMemory({
      retry: { enabled: false },
      compaction: { enabled: true, reserveTokens: 2000, keepRecentTokens: 500 },
    });

    const { session } = await piModule.createAgentSession({
      cwd: root,
      agentDir,
      model,
      thinkingLevel: "off",
      resourceLoader,
      sessionManager,
      settingsManager,
    });

    const scriptedMessages = [
      {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        stopReason: "toolUse",
        usage: {
          input: 500,
          output: 60,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 560,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        content: [
          {
            type: "toolCall",
            id: "call_ui_1",
            name: "mcp__computer__ui_exec",
            arguments: {},
          },
        ],
        timestamp: Date.now(),
      },
      {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        stopReason: "toolUse",
        usage: {
          input: 1200,
          output: 60,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 1260,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        content: [
          {
            type: "toolCall",
            id: "call_ui_2",
            name: "mcp__computer__ui_exec",
            arguments: {},
          },
        ],
        timestamp: Date.now(),
      },
      // Provider reports 13,400 tokens (above emergency 13,160, below compactThreshold 14,000),
      // while Pi's chars/4 + image fallback after masking only obs #1 still exceeds 14,000.
      {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        stopReason: "stop",
        usage: {
          input: 13300,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 13400,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        content: [{ type: "text", text: "Observed both UI states." }],
        timestamp: Date.now(),
      },
    ];

    session.agent.streamFunction = () => {
      const finalMessage = scriptedMessages.shift();
      if (!finalMessage) {
        throw new Error("unexpected extra model request");
      }
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "start", partial: { ...finalMessage, content: [] } };
          yield {
            type: "done",
            reason: finalMessage.stopReason,
            message: finalMessage,
          };
        },
        result: async () => finalMessage,
      };
    };

    const compactions: string[] = [];
    session.subscribe((event) => {
      if (event.type === "compaction_start") {
        compactions.push(event.reason ?? "unknown");
      }
    });

    await session.prompt(
      "Inspect the desktop app state. " + "context ".repeat(2000),
    );
    await session.dispose();

    expect(toolCallSeq).toBe(2);
    expect(compactions).toEqual([]);
    const contextEdits = sessionManager
      .getBranch()
      .filter((entry) => entry.type === "context_edit");
    expect(contextEdits).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

it("uses Pi DEFAULT_COMPACTION_SETTINGS.reserveTokens when pi.getSettings() is unavailable", async () => {
  const { registerUiObservationMasking } = await loadPiMcp();

  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
  };

  expect(registerUiObservationMasking(pi, { enabled: true })).toBe(true);

  const bigObs = (idx: number) => ({
    role: "toolResult",
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      { type: "text", text: `Window obs #${idx} ` + "x".repeat(4000) },
      {
        type: "text",
        text: JSON.stringify({
          generation: idx,
          receipts: [
            { server: "computer", method: "observe", status: "confirmed" },
          ],
        }),
      },
    ],
  });

  const obs1 = bigObs(1);
  const obs2 = bigObs(2);
  const turnEnd = handlers.get("turn_end")?.[0];
  expect(turnEnd).toBeTypeOf("function");

  // With Pi DEFAULT_COMPACTION_SETTINGS.reserveTokens (16384) and contextWindow=26384:
  // compactThreshold = 10000, emergencyTokens = 9400.
  // Projected 9500 triggers emergency keepOne masking because post-edit projection <= 10000.
  const res = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 9500, output: 50 } },
      toolResults: [obs2],
      toolResultEntryIds: ["e2"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: obs1 },
            messages: [obs1],
          },
          {
            sourceEntry: { id: "e2", type: "message", message: obs2 },
            messages: [obs2],
          },
        ],
        contextMessages: [obs1, obs2],
      },
    },
    {
      model: { contextWindow: 26384 },
      getContextUsage: () => ({ tokens: 9500 }),
    },
  ) as MaskTurnEndResult | undefined;

  expect(res?.entries.map((e) => e.targetId)).toEqual(["e1"]);

  // When contextWindow <= DEFAULT_COMPACTION_SETTINGS.reserveTokens (16384),
  // compactThreshold <= 0 so masking safely no-ops.
  const noOp = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 9500, output: 50 } },
      toolResults: [obs2],
      toolResultEntryIds: ["e2"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: obs1 },
            messages: [obs1],
          },
          {
            sourceEntry: { id: "e2", type: "message", message: obs2 },
            messages: [obs2],
          },
        ],
        contextMessages: [obs1, obs2],
      },
    },
    {
      model: { contextWindow: 16384 },
      getContextUsage: () => ({ tokens: 15000 }),
    },
  ) as MaskTurnEndResult | undefined;

  expect(noOp).toBeUndefined();
});

it("applies local-model soft watermark cap on 128K local models without affecting cloud or BYOK providers", async () => {
  const { registerUiObservationMasking } = await loadPiMcp();

  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    getSettings() {
      return { compaction: { enabled: true, reserveTokens: 16384 } };
    },
  };

  expect(registerUiObservationMasking(pi, { enabled: true })).toBe(true);
  const turnEnd = handlers.get("turn_end")?.[0];
  expect(turnEnd).toBeTypeOf("function");

  const makeObs = (idx: number, chars: number) => ({
    role: "toolResult",
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      {
        type: "text",
        text:
          `window_id=10 pid=55 snapshot_id=s${idx}\n- [1] Button "Ok_${idx}" ` +
          "x".repeat(chars),
      },
      {
        type: "text",
        text: JSON.stringify({
          generation: 1,
          receipts: [
            { server: "computer", method: "click", status: "confirmed" },
          ],
        }),
      },
    ],
  });

  // 1. Small reclaimable savings (~1500 tok < 4000 local soft min) at 38K/128K does NOT bust KV cache.
  const small1 = makeObs(1, 2000);
  const small2 = makeObs(2, 2000);
  const small3 = makeObs(3, 2000);
  const small4 = makeObs(4, 2000);
  const smallLatest = makeObs(5, 2000);
  const smallRes = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 37500, output: 100 } },
      toolResults: [smallLatest],
      toolResultEntryIds: ["s5"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "s1", type: "message", message: small1 },
            messages: [small1],
          },
          {
            sourceEntry: { id: "s2", type: "message", message: small2 },
            messages: [small2],
          },
          {
            sourceEntry: { id: "s3", type: "message", message: small3 },
            messages: [small3],
          },
          {
            sourceEntry: { id: "s4", type: "message", message: small4 },
            messages: [small4],
          },
          {
            sourceEntry: { id: "s5", type: "message", message: smallLatest },
            messages: [smallLatest],
          },
        ],
        contextMessages: [small1, small2, small3, small4, smallLatest],
      },
    },
    {
      model: {
        provider: "localmodels-lib-qwen4-35b-a3b",
        id: "qwen4-35b-a3b",
        contextWindow: 131072,
      },
      getContextUsage: () => ({ tokens: 38000 }),
    },
  ) as MaskTurnEndResult | undefined;
  expect(smallRes).toBeUndefined();

  // 2. Once >= 4,000 tokens of historical ui_exec accumulate at 42K/128K (well below 85% = 97.5K),
  // local managed model sweeps them in one epochal batch while keeping the 2 most recent observations.
  const big1 = makeObs(1, 8000);
  const big2 = makeObs(2, 8000);
  const big3 = makeObs(3, 8000);
  const big4 = makeObs(4, 8000);
  const big5 = makeObs(5, 8000);
  const big6 = makeObs(6, 4000);
  const bigEntries = [
    {
      sourceEntry: { id: "b1", type: "message", message: big1 },
      messages: [big1],
    },
    {
      sourceEntry: { id: "b2", type: "message", message: big2 },
      messages: [big2],
    },
    {
      sourceEntry: { id: "b3", type: "message", message: big3 },
      messages: [big3],
    },
    {
      sourceEntry: { id: "b4", type: "message", message: big4 },
      messages: [big4],
    },
    {
      sourceEntry: { id: "b5", type: "message", message: big5 },
      messages: [big5],
    },
    {
      sourceEntry: { id: "b6", type: "message", message: big6 },
      messages: [big6],
    },
  ];
  const bigEvent = {
    message: { stopReason: "toolUse", usage: { input: 41000, output: 100 } },
    toolResults: [big6],
    toolResultEntryIds: ["b6"],
    context: {
      contextEntries: bigEntries,
      contextMessages: [big1, big2, big3, big4, big5, big6],
    },
  };

  // Below 36K soft watermark -> no masking.
  const belowCap = turnEnd!(bigEvent, {
    model: {
      provider: "localmodels-lib-qwen4-35b-a3b",
      id: "qwen4-35b-a3b",
      contextWindow: 131072,
    },
    getContextUsage: () => ({ tokens: 35000 }),
  }) as MaskTurnEndResult | undefined;
  expect(belowCap).toBeUndefined();

  // Above 36K soft watermark on local model -> masks b1..b4 (keeps b5, b6).
  const localSweep = turnEnd!(bigEvent, {
    model: {
      provider: "localmodels-lib-qwen4-35b-a3b",
      id: "qwen4-35b-a3b",
      contextWindow: 131072,
    },
    getContextUsage: () => ({ tokens: 42000 }),
  }) as MaskTurnEndResult | undefined;
  expect(localSweep?.entries.map((e) => e.targetId)).toEqual([
    "b1",
    "b2",
    "b3",
    "b4",
  ]);

  // Cloud and BYOK providers (including legacy localmodels/localmodels-byok) on 128K-200K windows
  // remain on the 85% watermark (untouched at 42K).
  for (const model of [
    { provider: "anthropic", id: "claude-sonnet-4", contextWindow: 200000 },
    { provider: "localmodels-byok", id: "gpt-5", contextWindow: 131072 },
    {
      provider: "localmodels",
      id: "localmodels-byok/gpt-5",
      contextWindow: 131072,
    },
    {
      provider: "localmodels",
      id: "localmodels/localmodels-byok",
      contextWindow: 131072,
    },
  ]) {
    const cloudRes = turnEnd!(bigEvent, {
      model,
      getContextUsage: () => ({ tokens: 42000 }),
    }) as MaskTurnEndResult | undefined;
    expect(cloudRes).toBeUndefined();
  }

  // Soft-cap branch must still honor compactThreshold when baseProjectionTokens diverges
  // above compactThreshold (90K reported usage vs ~120K recomputed projection; compactThreshold = 114688):
  // keepTwo saves ~4,740 (leaving ~115,300 > 114,688) so it must fall through to keepOne (~109,320 <= 114,688).
  const m1 = makeObs(21, 6400);
  const m2 = makeObs(22, 6400);
  const m3 = makeObs(23, 6400);
  const m4 = makeObs(24, 24000);
  const m5 = makeObs(25, 24000);
  const divergePad = { role: "user", content: "u".repeat(412200) };
  const divergeRes = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 89000, output: 100 } },
      toolResults: [m5],
      toolResultEntryIds: ["m5"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "u0", type: "message", message: divergePad },
            messages: [divergePad],
          },
          {
            sourceEntry: { id: "m1", type: "message", message: m1 },
            messages: [m1],
          },
          {
            sourceEntry: { id: "m2", type: "message", message: m2 },
            messages: [m2],
          },
          {
            sourceEntry: { id: "m3", type: "message", message: m3 },
            messages: [m3],
          },
          {
            sourceEntry: { id: "m4", type: "message", message: m4 },
            messages: [m4],
          },
          {
            sourceEntry: { id: "m5", type: "message", message: m5 },
            messages: [m5],
          },
        ],
        contextMessages: [divergePad, m1, m2, m3, m4, m5],
      },
    },
    {
      model: {
        provider: "localmodels-lib-qwen4-35b-a3b",
        id: "qwen4-35b-a3b",
        contextWindow: 131072,
      },
      getContextUsage: () => ({ tokens: 90000 }),
    },
  ) as MaskTurnEndResult | undefined;
  expect(divergeRes?.entries.map((e) => e.targetId)).toEqual([
    "m1",
    "m2",
    "m3",
    "m4",
  ]);
});

it("protects the full delta dependency chain across multiple deltas/windows and invalidates QuickJS baselines after emergency masking", async () => {
  const { registerUiObservationMasking } = await loadPiMcp();

  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    getSettings() {
      return { compaction: { enabled: true, reserveTokens: 16384 } };
    },
  };

  expect(registerUiObservationMasking(pi, { enabled: true })).toBe(true);
  const turnEnd = handlers.get("turn_end")?.[0];
  const toolCall = handlers.get("tool_call")?.[0];
  const toolResult = handlers.get("tool_result")?.[0];
  expect(turnEnd).toBeTypeOf("function");
  expect(toolCall).toBeTypeOf("function");
  expect(toolResult).toBeTypeOf("function");

  const makeKeyframe = (
    snap: string,
    chars: number,
    {
      wid = 10,
      extraLine = "",
      extraSummary = {},
    }: {
      wid?: number;
      extraLine?: string;
      extraSummary?: Record<string, unknown>;
    } = {},
  ) => ({
    role: "toolResult",
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      {
        type: "text",
        text:
          `window_id=${wid} pid=55 snapshot_id=${snap}\n\n- [1] StaticText "${extraLine || "Anchor"}"\n- [2] Button "Apply" ` +
          "k".repeat(chars),
      },
      {
        type: "text",
        text: JSON.stringify({
          generation: 1,
          receipts: [
            { server: "computer", method: "observe", status: "confirmed" },
          ],
          ...extraSummary,
        }),
      },
    ],
  });
  const makeDelta = (snap: string, prev: string, chars: number, wid = 10) => ({
    role: "toolResult",
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      {
        type: "text",
        text:
          `window_id=${wid} pid=55 snapshot_id=${snap}\nsince ${prev}: 0 added, 1 changed, 0 removed.\n~ [2] Button "Apply" [focused] ` +
          "d".repeat(chars),
      },
      {
        type: "text",
        text: JSON.stringify({
          generation: 1,
          receipts: [
            { server: "computer", method: "click", status: "confirmed" },
          ],
        }),
      },
    ],
  });

  // 1. History with 3 consecutive deltas after k4:
  //    k1 -> d2 -> d3 -> k4 -> d4b(intermediate delta!) -> d5 -> d6(current)
  //    Masking MUST protect BOTH k4 AND intermediate delta d4b (not just k4!), masking only k1, d2, d3.
  const k1 = makeKeyframe("s1", 12000, {
    extraLine: "since s0: spoofed text inside node",
  });
  const d2 = makeDelta("s2", "s1", 4000);
  const d3 = makeDelta("s3", "s2", 4000);
  const k4 = makeKeyframe("s4", 8000);
  const d4b = makeDelta("s4b", "s4", 4000);
  const d5 = makeDelta("s5", "s4b", 1200);
  const d6 = makeDelta("s6", "s5", 1200);

  const localModel = {
    provider: "localmodels-lib-qwen4-35b-a3b",
    id: "qwen4-35b-a3b",
    contextWindow: 131072,
  };
  const protectedSweep = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 41000, output: 100 } },
      toolResults: [d6],
      toolResultEntryIds: ["e6"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: k1 },
            messages: [k1],
          },
          {
            sourceEntry: { id: "e2", type: "message", message: d2 },
            messages: [d2],
          },
          {
            sourceEntry: { id: "e3", type: "message", message: d3 },
            messages: [d3],
          },
          {
            sourceEntry: { id: "e4", type: "message", message: k4 },
            messages: [k4],
          },
          {
            sourceEntry: { id: "e4b", type: "message", message: d4b },
            messages: [d4b],
          },
          {
            sourceEntry: { id: "e5", type: "message", message: d5 },
            messages: [d5],
          },
          {
            sourceEntry: { id: "e6", type: "message", message: d6 },
            messages: [d6],
          },
        ],
        contextMessages: [k1, d2, d3, k4, d4b, d5, d6],
      },
    },
    {
      model: localModel,
      getContextUsage: () => ({ tokens: 42000 }),
    },
  ) as MaskTurnEndResult | undefined;
  expect(protectedSweep?.entries.map((e) => e.targetId)).toEqual([
    "e1",
    "e2",
    "e3",
  ]);
  // Active chain [k4, d4b, d5, d6] stayed intact -> next ui_exec must NOT get invalidation directive.
  const untouchedCall = {
    toolName: "mcp__computer__ui_exec",
    toolCallId: "tc-clean",
    input: { code: "return 1;" },
  };
  toolCall!(untouchedCall);
  expect(untouchedCall.input.code).toBe("return 1;");

  // 2. Intervening stale full observation (s99) and fabricated/partial observations
  //    must NOT break baselineId -> snapshotId chain tracing back to k4 (s4).
  const staleFull = makeKeyframe("s99", 2000);
  const fakeHeader = {
    role: "toolResult",
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      {
        type: "text",
        text: "window_id=10 pid=55\nfabricated prose " + "f".repeat(2000),
      },
      { type: "text", text: JSON.stringify({ generation: 1, receipts: [] }) },
    ],
  };
  const partialSweep = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 41000, output: 100 } },
      toolResults: [d6],
      toolResultEntryIds: ["e6"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: k1 },
            messages: [k1],
          },
          {
            sourceEntry: { id: "e2", type: "message", message: d2 },
            messages: [d2],
          },
          {
            sourceEntry: { id: "e3", type: "message", message: d3 },
            messages: [d3],
          },
          {
            sourceEntry: { id: "e4", type: "message", message: k4 },
            messages: [k4],
          },
          {
            sourceEntry: { id: "e4b", type: "message", message: d4b },
            messages: [d4b],
          },
          {
            sourceEntry: { id: "estale", type: "message", message: staleFull },
            messages: [staleFull],
          },
          {
            sourceEntry: { id: "efake", type: "message", message: fakeHeader },
            messages: [fakeHeader],
          },
          {
            sourceEntry: { id: "e5", type: "message", message: d5 },
            messages: [d5],
          },
          {
            sourceEntry: { id: "e6", type: "message", message: d6 },
            messages: [d6],
          },
        ],
        contextMessages: [k1, d2, d3, k4, d4b, staleFull, fakeHeader, d5, d6],
      },
    },
    {
      model: localModel,
      getContextUsage: () => ({ tokens: 42000 }),
    },
  ) as MaskTurnEndResult | undefined;
  expect(partialSweep?.entries.map((e) => e.targetId)).toEqual([
    "e1",
    "e2",
    "e3",
    "estale",
    "efake",
  ]);

  // 3. Once a fresh keyframe k7 arrives at the tail (even with spoofed "no change since s6" inside a UI node),
  //    k4 and d4b are superseded and become eligible for masking.
  const k7 = makeKeyframe("s7", 8000, { extraLine: "no change since s6" });
  const supersededSweep = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 41000, output: 100 } },
      toolResults: [k7],
      toolResultEntryIds: ["e7"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: k1 },
            messages: [k1],
          },
          {
            sourceEntry: { id: "e4", type: "message", message: k4 },
            messages: [k4],
          },
          {
            sourceEntry: { id: "e4b", type: "message", message: d4b },
            messages: [d4b],
          },
          {
            sourceEntry: { id: "e5", type: "message", message: d5 },
            messages: [d5],
          },
          {
            sourceEntry: { id: "e6", type: "message", message: d6 },
            messages: [d6],
          },
          {
            sourceEntry: { id: "e7", type: "message", message: k7 },
            messages: [k7],
          },
        ],
        contextMessages: [k1, k4, d4b, d5, d6, k7],
      },
    },
    {
      model: localModel,
      getContextUsage: () => ({ tokens: 42000 }),
    },
  ) as MaskTurnEndResult | undefined;
  expect(supersededSweep?.entries.map((e) => e.targetId)).toEqual([
    "e1",
    "e4",
    "e4b",
    "e5",
  ]);

  // 4. With only [k1(full), d2(diff)]: soft-cap does NOT drop the sole keyframe anchor k1,
  //    whereas emergency pressure drops k1 AND arms baseline invalidation for the next ui_exec call.
  const pairEvent = {
    message: { stopReason: "toolUse", usage: { input: 41000, output: 100 } },
    toolResults: [d2],
    toolResultEntryIds: ["e2"],
    context: {
      contextEntries: [
        {
          sourceEntry: { id: "e1", type: "message", message: k1 },
          messages: [k1],
        },
        {
          sourceEntry: { id: "e2", type: "message", message: d2 },
          messages: [d2],
        },
      ],
      contextMessages: [k1, d2],
    },
  };
  const softCapPreservesSoleAnchor = turnEnd!(pairEvent, {
    model: localModel,
    getContextUsage: () => ({ tokens: 42000 }),
  }) as MaskTurnEndResult | undefined;
  expect(softCapPreservesSoleAnchor).toBeUndefined();

  const emergencyOverridesAnchor = turnEnd!(pairEvent, {
    model: localModel,
    getContextUsage: () => ({ tokens: 110000 }),
  }) as MaskTurnEndResult | undefined;
  expect(emergencyOverridesAnchor?.entries.map((e) => e.targetId)).toEqual([
    "e1",
  ]);

  // Next ui_exec gets the invalidation directive; if that call errors, invalidation stays armed
  // until a successful ui_exec completes.
  const failedCall = {
    toolName: "mcp__computer__ui_exec",
    toolCallId: "tc-err",
    input: { code: "return await ui.window(55, 10).observe();" },
  };
  toolCall!(failedCall);
  expect(failedCall.input.code).toBe(
    "/* __linger_invalidate_baselines__:55:10 */\nreturn await ui.window(55, 10).observe();",
  );
  toolResult!({
    toolName: "mcp__computer__ui_exec",
    toolCallId: "tc-err",
    isError: true,
    content: [],
  });

  const retryCall = {
    toolName: "mcp__computer__ui_exec",
    toolCallId: "tc-ok",
    input: { code: "return await ui.window(55, 10).observe();" },
  };
  toolCall!(retryCall);
  expect(retryCall.input.code).toBe(
    "/* __linger_invalidate_baselines__:55:10 */\nreturn await ui.window(55, 10).observe();",
  );
  toolResult!({
    toolName: "mcp__computer__ui_exec",
    toolCallId: "tc-ok",
    isError: false,
    content: [],
  });

  const afterSuccessCall = {
    toolName: "mcp__computer__ui_exec",
    toolCallId: "tc-next",
    input: { code: "return await ui.window(55, 10).observe();" },
  };
  toolCall!(afterSuccessCall);
  expect(afterSuccessCall.input.code).toBe(
    "return await ui.window(55, 10).observe();",
  );
});

it("prefers trusted window_obs (including empty []) over guest text when tracing runtime baseline chains", async () => {
  const { registerUiObservationMasking } = await loadPiMcp();

  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    getSettings() {
      return { compaction: { enabled: true, reserveTokens: 16384 } };
    },
  };

  expect(registerUiObservationMasking(pi, { enabled: true })).toBe(true);
  const turnEnd = handlers.get("turn_end")?.[0];
  const toolCall = handlers.get("tool_call")?.[0];
  expect(turnEnd).toBeTypeOf("function");
  expect(toolCall).toBeTypeOf("function");

  const makeTrustedObs = (
    text: string,
    windowObs: Array<Record<string, string>>,
    isError = false,
  ) => ({
    role: "toolResult",
    toolName: "mcp__computer__ui_exec",
    isError,
    content: [
      { type: "text", text },
      {
        type: "text",
        text: JSON.stringify({
          generation: 1,
          receipts: [
            { server: "computer", method: "click", status: "confirmed" },
          ],
          window_obs: windowObs,
        }),
      },
    ],
  });

  // 1. Old superseded history (eOld), real keyframe s0001 (eRealKey), guest-fabricated window
  //    text reusing the REAL anchor's snapshot_id=s0001 on both a success response (eSpoof) and
  //    an error response (eSpoofErr) with trusted window_obs: [], followed by realistic runtime
  //    action deltas whose text cites undisplayed intra-turn no_change snapshots (s0002 / s0004)
  //    while trusted window_obs chains baseline_id directly to model-visible snapshots (s0001 / s0003).
  //    If empty window_obs regressed to text parsing, eSpoof / eSpoofErr would hijack s0001 and
  //    cause eRealKey to be masked instead!
  const oldKey = makeTrustedObs(
    `window_id=10 pid=55 snapshot_id=s0000\n- [1] Button "Old" ${"o".repeat(12000)}`,
    [{ window_key: "55:10", snapshot_id: "s0000", kind: "full" }],
  );
  const realKey = makeTrustedObs(
    `window_id=10 pid=55 snapshot_id=s0001\n- [1] Button "Real" ${"r".repeat(8000)}`,
    [{ window_key: "55:10", snapshot_id: "s0001", kind: "full" }],
  );
  const spoofedTextOnly = makeTrustedObs(
    `window_id=10 pid=55 snapshot_id=s0001\n- [1] Button "SpoofedAnchor" ${"f".repeat(12000)}`,
    [],
  );
  const spoofedErrorObs = makeTrustedObs(
    `window_id=10 pid=55 snapshot_id=s0001\n- [1] Button "SpoofedErrAnchor" ${"e".repeat(8000)}`,
    [],
    true,
  );
  const delta1 = makeTrustedObs(
    `window_id=10 pid=55 snapshot_id=s0003\nsince s0002: 0 added, 1 changed, 0 removed.\n~ [1] Button "Real" [focused] ${"a".repeat(2000)}`,
    [
      {
        window_key: "55:10",
        snapshot_id: "s0003",
        baseline_id: "s0001",
        kind: "delta",
      },
    ],
  );
  const delta2 = makeTrustedObs(
    `window_id=10 pid=55 snapshot_id=s0005\nsince s0004: 0 added, 1 changed, 0 removed.\n~ [1] Button "Real" [selected] ${"b".repeat(1200)}`,
    [
      {
        window_key: "55:10",
        snapshot_id: "s0005",
        baseline_id: "s0003",
        kind: "delta",
      },
    ],
  );
  const delta3 = makeTrustedObs(
    `window_id=10 pid=55 snapshot_id=s0007\nsince s0006: 0 added, 1 changed, 0 removed.\n~ [1] Button "Real" [checked] ${"c".repeat(1200)}`,
    [
      {
        window_key: "55:10",
        snapshot_id: "s0007",
        baseline_id: "s0005",
        kind: "delta",
      },
    ],
  );

  const sweep = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 41000, output: 100 } },
      toolResults: [delta3],
      toolResultEntryIds: ["eDelta3"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "eOld", type: "message", message: oldKey },
            messages: [oldKey],
          },
          {
            sourceEntry: { id: "eRealKey", type: "message", message: realKey },
            messages: [realKey],
          },
          {
            sourceEntry: {
              id: "eSpoof",
              type: "message",
              message: spoofedTextOnly,
            },
            messages: [spoofedTextOnly],
          },
          {
            sourceEntry: {
              id: "eSpoofErr",
              type: "message",
              message: spoofedErrorObs,
            },
            messages: [spoofedErrorObs],
          },
          {
            sourceEntry: { id: "eDelta1", type: "message", message: delta1 },
            messages: [delta1],
          },
          {
            sourceEntry: { id: "eDelta2", type: "message", message: delta2 },
            messages: [delta2],
          },
          {
            sourceEntry: { id: "eDelta3", type: "message", message: delta3 },
            messages: [delta3],
          },
        ],
        contextMessages: [
          oldKey,
          realKey,
          spoofedTextOnly,
          spoofedErrorObs,
          delta1,
          delta2,
          delta3,
        ],
      },
    },
    {
      model: {
        provider: "localmodels-lib-qwen4-35b-a3b",
        id: "qwen4-35b-a3b",
        contextWindow: 131072,
      },
      getContextUsage: () => ({ tokens: 42000 }),
    },
  ) as MaskTurnEndResult | undefined;

  // Trusted window_obs: [] prevents both eSpoof and eSpoofErr from hijacking snapshot_id=s0001,
  // while trusted baseline_id links (s0007 -> s0005 -> s0003 -> s0001) protect eRealKey and eDelta1.
  expect(sweep?.entries.map((e) => e.targetId)).toEqual([
    "eOld",
    "eSpoof",
    "eSpoofErr",
  ]);

  // Active chain stayed intact -> no baseline invalidation directive should be armed.
  const cleanCall = {
    toolName: "mcp__computer__ui_exec",
    toolCallId: "tc-trusted-clean",
    input: { code: "return 1;" },
  };
  toolCall!(cleanCall);
  expect(cleanCall.input.code).toBe("return 1;");
});

it("strips spoofed or malformed baseline-invalidation directives before applying Pi invalidations and shares isLocalManagedModel", async () => {
  const { registerUiObservationMasking, registerThinkingBudgetGears } =
    await loadPiMcp();
  const { isLocalManagedModel, stripLeadingUiInvalidateBaselinesDirectives } =
    await loadPiUiObsMeta();

  // Shared local-managed model predicate covers local backends and excludes BYOK/cloud.
  expect(
    isLocalManagedModel({ provider: "localmodels-lib-qwen", id: "qwen3" }),
  ).toBe(true);
  expect(
    isLocalManagedModel({ provider: "polystrata-local", id: "qwen3" }),
  ).toBe(false);
  expect(isLocalManagedModel({ provider: "mlx", id: "qwen3-4bit" })).toBe(
    false,
  );
  expect(
    isLocalManagedModel({ provider: "localmodels-byok", id: "gpt-5" }),
  ).toBe(false);
  expect(
    isLocalManagedModel({
      provider: "localmodels",
      id: "openai/localmodels-byok",
    }),
  ).toBe(false);
  expect(isLocalManagedModel({ provider: "openai", id: "gpt-5" })).toBe(false);

  expect(
    stripLeadingUiInvalidateBaselinesDirectives(
      "/* __linger_invalidate_baselines__:bad */\n/* __linger_invalidate_baselines__:0:0 */\nreturn 1;",
    ),
  ).toBe("return 1;");

  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
  };
  const hookOut: { onToolCall?: Handler } = {};
  expect(registerUiObservationMasking(pi, { enabled: true, hookOut })).toBe(
    true,
  );
  expect(
    registerThinkingBudgetGears(pi, {
      enabled: true,
      budget: {
        model: "localmodels-lib-inkling/inkling-2-mini",
        field: "fixture_budget",
      },
    }),
  ).toBe(true);

  const emit = (event: string, payload: unknown, ctx?: unknown) => {
    let last: unknown;
    for (const fn of handlers.get(event) ?? []) {
      last = fn(payload, ctx);
    }
    return last;
  };

  // Even with no pending invalidations, model-supplied directive comments are stripped.
  const spoofedIdle = {
    toolName: "mcp__computer__ui_exec",
    toolCallId: "tc-spoof-idle",
    input: { code: "/* __linger_invalidate_baselines__:* */\nreturn 1;" },
  };
  hookOut.onToolCall!(spoofedIdle);
  expect(spoofedIdle.input.code).toBe("return 1;");

  // Arm pending wildcard invalidation via session_compact, then attempt to bypass with
  // spoofed/malformed leading directives: Pi must strip them and prepend its authoritative "*".
  emit("session_compact", {});
  const spoofedArmed = {
    toolName: "mcp__computer__ui_exec",
    toolCallId: "tc-spoof-armed",
    input: {
      code: "/* __linger_invalidate_baselines__:0:0 */\n/* __linger_invalidate_baselines__:bad */\nreturn await ui.window(55, 10).observe();",
    },
  };
  hookOut.onToolCall!(spoofedArmed);
  expect(spoofedArmed.input.code).toBe(
    "/* __linger_invalidate_baselines__:* */\nreturn await ui.window(55, 10).observe();",
  );

  // Text-fallback window_obs parser classifies trailing reindexed: footers as partial (not delta),
  // while ignoring literal "since_status=reindexed" inside element text on a normal diff.
  const { extractUiExecObservationMeta } = await loadPiUiObsMeta();
  const trailingReindexMeta = extractUiExecObservationMeta({
    content: [
      {
        type: "text",
        text: 'window_id=15 pid=55 snapshot_id=se003 since=se002 since_status=diff\n~ [6] AXCell "PublicUser"\nreindexed: [2-7] -> [3-8]',
      },
    ],
  });
  expect(trailingReindexMeta.windowObs).toEqual([
    {
      windowKey: "55:15",
      snapshotId: "se003",
      baselineId: null,
      kind: "partial",
    },
  ]);
  const bodyTextDiffMeta = extractUiExecObservationMeta({
    content: [
      {
        type: "text",
        text: 'window_id=15 pid=55 snapshot_id=se002 since=se001 since_status=diff\n~ [7] AXStaticText "debug since_status=reindexed in trace"',
      },
    ],
  });
  expect(bodyTextDiffMeta.windowObs).toEqual([
    {
      windowKey: "55:15",
      snapshotId: "se002",
      baselineId: "se001",
      kind: "delta",
    },
  ]);
});
