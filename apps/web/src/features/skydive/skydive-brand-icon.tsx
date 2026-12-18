import { cn } from "@/lib/cn";

/** Official Linger Skydive parachute-cursor brand mark. */
export function SkydiveBrandIcon({
  className = "size-4 rounded-[4px]",
  decorative = true,
}: {
  className?: string;
  decorative?: boolean;
}) {
  return (
    <img
      alt={decorative ? "" : "Linger Skydive"}
      aria-hidden={decorative || undefined}
      className={cn("shrink-0 object-cover select-none", className)}
      draggable={false}
      src="/skydive-logo.png"
    />
  );
}
