import {
  Delete02Icon,
  FolderExportIcon,
  MoreHorizontalIcon,
  PencilEdit01Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { ActionMenu } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubDocumentPlacementNode } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { LibraryDeleteDialog } from "./document-delete-dialog";
import {
  type LibraryTree,
  deleteLibraryFolder,
  moveDestination,
  refreshLibrary,
  updateLibraryPlacement,
} from "./library-commands";
import { FolderNameDialog, type LibraryFolder } from "./library-folder-browser";
import { libraryMessages as m } from "./library.messages";
import { MoveFolderPickerDialog } from "./move-folder-picker-dialog";
import { folderMoveExclusions } from "./my-documents-tree-helpers";

export interface FolderAction {
  kind: "rename" | "move" | "delete";
  folder: LibraryFolder;
}

export function LibraryFolderMenu({
  folder,
  onAction,
}: {
  folder: LibraryFolder;
  onAction: (action: FolderAction) => void;
}) {
  const t = useT();
  return (
    <ActionMenu
      buttonClassName="workspace-file-action"
      label={t(m.actionsFor, { name: folder.name })}
      trigger={<Icon icon={MoreHorizontalIcon} size={16} />}
      items={[
        {
          icon: <Icon icon={PencilEdit01Icon} size={14} />,
          label: t(m.rename),
          onSelect: () => onAction({ kind: "rename", folder }),
        },
        {
          icon: <Icon icon={FolderExportIcon} size={14} />,
          label: t(m.move),
          onSelect: () => onAction({ kind: "move", folder }),
        },
        {
          icon: <Icon icon={Delete02Icon} size={14} />,
          label: t(commonMessages.delete),
          onSelect: () => onAction({ kind: "delete", folder }),
          danger: true,
          voiceRisk: "never",
          separatorBefore: true,
        },
      ]}
    />
  );
}

export function LibraryFolderActionDialog({
  action,
  items,
  tenantId,
  view,
  onClose,
}: {
  action: FolderAction;
  items: TeamHubDocumentPlacementNode[];
  tenantId: string;
  view: LibraryTree;
  onClose: () => void;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const { folder, kind } = action;
  const mutation = useMutation({
    mutationFn: async (
      body: { name: string } | ReturnType<typeof moveDestination> | "delete",
    ) => {
      if (body === "delete") {
        await deleteLibraryFolder(client, tenantId, view, folder.id);
      } else {
        await updateLibraryPlacement(client, tenantId, view, folder.id, body);
      }
    },
    onSuccess: onClose,
    onSettled: () => refreshLibrary(queryClient, tenantId),
  });
  if (kind === "rename")
    return (
      <FolderNameDialog
        rename
        defaultName={folder.name}
        onCancel={onClose}
        onSave={(name) => mutation.mutateAsync({ name })}
      />
    );
  if (kind === "move") {
    const folders = items.filter((node) => node.node_kind === "folder");
    return (
      <MoveFolderPickerDialog
        currentParentId={folder.parent_id}
        folders={folders}
        disabledFolderIds={folderMoveExclusions(folder.id, items)}
        label={folder.name}
        rootLabel={t(view === "owned" ? m.myPages : m.sharedWithMe)}
        onCancel={onClose}
        onMove={(parentId) => mutation.mutate(moveDestination(parentId))}
        pending={mutation.isPending}
        error={mutation.error?.message}
      />
    );
  }
  // The server also checks placements hidden from the visible tree.
  const nonEmpty =
    items.some((node) => node.parent_id === folder.id) ||
    (mutation.error instanceof TeamHubError &&
      mutation.error.code === "DOCUMENT_FOLDER_NOT_EMPTY");
  return (
    <LibraryDeleteDialog
      heading={t(m.deleteFolderTitle, { name: folder.name })}
      description={t(nonEmpty ? m.folderNotEmpty : m.deleteFolderBody)}
      disabled={nonEmpty}
      onCancel={onClose}
      onConfirm={() => mutation.mutate("delete")}
      pending={mutation.isPending}
      error={nonEmpty ? undefined : mutation.error?.message}
    />
  );
}
