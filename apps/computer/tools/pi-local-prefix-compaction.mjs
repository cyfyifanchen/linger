// Hot prefix-preserving (Group C) local Pi compaction helpers: foreground KV
// prefix tracking, transcript eligibility checks, handoff instruction building,
// 6-section substantive summary validation, and Group C execution (staged
// alongside extensions/pi-mcp.mjs).

import {
  formatReplayedSystemPrompt,
  isPlainRecord,
  positiveInt,
} from "./pi-ui-obs-meta.mjs";
import {
  MIN_LOCAL_COMPACTION_SUMMARY_CHARS,
  PREFIX_COMPACTION_PLACEHOLDER,
  extractAssistantText,
  forEachMarkdownContentLine,
  formatCompactionFileOperations,
  isTemplatePlaceholderBody,
  modelIdentityKey,
  stripMarkdownBodyMarkers,
} from "./pi-local-compaction.mjs";

export const LOCAL_COMPACTION_HOT_KV_TTL_MS = 180_000;
export const LOCAL_PREFIX_COMPACTION_PROMPT_OVERHEAD_TOKENS = 400;
export const LOCAL_PREFIX_COMPACTION_SAFETY_MARGIN_TOKENS = 512;

const PREFIX_COMPACTION_SECTIONS = [
  { heading: "Goal" },
  { heading: "Constraints & Preferences" },
  {
    heading: "Progress",
    subsections: ["Done", "In Progress", "Blocked"],
  },
  { heading: "Key Decisions" },
  { heading: "Next Steps" },
  { heading: "Critical Context" },
];

