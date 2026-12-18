// Local Pi compaction hardening helpers: managed local-model detection,
// split-turn consolidation, output/thinking payload overrides, Group B
// preparation selection, shared Markdown/text/file-op helpers, and
// context-blocked Group D emergency fallback (staged alongside
// extensions/pi-mcp.mjs).

import {
  isLocalManagedModel,
  isPlainRecord,
  nonNegativeSafeInt,
  positiveInt,
  safeSlicePrefix,
  safeSliceSuffix,
  serializeCompactionFileOps,
} from "./pi-ui-obs-meta.mjs";

export const LOCAL_COMPACTION_MAX_TOKENS = 2048;
export const MIN_LOCAL_COMPACTION_SUMMARY_CHARS = 40;
export const PREFIX_COMPACTION_PLACEHOLDER = "None";

const PREFIX_COMPACTION_PLACEHOLDER_LOWER =
  PREFIX_COMPACTION_PLACEHOLDER.toLowerCase();

const LOCAL_THINKING_LEVEL_ORDER = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const EMERGENCY_MAX_PREVIOUS_SUMMARY_CHARS = 1600;
const EMERGENCY_MAX_USER_MESSAGES = 4;
const EMERGENCY_MAX_USER_ITEM_CHARS = 400;
const EMERGENCY_MAX_ASSISTANT_MESSAGES = 2;
const EMERGENCY_MAX_ASSISTANT_ITEM_CHARS = 400;
const EMERGENCY_MAX_TOOL_NAMES = 24;

/**
 * Reports whether `model` uses the managed local Pi compaction path. Cloud
 * BYOK models routed through loopback proxies remain on the standard path.
 */
export function isLocalCompactionModel(model) {
  return isLocalManagedModel(model);
}

/**
 * Collapses a 2-pass split-turn compaction preparation into a single
 * summarization pass without mutating the caller's preparation object. Leaves
 * single-turn splits (`messagesToSummarize.length === 0`) untouched because Pi
 * already executes them as a single turn-prefix pass.
 */
export function consolidateLocalCompactionPreparation(preparation) {
  if (
    !isPlainRecord(preparation) ||
    !preparation.isSplitTurn ||
    !Array.isArray(preparation.messagesToSummarize) ||
    preparation.messagesToSummarize.length === 0 ||
    !Array.isArray(preparation.turnPrefixMessages) ||
    preparation.turnPrefixMessages.length === 0
  ) {
    return preparation;
  }
  return {
    ...preparation,
    messagesToSummarize: [
      ...preparation.messagesToSummarize,
      ...preparation.turnPrefixMessages,
    ],
    turnPrefixMessages: [],
    isSplitTurn: false,
  };
}

/**
 * Resolves the thinking level for local compaction: disables thinking unless
 * the model profile explicitly forbids `"off"` (`thinkingLevelMap.off === null`),
 * in which case it steps down to the lowest enabled non-null level.
 */
export function resolveLocalCompactionThinkingLevel(model) {
  if (model?.thinkingLevelMap?.off === null) {
    for (const level of LOCAL_THINKING_LEVEL_ORDER) {
      const mapped = model.thinkingLevelMap[level];
      if (typeof mapped === "string" && mapped.trim() !== "") {
        return level;
      }
    }
    return "low";
  }
  return "off";
}

/**
 * Resolves the bounded output-token ceiling for local compaction requests.
 */
export function resolveLocalCompactionMaxTokens(model) {
  const modelMax = positiveInt(model?.maxTokens);
  return modelMax !== undefined
    ? Math.min(LOCAL_COMPACTION_MAX_TOKENS, modelMax)
    : LOCAL_COMPACTION_MAX_TOKENS;
}

/**
 * Applies local compaction request overrides (removing reasoning_budget,
 * capping or restoring exact output tokens, disabling thinking where explicitly
 * supported, and optionally preserving an exact OpenAI `tools[]` array for KV
 * prefix reuse) without mutating `payload`.
 */
