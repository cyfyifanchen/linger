import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubPluginConfigureRequest,
  TeamHubPluginConfigureView,
} from "@/features/teamhub/teamhub-types";

const localPluginPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-plugins/{pluginId}";

/**
 * Sends owner data-only configuration (`enabled`, `env`, `clear_env_keys`) to a
 * locally trusted ACP 1.0 CLI plugin on an online Local Computer and returns
 * its redacted status and probed model catalog.
 */
export function configureLocalComputerPlugin(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  computerId: string,
  pluginId: string,
  body: TeamHubPluginConfigureRequest,
  signal?: AbortSignal,
): Promise<TeamHubPluginConfigureView> {
  return teamHubData(
    client.api.POST(localPluginPath, {
      body,
      params: { path: { computerId, pluginId, tenantId } },
      signal,
    }),
  );
}
