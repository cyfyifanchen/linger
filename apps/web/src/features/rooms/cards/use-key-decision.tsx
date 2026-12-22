import {
  AlertCircleIcon,
  Cancel01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";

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

/**
 * Shared submission guard, save error handling, and post-save recheck for API
 * key cards (Composio provider key and web search key). Saving a deployment
 * key can succeed even when TeamHub could not settle this request: recheck
 * reads only the Message and never replays the key, and stale reads from an
 * older version are ignored.
 */
export function useKeyDecision(props: RoomMessageCardProps) {
  const { client } = useTeamHubRuntime();
  const queries = useQueryClient();
  const t = useT();
  const { tenantId, roomId, messageId, card } = props;
  const saveInFlight = useRef(false);
  const [saving, setSaving] = useState(false);
  const [saveFailure, setSaveFailure] = useState<{
    error: Error;
    id: string;
    version: number;
  }>();
  const latestVersionRef = useRef(card.version);
  useLayoutEffect(() => {
    latestVersionRef.current = card.version;
  }, [card.version]);

  const check = useMutation({
    mutationFn: async (expectedVersion: number) => {
      const message = await readDecisionMessage(client, tenantId, roomId, {
        messageId,
        requestId: card.decision_id,
        expectedVersion,
      });
      if (knownRoomMessageCard(message.card)?.kind !== card.kind)
        throw new Error(t(m.decisionMismatch));
      return { expectedVersion, message };
    },
    onSuccess: ({ expectedVersion, message }) => {
      if (expectedVersion !== latestVersionRef.current) return;
      replaceLoadedRoomMessage(queries, tenantId, roomId, message);
    },
  });

  const checkMatchesCurrent =
    check.variables === undefined || check.variables === card.version;
  const refreshed = checkMatchesCurrent ? check.data?.message.card : undefined;
  const decision = useCardDecision({
    ...props,
    card:
      card.status === "pending" && refreshed && refreshed.version > card.version
        ? refreshed
        : card,
  });

  const onSaved = () => check.mutate(card.version);

  async function saveKey(run: () => Promise<void>): Promise<boolean> {
    if (saveInFlight.current || !decision.isCurrent()) return false;
    saveInFlight.current = true;
    setSaving(true);
    setSaveFailure(undefined);
    try {
      await run();
      if (!decision.isCurrent()) return false;
      onSaved();
      return true;
    } catch (cause) {
      if (!decision.isCurrent()) return false;
      setSaveFailure({
        error: cause instanceof Error ? cause : new Error(String(cause)),
        id: card.decision_id,
        version: card.version,
      });
      return false;
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  }

  const saveError =
    saveFailure &&
    saveFailure.id === card.decision_id &&
    saveFailure.version === card.version
      ? saveFailure.error
      : undefined;

  const clearSaveError = () => setSaveFailure(undefined);

  const checkPending = checkMatchesCurrent && check.isPending;
  const checkError = checkMatchesCurrent && check.isError;
  const checkSuccess = checkMatchesCurrent && check.isSuccess;
  const checkIdle = !checkMatchesCurrent || check.isIdle;

  const notice =
    decision.card.status !== "pending" ? (
      keyReceipt(decision.card, t)
    ) : !decision.canDecide || checkIdle ? null : (
      <>
        {checkError ? (
          <CardError>{t(m.keyCheckFailed)}</CardError>
        ) : (
          <p className="text-sm text-app-muted" role="status">
            {t(checkPending ? m.keyChecking : m.keyPending)}
          </p>
        )}
        {!checkPending && (
          <CardActions>
            {checkSuccess && (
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
              {t(checkError ? commonMessages.retry : m.checkRequest)}
            </CardButton>
          </CardActions>
        )}
      </>
    );

  return {
    ...decision,
    clearSaveError,
    notice,
    onSaved,
    saveError,
    saveKey,
    saving,
  };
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