export function applyLocalCompactionPayloadOverrides(
  payload,
  model,
  {
    maxTokens,
    disableThinking = false,
    preserveTools,
    restoreExactMaxTokens = false,
  } = {},
) {
  if (!isPlainRecord(payload)) {
    return payload;
  }
  let clone;
  const ensureClone = () => {
    if (!clone) {
      clone = { ...payload };
    }
    return clone;
  };

  if ("reasoning_budget" in payload) {
    delete ensureClone().reasoning_budget;
  }

  const effectiveMaxTokens = positiveInt(maxTokens);
  if (effectiveMaxTokens !== undefined) {
    if ("max_output_tokens" in payload) {
      const next = restoreExactMaxTokens
        ? effectiveMaxTokens
        : Math.min(
            positiveInt(payload.max_output_tokens) ?? effectiveMaxTokens,
            effectiveMaxTokens,
          );
      if (payload.max_output_tokens !== next) {
        ensureClone().max_output_tokens = next;
      }
    } else if ("max_completion_tokens" in payload) {
      const next = restoreExactMaxTokens
        ? effectiveMaxTokens
        : Math.min(
            positiveInt(payload.max_completion_tokens) ?? effectiveMaxTokens,
            effectiveMaxTokens,
          );
      if (payload.max_completion_tokens !== next) {
        ensureClone().max_completion_tokens = next;
      }
    } else if ("max_tokens" in payload) {
      const next = restoreExactMaxTokens
        ? effectiveMaxTokens
        : Math.min(
            positiveInt(payload.max_tokens) ?? effectiveMaxTokens,
            effectiveMaxTokens,
          );
      if (payload.max_tokens !== next) {
        ensureClone().max_tokens = next;
      }
    } else if (model?.api === "openai-responses") {
      ensureClone().max_output_tokens = effectiveMaxTokens;
    } else if (model?.compat?.maxTokensField === "max_completion_tokens") {
      ensureClone().max_completion_tokens = effectiveMaxTokens;
    } else {
      ensureClone().max_tokens = effectiveMaxTokens;
    }
  }

  if (
    disableThinking &&
    model?.reasoning === true &&
    model?.thinkingLevelMap?.off !== null
  ) {
    const thinkingFormat = model?.compat?.thinkingFormat;
    if (thinkingFormat === "qwen-chat-template") {
      const existingKwargs = isPlainRecord(payload.chat_template_kwargs)
        ? payload.chat_template_kwargs
        : {};
      if (existingKwargs.enable_thinking !== false) {
        ensureClone().chat_template_kwargs = {
          ...existingKwargs,
          enable_thinking: false,
        };
      }
    } else if (thinkingFormat === "qwen") {
      if (payload.enable_thinking !== false) {
        ensureClone().enable_thinking = false;
      }
    } else if (
      (!model?.api || model.api === "openai-completions") &&
      (!thinkingFormat || thinkingFormat === "openai") &&
      model?.compat?.supportsReasoningEffort !== false &&
      payload.reasoning_effort === undefined
    ) {
      const offValue =
        typeof model?.thinkingLevelMap?.off === "string"
          ? model.thinkingLevelMap.off.trim()
          : "";
      if (offValue !== "") {
        ensureClone().reasoning_effort = offValue;
      }
    }
  }

  if (Array.isArray(preserveTools) && preserveTools.length > 0) {
    ensureClone().tools = preserveTools;
  }

  return clone ?? payload;
}

/**
 * Strips leading Markdown blockquote, list, and GFM task-box markers from a
 * trimmed line.
 */
export function stripMarkdownBodyMarkers(line) {
  let text = line.trim();
  for (;;) {
    const next = text
      .replace(/^>\s*/, "")
      .replace(/^(?:[-*+]|\d+\.)(?:\s+(?:\[[ xX]\](?:\s+|$))?|$)/, "")
      .trim();
    if (next === text) {
      return text;
    }
    text = next;
  }
}

/**
 * Reports whether `text` matches only the compaction template's explicit
 * placeholder token after stripping optional Markdown emphasis, paired quotes,
 * and punctuation.
 */
