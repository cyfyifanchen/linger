// Adaptive thinking-budget gears for local inference backends during active UI
// loops (staged alongside extensions/pi-mcp.mjs).

import {
  estimateContentCharsAndImages,
  extractUiExecObservationMeta,
  isPlainRecord,
  isUiExecToolName,
  positiveInt,
} from "./pi-ui-obs-meta.mjs";

export const THINKING_GEAR_REACTION_TOKENS = 96;

function uiResultNeedsPlanningGear(event) {
  if (!event || !isUiExecToolName(event.toolName)) {
    return true;
  }
  if (event.isError) {
    return true;
  }
  const meta = extractUiExecObservationMeta(event);
  if (meta.errorCode || meta.escalation || meta.hasUnknownActions) {
    return true;
  }
  const { textBlocks } = estimateContentCharsAndImages(event.content);
  for (const text of textBlocks) {
    if (
      text.includes("### Modal state") ||
      text.includes("COMPUTER_BOT_WALL") ||
      text.includes('"pending_dialog":true') ||
      text.includes("AXSheet")
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Adaptive thinking-budget gear for local inference backends: leaves Turn 0,
 * non-UI Runs, and error/modal/bot-wall planning turns completely untouched
 * (preserving configured reasoning_effort and never sending a budget to
 * cloud BYOK providers), and shifts consecutive clean ui_exec reaction turns to
 * 96 thinking tokens. Auto-disables per (provider, model) on HTTP 400.
 */
export function registerThinkingBudgetGears(pi, opts = {}, deps = {}) {
  const activeUiFeatures = opts.activeUiFeatures ??
    deps.activeUiFeatures ?? { think_gears: true };
  const enabled = opts.enabled ?? activeUiFeatures.think_gears;
  if (!enabled || typeof pi?.on !== "function") {
    return false;
  }
  const reactionTokens =
    positiveInt(opts.reactionTokens) ?? THINKING_GEAR_REACTION_TOKENS;
  const budget = opts.budget ?? deps.budget;
  if (
    typeof budget?.field !== "string" ||
    !/^[a-z][a-z0-9_]{0,40}_budget(_tokens)?$/.test(budget.field) ||
    typeof budget.model !== "string" ||
    typeof deps.bindManagedOption !== "function"
  )
    return false;

  const budgetFor = deps.bindManagedOption(budget, budget.model);
  let consecutiveCleanUiTurns = 0;
  let needsPlanning = true;
  let assistantStreaming = false;
  let lastInjectedModelKey = "";
  const unsupportedModels = new Set();

  pi.on("agent_start", () => {
    consecutiveCleanUiTurns = 0;
    needsPlanning = true;
    assistantStreaming = false;
    lastInjectedModelKey = "";
    return undefined;
  });

  pi.on("message_start", (event) => {
    if (event?.message?.role === "assistant") {
      assistantStreaming = true;
    }
    return undefined;
  });

  pi.on("after_provider_response", (event) => {
    if (lastInjectedModelKey && event?.status === 400) {
      unsupportedModels.add(lastInjectedModelKey);
      lastInjectedModelKey = "";
    }
    return undefined;
  });

  pi.on("message_end", (event) => {
    if (event?.message?.role === "assistant") {
      assistantStreaming = false;
      if (
        lastInjectedModelKey &&
        event.message.stopReason === "error" &&
        typeof event.message.errorMessage === "string" &&
        typeof deps.extractStructuredFieldsFromText === "function"
      ) {
        const parsedState = { statusCode: undefined, codes: [] };
        deps.extractStructuredFieldsFromText(
          event.message.errorMessage,
          parsedState,
        );
        if (parsedState.statusCode === 400) {
          unsupportedModels.add(lastInjectedModelKey);
        }
      }
      lastInjectedModelKey = "";
    }
    return undefined;
  });

  pi.on("tool_result", (event) => {
    if (uiResultNeedsPlanningGear(event)) {
      needsPlanning = true;
      consecutiveCleanUiTurns = 0;
    } else {
      consecutiveCleanUiTurns += 1;
      needsPlanning = false;
    }
    return undefined;
  });

  pi.on("before_provider_request", (event, ctx) => {
    if (assistantStreaming || !isPlainRecord(event?.payload)) {
      return undefined;
    }
    if (
      typeof deps.extractRequestMaxTokens === "function" &&
      deps.extractRequestMaxTokens(event.payload) === 1
    ) {
      return undefined;
    }
    const model = ctx?.model;
    if (!model?.reasoning) {
      return undefined;
    }
    const hint = budgetFor(model);
    if (!hint || unsupportedModels.has(hint.model)) {
      return undefined;
    }
    if (hint.field in event.payload) {
      return undefined;
    }
    // Only inject the Kit option on UI reaction turns after a clean ui_exec
    // result; never inject on Turn 0, non-UI Runs, or error/modal recovery turns.
    if (needsPlanning || consecutiveCleanUiTurns < 1) {
      return undefined;
    }
    lastInjectedModelKey = hint.model;
    return {
      ...event.payload,
      [hint.field]: reactionTokens,
    };
  });

  return true;
}
