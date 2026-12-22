import {
  appendInputContribution,
  type InputContributionMerger,
} from "../agent-features/compose.js";
import { COMPACT_MENTIONED_DELIVERY_CUE } from "./accepted-notification.js";

const NOTIFICATION_INSTRUCTION_START =
  "Use the messages shown above when they provide enough context.";

function findNotificationInstructionIndex(rawMessage: string): number {
  const defaultIndex = rawMessage.indexOf(NOTIFICATION_INSTRUCTION_START);
  if (defaultIndex >= 0) {
    return defaultIndex;
  }
  // Compact minimal-tier mentioned notifications omit the long default footer
  // and end with COMPACT_MENTIONED_DELIVERY_CUE on its own line; matching the
  // last standalone cue line keeps Turn-1 reminders before the trailing cue
  // without matching quoted message bodies.
  const compactLinePrefix = `\n${COMPACT_MENTIONED_DELIVERY_CUE}`;
  let searchFrom = rawMessage.length;
  while (searchFrom >= 0) {
    const candidate = rawMessage.lastIndexOf(compactLinePrefix, searchFrom);
    if (candidate < 0) {
      return -1;
    }
    const after = candidate + compactLinePrefix.length;
    if (after === rawMessage.length || rawMessage[after] === "\n") {
      return candidate + 1;
    }
    searchFrom = candidate - 1;
  }
  return -1;
}

/**
 * Prompt-domain input merger for the composition root to inject as
 * `mergeInputContribution`. Text contributions land after the shown messages
 * and before the inbox notification instruction sentinel (or trailing compact
 * delivery cue); messages without either sentinel — including ordinary inputs —
 * use the plain append merge.
 * The generic composer must not learn these English notification sentinels.
 */
export const mergePromptInputContribution: InputContributionMerger = (
  message,
  contribution,
) => {
  const instructionIndex = findNotificationInstructionIndex(message.rawMessage);
  if (instructionIndex < 0) {
    return appendInputContribution(message, contribution);
  }
  const rawMessage = `${message.rawMessage
    .slice(0, instructionIndex)
    .trimEnd()}\n\n${contribution.text}\n\n${message.rawMessage.slice(
    instructionIndex,
  )}`;
  const [first, ...rest] = message.segments;
  const segments =
    first.type === "text"
      ? ([{ ...first, content: rawMessage }, ...rest] as const)
      : ([
          { type: "text" as const, content: rawMessage },
          ...message.segments,
        ] as const);
  return Object.freeze({ ...message, rawMessage, segments });
};
