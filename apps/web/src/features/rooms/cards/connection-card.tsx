import type { ComponentProps, ReactNode } from "react";

import { Button } from "@/components/ui/button";

// A span also works in Markdown paragraphs and inside a browser login link.
export function ConnectionCard({
  icon,
  name,
  description,
  children,
}: {
  icon: ReactNode;
  name: string;
  description?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <span
      data-connection-card=""
      className="flex min-w-0 max-w-full items-center gap-3 rounded-xl border border-border bg-background p-3 text-left text-foreground tracking-normal"
    >
      <span className="mr-0.5 flex size-9 shrink-0 items-center justify-center">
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
