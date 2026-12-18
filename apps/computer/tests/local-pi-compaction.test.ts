import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

type EventHandler = (event: unknown, ctx: unknown) => unknown;

interface MessageBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

interface TestMessage {
  role: string;
  content: string | MessageBlock[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  stopReason?: string;
  errorMessage?: string;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
  };
  timestamp?: number;
}

interface CompactionPreparation {
  firstKeptEntryId?: string;
  messagesToSummarize: TestMessage[];
  turnPrefixMessages: TestMessage[];
  isSplitTurn: boolean;
  tokensBefore: number;
  previousSummary?: string;
  fileOps: {
    read: Set<string>;
    written: Set<string>;
    edited: Set<string>;
  };
}

interface CompactionPayload {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  usage?: Record<string, unknown>;
  details?: {
    readFiles?: string[];
    modifiedFiles?: string[];
  };
}

interface BeforeCompactReturn {
  compaction?: CompactionPayload;
  cancel?: boolean;
}

interface StreamOptions {
  maxTokens?: number;
  reasoning?: string;
  cacheRetention?: string;
  signal?: AbortSignal;
  onPayload?: (
    payload: Record<string, unknown>,
    model?: unknown,
  ) =>
    | Promise<Record<string, unknown> | undefined>
    | Record<string, unknown>
    | undefined;
}

interface StreamContext {
  systemPrompt?: string;
  messages?: TestMessage[];
  tools?: Array<{ name: string; description?: string; parameters?: unknown }>;
}

interface PiLocalCompactionExports {
  LOCAL_COMPACTION_MAX_TOKENS: number;
  MIN_LOCAL_COMPACTION_SUMMARY_CHARS: number;
  PREFIX_COMPACTION_PLACEHOLDER: string;
  isLocalCompactionModel: (model: unknown) => boolean;
  consolidateLocalCompactionPreparation: (
    preparation: CompactionPreparation,
  ) => CompactionPreparation;
  resolveLocalCompactionThinkingLevel: (
    model: unknown,
    currentThinkingLevel?: string,
  ) => string;
  resolveLocalCompactionMaxTokens: (model: unknown) => number;
  applyLocalCompactionPayloadOverrides: (
    payload: Record<string, unknown>,
    model: unknown,
    options?: {
      maxTokens?: number;
      disableThinking?: boolean;
      preserveTools?: unknown[];
      restoreExactMaxTokens?: boolean;
    },
  ) => Record<string, unknown>;
  extractAssistantText: (response: unknown) => string;
  hasSubstantiveCompactionText: (text: unknown) => boolean;
  formatCompactionFileOperations: (fileOps: unknown) => {
    readFiles: string[];
    modifiedFiles: string[];
    suffix: string;
  };
  buildEmergencyLocalCompaction: (
    preparation: CompactionPreparation,
  ) => CompactionPayload | undefined;
  shouldUseEmergencyLocalCompaction: (
    result: unknown,
    reason?: string,
  ) => boolean;
  resolveLocalGroupBPreparation: (
    input: {
      preparation: CompactionPreparation;
      effectivePreparation: CompactionPreparation;
      contextWindow: number;
      customInstructions?: string;
    },
    deps: {
      evaluateCompactionAdmission: (
        prep: CompactionPreparation,
        contextWindow: number,
        customInstructions?: string,
      ) => { executable: boolean; tier: number; safeLimit: number };
      clipCompactionPreparation: PiMcpCompactionExports["clipCompactionPreparation"];
    },
  ) => CompactionPreparation;
}

interface PiLocalPrefixCompactionExports {
  LOCAL_COMPACTION_HOT_KV_TTL_MS: number;
  LOCAL_PREFIX_COMPACTION_PROMPT_OVERHEAD_TOKENS: number;
  LOCAL_PREFIX_COMPACTION_SAFETY_MARGIN_TOKENS: number;
  hasEligiblePrefixTail: (liveMessages: unknown, model?: unknown) => boolean;
  hasPostAssistantContextEdit: (branchEntries: unknown) => boolean;
  buildPrefixCompactionInstruction: (customInstructions?: string) => string;
  isValidPrefixCompactionSummary: (summaryText: unknown) => boolean;
}

interface PiMcpCompactionExports {
  COMPACTION_FAILURE_STATUS_KEY: string;
  carryManagedCompactionFileOps: (
    preparation: CompactionPreparation,
    branchEntries: unknown,
  ) => CompactionPreparation;
  clipCompactionPreparation: (
    prep: CompactionPreparation,
    level: number,
    targetTokens: number,
    customInstructions?: string,
    options?: {
      preserveUsers?: boolean;
      historyLength?: number;
    },
  ) => CompactionPreparation | null;
  estimateCompactionTokens: (
    prep: CompactionPreparation,
    customInstructions?: string,
  ) => {
    maxRequestTokens: number;
    historyTokens: number;
    turnPrefixTokens: number;
  };
  evaluateCompactionAdmission: (
    prep: CompactionPreparation,
    contextWindow: number,
    customInstructions?: string,
  ) => { executable: boolean; tier: number; safeLimit: number };
  registerCompactionGuard: (
    pi: unknown,
    options?: {
      compactFn?: (...args: unknown[]) => Promise<unknown>;
      retryDelayMs?: number;
      nowFn?: () => number;
    },
  ) => boolean;
  runGuardedCompaction: (options: {
    preparation: CompactionPreparation;
    fallbackPreparation?: CompactionPreparation;
    localRetryInput?: CompactionPreparation;
    contextWindow: number;
    modelMaxTokens?: number;
    customInstructions?: string;
    signal?: AbortSignal;
    conductCompress: (
      prep: CompactionPreparation,
      attempt: number,
    ) => Promise<Record<string, unknown>>;
    retryDelayMs?: number;
  }) => Promise<{
    status: string;
    failureKind?: string;
    compaction?: CompactionPayload;
    attempts?: number;
  }>;
}

interface PiBundleExports {
  ModelRegistry: new (runtime: unknown) => {
    registerProvider: (name: string, config: Record<string, unknown>) => void;
    find: (provider: string, id: string) => Record<string, unknown> | undefined;
    streamSimple: (
      model: unknown,
      context: unknown,
      options?: unknown,
    ) => Promise<unknown>;
  };
  ModelRuntime: {
    create: (opts: Record<string, unknown>) => Promise<unknown>;
  };
  SessionManager: {
    create: (
      cwd: string,
      sessionDir: string,
    ) => {
      appendMessage: (message: Record<string, unknown>) => string;
      appendCompaction: (
        summary: string,
        firstKeptEntryId: string,
        tokensBefore: number,
        details?: Record<string, unknown>,
        fromHook?: boolean,
      ) => string;
      getSessionFile: () => string | undefined;
      getEntries: () => Array<Record<string, unknown>>;
    };
    open: (sessionFile: string) => {
      getEntries: () => Array<Record<string, unknown>>;
    };
  };
  buildSessionProjection: (entries: Array<Record<string, unknown>>) => {
    messages: Array<Record<string, unknown>>;
  };
}

interface RecordedWireBody {
  max_completion_tokens?: number;
  max_tokens?: number;
  reasoning_effort?: string;
  tools?: Array<Record<string, unknown>>;
  messages?: Array<{ role: string; content?: unknown }>;
}

async function loadLocalCompaction(): Promise<PiLocalCompactionExports> {
  const url = new URL("../tools/pi-local-compaction.mjs", import.meta.url).href;
  return (await import(url)) as PiLocalCompactionExports;
}

async function loadLocalPrefixCompaction(): Promise<PiLocalPrefixCompactionExports> {
  const url = new URL(
    "../tools/pi-local-prefix-compaction.mjs",
    import.meta.url,
  ).href;
  return (await import(url)) as PiLocalPrefixCompactionExports;
}

async function loadPiMcp(): Promise<PiMcpCompactionExports> {
  const url = new URL("../tools/pi-mcp.mjs", import.meta.url).href;
  return (await import(url)) as PiMcpCompactionExports;
}

async function loadPiBundle(): Promise<PiBundleExports> {
  const piBundleUrl = new URL(
    "../node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js",
    import.meta.url,
  ).href;
  return (await import(piBundleUrl)) as PiBundleExports;
}

function writeSseCompletion(
  res: ServerResponse,
  options: {
    id: string;
    content: string;
    model?: string;
    finishReason?: string;
    usage?: {
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
    };
    omitFinishReason?: boolean;
  },
): void {
  const model = options.model ?? "qwen4-24k";
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(
    `data: ${JSON.stringify({
      id: options.id,
      object: "chat.completion.chunk",
      created: 1700000000,
      model,
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: options.content },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  if (options.omitFinishReason) {
    res.end();
    return;
  }
  res.write(
    `data: ${JSON.stringify({
      id: options.id,
      object: "chat.completion.chunk",
      created: 1700000000,
      model,
      choices: [
        { index: 0, delta: {}, finish_reason: options.finishReason ?? "stop" },
      ],
      ...(options.usage ? { usage: options.usage } : {}),
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

async function withLocalWireModel(
  tmpPrefix: string,
  onRequest: (req: {
    rawBody: string;
    body: RecordedWireBody;
    res: ServerResponse;
  }) => void,
  run: (fixture: {
    modelRegistry: InstanceType<PiBundleExports["ModelRegistry"]>;
    wireModel: Record<string, unknown>;
    tmpRoot: string;
  }) => Promise<void>,
): Promise<void> {
  const { ModelRegistry, ModelRuntime } = await loadPiBundle();
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = JSON.parse(rawBody) as RecordedWireBody;
      onRequest({ rawBody, body, res });
    });
  });

  const tmpRoot = await mkdtemp(path.join(tmpdir(), tmpPrefix));
  try {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected TCP address for wire fixture server");
    }

    const runtime = await ModelRuntime.create({
      modelsPath: null,
      authPath: path.join(tmpRoot, "auth.json"),
      allowModelNetwork: false,
    });
    const modelRegistry = new ModelRegistry(runtime);
    modelRegistry.registerProvider("localmodels-lib-qwen4", {
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      apiKey: "local-fixture-key",
      api: "openai-completions",
      models: [
        {
          id: "qwen4-24k",
          name: "qwen4-24k",
          contextWindow: 24576,
          maxTokens: 8192,
          reasoning: true,
          compat: { supportsDeveloperRole: false },
          thinkingLevelMap: { off: "none" },
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    });
    const wireModel = modelRegistry.find("localmodels-lib-qwen4", "qwen4-24k");
    expect(wireModel).toBeTruthy();
    await run({ modelRegistry, wireModel: wireModel!, tmpRoot });
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

async function createDiskSessionFixture(
  tmpRoot: string,
  subdir: string,
  messages: TestMessage[],
  keptText = "Kept tail entry after split turn.",
  priorCompactionSummary?: string,
): Promise<{
  keptEntryId: string;
  reloadProjection: () => {
    messages: Array<Record<string, unknown>>;
    entries: Array<Record<string, unknown>>;
  };
  persistAndReloadProjection: (compaction: CompactionPayload) => {
    messages: Array<Record<string, unknown>>;
    entries: Array<Record<string, unknown>>;
  };
}> {
  const { SessionManager, buildSessionProjection } = await loadPiBundle();
  const sessionManager = SessionManager.create(
    tmpRoot,
    path.join(tmpRoot, subdir),
  );
  if (priorCompactionSummary !== undefined) {
    sessionManager.appendMessage({
      role: "user",
      content: [{ type: "text", text: "Earlier compacted conversation." }],
      timestamp: 500,
    });
    const priorKeptId = sessionManager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Prior checkpoint boundary." }],
      stopReason: "stop",
      timestamp: 501,
    });
    sessionManager.appendCompaction(
      priorCompactionSummary,
      priorKeptId,
      14000,
      { readFiles: [], modifiedFiles: [] },
      true,
    );
  }
  for (const msg of messages) {
    sessionManager.appendMessage(msg as unknown as Record<string, unknown>);
  }
  const keptEntryId = sessionManager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: keptText }],
    stopReason: "stop",
    timestamp: 3000,
  });
  const reloadFromDisk = () => {
    const sessionFile = sessionManager.getSessionFile();
    expect(sessionFile).toBeTruthy();
    const reloaded = SessionManager.open(sessionFile!);
    const entries = reloaded.getEntries();
    return {
      entries,
      messages: buildSessionProjection(entries).messages,
    };
  };
  return {
    keptEntryId,
    reloadProjection: reloadFromDisk,
    persistAndReloadProjection(compaction: CompactionPayload) {
      sessionManager.appendCompaction(
        compaction.summary,
        compaction.firstKeptEntryId,
        compaction.tokensBefore,
        compaction.details,
        true,
      );
      return reloadFromDisk();
    },
  };
}

interface MockPiHarness {
  pi: {
    on: (event: string, handler: EventHandler) => void;
    getActiveTools: () => string[];
    getAllTools: () => Array<{
      name: string;
      description: string;
      parameters: Record<string, unknown>;
    }>;
  };
  emit: (eventName: string, event: unknown, ctx: unknown) => Promise<unknown>;
}

function createMockPi(activeTools: string[] = ["read", "bash"]): MockPiHarness {
  const handlers = new Map<string, EventHandler[]>();
  const allTools = [
    {
      name: "read",
      description: "Read a file",
      parameters: { type: "object", properties: { path: { type: "string" } } },
    },
    {
      name: "bash",
      description: "Run shell command",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
      },
    },
  ];
  return {
    pi: {
      on(event: string, handler: EventHandler) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      getActiveTools: () => [...activeTools],
      getAllTools: () => allTools,
    },
    async emit(eventName: string, event: unknown, ctx: unknown) {
      let lastResult: unknown;
      for (const handler of handlers.get(eventName) ?? []) {
        const result = await handler(event, ctx);
        if (result !== undefined) {
          lastResult = result;
        }
      }
      return lastResult;
    },
  };
}

function makeSplitPreparation(
  overrides: Partial<CompactionPreparation> = {},
): CompactionPreparation {
  return {
    firstKeptEntryId: "entry-kept-1",
    messagesToSummarize: [
      {
        role: "user",
        content: [{ type: "text", text: "Deploy the release artifact." }],
        timestamp: 1000,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Checking build metadata first." }],
        timestamp: 1100,
      },
    ],
    turnPrefixMessages: [
      {
        role: "user",
        content: [{ type: "text", text: "Also verify checksum SHA-256." }],
        timestamp: 1200,
      },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call_1",
            name: "bash",
            arguments: { command: "shasum -a 256 dist.tar.gz" },
          },
        ],
        timestamp: 1300,
      },
    ],
    isSplitTurn: true,
    tokensBefore: 12000,
    fileOps: {
      read: new Set<string>(["README.md", "src/app.ts"]),
      written: new Set<string>(["src/app.ts"]),
      edited: new Set<string>(["src/config.ts"]),
    },
    ...overrides,
  };
}

function makeBranchEntries(
  options: {
    includeSystem?: boolean;
    systemContent?: string;
    tailRole?: "assistant" | "toolResult" | "user";
  } = {},
): Array<Record<string, unknown>> {
  const {
    includeSystem = false,
    systemContent = "You are Linger local assistant.",
    tailRole = "assistant",
  } = options;
  const entries: Array<Record<string, unknown>> = [];
  let parentId: string | null = null;
  const pushMessage = (id: string, message: Record<string, unknown>) => {
    entries.push({
      type: "message",
      id,
      parentId,
      timestamp: "2026-01-01T00:00:00.000Z",
      message,
    });
    parentId = id;
  };
  if (includeSystem) {
    pushMessage("sys-1", {
      role: "system",
      content: systemContent,
      timestamp: 900,
    });
  }
  pushMessage("u-1", {
    role: "user",
    content: [{ type: "text", text: "Inspect src/app.ts and fix port." }],
    timestamp: 1000,
  });
  pushMessage("a-1", {
    role: "assistant",
    content: [
      { type: "text", text: "Checked src/app.ts and prepared patch." },
      ...(tailRole === "toolResult"
        ? [
            {
              type: "toolCall",
              id: "call_read_1",
              name: "read",
              arguments: { path: "src/app.ts" },
            },
          ]
        : []),
    ],
    stopReason: tailRole === "toolResult" ? "toolUse" : "stop",
    timestamp: 1100,
  });
  if (tailRole === "toolResult") {
    pushMessage("tr-1", {
      role: "toolResult",
      toolCallId: "call_read_1",
      toolName: "read",
      content: [{ type: "text", text: "export const PORT = 8080;" }],
      isError: false,
      timestamp: 1200,
    });
  } else if (tailRole === "user") {
    pushMessage("u-2", {
      role: "user",
      content: [{ type: "text", text: "Wait, hold on." }],
      timestamp: 1200,
    });
  }
  return entries;
}

const VALID_PREFIX_SUMMARY = [
  "## Goal",
  "Update src/app.ts port configuration and verify SHA-256 release artifacts.",
  "",
  "## Constraints & Preferences",
  "- Keep backward compatibility.",
  "",
  "## Progress",
  "### Done",
  "- Read README.md and src/app.ts.",
  "### In Progress",
  "- Updating src/config.ts.",
  "### Blocked",
  "- None.",
  "",
  "## Key Decisions",
  "- Default port remains 8080.",
  "",
  "## Next Steps",
  "- Run verification suite.",
  "",
  "## Critical Context",
  "- Target file: src/app.ts.",
].join("\n");

async function warmForegroundTurn(
  harness: MockPiHarness,
  ctx: Record<string, unknown>,
  foregroundTools: Array<Record<string, unknown>>,
): Promise<void> {
  await harness.emit("agent_start", {}, ctx);
  await harness.emit("turn_start", { turnIndex: 0 }, ctx);
  await harness.emit(
    "before_provider_request",
    { payload: { max_tokens: 8192, tools: foregroundTools } },
    ctx,
  );
  await harness.emit(
    "message_end",
    {
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Completed step." }],
      },
    },
    ctx,
  );
  await harness.emit(
    "agent_end",
    {
      messages: [
        {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "Completed step." }],
        },
      ],
    },
    ctx,
  );
}

it("scopes local compaction strictly to managed local providers and keeps cloud/loopback BYOK proxies on the standard path", async () => {
  const { isLocalCompactionModel } = await loadLocalCompaction();
  const { registerCompactionGuard } = await loadPiMcp();

  for (const model of [
    { provider: "localmodels-lib-qwen", id: "qwen3" },
    { provider: "localmodels-polystrata", id: "qwen3-14b" },
    { provider: "polystrata", id: "qwen3-32b" },
    { provider: "strata", id: "qwen3-8b" },
    { provider: "mlx", id: "qwen3-4bit" },
    { provider: "llama.cpp", id: "qwen3" },
  ]) {
    expect(isLocalCompactionModel(model), model.provider).toBe(true);
  }

  for (const model of [
    {
      provider: "localmodels-byok",
      id: "gpt-5",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:41234/v1",
    },
    {
      provider: "litellm",
      id: "gpt-5",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:4000/v1",
    },
    {
      provider: "anthropic",
      id: "claude-sonnet-4-6",
      baseUrl: "https://api.anthropic.com/v1",
    },
    {
      provider: "openai",
      id: "gpt-5",
      baseUrl: "https://api.openai.com/v1",
    },
    {
      provider: "localmodels-byok",
      id: "gpt-5",
      api: "openai-completions",
      baseUrl: "https://api.openai.com/v1",
    },
    {
      provider: "fixture-openai",
      id: "gpt-test",
      api: "openai-responses",
      baseUrl: "http://127.0.0.1:18100/v1",
    },
    undefined,
  ]) {
    expect(isLocalCompactionModel(model), model?.provider ?? "undefined").toBe(
      false,
    );
  }

  // Loopback localmodels-byok proxy must stay on the unmodified cloud path:
  // no Group C, no split consolidation, original thinkingLevel preserved, no Group D.
  const harness = createMockPi(["read"]);
  let nowMs = 1_500_000;
  let streamCalls = 0;
  let seenPrep: CompactionPreparation | undefined;
  let seenThinking: unknown;
  registerCompactionGuard(harness.pi, {
    retryDelayMs: 0,
    nowFn: () => nowMs,
    compactFn: async (prep, _m, _k, _h, _ci, _sig, thinkingLevel) => {
      seenPrep = prep as CompactionPreparation;
      seenThinking = thinkingLevel;
      return {
        summary: "Cloud BYOK proxy compaction.",
        firstKeptEntryId: (prep as CompactionPreparation).firstKeptEntryId,
        tokensBefore: (prep as CompactionPreparation).tokensBefore,
        details: { readFiles: [], modifiedFiles: [] },
      };
    },
  });
  const byokLoopbackCtx = {
    model: {
      provider: "localmodels-byok",
      id: "gpt-5",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:41234/v1",
      contextWindow: 128000,
      maxTokens: 16384,
      reasoning: true,
      thinkingLevelMap: { off: "none", high: "high" },
    },
    thinkingLevel: "high",
    getSystemPrompt: () => "Cloud BYOK prompt.",
    modelRegistry: {
      streamSimple: async () => {
        streamCalls += 1;
        return {
          [Symbol.asyncIterator]: async function* () {},
          result: async () => ({
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: VALID_PREFIX_SUMMARY }],
          }),
        };
      },
    },
    ui: { setStatus: () => undefined },
    abort: () => undefined,
  };
  await warmForegroundTurn(harness, byokLoopbackCtx, []);
  nowMs += 1_000;
  const byokRes = (await harness.emit(
    "session_before_compact",
    {
      reason: "threshold",
      preparation: makeSplitPreparation({ tokensBefore: 12000 }),
      branchEntries: makeBranchEntries({ tailRole: "assistant" }),
    },
    byokLoopbackCtx,
  )) as BeforeCompactReturn;
  expect(streamCalls).toBe(0);
  expect(seenPrep?.isSplitTurn).toBe(true);
  expect(seenThinking).toBe("high");
  expect(byokRes.compaction?.summary).toBe("Cloud BYOK proxy compaction.");
});

it("consolidates split-turn preparations into one pass without mutating inputs", async () => {
  const { consolidateLocalCompactionPreparation } = await loadLocalCompaction();

  const original = makeSplitPreparation();
  const originalMessagesSnapshot = [...original.messagesToSummarize];
  const originalPrefixSnapshot = [...original.turnPrefixMessages];

  const consolidated = consolidateLocalCompactionPreparation(original);
  expect(consolidated).not.toBe(original);
  expect(consolidated.isSplitTurn).toBe(false);
  expect(consolidated.turnPrefixMessages).toEqual([]);
  expect(consolidated.messagesToSummarize).toHaveLength(
    originalMessagesSnapshot.length + originalPrefixSnapshot.length,
  );
  expect(consolidated.messagesToSummarize).toEqual([
    ...originalMessagesSnapshot,
    ...originalPrefixSnapshot,
  ]);
  expect(consolidated.firstKeptEntryId).toBe("entry-kept-1");
  expect(consolidated.fileOps).toBe(original.fileOps);

  // Input preparation remains untouched.
  expect(original.isSplitTurn).toBe(true);
  expect(original.messagesToSummarize).toEqual(originalMessagesSnapshot);
  expect(original.turnPrefixMessages).toEqual(originalPrefixSnapshot);

  // Non-split preparation returns the same reference unchanged.
  const nonSplit = makeSplitPreparation({
    isSplitTurn: false,
    turnPrefixMessages: [],
  });
  expect(consolidateLocalCompactionPreparation(nonSplit)).toBe(nonSplit);

  // Single-turn split (empty messagesToSummarize) is already 1-pass in Pi and
  // must return the exact same reference unchanged so retry clips turnPrefixMessages
  // instead of resending an identical unclipped payload.
  const singleTurnSplit = makeSplitPreparation({
    isSplitTurn: true,
    messagesToSummarize: [],
  });
  expect(consolidateLocalCompactionPreparation(singleTurnSplit)).toBe(
    singleTurnSplit,
  );
});

it("runs hot prefix-preserving Group C compaction on local threshold without calling Group B", async () => {
  const { registerCompactionGuard } = await loadPiMcp();
  const harness = createMockPi(["read", "bash"]);
  let nowMs = 1_000_000;
  let compactCalls = 0;

  registerCompactionGuard(harness.pi, {
    retryDelayMs: 0,
    nowFn: () => nowMs,
    compactFn: async () => {
      compactCalls += 1;
      throw new Error("Group B must not run when Group C succeeds");
    },
  });

  const foregroundTools = [
    {
      type: "function",
      function: {
        name: "read",
        description: "Read a file",
        parameters: { type: "object" },
      },
    },
    {
      type: "function",
      function: {
        name: "bash",
        description: "Run shell command",
        parameters: { type: "object" },
      },
    },
  ];
  const captured: Array<{
    context: StreamContext;
    options: StreamOptions;
    transformedPayload: Record<string, unknown> | undefined;
  }> = [];

  const localModel = {
    provider: "localmodels-lib-qwen",
    id: "qwen3-14b",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:18100/v1",
    contextWindow: 32768,
    maxTokens: 8192,
    reasoning: true,
    thinkingLevelMap: {
      off: "none",
      low: "low",
      medium: "medium",
      high: "high",
    },
  };
  const ctx = {
    model: localModel,
    thinkingLevel: "high",
    getSystemPrompt: () => "You are Linger local assistant.",
    modelRegistry: {
      streamSimple: async (
        model: unknown,
        context: StreamContext,
        options: StreamOptions,
      ) => {
        const transformedPayload = await options.onPayload?.(
          {
            model: "qwen3-14b",
            max_tokens: 8192,
            reasoning_budget: 96,
            tools: [{ type: "function", function: { name: "stale" } }],
          },
          model,
        );
        captured.push({ context, options, transformedPayload });
        const message = {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: VALID_PREFIX_SUMMARY }],
          usage: { input: 12000, output: 180, cacheRead: 11800, cacheWrite: 0 },
        };
        return {
          [Symbol.asyncIterator]: async function* () {},
          result: async () => message,
        };
      },
    },
    ui: { setStatus: () => undefined },
    abort: () => undefined,
  };

  await warmForegroundTurn(harness, ctx, foregroundTools);
  nowMs += 5_000;

  const prep = makeSplitPreparation({ tokensBefore: 12000 });
  const result = (await harness.emit(
    "session_before_compact",
    {
      reason: "threshold",
      preparation: prep,
      branchEntries: makeBranchEntries({ tailRole: "assistant" }),
    },
    ctx,
  )) as BeforeCompactReturn;

  expect(compactCalls).toBe(0);
  expect(captured).toHaveLength(1);
  const call = captured[0]!;
  expect(call.context.systemPrompt).toBe("You are Linger local assistant.");
  expect(call.context.tools?.map((t) => t.name)).toEqual(["read", "bash"]);
  expect(call.context.messages).toHaveLength(3);
  expect(call.context.messages?.[2]?.role).toBe("user");
  const instructionBlock = (
    call.context.messages?.[2]?.content as MessageBlock[]
  )[0]?.text;
  expect(instructionBlock).toContain("[SYSTEM COMPACTION — DO NOT CALL TOOLS]");
  expect(instructionBlock).toContain("## Critical Context");
  expect(call.options.maxTokens).toBe(2048);
  expect(call.options.cacheRetention).toBe("none");
  expect(call.options.reasoning).toBeUndefined();
  expect(call.transformedPayload).toEqual({
    model: "qwen3-14b",
    max_tokens: 2048,
    reasoning_effort: "none",
    tools: foregroundTools,
  });
  expect(result.compaction).toBeDefined();
  expect(result.compaction?.firstKeptEntryId).toBe("entry-kept-1");
  expect(result.compaction?.tokensBefore).toBe(12000);
  expect(result.compaction?.summary).toContain("## Goal");
  expect(result.compaction?.summary).toContain(
    "<read-files>\nREADME.md\n</read-files>",
  );
  expect(result.compaction?.summary).toContain(
    "<modified-files>\nsrc/app.ts\nsrc/config.ts\n</modified-files>",
  );
  expect(result.compaction?.details).toEqual({
    readFiles: ["README.md"],
    modifiedFiles: ["src/app.ts", "src/config.ts"],
  });
});

