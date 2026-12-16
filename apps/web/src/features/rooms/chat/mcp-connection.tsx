import { Tick02Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useParams } from "react-router";

import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { PluginLogo } from "@/features/local-computer/local-plugin-brand";
import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import { configureLocalComputerPlugin } from "@/features/local-computer/local-plugin-api";
import {
  connectorAction,
  connectorLabels,
  connectorState,
} from "@/features/plugins/plugin-status";
import { pluginsMessages } from "@/features/plugins/plugins.messages";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubLocalComputer } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { ConnectionCard, ConnectionButton } from "../cards/connection-card";
import { chatMessages } from "./chat.messages";

interface Target {
  computer: TeamHubLocalComputer;
  pluginId: string;
  connectorId: string;
  fingerprint: string;
}

// A message is only a pointer. Resolve the name, availability and permission
// from the viewer's Computers, never from Agent-supplied text or a login URL.
export default function MCPConnection({
  computer,
  pluginId,
  connectorId,
  fingerprint,
}: Target) {
  const t = useT();
  const { tenantId = "" } = useParams();
  const { client } = useTeamHubRuntime();
  const cache = useQueryClient();
  const computerId = computer.computer_id;
  const plugin = computer.local_plugins?.find(
    (p) => p.id === pluginId && p.fingerprint === fingerprint,
  );
  const connector = plugin?.connectors?.find((c) => c.id === connectorId);
  const request = useMutation({
    mutationFn: () =>
      configureLocalComputerPlugin(client, tenantId, computerId, pluginId, {
        fingerprint,
        authorize_connector: connectorId,
      }),
    onSettled: () =>
      cache.invalidateQueries({ queryKey: localComputersQueryKey(tenantId) }),
  });
  if (!plugin || !connector) {
    return <span>{t(pluginsMessages.connectionUnavailable)}</span>;
  }
  const observed = connectorState(
    computer.status === "online",
    plugin,
    connector,
  );
  const state = connectorAction(observed, connector.transport)
    ? request.isPending
      ? "pending"
      : request.isError
        ? "failed"
        : observed
    : observed;
  const action = connectorAction(state, connector.transport);
  const description =
    state === "required" || state === "connected"
      ? connector.description?.trim() || plugin.description?.trim()
      : t(connectorLabels[state]);
  const target = computer.display_name;
  const label =
    state === "required"
      ? t(chatMessages.connectApp, { app: connector.name })
      : action && t(action);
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
      description={description || target}
    >
      {state === "connected" ? (
        <span
          role="status"
          className="mr-1 flex items-center text-muted-foreground"
        >
          <Icon icon={Tick02Icon} size={19} />
          <span className="sr-only">
            {t(pluginsMessages.connected, { app: connector.name })}
          </span>
        </span>
      ) : state === "pending" ? (
        <span
          className="flex h-7 w-12 items-center justify-center text-muted-foreground"
          role="status"
          aria-label={t(pluginsMessages.waiting)}
        >
          <Spinner size={16} />
        </span>
      ) : action ? (
        <ConnectionButton
          aria-label={`${label} · ${target}`}
          title={target}
          onClick={() => request.mutate()}
        >
          {t(action)}
        </ConnectionButton>
      ) : null}
    </ConnectionCard>
  );
}
