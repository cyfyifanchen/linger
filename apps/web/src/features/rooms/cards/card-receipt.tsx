import {
  AiBrain01Icon,
  CommandLineIcon,
  Cursor01Icon,
  Globe02Icon,
  GridViewIcon,
  Link01Icon,
  Note01Icon,
  Search01Icon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { AutoHeight } from "@/components/ui/auto-height";
import { Icon } from "@/components/ui/icon";
import { externalConnectionsQueryOptions } from "@/features/apps/connected-apps-queries";
import { accountIdentityText } from "@/features/apps/connection-state";
import chromeLogo from "@/features/local-computer/logos/chrome.svg";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { webSearchBackendName } from "@/features/web-search/web-search-backends";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { displayAgentOpeningQuestion } from "./agent-opening";
import { useEffectiveDecisionCard } from "./card-lifecycle";
import { decisionCardHeading } from "./card-prompts";
import { CardCollapseProvider } from "./card-collapse-context";
import {
  CardReceipt,
  type ReceiptBadgeKind,
  type ReceiptTone,
} from "./card-shell";
import { cardsMessages as m } from "./cards.messages";
import { ConnectedAppIcon } from "./connected-app-identity";
import { connectedAppDisplayName } from "./connected-app-names";
import { RoomMessageCard } from "./room-message-card";
import type {
  DecisionMessageCard,
  RoomMessageCardProps,
} from "./room-message-card-contract";

export interface CardReceiptSummary {
  badgeKind: ReceiptBadgeKind;
  badgeTone: ReceiptTone;
  icon: ReactNode;
  iconVariant: "brand" | "system";
  primary: string;
  secondary?: string;
}

/**
 * Collapses a settled decision card in place into a 40px translucent porcelain
 * receipt. Clicking View smoothly expands the original card with its bottom
 * `CardDone` status bar and a Collapse toggle.
 */
export function SettledCardReceipt(props: RoomMessageCardProps) {
  const { card } = useEffectiveDecisionCard(props.card);
  const effectiveCard = card ?? props.card;
  const authorizedConnectionId =
    effectiveCard.kind === "connection_auth" &&
    effectiveCard.status === "succeeded"
      ? effectiveCard.connection_auth?.connection_id
      : undefined;

  if (authorizedConnectionId) {
    return (
      <AuthorizedConnectionReceipt
        {...props}
        card={effectiveCard}
        connectionId={authorizedConnectionId}
      />
    );
  }

  return <SettledCardReceiptInner {...props} card={effectiveCard} />;
}

function AuthorizedConnectionReceipt({
  connectionId,
  ...props
}: RoomMessageCardProps & { connectionId: string }) {
  const { client } = useTeamHubRuntime();
  const connections = useQuery(externalConnectionsQueryOptions(client));
  const authorizedConnection = connections.data?.connections.find(
    (item) => item.id === connectionId,
  );
  const authorizedAccount = authorizedConnection
    ? accountIdentityText(
        authorizedConnection.provider,
        authorizedConnection.identity_label,
      ) || undefined
    : undefined;
  return (
    <SettledCardReceiptInner {...props} authorizedAccount={authorizedAccount} />
  );
}

function SettledCardReceiptInner({
  authorizedAccount,
  ...props
}: RoomMessageCardProps & { authorizedAccount?: string }) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const summary = buildCardReceiptSummary(props.card, t, authorizedAccount);

  return (
    <div
      className="min-w-0 max-w-full"
      data-card-receipt-state={expanded ? "expanded" : "collapsed"}
      data-message-kind="card_notice"
    >
      <AutoHeight>
        {expanded ? (
          <CardCollapseProvider value={() => setExpanded(false)}>
            <RoomMessageCard {...props} showSettled />
          </CardCollapseProvider>
        ) : (
          <CardReceipt
            badgeKind={summary.badgeKind}
            badgeTone={summary.badgeTone}
            icon={summary.icon}
            iconVariant={summary.iconVariant}
            onExpand={() => setExpanded(true)}
            primary={summary.primary}
            secondary={summary.secondary}
          />
        )}
      </AutoHeight>
    </div>
  );
}

