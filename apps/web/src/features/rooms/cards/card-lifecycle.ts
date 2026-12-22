import { useMemo } from "react";

import type { DecisionMessageCard } from "./room-message-card-contract";
import { useDecisionExpired } from "./use-decision-expired";

const RUNNING_STATUSES = new Set([
  "pending",
  "approved",
  "executing",
  "authorizing",
]);

/**
 * Returns the local deadline after which a card can no longer be decided or
 * consumed. Timed runtime approvals expire once their deadline passes, while
 * `always` grants and `consumed` grants never expire locally.
 */
export function decisionExpiryDeadline(
  card: DecisionMessageCard,
): string | undefined {
  if (
    card.status === "pending" ||
    (card.kind === "connection_auth" && card.status === "authorizing") ||
    (card.kind === "runtime_permission" &&
      card.status === "approved" &&
      card.answer?.approval_scope !== "always")
  ) {
    return card.expires_at;
  }
  return undefined;
}

/**
 * Single source of truth for a decision card's effective client status. Both
 * collapsed 40px receipts and expanded card views read this hook so timed
 * approvals, authorizing links, and pending requests never disagree on expiry.
 */
export function useEffectiveDecisionCard(
  card: DecisionMessageCard | undefined,
): {
  card: DecisionMessageCard | undefined;
  lapsed: boolean;
} {
  const deadline = card ? decisionExpiryDeadline(card) : undefined;
  const lapsed = useDecisionExpired(deadline);
  const effectiveCard = useMemo(
    () => (card && lapsed ? { ...card, status: "expired" as const } : card),
    [card, lapsed],
  );
  return { card: effectiveCard, lapsed };
}

/**
 * Whether a decision card has reached a settled state and should collapse into
 * an expandable 40px receipt in the chat timeline.
 */
export function isDecisionCardSettled(card: DecisionMessageCard): boolean {
  const finishedApproval =
    card.kind === "runtime_permission" && card.status === "approved";
  return !RUNNING_STATUSES.has(card.status) || finishedApproval;
}
