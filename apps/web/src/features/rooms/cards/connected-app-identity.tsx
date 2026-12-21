import {
  AiImageIcon,
  Calendar03Icon,
  CalendarCheckIn01Icon,
  Folder01Icon,
  GameController03Icon,
  GithubIcon,
  Megaphone01Icon,
  Mail01Icon,
  SlackIcon,
  Note01Icon,
  PaintBrush01Icon,
  Plug01Icon,
  SparklesIcon,
  Task01Icon,
  Video01Icon,
} from "@hugeicons/core-free-icons";

import { Icon, type IconSvgElement } from "@/components/ui/icon";
import type { TeamHubExternalAppKey } from "@/features/teamhub/teamhub-types";

import { ChannelBrandIcon } from "../channel-icon";
import { isConnectedAppKey } from "./connected-app-names";

const APP_ICONS: Record<TeamHubExternalAppKey, IconSvgElement | string> = {
  calendly: CalendarCheckIn01Icon,
  canva: PaintBrush01Icon,
  discord: GameController03Icon,
  facebook: Megaphone01Icon,
  fal_ai: SparklesIcon,
  feishu_mail: Mail01Icon,
  figma: PaintBrush01Icon,
  github: GithubIcon,
  gmail: "/card-logos/gmail.svg",
  google_calendar: "/card-logos/google_calendar.svg",
  google_meet: Video01Icon,
  googledrive: Folder01Icon,
  granola: Note01Icon,
  higgsfield: AiImageIcon,
  linear: Task01Icon,
  notion: "/card-logos/notion.svg",
  outlook: "/card-logos/outlook.svg",
  outlook_calendar: Calendar03Icon,
  slack: SlackIcon,
};

export function ConnectedAppIcon({
  appKey,
  className,
  size = 14,
}: {
  appKey?: string | null;
  className?: string;
  size?: number;
}) {
  if (appKey === "wechat") {
    return (
      <ChannelBrandIcon channel="wechat" className={className} size={size} />
    );
  }
  const icon =
    appKey && isConnectedAppKey(appKey)
      ? (APP_ICONS[appKey] ?? Plug01Icon)
      : Plug01Icon;
  if (typeof icon === "string") {
    return (
      <img alt="" className={className} width={size} height={size} src={icon} />
    );
  }
  return <Icon className={className} icon={icon} size={size} />;
}
