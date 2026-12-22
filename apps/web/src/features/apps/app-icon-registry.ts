import {
  AiImageIcon,
  Calendar03Icon,
  CalendarCheckIn01Icon,
  Folder01Icon,
  GameController03Icon,
  GithubIcon,
  Key01Icon,
  Mail01Icon,
  Megaphone01Icon,
  Note01Icon,
  PaintBrush01Icon,
  SlackIcon,
  SparklesIcon,
  Task01Icon,
  Video01Icon,
} from "@hugeicons/core-free-icons";

import type { IconSvgElement } from "@/components/ui/icon";
import type { TeamHubExternalAppKey } from "@/features/teamhub/teamhub-types";

const COMPOSIO_LOGO_BASE = "https://logos.composio.dev/api/";

/** Official Composio brand logo, shared by Settings and Room key cards. */
export const COMPOSIO_LOGO_URL = `${COMPOSIO_LOGO_BASE}composio`;

/**
 * Maps curated app keys to their Composio logo toolkit slugs, matching
 * TeamHub's `apps/teamhub/internal/externalsource/managed_catalog.go`.
 * `feishu_mail` is self-authorized and has no Composio logo.
 */
const COMPOSIO_TOOLKIT_SLUGS: Partial<Record<TeamHubExternalAppKey, string>> = {
  calendly: "calendly",
  canva: "canva",
  discord: "discordbot",
  facebook: "facebook",
  fal_ai: "fal_ai",
  figma: "figma",
  github: "github",
  gmail: "gmail",
  google_calendar: "googlecalendar",
  google_meet: "googlemeet",
  googledrive: "googledrive",
  granola: "granola_mcp",
  higgsfield: "higgsfield_mcp",
  linear: "linear",
  notion: "notion",
  outlook: "outlook",
  outlook_calendar: "outlook",
  slack: "slack",
};

/**
 * Single shared vector fallback per app key, used identically by Connectors,
 * Settings, Profile, Room cards, and 40px receipts when an app has no remote
 * brand URL (e.g. Feishu Mail) or when a remote logo fails to load offline.
 */
const APP_FALLBACK_ICONS: Record<string, IconSvgElement> = {
  calendly: CalendarCheckIn01Icon,
  canva: PaintBrush01Icon,
  composio: Key01Icon,
  discord: GameController03Icon,
  facebook: Megaphone01Icon,
  fal_ai: SparklesIcon,
  feishu_mail: Mail01Icon,
  figma: PaintBrush01Icon,
  github: GithubIcon,
  gmail: Mail01Icon,
  google_calendar: Calendar03Icon,
  google_meet: Video01Icon,
  googledrive: Folder01Icon,
  granola: Note01Icon,
  higgsfield: AiImageIcon,
  linear: Task01Icon,
  notion: Note01Icon,
  outlook: Mail01Icon,
  outlook_calendar: Calendar03Icon,
  slack: SlackIcon,
};

/** Brand SVGs drawn in dark ink that need a light backing plate in dark mode. */
const DARK_INK_BRAND_KEYS = new Set(["github", "notion"]);

/**
 * Resolves the single canonical brand logo URL for an external app or provider.
 * A catalog-supplied `catalogLogoUrl` always takes precedence when present.
 */
export function externalAppLogoUrl(
  appKey?: string | null,
  catalogLogoUrl?: string | null,
): string | undefined {
  const explicit = catalogLogoUrl?.trim();
  if (explicit) return explicit;
  if (!appKey) return undefined;
  if (appKey === "composio") return COMPOSIO_LOGO_URL;
  const slug = COMPOSIO_TOOLKIT_SLUGS[appKey];
  return slug ? `${COMPOSIO_LOGO_BASE}${slug}` : undefined;
}

/** Returns the shared vector fallback icon for an app key, if registered. */
export function externalAppFallbackIcon(
  appKey?: string | null,
): IconSvgElement | undefined {
  if (!appKey) return undefined;
  return APP_FALLBACK_ICONS[appKey];
}

/** Whether the brand's remote SVG is drawn in dark ink and needs light backing on dark surfaces. */
export function isDarkInkBrandLogo(appKey?: string | null): boolean {
  return Boolean(appKey && DARK_INK_BRAND_KEYS.has(appKey));
}
