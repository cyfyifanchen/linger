import {
  ArrowRight01Icon,
  PlugSocketIcon,
  PlusSignIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowText,
} from "@/components/ui/settings-group";
import { PluginLogo } from "@/features/local-computer/local-plugin-brand";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { tenantAgentsQueryOptions } from "@/features/rooms/room-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubExternalApp,
  TeamHubExternalConnection,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { AppLogo } from "./app-logo";
import {
  establishedExternalConnections,
  accountIdentityText,
} from "./connection-state";
import {
  externalAppsQueryOptions,
  externalConnectionsQueryOptions,
  externalConnectionAgentAccessQueryKey,
  externalConnectionAgentAccessQueryOptions,
} from "./connected-apps-queries";
import { connectorMessages as m } from "./connectors.messages";

export function AgentConnectors({
  agentActorId,
  tenantId,
}: {
  agentActorId: string;
  tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const apps = useQuery(externalAppsQueryOptions(client));
  const connections = useQuery(externalConnectionsQueryOptions(client));
  const agents = useQuery(tenantAgentsQueryOptions(client, tenantId));
  const agentRegistration = agents.data?.items.find(
    (item) => item.actor.id === agentActorId,
  );
  const computerId =
    agentRegistration?.runtime.placement?.type === "local"
      ? agentRegistration.runtime.placement.computer_id
      : undefined;
  const computers = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: Boolean(computerId),
  });
  const agentComputer = computers.data?.items.find(
    (item) => item.computer_id === computerId,
  );
  const pluginConnectors = (agentComputer?.local_plugins ?? [])
    .filter((plugin) => plugin.enabled)
    .flatMap((plugin) =>
      (plugin.connectors ?? []).map((connector) => ({
        connector,
        plugin,
      })),
    );
  const groupLabel = t(m.agentAccounts);
  if (apps.isPending || connections.isPending)
    return (
      <SettingsGroup ariaLabel={groupLabel}>
        <SettingsRow icon={<Icon icon={PlugSocketIcon} size={16} />}>
          <p className="flex-1 text-[14px] text-muted-foreground" role="status">
            {t(m.loadingConnectors)}
          </p>
        </SettingsRow>
      </SettingsGroup>
    );
  if (apps.error || connections.error)
    return (
      <SettingsGroup ariaLabel={groupLabel}>
        <SettingsRow icon={<Icon icon={PlugSocketIcon} size={16} />}>
          <p
            className="min-w-0 flex-1 text-[14px] text-app-danger"
            role="alert"
          >
            {apps.error?.message ?? connections.error?.message}
          </p>
          <Button
            size="compact"
            onClick={() =>
              void Promise.all([apps.refetch(), connections.refetch()])
            }
          >
            <Icon icon={RefreshIcon} size={14} />
            {t(commonMessages.retry)}
          </Button>
        </SettingsRow>
      </SettingsGroup>
    );
  const visible = establishedExternalConnections(
    connections.data?.connections ?? [],
  );
  const connected = (apps.data?.apps ?? []).flatMap((app) => {
    if (!app.capabilities.includes("agent_tools")) return [];
    const accounts = visible.filter(
      (connection) => connection.provider === app.key,
    );
    return accounts.length ? [{ app, accounts }] : [];
  });
  const appsPath = `/t/${tenantId}/apps`;
  return (
    <div className="flex flex-col gap-5">
      {agentComputer && pluginConnectors.length > 0 ? (
        <SettingsGroup
          ariaLabel={t(m.agentPluginConnectors, {
            computer: agentComputer.display_name,
          })}
          label={t(m.agentPluginConnectors, {
            computer: agentComputer.display_name,
          })}
        >
          {pluginConnectors.map(({ connector, plugin }) => {
            const ready =
              agentComputer.status === "online" && connector.status === "ready";
            const statusText = ready
              ? connector.tool_names.length > 0
                ? t(m.pluginConnectorReadyWithTools, {
                    computer: agentComputer.display_name,
                    count: connector.tool_names.length,
                  })
                : t(m.pluginConnectorReady, {
                    computer: agentComputer.display_name,
                  })
              : connector.status === "authentication_required"
                ? t(m.pluginConnectorAuthRequired, {
                    computer: agentComputer.display_name,
                  })
                : t(m.pluginConnectorNeedsAttention, {
                    computer: agentComputer.display_name,
                  });
            return (
              <SettingsRow
                icon={
                  <PluginLogo
                    active={ready}
                    iconSvg={plugin.icon_svg}
                    size={20}
                  />
                }
                key={`${plugin.id}:${connector.id}`}
              >
                <SettingsRowText
                  description={statusText}
                  muted={!ready}
                  title={connector.name}
                />
                <Link
                  className="shrink-0 text-xs font-medium text-app-link hover:underline"
                  to={`/t/${tenantId}/settings/plugins?computer=${encodeURIComponent(
                    agentComputer.computer_id,
                  )}`}
                >
                  {t(m.manage)}
                </Link>
              </SettingsRow>
            );
          })}
        </SettingsGroup>
      ) : null}
      <SettingsGroup ariaLabel={groupLabel}>
        {connected.length ? (
          connected.map(({ app, accounts }) => (
            <section key={app.key} aria-label={app.display_name}>
              {accounts.map((connection) => (
                <AgentConnectionAccess
                  key={connection.id}
                  agentActorId={agentActorId}
                  app={app}
                  connection={connection}
                  managePath={`${appsPath}?app=${app.key}`}
                  tenantId={tenantId}
                />
              ))}
            </section>
          ))
        ) : (
          <SettingsRow icon={<Icon icon={PlugSocketIcon} size={16} />}>
            <SettingsRowText muted title={t(m.noConnectedAccounts)} />
          </SettingsRow>
        )}
      </SettingsGroup>
      <SettingsGroup>
        <Link
          to={appsPath}
          className="block transition-colors duration-150 hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none"
        >
          <SettingsRow icon={<Icon icon={PlusSignIcon} size={16} />}>
            <span className="flex-1 text-[14px] font-medium text-foreground">
              {t(m.connectAnotherApp)}
            </span>
            <Icon
              className="text-muted-foreground/70"
              icon={ArrowRight01Icon}
              size={14}
            />
          </SettingsRow>
        </Link>
      </SettingsGroup>
    </div>
  );
}

