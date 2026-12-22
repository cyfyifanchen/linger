import type { QueryClient } from "@tanstack/react-query";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import type { WorkspaceTab } from "./library-workspace-tabs";

export type LibraryTree = Exclude<WorkspaceTab, "meetings">;

export function refreshLibrary(queryClient: QueryClient, tenantId: string) {
  return Promise.all([
    queryClient.invalidateQueries({
      queryKey: ["teamhub", tenantId, "document-tree"],
    }),
    queryClient.invalidateQueries({
      queryKey: ["teamhub", tenantId, "shared-document-tree"],
    }),
    queryClient.invalidateQueries({
      queryKey: ["teamhub", "library-documents"],
    }),
  ]);
}

export function moveDestination(parentId: string) {
  return parentId === "__root__"
    ? { move_to_root: true as const }
    : { parent_id: parentId };
}

// The personal endpoint also handles single Document placement moves.
export function updateLibraryPlacement(
  client: TeamHubClient,
  tenantId: string,
  view: LibraryTree,
  id: string,
  body: { name: string } | ReturnType<typeof moveDestination>,
) {
  if (view === "shared") {
    return teamHubData(
      client.api.PATCH(
        "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
        {
          params: { path: { tenantId, folderId: id } },
          body,
        },
      ),
    );
  }
  return teamHubData(
    client.api.PATCH(
      "/v0/tenants/{tenantId}/me/document-placements/{placementId}",
      {
        params: { path: { tenantId, placementId: id } },
        body,
      },
    ),
  );
}

export function deleteLibraryFolder(
  client: TeamHubClient,
  tenantId: string,
  view: LibraryTree,
  id: string,
) {
  if (view === "shared") {
    return teamHubDone(
      client.api.DELETE(
        "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
        {
          params: { path: { tenantId, folderId: id } },
        },
      ),
    );
  }
  return teamHubDone(
    client.api.DELETE(
      "/v0/tenants/{tenantId}/me/document-folders/{placementId}",
      {
        params: { path: { tenantId, placementId: id } },
      },
    ),
  );
}
