import {
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  Doc02Icon,
  Download04Icon,
  Folder01Icon,
  LinkSquare02Icon,
  ViewIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatBytes } from "@/lib/format-bytes";

import { CardIconButton } from "../cards/card-shell";
import { chatMessages } from "../chat/chat.messages";
import type { ArtifactFileKind } from "./artifact-file-kind";
import type { DesktopArtifactFileActions } from "./desktop-artifact-files";
import { FileCoverArt } from "./file-cover-art";
import {
  FileDownloadActionButton,
  FileDownloadProgressBar,
  formatFileDownloadProgressText,
} from "./file-download-control";
import { filePreviewMessages } from "./file-preview.messages";
import {
  IDLE_FILE_DOWNLOAD_STATE,
  type FileDownloadState,
} from "./use-file-download";

/**
 * The place of a file whose kind is not known yet: the card's size, with no
 * icon, name or type to replace once it is known.
 */
export function MessageFileItemSkeleton({ name }: { name: string }) {
  const t = useT();
  return (
    <div
      aria-label={t(chatMessages.loadingFile, { name })}
      className="card-surface card-file"
      data-message-file-item
      role="status"
    >
      <span className="flex items-center gap-3 p-(--chat-file-padding)">
        <Skeleton className="size-10 shrink-0 rounded-[11px]" />
        <span className="min-w-0 flex-1">
          <Skeleton className="h-3.5 w-3/5" />
          <Skeleton className="mt-2 h-3 w-1/4" />
        </span>
      </span>
    </div>
  );
}

/**
 * One file in a chat Message:
 * - `"attachment"` (default): organic pastel watercolor card with tilted 2-page
 *   magazine cover illustration and top-right floating circular PC actions.
 * - `"online-document"`: pure-white full-width card with a soft-blue document
 *   tile and trailing chevron, visually distinct from file attachments.
 */