function normalizePrefixHeading(rawHeading) {
  return rawHeading
    .trim()
    .replace(/\s*#+\s*$/, "")
    .replace(/:\s*$/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

const REQUIRED_PREFIX_COMPACTION_SECTIONS = new Map(
  PREFIX_COMPACTION_SECTIONS.map((section) => [
    normalizePrefixHeading(section.heading),
    Array.isArray(section.subsections)
      ? new Set(section.subsections.map(normalizePrefixHeading))
      : null,
  ]),
);

/**
 * Reports whether `branchEntries` contains a `context_edit` appended after the
 * most recent assistant message (which invalidates the live KV prefix).
 */
export function hasPostAssistantContextEdit(branchEntries) {
  if (!Array.isArray(branchEntries) || branchEntries.length === 0) {
    return false;
  }
  for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
    const entry = branchEntries[i];
    if (entry?.type === "context_edit") {
      return true;
    }
    if (entry?.type === "message" && entry.message?.role === "assistant") {
      return false;
    }
  }
  return false;
}

/**
 * Reports whether the projected non-system conversation ends cleanly on an
 * assistant or toolResult turn that `openai-completions` will not drop or
 * follow with a synthetic `role: "user"` image wrapper before our compaction
 * user prompt.
 */
export function hasEligiblePrefixTail(liveMessages, model) {
  if (!Array.isArray(liveMessages) || liveMessages.length === 0) {
    return false;
  }
  const lastLiveMsg = liveMessages[liveMessages.length - 1];
  if (!isPlainRecord(lastLiveMsg)) {
    return false;
  }
  if (lastLiveMsg.role === "assistant") {
    if (
      lastLiveMsg.stopReason === "error" ||
      lastLiveMsg.stopReason === "aborted"
    ) {
      return false;
    }
    if (typeof lastLiveMsg.content === "string") {
      return lastLiveMsg.content.trim().length > 0;
    }
    if (!Array.isArray(lastLiveMsg.content)) {
      return false;
    }
    const keepThinkingAsText = model?.compat?.requiresThinkingAsText === true;
    return lastLiveMsg.content.some((block) => {
      if (!isPlainRecord(block)) {
        return false;
      }
      if (block.type === "toolCall") {
        return true;
      }
      if (block.type === "text" && typeof block.text === "string") {
        return block.text.trim().length > 0;
      }
      if (
        keepThinkingAsText &&
        block.type === "thinking" &&
        typeof block.thinking === "string"
      ) {
        return block.thinking.trim().length > 0;
      }
      return false;
    });
  }
  if (lastLiveMsg.role === "toolResult") {
    const supportsImages =
      Array.isArray(model?.input) && model.input.includes("image");
    if (!supportsImages) {
      return true;
    }
    for (let i = liveMessages.length - 1; i >= 0; i -= 1) {
      const msg = liveMessages[i];
      if (msg?.role !== "toolResult") {
        break;
      }
      if (
        Array.isArray(msg.content) &&
        msg.content.some((block) => block?.type === "image")
      ) {
        return false;
      }
    }
    return true;
  }
  return false;
}

/**
 * Builds the in-context prefix-preserving compaction prompt appended as a final
 * user message when the local model's KV cache is hot.
 */
export function buildPrefixCompactionInstruction(customInstructions) {
  const custom =
    typeof customInstructions === "string" ? customInstructions.trim() : "";
  const sectionLines = PREFIX_COMPACTION_SECTIONS.flatMap((section) => [
    `## ${section.heading}`,
    ...(Array.isArray(section.subsections)
      ? section.subsections.map((sub) => `### ${sub}`)
      : []),
  ]);
  const lines = [
    "[SYSTEM COMPACTION — DO NOT CALL TOOLS]",
    "Pause all work immediately. Do NOT call any tools, do NOT send messages, and do NOT reply to the user.",
    "Write a concise (~500-800 token) plain-text Markdown handoff summary of this conversation so another assistant can continue seamlessly using these exact sections:",
    "",
    ...sectionLines,
    "",
    `Include concise content under every section (write "${PREFIX_COMPACTION_PLACEHOLDER}" if a section does not apply).`,
  ];
  if (custom) {
    lines.push("", `Additional focus:\n${custom}`);
  }
  lines.push(
    "",
    "Preserve exact dates, times, names, confirmation codes, constraints, file paths, and IDs. Output plain Markdown text only. No tool calls.",
  );
  return lines.join("\n");
}

/**
 * Validates that a Group C prefix-compaction summary contains all 6 requested
 * handoff sections (at Markdown heading level 2 or 3, outside fenced code
 * blocks) with nonempty non-heading body text under every section and at least
 * one section containing substantive content beyond the template placeholder.
 */
export function isValidPrefixCompactionSummary(summaryText) {
  if (typeof summaryText !== "string") {
    return false;
  }
  const trimmed = summaryText.trim();
  if (trimmed.length < MIN_LOCAL_COMPACTION_SUMMARY_CHARS) {
    return false;
  }

  const nonEmptySections = new Set();
  let hasSubstantiveContent = false;
  let activeSection = null;
  let sectionLevel = 0;

  forEachMarkdownContentLine(
    trimmed,
    ({ line, inFence, headingLevel, headingBody }) => {
      if (!inFence && headingLevel > 0) {
        const normalized =
          headingBody.length > 0 ? normalizePrefixHeading(headingBody) : "";
        if (
          (headingLevel === 2 || headingLevel === 3) &&
          normalized !== "" &&
          REQUIRED_PREFIX_COMPACTION_SECTIONS.has(normalized)
        ) {
          activeSection = normalized;
          sectionLevel = headingLevel;
          return false;
        }
        if (activeSection !== null) {
          if (
            headingLevel === 3 &&
            normalized !== "" &&
            REQUIRED_PREFIX_COMPACTION_SECTIONS.get(activeSection)?.has(
              normalized,
            )
          ) {
            return false;
          }
          if (headingLevel <= sectionLevel) {
            activeSection = null;
            sectionLevel = 0;
          }
        }
        return false;
      }

      if (activeSection === null) {
        return false;
      }
      const body = stripMarkdownBodyMarkers(line);
      if (inFence) {
        nonEmptySections.add(activeSection);
        if (body.length > 0 && !isTemplatePlaceholderBody(body)) {
          hasSubstantiveContent = true;
        }
        return false;
      }
      if (body.length > 0) {
        nonEmptySections.add(activeSection);
        if (!isTemplatePlaceholderBody(body)) {
          hasSubstantiveContent = true;
        }
      }
      return false;
    },
  );

  return (
    nonEmptySections.size === REQUIRED_PREFIX_COMPACTION_SECTIONS.size &&
    hasSubstantiveContent
  );
}

function resolveActiveToolDefinitions(pi) {
  if (
    typeof pi?.getActiveTools !== "function" ||
    typeof pi?.getAllTools !== "function"
  ) {
    return undefined;
  }
  const activeNames = pi.getActiveTools();
  const allTools = pi.getAllTools();
  if (!Array.isArray(activeNames) || !Array.isArray(allTools)) {
    return undefined;
  }
  const byName = new Map();
  for (const tool of allTools) {
    const def = isPlainRecord(tool?.definition) ? tool.definition : tool;
    if (isPlainRecord(def) && typeof def.name === "string" && def.name) {
      byName.set(def.name, def);
    }
  }
  const resolved = [];
  for (const name of activeNames) {
    const def = byName.get(name);
    if (def) {
      resolved.push(def);
    }
  }
  return resolved.length > 0 ? resolved : undefined;
}

/**
 * Tracks the most recent foreground turn's tools, system prompt, model key,
 * and completion timestamp so hot threshold compactions can reuse the live KV
 * prefix. Does not reset on `agent_end` or `agent_settled` because automatic
 * compaction runs right after turn completion while the KV cache is warm.
 */
export function createLocalCompactionPrefixTracker(
  pi,
  guard,
  { nowFn = Date.now, onReset } = {},
) {
  let tools;
  let systemPrompt;
  let modelKey = "";
  let completedAt = 0;

  const reset = () => {
    tools = undefined;
    systemPrompt = undefined;
    modelKey = "";
    completedAt = 0;
    onReset?.();
  };

  guard.onForegroundRequest((event, ctx) => {
    tools = Array.isArray(event?.payload?.tools)
      ? event.payload.tools
      : undefined;
    const prompt =
      typeof ctx?.getSystemPrompt === "function"
        ? ctx.getSystemPrompt()
        : undefined;
    systemPrompt = typeof prompt === "string" && prompt ? prompt : undefined;
    modelKey = modelIdentityKey(ctx?.model);
  });

  pi.on("message_end", (event, ctx) => {
    if (
      !guard.state.inCompaction &&
      event?.message?.role === "assistant" &&
      (event.message.stopReason === "stop" ||
        event.message.stopReason === "toolUse")
    ) {
      completedAt = nowFn();
      if (!modelKey) {
        modelKey = modelIdentityKey(ctx?.model);
      }
    }
    return undefined;
  });

  pi.on("session_compact", () => {
    reset();
    return undefined;
  });

  pi.on("session_tree", () => {
    reset();
    return undefined;
  });

  pi.on("model_select", () => {
    reset();
    return undefined;
  });

  return {
    reset,
    snapshot: () => ({
      tools,
      systemPrompt,
      modelKey,
      completedAt,
    }),
  };
}

/**
 * Attempts hot prefix-preserving in-context compaction for a managed local
 * model when the foreground KV prefix is warm, intact, and has enough headroom.
 */
export async function tryLocalPrefixCompaction(
  {
    pi,
    event,
    ctx,
    effectivePreparation,
    contextWindow,
    customInstructions,
    localThinkingLevel,
    localMaxTokens,
    prefixSnapshot,
    makeWrappedStreamFn,
    getLastResponse,
    nowFn = Date.now,
  },
  {
    buildSessionProjection,
    convertToLlm,
    estimateUtf8Tokens,
    serializeConversation,
  },
) {
  if (event.signal?.aborted) {
    return { status: "aborted" };
  }
  const currentModelKey = modelIdentityKey(ctx.model);
  const isHotThreshold =
    event.reason === "threshold" &&
    prefixSnapshot.completedAt > 0 &&
    nowFn() - prefixSnapshot.completedAt <= LOCAL_COMPACTION_HOT_KV_TTL_MS &&
    prefixSnapshot.modelKey !== "" &&
    prefixSnapshot.modelKey === currentModelKey &&
    Array.isArray(event.branchEntries) &&
    event.branchEntries.length > 0 &&
    !hasPostAssistantContextEdit(event.branchEntries);

  if (!isHotThreshold) {
    return { status: "skipped" };
  }

  let projectedLlmMessages;
  try {
    projectedLlmMessages = convertToLlm(
      buildSessionProjection(event.branchEntries).messages,
    );
  } catch {
    return { status: "skipped" };
  }

  const ctxSystemPrompt =
    typeof ctx.getSystemPrompt === "function" ? ctx.getSystemPrompt() : "";
  const systemPrompt =
    (typeof ctxSystemPrompt === "string" && ctxSystemPrompt) ||
    prefixSnapshot.systemPrompt ||
    formatReplayedSystemPrompt(projectedLlmMessages);
  // Strip projected role:"system" messages so normalizeContext does not
  // prepend a second system message and break KV prefix reuse.
  const liveMessages = Array.isArray(projectedLlmMessages)
    ? projectedLlmMessages.filter((msg) => msg?.role !== "system")
    : [];
  if (!systemPrompt || !hasEligiblePrefixTail(liveMessages, ctx.model)) {
    return { status: "skipped" };
  }

  const estimatedLiveTokens =
    positiveInt(effectivePreparation.tokensBefore) ??
    estimateUtf8Tokens(systemPrompt) +
      estimateUtf8Tokens(serializeConversation(liveMessages));
  const availableOutputHeadroom =
    contextWindow -
    estimatedLiveTokens -
    LOCAL_PREFIX_COMPACTION_PROMPT_OVERHEAD_TOKENS -
    LOCAL_PREFIX_COMPACTION_SAFETY_MARGIN_TOKENS;
  if (availableOutputHeadroom < localMaxTokens) {
    return { status: "skipped" };
  }

  const activeTools = resolveActiveToolDefinitions(pi);
  const groupCContext = {
    systemPrompt,
    messages: [
      ...liveMessages,
      {
        role: "user",
        content: [
          {
            type: "text",
            text: buildPrefixCompactionInstruction(customInstructions),
          },
        ],
        timestamp: nowFn(),
      },
    ],
    ...(activeTools ? { tools: activeTools } : {}),
  };
  const groupCOptions = {
    signal: event.signal,
    maxTokens: localMaxTokens,
    cacheRetention: "none",
    ...(ctx.model.reasoning &&
    localThinkingLevel &&
    localThinkingLevel !== "off"
      ? { reasoning: localThinkingLevel }
      : {}),
  };
  const groupCStreamFn = makeWrappedStreamFn({
    maxTokens: localMaxTokens,
    disableThinking: localThinkingLevel === "off",
    preserveTools: prefixSnapshot.tools,
    restoreExactMaxTokens: true,
  });

  try {
    const stream = await groupCStreamFn(
      ctx.model,
      groupCContext,
      groupCOptions,
    );
    const response = await stream.result();
    if (event.signal?.aborted || response?.stopReason === "aborted") {
      return { status: "aborted" };
    }
    if (
      response?.stopReason === "stop" &&
      Array.isArray(response.content) &&
      !response.content.some((block) => block?.type === "toolCall")
    ) {
      const summaryText = extractAssistantText(response);
      if (
        isValidPrefixCompactionSummary(summaryText) &&
        effectivePreparation.firstKeptEntryId
      ) {
        const { readFiles, modifiedFiles, suffix } =
          formatCompactionFileOperations(effectivePreparation.fileOps);
        return {
          status: "compacted",
          compaction: {
            summary: `${summaryText}${suffix}`,
            firstKeptEntryId: effectivePreparation.firstKeptEntryId,
            tokensBefore: effectivePreparation.tokensBefore,
            usage: response.usage,
            details: {
              readFiles,
              modifiedFiles,
            },
          },
        };
      }
    }
  } catch {
    if (
      event.signal?.aborted ||
      getLastResponse?.()?.stopReason === "aborted"
    ) {
      return { status: "aborted" };
    }
  }
  return { status: "skipped" };
}
