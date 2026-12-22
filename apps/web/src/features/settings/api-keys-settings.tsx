import { Tick02Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { COMPOSIO_LOGO_URL } from "@/features/apps/app-icon-registry";
import { AppLogo, AppLogoTile } from "@/features/apps/app-logo";
import { externalAppsQueryOptions } from "@/features/apps/connected-apps-queries";
import { ComposioKeyDialog } from "@/features/apps/provider-key-form";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { accountSettingsMessages } from "./account-settings.messages";
import { SettingRow, SettingsCard } from "./settings-ui";

/** The connector provider key on Settings › Third party; voice providers are managed in Voice settings. */
export function ApiKeysSettings() {
  const t = useT();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [keySaved, setKeySaved] = useState(false);
  function open() {
    setKeySaved(false);
    setDialogOpen(true);
  }

  return (
    // The page heading names the list, so it carries no heading.
    <section
      aria-label={t(accountSettingsMessages.apiKeys)}
      className="flex flex-col gap-3"
    >
      <SettingsCard>
        <ComposioKeyRow onOpen={open} />
      </SettingsCard>

      {keySaved ? (
        <p
          className="flex items-center gap-2 text-sm text-app-success"
          role="status"
        >
          <Icon icon={Tick02Icon} size={16} />
          {t(accountSettingsMessages.providerKeySaved, {
            provider: "Composio",
          })}
        </p>
      ) : null}

      {dialogOpen ? (
        <ComposioKeyDialog
          onClose={() => setDialogOpen(false)}
          onSaved={() => {
            setKeySaved(true);
            setDialogOpen(false);
          }}
          title={
            <span className="flex items-center gap-2.5">
              <AppLogoTile
                appKey="composio"
                name="Composio"
                small
                url={COMPOSIO_LOGO_URL}
              />
              {t(accountSettingsMessages.providerKey, { provider: "Composio" })}
            </span>
          }
        />
      ) : null}
    </section>
  );
}

/** Shared provider API key row used across Settings › Third party and Settings › Voice. */
export function ProviderKeySettingRow({
  appKey,
  canSave,
  dataProvider,
  detail,
  footer,
  label,
  logoUrl,
  name,
  onOpen,
  selector,
  source,
}: {
  appKey?: string;
  canSave: boolean;
  dataProvider?: string;
  detail: string;
  footer?: ReactNode;
  label?: ReactNode;
  logoUrl?: string;
  name: string;
  onOpen: () => void;
  selector?: ReactNode;
  source?: "environment" | "stored" | "none";
}) {
  const t = useT();
  return (
    <SettingRow
      className={selector ? "relative" : undefined}
      data-voice-provider-key={dataProvider}
      description={detail}
      footer={footer}
      label={label ?? name}
      leading={<AppLogo appKey={appKey} name={name} url={logoUrl} />}
      selector={selector}
    >
      {canSave ? (
        <Button
          className={selector ? "z-10" : undefined}
          onClick={onOpen}
          size="compact"
          tone="subtle"
        >
          {source === "stored"
            ? t(accountSettingsMessages.replaceKey)
            : t(accountSettingsMessages.addKey)}
        </Button>
      ) : null}
    </SettingRow>
  );
}

function ComposioKeyRow({ onOpen }: { onOpen: () => void }) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const catalog = useQuery(externalAppsQueryOptions(client));
  const key = catalog.data?.provider_key;
  const detail = t(
    key?.source === "environment"
      ? accountSettingsMessages.composioDetailFromEnvironment
      : key?.can_save === false
        ? accountSettingsMessages.composioDetailCannotSave
        : accountSettingsMessages.composioDetail,
  );
  return (
    <ProviderKeySettingRow
      appKey="composio"
      canSave={Boolean(key?.can_save)}
      detail={detail}
      logoUrl={COMPOSIO_LOGO_URL}
      name="Composio"
      onOpen={onOpen}
      source={key?.source}
    />
  );
}
