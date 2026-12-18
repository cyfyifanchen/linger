import {
  Cancel01Icon,
  Clock01Icon,
  Globe02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";

import { Icon, type IconSvgElement } from "@/components/ui/icon";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { DecisionActions } from "./approval-card-parts";
import { decisionCardHeading } from "./card-prompts";
import {
  CardActions,
  CardBox,
  CardContext,
  CardDone,
  CardError,
  type ReceiptTone,
} from "./card-shell";
import { cardsMessages as m } from "./cards.messages";
import type {
  DecisionMessageCard,
  DecisionProps,
} from "./room-message-card-contract";
import { useCardDecision } from "./use-card-decision";

/**
 * Asks the Human to authorize one Agent to read pages on a registrable site
 * domain using the Human's signed-in local browser (background zero-CDP
 * window). Supports "Allow once (1 hour)", "Always for <domain>", and "Deny".
 */
export function WebSiteAuthDecision(props: DecisionProps) {
  const t = useT();
  const { card, canDecide, submitting, error, submit } = useCardDecision(props);
  const view = card.web_site_auth;
  if (!view) return null;

  const result =
    card.status === "pending"
      ? null
      : siteAuthResult(card, view.site_domain, t);

  return (
    <CardBox
      context={
        <CardContext>
          <Icon icon={Globe02Icon} size={16} />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {view.site_domain}
          </span>
        </CardContext>
      }
      heading={decisionCardHeading(card, t)}
      label={t(m.labelWebSiteAuth)}
    >
      <p className="mb-2 text-sm text-app-muted [overflow-wrap:anywhere]">
        {formatUrlPreview(view.url)}
      </p>
      {result ? (
        <CardDone icon={result.icon} text={result.text} tone={result.tone} />
      ) : canDecide ? (
        <>
          <p className="text-xs text-app-muted">{t(m.webSiteAuthDetail)}</p>
          <CardActions>
            <DecisionActions
              reasonMode="none"
              approveLabel={t(m.allowSiteOnce)}
              approveRisk="confirm"
              denyLabel={t(m.deny)}
              denyRisk="confirm"
              disabled={submitting}
              onApprove={() =>
                void submit({ decision: "approve", approvalScope: "once" })
              }
              onDeny={() => void submit({ decision: "deny" })}
              remember={{
                label: t(m.alwaysAllowSite, { site: view.site_domain }),
                voiceRisk: "confirm",
                onApprove: () =>
                  void submit({ decision: "approve", approvalScope: "always" }),
              }}
            />
          </CardActions>
        </>
      ) : null}
      {error ? <CardError>{error}</CardError> : null}
    </CardBox>
  );
}

function formatUrlPreview(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    const combined = `${parsed.host}${path}`;
    return combined.length > 80 ? `${combined.slice(0, 77)}…` : combined;
  } catch {
    return rawUrl;
  }
}

function siteAuthResult(
  card: DecisionMessageCard,
  siteDomain: string,
  t: Translate,
): { icon: IconSvgElement; text: string; tone: ReceiptTone } {
  if (card.status === "answered" && card.answer?.decision === "approve") {
    return {
      icon: Tick02Icon,
      text:
        card.answer.approval_scope === "always"
          ? t(m.webSiteAuthAlwaysAllowed, { site: siteDomain })
          : t(m.webSiteAuthAllowedOnce, { site: siteDomain }),
      tone: "success",
    };
  }
  if (card.status === "denied") {
    return { icon: Cancel01Icon, text: t(m.notAllowed), tone: "muted" };
  }
  if (card.status === "expired") {
    return { icon: Clock01Icon, text: t(m.expired), tone: "muted" };
  }
  return { icon: Cancel01Icon, text: t(m.notCompleted), tone: "muted" };
}
