import { useLayoutEffect, useRef, useState } from "react";

import { translate } from "@/i18n/language";

import { cardsMessages } from "./cards.messages";
import type {
  DecisionProps,
  RoomCardDecision,
} from "./room-message-card-contract";
import { useDecisionExpired } from "./use-decision-expired";

type Answer = Omit<
  RoomCardDecision,
  "expectedVersion" | "messageId" | "requestId"
>;

/** Local expiry retires controls. Only TeamHub changes the stored outcome. */
export function useCardDecision(
  {
    card,
    currentActorId,
    messageId,
    onDecision,
    roomMemberDecisionAllowed,
  }: DecisionProps,
  errorMessage?: (cause: unknown) => string | undefined,
) {
  const owner = currentActorId === card.decision_owner.id;
  const authorized =
    owner ||
    Boolean(
      currentActorId &&
      card.kind === "room_creation" &&
      roomMemberDecisionAllowed,
    );
  const authorizing =
    card.kind === "connection_auth" && card.status === "authorizing";
  const expirable =
    card.status === "pending" ||
    authorizing ||
    (card.kind === "runtime_permission" &&
      card.status === "approved" &&
      card.answer?.approval_scope !== "always");
  const deadline = expirable ? card.expires_at : undefined;
  const lapsed = useDecisionExpired(deadline);
  const canDecide = authorized && !lapsed && card.status === "pending";
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<{
    id: string;
    version: number;
    status: DecisionProps["card"]["status"];
    message: string;
  }>();
  const error =
    authorized &&
    !lapsed &&
    failure?.id === card.decision_id &&
    failure.version === card.version &&
    failure.status === card.status
      ? failure.message
      : "";
  const inFlight = useRef(false);

  // An awaited operation may outlive its card, owner or version. Only
  // committed renders can authorize the next side effect.
  const active = useRef<DecisionProps["card"] | null>(null);
  useLayoutEffect(() => {
    active.current =
      authorized && (card.status === "pending" || authorizing) ? card : null;
    return () => {
      active.current = null;
    };
  }, [authorized, authorizing, card]);

  function currentCard() {
    const latest = active.current;
    if (
      !latest ||
      latest.decision_id !== card.decision_id ||
      (latest.expires_at && Date.parse(latest.expires_at) <= Date.now())
    )
      return;
    return latest;
  }

  function isCurrent() {
    const latest = currentCard();
    return latest?.version === card.version && latest.status === card.status;
  }

  async function submit(answer: Answer) {
    if (
      inFlight.current ||
      !isCurrent() ||
      (!canDecide && !(owner && authorizing && answer.decision === "deny"))
    )
      return false;
    inFlight.current = true;
    setSubmitting(true);
    setFailure(undefined);
    try {
      await onDecision({
        ...answer,
        expectedVersion: card.version,
        messageId,
        requestId: card.decision_id,
      });
      return true;
    } catch (cause) {
      if (!isCurrent()) return false;
      setFailure({
        id: card.decision_id,
        version: card.version,
        status: card.status,
        message:
          errorMessage?.(cause) ??
          (cause instanceof Error
            ? cause.message
            : translate(cardsMessages.cardDecisionFailed)),
      });
      return false;
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  return {
    card: lapsed ? { ...card, status: "expired" as const } : card,
    canDecide,
    owner,
    submitting,
    error,
    isCurrent,
    currentCard,
    submit,
  };
}
