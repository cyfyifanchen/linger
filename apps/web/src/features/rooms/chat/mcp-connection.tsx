import { Tick02Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "react-router";

import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { PluginLogo } from "@/features/local-computer/local-plugin-brand";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { configureLocalComputerPlugin } from "@/features/local-computer/local-plugin-api";
import { pluginsMessages } from "@/features/plugins/plugins.messages";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { ConnectionCard, ConnectionButton } from "../cards/connection-card";
import { chatMessages } from "./chat.messages";

interface Target {
  computerId: string;
  pluginId: string;
  connectorId: string;
  fingerprint: string;
}

// A message is only a pointer. Resolve the name, availability and permission
// from the viewer's Computers, never from Agent-supplied text or a login URL.
export default function MCPConnection({
  computerId,
  pluginId,
  connectorId,
  fingerprint,
}: Target) {
  const t = useT();
  const { tenantId = "" } = useParams();
  const { client } = useTeamHubRuntime();
  const cache = useQueryClient();
  const options = localComputersQueryOptions(client, tenantId);
  const inventory = useQuery({
    ...options,
    enabled: !!tenantId,
    refetchInterval: (query) =>
      query.state.data?.items
        .find((c) => c.computer_id === computerId)
        ?.local_plugins?.find((p) => p.id === pluginId)
        ?.connectors?.some(
          (c) => c.id === connectorId && c.authorization === "pending",
        )
        ? 2500
        : false,
  });
  const computer = inventory.data?.items.find(
    (c) => c.computer_id === computerId,
  );
  const plugin = computer?.local_plugins?.find(
    (p) => p.id === pluginId && p.enabled && p.fingerprint === fingerprint,
  );
  const connector = plugin?.connectors?.find(
    (c) => c.id === connectorId && c.transport === "http",
  );
  const request = useMutation({
    mutationFn: () =>
      configureLocalComputerPlugin(client, tenantId, computerId, pluginId, {
        fingerprint,
        authorize_connector: connectorId,
      }),
    onSettled: () => cache.invalidateQueries({ queryKey: options.queryKey }),
  });
  if (inventory.isLoading) return <Spinner size={16} />;
  if (!plugin || !connector?.authorization || !computer) {
    return <span>{t(pluginsMessages.connectionUnavailable)}</span>;
  }
  const pending = request.isPending || connector.authorization === "pending";
  const failed = request.isError || connector.authorization === "failed";
  const connected = connector.authorization === "ready";
  const offline = computer.status !== "online";
  const description = offline
    ? t(pluginsMessages.connectionUnavailable)
    : pending
      ? t(pluginsMessages.waiting)
      : failed && !connected
        ? t(pluginsMessages.authorizationFailed)
        : connector.description?.trim() || plugin.description?.trim();
  const target = computer.display_name;
  const action = t(
    failed ? pluginsMessages.retryAuthorization : pluginsMessages.connect,
  );
  const label = failed
    ? action
    : t(chatMessages.connectApp, { app: connector.name });
  return (
    <ConnectionCard
      icon={
        <PluginLogo
          iconSvg={plugin.icon_svg}
          size={36}
          className={
            plugin.icon_svg
              ? "[[data-theme=dark]_&]:rounded-[24%] [[data-theme=dark]_&]:bg-white [[data-theme=dark]_&]:p-0.5"
              : undefined
          }
        />
      }
      name={connector.name}
      description={
        inventory.data?.items.length === 1 && !offline
          ? description || target
          : [target, description].filter(Boolean).join(" · ")
      }
    >
      {offline ? null : connected ? (
        <span
          role="status"
          className="mr-1 flex items-center text-muted-foreground"
        >
          <Icon icon={Tick02Icon} size={19} />
          <span className="sr-only">
            {t(pluginsMessages.connected, { app: connector.name })}
          </span>
        </span>
      ) : pending ? (
        <span
          className="flex h-7 w-12 items-center justify-center text-muted-foreground"
          role="status"
          aria-label={t(pluginsMessages.waiting)}
        >
          <Spinner size={16} />
        </span>
      ) : (
        <ConnectionButton
          aria-label={`${label} · ${target}`}
          title={target}
          onClick={() => request.mutate()}
        >
          {action}
        </ConnectionButton>
      )}
    </ConnectionCard>
  );
}
