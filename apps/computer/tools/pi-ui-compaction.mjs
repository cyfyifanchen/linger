// Zero-LLM synthetic compaction hook for active UI loops in the managed Pi
// extension (staged alongside extensions/pi-mcp.mjs).

import {
  buildUiObservationMaskStub,
  extractUiExecObservationMeta,
  isUiExecToolName,
  nonNegativeSafeInt,
  serializeCompactionFileOps,
} from "./pi-ui-obs-meta.mjs";

const UI_OBS_MAX_PRESERVED_PROSE_CHARS = 3200;
const UI_OBS_MAX_CARRIED_PREVIOUS_SUMMARY_CHARS = 2400;

function extractMessageText(content) {
  if (typeof content === "string") {
    return content.trim();
  }
  if (Array.isArray(content)) {
    return content
      .filter((part) => part?.type === "text" && typeof part.text === "string")
      .map((part) => part.text.trim())
      .filter(Boolean)
      .join(" ");
  }
  return "";
}

function capCarriedPreviousSummary(rawSummary) {
  if (typeof rawSummary !== "string") {
    return "";
  }
  const trimmed = rawSummary.trim();
  if (!trimmed) {
    return "";
  }
  if (trimmed.length <= UI_OBS_MAX_CARRIED_PREVIOUS_SUMMARY_CHARS) {
    return trimmed;
  }
  return trimmed.slice(-UI_OBS_MAX_CARRIED_PREVIOUS_SUMMARY_CHARS).trimStart();
}

/**
 * Dual-hook zero-LLM compaction fallback for active UI loops: when Pi's
 * automatic compaction triggers during a UI task (including split turns with
 * turnPrefixMessages), returns a deterministic synthetic compaction summary
 * built solely from allowlisted UI receipts and the trailing state ledger.
 */
export function buildZeroLlmUiCompaction(event, _ctx, opts = {}) {
  const defaultFeatures = opts.activeUiFeatures ?? {
    mask: true,
    app_hints: true,
  };
  const enabled = opts.enabled ?? defaultFeatures.mask;
  if (!enabled || !event?.preparation || event?.reason === "manual") {
    return undefined;
  }
  const prep = event.preparation;
  const toSummarize = Array.isArray(prep.messagesToSummarize)
    ? prep.messagesToSummarize
    : [];
  const turnPrefix =
    prep.isSplitTurn && Array.isArray(prep.turnPrefixMessages)
      ? prep.turnPrefixMessages
      : [];
  const allMessages = [...toSummarize, ...turnPrefix];
  const uiMetaEntries = [];
  const preservedProse = [];
  let preservedProseChars = 0;
  let latestLedger = null;
  let latestAppHint = null;
  let seq = 0;

  for (const msg of allMessages) {
    if (msg?.role === "user" || msg?.role === "assistant") {
      const text = extractMessageText(msg.content);
      if (text) {
        preservedProseChars += text.length;
        if (preservedProseChars > UI_OBS_MAX_PRESERVED_PROSE_CHARS) {
          // Conversational or decision-heavy history exceeds lossless verbatim
          // preservation budget; defer to Pi's standard semantic compaction.
          return undefined;
        }
        preservedProse.push(`${msg.role}: ${text}`);
      }
      continue;
    }
    if (msg?.role !== "toolResult") {
      continue;
    }
    if (!isUiExecToolName(msg.toolName)) {
      // Non-UI tool outputs (bash, read, edit, etc.) carry non-UI state that
      // deterministic UI receipt compaction cannot summarize losslessly;
      // defer to Pi's standard compaction path.
      return undefined;
    }
    seq += 1;
    const meta = extractUiExecObservationMeta(msg);
    if (meta.stateLedger) {
      latestLedger = meta.stateLedger;
    }
    if (meta.appHint) {
      latestAppHint = meta.appHint;
    }
    uiMetaEntries.push({ seq, ...meta });
  }
  if (uiMetaEntries.length === 0) {
    return undefined;
  }

  const lines = [
    "Zero-LLM UI observation compaction (older UI snapshots replaced with verified action receipts):",
  ];
  if (preservedProse.length > 0) {
    lines.push("Preserved conversation context:");
    for (const proseLine of preservedProse) {
      lines.push(`- ${proseLine}`);
    }
  }
  for (const entry of uiMetaEntries.slice(-16)) {
    lines.push("- " + buildUiObservationMaskStub(entry));
  }
  if (latestAppHint && (opts.preserveAppHint ?? defaultFeatures.app_hints)) {
    lines.push("", `Active app hint: ${latestAppHint}`);
  }
  if (latestLedger) {
    lines.push("", latestLedger);
  }
  const carriedPrevious = capCarriedPreviousSummary(prep.previousSummary);
  if (carriedPrevious) {
    lines.unshift(carriedPrevious, "");
  }
  const { readFiles, modifiedFiles } = serializeCompactionFileOps(prep.fileOps);
  if (readFiles.length > 0) {
    lines.push("", `<read-files>\n${readFiles.join("\n")}\n</read-files>`);
  }
  if (modifiedFiles.length > 0) {
    lines.push(
      "",
      `<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`,
    );
  }
  return {
    summary: lines.join("\n"),
    firstKeptEntryId: prep.firstKeptEntryId,
    tokensBefore: nonNegativeSafeInt(prep.tokensBefore) ?? 0,
    details: {
      zeroLlmUiCompaction: true,
      maskedUiObservations: uiMetaEntries.length,
      readFiles,
      modifiedFiles,
    },
  };
}
