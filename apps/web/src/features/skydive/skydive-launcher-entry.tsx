import { lazy, Suspense } from "react";

import { hasSkydiveBridge } from "./skydive-bridge";

const LazySkydiveLauncherRuntime = lazy(
  () => import("./skydive-launcher-runtime"),
);

/**
 * Lazy-loaded Skydive launcher entry mounted beside `<DesktopUpdateEntry />`
 * in the left Space Rail. Returns null in browsers without fetching any
 * Skydive UI or CSS chunk.
 */
export function SkydiveLauncherEntry({ tenantId }: { tenantId: string }) {
  if (!hasSkydiveBridge()) return null;
  return (
    <Suspense fallback={null}>
      <LazySkydiveLauncherRuntime tenantId={tenantId} />
    </Suspense>
  );
}
