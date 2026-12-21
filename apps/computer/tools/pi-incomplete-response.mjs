// Incomplete-response guard and bounded max_output_tokens self-healing retry
// module for the managed Pi extension (staged alongside extensions/pi-mcp.mjs).

import {
  isPlainRecord,
  nonNegativeSafeInt,
  positiveInt,
} from "./pi-ui-obs-meta.mjs";

export const INCOMPLETE_RESPONSE_ERROR =
  "Incomplete response returned, reason: max_output_tokens";

export const INCOMPLETE_OVERFLOW_RESPONSE_ERROR = JSON.stringify({
  error: {
    code: "context_length_exceeded",
    message: "Incomplete response returned, reason: context_length_exceeded",
  },
});

export const INCOMPLETE_RESPONSE_RETRY_CUSTOM_TYPE =
  "linger.incomplete_response_retry";

export const INCOMPLETE_RESPONSE_RETRY_STATUS_KEY =
  "linger.incomplete_response_retry";

export const INCOMPLETE_RESPONSE_RETRY_BUDGET_DIALOG =
  "linger.incomplete_response_retry_budget";

export const DEFAULT_INCOMPLETE_RESPONSE_MAX_RETRIES = 2;
export const DEFAULT_INCOMPLETE_RESPONSE_MAX_RUN_RETRIES = 6;

function extractTruncatedToolNames(content) {
  if (!Array.isArray(content)) {
    return [];
  }
  const names = [];
  const seen = new Set();
  for (const block of content) {
    if (block?.type !== "toolCall" || typeof block.name !== "string") {
      continue;
    }
    const trimmed = block.name.trim().slice(0, 64);
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    names.push(trimmed);
    if (names.length >= 5) {
      break;
    }
  }
  return names;
}

export const LARGE_FILE_SPLIT_REMINDER =
  "When creating or editing a large file, split it into smaller files and edit each smaller file instead of writing or rewriting one large file in a single pass.";

export function buildIncompleteResponseRetryPrompt({
  attempt,
  maxRetries,
  hadToolCalls = false,
  toolNames = [],
  maxTokens,
} = {}) {
  const limitNote =
    positiveInt(maxTokens) !== undefined
      ? ` (${positiveInt(maxTokens)} tokens)`
      : "";
  const lines = [
    "<system-reminder>",
    `Your previous response hit the single-response max_output_tokens limit${limitNote} and was truncated and discarded (automatic retry ${attempt} of ${maxRetries}).`,
  ];
  if (hadToolCalls) {
    const namedTools =
      Array.isArray(toolNames) && toolNames.length > 0
        ? ` (${toolNames.join(", ")})`
        : "";
    lines.push(
      `No tool calls from that truncated response${namedTools} were executed.`,
    );
    lines.push(
      `Keep your reasoning brief and concise. ${LARGE_FILE_SPLIT_REMINDER} Also split large tool payloads into smaller incremental calls instead of emitting everything in one response.`,
    );
  } else {
    lines.push(
      "No partial output or tool calls from that truncated response were applied.",
    );
    lines.push(
      `Keep your reasoning brief and concise, and give a shorter focused response. ${LARGE_FILE_SPLIT_REMINDER}`,
    );
  }
  if (
    positiveInt(attempt) !== undefined &&
    positiveInt(maxRetries) !== undefined &&
    attempt >= maxRetries
  ) {
    lines.push(
      "This is the final automatic retry for this step; keep thinking minimal and emit a much smaller tool call or concise answer so it finishes well below the output limit.",
    );
  }
  lines.push("Continue the task from where you left off.");
  lines.push("</system-reminder>");
  return lines.join("\n");
}

function collectTrailingIncompleteRetryEntryIds(contextEntries, priorEntries) {
  if (!Array.isArray(contextEntries) || contextEntries.length === 0) {
    return [];
  }
  const alreadyOmitted = new Set();
  if (Array.isArray(priorEntries)) {
    for (const draft of priorEntries) {
      if (
        draft?.type === "context_edit" &&
        draft.replacement === null &&
        typeof draft.targetId === "string" &&
        draft.targetId
      ) {
        alreadyOmitted.add(draft.targetId);
      }
    }
  }
  const ids = [];
  for (let i = contextEntries.length - 1; i >= 0; i -= 1) {
    const entry = contextEntries[i];
    if (!Array.isArray(entry?.messages) || entry.messages.length === 0) {
      continue;
    }
    const source = entry.sourceEntry;
    if (
      source?.type === "message" &&
      source.message?.role === "assistant" &&
      (source.message.stopReason === "error" ||
        source.message.stopReason === "aborted" ||
        source.message.stopReason === "length")
    ) {
      continue;
    }
    if (
      source?.type === "custom_message" &&
      source.customType === INCOMPLETE_RESPONSE_RETRY_CUSTOM_TYPE &&
      typeof source.id === "string" &&
      source.id
    ) {
      if (!alreadyOmitted.has(source.id)) {
        ids.push(source.id);
      }
      continue;
    }
    break;
  }
  return ids;
}

