import {
  AiChipIcon,
  BubbleChatIcon,
  Key01Icon,
  LaptopIcon,
  Mic01Icon,
  SmartPhone01Icon,
  UserIcon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { Suspense, type ReactNode } from "react";
import { NavLink, Outlet, useLocation } from "react-router";

import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { hasSkydiveBridge } from "@/features/skydive/skydive-bridge";
import { SkydiveBrandIcon } from "@/features/skydive/skydive-brand-icon";
import { skydiveMessages } from "@/features/skydive/skydive.messages";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { pairedPhonesQueryOptions } from "./phone-queries";
import { settingsMessages } from "./settings.messages";

/** Settings is a page in the Space shell: its own grouped sections beside the rail. */
export function SettingsLayout() {
  const { pathname } = useLocation();
  const { client } = useTeamHubRuntime();
  const t = useT();

  const phones = useQuery({
    ...pairedPhonesQueryOptions(client),
    retry: false,
  });

  const phoneCount = phones.data?.items.length;

  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      <aside
        aria-label={t(settingsMessages.navigation)}
        className="flex shrink-0 flex-col border-border px-3 py-4 md:w-[228px] md:border-r"
      >
        <div className="flex items-center px-2 pt-0.5 pb-3.5">
          <h1 className="text-lg">{t(settingsMessages.title)}</h1>
        </div>
        <nav
          aria-label={t(settingsMessages.sections)}
          className="workspace-scrollbar flex min-h-0 flex-1 flex-wrap gap-1 md:flex-col md:flex-nowrap md:gap-3.5 md:overflow-y-auto"
        >
          <div className="contents md:flex md:flex-col md:gap-0.5">
            <SettingsLink
              icon={<Icon icon={UserIcon} size={14} />}
              label={t(settingsMessages.general)}
              to="general"
            />
          </div>

          <div className="contents md:flex md:flex-col md:gap-0.5">
            <div className="hidden px-2 pb-1 text-[11px] font-medium tracking-[0.02em] text-muted-foreground/75 md:block">
              {t(settingsMessages.groupDevices)}
            </div>
            <SettingsLink
              icon={<Icon icon={LaptopIcon} size={14} />}
              label={t(settingsMessages.computers)}
              to="computers"
            />
            <SettingsLink
              count={phoneCount}
              icon={<Icon icon={SmartPhone01Icon} size={14} />}
              label={t(settingsMessages.phones)}
              to="phones"
            />
            <SettingsLink
              icon={<Icon icon={BubbleChatIcon} size={14} />}
              label={t(settingsMessages.channels)}
              to="channels"
            />
          </div>

          <div className="contents md:flex md:flex-col md:gap-0.5">
            <div className="hidden px-2 pb-1 text-[11px] font-medium tracking-[0.02em] text-muted-foreground/75 md:block">
              {t(settingsMessages.groupAiAndVoice)}
            </div>
            <SettingsLink
              icon={<Icon icon={AiChipIcon} size={14} />}
              label={t(settingsMessages.models)}
              to="models"
            />
            <SettingsLink
              icon={<Icon icon={Mic01Icon} size={14} />}
              label={t(settingsMessages.voice)}
              to="voice"
            />
            <SettingsLink
              icon={<Icon icon={Key01Icon} size={14} />}
              label={t(settingsMessages.services)}
              to="services"
            />
            {hasSkydiveBridge() ? (
              <SettingsLink
                icon={<SkydiveBrandIcon className="size-4 rounded-[4px]" />}
                label={t(skydiveMessages.navLabel)}
                to="skydive"
              />
            ) : null}
          </div>
        </nav>
      </aside>
      {/* Positioned so absolute descendants (screen-reader text) clip here instead of
          stretching the window and letting the whole app scroll. */}
      <div className="workspace-content-viewport workspace-scrollbar relative min-h-0 min-w-0 flex-1 overflow-y-auto px-6 py-6 [scrollbar-gutter:stable] md:px-8">
        <Suspense
          fallback={
            <SettingsSectionLoading
              computers={pathname.endsWith("/settings/computers")}
            />
          }
        >
          <Outlet />
        </Suspense>
      </div>
    </div>
  );
}

function SettingsSectionLoading({ computers }: { computers: boolean }) {
  const t = useT();
  const label = t(
    computers
      ? settingsMessages.loadingComputers
      : settingsMessages.loadingContent,
  );
  return (
    <div
      aria-busy="true"
      aria-label={label}
      className="mx-auto w-full max-w-(--app-settings-width) space-y-4"
      role="status"
    >
      <span className="sr-only">{label}...</span>
      <Skeleton className="h-6 w-40" />
      <Skeleton className="h-40 w-full" />
    </div>
  );
}

function SettingsLink({
  count,
  icon,
  label,
  to,
}: {
  count?: number;
  icon: ReactNode;
  label: string;
  to: string;
}) {
  return (
    <NavLink
      className={({ isActive }) =>
        `flex h-[33px] shrink-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-[13px] transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none md:gap-2 md:text-sm ${
          isActive
            ? "bg-muted font-medium text-foreground"
            : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
        }`
      }
      // Like native macOS, a mouse click leaves no focus on the link, so a
      // later modifier key press cannot paint a focus ring on it; Tab still
      // focuses. Blurring after the click keeps the previous field's blur
      // (and its save) intact.
      onClick={(event) => {
        if (event.detail > 0) event.currentTarget.blur();
      }}
      replace
      to={to}
    >
      {icon}
      <span className="truncate">{label}</span>
      {count !== undefined && count > 0 ? (
        <span
          aria-hidden="true"
          className="ml-auto hidden text-xs text-muted-foreground/75 tabular-nums md:inline"
        >
          {count}
        </span>
      ) : null}
    </NavLink>
  );
}
