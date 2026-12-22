import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import {
  deleteLibraryFolder,
  moveDestination,
  updateLibraryPlacement,
} from "./library-commands";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubDocumentPlacementNode } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { libraryMessages as m } from "./library.messages";

import {
  myDocumentTreeQueryKey,
  updateMyDocumentTreeCache,
} from "./my-documents-tree-helpers";

interface MyDocumentsFolderEditsInput {
  onChanged: () => Promise<unknown>;
  setError: (error: string | null) => void;
  tenantId: string;
}

/** Optimistic Folder rename, delete and Placement move in the personal tree. */
export function useMyDocumentsFolderEdits({
  onChanged,
  setError,
  tenantId,
}: MyDocumentsFolderEditsInput) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const [renamingFolder, setRenamingFolder] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [movingPlacement, setMovingPlacement] =
    useState<TeamHubDocumentPlacementNode | null>(null);
  const [deletingFolderId, setDeletingFolderId] = useState<string | null>(null);
  const treeQueryKey = myDocumentTreeQueryKey(tenantId);

  async function movePlacement(
    placement: TeamHubDocumentPlacementNode,
    parentId: string,
  ) {
    setError(null);
    const rollback = updateMyDocumentTreeCache(
      queryClient,
      treeQueryKey,
      (current) =>
        current.map((item) =>
          item.id === placement.id
            ? {
                ...item,
                parent_id: parentId === "__root__" ? undefined : parentId,
              }
            : item,
        ),
    );
    setMovingPlacement(null);
    try {
      await updateLibraryPlacement(
        client,
        tenantId,
        "owned",
        placement.id,
        moveDestination(parentId),
      );
      await onChanged();
    } catch (moveError) {
      rollback();
      setError(
        moveError instanceof Error ? moveError.message : t(m.documentNotMoved),
      );
    }
  }

  async function renameFolder() {
    if (!renamingFolder) return;
    const renameState = renamingFolder;
    const trimmed = renamingFolder.name.trim();
    if (!trimmed) return;
    setError(null);
    const rollback = updateMyDocumentTreeCache(
      queryClient,
      treeQueryKey,
      (current) =>
        current.map((item) =>
          item.id === renamingFolder.id && item.node_kind === "folder"
            ? { ...item, name: trimmed }
            : item,
        ),
    );
    setRenamingFolder(null);
    try {
      await updateLibraryPlacement(
        client,
        tenantId,
        "owned",
        renamingFolder.id,
        { name: trimmed },
      );
      await onChanged();
    } catch (renameError) {
      rollback();
      setRenamingFolder(renameState);
      setError(
        renameError instanceof Error
          ? renameError.message
          : t(m.folderNotRenamed),
      );
    }
  }

  async function deleteFolder(folderId: string) {
    if (deletingFolderId) return;
    setDeletingFolderId(folderId);
    setError(null);
    const rollback = updateMyDocumentTreeCache(
      queryClient,
      treeQueryKey,
      (current) => current.filter((item) => item.id !== folderId),
    );
    try {
      await deleteLibraryFolder(client, tenantId, "owned", folderId);
      await onChanged();
    } catch (deleteError) {
      rollback();
      setError(
        deleteError instanceof Error
          ? deleteError.message
          : t(m.folderNotDeleted),
      );
    } finally {
      setDeletingFolderId(null);
    }
  }

  return {
    deleteFolder,
    deletingFolderId,
    movePlacement,
    movingPlacement,
    renameFolder,
    renamingFolder,
    setMovingPlacement,
    setRenamingFolder,
  };
}