it("strips projected role:system messages in Group C so systemPrompt is never duplicated", async () => {
  const { registerCompactionGuard } = await loadPiMcp();
  const harness = createMockPi(["read"]);
  let nowMs = 2_000_000;

  registerCompactionGuard(harness.pi, {
    retryDelayMs: 0,
    nowFn: () => nowMs,
    compactFn: async () => {
      throw new Error("Group B should not run");
    },
  });

  const capturedContexts: StreamContext[] = [];
  const localModel = {
    provider: "polystrata",
    id: "qwen3-8b",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:18100/v1",
    contextWindow: 32768,
    maxTokens: 4096,
    reasoning: false,
  };
  const makeCtx = (withGetSystemPrompt: boolean) => ({
    model: localModel,
    thinkingLevel: "off",
    ...(withGetSystemPrompt
      ? { getSystemPrompt: () => "Live system prompt from ctx." }
      : {}),
    modelRegistry: {
      streamSimple: async (_model: unknown, context: StreamContext) => {
        capturedContexts.push(context);
        return {
          [Symbol.asyncIterator]: async function* () {},
          result: async () => ({
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: VALID_PREFIX_SUMMARY }],
          }),
        };
      },
    },
    ui: { setStatus: () => undefined },
    abort: () => undefined,
  });

  // Case 1: ctx.getSystemPrompt() present while branchEntries also carries role:"system".
  const ctx1 = makeCtx(true);
  await warmForegroundTurn(harness, ctx1, []);
  nowMs += 1_000;
  const res1 = (await harness.emit(
    "session_before_compact",
    {
      reason: "threshold",
      preparation: makeSplitPreparation({ tokensBefore: 8000 }),
      branchEntries: makeBranchEntries({
        includeSystem: true,
        systemContent: "Projected system prompt from transcript.",
        tailRole: "toolResult",
      }),
    },
    ctx1,
  )) as BeforeCompactReturn;
  expect(res1.compaction).toBeDefined();
  expect(capturedContexts[0]?.systemPrompt).toBe(
    "Live system prompt from ctx.",
  );
  expect(
    capturedContexts[0]?.messages?.some((msg) => msg.role === "system"),
  ).toBe(false);

  // Case 2: ctx.getSystemPrompt() absent; falls back to projected system message text once.
  const ctx2 = makeCtx(false);
  await warmForegroundTurn(harness, ctx2, []);
  nowMs += 1_000;
  const res2 = (await harness.emit(
    "session_before_compact",
    {
      reason: "threshold",
      preparation: makeSplitPreparation({ tokensBefore: 8000 }),
      branchEntries: makeBranchEntries({
        includeSystem: true,
        systemContent: "Projected system prompt from transcript.",
        tailRole: "assistant",
      }),
    },
    ctx2,
  )) as BeforeCompactReturn;
  expect(res2.compaction).toBeDefined();
  expect(capturedContexts[1]?.systemPrompt).toBe(
    "Projected system prompt from transcript.",
  );
  expect(
    capturedContexts[1]?.messages?.some((msg) => msg.role === "system"),
  ).toBe(false);
});

it("falls back cleanly from Group C toolCall misfire, length truncation, short output, and errors to 1-pass Group B", async () => {
  const { registerCompactionGuard } = await loadPiMcp();

  type MisfireMode = "toolCall" | "length" | "short" | "throw";
  for (const mode of [
    "toolCall",
    "length",
    "short",
    "throw",
  ] as MisfireMode[]) {
    const harness = createMockPi(["read"]);
    let nowMs = 3_000_000;
    const seenGroupB: Array<{
      prep: CompactionPreparation;
      thinkingLevel: unknown;
      payload: Record<string, unknown> | undefined;
    }> = [];

    registerCompactionGuard(harness.pi, {
      retryDelayMs: 0,
      nowFn: () => nowMs,
      compactFn: async (
        prep,
        model,
        _key,
        _headers,
        _instructions,
        _signal,
        thinkingLevel,
        streamFn,
      ) => {
        const sf = streamFn as (
          m: unknown,
          c: unknown,
          o: StreamOptions,
        ) => Promise<{ result: () => Promise<unknown> }>;
        let groupBPayload: Record<string, unknown> | undefined;
        const stream = await sf(
          model,
          {},
          {
            onPayload: async (p) => {
              groupBPayload = p;
              return undefined;
            },
          },
        );
        await stream.result();
        seenGroupB.push({
          prep: prep as CompactionPreparation,
          thinkingLevel,
          payload: groupBPayload,
        });
        return {
          summary: "Group B fallback summary.",
          firstKeptEntryId: (prep as CompactionPreparation).firstKeptEntryId,
          tokensBefore: (prep as CompactionPreparation).tokensBefore,
          details: { readFiles: [], modifiedFiles: [] },
        };
      },
    });

    const foregroundTools = [
      { type: "function", function: { name: "read", parameters: {} } },
    ];
    let streamCalls = 0;
    let groupBTransformedPayload: Record<string, unknown> | undefined;
    const localModel = {
      provider: "localmodels-lib-qwen",
      id: "qwen3-14b",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:18100/v1",
      contextWindow: 32768,
      maxTokens: 8192,
      reasoning: true,
      thinkingLevelMap: {
        off: "none",
        low: "low",
        medium: "medium",
        high: "high",
      },
    };
    const ctx = {
      model: localModel,
      thinkingLevel: "high",
      getSystemPrompt: () => "System prompt.",
      modelRegistry: {
        streamSimple: async (
          model: unknown,
          _context: StreamContext,
          options: StreamOptions,
        ) => {
          streamCalls += 1;
          if (streamCalls === 1) {
            if (mode === "throw") {
              throw new Error("transient local failure");
            }
            return {
              [Symbol.asyncIterator]: async function* () {},
              result: async () =>
                mode === "toolCall"
                  ? {
                      role: "assistant",
                      stopReason: "stop",
                      content: [
                        { type: "text", text: VALID_PREFIX_SUMMARY },
                        {
                          type: "toolCall",
                          id: "bad-call",
                          name: "read",
                          arguments: { path: "README.md" },
                        },
                      ],
                    }
                  : mode === "length"
                    ? {
                        role: "assistant",
                        stopReason: "length",
                        content: [{ type: "text", text: VALID_PREFIX_SUMMARY }],
                      }
                    : {
                        role: "assistant",
                        stopReason: "stop",
                        content: [{ type: "text", text: "too short" }],
                      },
            };
          }
          groupBTransformedPayload = await options.onPayload?.(
            { model: "qwen3-14b", max_tokens: 8192 },
            model,
          );
          return {
            [Symbol.asyncIterator]: async function* () {},
            result: async () => ({
              role: "assistant",
              stopReason: "stop",
              content: [{ type: "text", text: "Group B summary" }],
            }),
          };
        },
      },
      ui: { setStatus: () => undefined },
      abort: () => undefined,
    };

    await warmForegroundTurn(harness, ctx, foregroundTools);
    nowMs += 2_000;

    const result = (await harness.emit(
      "session_before_compact",
      {
        reason: "threshold",
        preparation: makeSplitPreparation({ tokensBefore: 10000 }),
        branchEntries: makeBranchEntries({ tailRole: "assistant" }),
      },
      ctx,
    )) as BeforeCompactReturn;

    expect(streamCalls).toBe(2);
    expect(seenGroupB).toHaveLength(1);
    expect(seenGroupB[0]?.prep.isSplitTurn).toBe(false);
    expect(seenGroupB[0]?.prep.turnPrefixMessages).toEqual([]);
    expect(seenGroupB[0]?.prep.messagesToSummarize).toHaveLength(4);
    expect(seenGroupB[0]?.thinkingLevel).toBe("off");
    expect(groupBTransformedPayload).toEqual({
      model: "qwen3-14b",
      max_tokens: 2048,
      reasoning_effort: "none",
    });
    expect(groupBTransformedPayload?.tools).toBeUndefined();
    expect(result.compaction?.summary).toBe("Group B fallback summary.");
  }
});

it("skips Group C on overflow, stale KV, insufficient headroom, and user-tail transcripts", async () => {
  const { registerCompactionGuard } = await loadPiMcp();
  const { LOCAL_COMPACTION_HOT_KV_TTL_MS } = await loadLocalPrefixCompaction();

  const scenarios: Array<{
    name: string;
    reason: "threshold" | "overflow";
    elapsedMs: number;
    tokensBefore: number;
    contextWindow: number;
    tailRole: "assistant" | "user";
    resetViaCompact?: boolean;
  }> = [
    {
      name: "overflow reason",
      reason: "overflow",
      elapsedMs: 1_000,
      tokensBefore: 10000,
      contextWindow: 32768,
      tailRole: "assistant",
    },
    {
      name: "stale KV past TTL",
      reason: "threshold",
      elapsedMs: LOCAL_COMPACTION_HOT_KV_TTL_MS + 1,
      tokensBefore: 10000,
      contextWindow: 32768,
      tailRole: "assistant",
    },
    {
      name: "insufficient headroom",
      reason: "threshold",
      elapsedMs: 1_000,
      tokensBefore: 22500,
      contextWindow: 24576,
      tailRole: "assistant",
    },
    {
      name: "trailing user message",
      reason: "threshold",
      elapsedMs: 1_000,
      tokensBefore: 10000,
      contextWindow: 32768,
      tailRole: "user",
    },
    {
      name: "cleared by prior session_compact",
      reason: "threshold",
      elapsedMs: 1_000,
      tokensBefore: 10000,
      contextWindow: 32768,
      tailRole: "assistant",
      resetViaCompact: true,
    },
  ];

  for (const scenario of scenarios) {
    const harness = createMockPi(["read"]);
    let nowMs = 4_000_000;
    let groupCStreamCalls = 0;
    let groupBCompactCalls = 0;

    registerCompactionGuard(harness.pi, {
      retryDelayMs: 0,
      nowFn: () => nowMs,
      compactFn: async (prep) => {
        groupBCompactCalls += 1;
        return {
          summary: `group-b:${scenario.name}`,
          firstKeptEntryId: (prep as CompactionPreparation).firstKeptEntryId,
          tokensBefore: (prep as CompactionPreparation).tokensBefore,
          details: { readFiles: [], modifiedFiles: [] },
        };
      },
    });

    const ctx = {
      model: {
        provider: "localmodels-lib-qwen",
        id: "qwen3-14b",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:18100/v1",
        contextWindow: scenario.contextWindow,
        maxTokens: 4096,
        reasoning: true,
      },
      thinkingLevel: "high",
      getSystemPrompt: () => "System prompt.",
      modelRegistry: {
        streamSimple: async () => {
          groupCStreamCalls += 1;
          return {
            [Symbol.asyncIterator]: async function* () {},
            result: async () => ({
              role: "assistant",
              stopReason: "stop",
              content: [{ type: "text", text: VALID_PREFIX_SUMMARY }],
            }),
          };
        },
      },
      ui: { setStatus: () => undefined },
      abort: () => undefined,
    };

    await warmForegroundTurn(harness, ctx, []);
    if (scenario.resetViaCompact) {
      await harness.emit("session_compact", {}, ctx);
    }
    nowMs += scenario.elapsedMs;

    const result = (await harness.emit(
      "session_before_compact",
      {
        reason: scenario.reason,
        preparation: makeSplitPreparation({
          tokensBefore: scenario.tokensBefore,
        }),
        branchEntries: makeBranchEntries({ tailRole: scenario.tailRole }),
      },
      ctx,
    )) as BeforeCompactReturn;

    expect(groupCStreamCalls, scenario.name).toBe(0);
    expect(groupBCompactCalls, scenario.name).toBe(1);
    expect(result.compaction?.summary, scenario.name).toBe(
      `group-b:${scenario.name}`,
    );
  }
});

it("steps down thinking-only local models (thinkingLevelMap.off === null) to the lowest non-null level without injecting off parameters", async () => {
  const {
    applyLocalCompactionPayloadOverrides,
    resolveLocalCompactionThinkingLevel,
  } = await loadLocalCompaction();
  const { registerCompactionGuard } = await loadPiMcp();

  const thinkingOnlyModel = {
    provider: "localmodels-lib-r1",
    id: "deepseek-r1-local",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:18100/v1",
    contextWindow: 32768,
    maxTokens: 8192,
    reasoning: true,
    thinkingLevelMap: { off: null, low: "low", medium: "medium", high: "high" },
  };

  expect(resolveLocalCompactionThinkingLevel(thinkingOnlyModel, "off")).toBe(
    "low",
  );
  expect(resolveLocalCompactionThinkingLevel(thinkingOnlyModel, "high")).toBe(
    "low",
  );
  expect(resolveLocalCompactionThinkingLevel(thinkingOnlyModel, "medium")).toBe(
    "low",
  );
  expect(
    resolveLocalCompactionThinkingLevel({
      provider: "localmodels-lib-r1",
      id: "r1-min",
      thinkingLevelMap: { off: null, minimal: "minimal", low: "low" },
    }),
  ).toBe("minimal");
  expect(
    resolveLocalCompactionThinkingLevel({
      provider: "localmodels-lib-r1",
      id: "r1-empty",
      thinkingLevelMap: { off: null },
    }),
  ).toBe("low");

  const rawPayload = { model: "deepseek-r1-local", max_tokens: 8192 };
  const overridden = applyLocalCompactionPayloadOverrides(
    rawPayload,
    thinkingOnlyModel,
    { maxTokens: 2048, disableThinking: true },
  );
  expect(overridden).toEqual({
    model: "deepseek-r1-local",
    max_tokens: 2048,
  });
  expect(overridden.reasoning_effort).toBeUndefined();
  expect(overridden.enable_thinking).toBeUndefined();
  expect(overridden.chat_template_kwargs).toBeUndefined();

  // End-to-end Group C and Group B both step down from "high" to "low" and cap maxTokens <= 2048.
  const harness = createMockPi(["read"]);
  let nowMs = 5_000_000;
  let capturedGroupBThinking: unknown;
  let capturedGroupCOptions: StreamOptions | undefined;
  let capturedGroupCPayload: Record<string, unknown> | undefined;

  registerCompactionGuard(harness.pi, {
    retryDelayMs: 0,
    nowFn: () => nowMs,
    compactFn: async (
      prep,
      _model,
      _key,
      _headers,
      _instructions,
      _signal,
      thinkingLevel,
    ) => {
      capturedGroupBThinking = thinkingLevel;
      return {
        summary: "Group B thinking-only summary.",
        firstKeptEntryId: (prep as CompactionPreparation).firstKeptEntryId,
        tokensBefore: (prep as CompactionPreparation).tokensBefore,
        details: { readFiles: [], modifiedFiles: [] },
      };
    },
  });

  const ctx = {
    model: thinkingOnlyModel,
    thinkingLevel: "high",
    getSystemPrompt: () => "System prompt.",
    modelRegistry: {
      streamSimple: async (
        model: unknown,
        _context: StreamContext,
        options: StreamOptions,
      ) => {
        capturedGroupCOptions = options;
        capturedGroupCPayload = await options.onPayload?.(
          { model: "deepseek-r1-local", max_tokens: 8192 },
          model,
        );
        return {
          [Symbol.asyncIterator]: async function* () {},
          result: async () => ({
            role: "assistant",
            stopReason: "length",
            content: [{ type: "text", text: "truncated" }],
          }),
        };
      },
    },
    ui: { setStatus: () => undefined },
    abort: () => undefined,
  };

  await warmForegroundTurn(harness, ctx, []);
  nowMs += 1_000;

  await harness.emit(
    "session_before_compact",
    {
      reason: "threshold",
      preparation: makeSplitPreparation({ tokensBefore: 8000 }),
      branchEntries: makeBranchEntries({ tailRole: "assistant" }),
    },
    ctx,
  );

  expect(capturedGroupCOptions?.reasoning).toBe("low");
  expect(capturedGroupCOptions?.maxTokens).toBe(2048);
  expect(capturedGroupCPayload?.max_tokens).toBe(2048);
  expect(capturedGroupCPayload?.reasoning_effort).toBeUndefined();
  expect(capturedGroupCPayload?.enable_thinking).toBeUndefined();
  expect(capturedGroupBThinking).toBe("low");
});

it("applies qwen-chat-template, qwen, and defensive token-cap payload overrides without mutating input", async () => {
  const { applyLocalCompactionPayloadOverrides } = await loadLocalCompaction();

  const qwenChatTemplateModel = {
    provider: "localmodels-lib-qwen",
    id: "qwen3-8b",
    reasoning: true,
    compat: {
      thinkingFormat: "qwen-chat-template",
      maxTokensField: "max_tokens",
    },
  };
  const inputPayload = {
    model: "qwen3-8b",
    max_tokens: 8192,
    reasoning_budget: 96,
    chat_template_kwargs: { preserve_thinking: true },
  };
  const qwenResult = applyLocalCompactionPayloadOverrides(
    inputPayload,
    qwenChatTemplateModel,
    { maxTokens: 2048, disableThinking: true },
  );
  expect(qwenResult).toEqual({
    model: "qwen3-8b",
    max_tokens: 2048,
    chat_template_kwargs: { preserve_thinking: true, enable_thinking: false },
  });
  expect(inputPayload.max_tokens).toBe(8192);
  expect(inputPayload.reasoning_budget).toBe(96);
  expect(inputPayload.chat_template_kwargs).toEqual({
    preserve_thinking: true,
  });

  const qwenTopLevel = applyLocalCompactionPayloadOverrides(
    { model: "qwen3", max_completion_tokens: 4096 },
    {
      provider: "polystrata",
      id: "qwen3",
      reasoning: true,
      compat: { thinkingFormat: "qwen" },
    },
    { maxTokens: 2048, disableThinking: true },
  );
  expect(qwenTopLevel).toEqual({
    model: "qwen3",
    max_completion_tokens: 2048,
    enable_thinking: false,
  });

  const responsesDef = applyLocalCompactionPayloadOverrides(
    { model: "m", max_output_tokens: 4096 },
    { provider: "localmodels-lib-test", id: "m", api: "openai-responses" },
    { maxTokens: 2048, disableThinking: false },
  );
  expect(responsesDef).toEqual({
    model: "m",
    max_output_tokens: 2048,
  });
  expect("max_tokens" in responsesDef).toBe(false);
});

it("aligns Group B modelMaxTokens to localMaxTokens so a 2048-token cap stop is not misclassified as context overflow", async () => {
  const { COMPACTION_FAILURE_STATUS_KEY, registerCompactionGuard } =
    await loadPiMcp();
  const harness = createMockPi(["read"]);
  const statuses: Array<{ key: string; text: string }> = [];
  let compactCalls = 0;

  registerCompactionGuard(harness.pi, {
    retryDelayMs: 0,
    compactFn: async (_prep, model, _k, _h, _ci, _sig, _tl, streamFn) => {
      compactCalls += 1;
      const sf = streamFn as (
        m: unknown,
        c: unknown,
        o: StreamOptions,
      ) => Promise<{ result: () => Promise<unknown> }>;
      const stream = await sf(model, {}, {});
      const msg = (await stream.result()) as { stopReason: string };
      if (msg.stopReason === "length") {
        throw new Error("Summarization failed: generation hit the token cap");
      }
      return {
        summary: "unreachable",
        firstKeptEntryId: "",
        tokensBefore: 4000,
        details: { readFiles: [], modifiedFiles: [] },
      };
    },
  });

  const ctx = {
    model: {
      provider: "localmodels-lib-qwen",
      id: "qwen3-14b",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:18100/v1",
      contextWindow: 32768,
      maxTokens: 8192,
      reasoning: true,
    },
    thinkingLevel: "high",
    modelRegistry: {
      streamSimple: async (
        model: unknown,
        _context: StreamContext,
        options: StreamOptions,
      ) => {
        await options.onPayload?.({ max_tokens: 8192 }, model);
        return {
          [Symbol.asyncIterator]: async function* () {},
          result: async () => ({
            role: "assistant",
            stopReason: "length",
            content: [{ type: "text", text: "partial summary" }],
            usage: { input: 6000, output: 2048, cacheRead: 0, cacheWrite: 0 },
          }),
        };
      },
    },
    ui: {
      setStatus: (key: string, text: string) => {
        statuses.push({ key, text });
      },
    },
    abort: () => undefined,
  };

  // Omit firstKeptEntryId so Group D returns undefined and pre-run status handling
  // reveals whether runGuardedCompaction classified the cap stop as "failed"
  // (length_exhausted) rather than "unexecutable" (too_long).
  const result = (await harness.emit(
    "session_before_compact",
    {
      reason: "threshold",
      preparation: makeSplitPreparation({
        firstKeptEntryId: "",
        tokensBefore: 6000,
      }),
    },
    ctx,
  )) as BeforeCompactReturn;

  expect(compactCalls).toBe(2);
  expect(result).toEqual({ cancel: true });
  expect(
    statuses.filter((s) => s.key === COMPACTION_FAILURE_STATUS_KEY),
  ).toEqual([]);
});

