import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { configureLocalComputerPlugin } from "@/features/local-computer/local-plugin-api";
import { pluginsMessages } from "@/features/plugins/plugins.messages";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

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
  if (inventory.isLoading) return null;
  if (!connector?.authorization || computer?.status !== "online")
    return <span>{t(pluginsMessages.connectionUnavailable)}</span>;
  if (connector.authorization === "ready")
    return <span>{t(pluginsMessages.connected, { app: connector.name })}</span>;
  const pending = request.isPending || connector.authorization === "pending";
  return (
    <Button disabled={pending} size="compact" onClick={() => request.mutate()}>
      {pending
        ? t(pluginsMessages.waiting)
        : request.isError || connector.authorization === "failed"
          ? t(pluginsMessages.retryAuthorization)
          : t(chatMessages.connectApp, { app: connector.name })}
      <span className="ml-1 text-xs text-muted-foreground">
        {computer.display_name}
      </span>
    </Button>
  );
}
