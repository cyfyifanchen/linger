import {
  AlertCircleIcon,
  Cancel01Icon,
  Clock01Icon,
  HelpCircleIcon,
  Loading03Icon,
  Tick02Icon,
  ArrowRight01Icon,
} from "@hugeicons/core-free-icons";
import type { ComponentProps, ReactNode } from "react";

import { cn } from "@/lib/cn";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import type { VoiceRisk } from "@/features/rooms/chat/voice-mode/voice-ui-bridge";
import { formatLocale, type Translation } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";
import { formatDateTime } from "@/lib/date-format";

import { CardRowDetails, DecisionActions } from "./approval-card-parts";
import { CardDone, CardError, type ReceiptTone } from "./card-shell";
import { cardsMessages } from "./cards.messages";
import type { DecisionMessageCard } from "./room-message-card-contract";
import type { useCardDecision } from "./use-card-decision";

export function ApprovalDetails({
  open,
  onOpenChange,
  title,
  detail,
  preview,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  detail?: string;
  preview?: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        data-voice-close={open ? "" : undefined}
        onClick={() => onOpenChange(!open)}
        className="mt-3 block w-full rounded-lg text-left text-sm text-app-muted [overflow-wrap:anywhere] hover:text-app-ink"
      >
        {detail ? <span className="block text-[13px]">{detail}</span> : null}
        {!open ? preview : null}
        <span
          className={cn(
            "flex items-center gap-1 text-xs font-medium",
            Boolean(detail || preview) && "mt-2.5",
          )}
        >
          <Icon
            className={cn(
              "shrink-0 transition-transform duration-150 motion-reduce:transition-none",
              open && "rotate-90",
            )}
            icon={ArrowRight01Icon}
            size={13}
          />
          {title}
        </span>
      </button>
      <CardRowDetails open={open}>{children}</CardRowDetails>
    </>
  );
}

interface ApprovalWords {
  approve: Message<string>;
  /** What Voice Mode risks by clicking approve or deny (`data-voice-risk`). */
  approveRisk?: VoiceRisk;
  approved: Message<string>;
  deny: Message<string>;
  denyRisk?: VoiceRisk;
  denied: Message<string>;
  running: Message<string>;
}

type Actions = ComponentProps<typeof DecisionActions>;

export function ApprovalFooter({
  decision,
  words,
  reasonMode = "optional",
  remember,
  approvalScope,
  children,
}: {
  decision: ReturnType<typeof useCardDecision>;
  words: ApprovalWords;
  reasonMode?: Actions["reasonMode"];
  remember?: Actions["remember"];
  approvalScope?: "task";
  children?: ReactNode;
}) {
  const { card, canDecide, submitting, submit, error } = decision;
  const translation = useTranslation();
  const { t } = translation;
  if (canDecide)
    return (
      <>
        <DecisionActions
          reasonMode={reasonMode}
          remember={remember}
          approveLabel={t(words.approve)}
          approveRisk={words.approveRisk}
          denyLabel={t(words.deny)}
          denyRisk={words.denyRisk}
          disabled={submitting}
          loading={submitting}
          onApprove={() =>
            void submit({
              decision: "approve",
              feedback: undefined,
              approvalScope,
            })
          }
          onDeny={(reason) =>
            void submit({ decision: "deny", feedback: reason || undefined })
          }
        />
        {error ? <CardError>{error}</CardError> : null}
      </>
    );
  const done = doneLine(card, words, translation);
  if (!done) return null;
  return (
    <div className="flex min-w-0 items-center justify-between gap-2">
      <CardDone icon={done.icon} text={done.text} tone={done.tone} />
      {children}
    </div>
  );
}

/** What takes the buttons' place once the request is no longer waiting. */
function doneLine(
  card: DecisionMessageCard,
  words: ApprovalWords,
  translation: Translation,
): { icon: IconSvgElement; text: string; tone: ReceiptTone } | null {
  const { t } = translation;
  const scope = card.answer?.approval_scope;
  const approved = t(words.approved);
  const outcome = card.outcome?.trim();
  if (
    card.status === "executing" ||
    (card.status === "approved" && card.kind !== "runtime_permission")
  )
    return { icon: Loading03Icon, text: t(words.running), tone: "muted" };

  switch (card.status) {
    case "approved":
      return {
        icon: Tick02Icon,
        text:
          scope === "always"
            ? approved
            : card.expires_at
              ? t(cardsMessages.approvedUntil, {
                  approved,
                  time: formatTime(card.expires_at, translation),
                })
              : approved,
        tone: "success",
      };
    case "consumed":
      if (card.kind !== "runtime_permission") return null;
      return {
        icon: Tick02Icon,
        text: t(cardsMessages.approvedUsed, { approved }),
        tone: "success",
      };
    case "succeeded":
      return { icon: Tick02Icon, text: approved, tone: "success" };
    case "failed":
      return {
        icon: AlertCircleIcon,
        text: outcome
          ? t(cardsMessages.failedWithOutcome, { outcome })
          : t(cardsMessages.failed),
        tone: "danger",
      };
    case "unknown":
      return {
        icon: HelpCircleIcon,
        text: outcome
          ? t(cardsMessages.resultUnknownWithOutcome, { outcome })
          : t(cardsMessages.resultUnknown),
        tone: "warning",
      };
    case "denied": {
      const reason = card.answer?.comment?.trim();
      return {
        icon: Cancel01Icon,
        text: reason
          ? t(cardsMessages.deniedWithReason, {
              denied: t(words.denied),
              reason,
            })
          : t(words.denied),
        tone: "muted",
      };
    }
    case "expired":
      return {
        icon:
          card.outcome_code === "withdrawn_by_agent" ||
          card.outcome_code === "stopped_by_user"
            ? Cancel01Icon
            : Clock01Icon,
        text: t(
          card.outcome_code === "withdrawn_by_agent"
            ? cardsMessages.withdrawn
            : card.outcome_code === "stopped_by_user"
              ? cardsMessages.stopped
              : cardsMessages.expired,
        ),
        tone: "muted",
      };
    default:
      return null;
  }
}

const expiryOptions: Intl.DateTimeFormatOptions = {
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  month: "short",
};

/** In the language of the card and the viewer's time zone. */
function formatTime(value: string, translation: Translation) {
  return formatDateTime(
    value,
    expiryOptions,
    formatLocale(translation.language),
  );
}
