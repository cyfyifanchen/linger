import { ArrowRight01Icon, Folder01Icon } from "@hugeicons/core-free-icons";
import { type FormEvent, type ReactNode, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { commonMessages } from "@/i18n/common.messages";
import { useTranslation, useT } from "@/i18n/use-translation";
import { formatLocale } from "@/i18n/language";
import { dateTimeFormat, formatUpdatedAt } from "@/lib/date-format";
import type { TeamHubDocumentPlacementNode } from "@/features/teamhub/teamhub-types";

import type { PendingDocumentUpload } from "./library-upload-queue";
import { libraryMessages as m } from "./library.messages";

export type LibraryFolder = Extract<
  TeamHubDocumentPlacementNode,
  { node_kind: "folder" }
>;

const folderDateOptions = {
  day: "numeric",
  month: "short",
  year: "numeric",
} as const;

export function LibraryFolderBreadcrumb({
  onOpen,
  rootLabel,
  trail,
}: {
  onOpen: (folderId?: string) => void;
  rootLabel: string;
  trail: readonly LibraryFolder[];
}) {
  const t = useT();
  return (
    <nav
      aria-label={t(m.folderPath)}
      className="mb-3 flex flex-wrap items-center gap-1 text-sm"
    >
      <button
        className="rounded-md px-1.5 py-0.5 text-app-muted hover:bg-app-hover hover:text-app-body"
        onClick={() => onOpen(undefined)}
        type="button"
      >
        {rootLabel}
      </button>
      {trail.map((folder, index) => (
        <span className="flex min-w-0 items-center gap-1" key={folder.id}>
          <Icon className="text-app-muted" icon={ArrowRight01Icon} size={14} />
          {index === trail.length - 1 ? (
            <span aria-current="page" className="truncate px-1.5 font-medium">
              {folder.name}
            </span>
          ) : (
            <button
              className="truncate rounded-md px-1.5 py-0.5 text-app-muted hover:bg-app-hover hover:text-app-body"
              onClick={() => onOpen(folder.id)}
              type="button"
            >
              {folder.name}
            </button>
          )}
        </span>
      ))}
    </nav>
  );
}

export function LibraryFolderRow({
  actions,
  editedInline = false,
  folder,
  onOpen,
}: {
  /** Say when it was last edited under its name, with no date column. */
  editedInline?: boolean;
  actions: ReactNode;
  folder: LibraryFolder;
  onOpen: (folderId: string) => void;
}) {
  const translation = useTranslation();
  const { language, t } = translation;
  const date = new Date(folder.updated_at);
  return (
    <div className="workspace-file-row">
      <button
        aria-label={t(m.openFolder, { name: folder.name })}
        className="workspace-file-name text-left"
        onClick={() => onOpen(folder.id)}
        type="button"
      >
        <span className="workspace-file-icon bg-muted text-muted-foreground">
          <Icon icon={Folder01Icon} size={18} />
        </span>
        <span className="min-w-0">
          <strong>{folder.name}</strong>
          <span className="workspace-file-context">
            {editedInline
              ? `${t(m.folder)} · ${t(m.lastEdited, {
                  time: formatUpdatedAt(
                    folder.updated_at,
                    undefined,
                    translation,
                  ),
                })}`
              : t(m.folder)}
          </span>
        </span>
      </button>
      {editedInline ? null : (
        <div className="workspace-file-metadata">
          <time dateTime={folder.updated_at} title={folder.updated_at}>
            {Number.isNaN(date.valueOf())
              ? "—"
              : dateTimeFormat(
                  folderDateOptions,
                  formatLocale(language),
                ).format(date)}
          </time>
        </div>
      )}
      {actions}
    </div>
  );
}

/** A compact queue summary that survives leaving and reopening the Library. */
export function LibraryUploadSummary({
  uploads,
}: {
  uploads: readonly PendingDocumentUpload[];
}) {
  const t = useT();
  if (uploads.length === 0) return null;
  const current = uploads.find((upload) => upload.status === "uploading");
  const percent = Math.round((current?.progress ?? 0) * 100);
  return (
    <div
      aria-label={t(m.uploadProgress)}
      className="mb-2 rounded-lg border border-app-border px-3 py-2 text-xs text-app-muted"
      role="status"
    >
      <div className="flex items-center justify-between gap-3">
        <span className="truncate">
          {current
            ? t(m.uploadingFile, { filename: current.filename })
            : t(m.preparingUpload)}
        </span>
        <span className="shrink-0">
          {t(m.filesLeft, { count: uploads.length })}
        </span>
      </div>
      <div
        aria-label={t(m.currentFileUpload)}
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={percent}
        className="mt-1.5 h-1 overflow-hidden rounded-full bg-muted"
        role="progressbar"
      >
        <div
          className="h-full rounded-full bg-primary transition-[width] duration-150"
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}

export function FolderNameDialog({
  rename = false,
  defaultName,
  onCancel,
  onSave,
}: {
  rename?: boolean;
  defaultName: string;
  onCancel: () => void;
  onSave: (name: string) => Promise<void>;
}) {
  const t = useT();
  const [name, setName] = useState(defaultName);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmed = name.trim();

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (!trimmed || pending) return;
    setPending(true);
    setError(null);
    try {
      await onSave(trimmed);
    } catch (createError) {
      setError(
        createError instanceof Error
          ? createError.message
          : t(rename ? m.folderNotRenamed : m.folderNotCreated),
      );
      setPending(false);
    }
  }

  return (
    <ModalDialog
      closeOnBackdrop={!pending}
      footer={
        <>
          <Button disabled={pending} onClick={onCancel} tone="secondary">
            {t(commonMessages.cancel)}
          </Button>
          <Button
            disabled={!trimmed}
            loading={pending}
            onClick={() => void submit()}
            tone="primary"
          >
            {t(rename ? commonMessages.save : m.create)}
          </Button>
        </>
      }
      onClose={() => {
        if (!pending) onCancel();
      }}
      size="sm"
      title={t(rename ? m.renameFolder : m.newFolder)}
    >
      <form className="px-5 py-4" onSubmit={(event) => void submit(event)}>
        <label className="block text-sm font-medium text-app-body">
          {t(m.folderName)}
          <input
            aria-label={t(m.folderName)}
            className="mt-1 h-9 w-full rounded-md border border-app-border bg-transparent px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            maxLength={255}
            onChange={(event) => setName(event.target.value)}
            onFocus={(event) => event.currentTarget.select()}
            value={name}
          />
        </label>
        {error ? (
          <p className="mt-3 text-sm text-app-danger" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </ModalDialog>
  );
}