function isUnrecoveredAssistantMessage(message) {
  return (
    message?.role === "assistant" &&
    (message.stopReason === "error" ||
      message.stopReason === "aborted" ||
      message.stopReason === "length")
  );
}

function stripOrphanedIncompleteRetryMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return null;
  }
  let changed = false;
  const filtered = [];
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (
      message?.role === "custom" &&
      message.customType === INCOMPLETE_RESPONSE_RETRY_CUSTOM_TYPE
    ) {
      let nextSubstantive = null;
      for (let j = i + 1; j < messages.length; j += 1) {
        const candidate = messages[j];
        if (isUnrecoveredAssistantMessage(candidate)) {
          continue;
        }
        if (
          candidate?.role === "custom" &&
          candidate.customType === INCOMPLETE_RESPONSE_RETRY_CUSTOM_TYPE
        ) {
          continue;
        }
        nextSubstantive = candidate;
        break;
      }
      // Keep an active tail retry (no later substantive message) and keep
      // retries followed by a clean assistant turn (preserving KV prefix).
      // Drop orphaned retries followed by another user turn (e.g. aborted
      // before turn_end/agent_before_settle could persist a context_edit).
      if (nextSubstantive !== null && nextSubstantive?.role !== "assistant") {
        changed = true;
        continue;
      }
    }
    filtered.push(message);
  }
  return changed ? filtered : null;
}

async function negotiateDaemonRetryBudget(ctx, request, state) {
  if (!(ctx?.hasUI && typeof ctx?.ui?.input === "function")) {
    return {
      allow: !state.daemonBudgetSupported,
      handled: false,
    };
  }
  try {
    const rawVerdict = await ctx.ui.input(
      INCOMPLETE_RESPONSE_RETRY_BUDGET_DIALOG,
      JSON.stringify(request),
      { signal: ctx?.signal, timeout: 1000 },
    );
    if (state.isAborted() || ctx?.signal?.aborted) {
      return { allow: false, handled: false };
    }
    if (typeof rawVerdict === "string" && rawVerdict.trim()) {
      const parsed = JSON.parse(rawVerdict);
      if (isPlainRecord(parsed) && typeof parsed.allow === "boolean") {
        state.daemonBudgetSupported = true;
        return {
          allow: parsed.allow,
          handled: true,
          runAttempt: positiveInt(parsed.runAttempt),
        };
      }
      if (state.daemonBudgetSupported) {
        return { allow: false, handled: false };
      }
    } else if (state.daemonBudgetSupported) {
      return { allow: false, handled: false };
    }
  } catch {
    if (
      state.isAborted() ||
      ctx?.signal?.aborted ||
      state.daemonBudgetSupported
    ) {
      return { allow: false, handled: false };
    }
    // Older Daemons or standalone hosts cancel/ignore unknown dialogs;
    // fall back cleanly to the local per-prompt budget.
  }
  return { allow: true, handled: false };
}

/**
 * Guards against stopReason="length" output-limit truncations and truncated
 * tool calls: rewrites them to stopReason="error" before Pi's tool-call loop
 * can execute or synthesize tool errors, preserves the raw entry in the
 * session transcript as trace evidence and for usage accounting, and omits it
 * from future model context and compaction via context_edit.
 *
 * For non-overflow max_output_tokens truncations, schedules bounded internal
 * self-healing retries on agent_before_settle with concise feedback guiding
 * the model to shorten thinking or split large writes/tool payloads; true
 * context overflows never enter this retry loop (non-tool-call overflows stay
 * stopReason="length" for Pi's overflow compaction, and tool-call overflows
 * terminate immediately with INCOMPLETE_OVERFLOW_RESPONSE_ERROR for RunLoop
 * session recovery).
 */
