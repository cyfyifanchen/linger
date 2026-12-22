import {
  Cancel01Icon,
  CheckListIcon,
  Delete02Icon,
  FolderExportIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { LibraryDeleteDialog } from "./document-delete-dialog";
import { documentFileName } from "./document-display-name";
import {
  type LibraryTree,
  moveDestination,
  refreshLibrary,
} from "./library-commands";
import type { LibraryFolder } from "./library-folder-browser";
import { libraryMessages as m } from "./library.messages";
import { MoveFolderPickerDialog } from "./move-folder-picker-dialog";
import type { LibrarySelection } from "./use-library-selection";

const selectionLimit = 500;

export function LibrarySelectControl({
  selection,
}: {
  selection: LibrarySelection;
}) {
  const t = useT();
  if (!selection.active) {
    return (
      <Button tone="secondary" size="compact" onClick={selection.start}>
        <Icon icon={CheckListIcon} size={15} />
        {t(m.selectFiles)}
      </Button>
    );
  }
  return (
    <label className="flex cursor-pointer items-center gap-2 whitespace-nowrap text-xs font-medium">
      <input
        type="checkbox"
        className="size-4 cursor-pointer accent-foreground"
        aria-label={t(m.selectLevel)}
        checked={selection.all}
        ref={(input) => {
          if (input)
            input.indeterminate = !selection.all && selection.ids.size > 0;
        }}
        onChange={selection.toggleAll}
      />
      {t(selection.all ? m.deselectAll : m.selectAll)}
    </label>
  );
}

type BatchAction = { kind: "move"; parentId: string } | { kind: "trash" };

export function LibrarySelectionBar({
  selection,
  view,
  tenantId,
  folderId,
  folders,
}: {
  selection: LibrarySelection;
  view: LibraryTree;
  tenantId: string;
  folderId?: string;
  folders: LibraryFolder[];
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const { selected, ids } = selection;
  const count = selected.length;
  const locked = selected.filter((doc) => !doc.capabilities.delete).length;
  const disabled = !count || count > selectionLimit;
  // Freeze the confirmation set. A refresh must never silently change its targets.
  const [dialog, setDialog] = useState<{
    kind: BatchAction["kind"];
    documents: typeof selected;
  } | null>(null);
  const changed =
    dialog &&
    (dialog.documents.length !== count ||
      dialog.documents.some((doc) => !ids.has(doc.id)) ||
      (dialog.kind === "trash" && locked > 0));
  const mutation = useMutation({
    mutationFn: (action: BatchAction & { documentIds: string[] }) => {
      const params = { path: { tenantId } };
      const body = {
        view,
        source_folder_id: folderId,
        document_ids: action.documentIds,
      };
      return action.kind === "move"
        ? teamHubDone(
            client.api.POST(
              "/v0/tenants/{tenantId}/me/library/documents/move",
              {
                params,
                body: {
                  selection: body,
                  destination: moveDestination(action.parentId),
                },
              },
            ),
          )
        : teamHubDone(
            client.api.POST(
              "/v0/tenants/{tenantId}/me/library/documents/trash",
              { params, body },
            ),
          );
    },
    onSettled: async (_result, _error, action) => {
      const refresh = refreshLibrary(queryClient, tenantId);
      if (action.kind === "trash") {
        const submitted = new Set(action.documentIds);
        await queryClient.invalidateQueries({
          queryKey: ["teamhub", tenantId, "document"],
          predicate: ({ queryKey }) =>
            typeof queryKey[3] === "string" && submitted.has(queryKey[3]),
        });
      }
      await refresh;
    },
  });
  function submit(action: BatchAction) {
    if (!dialog || changed || disabled || mutation.isPending) return;
    mutation.mutate(
      { ...action, documentIds: dialog.documents.map((doc) => doc.id) },
      {
        onSuccess: () => {
          setDialog(null);
          selection.clear();
        },
      },
    );
  }
  function cancel() {
    setDialog(null);
    mutation.reset();
  }
  // Refreshing an empty folder ends selection mode, but a failed or stale
  // confirmation still needs to explain what happened until dismissed.
  const error =
    changed && !mutation.isPending
      ? t(m.selectionChanged)
      : mutation.error?.message;
  return (
    <>
      {selection.active ? (
        <div className="library-selection-dock absolute inset-x-2 bottom-5 z-20 flex flex-col items-center gap-2 pointer-events-none">
          {count > selectionLimit || locked ? (
            <div
              className="pointer-events-auto rounded-xl border border-app-border bg-app-surface px-3 py-2 text-center text-xs text-app-body shadow-lg"
              role="status"
            >
              {count > selectionLimit ? (
                t(m.selectionLimit, { limit: selectionLimit })
              ) : (
                <>
                  {t(m.cannotDeleteFiles, { count: locked })}
                  <button
                    className="ml-2 font-medium underline underline-offset-2"
                    onClick={selection.keepDeletable}
                    type="button"
                  >
                    {t(m.deselectLocked)}
                  </button>
                </>
              )}
            </div>
          ) : null}
          <div
            aria-label={t(m.batchActions)}
            role="group"
            className="library-selection-bar pointer-events-auto flex items-center gap-1 rounded-full bg-foreground p-1.5 text-sm font-medium text-background shadow-xl"
          >
            <button
              type="button"
              onClick={selection.clear}
              data-voice-risk="confirm"
              aria-label={t(m.exitSelection)}
            >
              <Icon icon={Cancel01Icon} size={16} />
            </button>
            <strong
              className="whitespace-nowrap pr-2 font-medium tabular-nums"
              aria-live="polite"
            >
              {t(m.selectedFiles, { count })}
            </strong>
            <span className="h-4 w-px bg-background/25" />
            <button
              type="button"
              disabled={disabled}
              onClick={() => setDialog({ kind: "move", documents: selected })}
              aria-label={t(m.move)}
            >
              <Icon icon={FolderExportIcon} size={17} />
              <span>{t(m.move)}</span>
            </button>
            <button
              type="button"
              disabled={disabled || locked > 0}
              data-voice-risk="never"
              onClick={() => setDialog({ kind: "trash", documents: selected })}
              aria-label={t(commonMessages.delete)}
            >
              <Icon icon={Delete02Icon} size={17} />
              <span>{t(commonMessages.delete)}</span>
            </button>
          </div>
        </div>
      ) : null}
      {dialog?.kind === "move" ? (
        <MoveFolderPickerDialog
          currentParentId={folderId}
          folders={folders}
          label={t(m.fileCount, { count: dialog.documents.length })}
          disabled={!!changed}
          pending={mutation.isPending}
          error={error}
          rootLabel={t(view === "owned" ? m.myPages : m.sharedWithMe)}
          onCancel={cancel}
          onMove={(parentId) => submit({ kind: "move", parentId })}
        />
      ) : null}
      {dialog?.kind === "trash" ? (
        <LibraryDeleteDialog
          description={t(m.deleteFilesBody)}
          heading={t(m.deleteFilesTitle, { count: dialog.documents.length })}
          pending={mutation.isPending}
          disabled={!!changed}
          error={error}
          onCancel={cancel}
          onConfirm={() => submit({ kind: "trash" })}
        >
          <ul className="workspace-scrollbar mx-5 mb-3 max-h-40 overflow-auto text-sm text-app-body">
            {dialog.documents.map((doc) => (
              <li
                className="truncate py-1"
                title={documentFileName(doc)}
                key={doc.id}
              >
                {documentFileName(doc)}
              </li>
            ))}
          </ul>
        </LibraryDeleteDialog>
      ) : null}
    </>
  );
}
