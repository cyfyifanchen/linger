import type { ComponentProps, ReactNode } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";

// A span also works in Markdown paragraphs and inside a browser login link.
export function ConnectionCard({
  icon,
  name,
  onOpen,
  to,
  description,
  children,
  className,
}: {
  icon: ReactNode;
  name: string;
  onOpen?: () => void;
  to?: string;
  description?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  const identity = (
    <>
      <span className="flex size-9 shrink-0 items-center justify-center">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span
          dir="auto"
          className="block truncate text-sm font-medium leading-5"
        >
          {name}
        </span>
        {description ? (
          <span
            className="mt-0.5 block truncate text-xs leading-4 text-muted-foreground"
            title={typeof description === "string" ? description : undefined}
          >
            {description}
          </span>
        ) : null}
      </span>
    </>
  );
  const identityClass =
    "flex min-w-0 flex-1 items-center gap-3.5 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  return (
    <span
      data-connection-card=""
      className={cn(
        "flex min-w-0 max-w-full items-center gap-3 rounded-xl border border-border bg-background px-3 py-3 text-left text-foreground tracking-normal",
        className,
      )}
    >
      {onOpen ? (
        <button
          type="button"
          aria-label={name}
          onClick={onOpen}
          className={identityClass}
        >
          {identity}
        </button>
      ) : to ? (
        <Link to={to} aria-label={name} className={identityClass}>
          {identity}
        </Link>
      ) : (
        <span className={identityClass}>{identity}</span>
      )}
      {children}
    </span>
  );
}

export const connectionButtonClass = "px-3 text-[14px] leading-5 shadow-sm";

export function ConnectionButton(props: ComponentProps<typeof Button>) {
  return (
    <Button
      size="compact"
      tone="info"
      className={connectionButtonClass}
      {...props}
    />
  );
}
