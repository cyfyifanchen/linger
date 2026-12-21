import {
  AlertCircleIcon,
  Cancel01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { webSearchBackendName } from "@/features/web-search/web-search-backends";
import type { Translate } from "@/i18n/language";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { replaceLoadedRoomMessage } from "../chat/room-projection";
import { expiredOutcomeMeta } from "./card-expired-outcome";
import { CardActions, CardButton, CardDone, CardError } from "./card-shell";
import { cardsMessages as m } from "./cards.messages";
import { readDecisionMessage } from "./room-card-decision-controller";
import {
  knownRoomMessageCard,
  type DecisionMessageCard,
  type RoomMessageCardProps,
} from "./room-message-card-contract";
import { useCardDecision } from "./use-card-decision";

// Saving a deployment key can succeed even when TeamHub could not settle
// this request. Recheck only the Message, never replay the key.
export function useKeyDecision(props: RoomMessageCardProps) {
  const { client } = useTeamHubRuntime();
  const queries = useQueryClient();
  const t = useT();
  const { tenantId, roomId, messageId, card } = props;
  const check = useMutation({
    mutationFn: async () => {
      const message = await readDecisionMessage(client, tenantId, roomId, {
        messageId,
        requestId: card.decision_id,
        expectedVersion: card.version,
      });
      if (knownRoomMessageCard(message.card)?.kind !== card.kind)
        throw new Error(t(m.decisionMismatch));
      return message;
    },
    onSuccess: (message) =>
      replaceLoadedRoomMessage(queries, tenantId, roomId, message),
  });
  const refreshed = check.data?.card;
  const decision = useCardDecision({
    ...props,
    card:
      card.status === "pending" && refreshed && refreshed.version > card.version
        ? refreshed
        : card,
  });
  const onSaved = () => check.mutate();
  const notice =
    decision.card.status !== "pending" ? (
      keyReceipt(decision.card, t)
    ) : !decision.canDecide || check.isIdle ? null : (
      <>
        {check.isError ? (
          <CardError>{t(m.keyCheckFailed)}</CardError>
        ) : (
          <p className="text-sm text-app-muted" role="status">
            {t(check.isPending ? m.keyChecking : m.keyPending)}
          </p>
        )}
        {!check.isPending && (
          <CardActions>
            {check.isSuccess && (
              <CardButton
                disabled={decision.submitting}
                onClick={() => void decision.submit({ decision: "deny" })}
                tone="subtle"
              >
                {t(m.notNow)}
              </CardButton>
            )}
            <CardButton
              disabled={decision.submitting}
              onClick={onSaved}
              tone="primary"
            >
              {t(check.isError ? commonMessages.retry : m.checkRequest)}
            </CardButton>
          </CardActions>
        )}
      </>
    );
  return { ...decision, onSaved, notice };
}

function keyReceipt(card: DecisionMessageCard, t: Translate) {
  if (card.status === "expired") {
    const meta = expiredOutcomeMeta(card);
    return <CardDone icon={meta.icon} text={t(meta.text)} tone={meta.tone} />;
  }
  if (card.status === "denied")
    return <CardDone icon={Cancel01Icon} text={t(m.noKeyAdded)} tone="muted" />;
  if (card.answer?.decision !== "configured")
    return (
      <CardDone icon={AlertCircleIcon} text={t(m.notCompleted)} tone="danger" />
    );

  const requested = card.search_key?.backend;
  const saved = card.answer.backend ?? requested;
  const text =
    !requested || !saved
      ? t(m.keyAdded)
      : card.search_key?.reason === "setup_tip" ||
          card.search_key?.reason === "quota_tip"
        ? t(m.searchKeyTipAdded, { backend: webSearchBackendName(saved) })
        : saved === requested
          ? t(m.searchKeyAdded, { backend: webSearchBackendName(saved) })
          : t(m.searchKeyAddedInstead, {
              backend: webSearchBackendName(saved),
              requested: webSearchBackendName(requested),
            });
  return <CardDone icon={Tick02Icon} text={text} tone="success" />;
}
