import { AppLogo } from "@/features/apps/app-logo";

import { connectedAppDisplayName } from "./connected-app-names";

/**
 * Renders the single canonical brand logo (and shared offline fallback) for
 * any connected app or provider inside Room cards and 40px receipts, keeping
 * icons 1:1 identical with Connectors and Settings.
 */
export function ConnectedAppIcon({
  appKey,
  className,
  logoUrl,
  size = 14,
}: {
  appKey?: string | null;
  className?: string;
  logoUrl?: string;
  size?: number;
}) {
  const logoSize = size >= 20 ? "card" : size >= 16 ? "receipt" : "sm";
  const name =
    appKey === "composio" ? "Composio" : connectedAppDisplayName(appKey);
  return (
    <AppLogo
      appKey={appKey}
      className={className}
      name={name}
      size={logoSize}
      url={logoUrl}
    />
  );
}
