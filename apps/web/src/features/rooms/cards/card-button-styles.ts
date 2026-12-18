import { cn } from "@/lib/cn";

/** Shared by CardButton and submit buttons owned by embedded forms. */
export function cardButtonClassName(
  tone: "primary" | "subtle",
  inline = false,
) {
  return cn(
    inline ? "card-inline-action" : "card-action",
    tone === "primary" ? "card-primary" : "card-secondary",
  );
}