export function registerIncompleteResponseGuard(pi, opts = {}, deps = {}) {
  if (typeof pi?.on !== "function") {
    return false;
  }
  const { extractRequestMaxTokens, lengthIndicatesContextOverflow } = deps;
  const maxConsecutiveRetries =
    nonNegativeSafeInt(opts?.maxConsecutiveRetries) ??
    DEFAULT_INCOMPLETE_RESPONSE_MAX_RETRIES;
  const maxRetriesPerRun =
    nonNegativeSafeInt(opts?.maxRetriesPerRun) ??
    DEFAULT_INCOMPLETE_RESPONSE_MAX_RUN_RETRIES;

  const incompleteMessages = new WeakSet();
  let lastRequestMeta = {};
  let assistantStreaming = false;
  let pendingRetry = null;
  let abortedDuringRun = false;
  let consecutiveRetries = 0;
  let runRetries = 0;
  // Latches once the host Daemon confirms support for the operation-wide
  // budget dialog so a later timeout/error fails closed instead of bypassing
  // the cap via the per-prompt fallback counter.
  const budgetState = {
    daemonBudgetSupported: false,
    isAborted: () => abortedDuringRun,
  };

  const resetRunState = () => {
    lastRequestMeta = {};
    assistantStreaming = false;
    pendingRetry = null;
    abortedDuringRun = false;
    consecutiveRetries = 0;
    runRetries = 0;
  };

  pi.on("session_start", () => {
    resetRunState();
    return undefined;
  });

  pi.on("before_agent_start", () => {
    resetRunState();
    return undefined;
  });

  pi.on("agent_start", () => {
    lastRequestMeta = {};
    assistantStreaming = false;
    pendingRetry = null;
    abortedDuringRun = false;
    return undefined;
  });

  pi.on("agent_end", () => {
    lastRequestMeta = {};
    assistantStreaming = false;
    return undefined;
  });

  pi.on("agent_settled", () => {
    resetRunState();
    return undefined;
  });

  pi.on("before_provider_request", (event, ctx) => {
    // Mid-stream background requests such as Pi's CacheWarmer (max_tokens: 1)
    // share onPayload and must not overwrite the active turn's request metadata.
    if (assistantStreaming) {
      return undefined;
    }
    lastRequestMeta = {
      requestMaxTokens: extractRequestMaxTokens(event?.payload),
      modelMaxTokens: positiveInt(ctx?.model?.maxTokens),
      contextWindow: positiveInt(ctx?.model?.contextWindow),
    };
    return undefined;
  });

  pi.on("message_start", (event) => {
    if (event?.message?.role === "assistant") {
      assistantStreaming = true;
    }
    return undefined;
  });

  pi.on("message_end", (event, ctx) => {
    const message = event?.message;
    if (message?.role !== "assistant") {
      return undefined;
    }
    assistantStreaming = false;
    const requestMeta = lastRequestMeta;
    lastRequestMeta = {};
    if (message.stopReason !== "length") {
      pendingRetry = null;
      if (message.stopReason === "aborted") {
        abortedDuringRun = true;
      } else if (message.stopReason !== "error") {
        consecutiveRetries = 0;
      }
      return undefined;
    }
    const lengthContext = {
      requestMaxTokens: requestMeta.requestMaxTokens,
      modelMaxTokens:
        requestMeta.modelMaxTokens ?? positiveInt(ctx?.model?.maxTokens),
      contextWindow:
        requestMeta.contextWindow ?? positiveInt(ctx?.model?.contextWindow),
    };
    const isOverflow = lengthIndicatesContextOverflow(message, lengthContext);
    const hasToolCalls =
      Array.isArray(message.content) &&
      message.content.some((block) => block?.type === "toolCall");
    if (isOverflow && !hasToolCalls) {
      pendingRetry = null;
      return undefined;
    }
    incompleteMessages.add(message);
    if (isOverflow) {
      pendingRetry = null;
    } else {
      pendingRetry = {
        message,
        omitted: false,
        hadToolCalls: hasToolCalls,
        toolNames: hasToolCalls
          ? extractTruncatedToolNames(message.content)
          : [],
        maxTokens:
          lengthContext.requestMaxTokens ?? lengthContext.modelMaxTokens,
      };
    }
    return {
      message: {
        ...message,
        stopReason: "error",
        errorMessage: isOverflow
          ? INCOMPLETE_OVERFLOW_RESPONSE_ERROR
          : INCOMPLETE_RESPONSE_ERROR,
      },
    };
  });

  pi.on("turn_end", (event) => {
    const priorEntries = Array.isArray(event?.entries) ? event.entries : [];
    const additions = [];
    if (incompleteMessages.delete(event?.message) && event?.messageEntryId) {
      if (pendingRetry && pendingRetry.message === event?.message) {
        pendingRetry.omitted = true;
      }
      additions.push({
        type: "context_edit",
        targetId: event.messageEntryId,
        replacement: null,
      });
    } else if (pendingRetry && pendingRetry.message === event?.message) {
      pendingRetry = null;
    }
    // Pi skips agent_before_settle when a run is aborted, so omit any trailing
    // unrecovered retry reminder here on an aborted turn_end.
    if (
      event?.outcome === "aborted" ||
      event?.message?.stopReason === "aborted"
    ) {
      abortedDuringRun = true;
      pendingRetry = null;
      const staleRetryIds = collectTrailingIncompleteRetryEntryIds(
        event?.context?.contextEntries,
        [...priorEntries, ...additions],
      );
      for (const targetId of staleRetryIds) {
        additions.push({
          type: "context_edit",
          targetId,
          replacement: null,
        });
      }
    }
    if (additions.length === 0) {
      return undefined;
    }
    return {
      entries: [...priorEntries, ...additions],
    };
  });

  pi.on("context", (event) => {
    const filtered = stripOrphanedIncompleteRetryMessages(event?.messages);
    if (!filtered) {
      return undefined;
    }
    return { messages: filtered };
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    const retry = pendingRetry;
    pendingRetry = null;
    const priorEntries = Array.isArray(event?.entries) ? event.entries : [];
    const cleanupEdits = collectTrailingIncompleteRetryEntryIds(
      event?.context?.contextEntries,
      priorEntries,
    ).map((targetId) => ({
      type: "context_edit",
      targetId,
      replacement: null,
    }));
    const cleanupOnly = () =>
      cleanupEdits.length === 0
        ? undefined
        : { entries: [...priorEntries, ...cleanupEdits] };
    const canRetry =
      retry !== null &&
      retry.omitted === true &&
      event?.outcome === "error" &&
      !abortedDuringRun &&
      !ctx?.signal?.aborted &&
      maxConsecutiveRetries > 0 &&
      maxRetriesPerRun > 0 &&
      consecutiveRetries < maxConsecutiveRetries &&
      runRetries < maxRetriesPerRun;
    if (!canRetry) {
      return cleanupOnly();
    }
    const budget = await negotiateDaemonRetryBudget(
      ctx,
      {
        attempt: consecutiveRetries + 1,
        maxRetries: maxConsecutiveRetries,
        maxRunRetries: maxRetriesPerRun,
        hadToolCalls: retry.hadToolCalls,
      },
      budgetState,
    );
    if (!budget.allow) {
      return cleanupOnly();
    }
    consecutiveRetries += 1;
    runRetries = Math.max(runRetries + 1, budget.runAttempt ?? runRetries + 1);
    if (!budget.handled) {
      ctx?.ui?.setStatus?.(
        INCOMPLETE_RESPONSE_RETRY_STATUS_KEY,
        JSON.stringify({
          attempt: consecutiveRetries,
          maxRetries: maxConsecutiveRetries,
          runAttempt: runRetries,
          maxRunRetries: maxRetriesPerRun,
          hadToolCalls: retry.hadToolCalls,
        }),
      );
    }
    const feedback = buildIncompleteResponseRetryPrompt({
      attempt: consecutiveRetries,
      maxRetries: maxConsecutiveRetries,
      hadToolCalls: retry.hadToolCalls,
      toolNames: retry.toolNames,
      maxTokens: retry.maxTokens,
    });
    return {
      entries: [
        ...priorEntries,
        ...cleanupEdits,
        {
          type: "custom_message",
          customType: INCOMPLETE_RESPONSE_RETRY_CUSTOM_TYPE,
          content: feedback,
          display: false,
          details: {
            attempt: consecutiveRetries,
            maxRetries: maxConsecutiveRetries,
            runAttempt: runRetries,
            hadToolCalls: retry.hadToolCalls,
          },
        },
      ],
      continue: true,
    };
  });

  return true;
}
