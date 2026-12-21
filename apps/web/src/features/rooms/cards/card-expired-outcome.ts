import { Cancel01Icon, Clock01Icon } from "@hugeicons/core-free-icons";

import type { IconSvgElement } from "@/components/ui/icon";
import type { Message } from "@/i18n/messages";

import { cardsMessages } from "./cards.messages";
import type { DecisionMessageCard } from "./room-message-card-contract";

/**
 * Resolves icon and copy for `status === "expired"` cards so agent-withdrawn
 * and user-stopped decisions never flip back to "Expired" when expanded.
 */
export function expiredOutcomeMeta(card: DecisionMessageCard): {
  icon: IconSvgElement;
  text: Message<string>;
  tone: "muted";
} {
  if (card.outcome_code === "withdrawn_by_agent") {
    return {
      icon: Cancel01Icon,
      text: cardsMessages.withdrawn,
      tone: "muted",
    };
  }
  if (card.outcome_code === "stopped_by_user") {
    return {
      icon: Cancel01Icon,
      text: cardsMessages.stopped,
      tone: "muted",
    };
  }
  return {
    icon: Clock01Icon,
    text: cardsMessages.expired,
    tone: "muted",
  };
}