it("restricts Group D emergency compaction to context-blocked failures and cancels cleanly on transient or endpoint-fatal outages", async () => {
  const { buildEmergencyLocalCompaction, shouldUseEmergencyLocalCompaction } =
    await loadLocalCompaction();
  const { COMPACTION_FAILURE_STATUS_KEY, registerCompactionGuard } =
    await loadPiMcp();

  expect(
    buildEmergencyLocalCompaction(
      makeSplitPreparation({ firstKeptEntryId: "" }),
    ),
  ).toBeUndefined();

  // Pure policy checks across all failure kinds and reasons.
  expect(
    shouldUseEmergencyLocalCompaction(
      { status: "unexecutable", failureKind: "admission" },
      "threshold",
    ),
  ).toBe(true);
  expect(
    shouldUseEmergencyLocalCompaction(
      { status: "unexecutable", failureKind: "too_long" },
      "threshold",
    ),
  ).toBe(false);
  expect(
    shouldUseEmergencyLocalCompaction(
      { status: "unexecutable", failureKind: "too_long" },
      "overflow",
    ),
  ).toBe(true);
  expect(
    shouldUseEmergencyLocalCompaction(
      { status: "unexecutable", failureKind: "admission" },
      "overflow",
    ),
  ).toBe(true);
  expect(
    shouldUseEmergencyLocalCompaction(
      { status: "failed", failureKind: "retryable" },
      "threshold",
    ),
  ).toBe(false);
  expect(
    shouldUseEmergencyLocalCompaction(
      { status: "failed", failureKind: "fatal" },
      "threshold",
    ),
  ).toBe(false);
  expect(
    shouldUseEmergencyLocalCompaction(
      { status: "failed", failureKind: "length_exhausted" },
      "threshold",
    ),
  ).toBe(false);
  expect(
    shouldUseEmergencyLocalCompaction(
      { status: "failed", failureKind: "length_exhausted" },
      "overflow",
    ),
  ).toBe(true);
  expect(
    shouldUseEmergencyLocalCompaction(
      { status: "failed", failureKind: "fatal" },
      "overflow",
    ),
  ).toBe(false);
  expect(
    shouldUseEmergencyLocalCompaction(
      { status: "failed", failureKind: "retryable" },
      "overflow",
    ),
  ).toBe(false);

  const makeLocalCtx = (
    statuses: Array<{ key: string; text: string }>,
    onAbort: () => void,
    streamErrorMessage = "503: local server down",
  ) => ({
    model: {
      provider: "localmodels-lib-qwen",
      id: "qwen3-14b",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:18100/v1",
      contextWindow: 32768,
      maxTokens: 4096,
      reasoning: true,
    },
    thinkingLevel: "high",
    getSystemPrompt: () => "System prompt.",
    modelRegistry: {
      streamSimple: async () => {
        throw new Error(streamErrorMessage);
      },
    },
    ui: {
      setStatus: (key: string, text: string) => {
        statuses.push({ key, text });
      },
    },
    abort: onAbort,
  });

  // 1. Threshold compaction with transient (503, ECONNREFUSED, TimeoutError) or
  // endpoint-fatal (404 / model_not_loaded) returns { cancel: true }, never
  // commits Group D stub, emits no failure status, and never aborts.
  for (const outage of [
    {
      name: "503 transient",
      makeError: () => new Error("503: local inference busy"),
      expectedCalls: 2,
    },
    {
      name: "ECONNREFUSED transient",
      makeError: () =>
        Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" }),
      expectedCalls: 2,
    },
    {
      name: "TimeoutError transient",
      makeError: () =>
        Object.assign(new Error("timed out"), { name: "TimeoutError" }),
      expectedCalls: 2,
    },
    {
      name: "404 model_not_loaded endpoint fatal",
      makeError: () =>
        new Error(
          '404 {"error":{"code":"model_not_loaded","message":"unloaded"}}',
        ),
      expectedCalls: 1,
    },
  ]) {
    const harness = createMockPi(["read"]);
    let nowMs = 6_000_000;
    let compactCalls = 0;
    const statuses: Array<{ key: string; text: string }> = [];
    let abortCount = 0;
    registerCompactionGuard(harness.pi, {
      retryDelayMs: 0,
      nowFn: () => nowMs,
      compactFn: async () => {
        compactCalls += 1;
        throw outage.makeError();
      },
    });
    const ctx = makeLocalCtx(statuses, () => {
      abortCount += 1;
    });
    await warmForegroundTurn(harness, ctx, []);
    nowMs += 1_000;
    const res = (await harness.emit(
      "session_before_compact",
      {
        reason: "threshold",
        preparation: makeSplitPreparation({ tokensBefore: 12000 }),
        branchEntries: makeBranchEntries({ tailRole: "assistant" }),
      },
      ctx,
    )) as BeforeCompactReturn;
    expect(compactCalls, outage.name).toBe(outage.expectedCalls);
    expect(res, outage.name).toEqual({ cancel: true });
    expect(statuses, outage.name).toEqual([]);
    expect(abortCount, outage.name).toBe(0);
  }

  // 2a. Proactive threshold compaction hitting HTTP 413 (too_long) cancels
  // cleanly without writing a lossy Group D checkpoint, without emitting
  // linger.compaction_failure, and without aborting pre-run or mid-run.
  {
    const harness = createMockPi(["read"]);
    let nowMs = 6_100_000;
    let compactCalls = 0;
    const statuses: Array<{ key: string; text: string }> = [];
    let abortCount = 0;
    registerCompactionGuard(harness.pi, {
      retryDelayMs: 0,
      nowFn: () => nowMs,
      compactFn: async () => {
        compactCalls += 1;
        throw new Error('413 {"error":{"code":"request_too_large"}}');
      },
    });
    const ctx = makeLocalCtx(statuses, () => {
      abortCount += 1;
    });
    await warmForegroundTurn(harness, ctx, []);
    nowMs += 1_000;
    const result = (await harness.emit(
      "session_before_compact",
      {
        reason: "threshold",
        preparation: makeSplitPreparation({ tokensBefore: 12000 }),
        branchEntries: makeBranchEntries({ tailRole: "assistant" }),
      },
      ctx,
    )) as BeforeCompactReturn;
    expect(compactCalls).toBe(2);
    expect(result).toEqual({ cancel: true });
    expect(result.compaction).toBeUndefined();
    expect(statuses).toEqual([]);
    expect(abortCount).toBe(0);
  }

  // 2b. Threshold compaction failing admission (oversized input that cannot fit
  // contextWindow even after soft-clip) still commits deterministic Group D
  // emergency compaction with bounded previousSummary and fileOps.
  {
    const harness = createMockPi(["read"]);
    let nowMs = 6_150_000;
    let compactCalls = 0;
    const statuses: Array<{ key: string; text: string }> = [];
    let abortCount = 0;
    registerCompactionGuard(harness.pi, {
      retryDelayMs: 0,
      nowFn: () => nowMs,
      compactFn: async () => {
        compactCalls += 1;
        throw new Error("should not reach compactFn on admission failure");
      },
    });
    const ctx = makeLocalCtx(statuses, () => {
      abortCount += 1;
    });
    await warmForegroundTurn(harness, ctx, []);
    nowMs += 1_000;

    const longPreviousSummary = `HEAD ${"x".repeat(2000)} TAIL-MARKER`;
    const prep = makeSplitPreparation({
      isSplitTurn: false,
      turnPrefixMessages: [],
      previousSummary: longPreviousSummary,
      messagesToSummarize: [
        ...Array.from({ length: 24 }, (_, idx) => ({
          role: "user",
          content: [
            {
              type: "text",
              text: `oversized-${idx} ${"k".repeat(7000)}`,
            },
          ],
          timestamp: 1000 + idx,
        })),
        {
          role: "user",
          content: [{ type: "text", text: "Deploy the release artifact." }],
          timestamp: 2000,
        },
        {
          role: "user",
          content: [{ type: "text", text: "Also verify checksum SHA-256." }],
          timestamp: 2001,
        },
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "call_oversized_1",
              name: "bash",
              arguments: { command: "shasum -a 256 dist.tar.gz" },
            },
          ],
          timestamp: 2002,
        },
      ],
      tokensBefore: 40000,
    });
    const result = (await harness.emit(
      "session_before_compact",
      {
        reason: "threshold",
        preparation: prep,
        branchEntries: makeBranchEntries({ tailRole: "assistant" }),
      },
      ctx,
    )) as BeforeCompactReturn;

    expect(compactCalls).toBe(0);
    expect(result.compaction).toBeDefined();
    expect(result.compaction?.firstKeptEntryId).toBe("entry-kept-1");
    expect(result.compaction?.summary).toContain("TAIL-MARKER");
    expect(result.compaction?.summary).not.toContain("HEAD xxxxxxxxxx");
    expect(result.compaction?.summary).toContain(
      "Deploy the release artifact.",
    );
    expect(result.compaction?.summary).toContain(
      "Also verify checksum SHA-256.",
    );
    expect(result.compaction?.summary).toContain("bash");
    expect(result.compaction?.summary).toContain(
      "<read-files>\nREADME.md\n</read-files>",
    );
    expect(result.compaction?.summary).toContain(
      "<modified-files>\nsrc/app.ts\nsrc/config.ts\n</modified-files>",
    );
    expect(result.compaction?.details).toEqual({
      readFiles: ["README.md"],
      modifiedFiles: ["src/app.ts", "src/config.ts"],
    });
    expect(statuses).toEqual([]);
    expect(abortCount).toBe(0);
  }

  // 3. Overflow compaction commits Group D ONLY on allowlisted context/output
  // limit failures (unexecutable too_long and length_exhausted).
  for (const overflowBlocked of [
    {
      name: "overflow too_long",
      runCompact: async () => {
        throw new Error('413 {"error":{"code":"context_length_exceeded"}}');
      },
    },
    {
      name: "overflow length_exhausted",
      runCompact: async (
        _prep: unknown,
        model: unknown,
        _k: unknown,
        _h: unknown,
        _ci: unknown,
        _sig: unknown,
        _tl: unknown,
        streamFn: unknown,
      ) => {
        const sf = streamFn as (
          m: unknown,
          c: unknown,
          o: StreamOptions,
        ) => Promise<{ result: () => Promise<unknown> }>;
        const s = await sf(model, {}, {});
        await s.result();
        throw new Error("Summarization failed: generation hit the token cap");
      },
      lengthStream: true,
    },
  ]) {
    const harness = createMockPi(["read"]);
    const statuses: Array<{ key: string; text: string }> = [];
    registerCompactionGuard(harness.pi, {
      retryDelayMs: 0,
      compactFn: overflowBlocked.runCompact,
    });
    const ctx = {
      ...makeLocalCtx(statuses, () => undefined),
      ...(overflowBlocked.lengthStream
        ? {
            modelRegistry: {
              streamSimple: async (
                model: unknown,
                _context: StreamContext,
                options: StreamOptions,
              ) => {
                await options.onPayload?.({ max_tokens: 4096 }, model);
                return {
                  [Symbol.asyncIterator]: async function* () {},
                  result: async () => ({
                    role: "assistant",
                    stopReason: "length",
                    content: [{ type: "text", text: "partial" }],
                    usage: {
                      input: 6000,
                      output: 2048,
                      cacheRead: 0,
                      cacheWrite: 0,
                    },
                  }),
                };
              },
            },
          }
        : {}),
    };
    const res = (await harness.emit(
      "session_before_compact",
      {
        reason: "overflow",
        preparation: makeSplitPreparation({ tokensBefore: 12000 }),
      },
      ctx,
    )) as BeforeCompactReturn;
    expect(res.compaction, overflowBlocked.name).toBeDefined();
    expect(res.compaction?.firstKeptEntryId).toBe("entry-kept-1");
    expect(statuses, overflowBlocked.name).toEqual([]);
  }

  // 4. Overflow compaction with transient (503 / ECONNREFUSED), endpoint-fatal
  // (404 / model_not_loaded), or unclassified fatal errors does NOT commit
  // Group D stub; falls through to phase-aware handler (cancels cleanly pre-run;
  // post-run after error reply emits linger.compaction_failure with abortRequested: false).
  for (const overflowOutage of [
    {
      name: "overflow 503",
      makeError: () => new Error("503: local inference busy"),
    },
    {
      name: "overflow ECONNREFUSED",
      makeError: () =>
        Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" }),
    },
    {
      name: "overflow 404 model_not_loaded",
      makeError: () =>
        new Error(
          '404 {"error":{"code":"model_not_loaded","message":"unloaded"}}',
        ),
    },
    {
      name: "overflow unclassified fatal error",
      makeError: () =>
        new Error("Summarization failed: Stream ended without finish_reason"),
    },
  ]) {
    const harness = createMockPi(["read"]);
    const statuses: Array<{ key: string; text: string }> = [];
    let abortCount = 0;
    registerCompactionGuard(harness.pi, {
      retryDelayMs: 0,
      compactFn: async () => {
        throw overflowOutage.makeError();
      },
    });
    const ctx = makeLocalCtx(statuses, () => {
      abortCount += 1;
    });

    // Pre-run cancels cleanly without status or abort.
    const preRunRes = (await harness.emit(
      "session_before_compact",
      {
        reason: "overflow",
        preparation: makeSplitPreparation({ tokensBefore: 12000 }),
      },
      ctx,
    )) as BeforeCompactReturn;
    expect(preRunRes, `${overflowOutage.name} pre-run`).toEqual({
      cancel: true,
    });
    expect(statuses, `${overflowOutage.name} pre-run`).toEqual([]);
    expect(abortCount, `${overflowOutage.name} pre-run`).toBe(0);

    // Post-run after an error reply emits linger.compaction_failure with abortRequested: false.
    await harness.emit("agent_start", {}, ctx);
    await harness.emit(
      "agent_end",
      {
        messages: [{ role: "assistant", stopReason: "error", content: [] }],
      },
      ctx,
    );
    const postRunRes = (await harness.emit(
      "session_before_compact",
      {
        reason: "overflow",
        preparation: makeSplitPreparation({ tokensBefore: 12000 }),
      },
      ctx,
    )) as BeforeCompactReturn;
    expect(postRunRes, `${overflowOutage.name} post-run`).toEqual({
      cancel: true,
    });
    expect(statuses, `${overflowOutage.name} post-run`).toHaveLength(1);
    expect(statuses[0]?.key).toBe(COMPACTION_FAILURE_STATUS_KEY);
    expect(JSON.parse(statuses[0]!.text)).toMatchObject({
      code: "context_too_long",
      status: "failed",
      reason: "overflow",
      abortRequested: false,
    });
    expect(abortCount, `${overflowOutage.name} post-run`).toBe(0);
  }
});

it("cancels immediately on abort during Group C or Group B without falling back to Group B or Group D", async () => {
  const { registerCompactionGuard } = await loadPiMcp();

  // Case 1: Aborted during Group C -> never calls Group B or Group D.
  const harnessC = createMockPi(["read"]);
  let nowMs = 7_000_000;
  let compactCallsC = 0;
  registerCompactionGuard(harnessC.pi, {
    retryDelayMs: 0,
    nowFn: () => nowMs,
    compactFn: async () => {
      compactCallsC += 1;
      throw new Error("Group B must not run on Group C abort");
    },
  });
  const controllerC = new AbortController();
  const ctxC = {
    model: {
      provider: "localmodels-lib-qwen",
      id: "qwen3-14b",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:18100/v1",
      contextWindow: 32768,
      maxTokens: 4096,
      reasoning: true,
    },
    thinkingLevel: "high",
    getSystemPrompt: () => "System prompt.",
    modelRegistry: {
      streamSimple: async () => ({
        [Symbol.asyncIterator]: async function* () {},
        result: async () => {
          controllerC.abort();
          return {
            role: "assistant",
            stopReason: "aborted",
            content: [],
          };
        },
      }),
    },
    ui: { setStatus: () => undefined },
    abort: () => undefined,
  };
  await warmForegroundTurn(harnessC, ctxC, []);
  nowMs += 1_000;
  const abortedC = (await harnessC.emit(
    "session_before_compact",
    {
      reason: "threshold",
      signal: controllerC.signal,
      preparation: makeSplitPreparation({ tokensBefore: 8000 }),
      branchEntries: makeBranchEntries({ tailRole: "assistant" }),
    },
    ctxC,
  )) as BeforeCompactReturn;
  expect(abortedC).toEqual({ cancel: true });
  expect(compactCallsC).toBe(0);

  // Case 2: Aborted during Group B -> never falls back to Group D.
  const harnessB = createMockPi(["read"]);
  const controllerB = new AbortController();
  registerCompactionGuard(harnessB.pi, {
    retryDelayMs: 0,
    nowFn: () => nowMs,
    compactFn: async () => {
      controllerB.abort();
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    },
  });
  const ctxB = {
    model: {
      provider: "localmodels-lib-qwen",
      id: "qwen3-14b",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:18100/v1",
      contextWindow: 32768,
      maxTokens: 4096,
      reasoning: true,
    },
    thinkingLevel: "high",
    modelRegistry: {
      streamSimple: async () => ({
        [Symbol.asyncIterator]: async function* () {},
        result: async () => ({
          role: "assistant",
          stopReason: "aborted",
          content: [],
        }),
      }),
    },
    ui: { setStatus: () => undefined },
    abort: () => undefined,
  };
  const abortedB = (await harnessB.emit(
    "session_before_compact",
    {
      reason: "overflow",
      signal: controllerB.signal,
      preparation: makeSplitPreparation({ tokensBefore: 8000 }),
    },
    ctxB,
  )) as BeforeCompactReturn;
  expect(abortedB).toEqual({ cancel: true });
});

it("keeps cloud and non-local models completely unchanged (no split consolidation, no Group C, no Group D)", async () => {
  const { registerCompactionGuard } = await loadPiMcp();
  const harness = createMockPi(["read"]);
  let nowMs = 8_000_000;
  let directStreamCalls = 0;
  let seenPrep: CompactionPreparation | undefined;
  let seenThinkingLevel: unknown;
  let failCloudCompact = false;

  registerCompactionGuard(harness.pi, {
    retryDelayMs: 0,
    nowFn: () => nowMs,
    compactFn: async (
      prep,
      model,
      _key,
      _headers,
      _instructions,
      _signal,
      thinkingLevel,
      streamFn,
    ) => {
      seenPrep = prep as CompactionPreparation;
      seenThinkingLevel = thinkingLevel;
      if (failCloudCompact) {
        throw new Error("400 bad request");
      }
      const sf = streamFn as (
        m: unknown,
        c: unknown,
        o: StreamOptions,
      ) => Promise<{ result: () => Promise<unknown> }>;
      const stream = await sf(model, {}, {});
      await stream.result();
      return {
        summary: "Cloud compaction summary.",
        firstKeptEntryId: (prep as CompactionPreparation).firstKeptEntryId,
        tokensBefore: (prep as CompactionPreparation).tokensBefore,
        details: { readFiles: [], modifiedFiles: [] },
      };
    },
  });

  let cloudPayloadReturn: Record<string, unknown> | undefined = {
    sentinel: true,
  };
  const cloudCtx = {
    model: {
      provider: "localmodels-byok",
      id: "gpt-5",
      api: "openai-completions",
      baseUrl: "https://api.openai.com/v1",
      contextWindow: 128000,
      maxTokens: 16384,
      reasoning: true,
    },
    thinkingLevel: "high",
    getSystemPrompt: () => "Cloud system prompt.",
    modelRegistry: {
      streamSimple: async (
        model: unknown,
        _context: StreamContext,
        options: StreamOptions,
      ) => {
        directStreamCalls += 1;
        cloudPayloadReturn = await options.onPayload?.(
          { model: "gpt-5", max_tokens: 16384 },
          model,
        );
        return {
          [Symbol.asyncIterator]: async function* () {},
          result: async () => ({
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "ok" }],
          }),
        };
      },
    },
    ui: { setStatus: () => undefined },
    abort: () => undefined,
  };

  await warmForegroundTurn(harness, cloudCtx, [
    { type: "function", function: { name: "read", parameters: {} } },
  ]);
  nowMs += 1_000;

  const splitPrep = makeSplitPreparation({ tokensBefore: 12000 });
  const okResult = (await harness.emit(
    "session_before_compact",
    {
      reason: "threshold",
      preparation: splitPrep,
      branchEntries: makeBranchEntries({ tailRole: "assistant" }),
    },
    cloudCtx,
  )) as BeforeCompactReturn;

  expect(okResult.compaction?.summary).toBe("Cloud compaction summary.");
  expect(directStreamCalls).toBe(1);
  expect(seenThinkingLevel).toBe("high");
  expect(seenPrep?.isSplitTurn).toBe(true);
  expect(seenPrep?.turnPrefixMessages).toHaveLength(2);
  expect(cloudPayloadReturn).toBeUndefined();

  // Failure on cloud model must cancel and NEVER produce Group D emergency summary.
  failCloudCompact = true;
  const failResult = (await harness.emit(
    "session_before_compact",
    {
      reason: "threshold",
      preparation: splitPrep,
      branchEntries: makeBranchEntries({ tailRole: "assistant" }),
    },
    cloudCtx,
  )) as BeforeCompactReturn;
  expect(failResult).toEqual({ cancel: true });
});

it("restores exact 2048 output cap over real ModelRegistry loopback HTTP even when pi-ai clamps 24K context to 1 token", async () => {
  const { registerCompactionGuard } = await loadPiMcp();
  const recordedBodies: RecordedWireBody[] = [];

  await withLocalWireModel(
    "linger-local-compact-wire-",
    ({ body, res }) => {
      recordedBodies.push(body);
      writeSseCompletion(res, {
        id: "chatcmpl_wire_1",
        content: VALID_PREFIX_SUMMARY,
        usage: {
          prompt_tokens: 20500,
          completion_tokens: 180,
          total_tokens: 20680,
        },
      });
    },
    async ({ modelRegistry, wireModel }) => {
      const foregroundTools = [
        {
          type: "function",
          function: {
            name: "read",
            description: "Read a file",
            parameters: {
              type: "object",
              properties: { path: { type: "string" } },
            },
          },
        },
      ];

      const makeSizedEntries = (targetTokens: number) => {
        // ~4 chars per token in pi-ai's estimateContextTokens so clampMaxTokensToContext
        // computes the real 24K input size and clamps down to 672 (19500) and 1 (20500).
        const payloadChars = Math.max(4000, targetTokens * 4 - 1200);
        const half = Math.floor(payloadChars / 2);
        return [
          {
            type: "message",
            id: "sys-wire",
            parentId: null,
            timestamp: "2026-01-01T00:00:00.000Z",
            message: {
              role: "system",
              content: "You are Linger local assistant.",
              timestamp: 900,
            },
          },
          {
            type: "message",
            id: "u-wire",
            parentId: "sys-wire",
            timestamp: "2026-01-01T00:00:01.000Z",
            message: {
              role: "user",
              content: [
                { type: "text", text: `Analyze logs: ${"a".repeat(half)}` },
              ],
              timestamp: 1000,
            },
          },
          {
            type: "message",
            id: "a-wire",
            parentId: "u-wire",
            timestamp: "2026-01-01T00:00:02.000Z",
            message: {
              role: "assistant",
              api: "openai-completions",
              provider: "localmodels-lib-qwen4",
              model: "qwen4-24k",
              content: [
                { type: "text", text: `Findings: ${"b".repeat(half)}` },
              ],
              stopReason: "stop",
              usage: {
                input: targetTokens - 200,
                output: 200,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: targetTokens,
                cost: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  total: 0,
                },
              },
              timestamp: 1100,
            },
          },
        ];
      };

      for (const tokensBefore of [19500, 20500]) {
        const harness = createMockPi(["read"]);
        let nowMs = 9_000_000;
        let compactCalls = 0;
        registerCompactionGuard(harness.pi, {
          retryDelayMs: 0,
          nowFn: () => nowMs,
          compactFn: async () => {
            compactCalls += 1;
            throw new Error(
              "Group B must not run when Group C succeeds over wire",
            );
          },
        });
        const ctx = {
          model: wireModel,
          thinkingLevel: "high",
          getSystemPrompt: () => "You are Linger local assistant.",
          modelRegistry,
          ui: { setStatus: () => undefined },
          abort: () => undefined,
        };
        await warmForegroundTurn(harness, ctx, foregroundTools);
        nowMs += 2_000;
        recordedBodies.length = 0;

        const result = (await harness.emit(
          "session_before_compact",
          {
            reason: "threshold",
            preparation: makeSplitPreparation({ tokensBefore }),
            branchEntries: makeSizedEntries(tokensBefore),
          },
          ctx,
        )) as BeforeCompactReturn;

        expect(compactCalls, `tokensBefore=${tokensBefore}`).toBe(0);
        expect(
          result.compaction?.summary,
          `tokensBefore=${tokensBefore}`,
        ).toContain("## Goal");
        expect(result.compaction?.summary).toContain(
          "<modified-files>\nsrc/app.ts\nsrc/config.ts\n</modified-files>",
        );
        expect(recordedBodies).toHaveLength(1);
        const wire = recordedBodies[0]!;
        expect(
          wire.max_completion_tokens ?? wire.max_tokens,
          `tokensBefore=${tokensBefore}`,
        ).toBe(2048);
        expect(wire.reasoning_effort).toBe("none");
        expect(wire.tools).toEqual(foregroundTools);
        const roles = (wire.messages ?? []).map((m) => m.role);
        expect(roles.filter((r) => r === "system")).toHaveLength(1);
        expect(roles).toEqual(["system", "user", "assistant", "user"]);
        expect(wire.messages?.[0]?.content).toBe(
          "You are Linger local assistant.",
        );
      }
    },
  );
});

it("skips Group C on error/aborted/empty assistant tails, vision image toolResults, and post-assistant context_edit", async () => {
  const { hasEligiblePrefixTail, hasPostAssistantContextEdit } =
    await loadLocalPrefixCompaction();
  const { registerCompactionGuard } = await loadPiMcp();

  // Direct helper checks for assistant and toolResult tails.
  expect(
    hasEligiblePrefixTail(
      [
        {
          role: "assistant",
          stopReason: "error",
          content: [{ type: "text", text: "boom" }],
        },
      ],
      { input: ["text"] },
    ),
  ).toBe(false);
  expect(
    hasEligiblePrefixTail(
      [
        {
          role: "assistant",
          stopReason: "aborted",
          content: [{ type: "text", text: "cut" }],
        },
      ],
      { input: ["text"] },
    ),
  ).toBe(false);
  expect(
    hasEligiblePrefixTail(
      [
        {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "   " }],
        },
      ],
      { input: ["text"] },
    ),
  ).toBe(false);
  expect(
    hasEligiblePrefixTail(
      [
        {
          role: "toolResult",
          content: [{ type: "image", data: "abc", mimeType: "image/png" }],
        },
      ],
      { input: ["text", "image"] },
    ),
  ).toBe(false);
  expect(
    hasEligiblePrefixTail(
      [
        {
          role: "toolResult",
          content: [{ type: "image", data: "abc", mimeType: "image/png" }],
        },
      ],
      { input: ["text"] },
    ),
  ).toBe(true);

  const preAssistantEditEntries = [
    {
      type: "message",
      id: "u1",
      parentId: null,
      message: { role: "user", content: "hi" },
    },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      message: { role: "assistant", content: "ok" },
    },
    {
      type: "context_edit",
      id: "ce1",
      parentId: "a1",
      targetId: "u1",
      replacement: null,
    },
    {
      type: "message",
      id: "u2",
      parentId: "ce1",
      message: { role: "user", content: "next" },
    },
    {
      type: "message",
      id: "a2",
      parentId: "u2",
      message: { role: "assistant", content: "done" },
    },
  ];
  expect(hasPostAssistantContextEdit(preAssistantEditEntries)).toBe(false);

  const postAssistantEditEntries = [
    ...makeBranchEntries({ tailRole: "assistant" }),
    {
      type: "context_edit",
      id: "ce-post",
      parentId: "a-1",
      targetId: "u-1",
      replacement: { content: "masked" },
    },
  ];
  expect(hasPostAssistantContextEdit(postAssistantEditEntries)).toBe(true);

  const skipCases: Array<{
    name: string;
    modelInput: string[];
    branchEntries: Array<Record<string, unknown>>;
    messageEndStopReason?: string;
    skipBeforeProviderRequest?: boolean;
  }> = [
    {
      name: "trailing error assistant",
      modelInput: ["text"],
      branchEntries: [
        {
          type: "message",
          id: "u1",
          parentId: null,
          timestamp: "2026-01-01T00:00:00.000Z",
          message: {
            role: "user",
            content: [{ type: "text", text: "run" }],
            timestamp: 1,
          },
        },
        {
          type: "message",
          id: "a1",
          parentId: "u1",
          timestamp: "2026-01-01T00:00:01.000Z",
          message: {
            role: "assistant",
            stopReason: "error",
            content: [{ type: "text", text: "error text" }],
            timestamp: 2,
          },
        },
      ],
    },
    {
      name: "trailing aborted assistant",
      modelInput: ["text"],
      branchEntries: [
        {
          type: "message",
          id: "u1",
          parentId: null,
          timestamp: "2026-01-01T00:00:00.000Z",
          message: {
            role: "user",
            content: [{ type: "text", text: "run" }],
            timestamp: 1,
          },
        },
        {
          type: "message",
          id: "a1",
          parentId: "u1",
          timestamp: "2026-01-01T00:00:01.000Z",
          message: {
            role: "assistant",
            stopReason: "aborted",
            content: [{ type: "text", text: "partial" }],
            timestamp: 2,
          },
        },
      ],
    },
    {
      name: "trailing empty assistant",
      modelInput: ["text"],
      branchEntries: [
        {
          type: "message",
          id: "u1",
          parentId: null,
          timestamp: "2026-01-01T00:00:00.000Z",
          message: {
            role: "user",
            content: [{ type: "text", text: "run" }],
            timestamp: 1,
          },
        },
        {
          type: "message",
          id: "a1",
          parentId: "u1",
          timestamp: "2026-01-01T00:00:01.000Z",
          message: {
            role: "assistant",
            stopReason: "stop",
            content: [],
            timestamp: 2,
          },
        },
      ],
    },
    {
      name: "trailing toolResult with image on vision model",
      modelInput: ["text", "image"],
      branchEntries: [
        {
          type: "message",
          id: "u1",
          parentId: null,
          timestamp: "2026-01-01T00:00:00.000Z",
          message: {
            role: "user",
            content: [{ type: "text", text: "capture" }],
            timestamp: 1,
          },
        },
        {
          type: "message",
          id: "a1",
          parentId: "u1",
          timestamp: "2026-01-01T00:00:01.000Z",
          message: {
            role: "assistant",
            stopReason: "toolUse",
            content: [
              { type: "toolCall", id: "c1", name: "read", arguments: {} },
            ],
            timestamp: 2,
          },
        },
        {
          type: "message",
          id: "tr1",
          parentId: "a1",
          timestamp: "2026-01-01T00:00:02.000Z",
          message: {
            role: "toolResult",
            toolCallId: "c1",
            toolName: "read",
            content: [{ type: "image", data: "base64", mimeType: "image/png" }],
            isError: false,
            timestamp: 3,
          },
        },
      ],
    },
    {
      name: "post-assistant context_edit",
      modelInput: ["text"],
      branchEntries: postAssistantEditEntries,
    },
    {
      name: "message_end with length stopReason never warms KV",
      modelInput: ["text"],
      branchEntries: makeBranchEntries({ tailRole: "assistant" }),
      messageEndStopReason: "length",
    },
  ];

  for (const sc of skipCases) {
    const harness = createMockPi(["read"]);
    let nowMs = 10_000_000;
    let groupCCalls = 0;
    let groupBCalls = 0;
    registerCompactionGuard(harness.pi, {
      retryDelayMs: 0,
      nowFn: () => nowMs,
      compactFn: async (prep) => {
        groupBCalls += 1;
        return {
          summary: `group-b:${sc.name}`,
          firstKeptEntryId: (prep as CompactionPreparation).firstKeptEntryId,
          tokensBefore: (prep as CompactionPreparation).tokensBefore,
          details: { readFiles: [], modifiedFiles: [] },
        };
      },
    });
    const ctx = {
      model: {
        provider: "localmodels-lib-qwen",
        id: "qwen3-vl",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:18100/v1",
        contextWindow: 32768,
        maxTokens: 4096,
        input: sc.modelInput,
        reasoning: true,
      },
      thinkingLevel: "high",
      getSystemPrompt: () => "System prompt.",
      modelRegistry: {
        streamSimple: async () => {
          groupCCalls += 1;
          return {
            [Symbol.asyncIterator]: async function* () {},
            result: async () => ({
              role: "assistant",
              stopReason: "stop",
              content: [{ type: "text", text: VALID_PREFIX_SUMMARY }],
            }),
          };
        },
      },
      ui: { setStatus: () => undefined },
      abort: () => undefined,
    };

    if (sc.messageEndStopReason) {
      await harness.emit("agent_start", {}, ctx);
      await harness.emit("turn_start", { turnIndex: 0 }, ctx);
      await harness.emit(
        "before_provider_request",
        { payload: { max_tokens: 4096, tools: [] } },
        ctx,
      );
      await harness.emit(
        "message_end",
        {
          message: {
            role: "assistant",
            stopReason: sc.messageEndStopReason,
            content: [{ type: "text", text: "cut" }],
          },
        },
        ctx,
      );
    } else {
      await warmForegroundTurn(harness, ctx, []);
    }
    nowMs += 1_000;

    const result = (await harness.emit(
      "session_before_compact",
      {
        reason: "threshold",
        preparation: makeSplitPreparation({ tokensBefore: 8000 }),
        branchEntries: sc.branchEntries,
      },
      ctx,
    )) as BeforeCompactReturn;

    expect(groupCCalls, sc.name).toBe(0);
    expect(groupBCalls, sc.name).toBe(1);
    expect(result.compaction?.summary, sc.name).toBe(`group-b:${sc.name}`);
  }
});

