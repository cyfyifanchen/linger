import type {
  ComponentProps,
  ComponentPropsWithoutRef,
  ReactNode,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { cn } from "@/lib/cn";

import { cardButtonClassName } from "./card-button-styles";

export type ReceiptTone = "danger" | "muted" | "success" | "warning";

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

export function CardContext({ children }: { children: ReactNode }) {
  return (
    <div className="card-context flex min-w-0 items-center gap-2 text-app-muted">
      {children}
    </div>
  );
}

export function CardAppHeading({
  logo,
  title,
  description,
}: {
  logo: ReactNode;
  title: string;
  description: string;
}) {
  return (
    <div className="flex items-center gap-3.5">
      {logo}
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <h3 className="card-title">{title}</h3>
        <p className="mt-1 text-xs text-balance text-app-muted">
          {description}
        </p>
      </div>
    </div>
  );
}

export function CardHeading({ children }: { children: string }) {
  return (
    <h3 className="card-title mb-3 [overflow-wrap:anywhere]">{children}</h3>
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
  const color = receiptToneClass[tone];
  return (
    <p
      className={cn(
        "flex items-center gap-1.5",
        inline
          ? "h-9 justify-center text-sm font-medium"
          : "pt-1 pb-1.5 text-xs",
        inline || tone === "success" ? color : "text-app-muted",
      )}
    >
      <Icon className={cn("shrink-0", color)} icon={icon} size={14} />
      {text}
    </p>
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
  label,
}: {
  children: ReactNode;
  label?: string;
}) {
  return (
    <div
      className="card-actions"
      role={label ? "group" : undefined}
      aria-label={label}
    >
      {children}
    </div>
  );
}

/** Why the last action did not go through. */
export function CardError({ children }: { children: ReactNode }) {
  return (
    <p
      className="pb-2 [overflow-wrap:anywhere] text-xs text-app-danger"
      role="alert"
    >
      {children}
    </p>
  );
}
