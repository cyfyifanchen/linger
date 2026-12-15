import { Spinner } from "@/components/ui/spinner";
import {
  ConnectionButton,
  ConnectionCard,
} from "@/features/apps/connection-card";
import {
  ArrowRight01Icon,
  PlugSocketIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { computersMessages } from "@/features/local-computer/computers.messages";
import {
  hasAcpRuntimeCapability,
  needsRuntimeSetup,
  resolvePluginCapabilities,
} from "@/features/local-computer/local-plugin";
import { PluginLogo } from "@/features/local-computer/local-plugin-brand";
import { SettingRow, SettingsSection } from "@/features/settings/settings-ui";
import type {
  TeamHubLocalComputerPlugin,
  TeamHubPluginConnector,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { pluginsMessages } from "./plugins.messages";

interface PluginProps {
  disabled: boolean;
  plugin: TeamHubLocalComputerPlugin;
  onConfigure: () => void;
  onAuthorize: (id: string) => void;
}

function pluginCategory(plugin: TeamHubLocalComputerPlugin, t: Translate) {
  return resolvePluginCapabilities(plugin)
    .map((id) => t(pluginsMessages[id]))
    .join(" · ");
}

function authorizationAction(connector: TeamHubPluginConnector) {
  switch (connector.authorization) {
    case "required":
      return connector.transport === "http"
        ? pluginsMessages.connect
        : pluginsMessages.authorize;
    case "partial":
      return pluginsMessages.grantAccess;
    case "failed":
      return pluginsMessages.retryAuthorization;
    case "ready":
      return pluginsMessages.signInAgain;
  }
}

function pluginIssue(plugin: TeamHubLocalComputerPlugin) {
  if (plugin.enabled) {
    if (plugin.connectors?.some((c) => c.authorization === "pending"))
      return pluginsMessages.waiting;
    if (plugin.connectors?.some((c) => c.authorization === "failed"))
      return pluginsMessages.authorizationFailed;
    if (
      plugin.connectors?.some((c) => c.authorization === "partial") &&
      plugin.status === "ready"
    )
      return pluginsMessages.partialAccess;
  }
  return !plugin.enabled
    ? null
    : plugin.status === "authentication_required"
      ? plugin.allowed_env.some((field) => field.required && field.secret)
        ? pluginsMessages.statusApiKeyRequired
        : pluginsMessages.statusSignInRequired
      : !plugin.installed
        ? pluginsMessages.statusNotInstalled
        : plugin.status !== "ready" ||
            plugin.connectors?.some((c) => c.status !== "ready")
          ? pluginsMessages.statusNeedsAttention
          : null;
}

function PluginIcon({
  plugin,
  large = false,
}: {
  plugin: TeamHubLocalComputerPlugin;
  large?: boolean;
}) {
  return (
    <span
      className={cn(
        "flex shrink-0 items-center justify-center border border-border",
        large ? "size-15 rounded-2xl" : "size-9 rounded-[10px]",
      )}
    >
      {plugin.icon_svg || hasAcpRuntimeCapability(plugin) ? (
        <PluginLogo iconSvg={plugin.icon_svg} size={large ? 42 : 25} />
      ) : (
        <Icon
          icon={
            resolvePluginCapabilities(plugin).includes("connector")
              ? PlugSocketIcon
              : SparklesIcon
          }
          size={large ? 34 : 20}
        />
      )}
    </span>
  );
}

export function PluginRow({
  plugin,
  search,
  disabled,
  onConfigure,
  onAuthorize,
  onToggle,
}: PluginProps & { search: string; onToggle: (enabled: boolean) => void }) {
  const t = useT();
  const issue = pluginIssue(plugin);
  const connector =
    plugin.enabled && plugin.connectors?.length === 1
      ? plugin.connectors[0]
      : undefined;
  const action =
    connector && connector.authorization !== "ready"
      ? authorizationAction(connector)
      : undefined;
  const subtitle = issue ? t(issue) : pluginCategory(plugin, t);
  return (
    <li className="group relative flex items-center gap-3 py-3.5">
      <Link
        aria-label={plugin.name}
        aria-description={subtitle}
        className="flex min-w-0 flex-1 items-center gap-3 after:absolute after:inset-0 after:rounded-lg hover:after:bg-muted/40 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-ring"
        to={{ search }}
      >
        <PluginIcon plugin={plugin} />
        <span className="min-w-0">
          <span className="block text-sm font-medium [overflow-wrap:anywhere]">
            {plugin.name}
          </span>
          <span
            className={cn(
              "block text-xs",
              issue &&
                issue !== pluginsMessages.waiting &&
                issue !== pluginsMessages.partialAccess
                ? "text-app-danger"
                : "text-muted-foreground",
            )}
          >
            {subtitle}
          </span>
        </span>
      </Link>
      {connector && action ? (
        <ConnectionButton
          disabled={disabled}
          onClick={() => onAuthorize(connector.id)}
        >
          {t(action)}
        </ConnectionButton>
      ) : null}
      {needsRuntimeSetup(plugin) ? (
        <Button size="compact" disabled={disabled} onClick={onConfigure}>
          {t(
            plugin.enabled
              ? computersMessages.acpConfigure
              : computersMessages.setUp,
          )}
        </Button>
      ) : (
        <input
          aria-label={t(pluginsMessages.enableAria, { name: plugin.name })}
          checked={plugin.enabled}
          className="agent-connector-switch"
          disabled={disabled}
          onChange={(event) => onToggle(event.target.checked)}
          role="switch"
          type="checkbox"
        />
      )}
      <Icon
        icon={ArrowRight01Icon}
        className="pointer-events-none shrink-0 text-muted-foreground/70 group-hover:text-foreground"
        size={14}
      />
    </li>
  );
}

export function PluginDetails({
  disabled,
  plugin,
  onConfigure,
  onAuthorize,
  onUninstall,
  onDisconnect,
}: PluginProps & {
  onUninstall: () => void;
  onDisconnect: (id: string) => void;
}) {
  const t = useT();
  const [confirming, setConfirming] = useState(false);
  const issue = pluginIssue(plugin);
  const canConfigure =
    plugin.allowed_env.length > 0 ||
    Boolean(plugin.docs_url) ||
    (Boolean(plugin.install_hint) &&
      !plugin.connectors?.some((c) => c.authorization)) ||
    hasAcpRuntimeCapability(plugin);

  const about = [
    [t(pluginsMessages.category), pluginCategory(plugin, t)],
    [t(pluginsMessages.version), plugin.plugin_version],
    [
      t(pluginsMessages.runtimeVersion),
      hasAcpRuntimeCapability(plugin) &&
      plugin.version !== plugin.plugin_version
        ? plugin.version
        : undefined,
    ],
    [
      t(pluginsMessages.source),
      t(
        plugin.source === "local"
          ? pluginsMessages.local
          : pluginsMessages.builtin,
      ),
    ],
  ];
  return (
    <>
      <header className="flex flex-wrap items-center gap-3 [overflow-wrap:anywhere]">
        <PluginIcon plugin={plugin} large />
        <div className="min-w-0 flex-1 basis-52">
          <h1 className="break-words text-xl font-medium">{plugin.name}</h1>
          {plugin.description?.trim() ? (
            <p className="mt-1 break-words text-[13px] text-muted-foreground">
              {plugin.description}
            </p>
          ) : null}
          {issue ? (
            <p
              className={cn(
                "mt-1 text-xs",
                issue === pluginsMessages.waiting ||
                  issue === pluginsMessages.partialAccess
                  ? "text-muted-foreground"
                  : "text-app-danger",
              )}
            >
              {t(issue)}
            </p>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          {canConfigure ? (
            <Button disabled={disabled} onClick={onConfigure}>
              {t(
                needsRuntimeSetup(plugin) && !plugin.enabled
                  ? computersMessages.setUp
                  : pluginsMessages.configureButton,
              )}
            </Button>
          ) : null}
          <Button
            aria-label={t(pluginsMessages.uninstallAria, { name: plugin.name })}
            disabled={disabled}
            tone="danger"
            data-voice-risk="confirm"
            onClick={() => setConfirming(true)}
          >
            {t(pluginsMessages.uninstall)}
          </Button>
        </div>
      </header>
      {plugin.connectors?.length ? (
        <SettingsSection title={t(pluginsMessages.connectorSection)}>
          <div className="grid gap-2">
            {plugin.connectors.map((connector) => {
              const action = plugin.enabled && authorizationAction(connector);
              const pending = connector.authorization === "pending";
              return (
                <ConnectionCard
                  key={connector.id}
                  icon={<PluginLogo iconSvg={plugin.icon_svg} size={36} />}
                  name={connector.name}
                  description={
                    pending
                      ? t(pluginsMessages.waiting)
                      : connector.description?.trim() !==
                          plugin.description?.trim()
                        ? connector.description
                        : undefined
                  }
                >
                  {plugin.enabled &&
                  connector.transport === "http" &&
                  connector.authorization === "ready" ? (
                    <Button
                      size="compact"
                      disabled={disabled}
                      onClick={() => onDisconnect(connector.id)}
                    >
                      {t(pluginsMessages.disconnectLocal)}
                    </Button>
                  ) : null}
                  {action ? (
                    <ConnectionButton
                      disabled={disabled}
                      onClick={() => onAuthorize(connector.id)}
                    >
                      {t(action)}
                    </ConnectionButton>
                  ) : pending ? (
                    <Spinner size={16} />
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      {connector.transport}
                    </span>
                  )}
                </ConnectionCard>
              );
            })}
          </div>
        </SettingsSection>
      ) : null}
      {plugin.skills?.length ? (
        <SettingsSection title={t(pluginsMessages.skillsSection)}>
          <div className="divide-y divide-border border-t border-border">
            {plugin.skills.map((skill) => (
              <SettingRow
                key={skill.name}
                className="px-0 [overflow-wrap:anywhere]"
                leading={<Icon icon={SparklesIcon} size={20} />}
                label={"/" + skill.name}
                description={
                  skill.description.trim() !== plugin.description?.trim()
                    ? skill.description
                    : undefined
                }
              />
            ))}
          </div>
        </SettingsSection>
      ) : null}
      <SettingsSection title={t(pluginsMessages.about)}>
        <dl className="divide-y divide-border border-t border-border text-sm">
          {about.map(([label, value]) =>
            value ? (
              <div
                key={label}
                className="grid grid-cols-[minmax(6rem,25%)_1fr] gap-3 py-3.5"
              >
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="min-w-0 break-words">{value}</dd>
              </div>
            ) : null,
          )}
        </dl>
      </SettingsSection>
      {confirming ? (
        <ModalDialog
          size="sm"
          title={t(pluginsMessages.uninstallAria, { name: plugin.name })}
          onClose={() => setConfirming(false)}
          footer={
            <>
              <Button onClick={() => setConfirming(false)}>
                {t(commonMessages.cancel)}
              </Button>
              <Button
                tone="danger"
                data-voice-risk="confirm"
                disabled={disabled}
                onClick={() => {
                  setConfirming(false);
                  onUninstall();
                }}
              >
                {t(pluginsMessages.uninstall)}
              </Button>
            </>
          }
        >
          <p className="px-5 py-3 text-sm text-muted-foreground">
            {t(pluginsMessages.uninstallNotice)}
          </p>
        </ModalDialog>
      ) : null}
    </>
  );
}