it("prefers intact single-pass or intact original split over destructive clipping and preserves earliest constraints across compaction reload", async () => {
  const {
    consolidateLocalCompactionPreparation,
    resolveLocalGroupBPreparation,
  } = await loadLocalCompaction();
  const {
    clipCompactionPreparation,
    evaluateCompactionAdmission,
    registerCompactionGuard,
  } = await loadPiMcp();

  const makeManyMessages = (
    prefix: string,
    count: number,
    chars: number,
    startTs = 1000,
  ): TestMessage[] =>
    Array.from({ length: count }, (_, idx) => ({
      role: idx % 2 === 0 ? "user" : "assistant",
      content: [
        { type: "text", text: `${prefix}-${idx} ${"x".repeat(chars)}` },
      ],
      timestamp: startTs + idx,
    }));

  const ctx24k = {
    model: {
      provider: "localmodels-lib-qwen",
      id: "qwen3-24k",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:18100/v1",
      contextWindow: 24576,
      maxTokens: 4096,
      reasoning: true,
    },
    thinkingLevel: "high",
    modelRegistry: {
      streamSimple: async () => ({
        [Symbol.asyncIterator]: async function* () {},
        result: async () => ({
          role: "assistant",
          stopReason: "stop",
          content: [],
        }),
      }),
    },
    ui: { setStatus: () => undefined },
    abort: () => undefined,
  };

  // Case 1: Cold threshold compaction on a 24,576-token window (safeLimit = 16,794,
  // tokensBefore = 20,100) where the first user message carries a hard constraint,
  // the consolidated single pass exceeds safeLimit even after level-0 soft-clip,
  // and each pass of the original split fits intact (Tier 3 <= 16,794).
  // Must choose the intact original split without dropping messages so the
  // constraint reaches the summarizer and survives session persistence + reload.
  const constraintToken = "DO-NOT-DEPLOY-EXCEPT-ON-STAGING";
  const historyWithConstraint: TestMessage[] = [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: `Hard constraint: ${constraintToken}. Never touch production.`,
        },
      ],
      timestamp: 900,
    },
    ...makeManyMessages("hist", 11, 3200, 1000),
  ];
  const splitTurnPrefix = makeManyMessages("turn", 12, 3200, 2000);

  const tmpRoot = await mkdtemp(
    path.join(tmpdir(), "linger-local-compact-split-"),
  );
  try {
    const { keptEntryId, persistAndReloadProjection } =
      await createDiskSessionFixture(tmpRoot, "sessions", [
        ...historyWithConstraint,
        ...splitTurnPrefix,
      ]);

    const coldThresholdSplitPrep = makeSplitPreparation({
      firstKeptEntryId: keptEntryId,
      messagesToSummarize: historyWithConstraint,
      turnPrefixMessages: splitTurnPrefix,
      isSplitTurn: true,
      tokensBefore: 20100,
    });

    const consolidatedCheck = evaluateCompactionAdmission(
      consolidateLocalCompactionPreparation(coldThresholdSplitPrep),
      24576,
    );
    const originalCheck = evaluateCompactionAdmission(
      coldThresholdSplitPrep,
      24576,
    );
    expect(consolidatedCheck.executable).toBe(false);
    expect(consolidatedCheck.safeLimit).toBe(16794);
    expect(originalCheck.executable).toBe(true);
    expect(originalCheck.tier).toBe(3);

    const harnessIntactSplit = createMockPi(["read"]);
    let intactCompactCalls = 0;
    let seenIntactPrep: CompactionPreparation | undefined;
    registerCompactionGuard(harnessIntactSplit.pi, {
      retryDelayMs: 0,
      compactFn: async (prep) => {
        intactCompactCalls += 1;
        seenIntactPrep = prep as CompactionPreparation;
        const summarizedText = seenIntactPrep.messagesToSummarize
          .map((m) =>
            typeof m.content === "string"
              ? m.content
              : m.content.map((b) => b.text ?? "").join(" "),
          )
          .join("\n");
        const preservedConstraint = summarizedText.includes(constraintToken)
          ? constraintToken
          : "MISSING";
        return {
          summary: [
            "## Goal",
            "Complete release verification.",
            "",
            "## Constraints & Preferences",
            `- ${preservedConstraint}`,
          ].join("\n"),
          firstKeptEntryId: seenIntactPrep.firstKeptEntryId,
          tokensBefore: seenIntactPrep.tokensBefore,
          details: { readFiles: [], modifiedFiles: [] },
        };
      },
    });

    const intactRes = (await harnessIntactSplit.emit(
      "session_before_compact",
      {
        reason: "threshold",
        preparation: coldThresholdSplitPrep,
      },
      ctx24k,
    )) as BeforeCompactReturn;

    expect(intactCompactCalls).toBe(1);
    expect(seenIntactPrep?.isSplitTurn).toBe(true);
    expect(seenIntactPrep?.messagesToSummarize).toHaveLength(
      historyWithConstraint.length,
    );
    expect(
      (seenIntactPrep?.messagesToSummarize[0]?.content as MessageBlock[])[0]
        ?.text,
    ).toContain(constraintToken);
    expect(intactRes.compaction?.summary).toContain(constraintToken);

    const projected = persistAndReloadProjection(intactRes.compaction!);
    expect(JSON.stringify(projected.messages)).toContain(constraintToken);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }

  // Case 2: Tier-4 non-dropping soft-clip preference over level-1 message dropping.
  // When messagesToSummarize itself requires Tier-2 soft-clip (two oversized single
  // messages that soft-clip cleanly below safeLimit without dropping any message),
  // consolidated Tier-2 wins; when consolidated fails admission while original split
  // fits Tier-2 soft-clip, original split wins without dropping any message.
  const softClipConsolidatedPrep = makeSplitPreparation({
    messagesToSummarize: [
      {
        role: "user",
        content: [{ type: "text", text: `first ${"a".repeat(36_000)}` }],
        timestamp: 1000,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: `second ${"b".repeat(36_000)}` }],
        timestamp: 1001,
      },
    ],
    turnPrefixMessages: [
      {
        role: "user",
        content: [{ type: "text", text: "turn follow-up" }],
        timestamp: 1002,
      },
    ],
    isSplitTurn: true,
    tokensBefore: 20000,
  });
  const consolidatedSoftClip = consolidateLocalCompactionPreparation(
    softClipConsolidatedPrep,
  );
  expect(evaluateCompactionAdmission(consolidatedSoftClip, 24576).tier).toBe(2);
  expect(
    evaluateCompactionAdmission(consolidatedSoftClip, 24576).executable,
  ).toBe(true);
  expect(
    evaluateCompactionAdmission(softClipConsolidatedPrep, 24576).tier,
  ).toBe(2);
  expect(
    resolveLocalGroupBPreparation(
      {
        preparation: softClipConsolidatedPrep,
        effectivePreparation: consolidatedSoftClip,
        contextWindow: 24576,
      },
      { evaluateCompactionAdmission, clipCompactionPreparation },
    ),
  ).toBe(consolidatedSoftClip);

  const softClipOriginalOnlyPrep = makeSplitPreparation({
    messagesToSummarize: [
      {
        role: "user",
        content: [{ type: "text", text: `oversized-h ${"a".repeat(36_000)}` }],
        timestamp: 1000,
      },
      ...makeManyMessages("soft-h", 14, 3000, 1001),
    ],
    turnPrefixMessages: [
      {
        role: "user",
        content: [{ type: "text", text: `oversized-t ${"b".repeat(36_000)}` }],
        timestamp: 2000,
      },
      ...makeManyMessages("soft-t", 14, 3000, 2001),
    ],
    isSplitTurn: true,
    tokensBefore: 22000,
  });
  const consolidatedOverflow = consolidateLocalCompactionPreparation(
    softClipOriginalOnlyPrep,
  );
  expect(
    evaluateCompactionAdmission(consolidatedOverflow, 24576).executable,
  ).toBe(false);
  expect(
    evaluateCompactionAdmission(softClipOriginalOnlyPrep, 24576).executable,
  ).toBe(true);
  expect(
    evaluateCompactionAdmission(softClipOriginalOnlyPrep, 24576).tier,
  ).toBe(2);
  expect(
    resolveLocalGroupBPreparation(
      {
        preparation: softClipOriginalOnlyPrep,
        effectivePreparation: consolidatedOverflow,
        contextWindow: 24576,
      },
      { evaluateCompactionAdmission, clipCompactionPreparation },
    ),
  ).toBe(softClipOriginalOnlyPrep);

  // Case 3: Level-1 single-pass clipping STILL runs when NEITHER consolidated NOR
  // original split fits at Tier 2 or Tier 3 (messagesToSummarize alone exceeds
  // safeLimit even after level-0 soft-clipping).
  const harnessClip = createMockPi(["read"]);
  let seenClipPrep: CompactionPreparation | undefined;
  let clipCompactCalls = 0;
  registerCompactionGuard(harnessClip.pi, {
    retryDelayMs: 0,
    compactFn: async (prep) => {
      clipCompactCalls += 1;
      seenClipPrep = prep as CompactionPreparation;
      return {
        summary: "## Goal\nGroup B clipped 1-pass LLM summary.",
        firstKeptEntryId: (prep as CompactionPreparation).firstKeptEntryId,
        tokensBefore: (prep as CompactionPreparation).tokensBefore,
        details: { readFiles: [], modifiedFiles: [] },
      };
    },
  });

  const bothUnexecutablePrep = makeSplitPreparation({
    messagesToSummarize: makeManyMessages("hist", 24, 3200),
    turnPrefixMessages: makeManyMessages("turn", 2, 1000, 2000),
    isSplitTurn: true,
    tokensBefore: 21500,
  });
  expect(
    evaluateCompactionAdmission(bothUnexecutablePrep, 24576).executable,
  ).toBe(false);
  expect(
    evaluateCompactionAdmission(
      consolidateLocalCompactionPreparation(bothUnexecutablePrep),
      24576,
    ).executable,
  ).toBe(false);

  const clipRes = (await harnessClip.emit(
    "session_before_compact",
    { reason: "overflow", preparation: bothUnexecutablePrep },
    ctx24k,
  )) as BeforeCompactReturn;

  expect(clipCompactCalls).toBe(1);
  expect(seenClipPrep?.isSplitTurn).toBe(false);
  expect(clipRes.compaction?.summary).toBe(
    "## Goal\nGroup B clipped 1-pass LLM summary.",
  );

  // Case 4: Huge previousSummary (~15,600 tokens) leaves room in safeLimit
  // (16,794 on 24,576 window) for the short history message while turnPrefix runs
  // without previousSummary, so intact original split wins over consolidated.
  const harnessUnconsolidated = createMockPi(["read"]);
  let unconsolidatedCompactCalls = 0;
  let seenUnconsolidatedPrep: CompactionPreparation | undefined;
  registerCompactionGuard(harnessUnconsolidated.pi, {
    retryDelayMs: 0,
    compactFn: async (prep) => {
      unconsolidatedCompactCalls += 1;
      seenUnconsolidatedPrep = prep as CompactionPreparation;
      return {
        summary: "## Goal\nGroup B unconsolidated fallback summary.",
        firstKeptEntryId: (prep as CompactionPreparation).firstKeptEntryId,
        tokensBefore: (prep as CompactionPreparation).tokensBefore,
        details: { readFiles: [], modifiedFiles: [] },
      };
    },
  });
  const previousSummaryOverflowPrep = makeSplitPreparation({
    previousSummary: "p".repeat(62_400),
    messagesToSummarize: [
      {
        role: "user",
        content: [{ type: "text", text: "short" }],
        timestamp: 1000,
      },
    ],
    turnPrefixMessages: [
      {
        role: "user",
        content: [{ type: "text", text: "t".repeat(4_800) }],
        timestamp: 1100,
      },
    ],
    isSplitTurn: true,
    tokensBefore: 20000,
  });

  const unconRes = (await harnessUnconsolidated.emit(
    "session_before_compact",
    { reason: "overflow", preparation: previousSummaryOverflowPrep },
    ctx24k,
  )) as BeforeCompactReturn;

  expect(unconsolidatedCompactCalls).toBe(1);
  expect(seenUnconsolidatedPrep?.isSplitTurn).toBe(true);
  expect(unconRes.compaction?.summary).toBe(
    "## Goal\nGroup B unconsolidated fallback summary.",
  );
});

it("gates reasoning_effort injection to explicit thinkingLevelMap.off strings on OpenAI-completions OpenAI profiles only", async () => {
  const { applyLocalCompactionPayloadOverrides } = await loadLocalCompaction();

  for (const thinkingFormat of [
    "deepseek",
    "zai",
    "chat-template",
    "together",
    "openrouter",
    "string-thinking",
  ]) {
    const out = applyLocalCompactionPayloadOverrides(
      { model: "m", max_tokens: 4096 },
      {
        provider: "localmodels-lib-test",
        id: "m",
        api: "openai-completions",
        reasoning: true,
        thinkingLevelMap: { off: "none" },
        compat: { thinkingFormat },
      },
      { maxTokens: 2048, disableThinking: true },
    );
    expect(out.max_tokens, thinkingFormat).toBe(2048);
    expect(out.reasoning_effort, thinkingFormat).toBeUndefined();
  }

  const responsesOut = applyLocalCompactionPayloadOverrides(
    { model: "m", max_output_tokens: 4096 },
    {
      provider: "localmodels-lib-test",
      id: "m",
      api: "openai-responses",
      reasoning: true,
      thinkingLevelMap: { off: "none" },
    },
    { maxTokens: 2048, disableThinking: true },
  );
  expect(responsesOut.max_output_tokens).toBe(2048);
  expect(responsesOut.reasoning_effort).toBeUndefined();

  // Missing thinkingLevelMap.off or off: null must NEVER inject reasoning_effort.
  for (const thinkingLevelMap of [
    undefined,
    { low: "low", medium: "medium", high: "high" },
    { off: null, low: "low", high: "high" },
    { off: "   ", low: "low" },
  ]) {
    const out = applyLocalCompactionPayloadOverrides(
      { model: "m", max_tokens: 4096 },
      {
        provider: "localmodels-lib-test",
        id: "m",
        api: "openai-completions",
        reasoning: true,
        ...(thinkingLevelMap !== undefined ? { thinkingLevelMap } : {}),
      },
      { maxTokens: 2048, disableThinking: true },
    );
    expect(out.max_tokens).toBe(2048);
    expect(out.reasoning_effort).toBeUndefined();
  }

  // Explicit string thinkingLevelMap.off injects reasoning_effort and
  // restoreExactMaxTokens overrides a starved pi-ai clamp back to 2048.
  const restored = applyLocalCompactionPayloadOverrides(
    { model: "m", max_completion_tokens: 1 },
    {
      provider: "localmodels-lib-test",
      id: "m",
      api: "openai-completions",
      reasoning: true,
      thinkingLevelMap: { off: "none", low: "low", high: "high" },
    },
    {
      maxTokens: 2048,
      disableThinking: true,
      restoreExactMaxTokens: true,
    },
  );
  expect(restored.max_completion_tokens).toBe(2048);
  expect(restored.reasoning_effort).toBe("none");
});