function AgentConnectionAccess({
  agentActorId,
  app,
  connection,
  managePath,
  tenantId,
}: {
  agentActorId: string;
  app: TeamHubExternalApp;
  connection: TeamHubExternalConnection;
  managePath: string;
  tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const access = useQuery({
    ...externalConnectionAgentAccessQueryOptions(client, connection.id),
    enabled: connection.status === "active",
  });
  const update = useMutation({
    mutationFn: (granted: boolean) =>
      client.setExternalConnectionAgentAccess(
        connection.id,
        agentActorId,
        granted,
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: externalConnectionAgentAccessQueryKey(connection.id),
      });
    },
  });
  const agent = access.data?.agents.find(
    (item) =>
      item.agent_actor_id === agentActorId && item.tenant_id === tenantId,
  );
  const inactive = connection.status !== "active";
  const failure = update.error ?? access.error;
  const description = failure ? (
    <span className="text-app-danger" role="alert">
      {failure.message}
    </span>
  ) : inactive ? (
    <span
      className={connection.status === "pending" ? "town-shimmer-text" : ""}
    >
      {t(
        connection.status === "pending"
          ? m.connectionPending
          : m.connectionNeedsAttention,
      )}
    </span>
  ) : access.data && !agent ? (
    t(m.accessUnavailable)
  ) : (
    accountIdentityText(connection.provider, connection.identity_label, t)
  );
  return (
    <SettingsRow
      icon={
        <AppLogo name={app.display_name} size="profile" url={app.logo_url} />
      }
    >
      <SettingsRowText
        description={description}
        muted={inactive}
        title={app.display_name}
      />
      {inactive ? (
        <Link
          className="shrink-0 text-xs font-medium text-app-link hover:underline"
          to={managePath}
        >
          {t(m.manage)}
        </Link>
      ) : access.isPending ? (
        <span className="shrink-0 text-xs text-muted-foreground" role="status">
          {t(m.loadingAccess)}
        </span>
      ) : access.error ? (
        <Button size="compact" onClick={() => void access.refetch()}>
          {t(m.retryAccess)}
        </Button>
      ) : (
        <input
          type="checkbox"
          role="switch"
          aria-label={t(m.allowAgentAccess, {
            account: connection.identity_label || connection.provider,
          })}
          checked={agent?.granted ?? false}
          disabled={!agent || update.isPending}
          onChange={(event) => update.mutate(event.target.checked)}
          className="agent-connector-switch"
        />
      )}
    </SettingsRow>
  );
}
