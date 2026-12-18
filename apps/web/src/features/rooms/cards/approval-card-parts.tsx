import { SquareLock02Icon, PencilEdit01Icon } from "@hugeicons/core-free-icons";
import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";

import { AutoHeight } from "@/components/ui/auto-height";
import { Icon } from "@/components/ui/icon";
import type { VoiceRisk } from "@/features/rooms/chat/voice-mode/voice-ui-bridge";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";

import { ConnectedAppIcon } from "./connected-app-identity";
import { CardButton, CardContext } from "./card-shell";
import { cardsMessages } from "./cards.messages";

export function MailCardContext({
  appKey,
  action,
  app,
  mode,
  readOnly,
}: {
  app: string;
  appKey: string;
  action?: ReactNode;
  mode?: "approval" | "draft";
  readOnly: boolean;
}) {
  const t = useT();
  return (
    <CardContext>
      <ConnectedAppIcon
        appKey={appKey}
        className="size-5 shrink-0 object-contain"
        size={20}
      />
      <span>
        {app}
        {mode ? (
          <>
            {" "}
            ·{" "}
            {t(
              mode === "approval"
                ? cardsMessages.emailApproval
                : cardsMessages.emailDraft,
            )}
          </>
        ) : null}
      </span>
      {readOnly ? (
        <span className="ml-auto flex items-center gap-1 text-xs">
          <Icon icon={SquareLock02Icon} size={14} />
          {t(cardsMessages.readOnly)}
        </span>
      ) : (
        action
      )}
    </CardContext>
  );
}

/**
 * What a card row's toggle reveals. It eases open and shut; once opened it
 * stays mounted so closing can ease too.
 */
export function CardRowDetails({
  children,
  open,
}: {
  children: ReactNode;
  open: boolean;
}) {
  const [shown, setShown] = useState(open);
  if (open && !shown) setShown(true);
  if (!shown) return null;
  return (
    <AutoHeight appear open={open}>
      <div className="flex flex-col gap-2 pt-1 pb-2">{children}</div>
    </AutoHeight>
  );
}

const subtleControl =
  "transition-colors duration-150 disabled:opacity-45 motion-reduce:transition-none";

