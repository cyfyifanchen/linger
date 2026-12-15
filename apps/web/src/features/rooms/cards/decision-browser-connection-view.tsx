import { computersMessages } from "@/features/local-computer/computers.messages";
import {
  ConnectionButton,
  ConnectionCard,
} from "@/features/apps/connection-card";
import {
  AlertCircleIcon,
  Cancel01Icon,
  Clock01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { lazy, Suspense, useState } from "react";

import { Button } from "@/components/ui/button";
import type { IconSvgElement } from "@/components/ui/icon";
import chromeLogo from "@/features/local-computer/logos/chrome.svg";
import { translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import { decisionCardHeading } from "./card-prompts";
import { CardActions, CardError } from "./approval-card-parts";
import { CardBox, CardDone, type ReceiptTone } from "./card-shell";
import { cardsMessages } from "./cards.messages";
import type { DecisionMessageCard } from "./decision-card";
import type { RoomCardDecision } from "./room-message-card-contract";

const BrowserConnectionDialog = lazy(() =>
  import("@/features/local-computer/browser-connection/browser-connection-dialog").then(
    (module) => ({ default: module.BrowserConnectionDialog }),
  ),
);

/**
 * Asks the owner of an Agent's Local Computer to connect their Chrome through
 * the Linger Chrome Extension. TeamHub resolves the card once the Computer
 * confirms the connection, which wakes the Agent. Closing the dialog leaves
 * the card waiting.
 */
export function BrowserConnectionDecision({
  card,
  currentActorId,
  messageId,
  onDecision,
  tenantId,
}: {
  card: DecisionMessageCard;
  currentActorId?: string;
  messageId: string;
  onDecision: (decision: RoomCardDecision) => Promise<void> | void;
  tenantId: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const owner = currentActorId === card.decision_owner.id;

  async function decide(decision: "deny" | "skipped") {
    setBusy(true);
    setError("");
    try {
      await onDecision({
        decision,
        expectedVersion: card.version,
        messageId,
        requestId: card.decision_id,
      });
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : translate(cardsMessages.cardUpdateFailed),
      );
    } finally {
      setBusy(false);
    }
  }

  const result = card.status === "pending" ? null : browserResult(card);
  return (
    <>
      <CardBox
        heading={decisionCardHeading(card, t)}
        label={t(cardsMessages.labelBrowserConnection)}
      >
        <ConnectionCard
          icon={
            <img alt="" className="size-9 object-contain" src={chromeLogo} />
          }
          name={t(cardsMessages.everydayChrome)}
          description={t(computersMessages.browserConnectedLabel)}
        >
          {!result && owner ? (
            <ConnectionButton disabled={busy} onClick={() => setOpen(true)}>
              {t(cardsMessages.connect)}
            </ConnectionButton>
          ) : null}
        </ConnectionCard>
        {result ? (
          <CardDone
            icon={result.icon}
            text={t(result.text)}
            tone={result.tone}
          />
        ) : owner ? (
          <CardActions>
            <Button
              disabled={busy}
              onClick={() => void decide("deny")}
              size="large"
              tone="subtle"
            >
              {t(cardsMessages.notNow)}
            </Button>
            <Button
              disabled={busy}
              onClick={() => void decide("skipped")}
              size="large"
              tone="ghost"
            >
              {t(cardsMessages.skipAndRemember)}
            </Button>
          </CardActions>
        ) : null}
        {error ? <CardError>{error}</CardError> : null}
      </CardBox>
      {open && owner && !result ? (
        <Suspense fallback={null}>
          <BrowserConnectionDialog
            computerId={card.browser_connection?.computer_id ?? ""}
            onClose={() => setOpen(false)}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
    </>
  );
}

/** How a settled browser connection ended, in a few words. */
function browserResult(card: DecisionMessageCard): {
  icon: IconSvgElement;
  text: Message<string>;
  tone: ReceiptTone;
} {
  if (card.answer?.decision === "connected")
    return { icon: Tick02Icon, text: cardsMessages.connected, tone: "success" };
  if (card.answer?.decision === "skipped")
    return {
      icon: Cancel01Icon,
      text: cardsMessages.skippedBuiltInBrowser,
      tone: "muted",
    };
  switch (card.status) {
    case "denied":
      return {
        icon: Cancel01Icon,
        text: cardsMessages.notConnected,
        tone: "muted",
      };
    case "expired":
      return { icon: Clock01Icon, text: cardsMessages.expired, tone: "muted" };
    default:
      return {
        icon: AlertCircleIcon,
        text: cardsMessages.browserConnectionFailed,
        tone: "danger",
      };
  }
}