it("validates all 6 nonempty handoff sections in Group C and invalidates hot KV on session_tree and model_select", async () => {
  const { extractAssistantText, hasSubstantiveCompactionText } =
    await loadLocalCompaction();
  const { buildPrefixCompactionInstruction, isValidPrefixCompactionSummary } =
    await loadLocalPrefixCompaction();
  const { registerCompactionGuard } = await loadPiMcp();

  expect(buildPrefixCompactionInstruction()).toContain(
    'Include concise content under every section (write "None" if a section does not apply).',
  );

  const shiftedValidSummary = [
    "## Handoff Summary",
    "",
    "### Goal:",
    "Deploy staging verification build.",
    "",
    "### Constraints & Preferences ###",
    "- DO-NOT-DEPLOY-EXCEPT-ON-STAGING.",
    "",
    "### Progress",
    "#### Done",
    "- Verified config checksum.",
    "#### In Progress",
    "- Waiting on smoke test.",
    "",
    "### Key Decisions",
    "- Keep port 8080.",
    "",
    "### Next Steps",
    "1. Run integration tests.",
    "",
    "### Critical Context",
    "- Host: staging-01.",
  ].join("\n");

  const level3ProgressSubheadingsSummary = [
    "## Handoff Summary",
    "",
    "### Goal",
    "Deploy staging verification build.",
    "",
    "### Constraints & Preferences",
    "- DO-NOT-DEPLOY-EXCEPT-ON-STAGING.",
    "",
    "### Progress",
    "### Done",
    "- Verified config checksum.",
    "### In Progress",
    "- Running smoke test.",
    "### Blocked",
    "- None.",
    "",
    "### Key Decisions",
    "- Keep port 8080.",
    "",
    "### Next Steps",
    "1. Run integration tests.",
    "",
    "### Critical Context",
    "- Host: staging-01.",
  ].join("\n");

  const level3ProgressUnrelatedSubheadingOnly = [
    "## Handoff Summary",
    "",
    "### Goal",
    "Deploy staging verification build.",
    "",
    "### Constraints & Preferences",
    "- DO-NOT-DEPLOY-EXCEPT-ON-STAGING.",
    "",
    "### Progress",
    "### Result",
    "- This belongs to an unrelated section, not Progress.",
    "",
    "### Key Decisions",
    "- Keep port 8080.",
    "",
    "### Next Steps",
    "1. Run integration tests.",
    "",
    "### Critical Context",
    "- Host: staging-01.",
  ].join("\n");

  const conversationalWithUnrelatedHeading =
    "## Result\nYou are welcome. Let me know if you need more help!";
  const emptyHeadingsShell = [
    "## Goal",
    "## Constraints & Preferences",
    "## Progress",
    "### Done",
    "### In Progress",
    "### Blocked",
    "## Key Decisions",
    "## Next Steps",
    "## Critical Context",
  ].join("\n");
  const bareMarkersShell = [
    "## Goal",
    "- ",
    "## Constraints & Preferences",
    "> ",
    "## Progress",
    "### Done",
    "1. ",
    "## Key Decisions",
    "---",
    "## Next Steps",
    "*",
    "## Critical Context",
    "Some real context here so total length is well above forty chars.",
  ].join("\n");
  const missingConstraintsSection = VALID_PREFIX_SUMMARY.replace(
    "## Constraints & Preferences\n- Keep backward compatibility.\n\n",
    "",
  );
  const missingCriticalContextSection = VALID_PREFIX_SUMMARY.replace(
    "\n\n## Critical Context\n- Target file: src/app.ts.",
    "",
  );
  const headingsInsideBacktickFence = [
    "Here is the template:",
    "```markdown",
    VALID_PREFIX_SUMMARY,
    "```",
  ].join("\n");
  const headingsInsideTildeFence = [
    "~~~markdown",
    VALID_PREFIX_SUMMARY,
    "~~~",
  ].join("\n");
  const emptyProgressSubheadingsOnly = VALID_PREFIX_SUMMARY.replace(
    "- Read README.md and src/app.ts.\n### In Progress\n- Updating src/config.ts.\n### Blocked\n- None.",
    "### In Progress\n### Blocked",
  );
  const allPlaceholderNoneSummary = [
    "## Goal",
    "None",
    "",
    "## Constraints & Preferences",
    "- None.",
    "",
    "## Progress",
    "### Done",
    "- **None**",
    "### In Progress",
    "(None);",
    "### Blocked",
    "`None`",
    "",
    "## Key Decisions",
    "_None._",
    "",
    "## Next Steps",
    "1. None",
    "",
    "## Critical Context",
    "> None.",
  ].join("\n");
  const fencedNoneSummary = [
    "## Goal",
    "None",
    "",
    "## Constraints & Preferences",
    "- None.",
    "",
    "## Progress",
    "### Done",
    "- None",
    "",
    "## Key Decisions",
    "None",
    "",
    "## Next Steps",
    "None",
    "",
    "## Critical Context",
    "```",
    "None",
    "```",
  ].join("\n");
  const allTaskBoxPlaceholderSummary = [
    "## Goal",
    "(none)",
    "",
    "## Constraints & Preferences",
    "- (none)",
    "",
    "## Progress",
    "### Done",
    "- [x] (none)",
    "### In Progress",
    "- [ ] (none)",
    "### Blocked",
    "- [X] None.",
    "",
    "## Key Decisions",
    "> - [x] (none)",
    "",
    "## Next Steps",
    "1. [ ] (none)",
    "",
    "## Critical Context",
    "- [ ]",
  ].join("\n");
  const allQuotedNoneSummary = [
    "## Goal",
    '"None"',
    "",
    "## Constraints & Preferences",
    '- "None".',
    "",
    "## Progress",
    "### Done",
    "- 'None'",
    "### In Progress",
    '- ("None")',
    "### Blocked",
    '- *"None"*',
    "",
    "## Key Decisions",
    '"None."',
    "",
    "## Next Steps",
    '- "None"',
    "",
    "## Critical Context",
    '"None"',
  ].join("\n");
  const mixedRealAndQuotedNoneSummary = [
    "## Goal",
    "Finish MIGRATE-AUTH-TOKENS-V2 rollout on staging.",
    "",
    "## Constraints & Preferences",
    "- DO-NOT-DEPLOY-EXCEPT-ON-STAGING.",
    "",
    "## Progress",
    "### Done",
    "- Updated token issuer config.",
    "### In Progress",
    "- Running staging smoke checks.",
    "### Blocked",
    '- "None"',
    "",
    "## Key Decisions",
    '"None"',
    "",
    "## Next Steps",
    "- Verify refresh token rotation.",
    "",
    "## Critical Context",
    '"None".',
  ].join("\n");
  const singleMarkdownFencedAllNone = [
    "```markdown",
    allPlaceholderNoneSummary,
    "```",
  ].join("\n");
  const singleMdFencedAllNone = [
    "```md",
    allPlaceholderNoneSummary,
    "```",
  ].join("\n");
  const singlePlainFencedAllNone = [
    "```",
    allPlaceholderNoneSummary,
    "```",
  ].join("\n");
  const outerMarkdownWrappingBashFence = [
    "````markdown",
    "## Goal",
    "None",
    "",
    "## Critical Context",
    "```bash",
    "# DO-NOT-DEPLOY-EXCEPT-ON-STAGING",
    "```",
    "````",
  ].join("\n");
  const mixedRealAndNoneSummary = [
    "## Goal",
    "Finish MIGRATE-AUTH-TOKENS-V2 rollout on staging.",
    "",
    "## Constraints & Preferences",
    "- DO-NOT-DEPLOY-EXCEPT-ON-STAGING.",
    "",
    "## Progress",
    "### Done",
    "- Updated token issuer config.",
    "### In Progress",
    "- Running staging smoke checks.",
    "### Blocked",
    "- None.",
    "",
    "## Key Decisions",
    "None",
    "",
    "## Next Steps",
    "- Verify refresh token rotation.",
    "",
    "## Critical Context",
    "- None.",
  ].join("\n");

  // Unit validation checks.
  expect(isValidPrefixCompactionSummary(VALID_PREFIX_SUMMARY)).toBe(true);
  expect(isValidPrefixCompactionSummary(shiftedValidSummary)).toBe(true);
  expect(isValidPrefixCompactionSummary(level3ProgressSubheadingsSummary)).toBe(
    true,
  );
  expect(
    isValidPrefixCompactionSummary(level3ProgressUnrelatedSubheadingOnly),
  ).toBe(false);
  expect(isValidPrefixCompactionSummary(mixedRealAndNoneSummary)).toBe(true);
  expect(isValidPrefixCompactionSummary(mixedRealAndQuotedNoneSummary)).toBe(
    true,
  );
  expect(isValidPrefixCompactionSummary(allPlaceholderNoneSummary)).toBe(false);
  expect(isValidPrefixCompactionSummary(fencedNoneSummary)).toBe(false);
  expect(isValidPrefixCompactionSummary(allTaskBoxPlaceholderSummary)).toBe(
    false,
  );
  expect(isValidPrefixCompactionSummary(allQuotedNoneSummary)).toBe(false);
  expect(hasSubstantiveCompactionText("")).toBe(false);
  expect(hasSubstantiveCompactionText("   \n\t  ")).toBe(false);
  expect(hasSubstantiveCompactionText(null)).toBe(false);
  expect(hasSubstantiveCompactionText(emptyHeadingsShell)).toBe(false);
  expect(hasSubstantiveCompactionText(allPlaceholderNoneSummary)).toBe(false);
  expect(hasSubstantiveCompactionText(fencedNoneSummary)).toBe(false);
  expect(hasSubstantiveCompactionText(allTaskBoxPlaceholderSummary)).toBe(
    false,
  );
  expect(hasSubstantiveCompactionText(allQuotedNoneSummary)).toBe(false);
  expect(hasSubstantiveCompactionText('"None"')).toBe(false);
  expect(hasSubstantiveCompactionText("'None'")).toBe(false);
  expect(hasSubstantiveCompactionText('"None".')).toBe(false);
  expect(hasSubstantiveCompactionText('"None."')).toBe(false);
  expect(hasSubstantiveCompactionText('("None")')).toBe(false);
  expect(hasSubstantiveCompactionText('- "None"')).toBe(false);
  expect(hasSubstantiveCompactionText('*"None"*')).toBe(false);
  expect(hasSubstantiveCompactionText('"None" is not allowed')).toBe(true);
  expect(hasSubstantiveCompactionText('"Keep staging"')).toBe(true);
  expect(hasSubstantiveCompactionText('"None" / "Staging"')).toBe(true);
  expect(hasSubstantiveCompactionText(mixedRealAndQuotedNoneSummary)).toBe(
    true,
  );
  expect(hasSubstantiveCompactionText(singleMarkdownFencedAllNone)).toBe(false);
  expect(hasSubstantiveCompactionText(singleMdFencedAllNone)).toBe(false);
  expect(hasSubstantiveCompactionText(singlePlainFencedAllNone)).toBe(false);
  expect(hasSubstantiveCompactionText("```bash\n# DO-NOT-DEPLOY\n```")).toBe(
    true,
  );
  expect(hasSubstantiveCompactionText("```ts\nconst x = 1;\n```")).toBe(true);
  expect(hasSubstantiveCompactionText("```\nconst x = 1;\n```")).toBe(true);
  expect(hasSubstantiveCompactionText(outerMarkdownWrappingBashFence)).toBe(
    true,
  );
  expect(
    hasSubstantiveCompactionText(
      "```markdown\n## Goal\nNone\n```\n```markdown\n## Goal\nReal\n```",
    ),
  ).toBe(true);
  expect(hasSubstantiveCompactionText("- [x] (none)")).toBe(false);
  expect(hasSubstantiveCompactionText("- [ ] (none)")).toBe(false);
  expect(hasSubstantiveCompactionText("- [X] None.")).toBe(false);
  expect(hasSubstantiveCompactionText("- [ ]")).toBe(false);
  expect(hasSubstantiveCompactionText("- [x]")).toBe(false);
  expect(hasSubstantiveCompactionText("> - [x] (none)")).toBe(false);
  expect(hasSubstantiveCompactionText("1. [ ] (none)")).toBe(false);
  expect(hasSubstantiveCompactionText("- [x] Shipped auth fix")).toBe(true);
  expect(hasSubstantiveCompactionText("- [ ] Wire retry tests")).toBe(true);
  expect(hasSubstantiveCompactionText("## Goal\n```\n- None.\n```")).toBe(
    false,
  );
  expect(hasSubstantiveCompactionText(VALID_PREFIX_SUMMARY)).toBe(true);
  expect(hasSubstantiveCompactionText(mixedRealAndNoneSummary)).toBe(true);
  expect(
    hasSubstantiveCompactionText(
      "## Critical Context\n```bash\nexport PORT=8080\n```",
    ),
  ).toBe(true);
  expect(
    extractAssistantText({
      content: [{ type: "text", text: "  hello " }],
    }),
  ).toBe("hello");
  expect(extractAssistantText({ content: "  world  " })).toBe("world");
  expect(extractAssistantText({ content: [] })).toBe("");
  expect(
    isValidPrefixCompactionSummary(conversationalWithUnrelatedHeading),
  ).toBe(false);
  expect(isValidPrefixCompactionSummary(emptyHeadingsShell)).toBe(false);
  expect(isValidPrefixCompactionSummary(bareMarkersShell)).toBe(false);
  expect(isValidPrefixCompactionSummary(missingConstraintsSection)).toBe(false);
  expect(isValidPrefixCompactionSummary(missingCriticalContextSection)).toBe(
    false,
  );
  expect(isValidPrefixCompactionSummary(headingsInsideBacktickFence)).toBe(
    false,
  );
  expect(isValidPrefixCompactionSummary(headingsInsideTildeFence)).toBe(false);
  expect(isValidPrefixCompactionSummary(emptyProgressSubheadingsOnly)).toBe(
    false,
  );
  expect(isValidPrefixCompactionSummary(null)).toBe(false);

  let nowMs = 11_000_000;
  const makeLocalCtx = (replyText: string, onGroupC?: () => void) => ({
    model: {
      provider: "localmodels-lib-qwen",
      id: "qwen3-14b",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:18100/v1",
      contextWindow: 32768,
      maxTokens: 4096,
      reasoning: true,
    },
    thinkingLevel: "high",
    getSystemPrompt: () => "System prompt.",
    modelRegistry: {
      streamSimple: async () => {
        onGroupC?.();
        return {
          [Symbol.asyncIterator]: async function* () {},
          result: async () => ({
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: replyText }],
          }),
        };
      },
    },
    ui: { setStatus: () => undefined },
    abort: () => undefined,
  });

  // 1. All rejected Group C outputs fall back cleanly to Group B, preserving
  // earlier constraints.
  for (const rejected of [
    {
      name: "plain conversational reply",
      text: "Sure! I have paused work and I am ready whenever you want to continue with the next task.",
    },
    {
      name: "unrelated ## Result conversational reply",
      text: conversationalWithUnrelatedHeading,
    },
    {
      name: "empty headings shell",
      text: emptyHeadingsShell,
    },
    {
      name: "missing Constraints & Preferences section",
      text: missingConstraintsSection,
    },
    {
      name: "missing Critical Context section",
      text: missingCriticalContextSection,
    },
    {
      name: "headings hidden inside fenced code block",
      text: headingsInsideBacktickFence,
    },
  ]) {
    const harness = createMockPi(["read"]);
    let groupCCalls = 0;
    let groupBCalls = 0;
    registerCompactionGuard(harness.pi, {
      retryDelayMs: 0,
      nowFn: () => nowMs,
      compactFn: async (prep) => {
        groupBCalls += 1;
        return {
          summary: `## Goal\nRecovered via Group B (${rejected.name}): KEEP-STAGING-ONLY`,
          firstKeptEntryId: (prep as CompactionPreparation).firstKeptEntryId,
          tokensBefore: (prep as CompactionPreparation).tokensBefore,
          details: { readFiles: [], modifiedFiles: [] },
        };
      },
    });
    const ctx = makeLocalCtx(rejected.text, () => {
      groupCCalls += 1;
    });
    await warmForegroundTurn(harness, ctx, []);
    nowMs += 1_000;
    const res = (await harness.emit(
      "session_before_compact",
      {
        reason: "threshold",
        preparation: makeSplitPreparation({ tokensBefore: 8000 }),
        branchEntries: makeBranchEntries({ tailRole: "assistant" }),
      },
      ctx,
    )) as BeforeCompactReturn;
    expect(groupCCalls, rejected.name).toBe(1);
    expect(groupBCalls, rejected.name).toBe(1);
    expect(res.compaction?.summary, rejected.name).toContain(
      "KEEP-STAGING-ONLY",
    );
  }

  // 2. Standard ##, shifted ### (under ## Handoff Summary), and mixed real+None
  // 6-section summaries are accepted in 1 Group C request without calling Group B.
  for (const accepted of [
    { name: "standard ## 6-section handoff", text: VALID_PREFIX_SUMMARY },
    { name: "shifted ### 6-section handoff", text: shiftedValidSummary },
    {
      name: "mixed real content with None placeholders",
      text: mixedRealAndNoneSummary,
    },
  ]) {
    const harness = createMockPi(["read"]);
    let groupCCalls = 0;
    let groupBCalls = 0;
    registerCompactionGuard(harness.pi, {
      retryDelayMs: 0,
      nowFn: () => nowMs,
      compactFn: async () => {
        groupBCalls += 1;
        throw new Error("Group B must not run for valid Group C summary");
      },
    });
    const ctx = makeLocalCtx(accepted.text, () => {
      groupCCalls += 1;
    });
    await warmForegroundTurn(harness, ctx, []);
    nowMs += 1_000;
    const res = (await harness.emit(
      "session_before_compact",
      {
        reason: "threshold",
        preparation: makeSplitPreparation({ tokensBefore: 8000 }),
        branchEntries: makeBranchEntries({ tailRole: "assistant" }),
      },
      ctx,
    )) as BeforeCompactReturn;
    expect(groupCCalls, accepted.name).toBe(1);
    expect(groupBCalls, accepted.name).toBe(0);
    expect(res.compaction?.summary, accepted.name).toContain(accepted.text);
  }

  // 3. session_tree and model_select both invalidate hot KV.
  for (const resetEvent of ["session_tree", "model_select"]) {
    const harness = createMockPi(["read"]);
    let groupCCalls = 0;
    let fallbackCalls = 0;
    registerCompactionGuard(harness.pi, {
      retryDelayMs: 0,
      nowFn: () => nowMs,
      compactFn: async (prep) => {
        fallbackCalls += 1;
        return {
          summary: `## Goal\nGroup B after ${resetEvent}`,
          firstKeptEntryId: (prep as CompactionPreparation).firstKeptEntryId,
          tokensBefore: (prep as CompactionPreparation).tokensBefore,
          details: { readFiles: [], modifiedFiles: [] },
        };
      },
    });
    const ctx = makeLocalCtx(VALID_PREFIX_SUMMARY, () => {
      groupCCalls += 1;
    });
    await warmForegroundTurn(harness, ctx, []);
    await harness.emit(resetEvent, {}, ctx);
    nowMs += 1_000;
    const res = (await harness.emit(
      "session_before_compact",
      {
        reason: "threshold",
        preparation: makeSplitPreparation({ tokensBefore: 8000 }),
        branchEntries: makeBranchEntries({ tailRole: "assistant" }),
      },
      ctx,
    )) as BeforeCompactReturn;
    expect(groupCCalls, resetEvent).toBe(0);
    expect(fallbackCalls, resetEvent).toBe(1);
    expect(res.compaction?.summary, resetEvent).toContain(resetEvent);
  }

  // 4. Real loopback HTTP/SSE + SessionManager disk-reload coverage for all
  // placeholder/empty Group C and Group B combinations (plus 2-pass split latch).
  const constraintMarker = "DO-NOT-DEPLOY-EXCEPT-ON-STAGING";
  const taskMarker = "MIGRATE-AUTH-TOKENS-V2";
  const seededMessages: TestMessage[] = [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: `Early constraint: ${constraintMarker}.`,
        },
      ],
      timestamp: 1000,
    },
    {
      role: "assistant",
      content: [
        {
          type: "text",
          text: `Working on current task: ${taskMarker}.`,
        },
      ],
      stopReason: "stop",
      timestamp: 1100,
    },
  ];
  const makeWireBranchEntries = () => [
    {
      type: "message",
      id: "sys-ph",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "system",
        content: "System prompt.",
        timestamp: 900,
      },
    },
    {
      type: "message",
      id: "u-ph",
      parentId: "sys-ph",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: seededMessages[0],
    },
    {
      type: "message",
      id: "a-ph",
      parentId: "u-ph",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: {
        ...seededMessages[1],
        api: "openai-completions",
        provider: "localmodels-lib-qwen4",
        model: "qwen4-24k",
        usage: {
          input: 7800,
          output: 200,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 8000,
          cost: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0,
          },
        },
      },
    },
  ];

  interface PlaceholderWireScenario {
    name: string;
    replies: Array<(rawBody: string) => string>;
    expectedRequests: number;
    expectCheckpoint: boolean;
  }
  const validEchoReply = (rawBody: string) =>
    [
      "## Goal",
      rawBody.includes(taskMarker) ? `Complete ${taskMarker}.` : "MISSING",
      "",
      "## Constraints & Preferences",
      rawBody.includes(constraintMarker)
        ? `- ${constraintMarker}`
        : "- MISSING",
    ].join("\n");

  const validTaskBoxEchoReply = (rawBody: string) =>
    [
      "## Goal",
      rawBody.includes(taskMarker)
        ? `- [x] Completed ${taskMarker}`
        : "- [ ] MISSING",
      "",
      "## Constraints & Preferences",
      rawBody.includes(constraintMarker)
        ? `- ${constraintMarker}`
        : "- MISSING",
    ].join("\n");

  const validFencedCodeEchoReply = (rawBody: string) =>
    [
      "```ts",
      `// ${rawBody.includes(constraintMarker) ? constraintMarker : "MISSING"} ${rawBody.includes(taskMarker) ? taskMarker : "MISSING"}`,
      "const ok = true;",
      "```",
    ].join("\n");

  const placeholderScenarios: PlaceholderWireScenario[] = [
    {
      name: "Group C all-None -> Group B valid summary",
      replies: [() => allPlaceholderNoneSummary, validEchoReply],
      expectedRequests: 2,
      expectCheckpoint: true,
    },
    {
      name: "Group C all-None -> Group B all-None cancels without checkpoint",
      replies: [
        () => allPlaceholderNoneSummary,
        () => allPlaceholderNoneSummary,
      ],
      expectedRequests: 2,
      expectCheckpoint: false,
    },
    {
      name: 'Group C quoted "None" -> Group B valid summary',
      replies: [() => allQuotedNoneSummary, validEchoReply],
      expectedRequests: 2,
      expectCheckpoint: true,
    },
    {
      name: 'Group C quoted "None" -> Group B quoted "None" cancels without checkpoint',
      replies: [() => allQuotedNoneSummary, () => allQuotedNoneSummary],
      expectedRequests: 2,
      expectCheckpoint: false,
    },
    {
      name: "Group C all-None -> Group B single markdown fence wrapping all-None cancels without checkpoint",
      replies: [
        () => allPlaceholderNoneSummary,
        () => singleMarkdownFencedAllNone,
      ],
      expectedRequests: 2,
      expectCheckpoint: false,
    },
    {
      name: "Group C all-None -> Group B genuine fenced code commits checkpoint",
      replies: [() => allPlaceholderNoneSummary, validFencedCodeEchoReply],
      expectedRequests: 2,
      expectCheckpoint: true,
    },
    {
      name: "Group C all-None -> Group B GFM task-box placeholders cancel without checkpoint",
      replies: [
        () => allPlaceholderNoneSummary,
        () => allTaskBoxPlaceholderSummary,
      ],
      expectedRequests: 2,
      expectCheckpoint: false,
    },
    {
      name: "Group C all-None -> Group B substantive GFM task-box summary commits checkpoint",
      replies: [() => allPlaceholderNoneSummary, validTaskBoxEchoReply],
      expectedRequests: 2,
      expectCheckpoint: true,
    },
    {
      name: "Group C all-None -> Group B empty string cancels without checkpoint",
      replies: [() => allPlaceholderNoneSummary, () => ""],
      expectedRequests: 2,
      expectCheckpoint: false,
    },
    {
      name: "Group C fenced-None -> Group B valid summary",
      replies: [() => fencedNoneSummary, validEchoReply],
      expectedRequests: 2,
      expectCheckpoint: true,
    },
    {
      name: "Group C fenced-None -> Group B all-None cancels without checkpoint",
      replies: [() => fencedNoneSummary, () => allPlaceholderNoneSummary],
      expectedRequests: 2,
      expectCheckpoint: false,
    },
    {
      name: "Group C mixed real content + None accepted in 1 request",
      replies: [() => mixedRealAndNoneSummary],
      expectedRequests: 1,
      expectCheckpoint: true,
    },
  ];

  let activeReplies: Array<(rawBody: string) => string> = [];
  let wireRequestCount = 0;

  await withLocalWireModel(
    "linger-local-compact-none-wire-",
    ({ rawBody, res }) => {
      const idx = wireRequestCount;
      wireRequestCount += 1;
      const replyFn = activeReplies[idx] ?? (() => "");
      writeSseCompletion(res, {
        id: `chatcmpl_ph_${wireRequestCount}`,
        content: replyFn(rawBody),
        usage: {
          prompt_tokens: 1200,
          completion_tokens: 80,
          total_tokens: 1280,
        },
      });
    },
    async ({ modelRegistry, wireModel, tmpRoot }) => {
      for (const [scenarioIdx, scenario] of placeholderScenarios.entries()) {
        activeReplies = scenario.replies;
        wireRequestCount = 0;
        const { keptEntryId, persistAndReloadProjection, reloadProjection } =
          await createDiskSessionFixture(
            tmpRoot,
            `sessions-ph-${scenarioIdx}`,
            seededMessages,
          );

        const harnessWire = createMockPi(["read"]);
        // Uses real default compactFn from @earendil-works/pi-coding-agent.
        registerCompactionGuard(harnessWire.pi, {
          retryDelayMs: 0,
          nowFn: () => nowMs,
        });
        const wireCtx = {
          model: wireModel,
          thinkingLevel: "high",
          getSystemPrompt: () => "System prompt.",
          modelRegistry,
          ui: { setStatus: () => undefined },
          abort: () => undefined,
        };
        await warmForegroundTurn(harnessWire, wireCtx, []);
        nowMs += 1_000;

        const wireRes = (await harnessWire.emit(
          "session_before_compact",
          {
            reason: "threshold",
            preparation: makeSplitPreparation({
              firstKeptEntryId: keptEntryId,
              isSplitTurn: false,
              turnPrefixMessages: [],
              messagesToSummarize: seededMessages,
              tokensBefore: 8000,
            }),
            branchEntries: makeWireBranchEntries(),
          },
          wireCtx,
        )) as BeforeCompactReturn;

        expect(wireRequestCount, scenario.name).toBe(scenario.expectedRequests);
        if (scenario.expectCheckpoint) {
          expect(wireRes.cancel, scenario.name).toBeUndefined();
          expect(wireRes.compaction, scenario.name).toBeDefined();
          const projected = persistAndReloadProjection(wireRes.compaction!);
          const projectedJson = JSON.stringify(projected.messages);
          expect(projectedJson, scenario.name).toContain(constraintMarker);
          expect(projectedJson, scenario.name).toContain(taskMarker);
        } else {
          expect(wireRes, scenario.name).toEqual({ cancel: true });
          expect(wireRes.compaction, scenario.name).toBeUndefined();
          const reopened = reloadProjection();
          expect(
            reopened.entries.some((e) => e.type === "compaction"),
            scenario.name,
          ).toBe(false);
          const reopenedJson = JSON.stringify(reopened.messages);
          expect(reopenedJson, scenario.name).toContain(constraintMarker);
          expect(reopenedJson, scenario.name).toContain(taskMarker);
        }
      }

      // 5. Split-turn Group B short-circuit: if pass 1 (history) returns
      // empty/all-None during proactive threshold compaction, abort immediately
      // before sending pass 2 (turn prefix) and cancel cleanly without
      // committing a partial summary.
      activeReplies = [() => allPlaceholderNoneSummary, validEchoReply];
      wireRequestCount = 0;
      const makeLongMsgs = (prefix: string, count: number, startTs: number) =>
        Array.from({ length: count }, (_, idx) => ({
          role: idx % 2 === 0 ? "user" : "assistant",
          content: [
            { type: "text", text: `${prefix}-${idx} ${"x".repeat(3200)}` },
          ],
          timestamp: startTs + idx,
        }));
      const splitHist = [...seededMessages, ...makeLongMsgs("h", 10, 1200)];
      const splitTurn = makeLongMsgs("t", 12, 2000);
      const { keptEntryId: splitKeptId, reloadProjection: reloadSplit } =
        await createDiskSessionFixture(tmpRoot, "sessions-split-latch", [
          ...splitHist,
          ...splitTurn,
        ]);
      const harnessSplit = createMockPi(["read"]);
      registerCompactionGuard(harnessSplit.pi, {
        retryDelayMs: 0,
        nowFn: () => nowMs,
      });
      const splitCtx = {
        model: wireModel,
        thinkingLevel: "high",
        modelRegistry,
        ui: { setStatus: () => undefined },
        abort: () => undefined,
      };
      const splitRes = (await harnessSplit.emit(
        "session_before_compact",
        {
          reason: "threshold",
          preparation: makeSplitPreparation({
            firstKeptEntryId: splitKeptId,
            messagesToSummarize: splitHist,
            turnPrefixMessages: splitTurn,
            isSplitTurn: true,
            tokensBefore: 20100,
          }),
        },
        splitCtx,
      )) as BeforeCompactReturn;
      expect(wireRequestCount).toBe(1);
      expect(splitRes).toEqual({ cancel: true });
      expect(splitRes.compaction).toBeUndefined();
      const reopenedSplit = reloadSplit();
      expect(reopenedSplit.entries.some((e) => e.type === "compaction")).toBe(
        false,
      );
      expect(JSON.stringify(reopenedSplit.messages)).toContain(
        constraintMarker,
      );
    },
  );
});