export function MessageFileItem({
  actionLabel = "Open",
  extraAction,
  desktopActions,
  detail,
  disabled = false,
  downloadState = IDLE_FILE_DOWNLOAD_STATE,
  iconKind,
  mediaType,
  name,
  onCancelDownload,
  onDownload,
  onOpen,
  sourceFilename,
  variant = "attachment",
  visual,
}: {
  actionLabel?: "Open" | "Preview";
  extraAction?: ReactNode;
  /** Desktop-only output file actions; strictly absent in web browsers. */
  desktopActions?: DesktopArtifactFileActions;
  detail: string;
  disabled?: boolean;
  downloadState?: FileDownloadState;
  iconKind?: ArtifactFileKind;
  mediaType?: string;
  name: string;
  onCancelDownload?: () => void;
  /** Absent when the file cannot be downloaded here. */
  onDownload?: () => void;
  /** Absent when the file has nothing to open here. */
  onOpen?: () => void;
  sourceFilename?: string;
  variant?: "attachment" | "online-document";
  /** Fallback icon when rendered in compact custom surfaces. */
  visual?: ReactNode;
}) {
  const t = useT();
  const [contextMenu, setContextMenu] = useState<{
    readonly x: number;
    readonly y: number;
  } | null>(null);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", close, true);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("blur", close);
    };
  }, [contextMenu]);

  const isOnlineDoc = variant === "online-document";
  const effectiveDesktop = !disabled ? desktopActions : undefined;
  const effectiveDownloadState = effectiveDesktop
    ? effectiveDesktop.downloadState
    : downloadState;
  const effectiveOnDownload = effectiveDesktop
    ? effectiveDesktop.downloadFile
    : onDownload;
  const effectiveOnCancel = effectiveDesktop ? undefined : onCancelDownload;
  const download = Boolean(effectiveOnDownload) && !disabled;
  const isDownloading =
    effectiveDownloadState.status === "preparing" ||
    effectiveDownloadState.status === "downloading";
  const showOpenDefault =
    Boolean(effectiveDesktop) &&
    !effectiveDesktop!.blockedExecutable &&
    !isOnlineDoc;
  const showRevealInPlace =
    Boolean(effectiveDesktop) && effectiveDesktop!.downloaded && !isDownloading;
  const isFailed =
    effectiveDownloadState.status === "error" ||
    Boolean(effectiveDesktop?.actionError);

  const revealFileAriaLabel = effectiveDesktop
    ? effectiveDesktop.revealKind === "finder"
      ? t(filePreviewMessages.showFileInFinder, { name })
      : effectiveDesktop.revealKind === "explorer"
        ? t(filePreviewMessages.showFileInExplorer, { name })
        : t(filePreviewMessages.showFileInFolder, { name })
    : "";

  const detailLine = renderDetailLine({
    desktopActions: effectiveDesktop,
    detail,
    downloadState: effectiveDownloadState,
    t,
  });

  const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    if (!effectiveDesktop) return;
    event.preventDefault();
    const x =
      typeof window !== "undefined"
        ? Math.min(event.clientX, Math.max(8, window.innerWidth - 208))
        : event.clientX;
    const y =
      typeof window !== "undefined"
        ? Math.min(event.clientY, Math.max(8, window.innerHeight - 196))
        : event.clientY;
    setContextMenu({ x, y });
  };

  const hasPrimaryFloat = Boolean(
    (showRevealInPlace && effectiveDesktop) ||
    (download && effectiveOnDownload),
  );
  const hasFloatingActions = Boolean(
    extraAction || (showOpenDefault && effectiveDesktop) || hasPrimaryFloat,
  );
  const floatCount =
    Number(Boolean(extraAction)) +
    Number(Boolean(showOpenDefault && effectiveDesktop)) +
    Number(hasPrimaryFloat);

  const actionControls = (
    <>
      {extraAction}
      {showRevealInPlace && effectiveDesktop ? (
        <CardIconButton
          aria-label={revealFileAriaLabel}
          data-file-reveal-folder
          loading={effectiveDesktop.revealing}
          onClick={effectiveDesktop.revealInFolder}
          title={effectiveDesktop.revealLabel}
          type="button"
        >
          <Icon icon={Folder01Icon} size={isOnlineDoc ? 15 : 13} />
        </CardIconButton>
      ) : download && effectiveOnDownload ? (
        <FileDownloadActionButton
          className="card-icon-action"
          compact={!isOnlineDoc}
          filename={name}
          onCancel={effectiveOnCancel}
          onDownload={effectiveOnDownload}
          state={effectiveDownloadState}
        />
      ) : null}
      {showOpenDefault && effectiveDesktop ? (
        <CardIconButton
          aria-label={t(filePreviewMessages.openFileWithDefaultApp, {
            name,
          })}
          data-file-open-default
          loading={effectiveDesktop.openingDefault}
          onClick={effectiveDesktop.openWithDefaultApp}
          title={t(filePreviewMessages.openWithDefaultApp)}
          type="button"
        >
          <Icon icon={LinkSquare02Icon} size={isOnlineDoc ? 15 : 13} />
        </CardIconButton>
      ) : null}
    </>
  );

  const onlineDocContent = (
    <>
      <span
        aria-hidden="true"
        className="card-online-doc-tile"
        data-kind="document"
      >
        <Icon icon={Doc02Icon} size={20} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[15px] font-semibold leading-[20px] tracking-[-0.015em] text-app-ink">
          {name}
        </span>
        <span className="mt-0.5 block truncate text-[12.5px] leading-[18px] text-app-muted">
          {detailLine}
        </span>
      </span>
    </>
  );

  const watercolorContent = (
    <>
      <span
        className={cn(
          "relative z-1 flex h-[102px] min-w-0 flex-1 flex-col justify-start py-3 pl-4",
          floatCount >= 2 ? "pr-[126px]" : "pr-[116px]",
        )}
      >
        <span className="block truncate text-[16px] font-semibold leading-[22px] tracking-[-0.015em] text-[#292723] dark:text-app-ink">
          {name}
        </span>
        <span className="mt-0.5 block truncate text-[13px] leading-[18px] text-[#69645c] dark:text-app-muted">
          {detailLine}
        </span>
        {effectiveDownloadState.status === "done" || showRevealInPlace ? (
          <span className="mt-2 inline-flex items-center gap-1.5 text-[12px] font-medium text-[#365e53] dark:text-app-success">
            <Icon icon={CheckmarkCircle02Icon} size={15} />
            <span>{t(filePreviewMessages.downloaded)}</span>
          </span>
        ) : null}
      </span>
      {sourceFilename || iconKind || mediaType || !visual ? (
        <FileCoverArt
          explicitKind={iconKind}
          mediaType={mediaType}
          name={name}
          sourceFilename={sourceFilename ?? name}
        />
      ) : (
        <span className="card-file-cover-stage flex items-center justify-center">
          {visual}
        </span>
      )}
    </>
  );

  const rowClass = isOnlineDoc
    ? "flex min-w-0 flex-1 items-center gap-3 rounded-[inherit] px-4 py-3 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-app-focus"
    : "relative z-1 flex min-w-0 flex-1 items-center rounded-[inherit] text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-app-focus";

  const triggerBody = isOnlineDoc ? onlineDocContent : watercolorContent;

  return (
    <div
      className={cn(
        "card-surface card-file relative transition-shadow duration-150 motion-reduce:transition-none",
        isOnlineDoc ? "card-online-doc" : "card-file-watercolor",
        !isOnlineDoc && floatCount >= 2 && "has-dual-actions",
        isFailed && "card-file-error",
        disabled && "opacity-55",
      )}
      data-desktop-file-downloaded={showRevealInPlace ? "true" : undefined}
      data-download-status={effectiveDownloadState.status}
      data-file-variant={variant}
      data-message-file-item
      onContextMenu={effectiveDesktop ? handleContextMenu : undefined}
    >
      {!isOnlineDoc ? (
        <span aria-hidden="true" className="card-file-glow-layers">
          <img
            alt=""
            className="card-file-glow-lilac"
            src="/card-artwork/lilac.png"
          />
          <img
            alt=""
            className="card-file-glow-apricot"
            src="/card-artwork/apricot.png"
          />
          <img
            alt=""
            className="card-file-glow-orchid"
            src="/card-artwork/orchid.png"
          />
          <img
            alt=""
            className="card-file-glow-pearl"
            src="/card-artwork/pearl.png"
          />
        </span>
      ) : null}
      <div className="flex items-center rounded-[inherit]">
        {disabled ? (
          <button
            aria-label={t(chatMessages.fileUnavailable, { name })}
            className={cn(rowClass, "cursor-not-allowed")}
            disabled
            type="button"
          >
            {triggerBody}
          </button>
        ) : onOpen ? (
          <button
            aria-label={t(
              actionLabel === "Open"
                ? chatMessages.openFile
                : chatMessages.previewFile,
              { name },
            )}
            className={cn(
              rowClass,
              "group/item cursor-pointer transition-colors duration-150 motion-reduce:transition-none",
              isOnlineDoc && "hover:bg-muted/35",
            )}
            onClick={onOpen}
            type="button"
          >
            {triggerBody}
          </button>
        ) : (
          <div aria-label={name} className={rowClass} role="group">
            {triggerBody}
          </div>
        )}
        {isOnlineDoc ? (
          <span className="flex shrink-0 items-center gap-1.5 pr-3.5">
            {actionControls}
            <Icon
              aria-hidden="true"
              className="text-app-muted"
              icon={ArrowRight01Icon}
              size={16}
            />
          </span>
        ) : hasFloatingActions ? (
          <span className="card-file-float-actions">{actionControls}</span>
        ) : onOpen && !disabled ? (
          <span
            aria-hidden="true"
            className="card-file-float-actions pointer-events-none"
          >
            <span className="inline-flex size-7 items-center justify-center rounded-full bg-white/95 text-app-ink shadow-sm">
              <Icon icon={ArrowRight01Icon} size={14} />
            </span>
          </span>
        ) : null}
      </div>
      {effectiveDesktop?.actionError ? (
        <div
          className="flex items-center justify-between gap-2 border-t border-[var(--app-danger-border)] bg-[var(--app-status-danger-surface)] px-3.5 py-2 text-xs text-destructive"
          role="alert"
        >
          <span className="truncate">
            {effectiveDesktop.actionError.message}
          </span>
          {effectiveDesktop.actionError.canRevealFallback ? (
            <button
              className="shrink-0 font-medium underline underline-offset-2 hover:opacity-80"
              onClick={() => {
                effectiveDesktop.dismissError();
                effectiveDesktop.revealInFolder();
              }}
              type="button"
            >
              {effectiveDesktop.revealLabel}
            </button>
          ) : null}
        </div>
      ) : null}
      {download ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 overflow-hidden">
          <FileDownloadProgressBar
            filename={name}
            state={effectiveDownloadState}
          />
        </div>
      ) : null}
      {download && effectiveDownloadState.status === "error" ? (
        <span
          aria-label={t(chatMessages.downloadFileFailed, { name })}
          className="sr-only"
          role="alert"
        >
          {t(filePreviewMessages.downloadFailedShort)}
        </span>
      ) : download &&
        (effectiveDownloadState.status === "preparing" ||
          effectiveDownloadState.status === "done") ? (
        <span className="sr-only" role="status">
          {t(
            effectiveDownloadState.status === "done"
              ? filePreviewMessages.downloaded
              : filePreviewMessages.preparingDownload,
          )}
        </span>
      ) : null}
      {contextMenu && effectiveDesktop && typeof document !== "undefined"
        ? createPortal(
            <div
              aria-label={name}
              className="artifact-context-menu"
              data-artifact-context-menu
              onPointerDown={(event) => event.stopPropagation()}
              role="menu"
              style={{ left: contextMenu.x, top: contextMenu.y }}
            >
              {onOpen ? (
                <button
                  className="artifact-context-menu-item"
                  onClick={() => {
                    setContextMenu(null);
                    onOpen();
                  }}
                  role="menuitem"
                  type="button"
                >
                  <Icon icon={ViewIcon} size={14} />
                  <span>{t(filePreviewMessages.previewInLinger)}</span>
                </button>
              ) : null}
              {!effectiveDesktop.blockedExecutable ? (
                <button
                  className="artifact-context-menu-item"
                  disabled={effectiveDesktop.openingDefault}
                  onClick={() => {
                    setContextMenu(null);
                    effectiveDesktop.openWithDefaultApp();
                  }}
                  role="menuitem"
                  type="button"
                >
                  <Icon icon={LinkSquare02Icon} size={14} />
                  <span>{t(filePreviewMessages.openWithDefaultApp)}</span>
                </button>
              ) : null}
              <button
                className="artifact-context-menu-item"
                disabled={effectiveDesktop.revealing}
                onClick={() => {
                  setContextMenu(null);
                  effectiveDesktop.revealInFolder();
                }}
                role="menuitem"
                type="button"
              >
                <Icon icon={Folder01Icon} size={14} />
                <span>{effectiveDesktop.revealLabel}</span>
              </button>
              <div className="artifact-context-menu-sep" role="separator" />
              <button
                className="artifact-context-menu-item"
                disabled={isDownloading}
                onClick={() => {
                  setContextMenu(null);
                  if (effectiveDesktop.downloaded) {
                    effectiveDesktop.downloadCopy();
                  } else {
                    effectiveDesktop.downloadFile();
                  }
                }}
                role="menuitem"
                type="button"
              >
                <Icon icon={Download04Icon} size={14} />
                <span>
                  {t(
                    effectiveDesktop.downloaded
                      ? filePreviewMessages.downloadCopy
                      : filePreviewMessages.download,
                  )}
                </span>
              </button>
            </div>,
            document.body,
          )
        : null}
      {effectiveDesktop?.feedbackToast && typeof document !== "undefined"
        ? createPortal(
            <div aria-live="polite" className="folder-deck-toast" role="status">
              <Icon icon={CheckmarkCircle02Icon} size={14} />
              <span>{effectiveDesktop.feedbackToast}</span>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

function renderDetailLine({
  desktopActions,
  detail,
  downloadState,
  t,
}: {
  desktopActions?: DesktopArtifactFileActions;
  detail: string;
  downloadState: FileDownloadState;
  t: Translate;
}) {
  if (desktopActions?.openingDefault) {
    return (
      <span className="text-app-muted">
        {t(filePreviewMessages.openingWithDefaultApp)}
      </span>
    );
  }
  if (
    downloadState.status === "preparing" ||
    downloadState.status === "downloading"
  ) {
    return (
      <span className="tabular-nums">
        {formatFileDownloadProgressText(downloadState, t)}
      </span>
    );
  }
  if (downloadState.status === "done") {
    const typeOnly = detail.split(" · ")[0] ?? detail;
    const size =
      downloadState.totalBytes !== undefined && downloadState.totalBytes > 0
        ? formatBytes(downloadState.totalBytes)
        : undefined;
    return size ? `${typeOnly} · ${size}` : typeOnly;
  }
  if (downloadState.status === "error") {
    return (
      <span
        className="font-medium text-destructive"
        title={downloadState.errorMessage}
      >
        {t(filePreviewMessages.downloadFailedShort)}
      </span>
    );
  }
  return detail;
}
