import { cn } from "@/lib/cn";

import acpFallbackLogo from "./runtime-logos/acp.svg";

/**
 * Encodes a sanitized static SVG string into an isolated `data:image/svg+xml`
 * URL safe for `<img src>` (which never executes scripts or external fetches).
 */
export function sanitizeClientSvgDataUrl(
  iconSvg: string | undefined | null,
): string | undefined {
  if (typeof iconSvg !== "string") return undefined;
  const trimmed = iconSvg.trim();
  if (trimmed.length === 0 || trimmed.length > 16_384) return undefined;
  const lower = trimmed.toLowerCase();
  if (
    !lower.startsWith("<svg") ||
    !lower.endsWith("</svg>") ||
    lower.includes("<script") ||
    lower.includes("<foreignobject") ||
    lower.includes("javascript:") ||
    /\bon[a-z]+\s*=/iu.test(trimmed)
  ) {
    return undefined;
  }
  return `data:image/svg+xml;utf8,${encodeURIComponent(trimmed)}`;
}

export function PluginLogo({
  active = true,
  className,
  iconSvg,
  size = 18,
}: {
  active?: boolean;
  className?: string;
  iconSvg?: string | null;
  size?: number;
}) {
  const src = sanitizeClientSvgDataUrl(iconSvg) ?? acpFallbackLogo;
  return (
    <img
      alt=""
      aria-hidden
      className={cn(
        "shrink-0 object-contain transition-[filter,opacity] duration-150",
        src === acpFallbackLogo
          ? "[[data-theme=dark]_&]:invert"
          : "[[data-theme=dark]_&]:rounded-[24%] [[data-theme=dark]_&]:bg-white [[data-theme=dark]_&]:p-0.5",
        !active && "opacity-45 grayscale",
        className,
      )}
      height={size}
      src={src}
      width={size}
    />
  );
}
