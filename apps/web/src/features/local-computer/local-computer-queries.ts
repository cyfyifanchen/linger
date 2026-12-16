import { queryOptions } from "@tanstack/react-query";

import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

export function localComputersQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "local-computers"] as const;
}

export function localComputersQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryFn: () => client.listTenantLocalComputers(tenantId),
    queryKey: localComputersQueryKey(tenantId),
    refetchInterval: (query) =>
      query.state.data?.items.some(
        (computer) =>
          computer.status === "online" &&
          computer.local_plugins?.some(
            (plugin) =>
              plugin.enabled &&
              plugin.connectors?.some(
                (c) =>
                  c.authorization_attempt === "pending" ||
                  c.authorization === "pending",
              ),
          ),
      )
        ? 2500
        : false,
    retry: false,
    staleTime: 2_000,
  });
}