/** Builds the concise single-line 40px receipt label, meta, icon, and badge. */
function buildCardReceiptSummary(
  card: DecisionMessageCard,
  t: Translate,
  authorizedAccount?: string,
): CardReceiptSummary {
  const { icon, iconVariant } = receiptIcon(card);
  const title = receiptSubject(card, t);
  const reason = card.answer?.comment?.trim();
  const outcome = card.outcome?.trim();

  if (card.status === "expired") {
    if (card.outcome_code === "withdrawn_by_agent") {
      return {
        badgeKind: "dash",
        badgeTone: "muted",
        icon,
        iconVariant,
        primary: t(m.receiptWithdrawn, { title }),
      };
    }
    if (card.outcome_code === "stopped_by_user") {
      return {
        badgeKind: "dash",
        badgeTone: "muted",
        icon,
        iconVariant,
        primary: t(m.receiptStopped, { title }),
      };
    }
    return {
      badgeKind: "clock",
      badgeTone: "warning",
      icon,
      iconVariant,
      primary: t(m.receiptExpired, { title }),
    };
  }

  if (card.status === "denied") {
    return {
      badgeKind: "cross",
      badgeTone: "muted",
      icon,
      iconVariant,
      primary: t(m.receiptDeclined, { title }),
      secondary: reason || undefined,
    };
  }

  if (card.status === "failed") {
    return {
      badgeKind: "alert",
      badgeTone: "danger",
      icon,
      iconVariant,
      primary: t(m.receiptFailed, { title }),
      secondary: outcome || undefined,
    };
  }

  if (card.status === "unknown") {
    return {
      badgeKind: "alert",
      badgeTone: "warning",
      icon,
      iconVariant,
      primary: t(m.receiptUnknown, { title }),
      secondary: outcome || undefined,
    };
  }

  switch (card.kind) {
    case "connection_auth": {
      const app = connectedAppDisplayName(card.connection_auth?.app_key);
      return {
        badgeKind: "check",
        badgeTone: "success",
        icon,
        iconVariant,
        primary: t(m.receiptAuthorized, { app }),
        secondary: authorizedAccount,
      };
    }
    case "connector_write": {
      const write = card.connector_write;
      const isMessage = write?.kind === "message";
      const subject = write?.message?.subject?.trim() || title;
      const recipients = write?.message?.to
        ?.map((addr) => addr.trim().replace(/^<([^<>]+)>$/, "$1"))
        .join(", ");
      return {
        badgeKind: "check",
        badgeTone: "success",
        icon,
        iconVariant,
        primary: isMessage
          ? t(m.receiptSent, { title: subject })
          : t(m.receiptApproved, { title }),
        secondary: recipients || write?.account?.trim() || undefined,
      };
    }
    case "runtime_permission": {
      const scope = card.answer?.approval_scope;
      return {
        badgeKind: "check",
        badgeTone: "success",
        icon,
        iconVariant,
        primary: t(m.receiptAllowed, { title }),
        secondary:
          scope === "always"
            ? t(m.alwaysAllowed)
            : scope === "task"
              ? t(m.allowedForThisTask)
              : card.runtime_permission?.tool || undefined,
      };
    }
    case "search_key": {
      const backendId = card.answer?.backend ?? card.search_key?.backend;
      const name = backendId ? webSearchBackendName(backendId) : t(m.webSearch);
      return {
        badgeKind: "check",
        badgeTone: "success",
        icon,
        iconVariant,
        primary: t(m.receiptConfigured, { name }),
      };
    }
    case "provider_key":
      return {
        badgeKind: "check",
        badgeTone: "success",
        icon,
        iconVariant,
        primary: t(m.receiptConfigured, { name: "Composio" }),
      };
    case "question": {
      const questions = card.question?.questions ?? [];
      const first = questions[0]
        ? displayAgentOpeningQuestion(card, questions[0], t)
        : undefined;
      const given = card.answer?.answers ?? {};
      const answerSummary = first
        ? formatQuestionAnswer(first, given[first.id], t)
        : undefined;
      return {
        badgeKind: "check",
        badgeTone: "success",
        icon,
        iconVariant,
        primary: t(m.receiptAnswered, { title: first?.prompt || title }),
        secondary: answerSummary || undefined,
      };
    }
    case "browser_connection": {
      const skipped = card.answer?.decision === "skipped";
      return {
        badgeKind: skipped ? "dash" : "check",
        badgeTone: skipped ? "muted" : "success",
        icon,
        iconVariant,
        primary: skipped
          ? t(m.receiptSkipped, { title: "Chrome" })
          : t(m.receiptAuthorized, { app: "Chrome" }),
      };
    }
    case "web_site_auth": {
      const site = card.web_site_auth?.site_domain || title;
      return {
        badgeKind: "check",
        badgeTone: "success",
        icon,
        iconVariant,
        primary: t(m.receiptAllowed, { title: site }),
        secondary:
          card.answer?.approval_scope === "always"
            ? t(m.alwaysAllowed)
            : undefined,
      };
    }
    case "computer_permission":
      return {
        badgeKind: "check",
        badgeTone: "success",
        icon,
        iconVariant,
        primary: t(m.receiptAllowed, {
          title:
            card.computer_permission?.reason?.trim() ||
            t(m.labelSystemPermission),
        }),
      };
    case "room_creation":
      return {
        badgeKind: "check",
        badgeTone: "success",
        icon,
        iconVariant,
        primary: t(m.receiptCreated, {
          name: card.room_creation?.name || title,
        }),
      };
    case "agent_change": {
      const change = card.agent_change;
      return {
        badgeKind: "check",
        badgeTone: "success",
        icon,
        iconVariant,
        primary:
          change?.action === "create"
            ? t(m.receiptCreated, { name: change.agent_name })
            : t(m.receiptApproved, { title }),
      };
    }
    case "profile_setup_apps":
    case "profile_setup_web_search":
    case "profile_setup_sources": {
      const skipped = card.answer?.decision === "skipped";
      return {
        badgeKind: skipped ? "dash" : "check",
        badgeTone: skipped ? "muted" : "success",
        icon,
        iconVariant,
        primary: skipped
          ? t(m.receiptSkipped, { title })
          : t(m.receiptCompleted, { title }),
      };
    }
    default:
      return {
        badgeKind: "check",
        badgeTone: "success",
        icon,
        iconVariant,
        primary: t(m.receiptCompleted, { title }),
      };
  }
}