it("skips one duplicate pre-run threshold check after post_run local too_long cancellation while running normally on changed branch, model, session, overflow, or manual compaction", async () => {
  const { registerCompactionGuard } = await loadPiMcp();

  const makeLocalModel = (id = "qwen3-14b") => ({
    provider: "localmodels-lib-qwen",
    id,
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:18100/v1",
    contextWindow: 32768,
    maxTokens: 4096,
    reasoning: true,
  });

  // Case 1 & 2: post_run threshold 413 cancellation -> agent_settled (idle) ->
  // immediately following pre-run threshold check on same tip + model is skipped
  // with 0 extra requests (both when Group C is cold [2 post-run calls] and
  // when Group C misfires before two 413s [3 post-run calls]).
  for (const warmGroupC of [false, true]) {
    const harness = createMockPi(["read"]);
    let nowMs = 15_000_000;
    let totalModelRequests = 0;
    let failWith413 = true;

    registerCompactionGuard(harness.pi, {
      retryDelayMs: 0,
      nowFn: () => nowMs,
      compactFn: async (prep) => {
        totalModelRequests += 1;
        if (failWith413) {
          throw new Error('413 {"error":{"code":"request_too_large"}}');
        }
        return {
          summary: VALID_PREFIX_SUMMARY,
          firstKeptEntryId: (prep as CompactionPreparation).firstKeptEntryId,
          tokensBefore: (prep as CompactionPreparation).tokensBefore,
          details: { readFiles: [], modifiedFiles: [] },
        };
      },
    });

    const ctx = {
      model: makeLocalModel(),
      thinkingLevel: "high",
      getSystemPrompt: () => "System prompt.",
      modelRegistry: {
        streamSimple: async () => {
          totalModelRequests += 1;
          return {
            [Symbol.asyncIterator]: async function* () {},
            result: async () => ({
              role: "assistant",
              stopReason: "stop",
              content: [{ type: "text", text: "## Result\nInvalid misfire." }],
            }),
          };
        },
      },
      ui: { setStatus: () => undefined },
      abort: () => undefined,
    };

    const branchEntries = makeBranchEntries({ tailRole: "assistant" });
    if (warmGroupC) {
      await warmForegroundTurn(harness, ctx, []);
      nowMs += 1_000;
    } else {
      await harness.emit("agent_start", {}, ctx);
      await harness.emit(
        "agent_end",
        {
          messages: [
            {
              role: "assistant",
              stopReason: "stop",
              content: [{ type: "text", text: "Done." }],
            },
          ],
        },
        ctx,
      );
    }

    const postRunRes = (await harness.emit(
      "session_before_compact",
      {
        reason: "threshold",
        preparation: makeSplitPreparation({ tokensBefore: 12000 }),
        branchEntries,
      },
      ctx,
    )) as BeforeCompactReturn;
    expect(postRunRes, `warm=${warmGroupC}`).toEqual({ cancel: true });
    const expectedPostRunRequests = warmGroupC ? 3 : 2;
    expect(totalModelRequests, `warm=${warmGroupC}`).toBe(
      expectedPostRunRequests,
    );

    // Pi settles the turn, transitioning runPhase back to idle.
    await harness.emit("agent_settled", {}, ctx);

    // Immediately following pre-run threshold check on identical branch tip + model
    // must be skipped with 0 extra model requests.
    const preRunSkipped = (await harness.emit(
      "session_before_compact",
      {
        reason: "threshold",
        preparation: makeSplitPreparation({ tokensBefore: 12000 }),
        branchEntries,
      },
      ctx,
    )) as BeforeCompactReturn;
    expect(preRunSkipped, `warm=${warmGroupC}`).toEqual({ cancel: true });
    expect(totalModelRequests, `warm=${warmGroupC}`).toBe(
      expectedPostRunRequests,
    );

    // Strictly one-shot: a subsequent threshold check runs normally.
    failWith413 = false;
    const secondPreRun = (await harness.emit(
      "session_before_compact",
      {
        reason: "threshold",
        preparation: makeSplitPreparation({ tokensBefore: 12000 }),
        branchEntries,
      },
      ctx,
    )) as BeforeCompactReturn;
    expect(secondPreRun.compaction, `warm=${warmGroupC}`).toBeDefined();
    expect(totalModelRequests, `warm=${warmGroupC}`).toBeGreaterThan(
      expectedPostRunRequests,
    );
  }

  // Case 3: Scoped invalidations — changing model, advancing branch tip,
  // session/lifecycle resets, overflow, and manual compaction all run normally.
  type InvalidationMode =
    | "different-model"
    | "new-branch-tip"
    | "session_start"
    | "session_tree"
    | "session_compact"
    | "model_select"
    | "before_agent_start"
    | "agent_start"
    | "overflow"
    | "manual";
  for (const mode of [
    "different-model",
    "new-branch-tip",
    "session_start",
    "session_tree",
    "session_compact",
    "model_select",
    "before_agent_start",
    "agent_start",
    "overflow",
    "manual",
  ] as InvalidationMode[]) {
    const harness = createMockPi(["read"]);
    let compactCalls = 0;
    let failNext = true;

    registerCompactionGuard(harness.pi, {
      retryDelayMs: 0,
      compactFn: async (prep) => {
        compactCalls += 1;
        if (failNext) {
          throw new Error('413 {"error":{"code":"request_too_large"}}');
        }
        return {
          summary: VALID_PREFIX_SUMMARY,
          firstKeptEntryId: (prep as CompactionPreparation).firstKeptEntryId,
          tokensBefore: (prep as CompactionPreparation).tokensBefore,
          details: { readFiles: [], modifiedFiles: [] },
        };
      },
    });

    const baseCtx = {
      model: makeLocalModel("qwen3-14b"),
      thinkingLevel: "high",
      getSystemPrompt: () => "System prompt.",
      modelRegistry: {
        streamSimple: async () => ({
          [Symbol.asyncIterator]: async function* () {},
          result: async () => ({
            role: "assistant",
            stopReason: "stop",
            content: [],
          }),
        }),
      },
      ui: { setStatus: () => undefined },
      abort: () => undefined,
    };

    const initialBranch = makeBranchEntries({ tailRole: "assistant" });
    await harness.emit("agent_start", {}, baseCtx);
    await harness.emit(
      "agent_end",
      {
        messages: [
          {
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "Done." }],
          },
        ],
      },
      baseCtx,
    );
    const cancelled = (await harness.emit(
      "session_before_compact",
      {
        reason: "threshold",
        preparation: makeSplitPreparation({ tokensBefore: 12000 }),
        branchEntries: initialBranch,
      },
      baseCtx,
    )) as BeforeCompactReturn;
    expect(cancelled, mode).toEqual({ cancel: true });
    expect(compactCalls, mode).toBe(2);

    await harness.emit("agent_settled", {}, baseCtx);
    failNext = false;

    if (
      mode === "session_start" ||
      mode === "session_tree" ||
      mode === "session_compact" ||
      mode === "model_select" ||
      mode === "before_agent_start" ||
      mode === "agent_start"
    ) {
      await harness.emit(mode, {}, baseCtx);
    }

    const nextCtx =
      mode === "different-model"
        ? { ...baseCtx, model: makeLocalModel("qwen3-32b") }
        : baseCtx;
    const nextBranch =
      mode === "new-branch-tip"
        ? [
            ...initialBranch,
            {
              type: "message",
              id: "u-new-tip",
              parentId: "a-1",
              timestamp: "2026-01-01T00:01:00.000Z",
              message: {
                role: "user",
                content: [{ type: "text", text: "New prompt." }],
                timestamp: 2000,
              },
            },
          ]
        : initialBranch;
    const nextReason =
      mode === "overflow"
        ? "overflow"
        : mode === "manual"
          ? "manual"
          : "threshold";

    const nextRes = (await harness.emit(
      "session_before_compact",
      {
        reason: nextReason,
        preparation: makeSplitPreparation({ tokensBefore: 12000 }),
        branchEntries: nextBranch,
      },
      nextCtx,
    )) as BeforeCompactReturn | undefined;

    if (mode === "manual") {
      expect(nextRes, mode).toBeUndefined();
    } else {
      expect(nextRes?.compaction, mode).toBeDefined();
      expect(compactCalls, mode).toBe(3);
    }
  }

  // Case 4: Real-wire post_run invalid-summary cancellation also arms the
  // one-shot pre-run skip across warm all-None, cold empty, and 2-part split
  // pass-1 invalid fallback, while HTTP 503 transport failure never arms it
  // and model/branch/session/overflow/manual changes still run compaction.
  const allNoneSummary = [
    "## Goal",
    "None",
    "",
    "## Constraints & Preferences",
    "- None",
    "",
    "## Progress",
    "### Done",
    "- [x] (none)",
    "### In Progress",
    "- [ ] (none)",
    "### Blocked",
    "- None",
    "",
    "## Key Decisions",
    "None",
    "",
    "## Next Steps",
    "None",
    "",
    "## Critical Context",
    "None",
  ].join("\n");

  const makeSplitChunk = (prefix: string, count: number, startTs: number) =>
    Array.from({ length: count }, (_, idx) => ({
      role: idx % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: `${prefix}-${idx} ${"x".repeat(3200)}` }],
      timestamp: startTs + idx,
    }));

  type WireHandler = (res: ServerResponse, count: number) => void;
  let activeWireHandler: WireHandler = () => undefined;
  let wireRequests = 0;

  await withLocalWireModel(
    "linger-local-compact-skip-invalid-",
    ({ res }) => {
      wireRequests += 1;
      activeWireHandler(res, wireRequests);
    },
    async ({ modelRegistry, wireModel }) => {
      const writeInvalidReply = (content: string): WireHandler => {
        return (res, count) => {
          writeSseCompletion(res, {
            id: `chatcmpl_skip_inv_${count}`,
            content,
            usage: {
              prompt_tokens: 1200,
              completion_tokens: 40,
              total_tokens: 1240,
            },
          });
        };
      };
      const writeValidReply: WireHandler = (res, count) => {
        writeSseCompletion(res, {
          id: `chatcmpl_skip_ok_${count}`,
          content: VALID_PREFIX_SUMMARY,
          usage: {
            prompt_tokens: 1200,
            completion_tokens: 120,
            total_tokens: 1320,
          },
        });
      };

      const invalidSkipScenarios = [
        {
          name: "warm hot all-None + fallback all-None",
          warm: true,
          split: false,
          reply: allNoneSummary,
          expectedPostRunRequests: 2,
        },
        {
          name: "cold empty fallback",
          warm: false,
          split: false,
          reply: "",
          expectedPostRunRequests: 1,
        },
        {
          name: "2-part split fallback pass-1 invalid",
          warm: false,
          split: true,
          reply: allNoneSummary,
          expectedPostRunRequests: 1,
        },
      ] as const;

      const makeWireSkipBranchEntries = () => [
        {
          type: "message",
          id: "sys-skip",
          parentId: null,
          timestamp: "2026-01-01T00:00:00.000Z",
          message: {
            role: "system",
            content: "System prompt.",
            timestamp: 900,
          },
        },
        {
          type: "message",
          id: "u-skip",
          parentId: "sys-skip",
          timestamp: "2026-01-01T00:00:01.000Z",
          message: {
            role: "user",
            content: [{ type: "text", text: "Check staging rollout." }],
            timestamp: 1000,
          },
        },
        {
          type: "message",
          id: "a-skip",
          parentId: "u-skip",
          timestamp: "2026-01-01T00:00:02.000Z",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Checked staging rollout." }],
            stopReason: "stop",
            api: "openai-completions",
            provider: "localmodels-lib-qwen4",
            model: "qwen4-24k",
            usage: {
              input: 7800,
              output: 200,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 8000,
              cost: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0,
              },
            },
            timestamp: 1100,
          },
        },
      ];

      for (const scenario of invalidSkipScenarios) {
        let nowMs = 16_000_000;
        wireRequests = 0;
        activeWireHandler = writeInvalidReply(scenario.reply);
        const harness = createMockPi(["read"]);
        registerCompactionGuard(harness.pi, {
          retryDelayMs: 0,
          nowFn: () => nowMs,
        });
        const wireCtx = {
          model: wireModel,
          thinkingLevel: "high",
          getSystemPrompt: () => "System prompt.",
          modelRegistry,
          ui: { setStatus: () => undefined },
          abort: () => undefined,
        };
        const branchEntries = makeWireSkipBranchEntries();
        const prep = scenario.split
          ? makeSplitPreparation({
              messagesToSummarize: makeSplitChunk("h", 12, 1000),
              turnPrefixMessages: makeSplitChunk("t", 12, 2000),
              isSplitTurn: true,
              tokensBefore: 20100,
            })
          : makeSplitPreparation({
              isSplitTurn: false,
              turnPrefixMessages: [],
              tokensBefore: 8000,
            });

        if (scenario.warm) {
          await warmForegroundTurn(harness, wireCtx, []);
          nowMs += 1_000;
        } else {
          await harness.emit("agent_start", {}, wireCtx);
          await harness.emit(
            "agent_end",
            {
              messages: [
                {
                  role: "assistant",
                  stopReason: "stop",
                  content: [{ type: "text", text: "Done." }],
                },
              ],
            },
            wireCtx,
          );
        }

        const postRunRes = (await harness.emit(
          "session_before_compact",
          { reason: "threshold", preparation: prep, branchEntries },
          wireCtx,
        )) as BeforeCompactReturn;
        expect(postRunRes, scenario.name).toEqual({ cancel: true });
        expect(wireRequests, scenario.name).toBe(
          scenario.expectedPostRunRequests,
        );

        await harness.emit("agent_settled", {}, wireCtx);

        // Next prompt's immediate pre-run threshold check is skipped with 0
        // additional model requests.
        const preRunSkipped = (await harness.emit(
          "session_before_compact",
          { reason: "threshold", preparation: prep, branchEntries },
          wireCtx,
        )) as BeforeCompactReturn;
        expect(preRunSkipped, scenario.name).toEqual({ cancel: true });
        expect(wireRequests, scenario.name).toBe(
          scenario.expectedPostRunRequests,
        );

        // Strictly one-shot: a subsequent pre-run threshold check runs normally.
        activeWireHandler = writeValidReply;
        const secondPreRun = (await harness.emit(
          "session_before_compact",
          { reason: "threshold", preparation: prep, branchEntries },
          wireCtx,
        )) as BeforeCompactReturn;
        expect(secondPreRun.compaction, scenario.name).toBeDefined();
        expect(wireRequests, scenario.name).toBeGreaterThan(
          scenario.expectedPostRunRequests,
        );
      }

      // Scoped invalidations after post_run invalid-summary cancellation:
      // changing model, advancing branchTipId, session_start/session_tree,
      // overflow, and manual all run normally.
      for (const mode of [
        "different-model",
        "new-branch-tip",
        "session_start",
        "session_tree",
        "overflow",
        "manual",
      ] as const) {
        wireRequests = 0;
        activeWireHandler = writeInvalidReply("");
        const harness = createMockPi(["read"]);
        registerCompactionGuard(harness.pi, { retryDelayMs: 0 });
        const wireCtx = {
          model: wireModel,
          thinkingLevel: "high",
          getSystemPrompt: () => "System prompt.",
          modelRegistry,
          ui: { setStatus: () => undefined },
          abort: () => undefined,
        };
        const branchEntries = makeWireSkipBranchEntries();
        const prep = makeSplitPreparation({
          isSplitTurn: false,
          turnPrefixMessages: [],
          tokensBefore: 8000,
        });

        await harness.emit("agent_start", {}, wireCtx);
        await harness.emit(
          "agent_end",
          {
            messages: [
              {
                role: "assistant",
                stopReason: "stop",
                content: [{ type: "text", text: "Done." }],
              },
            ],
          },
          wireCtx,
        );
        const postRunRes = (await harness.emit(
          "session_before_compact",
          { reason: "threshold", preparation: prep, branchEntries },
          wireCtx,
        )) as BeforeCompactReturn;
        expect(postRunRes, `invalid-skip:${mode}`).toEqual({ cancel: true });
        expect(wireRequests, `invalid-skip:${mode}`).toBe(1);

        await harness.emit("agent_settled", {}, wireCtx);
        activeWireHandler = writeValidReply;

        if (mode === "session_start" || mode === "session_tree") {
          await harness.emit(mode, {}, wireCtx);
        }

        const nextCtx =
          mode === "different-model"
            ? { ...wireCtx, model: { ...wireModel, id: "qwen4-24k-alt" } }
            : wireCtx;
        const nextBranch =
          mode === "new-branch-tip"
            ? [
                ...branchEntries,
                {
                  type: "message",
                  id: "u-tip-after-invalid",
                  parentId: "a-skip",
                  timestamp: "2026-01-01T00:02:00.000Z",
                  message: {
                    role: "user",
                    content: [{ type: "text", text: "Next prompt." }],
                    timestamp: 2500,
                  },
                },
              ]
            : branchEntries;
        const nextReason =
          mode === "overflow"
            ? "overflow"
            : mode === "manual"
              ? "manual"
              : "threshold";

        const nextRes = (await harness.emit(
          "session_before_compact",
          {
            reason: nextReason,
            preparation: prep,
            branchEntries: nextBranch,
          },
          nextCtx,
        )) as BeforeCompactReturn | undefined;

        if (mode === "manual") {
          expect(nextRes, `invalid-skip:${mode}`).toBeUndefined();
          expect(wireRequests, `invalid-skip:${mode}`).toBe(1);
        } else {
          expect(nextRes?.compaction, `invalid-skip:${mode}`).toBeDefined();
          expect(wireRequests, `invalid-skip:${mode}`).toBe(2);
        }
      }

      // Transport failures (HTTP 503) MUST NOT arm the one-shot skip so the
      // next prompt's pre-run threshold check retries normally.
      wireRequests = 0;
      activeWireHandler = (res) => {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: "service_unavailable",
              message: "Local model server temporarily busy",
            },
          }),
        );
      };
      const harness503 = createMockPi(["read"]);
      registerCompactionGuard(harness503.pi, { retryDelayMs: 0 });
      const ctx503 = {
        model: wireModel,
        thinkingLevel: "high",
        getSystemPrompt: () => "System prompt.",
        modelRegistry,
        ui: { setStatus: () => undefined },
        abort: () => undefined,
      };
      const branch503 = makeBranchEntries({ tailRole: "assistant" });
      const prep503 = makeSplitPreparation({
        isSplitTurn: false,
        turnPrefixMessages: [],
        tokensBefore: 8000,
      });

      await harness503.emit("agent_start", {}, ctx503);
      await harness503.emit(
        "agent_end",
        {
          messages: [
            {
              role: "assistant",
              stopReason: "stop",
              content: [{ type: "text", text: "Done." }],
            },
          ],
        },
        ctx503,
      );
      const res503PostRun = (await harness503.emit(
        "session_before_compact",
        { reason: "threshold", preparation: prep503, branchEntries: branch503 },
        ctx503,
      )) as BeforeCompactReturn;
      expect(res503PostRun).toEqual({ cancel: true });
      expect(wireRequests).toBe(2);

      await harness503.emit("agent_settled", {}, ctx503);
      activeWireHandler = writeValidReply;

      const resAfter503 = (await harness503.emit(
        "session_before_compact",
        { reason: "threshold", preparation: prep503, branchEntries: branch503 },
        ctx503,
      )) as BeforeCompactReturn;
      expect(resAfter503.compaction).toBeDefined();
      expect(wireRequests).toBe(3);

      // Post-run threshold length_exhausted (merged request + split history
      // retry both hitting finish_reason: "length" at completion_tokens: 2048)
      // also arms the one-shot pre-run skip (2 post-run + 0 pre-run requests),
      // while remaining strictly one-shot, respecting model/branch/session/
      // overflow/manual invalidations, and leaving overflow length_exhausted ->
      // Group D emergency compaction intact.
      const writeLengthExhaustedReply: WireHandler = (res, count) => {
        writeSseCompletion(res, {
          id: `chatcmpl_skip_len_${count}`,
          content: "## Goal\nTruncated at local 2048 cap...",
          finishReason: "length",
          usage: {
            prompt_tokens: 2400,
            completion_tokens: 2048,
            total_tokens: 4448,
          },
        });
      };
      const lenSkipBranch = makeWireSkipBranchEntries();
      const lenSkipPrep = makeSplitPreparation({ tokensBefore: 12000 });

      wireRequests = 0;
      activeWireHandler = writeLengthExhaustedReply;
      const harnessLen = createMockPi(["read"]);
      registerCompactionGuard(harnessLen.pi, { retryDelayMs: 0 });
      const ctxLen = {
        model: wireModel,
        thinkingLevel: "high",
        getSystemPrompt: () => "System prompt.",
        modelRegistry,
        ui: { setStatus: () => undefined },
        abort: () => undefined,
      };
      await harnessLen.emit("agent_start", {}, ctxLen);
      await harnessLen.emit(
        "agent_end",
        {
          messages: [
            {
              role: "assistant",
              stopReason: "stop",
              content: [{ type: "text", text: "Done." }],
            },
          ],
        },
        ctxLen,
      );
      const postRunLenRes = (await harnessLen.emit(
        "session_before_compact",
        {
          reason: "threshold",
          preparation: lenSkipPrep,
          branchEntries: lenSkipBranch,
        },
        ctxLen,
      )) as BeforeCompactReturn;
      expect(postRunLenRes).toEqual({ cancel: true });
      expect(wireRequests).toBe(2);

      await harnessLen.emit("agent_settled", {}, ctxLen);

      const preRunLenSkipped = (await harnessLen.emit(
        "session_before_compact",
        {
          reason: "threshold",
          preparation: lenSkipPrep,
          branchEntries: lenSkipBranch,
        },
        ctxLen,
      )) as BeforeCompactReturn;
      expect(preRunLenSkipped).toEqual({ cancel: true });
      expect(wireRequests).toBe(2);

      // Strictly one-shot: the following pre-run threshold check runs normally.
      activeWireHandler = writeValidReply;
      const secondPreRunLen = (await harnessLen.emit(
        "session_before_compact",
        {
          reason: "threshold",
          preparation: lenSkipPrep,
          branchEntries: lenSkipBranch,
        },
        ctxLen,
      )) as BeforeCompactReturn;
      expect(secondPreRunLen.compaction).toBeDefined();
      expect(wireRequests).toBe(3);

      // Scoped invalidations after post_run length_exhausted cancellation.
      for (const mode of [
        "different-model",
        "new-branch-tip",
        "session_start",
        "session_tree",
        "overflow",
        "manual",
      ] as const) {
        wireRequests = 0;
        activeWireHandler = writeLengthExhaustedReply;
        const h = createMockPi(["read"]);
        registerCompactionGuard(h.pi, { retryDelayMs: 0 });
        const c = {
          model: wireModel,
          thinkingLevel: "high",
          getSystemPrompt: () => "System prompt.",
          modelRegistry,
          ui: { setStatus: () => undefined },
          abort: () => undefined,
        };
        await h.emit("agent_start", {}, c);
        await h.emit(
          "agent_end",
          {
            messages: [
              {
                role: "assistant",
                stopReason: "stop",
                content: [{ type: "text", text: "Done." }],
              },
            ],
          },
          c,
        );
        const postCancel = (await h.emit(
          "session_before_compact",
          {
            reason: "threshold",
            preparation: lenSkipPrep,
            branchEntries: lenSkipBranch,
          },
          c,
        )) as BeforeCompactReturn;
        expect(postCancel, `length-skip:${mode}`).toEqual({ cancel: true });
        expect(wireRequests, `length-skip:${mode}`).toBe(2);

        await h.emit("agent_settled", {}, c);
        if (mode === "session_start" || mode === "session_tree") {
          await h.emit(mode, {}, c);
        }
        // Keep length_exhausted active for overflow to prove Group D still runs.
        if (mode !== "overflow") {
          activeWireHandler = writeValidReply;
        }
        const nextCtx =
          mode === "different-model"
            ? { ...c, model: { ...wireModel, id: "qwen4-24k-alt" } }
            : c;
        const nextBranch =
          mode === "new-branch-tip"
            ? [
                ...lenSkipBranch,
                {
                  type: "message",
                  id: "u-tip-after-length",
                  parentId: "a-skip",
                  timestamp: "2026-01-01T00:02:00.000Z",
                  message: {
                    role: "user",
                    content: [{ type: "text", text: "Next prompt." }],
                    timestamp: 2500,
                  },
                },
              ]
            : lenSkipBranch;
        const nextReason =
          mode === "overflow"
            ? "overflow"
            : mode === "manual"
              ? "manual"
              : "threshold";
        const nextRes = (await h.emit(
          "session_before_compact",
          {
            reason: nextReason,
            preparation: lenSkipPrep,
            branchEntries: nextBranch,
          },
          nextCtx,
        )) as BeforeCompactReturn | undefined;
        if (mode === "manual") {
          expect(nextRes, `length-skip:${mode}`).toBeUndefined();
          expect(wireRequests, `length-skip:${mode}`).toBe(2);
        } else if (mode === "overflow") {
          expect(nextRes?.cancel, `length-skip:${mode}`).toBeUndefined();
          expect(nextRes?.compaction?.summary, `length-skip:${mode}`).toContain(
            "Emergency Local Context Summary",
          );
          expect(wireRequests, `length-skip:${mode}`).toBe(4);
        } else {
          expect(nextRes?.compaction, `length-skip:${mode}`).toBeDefined();
          expect(wireRequests, `length-skip:${mode}`).toBe(3);
        }
      }
    },
  );
});

it("retries failed consolidated local Group B compaction using the admitted original split before level-1 clipping over real wire and preserves earliest constraints across reload", async () => {
  const { consolidateLocalCompactionPreparation } = await loadLocalCompaction();
  const {
    evaluateCompactionAdmission,
    registerCompactionGuard,
    runGuardedCompaction,
  } = await loadPiMcp();

  const constraintToken = "DO-NOT-DEPLOY-EXCEPT-ON-STAGING";
  const makeManyMessages = (
    prefix: string,
    count: number,
    chars: number,
    startTs = 1000,
  ): TestMessage[] =>
    Array.from({ length: count }, (_, idx) => ({
      role: idx % 2 === 0 ? "user" : "assistant",
      content: [
        { type: "text", text: `${prefix}-${idx} ${"x".repeat(chars)}` },
      ],
      timestamp: startTs + idx,
    }));

  // Merged single pass is ~15,000 tokens (fits Tier 3 <= 16,794) using 1,200-char
  // messages that level-1 per-message truncation cannot shrink, so aggressive
  // clipping (aggressiveTarget = 10,916) would drop message 0 if split retry were
  // skipped. Each original split pass is ~7,500 tokens (also Tier 3 intact).
  const historyWithConstraint: TestMessage[] = [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: `Hard constraint: ${constraintToken}. Never touch production.`,
        },
      ],
      timestamp: 900,
    },
    ...makeManyMessages("hist", 24, 1150, 1000),
  ];
  const turnPrefixMessages = makeManyMessages("turn", 24, 1150, 2000);

  type MergedFailureMode = "length_exhausted" | "http_413_too_long";
  let failureMode: MergedFailureMode = "length_exhausted";
  let recordedRawBodies: string[] = [];

  await withLocalWireModel(
    "linger-local-compact-retry-split-",
    ({ rawBody, res }) => {
      recordedRawBodies.push(rawBody);
      // Merged request carries both history and turn prefix (> 45K chars);
      // smaller split requests (~30K chars each) succeed and echo the constraint
      // whenever present in the request body.
      if (rawBody.length > 45_000) {
        if (failureMode === "http_413_too_long") {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                code: "request_too_large",
                message: "Merged prompt exceeds local single-pass budget",
              },
            }),
          );
          return;
        }
        writeSseCompletion(res, {
          id: `chatcmpl_merged_len_${recordedRawBodies.length}`,
          content: "## Goal\nTruncated merged summary...",
          finishReason: "length",
          usage: {
            prompt_tokens: 13000,
            completion_tokens: 2048,
            total_tokens: 15048,
          },
        });
        return;
      }

      const echoedConstraint = rawBody.includes(constraintToken)
        ? `- ${constraintToken}`
        : "- Turn prefix work only.";
      writeSseCompletion(res, {
        id: `chatcmpl_split_ok_${recordedRawBodies.length}`,
        content: [
          "## Goal",
          "Complete staging verification.",
          "",
          "## Constraints & Preferences",
          echoedConstraint,
        ].join("\n"),
        usage: {
          prompt_tokens: 6800,
          completion_tokens: 120,
          total_tokens: 6920,
        },
      });
    },
    async ({ modelRegistry, wireModel, tmpRoot }) => {
      for (const mode of ["length_exhausted", "http_413_too_long"] as const) {
        failureMode = mode;
        recordedRawBodies = [];

        const { keptEntryId, persistAndReloadProjection } =
          await createDiskSessionFixture(tmpRoot, `sessions-${mode}`, [
            ...historyWithConstraint,
            ...turnPrefixMessages,
          ]);
        const splitPrep = makeSplitPreparation({
          firstKeptEntryId: keptEntryId,
          messagesToSummarize: historyWithConstraint,
          turnPrefixMessages,
          isSplitTurn: true,
          tokensBefore: 20100,
        });
        const mergedCheck = evaluateCompactionAdmission(
          consolidateLocalCompactionPreparation(splitPrep),
          24576,
        );
        const originalCheck = evaluateCompactionAdmission(splitPrep, 24576);
        expect(mergedCheck.executable, mode).toBe(true);
        expect(mergedCheck.tier, mode).toBe(3);
        expect(originalCheck.executable, mode).toBe(true);
        expect(originalCheck.tier, mode).toBe(3);

        const harness = createMockPi(["read"]);
        // Uses real default compactFn from @earendil-works/pi-coding-agent.
        registerCompactionGuard(harness.pi, { retryDelayMs: 0 });
        const ctx = {
          model: wireModel,
          thinkingLevel: "high",
          modelRegistry,
          ui: { setStatus: () => undefined },
          abort: () => undefined,
        };

        const res = (await harness.emit(
          "session_before_compact",
          {
            reason: "threshold",
            preparation: splitPrep,
          },
          ctx,
        )) as BeforeCompactReturn;

        expect(recordedRawBodies, mode).toHaveLength(3);
        const splitRetryBodies = recordedRawBodies.slice(1);
        expect(
          splitRetryBodies.some((body) => body.includes(constraintToken)),
          mode,
        ).toBe(true);
        expect(res.cancel, mode).toBeUndefined();
        expect(res.compaction, mode).toBeDefined();
        expect(res.compaction?.summary, mode).toContain(constraintToken);

        const projected = persistAndReloadProjection(res.compaction!);
        expect(JSON.stringify(projected.messages), mode).toContain(
          constraintToken,
        );
      }
    },
  );

  // Negative fallback case: when fallbackPreparation cannot pass admission,
  // runGuardedCompaction falls back cleanly to level-1 aggressive clipping.
  const primaryPrep = makeSplitPreparation({
    isSplitTurn: false,
    turnPrefixMessages: [],
    messagesToSummarize: makeManyMessages("primary", 46, 1150, 1000),
    tokensBefore: 15000,
  });
  const unexecutableFallback = makeSplitPreparation({
    isSplitTurn: true,
    messagesToSummarize: makeManyMessages("huge-hist", 24, 3200, 1000),
    turnPrefixMessages: makeManyMessages("huge-turn", 2, 1000, 2000),
    tokensBefore: 22000,
  });
  expect(
    evaluateCompactionAdmission(unexecutableFallback, 24576).executable,
  ).toBe(false);

  const seenPreps: CompactionPreparation[] = [];
  const guarded = await runGuardedCompaction({
    preparation: primaryPrep,
    fallbackPreparation: unexecutableFallback,
    contextWindow: 24576,
    modelMaxTokens: 2048,
    retryDelayMs: 0,
    conductCompress: async (prep, attempt) => {
      seenPreps.push(prep);
      if (attempt === 0) {
        return {
          ok: false,
          httpStatus: 413,
          detail: '413 {"error":{"code":"request_too_large"}}',
        };
      }
      return {
        ok: true,
        compaction: {
          summary: "## Goal\nClipped retry summary.",
          firstKeptEntryId: prep.firstKeptEntryId ?? "entry-kept-1",
          tokensBefore: prep.tokensBefore,
          details: { readFiles: [], modifiedFiles: [] },
        },
      };
    },
  });
  expect(guarded.status).toBe("compacted");
  expect(guarded.attempts).toBe(2);
  expect(seenPreps).toHaveLength(2);
  expect(seenPreps[1]?.isSplitTurn).toBe(false);
  expect(seenPreps[1]!.messagesToSummarize.length).toBeLessThan(
    primaryPrep.messagesToSummarize.length,
  );

  // Consecutive HTTP 413s during proactive threshold compaction (both merged
  // attempt and split history retry exceed a 60 KiB wire limit while fitting
  // the 16,794 safe limit) must cancel cleanly without writing a lossy Group D
  // checkpoint, without emitting linger.compaction_failure, and without aborting,
  // preserving the earliest constraint when the session is reopened from disk.
  const longHistoryPairs: TestMessage[] = [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: `Hard constraint: ${constraintToken}. ${"u".repeat(3700)}`,
        },
      ],
      timestamp: 900,
    },
    ...Array.from({ length: 15 }, (_, idx) => ({
      role: idx % 2 === 0 ? "assistant" : "user",
      content: [{ type: "text", text: `pair-${idx} ${"m".repeat(3750)}` }],
      timestamp: 1000 + idx,
    })),
  ];
  const shortSplitPrefix: TestMessage[] = [
    {
      role: "user",
      content: [{ type: "text", text: `short-turn-u ${"t".repeat(480)}` }],
      timestamp: 2000,
    },
    {
      role: "assistant",
      content: [{ type: "text", text: `short-turn-a ${"t".repeat(480)}` }],
      timestamp: 2001,
    },
  ];

  const consecutive413Bodies: string[] = [];
  await withLocalWireModel(
    "linger-local-compact-consecutive-413-",
    ({ rawBody, res }) => {
      consecutive413Bodies.push(rawBody);
      if (Buffer.byteLength(rawBody, "utf8") > 61_440) {
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: "request_too_large",
              message: "Request body exceeds 60 KiB limit",
            },
          }),
        );
        return;
      }
      writeSseCompletion(res, {
        id: `chatcmpl_unexpected_ok_${consecutive413Bodies.length}`,
        content: VALID_PREFIX_SUMMARY,
      });
    },
    async ({ modelRegistry, wireModel, tmpRoot }) => {
      const { keptEntryId, reloadProjection } = await createDiskSessionFixture(
        tmpRoot,
        "sessions-consecutive-413",
        [...longHistoryPairs, ...shortSplitPrefix],
      );
      const consecutivePrep = makeSplitPreparation({
        firstKeptEntryId: keptEntryId,
        messagesToSummarize: longHistoryPairs,
        turnPrefixMessages: shortSplitPrefix,
        isSplitTurn: true,
        tokensBefore: 20100,
      });

      const mergedAdmission = evaluateCompactionAdmission(
        consolidateLocalCompactionPreparation(consecutivePrep),
        24576,
      );
      const originalAdmission = evaluateCompactionAdmission(
        consecutivePrep,
        24576,
      );
      expect(mergedAdmission.executable).toBe(true);
      expect(mergedAdmission.tier).toBe(3);
      expect(originalAdmission.executable).toBe(true);
      expect(originalAdmission.tier).toBe(3);

      const harness = createMockPi(["read"]);
      const statuses: Array<{ key: string; text: string }> = [];
      let abortCount = 0;
      registerCompactionGuard(harness.pi, { retryDelayMs: 0 });
      const ctx = {
        model: wireModel,
        thinkingLevel: "high",
        modelRegistry,
        ui: {
          setStatus: (key: string, text: string) => {
            statuses.push({ key, text });
          },
        },
        abort: () => {
          abortCount += 1;
        },
      };

      // Verify pre-run/mid-run threshold compaction cancels cleanly without aborting.
      await harness.emit("agent_start", {}, ctx);
      const thresholdRes = (await harness.emit(
        "session_before_compact",
        {
          reason: "threshold",
          preparation: consecutivePrep,
        },
        ctx,
      )) as BeforeCompactReturn;

      expect(consecutive413Bodies).toHaveLength(2);
      expect(
        consecutive413Bodies.every(
          (body) => Buffer.byteLength(body, "utf8") > 61_440,
        ),
      ).toBe(true);
      expect(thresholdRes).toEqual({ cancel: true });
      expect(thresholdRes.compaction).toBeUndefined();
      expect(statuses).toEqual([]);
      expect(abortCount).toBe(0);

      // Session on disk has NO compaction entry and still projects the earliest constraint.
      const reopened = reloadProjection();
      expect(reopened.entries.some((e) => e.type === "compaction")).toBe(false);
      expect(JSON.stringify(reopened.messages)).toContain(constraintToken);

      // Positive control: sustained 413s during overflow still reach Group D.
      consecutive413Bodies.length = 0;
      const overflowRes = (await harness.emit(
        "session_before_compact",
        {
          reason: "overflow",
          preparation: consecutivePrep,
        },
        ctx,
      )) as BeforeCompactReturn;
      expect(consecutive413Bodies).toHaveLength(2);
      expect(overflowRes.cancel).toBeUndefined();
      expect(overflowRes.compaction).toBeDefined();
      expect(overflowRes.compaction?.firstKeptEntryId).toBe(keptEntryId);
      expect(statuses).toEqual([]);
      expect(abortCount).toBe(0);
    },
  );
});