export function isTemplatePlaceholderBody(text) {
  let normalized = text.trim();
  for (;;) {
    let next = normalized
      .replace(/^[(*_`]+/, "")
      .replace(/[)*_`]+$/, "")
      .replace(/[.;]+$/, "")
      .trim();
    if (
      next.length >= 2 &&
      ((next.startsWith('"') && next.endsWith('"')) ||
        (next.startsWith("'") && next.endsWith("'")))
    ) {
      next = next.slice(1, -1).trim();
    }
    if (next === normalized) {
      break;
    }
    normalized = next;
  }
  return normalized.toLowerCase() === PREFIX_COMPACTION_PLACEHOLDER_LOWER;
}

function matchFenceOpen(line) {
  const openMatch = line.match(/^(`{3,}|~{3,})(.*)$/);
  if (!openMatch) {
    return null;
  }
  const fenceChar = openMatch[1][0];
  const infoString = openMatch[2];
  // CommonMark backtick fences cannot contain backticks in the info string
  // (which avoids mistaking inline triple-backtick code spans for fences).
  if (fenceChar !== "~" && infoString.includes("`")) {
    return null;
  }
  return {
    fenceChar,
    fenceLen: openMatch[1].length,
    infoString: infoString.trim(),
  };
}

function isFenceClose(line, fenceChar, fenceLen) {
  const closeMatch = line.match(/^(`{3,}|~{3,})\s*$/);
  return Boolean(
    closeMatch &&
    closeMatch[1][0] === fenceChar &&
    closeMatch[1].length >= fenceLen,
  );
}

function unwrapSingleEnclosingMarkdownFence(trimmed) {
  const lines = trimmed.split(/\r?\n/u);
  if (lines.length < 2) {
    return trimmed;
  }
  const open = matchFenceOpen(lines[0].trim());
  if (!open) {
    return trimmed;
  }
  const lang = open.infoString.split(/\s+/u)[0]?.toLowerCase() ?? "";
  if (lang !== "" && lang !== "md" && lang !== "markdown") {
    return trimmed;
  }
  if (
    !isFenceClose(lines[lines.length - 1].trim(), open.fenceChar, open.fenceLen)
  ) {
    return trimmed;
  }
  for (let i = 1; i < lines.length - 1; i += 1) {
    if (isFenceClose(lines[i].trim(), open.fenceChar, open.fenceLen)) {
      return trimmed;
    }
  }
  return lines.slice(1, -1).join("\n");
}

/**
 * Walks non-blank Markdown content lines while tracking CommonMark code fences
 * and skipping outside-fence horizontal rules. Stops early if `visitor` returns
 * `true`.
 */
export function forEachMarkdownContentLine(text, visitor) {
  if (typeof text !== "string" || typeof visitor !== "function") {
    return;
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return;
  }

  let fenceChar = "";
  let fenceLen = 0;

  for (const rawLine of trimmed.split(/\r?\n/u)) {
    const line = rawLine.trim();

    if (fenceChar) {
      if (isFenceClose(line, fenceChar, fenceLen)) {
        fenceChar = "";
        fenceLen = 0;
        continue;
      }
      if (line.length === 0) {
        continue;
      }
      if (
        visitor({
          line,
          inFence: true,
          headingLevel: 0,
          headingBody: "",
        }) === true
      ) {
        return;
      }
      continue;
    }

    const openedFence = matchFenceOpen(line);
    if (openedFence) {
      fenceChar = openedFence.fenceChar;
      fenceLen = openedFence.fenceLen;
      continue;
    }

    if (line.length === 0 || /^(?:[-*_]\s*){3,}$/.test(line)) {
      continue;
    }

    const headingMatch = line.match(/^(#{1,6})(?:\s+(.*?))?\s*$/);
    if (headingMatch) {
      if (
        visitor({
          line,
          inFence: false,
          headingLevel: headingMatch[1].length,
          headingBody: headingMatch[2] ?? "",
        }) === true
      ) {
        return;
      }
      continue;
    }

    if (
      visitor({
        line,
        inFence: false,
        headingLevel: 0,
        headingBody: "",
      }) === true
    ) {
      return;
    }
  }
}

/**
 * Extracts and trims plain text blocks from an assistant model response.
 */
export function extractAssistantText(response) {
  const content = response?.content;
  if (typeof content === "string") {
    return content.trim();
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("")
    .trim();
}

/**
 * Reports whether compaction summary text contains at least one substantive
 * non-heading, non-divider line beyond the template placeholder.
 */
export function hasSubstantiveCompactionText(text) {
  if (typeof text !== "string") {
    return false;
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return false;
  }
  let found = false;
  forEachMarkdownContentLine(
    unwrapSingleEnclosingMarkdownFence(trimmed),
    ({ line, inFence, headingLevel }) => {
      if (!inFence && headingLevel > 0) {
        return false;
      }
      const body = stripMarkdownBodyMarkers(line);
      if (body.length > 0 && !isTemplatePlaceholderBody(body)) {
        found = true;
        return true;
      }
      return false;
    },
  );
  return found;
}

/**
 * Formats read-only and modified file lists into the XML blocks appended to
 * Pi compaction summaries.
 */
export function formatCompactionFileOperations(fileOps) {
  const { readFiles, modifiedFiles } = serializeCompactionFileOps(fileOps);
  const sections = [];
  if (readFiles.length > 0) {
    sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
  }
  if (modifiedFiles.length > 0) {
    sections.push(
      `<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`,
    );
  }
  const suffix = sections.length === 0 ? "" : `\n\n${sections.join("\n\n")}`;
  return { readFiles, modifiedFiles, suffix };
}

function capBoundedText(raw, maxChars, { fromEnd = false } = {}) {
  if (typeof raw !== "string") {
    return "";
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length <= maxChars) {
    return trimmed;
  }
  if (maxChars <= 3) {
    return safeSlicePrefix(trimmed, maxChars);
  }
  if (fromEnd) {
    return `...${safeSliceSuffix(trimmed, maxChars - 3).trimStart()}`;
  }
  return `${safeSlicePrefix(trimmed, maxChars - 3).trimEnd()}...`;
}

function extractMessagePlainText(content) {
  if (typeof content === "string") {
    return content.trim();
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts = [];
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string") {
      const text = block.text.trim();
      if (text) {
        parts.push(text);
      }
    }
  }
  return parts.join("\n");
}

/**
 * Deterministic zero-LLM emergency compaction fallback for local models when
 * context-blocked compaction fails without abort.
 */
export function buildEmergencyLocalCompaction(preparation) {
  if (
    !isPlainRecord(preparation) ||
    typeof preparation.firstKeptEntryId !== "string" ||
    !preparation.firstKeptEntryId
  ) {
    return undefined;
  }
  const toSummarize = Array.isArray(preparation.messagesToSummarize)
    ? preparation.messagesToSummarize
    : [];
  const turnPrefix =
    preparation.isSplitTurn && Array.isArray(preparation.turnPrefixMessages)
      ? preparation.turnPrefixMessages
      : [];
  const allMessages = [...toSummarize, ...turnPrefix];

  const userRequests = [];
  const assistantNotes = [];
  const toolNames = [];
  const seenTools = new Set();
  const recordToolName = (rawName) => {
    if (typeof rawName !== "string") {
      return;
    }
    const name = rawName.trim();
    if (
      !name ||
      seenTools.has(name) ||
      toolNames.length >= EMERGENCY_MAX_TOOL_NAMES
    ) {
      return;
    }
    seenTools.add(name);
    toolNames.push(name);
  };

  for (const msg of allMessages) {
    if (!isPlainRecord(msg)) {
      continue;
    }
    if (msg.role === "user") {
      const text = capBoundedText(
        extractMessagePlainText(msg.content),
        EMERGENCY_MAX_USER_ITEM_CHARS,
      );
      if (text) {
        userRequests.push(text);
      }
    } else if (msg.role === "assistant") {
      const text = capBoundedText(
        extractMessagePlainText(msg.content),
        EMERGENCY_MAX_ASSISTANT_ITEM_CHARS,
      );
      if (text) {
        assistantNotes.push(text);
      }
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block?.type === "toolCall") {
            recordToolName(block.name);
          }
        }
      }
    } else if (msg.role === "toolResult") {
      recordToolName(msg.toolName);
    }
  }

  const previousSummary = capBoundedText(
    preparation.previousSummary,
    EMERGENCY_MAX_PREVIOUS_SUMMARY_CHARS,
    { fromEnd: true },
  );
  const recentUsers = userRequests.slice(-EMERGENCY_MAX_USER_MESSAGES);
  const recentAssistants = assistantNotes.slice(
    -EMERGENCY_MAX_ASSISTANT_MESSAGES,
  );

  const sections = [
    "## Emergency Local Context Summary",
    "Automated deterministic fallback summary generated after local model compaction failed.",
  ];
  if (previousSummary) {
    sections.push("", "### Prior Summary", previousSummary);
  }
  if (recentUsers.length > 0) {
    sections.push(
      "",
      "### Recent User Requests",
      ...recentUsers.map((item) => `- ${item}`),
    );
  }
  if (recentAssistants.length > 0) {
    sections.push(
      "",
      "### Recent Assistant Progress",
      ...recentAssistants.map((item) => `- ${item}`),
    );
  }
  if (toolNames.length > 0) {
    sections.push("", "### Tools Invoked", toolNames.join(", "));
  }

  const { readFiles, modifiedFiles, suffix } = formatCompactionFileOperations(
    preparation.fileOps,
  );
  return {
    summary: `${sections.join("\n")}${suffix}`,
    firstKeptEntryId: preparation.firstKeptEntryId,
    tokensBefore: nonNegativeSafeInt(preparation.tokensBefore) ?? 0,
    details: {
      readFiles,
      modifiedFiles,
    },
  };
}

/**
 * Reports whether a failed guarded compaction on a managed local model should
 * fall back to deterministic zero-LLM emergency compaction rather than
 * cancelling and preserving intact conversation history.
 */
export function shouldUseEmergencyLocalCompaction(result, reason) {
  if (!isPlainRecord(result)) {
    return false;
  }
  if (result.status === "unexecutable") {
    return !(reason === "threshold" && result.failureKind === "too_long");
  }
  return (
    reason === "overflow" &&
    result.status === "failed" &&
    result.failureKind === "length_exhausted"
  );
}

/**
 * Builds a canonical `provider/id` identity string for a model object.
 */
export function modelIdentityKey(model) {
  if (!isPlainRecord(model)) {
    return "";
  }
  const provider =
    typeof model.provider === "string" ? model.provider.trim() : "";
  const id = typeof model.id === "string" ? model.id.trim() : "";
  return provider || id ? `${provider}/${id}` : "";
}

/**
 * Selects the Group B preparation for a managed local model while preserving
 * message history ahead of destructive clipping:
 * 1. Intact Tier-3 single-pass consolidated input is preferred first.
 * 2. Intact Tier-3 original 2-pass split input is preferred over any clipping.
 * 3. Non-dropping Tier-2 soft-clipped input (consolidated, then original split)
 *    is preferred over dropping oldest messages.
 * 4. Non-split Tier-1 (`> contextWindow`) inputs remain unexecutable so they
 *    route directly to emergency compaction.
 * 5. Level-1 aggressive clipping runs when neither intact nor Tier-2
 *    soft-clipped admission fits (covering Tier-2 non-split inputs, oversized
 *    empty-history splits, and 2-part splits); for 2-part splits where
 *    flattened single-pass clipping would drop messages, level-1 clipping
 *    targets the original split preparation (`isSplitTurn: true`) so both prior
 *    history and the split turn's initiating `user` message are preserved.
 */
export function resolveLocalGroupBPreparation(
  { preparation, effectivePreparation, contextWindow, customInstructions },
  { evaluateCompactionAdmission, clipCompactionPreparation },
) {
  const isNonSplit =
    !preparation?.isSplitTurn && effectivePreparation === preparation;
  const consolidatedAdmission = evaluateCompactionAdmission(
    effectivePreparation,
    contextWindow,
    customInstructions,
  );
  if (consolidatedAdmission.executable && consolidatedAdmission.tier === 3) {
    return effectivePreparation;
  }
  const originalAdmission =
    effectivePreparation === preparation
      ? consolidatedAdmission
      : evaluateCompactionAdmission(
          preparation,
          contextWindow,
          customInstructions,
        );
  if (originalAdmission.executable && originalAdmission.tier === 3) {
    return preparation;
  }
  if (consolidatedAdmission.executable) {
    return effectivePreparation;
  }
  if (originalAdmission.executable) {
    return preparation;
  }
  if (isNonSplit && consolidatedAdmission.tier !== 2) {
    return effectivePreparation;
  }
  const clippedSinglePass = clipCompactionPreparation(
    effectivePreparation,
    1,
    consolidatedAdmission.safeLimit,
    customInstructions,
    {
      preserveSplitTurnUser: true,
      preserveHistoryLeadingUser: true,
    },
  );
  const singlePassDroppedMessages =
    !clippedSinglePass ||
    (Array.isArray(effectivePreparation.messagesToSummarize) &&
      clippedSinglePass.messagesToSummarize.length <
        effectivePreparation.messagesToSummarize.length);
  if (
    preparation?.isSplitTurn &&
    effectivePreparation !== preparation &&
    singlePassDroppedMessages
  ) {
    const clippedOriginalSplit = clipCompactionPreparation(
      preparation,
      1,
      originalAdmission.safeLimit,
      customInstructions,
      {
        preserveSplitTurnUser: true,
        preserveHistoryLeadingUser: true,
      },
    );
    if (
      clippedOriginalSplit &&
      evaluateCompactionAdmission(
        clippedOriginalSplit,
        contextWindow,
        customInstructions,
      ).executable
    ) {
      return clippedOriginalSplit;
    }
  }
  if (
    clippedSinglePass &&
    evaluateCompactionAdmission(
      clippedSinglePass,
      contextWindow,
      customInstructions,
    ).executable
  ) {
    return clippedSinglePass;
  }
  return preparation;
}
