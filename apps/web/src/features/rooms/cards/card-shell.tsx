import {
  ArrowRight01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Clock01Icon,
  AlertCircleIcon,
  MinusSignIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import type {
  ComponentProps,
  ComponentPropsWithoutRef,
  ReactNode,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import type { VoiceRisk } from "@/features/rooms/chat/voice-mode/voice-ui-bridge";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { cardButtonClassName } from "./card-button-styles";
import { useCardCollapse } from "./card-collapse-context";
import { cardsMessages } from "./cards.messages";

export type ReceiptTone = "danger" | "muted" | "success" | "warning";
export type ReceiptBadgeKind = "alert" | "check" | "clock" | "cross" | "dash";

/** The text color of each receipt tone. */
const receiptToneClass: Record<ReceiptTone, string> = {
  danger: "text-app-danger",
  muted: "text-app-muted",
  success: "text-app-success",
  warning: "text-app-warning",
};

export function CardBox({
  children,
  heading,
  context,
  label,
  className,
  wide = false,
  ...props
}: ComponentPropsWithoutRef<"section"> & {
  wide?: boolean;
  heading?: string;
  context?: ReactNode;
  label: string;
}) {
  return (
    <section
      {...props}
      aria-label={label}
      className={cn("card-surface card-box", wide && "card-wide", className)}
    >
      {context}
      {heading ? <CardHeading>{heading}</CardHeading> : null}
      {children}
    </section>
  );
}

/**
 * Unified Hero Row: 38x38 r=10 icon tile + title/subtitle + optional trailing
 * business badge (read-only, step count, edit draft, close).
 */
export function CardHeader({
  badge,
  className,
  icon,
  iconVariant = "system",
  subtitle,
  title,
}: {
  badge?: ReactNode;
  className?: string;
  icon: ReactNode;
  iconVariant?: "avatar" | "brand" | "system";
  subtitle?: ReactNode;
  title: ReactNode;
}) {
  return (
    <div className={cn("card-hero", !subtitle && "is-single", className)}>
      <span
        aria-hidden="true"
        className={cn(
          "card-hero-tile",
          iconVariant === "brand"
            ? "is-brand"
            : iconVariant === "avatar"
              ? "is-avatar"
              : "is-system",
        )}
      >
        {icon}
      </span>
      <div className="card-hero-text">
        {typeof title === "string" ? (
          <h3 className="card-title [overflow-wrap:anywhere]">{title}</h3>
        ) : (
          title
        )}
        {subtitle ? (
          typeof subtitle === "string" ? (
            <p className="card-subtitle line-clamp-2 [overflow-wrap:anywhere]">
              {subtitle}
            </p>
          ) : (
            <div className="card-subtitle">{subtitle}</div>
          )
        ) : null}
      </div>
      {badge ? <div className="card-hero-trailing">{badge}</div> : null}
    </div>
  );
}

export function CardContext({ children }: { children: ReactNode }) {
  return (
    <div className="card-context flex min-w-0 items-center gap-2 text-app-muted">
      {children}
    </div>
  );
}

export function CardAppHeading({
  badge,
  logo,
  title,
  description,
}: {
  badge?: ReactNode;
  logo: ReactNode;
  title: string;
  description?: string;
}) {
  return (
    <CardHeader
      badge={badge}
      icon={logo}
      iconVariant="brand"
      subtitle={description}
      title={title}
    />
  );
}

export function CardHeading({ children }: { children: string }) {
  return (
    <h3 className="card-title mb-2.5 [overflow-wrap:anywhere]">{children}</h3>
  );
}

/** Tinted inset payload surface for shell commands, diffs, and change rows. */
export function CardInset({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return <div className={cn("card-inset", className)}>{children}</div>;
}

/** Pure-white flush list separated by hairline dividers. */
export function CardFlushList({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return <div className={cn("card-flush-list", className)}>{children}</div>;
}

/** Compact single-line 15x15 remember checkbox placed on the left of actions. */
export function CardRememberCheckbox({
  ariaLabel,
  checked,
  disabled,
  label,
  onChange,
  voiceRisk,
}: {
  ariaLabel?: string;
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (checked: boolean) => void;
  voiceRisk?: VoiceRisk;
}) {
  return (
    <label className="card-remember-check">
      <input
        aria-label={ariaLabel}
        checked={checked}
        data-voice-risk={voiceRisk}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        type="checkbox"
      />
      <span className="truncate">{label}</span>
    </label>
  );
}

export function CardDone({
  icon,
  inline = false,
  text,
  tone,
}: {
  icon: IconSvgElement;
  inline?: boolean;
  text: string;
  tone: ReceiptTone;
}) {
  const t = useT();
  const onCollapse = useCardCollapse();
  const color = receiptToneClass[tone];
  const line = (
    <p
      className={cn(
        "flex min-w-0 items-center gap-1.5 [overflow-wrap:anywhere]",
        inline
          ? "h-8 justify-center text-sm font-medium"
          : onCollapse
            ? "text-xs"
            : "pt-3 text-xs",
        inline || tone === "success" ? color : "text-app-muted",
      )}
    >
      <Icon className={cn("shrink-0", color)} icon={icon} size={14} />
      {text}
    </p>
  );
  if (inline || !onCollapse) return line;
  return (
    <div className="flex w-full min-w-0 flex-1 items-center justify-between gap-2 pt-3">
      {line}
      <button
        className="inline-flex shrink-0 items-center gap-0.5 rounded-full px-2 py-0.5 text-xs font-medium text-app-muted transition-colors duration-150 hover:bg-muted/60 hover:text-app-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus motion-reduce:transition-none"
        onClick={onCollapse}
        type="button"
      >
        <span>{t(cardsMessages.collapse)}</span>
        <Icon icon={ArrowUp01Icon} size={12} />
      </button>
    </div>
  );
}

const receiptBadgeIcons: Record<ReceiptBadgeKind, IconSvgElement> = {
  alert: AlertCircleIcon,
  check: Tick02Icon,
  clock: Clock01Icon,
  cross: Cancel01Icon,
  dash: MinusSignIcon,
};

/** 40px translucent pure-white single-row terminal receipt. */
export function CardReceipt({
  badgeKind,
  badgeTone,
  icon,
  iconVariant = "system",
  onExpand,
  primary,
  secondary,
}: {
  badgeKind: ReceiptBadgeKind;
  badgeTone: ReceiptTone;
  icon: ReactNode;
  iconVariant?: "brand" | "system";
  onExpand: () => void;
  primary: string;
  secondary?: string;
}) {
  const t = useT();
  const badgeToneCss =
    badgeTone === "success"
      ? "is-success"
      : badgeTone === "warning"
        ? "is-warning"
        : badgeTone === "danger"
          ? "is-danger"
          : "is-muted";
  return (
    <button
      aria-expanded={false}
      className="card-receipt"
      data-card-receipt="collapsed"
      onClick={onExpand}
      type="button"
    >
      <span
        aria-hidden="true"
        className={cn(
          "card-receipt-icon",
          iconVariant === "brand" ? "is-brand" : "is-system",
        )}
      >
        {icon}
        <span className={cn("card-receipt-badge", badgeToneCss)}>
          <Icon icon={receiptBadgeIcons[badgeKind]} size={8} />
        </span>
      </span>
      <span className="card-receipt-body">
        <span className="card-receipt-primary">{primary}</span>
        {secondary ? (
          <span className="card-receipt-secondary">{secondary}</span>
        ) : null}
      </span>
      <span className="card-receipt-action">
        <span>{t(cardsMessages.view)}</span>
        <Icon icon={ArrowRight01Icon} size={12} />
      </span>
    </button>
  );
}

/** The buttons at the bottom of a card's box. */
export function CardButton({
  tone,
  inline = false,
  className,
  ...props
}: Omit<ComponentProps<typeof Button>, "size" | "tone"> & {
  tone: "primary" | "subtle";
  inline?: boolean;
  ref?: React.Ref<HTMLButtonElement>;
}) {
  return (
    <Button
      {...props}
      size={inline ? "default" : "large"}
      tone={tone}
      className={cn(cardButtonClassName(tone, inline), className)}
    />
  );
}

export function CardIconButton({
  children,
  loading,
  ...props
}: Omit<ComponentProps<typeof Button>, "className" | "size" | "tone">) {
  return (
    <Button
      {...props}
      className="card-icon-action card-secondary"
      loading={loading}
      size="icon"
      tone="ghost"
    >
      {loading ? null : children}
    </Button>
  );
}

export function CardActions({
  children,
  className,
  label,
  leading,
}: {
  children: ReactNode;
  className?: string;
  label?: string;
  /** Optional left-aligned control (account capsule or remember checkbox). */
  leading?: ReactNode;
}) {
  return (
    <div
      className={cn("card-actions", className)}
      role={label ? "group" : undefined}
      aria-label={label}
    >
      {leading ? <div className="card-actions-leading">{leading}</div> : null}
      {children}
    </div>
  );
}

/** Recessed 40px single-row key/value input with an embedded compact Save button. */
export function CardDockedInput({
  ariaLabel,
  disabled = false,
  invalid = false,
  onChange,
  onSubmit,
  placeholder,
  submitDisabled = false,
  submitLabel,
  submitLoading = false,
  type = "password",
  value,
}: {
  ariaLabel: string;
  disabled?: boolean;
  invalid?: boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
  placeholder?: string;
  submitDisabled?: boolean;
  submitLabel: string;
  submitLoading?: boolean;
  type?: "password" | "text";
  value: string;
}) {
  return (
    <form
      className="card-docked-input"
      onSubmit={(event) => {
        event.preventDefault();
        if (!submitDisabled && !submitLoading && !disabled) onSubmit();
      }}
    >
      <input
        aria-invalid={invalid || undefined}
        aria-label={ariaLabel}
        autoComplete="off"
        className="card-docked-field"
        disabled={disabled || submitLoading}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        spellCheck={false}
        type={type}
        value={value}
      />
      <Button
        className="card-docked-submit"
        disabled={disabled || submitDisabled}
        loading={submitLoading}
        size="default"
        tone="primary"
        type="submit"
      >
        {submitLabel}
      </Button>
    </form>
  );
}

/** Why the last action did not go through. */
export function CardError({ children }: { children: ReactNode }) {
  return (
    <p
      className="pt-2 [overflow-wrap:anywhere] text-xs text-app-danger"
      role="alert"
    >
      {children}
    </p>
  );
}