function receiptSubject(card: DecisionMessageCard, t: Translate): string {
  if (card.kind === "question") {
    const first = card.question?.questions?.[0];
    const prompt = first
      ? displayAgentOpeningQuestion(card, first, t).prompt.trim()
      : "";
    return prompt || decisionCardHeading(card, t).trim();
  }
  if (card.kind === "runtime_permission") {
    return (
      card.runtime_permission?.title?.trim() ||
      decisionCardHeading(card, t).trim()
    );
  }
  if (card.kind === "connection_auth") {
    return connectedAppDisplayName(card.connection_auth?.app_key);
  }
  if (card.kind === "connector_write" && card.connector_write?.message) {
    return card.connector_write.message.subject?.trim() || card.title;
  }
  if (card.kind === "computer_permission") {
    return (
      card.computer_permission?.reason?.trim() || t(m.labelSystemPermission)
    );
  }
  if (card.kind === "browser_connection") {
    return "Chrome";
  }
  if (card.kind === "profile_setup_apps") {
    return t(m.setupAppsTitle);
  }
  if (card.kind === "profile_setup_web_search") {
    return t(m.connectWebSearch);
  }
  if (card.kind === "profile_setup_sources") {
    return t(m.setupSourcesTitle);
  }
  if (card.kind === "search_key") {
    const id = card.answer?.backend ?? card.search_key?.backend;
    return id ? webSearchBackendName(id) : t(m.webSearch);
  }
  if (card.kind === "provider_key") {
    return "Composio";
  }
  return decisionCardHeading(card, t);
}

function receiptIcon(card: DecisionMessageCard): {
  icon: ReactNode;
  iconVariant: "brand" | "system";
} {
  switch (card.kind) {
    case "connection_auth":
      return {
        icon: (
          <ConnectedAppIcon
            appKey={card.connection_auth?.app_key}
            className="size-4 object-contain"
            size={16}
          />
        ),
        iconVariant: "brand",
      };
    case "connector_write":
      return {
        icon: (
          <ConnectedAppIcon
            appKey={card.connector_write?.app}
            className="size-4 object-contain"
            size={16}
          />
        ),
        iconVariant: "brand",
      };
    case "runtime_permission":
      return {
        icon: (
          <Icon
            icon={
              card.runtime_permission?.kind === "gui"
                ? Cursor01Icon
                : CommandLineIcon
            }
            size={14}
          />
        ),
        iconVariant: "system",
      };
    case "browser_connection":
      return {
        icon: <img alt="" className="size-4" src={chromeLogo} />,
        iconVariant: "brand",
      };
    case "computer_permission":
      return {
        icon: (
          <img
            alt=""
            className="card-apple size-3.5"
            src="/card-logos/apple.svg"
          />
        ),
        iconVariant: "system",
      };
    case "search_key":
      return {
        icon: <Icon icon={Search01Icon} size={14} />,
        iconVariant: "system",
      };
    case "provider_key":
      return {
        icon: (
          <ConnectedAppIcon
            appKey="composio"
            className="size-4 object-contain"
            size={16}
          />
        ),
        iconVariant: "brand",
      };
    case "web_site_auth":
      return {
        icon: <Icon icon={Globe02Icon} size={14} />,
        iconVariant: "system",
      };
    case "question":
      return {
        icon: <Icon icon={Note01Icon} size={14} />,
        iconVariant: "system",
      };
    case "agent_change":
      return {
        icon: <Icon icon={AiBrain01Icon} size={14} />,
        iconVariant: "system",
      };
    case "room_creation":
      return {
        icon: <Icon icon={UserGroupIcon} size={14} />,
        iconVariant: "system",
      };
    case "profile_setup_apps":
      return {
        icon: <Icon icon={GridViewIcon} size={14} />,
        iconVariant: "system",
      };
    case "profile_setup_web_search":
      return {
        icon: <Icon icon={Search01Icon} size={14} />,
        iconVariant: "system",
      };
    case "profile_setup_sources":
      return {
        icon: <Icon icon={Link01Icon} size={14} />,
        iconVariant: "system",
      };
  }
}

function formatQuestionAnswer(
  question: NonNullable<DecisionMessageCard["question"]>["questions"][number],
  value: string | string[] | undefined,
  t: Translate,
): string {
  const chosen = Array.isArray(value) ? value : value ? [value] : [];
  return chosen
    .map(
      (id) => question.options?.find((option) => option.id === id)?.label ?? id,
    )
    .join(t(m.listSeparator));
}