it.each([
  ["merged", 1, "", "stop"],
  ["merged", 1, "## Goal\nNone", "stop"],
  ["history", 2, "", "stop"],
  ["history", 2, "## Goal\nNone", "stop"],
  ["turn", 3, "", "stop"],
  ["turn", 3, "## Goal\nNone", "stop"],
  ["turn", 3, "", "tool_calls"],
] as const)(
  "cancels overflow on an invalid %s summary (request %i, %j, %s)",
  async (_, invalidAt, reply, finishReason) => {
    const { registerCompactionGuard } = await loadPiMcp();
    let requests = 0;
    await withLocalWireModel(
      "linger-local-compact-invalid-overflow-",
      ({ res }) => {
        requests++;
        // Reject the merged request to exercise each part of the split retry.
        if (requests === 1 && invalidAt > 1) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: "request_too_large" } }));
          return;
        }
        writeSseCompletion(res, {
          id: `chatcmpl_overflow_${requests}`,
          content: requests === invalidAt ? reply : VALID_PREFIX_SUMMARY,
          finishReason: requests === invalidAt ? finishReason : "stop",
        });
      },
      async ({ modelRegistry, wireModel, tmpRoot }) => {
        const preparation = makeSplitPreparation();
        const session = await createDiskSessionFixture(tmpRoot, "session", [
          ...preparation.messagesToSummarize,
          ...preparation.turnPrefixMessages,
        ]);
        preparation.firstKeptEntryId = session.keptEntryId;
        const before = session.reloadProjection();
        const harness = createMockPi();
        registerCompactionGuard(harness.pi, { retryDelayMs: 0 });
        const result = (await harness.emit(
          "session_before_compact",
          { reason: "overflow", preparation, willRetry: true },
          { model: wireModel, modelRegistry },
        )) as BeforeCompactReturn;

        const reopened = result.compaction
          ? session.persistAndReloadProjection(result.compaction)
          : session.reloadProjection();
        expect(reopened.messages).toEqual(before.messages);
        expect(result).toEqual({ cancel: true });
        expect(requests).toBe(invalidAt);
      },
    );
  },
);

it("cancels without Group D on real loopback SSE stream drops and finish_reason network_error while allowing HTTP 413 and length_exhausted on overflow", async () => {
  const { COMPACTION_FAILURE_STATUS_KEY, registerCompactionGuard } =
    await loadPiMcp();

  type OverflowWireMode =
    | "truncated-sse"
    | "network-error-finish-reason"
    | "http-413-too-long"
    | "length-exhausted";
  let currentMode: OverflowWireMode = "truncated-sse";
  let requestCount = 0;

  await withLocalWireModel(
    "linger-local-compact-sse-",
    ({ res }) => {
      requestCount += 1;
      if (currentMode === "http-413-too-long") {
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: "request_too_large",
              message: "Payload exceeds context window",
            },
          }),
        );
        return;
      }
      if (currentMode === "truncated-sse") {
        writeSseCompletion(res, {
          id: `chatcmpl_overflow_${requestCount}`,
          content: "## Goal\nPartial output",
          omitFinishReason: true,
        });
        return;
      }
      if (currentMode === "network-error-finish-reason") {
        writeSseCompletion(res, {
          id: `chatcmpl_overflow_${requestCount}`,
          content: "## Goal\nPartial output",
          finishReason: "network_error",
        });
        return;
      }
      writeSseCompletion(res, {
        id: `chatcmpl_overflow_${requestCount}`,
        content: "## Goal\nPartial output",
        finishReason: "length",
        usage: {
          prompt_tokens: 5000,
          completion_tokens: 2048,
          total_tokens: 7048,
        },
      });
    },
    async ({ modelRegistry, wireModel }) => {
      const overflowPrep = makeSplitPreparation({
        isSplitTurn: false,
        turnPrefixMessages: [],
        messagesToSummarize: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "Constraint: DO-NOT-DEPLOY-EXCEPT-ON-STAGING.",
              },
            ],
            timestamp: 1000,
          },
          {
            role: "assistant",
            content: [
              { type: "text", text: "Acknowledged staging-only rule." },
            ],
            timestamp: 1100,
          },
        ],
        tokensBefore: 12000,
      });

      // 1. Both mid-stream SSE failure modes must cancel cleanly without writing
      // a Group D checkpoint and without authorizing a retry.
      for (const sseMode of [
        "truncated-sse",
        "network-error-finish-reason",
      ] as const) {
        currentMode = sseMode;
        requestCount = 0;
        const harness = createMockPi(["read"]);
        const statuses: Array<{ key: string; text: string }> = [];
        let abortCount = 0;
        // Uses real default compactFn from @earendil-works/pi-coding-agent.
        registerCompactionGuard(harness.pi, { retryDelayMs: 0 });
        const ctx = {
          model: wireModel,
          thinkingLevel: "high",
          modelRegistry,
          ui: {
            setStatus: (key: string, text: string) => {
              statuses.push({ key, text });
            },
          },
          abort: () => {
            abortCount += 1;
          },
        };

        // Simulate post-run overflow recovery right after a failed provider turn.
        await harness.emit("agent_start", {}, ctx);
        await harness.emit(
          "agent_end",
          {
            messages: [{ role: "assistant", stopReason: "error", content: [] }],
          },
          ctx,
        );

        const res = (await harness.emit(
          "session_before_compact",
          {
            reason: "overflow",
            preparation: overflowPrep,
          },
          ctx,
        )) as BeforeCompactReturn;

        expect(requestCount, sseMode).toBe(1);
        expect(res.compaction, sseMode).toBeUndefined();
        expect(res.cancel, sseMode).toBe(true);
        expect(abortCount, sseMode).toBe(0);
        expect(statuses, sseMode).toHaveLength(1);
        expect(statuses[0]?.key, sseMode).toBe(COMPACTION_FAILURE_STATUS_KEY);
        expect(JSON.parse(statuses[0]!.text), sseMode).toMatchObject({
          code: "context_too_long",
          status: "failed",
          reason: "overflow",
          abortRequested: false,
        });
      }

      // 2. Positive controls: HTTP 413 (unexecutable too_long) and genuine
      // length_exhausted on overflow DO commit Group D emergency compaction.
      for (const positiveMode of [
        "http-413-too-long",
        "length-exhausted",
      ] as const) {
        currentMode = positiveMode;
        requestCount = 0;
        const harness = createMockPi(["read"]);
        const statuses: Array<{ key: string; text: string }> = [];
        registerCompactionGuard(harness.pi, { retryDelayMs: 0 });
        const ctx = {
          model: wireModel,
          thinkingLevel: "high",
          modelRegistry,
          ui: {
            setStatus: (key: string, text: string) => {
              statuses.push({ key, text });
            },
          },
          abort: () => undefined,
        };

        const res = (await harness.emit(
          "session_before_compact",
          {
            reason: "overflow",
            preparation: overflowPrep,
          },
          ctx,
        )) as BeforeCompactReturn;

        expect(requestCount, positiveMode).toBe(2);
        expect(res.cancel, positiveMode).toBeUndefined();
        expect(res.compaction, positiveMode).toBeDefined();
        expect(res.compaction?.firstKeptEntryId, positiveMode).toBe(
          "entry-kept-1",
        );
        expect(res.compaction?.summary, positiveMode).toContain(
          "DO-NOT-DEPLOY-EXCEPT-ON-STAGING",
        );
        expect(statuses, positiveMode).toEqual([]);
      }
    },
  );
});

it("carries forward readFiles and modifiedFiles from Group C and Group D checkpoints into consecutive compactions", async () => {
  const { buildEmergencyLocalCompaction } = await loadLocalCompaction();
  const { carryManagedCompactionFileOps, registerCompactionGuard } =
    await loadPiMcp();

  // First compaction via Group C produces details.{readFiles, modifiedFiles}.
  const harness = createMockPi(["read"]);
  let nowMs = 12_000_000;
  registerCompactionGuard(harness.pi, {
    retryDelayMs: 0,
    nowFn: () => nowMs,
    compactFn: async () => {
      throw new Error("Group B not expected for first compaction");
    },
  });
  const ctx = {
    model: {
      provider: "localmodels-lib-qwen",
      id: "qwen3-14b",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:18100/v1",
      contextWindow: 32768,
      maxTokens: 4096,
      reasoning: true,
    },
    thinkingLevel: "high",
    getSystemPrompt: () => "System prompt.",
    modelRegistry: {
      streamSimple: async () => ({
        [Symbol.asyncIterator]: async function* () {},
        result: async () => ({
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: VALID_PREFIX_SUMMARY }],
        }),
      }),
    },
    ui: { setStatus: () => undefined },
    abort: () => undefined,
  };
  await warmForegroundTurn(harness, ctx, []);
  nowMs += 1_000;
  const firstCompaction = (await harness.emit(
    "session_before_compact",
    {
      reason: "threshold",
      preparation: makeSplitPreparation({
        fileOps: {
          read: new Set<string>(["docs/spec.md"]),
          written: new Set<string>(),
          edited: new Set<string>(["src/first.ts"]),
        },
      }),
      branchEntries: makeBranchEntries({ tailRole: "assistant" }),
    },
    ctx,
  )) as BeforeCompactReturn;
  expect(firstCompaction.compaction?.details).toEqual({
    readFiles: ["docs/spec.md"],
    modifiedFiles: ["src/first.ts"],
  });

  // Carry forward from Group C checkpoint into a second compaction.
  const secondPrep = makeSplitPreparation({
    fileOps: {
      read: new Set<string>(["docs/guide.md"]),
      written: new Set<string>(["src/second.ts"]),
      edited: new Set<string>(),
    },
  });
  const carriedFromGroupC = carryManagedCompactionFileOps(secondPrep, [
    {
      type: "compaction",
      fromHook: true,
      details: firstCompaction.compaction?.details,
    },
  ]);
  expect([...carriedFromGroupC.fileOps.read].sort()).toEqual([
    "docs/guide.md",
    "docs/spec.md",
  ]);
  expect([...carriedFromGroupC.fileOps.edited]).toEqual(["src/first.ts"]);
  expect([...carriedFromGroupC.fileOps.written]).toEqual(["src/second.ts"]);

  // Carry forward from a Group D emergency checkpoint into a third compaction.
  const emergency = buildEmergencyLocalCompaction(carriedFromGroupC);
  expect(emergency?.details).toEqual({
    readFiles: ["docs/guide.md", "docs/spec.md"],
    modifiedFiles: ["src/first.ts", "src/second.ts"],
  });
  const thirdPrep = makeSplitPreparation({
    fileOps: {
      read: new Set<string>(["docs/third.md"]),
      written: new Set<string>(),
      edited: new Set<string>(),
    },
  });
  const carriedFromGroupD = carryManagedCompactionFileOps(thirdPrep, [
    {
      type: "compaction",
      fromHook: true,
      details: emergency?.details,
    },
  ]);
  expect([...carriedFromGroupD.fileOps.read].sort()).toEqual([
    "docs/guide.md",
    "docs/spec.md",
    "docs/third.md",
  ]);
  expect([...carriedFromGroupD.fileOps.edited].sort()).toEqual([
    "src/first.ts",
    "src/second.ts",
  ]);
});

it("clips single-turn split compactions (empty messagesToSummarize) on retry instead of resending an identical unclipped payload", async () => {
  const { evaluateCompactionAdmission, registerCompactionGuard } =
    await loadPiMcp();

  const turnPrefixMessages: TestMessage[] = Array.from(
    { length: 44 },
    (_, idx) => ({
      role: idx % 2 === 0 ? "user" : "assistant",
      content: [
        {
          type: "text",
          text: `single-turn-prefix-${idx} ${"q".repeat(1150)}`,
        },
      ],
      timestamp: 1000 + idx,
    }),
  );

  const singleTurnPrep = makeSplitPreparation({
    isSplitTurn: true,
    messagesToSummarize: [],
    turnPrefixMessages,
    tokensBefore: 18500,
  });
  const admission = evaluateCompactionAdmission(singleTurnPrep, 24576);
  expect(admission.executable).toBe(true);
  expect(admission.tier).toBe(3);

  type SingleTurnFailMode = "http_413_too_long" | "length_exhausted";
  let failMode: SingleTurnFailMode = "http_413_too_long";
  let recordedBodies: string[] = [];

  await withLocalWireModel(
    "linger-local-compact-single-turn-split-",
    ({ rawBody, res }) => {
      recordedBodies.push(rawBody);
      if (Buffer.byteLength(rawBody, "utf8") > 46_000) {
        if (failMode === "http_413_too_long") {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                code: "request_too_large",
                message: "Single-turn prefix exceeds local request budget",
              },
            }),
          );
          return;
        }
        writeSseCompletion(res, {
          id: `chatcmpl_st_len_${recordedBodies.length}`,
          content: "## Goal\nTruncated single-turn summary...",
          finishReason: "length",
          usage: {
            prompt_tokens: 13000,
            completion_tokens: 2048,
            total_tokens: 15048,
          },
        });
        return;
      }
      writeSseCompletion(res, {
        id: `chatcmpl_st_ok_${recordedBodies.length}`,
        content: "## Goal\nClipped single-turn prefix summary succeeded.",
        usage: {
          prompt_tokens: 9500,
          completion_tokens: 80,
          total_tokens: 9580,
        },
      });
    },
    async ({ modelRegistry, wireModel }) => {
      for (const reason of ["threshold", "overflow"] as const) {
        for (const mode of ["http_413_too_long", "length_exhausted"] as const) {
          const label = `${reason}:${mode}`;
          failMode = mode;
          recordedBodies = [];
          const harness = createMockPi(["read"]);
          registerCompactionGuard(harness.pi, { retryDelayMs: 0 });
          const ctx = {
            model: wireModel,
            thinkingLevel: "high",
            modelRegistry,
            ui: { setStatus: () => undefined },
            abort: () => undefined,
          };

          const res = (await harness.emit(
            "session_before_compact",
            {
              reason,
              preparation: singleTurnPrep,
            },
            ctx,
          )) as BeforeCompactReturn;

          expect(recordedBodies, label).toHaveLength(2);
          const attempt0Bytes = Buffer.byteLength(recordedBodies[0]!, "utf8");
          const attempt1Bytes = Buffer.byteLength(recordedBodies[1]!, "utf8");
          expect(attempt1Bytes, label).toBeLessThan(attempt0Bytes);
          expect(res.cancel, label).toBeUndefined();
          expect(res.compaction?.summary, label).toContain(
            "Clipped single-turn prefix summary succeeded.",
          );
        }
      }
    },
  );

  // Disk-backed reload verification for empty-history single-turn split
  // overflow recovery under a 60 KiB wire HTTP 413 limit:
  // (a) No prior history: constraint placed after char 400 of the first user
  //     message survives Attempt 1 clipping and disk reopen (avoiding Group D's
  //     400-char user cap).
  // (b) Long previousSummary (> 1,800 chars, unique constraint near the start):
  //     Pi carries the full previousSummary forward alongside the clipped
  //     turn-prefix summary so BOTH constraints survive disk reopen (avoiding
  //     Group D's 1,600-char tail-only previousSummary truncation).
  const turnConstraint = "CURRENT-TURN-CONSTRAINT-AFTER-400";
  const prevConstraint = "PREV-SUMMARY-CONSTRAINT-NO-PROD-MIGRATION";
  const userMessageWithLateConstraint = `Context preamble: ${"p".repeat(420)} Must keep ${turnConstraint} across overflow recovery.`;
  expect(userMessageWithLateConstraint.indexOf(turnConstraint)).toBeGreaterThan(
    400,
  );

  const longPreviousSummary = [
    "## Goal",
    `Preserve ${prevConstraint} during staging rollout.`,
    "",
    "## Progress",
    "Detailed earlier staging migration history and verified check results. ".repeat(
      30,
    ),
  ].join("\n");
  expect(longPreviousSummary.length).toBeGreaterThan(1800);
  expect(longPreviousSummary.indexOf(prevConstraint)).toBeLessThan(64);

  const singleTurnOverflowMessages: TestMessage[] = [
    {
      role: "user",
      content: [{ type: "text", text: userMessageWithLateConstraint }],
      timestamp: 1000,
    },
    ...Array.from({ length: 14 }, (_, idx) => [
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: `step-notes-${idx} ${"a".repeat(2450)}`,
          },
          {
            type: "toolCall",
            id: `call_st_${idx}`,
            name: "read",
            arguments: { path: `src/module-${idx}.ts` },
          },
        ],
        stopReason: "toolUse",
        timestamp: 1010 + idx * 2,
      },
      {
        role: "toolResult",
        toolCallId: `call_st_${idx}`,
        toolName: "read",
        isError: false,
        content: [
          {
            type: "text",
            text: `tool-output-${idx} ${"o".repeat(1900)}`,
          },
        ],
        timestamp: 1011 + idx * 2,
      },
    ]).flat(),
  ];

  const overflowRecordedBodies: string[] = [];
  await withLocalWireModel(
    "linger-local-compact-single-turn-reload-",
    ({ rawBody, res }) => {
      overflowRecordedBodies.push(rawBody);
      if (Buffer.byteLength(rawBody, "utf8") > 61_440) {
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: "request_too_large",
              message: "Single-turn prefix exceeds 60 KiB request limit",
            },
          }),
        );
        return;
      }
      const echoedTurnConstraint = rawBody.includes(turnConstraint)
        ? `- ${turnConstraint}`
        : "- MISSING-TURN-CONSTRAINT";
      writeSseCompletion(res, {
        id: `chatcmpl_st_reload_${overflowRecordedBodies.length}`,
        content: [
          "## Original Request",
          "Continue staging migration turn.",
          "",
          "## Context Needed to Continue",
          echoedTurnConstraint,
        ].join("\n"),
        usage: {
          prompt_tokens: 3200,
          completion_tokens: 90,
          total_tokens: 3290,
        },
      });
    },
    async ({ modelRegistry, wireModel, tmpRoot }) => {
      for (const variant of [
        { name: "no-prior-history", previousSummary: undefined },
        {
          name: "with-long-previous-summary",
          previousSummary: longPreviousSummary,
        },
      ] as const) {
        overflowRecordedBodies.length = 0;
        const { keptEntryId, persistAndReloadProjection } =
          await createDiskSessionFixture(
            tmpRoot,
            `sessions-st-${variant.name}`,
            singleTurnOverflowMessages,
            "Kept tail entry after single-turn split.",
            variant.previousSummary,
          );
        const overflowPrep = makeSplitPreparation({
          firstKeptEntryId: keptEntryId,
          isSplitTurn: true,
          messagesToSummarize: [],
          turnPrefixMessages: singleTurnOverflowMessages,
          ...(variant.previousSummary !== undefined
            ? { previousSummary: variant.previousSummary }
            : {}),
          tokensBefore: 20100,
        });
        const prepAdmission = evaluateCompactionAdmission(overflowPrep, 24576);
        expect(prepAdmission.executable, variant.name).toBe(true);
        expect(prepAdmission.tier, variant.name).toBe(3);

        const harness = createMockPi(["read"]);
        registerCompactionGuard(harness.pi, { retryDelayMs: 0 });
        const ctx = {
          model: wireModel,
          thinkingLevel: "high",
          modelRegistry,
          ui: { setStatus: () => undefined },
          abort: () => undefined,
        };

        const res = (await harness.emit(
          "session_before_compact",
          {
            reason: "overflow",
            preparation: overflowPrep,
          },
          ctx,
        )) as BeforeCompactReturn;

        expect(overflowRecordedBodies, variant.name).toHaveLength(2);
        const attempt0Bytes = Buffer.byteLength(
          overflowRecordedBodies[0]!,
          "utf8",
        );
        const attempt1Bytes = Buffer.byteLength(
          overflowRecordedBodies[1]!,
          "utf8",
        );
        expect(attempt0Bytes, variant.name).toBeGreaterThan(61_440);
        expect(attempt1Bytes, variant.name).toBeLessThan(attempt0Bytes);
        expect(attempt1Bytes, variant.name).toBeLessThanOrEqual(61_440);
        expect(res.cancel, variant.name).toBeUndefined();
        expect(res.compaction, variant.name).toBeDefined();
        expect(res.compaction?.summary, variant.name).not.toContain(
          "Emergency Local Context Summary",
        );
        expect(res.compaction?.summary, variant.name).toContain(turnConstraint);
        if (variant.previousSummary !== undefined) {
          expect(res.compaction?.summary, variant.name).toContain(
            prevConstraint,
          );
        }

        const reopened = persistAndReloadProjection(res.compaction!);
        const expectedCompactionEntries =
          variant.previousSummary !== undefined ? 2 : 1;
        expect(
          reopened.entries.filter((e) => e.type === "compaction"),
          variant.name,
        ).toHaveLength(expectedCompactionEntries);
        const projectedJson = JSON.stringify(reopened.messages);
        expect(projectedJson, variant.name).toContain(turnConstraint);
        if (variant.previousSummary !== undefined) {
          expect(projectedJson, variant.name).toContain(prevConstraint);
        }
      }
    },
  );

  // Oversized empty-history single-turn split (~76 tool call/result pairs)
  // parameterized across 3 tool-result text-block layouts:
  // - Layout A [950]: direct level-1 clip shrinks each toolResult to fit in 1 request.
  // - Layout B [320, 320, 310]: every block <= 400 chars, so direct level-1
  //   prefix trimming MUST drop older assistant/toolResult messages while
  //   preserving turnPrefixMessages[0] (the initiating user message) in 1 request.
  // - Layout C [480, 470] with 60 KiB HTTP 413 wire limit: Attempt 0 returns 413,
  //   Attempt 1 retry clips to aggressiveTarget while preserving the initiating
  //   user message and succeeds in 2 requests.
  const { resolveLocalGroupBPreparation } = await loadLocalCompaction();
  const { clipCompactionPreparation, estimateCompactionTokens } =
    await loadPiMcp();
  const taskMarker = "TASK-MIGRATE-BILLING-LEDGER-V4";
  const userMessageWithTaskAndLateConstraint = `Task ${taskMarker}: ${"p".repeat(420)} Must keep ${turnConstraint} across recovery.`;
  expect(userMessageWithTaskAndLateConstraint.indexOf(taskMarker)).toBeLessThan(
    32,
  );
  expect(
    userMessageWithTaskAndLateConstraint.indexOf(turnConstraint),
  ).toBeGreaterThan(400);

  const buildMultiBlockSplitMessages = (
    blockLengths: readonly number[],
    pairCount: number,
  ): TestMessage[] => [
    {
      role: "user",
      content: [{ type: "text", text: userMessageWithTaskAndLateConstraint }],
      timestamp: 1000,
    },
    ...Array.from({ length: pairCount }, (_, idx) => [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: `call_ov_${idx}`,
            name: "read",
            arguments: { path: `src/file-${String(idx).padStart(2, "0")}.ts` },
          },
        ],
        stopReason: "toolUse",
        timestamp: 1010 + idx * 2,
      },
      {
        role: "toolResult",
        toolCallId: `call_ov_${idx}`,
        toolName: "read",
        isError: false,
        content: blockLengths.map((len, blockIdx) => {
          const prefix = `r${String(idx).padStart(2, "0")}b${blockIdx} `;
          return {
            type: "text",
            text: `${prefix}${"r".repeat(Math.max(1, len - prefix.length))}`,
          };
        }),
        timestamp: 1011 + idx * 2,
      },
    ]).flat(),
  ];

  // Focused unit check on clipCompactionPreparation({ preserveUsers }):
  // preserves turnPrefixMessages[0] while trimming older assistant/toolResult
  // messages within targetTokens, still returns null if [leadingUser] alone
  // exceeds targetTokens, and leaves default behavior (option omitted) intact.
  const unitSplitPrep = makeSplitPreparation({
    isSplitTurn: true,
    messagesToSummarize: [],
    turnPrefixMessages: buildMultiBlockSplitMessages([320, 320, 310], 76),
    tokensBefore: 22100,
  });
  const preservedClip = clipCompactionPreparation(
    unitSplitPrep,
    1,
    10_000,
    undefined,
    { preserveUsers: true },
  );
  expect(preservedClip).not.toBeNull();
  expect(preservedClip!.turnPrefixMessages[0]?.role).toBe("user");
  expect(JSON.stringify(preservedClip!.turnPrefixMessages[0])).toContain(
    taskMarker,
  );
  expect(JSON.stringify(preservedClip!.turnPrefixMessages[0])).toContain(
    turnConstraint,
  );
  expect(preservedClip!.turnPrefixMessages.length).toBeLessThan(
    unitSplitPrep.turnPrefixMessages.length,
  );
  expect(
    estimateCompactionTokens(preservedClip!).maxRequestTokens,
  ).toBeLessThanOrEqual(10_000);

  // When even [leadingUser] alone exceeds targetTokens, return null.
  expect(
    clipCompactionPreparation(unitSplitPrep, 1, 200, undefined, {
      preserveUsers: true,
    }),
  ).toBeNull();

  // Default behavior (preserveUsers omitted) remains unchanged and
  // trims from the front without pinning turnPrefixMessages[0].
  const defaultClip = clipCompactionPreparation(unitSplitPrep, 1, 10_000);
  expect(defaultClip).not.toBeNull();
  expect(defaultClip!.turnPrefixMessages[0]?.role).not.toBe("user");

  const oversizedLayouts = [
    {
      name: "layout-a-950",
      blockLengths: [950],
      maxWireBytes: undefined as number | undefined,
      expectedRequests: 1,
      expectMessageDropInResolve: false,
    },
    {
      name: "layout-b-320-320-310",
      blockLengths: [320, 320, 310],
      maxWireBytes: undefined as number | undefined,
      expectedRequests: 1,
      expectMessageDropInResolve: true,
    },
    {
      name: "layout-c-480-470-413-retry",
      blockLengths: [480, 470],
      maxWireBytes: 61_440,
      expectedRequests: 2,
      expectMessageDropInResolve: true,
    },
  ] as const;

  let activeMaxWireBytes: number | undefined;
  const oversizedBodies: string[] = [];
  await withLocalWireModel(
    "linger-local-compact-oversized-single-turn-",
    ({ rawBody, res }) => {
      oversizedBodies.push(rawBody);
      if (
        activeMaxWireBytes !== undefined &&
        Buffer.byteLength(rawBody, "utf8") > activeMaxWireBytes
      ) {
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: "request_too_large",
              message: "Single-turn prefix exceeds 60 KiB request limit",
            },
          }),
        );
        return;
      }
      const echoedTask = rawBody.includes(taskMarker)
        ? `Continue ${taskMarker}.`
        : "MISSING-TASK-MARKER";
      const echoedTurnConstraint = rawBody.includes(turnConstraint)
        ? `- ${turnConstraint}`
        : "- MISSING-TURN-CONSTRAINT";
      writeSseCompletion(res, {
        id: `chatcmpl_ov_st_${oversizedBodies.length}`,
        content: [
          "## Original Request",
          echoedTask,
          "",
          "## Context Needed to Continue",
          echoedTurnConstraint,
        ].join("\n"),
        usage: {
          prompt_tokens: 9800,
          completion_tokens: 90,
          total_tokens: 9890,
        },
      });
    },
    async ({ modelRegistry, wireModel, tmpRoot }) => {
      for (const layout of oversizedLayouts) {
        const layoutMessages = buildMultiBlockSplitMessages(
          layout.blockLengths,
          76,
        );
        activeMaxWireBytes = layout.maxWireBytes;
        for (const reason of ["threshold", "overflow"] as const) {
          for (const variant of [
            { name: "no-prior-history", previousSummary: undefined },
            {
              name: "with-long-previous-summary",
              previousSummary: longPreviousSummary,
            },
          ] as const) {
            const label = `oversized:${layout.name}:${reason}:${variant.name}`;
            oversizedBodies.length = 0;
            const { keptEntryId, persistAndReloadProjection } =
              await createDiskSessionFixture(
                tmpRoot,
                `sessions-ov-${layout.name}-${reason}-${variant.name}`,
                layoutMessages,
                "Kept tail entry after oversized single-turn split.",
                variant.previousSummary,
              );
            const oversizedPrep = makeSplitPreparation({
              firstKeptEntryId: keptEntryId,
              isSplitTurn: true,
              messagesToSummarize: [],
              turnPrefixMessages: layoutMessages,
              ...(variant.previousSummary !== undefined
                ? { previousSummary: variant.previousSummary }
                : {}),
              tokensBefore: 22100,
            });

            // Confirm Tier-2 soft-clip fails admission while level-1 selection
            // yields an executable preparation that preserves the initiating user.
            expect(
              evaluateCompactionAdmission(oversizedPrep, 24576).executable,
              label,
            ).toBe(false);
            const resolvedPrep = resolveLocalGroupBPreparation(
              {
                preparation: oversizedPrep,
                effectivePreparation: oversizedPrep,
                contextWindow: 24576,
              },
              { evaluateCompactionAdmission, clipCompactionPreparation },
            );
            expect(
              evaluateCompactionAdmission(resolvedPrep, 24576).executable,
              label,
            ).toBe(true);
            expect(resolvedPrep.turnPrefixMessages[0]?.role, label).toBe(
              "user",
            );
            if (layout.expectMessageDropInResolve) {
              expect(
                resolvedPrep.turnPrefixMessages.length,
                label,
              ).toBeLessThan(oversizedPrep.turnPrefixMessages.length);
            }

            const harness = createMockPi(["read"]);
            let nowMs = 17_000_000;
            registerCompactionGuard(harness.pi, {
              retryDelayMs: 0,
              nowFn: () => nowMs,
            });
            const ctx = {
              model: wireModel,
              thinkingLevel: "high",
              getSystemPrompt: () => "System prompt.",
              modelRegistry,
              ui: { setStatus: () => undefined },
              abort: () => undefined,
            };
            // Even when KV is warm, tokensBefore = 22100 leaves insufficient
            // headroom for Group C, routing cleanly into Group B.
            await warmForegroundTurn(harness, ctx, []);
            nowMs += 1_000;

            const res = (await harness.emit(
              "session_before_compact",
              {
                reason,
                preparation: oversizedPrep,
                branchEntries: makeBranchEntries({ tailRole: "assistant" }),
              },
              ctx,
            )) as BeforeCompactReturn;

            expect(oversizedBodies, label).toHaveLength(
              layout.expectedRequests,
            );
            if (layout.maxWireBytes !== undefined) {
              const attempt0Bytes = Buffer.byteLength(
                oversizedBodies[0]!,
                "utf8",
              );
              const attempt1Bytes = Buffer.byteLength(
                oversizedBodies[1]!,
                "utf8",
              );
              expect(attempt0Bytes, label).toBeGreaterThan(layout.maxWireBytes);
              expect(attempt1Bytes, label).toBeLessThanOrEqual(
                layout.maxWireBytes,
              );
              expect(attempt1Bytes, label).toBeLessThan(attempt0Bytes);
            }
            const winningBody = oversizedBodies[oversizedBodies.length - 1]!;
            expect(winningBody, label).toContain(taskMarker);
            expect(winningBody, label).toContain(turnConstraint);
            expect(res.cancel, label).toBeUndefined();
            expect(res.compaction, label).toBeDefined();
            expect(res.compaction?.summary, label).not.toContain(
              "Emergency Local Context Summary",
            );
            expect(res.compaction?.summary, label).toContain(taskMarker);
            expect(res.compaction?.summary, label).toContain(turnConstraint);
            if (variant.previousSummary !== undefined) {
              expect(res.compaction?.summary, label).toContain(prevConstraint);
            }

            const reopened = persistAndReloadProjection(res.compaction!);
            const expectedCompactionEntries =
              variant.previousSummary !== undefined ? 2 : 1;
            expect(
              reopened.entries.filter((e) => e.type === "compaction"),
              label,
            ).toHaveLength(expectedCompactionEntries);
            const projectedJson = JSON.stringify(reopened.messages);
            expect(projectedJson, label).toContain(taskMarker);
            expect(projectedJson, label).toContain(turnConstraint);
            if (variant.previousSummary !== undefined) {
              expect(projectedJson, label).toContain(prevConstraint);
            }
          }
        }
      }
    },
  );
});