/** Editing a denial replaces every approval action until the editor closes. */
export function DecisionActions({
  approveLabel,
  approveRisk,
  denyLabel,
  denyRisk,
  disabled,
  onApprove,
  onDeny,
  reasonMode,
  remember,
}: {
  approveLabel: string;
  approveRisk?: VoiceRisk;
  denyLabel: string;
  denyRisk?: VoiceRisk;
  disabled: boolean;
  onApprove: () => void;
  onDeny: (reason?: string) => void;
  reasonMode: "none" | "optional" | "required";
  remember?: { label: string; onApprove: () => void; voiceRisk?: VoiceRisk };
}) {
  const t = useT();
  const [composing, setComposing] = useState(false);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const reason = draft.trim();
  const toggleLabel = t(
    reason ? cardsMessages.continueReason : cardsMessages.addReason,
  );

  function editReason(next: boolean) {
    flushSync(() => setComposing(next));
    (next ? inputRef : toggleRef).current?.focus({ preventScroll: true });
  }

  function submitReason() {
    if (reason && !disabled) onDeny(reason);
  }

  function onReasonKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (isImeComposition(event)) return;
    if (event.key === "Enter") {
      event.preventDefault();
      submitReason();
    } else if (event.key === "Escape") {
      event.preventDefault();
      editReason(false);
    }
  }

  const groupLabel = t(cardsMessages.approvalActions);
  if (composing) {
    return (
      <div aria-label={groupLabel} className="card-decisions" role="group">
        <input
          aria-label={t(cardsMessages.denyReasonLabel)}
          className="card-action-row ui-field-control w-full min-w-0 px-3 text-sm placeholder:text-app-placeholder"
          disabled={disabled}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={onReasonKeyDown}
          placeholder={t(cardsMessages.denyReasonPlaceholder)}
          ref={inputRef}
          value={draft}
        />
        <CardButton
          data-voice-close=""
          disabled={disabled}
          onClick={() => editReason(false)}
          tone="subtle"
        >
          {t(commonMessages.cancel)}
        </CardButton>
        <CardButton
          data-voice-risk={denyRisk ?? "confirm"}
          disabled={disabled || !reason}
          onClick={submitReason}
          tone="primary"
        >
          {t(cardsMessages.denyWithReason)}
        </CardButton>
      </div>
    );
  }

  return (
    <div aria-label={groupLabel} className="card-decisions" role="group">
      {reasonMode === "optional" ? (
        <div className="card-deny">
          <button
            className={cn(
              "card-deny-action min-w-0 flex-1 rounded-l-full px-2 text-sm font-medium [overflow-wrap:anywhere]",
              subtleControl,
            )}
            data-voice-risk={denyRisk}
            disabled={disabled}
            onClick={() => onDeny()}
            type="button"
          >
            {denyLabel}
          </button>
          <button
            aria-label={toggleLabel}
            className={cn(
              "card-deny-action group/tip relative inline-flex w-9 shrink-0 items-center justify-center rounded-r-full",
              subtleControl,
              reason ? "text-app-ink" : "text-app-muted",
            )}
            disabled={disabled}
            onClick={() => editReason(true)}
            ref={toggleRef}
            type="button"
          >
            <Icon icon={PencilEdit01Icon} size={14} />
            {reason ? (
              <span
                aria-hidden="true"
                className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-app-ink"
              />
            ) : null}
            <HoverTip>{toggleLabel}</HoverTip>
          </button>
        </div>
      ) : (
        <CardButton
          className="w-full"
          tone="subtle"
          data-voice-risk={denyRisk}
          disabled={disabled}
          onClick={() =>
            reasonMode === "required" ? editReason(true) : onDeny()
          }
          ref={toggleRef}
          type="button"
        >
          {denyLabel}
        </CardButton>
      )}
      <CardButton
        className="w-full"
        data-voice-risk={approveRisk}
        disabled={disabled}
        onClick={onApprove}
        tone="primary"
      >
        {approveLabel}
      </CardButton>
      {remember ? (
        <CardButton
          className="card-action-row w-full"
          data-voice-risk={remember.voiceRisk ?? "never"}
          disabled={disabled}
          onClick={remember.onApprove}
          tone="subtle"
        >
          {remember.label}
        </CardButton>
      ) : null}
    </div>
  );
}

/**
 * A hover and keyboard-focus label for an icon button; its parent is
 * `group/tip`. The name matters: the timeline's message row is a plain
 * `group`, and hovering it must not show every label in the card.
 */
function HoverTip({ children }: { children: ReactNode }) {
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute bottom-[calc(100%+6px)] right-0 z-20 whitespace-nowrap rounded-md bg-primary px-2 py-1 text-xs text-primary-foreground opacity-0 transition-opacity duration-150 group-hover/tip:opacity-100 group-hover/tip:delay-200 group-focus-visible/tip:opacity-100 motion-reduce:transition-none"
    >
      {children}
    </span>
  );
}

/** A titled, bordered block under an approval card's Details. */
export function DetailBlock({
  children,
  label,
}: {
  children: ReactNode;
  label: ReactNode;
}) {
  return (
    <section className="overflow-hidden rounded-lg border border-border">
      <h4 className="bg-muted/50 px-3 py-1.5 [overflow-wrap:anywhere] text-xs font-medium text-muted-foreground">
        {label}
      </h4>
      {children}
    </section>
  );
}

/** The full call as a block; JSON arguments are indented for reading. */
export function FullCallBlock({
  input,
  tool,
}: {
  input: string;
  tool: string;
}) {
  const t = useT();
  return (
    <DetailBlock label={t(cardsMessages.fullCall, { tool })}>
      <pre className="max-h-64 overflow-auto px-3 py-2 font-mono text-xs leading-5 text-app-ink">
        {formatInput(input)}
      </pre>
    </DetailBlock>
  );
}

function formatInput(input: string) {
  try {
    const parsed: unknown = JSON.parse(input);
    if (parsed !== null && typeof parsed === "object") {
      return JSON.stringify(parsed, null, 2);
    }
  } catch {
    // A shell command is not JSON; show it as written.
  }
  return input;
}
