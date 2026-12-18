import {
  AlertCircleIcon,
  Cancel01Icon,
  Clock01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { lazy, Suspense, useState } from "react";

import type { IconSvgElement } from "@/components/ui/icon";
import chromeLogo from "@/features/local-computer/logos/chrome.svg";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import {
  CardActions,
  CardAppHeading,
  CardBox,
  CardButton,
  CardDone,
  CardError,
  type ReceiptTone,
} from "./card-shell";
import { cardsMessages } from "./cards.messages";
import type {
  DecisionMessageCard,
  DecisionProps,
} from "./room-message-card-contract";
import { useCardDecision } from "./use-card-decision";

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
export function BrowserConnectionDecision(
  props: DecisionProps & { tenantId: string },
) {
  const t = useT();
  const { tenantId } = props;
  const {
    card,
    canDecide,
    submitting: busy,
    error,
    submit,
    isCurrent,
  } = useCardDecision(props);
  const [open, setOpen] = useState(false);
  const [remember, setRemember] = useState(false);
  const result = card.status === "pending" ? null : browserResult(card);
  return (
    <>
      <CardBox
        context={
          <CardAppHeading
            logo={
              <img alt="" className="size-[37px] shrink-0" src={chromeLogo} />
            }
            title={t(cardsMessages.connectApp, { name: "Chrome" })}
            description={t(cardsMessages.everydayChrome)}
          />
        }
        label={t(cardsMessages.labelBrowserConnection)}
      >
        {result ? (
          <CardDone
            icon={result.icon}
            text={t(result.text)}
            tone={result.tone}
          />
        ) : canDecide ? (
          <>
            <label className="mt-4 flex items-center gap-2 text-sm text-app-muted">
              <input
                className="size-4 shrink-0 accent-app-ink"
                type="checkbox"
                checked={remember}
                disabled={busy}
                onChange={(event) => setRemember(event.target.checked)}
              />
              {t(cardsMessages.rememberBrowser)}
            </label>
            <CardActions>
              <CardButton
                disabled={busy}
                onClick={() =>
                  void submit({ decision: remember ? "skipped" : "deny" })
                }
                tone="subtle"
              >
                {t(
                  remember
                    ? cardsMessages.skipAndRemember
                    : cardsMessages.skipOnce,
                )}
              </CardButton>
              <CardButton
                disabled={busy}
                onClick={() => {
                  if (isCurrent()) setOpen(true);
                }}
                tone="primary"
              >
                {t(cardsMessages.connectApp, { name: "Chrome" })}
              </CardButton>
            </CardActions>
          </>
        ) : null}
        {error ? <CardError>{error}</CardError> : null}
      </CardBox>
      {open && canDecide ? (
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