it("preserves history and the active turn across local clipping, retries and reload", async () => {
  const {
    consolidateLocalCompactionPreparation,
    resolveLocalGroupBPreparation,
  } = await loadLocalCompaction();
  const {
    clipCompactionPreparation,
    evaluateCompactionAdmission,
    registerCompactionGuard,
  } = await loadPiMcp();

  const priorConstraint = "PRIOR-TURN-NO-PROD-MUTATIONS";
  const prevConstraint = "PREV-SUMMARY-CONSTRAINT-NO-PROD-MIGRATION";
  const taskMarker = "TASK-MIGRATE-BILLING-LEDGER-V4";
  const turnConstraint = "CURRENT-TURN-CONSTRAINT-AFTER-400";

  const longPreviousSummary = [
    "## Goal",
    `Preserve ${prevConstraint} during staging rollout.`,
    "",
    "## Progress",
    "Detailed earlier staging migration history and verified check results. ".repeat(
      30,
    ),
  ].join("\n");
  expect(longPreviousSummary.length).toBeGreaterThan(1800);

  const initiatingUserText = `Task ${taskMarker}: ${"p".repeat(420)} Must keep ${turnConstraint} across recovery.`;

  const buildToolPairs = (
    blockLengths: readonly number[],
    pairCount: number,
    idPrefix: string,
    startTs: number,
  ): TestMessage[] =>
    Array.from({ length: pairCount }, (_, idx) => [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: `${idPrefix}_${idx}`,
            name: "read",
            arguments: { path: `src/file-${String(idx).padStart(2, "0")}.ts` },
          },
        ],
        stopReason: "toolUse",
        timestamp: startTs + idx * 2,
      },
      {
        role: "toolResult",
        toolCallId: `${idPrefix}_${idx}`,
        toolName: "read",
        isError: false,
        content: blockLengths.map((len, blockIdx) => {
          const prefix = `${idPrefix}${String(idx).padStart(2, "0")}b${blockIdx} `;
          return {
            type: "text",
            text: `${prefix}${"r".repeat(Math.max(1, len - prefix.length))}`,
          };
        }),
        timestamp: startTs + idx * 2 + 1,
      },
    ]).flat();

  let activeMaxWireBytes: number | undefined;
  let activeFailMode: "http_413" | "length_exhausted" = "http_413";
  const recordedBodies: string[] = [];

  await withLocalWireModel(
    "linger-local-compact-2part-and-tier2-",
    ({ rawBody, res }) => {
      recordedBodies.push(rawBody);
      if (
        activeMaxWireBytes !== undefined &&
        Buffer.byteLength(rawBody, "utf8") > activeMaxWireBytes
      ) {
        if (activeFailMode === "length_exhausted") {
          writeSseCompletion(res, {
            id: `chatcmpl_2part_len_${recordedBodies.length}`,
            content: "## Goal\nTruncated at 2048 token limit...",
            finishReason: "length",
            usage: {
              prompt_tokens: 12000,
              completion_tokens: 2048,
              total_tokens: 14048,
            },
          });
          return;
        }
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: "request_too_large",
              message: "Compaction request exceeds local byte limit",
            },
          }),
        );
        return;
      }

      const lines = ["## Goal"];
      if (rawBody.includes(taskMarker)) {
        lines.push(`Continue ${taskMarker}.`);
      } else {
        lines.push("Continue staging rollout.");
      }
      lines.push("", "## Constraints & Preferences");
      if (rawBody.includes(prevConstraint)) {
        lines.push(`- ${prevConstraint}`);
      }
      if (rawBody.includes(priorConstraint)) {
        lines.push(`- ${priorConstraint}`);
      }
      if (rawBody.includes(turnConstraint)) {
        lines.push(`- ${turnConstraint}`);
      }
      if (lines[lines.length - 1] === "## Constraints & Preferences") {
        lines.push("- MISSING-ALL-CONSTRAINTS");
      }

      writeSseCompletion(res, {
        id: `chatcmpl_2part_${recordedBodies.length}`,
        content: lines.join("\n"),
        usage: {
          prompt_tokens: 6500,
          completion_tokens: 90,
          total_tokens: 6590,
        },
      });
    },
    async ({ modelRegistry, wireModel, tmpRoot }) => {
      const priorTurnShort: TestMessage[] = [
        {
          role: "user",
          content: [{ type: "text", text: `Rule: ${priorConstraint}.` }],
          timestamp: 800,
        },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Acknowledged prior staging constraint." },
          ],
          stopReason: "stop",
          timestamp: 850,
        },
      ];
      const priorTurnMedium: TestMessage[] = [
        {
          role: "user",
          content: [{ type: "text", text: `Rule: ${priorConstraint}.` }],
          timestamp: 700,
        },
        {
          role: "assistant",
          content: [
            { type: "text", text: `Prior summary notes ${"h".repeat(1100)}` },
          ],
          stopReason: "stop",
          timestamp: 710,
        },
        {
          role: "user",
          content: [{ type: "text", text: `Prior detail ${"u".repeat(1100)}` }],
          timestamp: 720,
        },
        {
          role: "assistant",
          content: [{ type: "text", text: `Prior reply ${"a".repeat(1100)}` }],
          stopReason: "stop",
          timestamp: 730,
        },
      ];
      const longHistory = [
        ...priorTurnShort,
        ...buildToolPairs([320, 320, 310], 70, "hist", 860),
      ];
      const retryHistory = [
        ...priorTurnMedium,
        ...buildToolPairs([320, 320, 310], 42, "retry", 740),
      ];
      const direct = {
        history: priorTurnShort,
        previousSummary: longPreviousSummary,
        blocks: [320, 320, 310],
        pairs: 76,
        split: false,
        start: { role: "user" },
        wireLimit: undefined,
      };
      const retry = {
        ...direct,
        wireLimit: 47_000,
        history: priorTurnMedium,
        blocks: [950],
        pairs: 84,
      };

      // Keep a single request when history fits. Exercise the original split
      // when the fixed history alone exceeds the initial or retry budget.
      for (const scenario of [
        { ...direct, name: "direct", previousSummary: undefined },
        { ...direct, name: "direct-with-summary" },
        { ...direct, name: "direct-split", history: longHistory, split: true },
        // Adding even the last tool result would exceed the merged budget.
        // A prior user cannot represent this custom turn.
        {
          ...direct,
          name: "custom-turn",
          start: {
            role: "custom",
            customType: "linger.incomplete_response_retry",
            display: false,
          },
          history: [
            ...priorTurnShort,
            ...buildToolPairs([320, 320, 310], 60, "hist", 860),
            ...buildToolPairs([1050], 3, "extra", 980),
          ],
          previousSummary: undefined,
          pairs: 2,
          split: true,
        },
        { ...retry, name: "retry" },
        // The first clipped request is already below the usual retry target.
        {
          ...retry,
          name: "retry-small",
          history: priorTurnShort,
          previousSummary: undefined,
          blocks: [1050],
          pairs: 74,
          wireLimit: 36 * 1024,
        },
        { ...retry, name: "retry-split", history: retryHistory, split: true },
      ]) {
        const {
          history,
          previousSummary,
          blocks,
          pairs,
          split,
          start,
          wireLimit,
        } = scenario;
        const retrying = wireLimit !== undefined;
        const turn: TestMessage[] = [
          {
            ...start,
            content: [{ type: "text", text: initiatingUserText }],
            timestamp: 1000,
          },
          ...buildToolPairs(blocks, pairs, "turn", 1010),
        ];
        activeMaxWireBytes = wireLimit;
        const failModes = retrying
          ? (["http_413", "length_exhausted"] as const)
          : (["http_413"] as const);
        for (const failMode of failModes) {
          activeFailMode = failMode;
          for (const reason of ["threshold", "overflow"] as const) {
            const label = `${scenario.name}-${reason}-${failMode}`;
            recordedBodies.length = 0;
            const { keptEntryId, persistAndReloadProjection } =
              await createDiskSessionFixture(
                tmpRoot,
                label,
                [...history, ...turn],
                "Kept tail after split turn.",
                previousSummary,
              );
            const preparation = makeSplitPreparation({
              firstKeptEntryId: keptEntryId,
              isSplitTurn: true,
              messagesToSummarize: history,
              turnPrefixMessages: turn,
              ...(previousSummary ? { previousSummary } : {}),
              tokensBefore: 22100,
            });
            const effectivePreparation =
              consolidateLocalCompactionPreparation(preparation);
            for (const input of [preparation, effectivePreparation]) {
              expect(
                evaluateCompactionAdmission(input, 24576).executable,
                label,
              ).toBe(false);
            }

            const resolved = resolveLocalGroupBPreparation(
              { preparation, effectivePreparation, contextWindow: 24576 },
              { evaluateCompactionAdmission, clipCompactionPreparation },
            );
            expect(resolved.isSplitTurn, label).toBe(split && !retrying);
            if (resolved.isSplitTurn) {
              expect(resolved.turnPrefixMessages[0], label).toEqual(turn[0]);
              if (start.role === "custom") {
                expect(resolved.turnPrefixMessages, label).toEqual(turn);
              } else {
                expect(resolved.turnPrefixMessages.length, label).toBeLessThan(
                  turn.length,
                );
              }
            } else {
              expect(
                resolved.messagesToSummarize.slice(0, history.length),
                label,
              ).toEqual(history);
              expect(
                resolved.messagesToSummarize[history.length]?.role,
                label,
              ).toBe("user");
              if (retrying && !split) {
                expect(resolved.messagesToSummarize, label).toHaveLength(
                  history.length + turn.length,
                );
              } else {
                expect(resolved.messagesToSummarize.length, label).toBeLessThan(
                  history.length + turn.length,
                );
              }
            }
            const harness = createMockPi(["read"]);
            registerCompactionGuard(harness.pi, { retryDelayMs: 0 });
            const ctx = {
              model: wireModel,
              thinkingLevel: "high",
              getSystemPrompt: () => "System prompt.",
              modelRegistry,
              ui: { setStatus: () => undefined },
              abort: () => undefined,
            };
            await warmForegroundTurn(harness, ctx, []);
            const res = (await harness.emit(
              "session_before_compact",
              {
                reason,
                preparation,
                branchEntries: makeBranchEntries({ tailRole: "assistant" }),
              },
              ctx,
            )) as BeforeCompactReturn;
            if (activeMaxWireBytes !== undefined) {
              expect(
                Buffer.byteLength(recordedBodies[0]!),
                label,
              ).toBeGreaterThan(activeMaxWireBytes);
              for (const body of recordedBodies.slice(1)) {
                expect(Buffer.byteLength(body), label).toBeLessThanOrEqual(
                  activeMaxWireBytes,
                );
              }
            }
            const successful = recordedBodies.slice(retrying ? 1 : 0);
            expect(successful, label).toHaveLength(split ? 2 : 1);
            if (retrying) {
              const omitted = `${blocks[0]! - 400} chars omitted for compaction`;
              expect(recordedBodies[0], label).toContain(omitted);
              expect(successful.at(-1), label).toContain(omitted);
            }
            expect(successful[0], label).toContain(priorConstraint);
            expect(successful.at(-1), label).toContain(taskMarker);
            expect(successful.at(-1), label).toContain(turnConstraint);
            expect(res.cancel, label).toBeUndefined();
            expect(res.compaction, label).toBeDefined();
            expect(res.compaction?.summary, label).not.toContain(
              "Emergency Local Context Summary",
            );
            const reopened = persistAndReloadProjection(res.compaction!);
            const projectedJson = JSON.stringify(reopened.messages);
            expect(projectedJson, label).toContain(priorConstraint);
            expect(projectedJson, label).toContain(taskMarker);
            expect(projectedJson, label).toContain(turnConstraint);
            if (previousSummary) {
              expect(successful[0], label).toContain(prevConstraint);
              expect(projectedJson, label).toContain(prevConstraint);
            }
          }
        }
      }

      // With more user text than the entire budget, keep the opening rule and
      // newest requests instead of forcing a lossy emergency checkpoint.
      const requests = Array.from({ length: 60 }, (_, index) => ({
        role: "user",
        content: `Request ${index}: ${"x".repeat(1150)}`,
      }));
      const crowded = makeSplitPreparation({
        isSplitTurn: false,
        messagesToSummarize: requests,
        turnPrefixMessages: [],
      });
      const retained = resolveLocalGroupBPreparation(
        {
          preparation: crowded,
          effectivePreparation: crowded,
          contextWindow: 24576,
        },
        { evaluateCompactionAdmission, clipCompactionPreparation },
      );
      expect(evaluateCompactionAdmission(crowded, 24576).executable).toBe(
        false,
      );
      expect(evaluateCompactionAdmission(retained, 24576).executable).toBe(
        true,
      );
      expect(retained.messagesToSummarize[0]).toEqual(requests[0]);
      expect(retained.messagesToSummarize.at(-1)).toEqual(requests.at(-1));

      // A non-split history can contain multiple requests before a long tool run.
      activeMaxWireBytes = undefined;
      for (const layout of [
        {
          name: "lossless-920",
          blockLengths: [920] as const,
          expectDrop: false,
        },
        {
          name: "multiblock-320-320-310",
          blockLengths: [320, 320, 310] as const,
          expectDrop: true,
        },
      ]) {
        const nonSplitMessages: TestMessage[] = [
          ...priorTurnShort,
          {
            role: "user",
            content: [
              {
                type: "text",
                text: initiatingUserText,
              },
            ],
            timestamp: 900,
          },
          ...buildToolPairs(layout.blockLengths, 76, "ns", 1010),
        ];
        for (const reason of ["threshold", "overflow"] as const) {
          const label = `caseC-nonsplit-tier2:${layout.name}:${reason}`;
          recordedBodies.length = 0;
          const { keptEntryId, persistAndReloadProjection } =
            await createDiskSessionFixture(
              tmpRoot,
              `sessions-caseC-${layout.name}-${reason}`,
              nonSplitMessages,
              "Kept tail entry after non-split Tier-2 clip.",
              longPreviousSummary,
            );
          const prepC = makeSplitPreparation({
            firstKeptEntryId: keptEntryId,
            isSplitTurn: false,
            messagesToSummarize: nonSplitMessages,
            turnPrefixMessages: [],
            previousSummary: longPreviousSummary,
            tokensBefore: 22100,
          });
          const admissionC = evaluateCompactionAdmission(prepC, 24576);
          expect(admissionC.executable, label).toBe(false);
          expect(admissionC.tier, label).toBe(2);

          const resolvedC = resolveLocalGroupBPreparation(
            {
              preparation: prepC,
              effectivePreparation: prepC,
              contextWindow: 24576,
            },
            { evaluateCompactionAdmission, clipCompactionPreparation },
          );
          expect(
            evaluateCompactionAdmission(resolvedC, 24576).executable,
            label,
          ).toBe(true);
          expect(resolvedC.isSplitTurn, label).toBe(false);
          expect(resolvedC.messagesToSummarize[0]?.role, label).toBe("user");
          expect(
            JSON.stringify(resolvedC.messagesToSummarize[0]),
            label,
          ).toContain(priorConstraint);
          if (layout.expectDrop) {
            expect(resolvedC.messagesToSummarize.length, label).toBeLessThan(
              nonSplitMessages.length,
            );
          } else {
            expect(resolvedC.messagesToSummarize, label).toHaveLength(
              nonSplitMessages.length,
            );
          }

          const harness = createMockPi(["read"]);
          registerCompactionGuard(harness.pi, { retryDelayMs: 0 });
          const ctx = {
            model: wireModel,
            thinkingLevel: "high",
            getSystemPrompt: () => "System prompt.",
            modelRegistry,
            ui: { setStatus: () => undefined },
            abort: () => undefined,
          };

          const res = (await harness.emit(
            "session_before_compact",
            { reason, preparation: prepC },
            ctx,
          )) as BeforeCompactReturn;

          expect(recordedBodies, label).toHaveLength(1);
          expect(recordedBodies[0], label).toContain(priorConstraint);
          expect(recordedBodies[0], label).toContain(taskMarker);
          expect(recordedBodies[0], label).toContain(turnConstraint);
          expect(recordedBodies[0], label).toContain(prevConstraint);
          expect(res.cancel, label).toBeUndefined();
          expect(res.compaction, label).toBeDefined();
          expect(res.compaction?.summary, label).not.toContain(
            "Emergency Local Context Summary",
          );

          const reopened = persistAndReloadProjection(res.compaction!);
          expect(
            reopened.entries.filter((e) => e.type === "compaction"),
            label,
          ).toHaveLength(2);
          const projectedJson = JSON.stringify(reopened.messages);
          expect(projectedJson, label).toContain(priorConstraint);
          expect(projectedJson, label).toContain(taskMarker);
          expect(projectedJson, label).toContain(turnConstraint);
          expect(projectedJson, label).toContain(prevConstraint);
        }
      }
    },
  );
});
