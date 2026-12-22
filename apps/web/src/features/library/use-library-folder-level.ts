import {
  type InfiniteData,
  type UseQueryResult,
  useInfiniteQuery,
  useQuery,
} from "@tanstack/react-query";
import { useEffect } from "react";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubDocumentPage,
  TeamHubDocumentPlacementNode,
  TeamHubDocumentTreeSummary,
  TeamHubMyDocumentTree,
} from "@/features/teamhub/teamhub-types";

import type { LibraryRowDocument } from "./library-document-results";
import { documentFileName } from "./document-display-name";
import type { LibraryFolder } from "./library-folder-browser";
import type { WorkspaceTab } from "./library-workspace-tabs";

export type LibraryView = "recent" | "shared";
export const RECENT_CARD_LIMIT = 12;

interface LibraryFolderLevelInput {
  client: TeamHubClient;
  requestedFolder: string | null;
  sortBy: string;
  tab: WorkspaceTab;
  tenantId: string;
  tree: UseQueryResult<TeamHubMyDocumentTree, Error>;
}

/**
 * The open folder level of the active tab; Shared with me rows join their
 * "Visible in" sources from the smart view.
 */
export function useLibraryFolderLevel({
  client,
  requestedFolder,
  sortBy,
  tab,
  tenantId,
  tree,
}: LibraryFolderLevelInput) {
  const sharedTree = useQuery({
    enabled: tab === "shared",
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/me/shared-document-tree", {
          params: { path: { tenantId } },
        }),
      ),
    queryKey: ["teamhub", tenantId, "shared-document-tree"],
  });
  // My pages and Shared with me list exactly what their sidebar trees show:
  // one folder level at a time, never Documents that sit inside a folder.
  const browsedTree = tab === "shared" ? sharedTree : tree;
  const browsedItems = browsedTree.data?.items ?? [];
  const requestedFolderId =
    tab === "meetings" ? undefined : (requestedFolder ?? undefined);
  const trail = folderTrail(browsedItems, requestedFolderId);
  // A deleted or unknown folder falls back to the tab root.
  const folderId = trail.length > 0 ? requestedFolderId : undefined;
  const openedFolder = folderChildren(browsedItems, folderId);
  // The smart view only supplies each row's "Visible in" sources, which only
  // Shared with me shows; My pages rows say when they were last edited.
  const library = useLibraryDocuments("shared", tab === "shared");
  const { fetchNextPage, hasNextPage, isFetchingNextPage } = library;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);
  const sourcesById = new Map(
    (library.data?.pages ?? []).flatMap((page) =>
      page.items.map((document) => [document.id, document.from] as const),
    ),
  );
  const documents: LibraryRowDocument[] = openedFolder.documents.map(
    (document) => ({ ...document, from: sourcesById.get(document.id) }),
  );
  // Display and Shift-selection must use exactly the same order.
  documents.sort((a, b) =>
    sortBy === "name"
      ? documentFileName(a).localeCompare(documentFileName(b))
      : b.updated_at.localeCompare(a.updated_at),
  );
  openedFolder.folders.sort((a, b) =>
    sortBy === "name"
      ? a.name.localeCompare(b.name)
      : b.updated_at.localeCompare(a.updated_at),
  );
  return { browsedTree, folderId, documents, openedFolder, trail };
}

/** Folders and Documents placed directly in one Library folder (root when undefined). */
function folderChildren(
  items: readonly TeamHubDocumentPlacementNode[],
  folderId: string | undefined,
) {
  const folders: LibraryFolder[] = [];
  const documents: TeamHubDocumentTreeSummary[] = [];
  for (const item of items) {
    if (item.parent_id !== folderId) continue;
    if (item.node_kind === "folder") folders.push(item);
    else documents.push(item.document);
  }
  return { documents, folders };
}

/** The folder and its ancestors, outermost first; empty when the folder is gone. */
function folderTrail(
  items: readonly TeamHubDocumentPlacementNode[],
  folderId: string | undefined,
) {
  const byId = new Map(items.map((item) => [item.id, item]));
  const trail: LibraryFolder[] = [];
  let current = folderId ? byId.get(folderId) : undefined;
  while (current?.node_kind === "folder") {
    trail.unshift(current);
    current = current.parent_id ? byId.get(current.parent_id) : undefined;
  }
  return trail;
}

export function useLibraryDocuments(view: LibraryView, enabled: boolean) {
  const { client } = useTeamHubRuntime();
  return useInfiniteQuery<
    TeamHubDocumentPage,
    Error,
    InfiniteData<TeamHubDocumentPage>,
    readonly ["teamhub", "library-documents", LibraryView],
    string | undefined
  >({
    enabled,
    getNextPageParam: (lastPage) =>
      lastPage.page.has_more ? lastPage.page.next_cursor : undefined,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      teamHubData(
        client.api.GET("/v0/library/documents", {
          params: {
            query: {
              view,
              ...(pageParam ? { cursor: pageParam } : {}),
              limit: view === "recent" ? RECENT_CARD_LIMIT : 50,
            },
          },
        }),
      ),
    queryKey: ["teamhub", "library-documents", view],
  });
}
