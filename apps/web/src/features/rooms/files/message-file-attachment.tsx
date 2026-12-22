import { Cancel01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { FileTypeIcon } from "@/features/library/workspace-file-icon";
import { commonMessages } from "@/i18n/common.messages";
import {
  useOptionalTeamHubRuntime,
  useTeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { loadArtifactPreview } from "./artifact-preview-loader";
import {
  chatImageSize,
  localMessageImage,
  useDecodedImage,
} from "./local-message-images";
import {
  resolveArtifactPreviewMediaType,
  selectArtifactRenderer,
} from "./artifact-renderer-policy";
import {
  artifactFileTypeLabel,
  fileItemDetail,
  type ArtifactFileKind,
} from "./artifact-file-kind";
import { useDesktopArtifactFileActions } from "./desktop-artifact-files";
import {
  FileDownloadActionButton,
  FileDownloadProgressBar,
} from "./file-download-control";
import { filePreviewMessages } from "./file-preview.messages";
import { MessageFileItem } from "./message-file-item";
import { useFileDownload, type FileDownloadState } from "./use-file-download";
import { chatMessages } from "../chat/chat.messages";
import { FileVoiceMaterialButton } from "../chat/voice-mode/file-voice-material-button";

/**
 * A Document-backed file in a Message. An image shows itself in the chat
 * and a video plays there; any other file, or media that cannot load, is a
 * MessageFileItem whose media type decides whether it previews or opens.
 * Every file that can open here can also be downloaded; an image opens in
 * a full-screen viewer.
 */
export function MessageFileAttachment({
  actionLabel,
  disabled = false,
  documentId,
  downloadFilename,
  filename,
  iconKind,
  isOnlineDocument = false,
  mediaType,
  onOpen,
  previewEnabled = true,
  sizeBytes,
  sourceFilename = filename,
  typeLabel,
  versionId,
}: {
  /** Overrides the action the media type picks. */
  actionLabel?: "Open" | "Preview";
  disabled?: boolean;
  documentId?: string;
  /** The saved file's name; defaults to the stored file name. */
  downloadFilename?: string;
  /** The name people see, such as a Document's current title. */
  filename: string;
  iconKind?: ArtifactFileKind;
  /** Native collaborative Online Document rendered as a pure-white card. */
  isOnlineDocument?: boolean;
  mediaType?: string;
  onOpen: () => void;
  previewEnabled?: boolean;
  sizeBytes?: number;
  /** The stored file name, which with the media type decides previewability. */
  sourceFilename?: string;
  typeLabel?: string;
  versionId?: string;
}) {
  const t = useT();
  const renderer = selectArtifactRenderer({
    filename: sourceFilename,
    mediaType: mediaType ?? "",
    sizeBytes: sizeBytes ?? 0,
  }).kind;
  const canOpen = previewEnabled && !disabled;
  // Message rows also render outside a TeamHub runtime, where nothing can
  // be downloaded.
  const client = useOptionalTeamHubRuntime()?.client;
  const activeDocumentId = canOpen ? documentId : undefined;
  const resolvedFilename = downloadFilename ?? sourceFilename;
  const image =
    canOpen && documentId && versionId && renderer === "image"
      ? { documentId, versionId }
      : undefined;
  // Target the latest document (matching Web's downloadLatestDocument below)
  // so updated documents never download stale pinned versions on Desktop.
  const desktopActions = useDesktopArtifactFileActions({
    disabled: !canOpen,
    documentId: activeDocumentId,
    filename: resolvedFilename,
    mediaType,
  });
  const download = useFileDownload({
    download:
      activeDocumentId && client && (!desktopActions || Boolean(image))
        ? async ({ onProgress, signal }) =>
            (
              await client.downloadLatestDocument(activeDocumentId, {
                onProgress,
                signal,
              })
            ).blob
        : undefined,
    filename: resolvedFilename,
    resetKey: activeDocumentId,
  });
  const video =
    canOpen &&
    versionId &&
    renderer === "media" &&
    resolveArtifactPreviewMediaType(sourceFilename, mediaType ?? "").startsWith(
      "video/",
    )
      ? versionId
      : undefined;
  const icon = (
    <FileTypeIcon
      filename={sourceFilename}
      kind={iconKind}
      mediaType={mediaType}
    />
  );
  const voiceAction =
    documentId && !disabled ? (
      <FileVoiceMaterialButton
        documentId={documentId}
        filename={filename}
        versionId={versionId}
      />
    ) : null;
  const overlay = (
    <span className="absolute top-2 right-2 [--chat-card-button:var(--app-surface)] empty:hidden">
      {voiceAction}
    </span>
  );
  const item = (
    <div
      className={
        isOnlineDocument
          ? "w-(--chat-card-width) max-w-full min-w-0"
          : "w-(--chat-card-file-width) max-w-full min-w-0"
      }
    >
      <MessageFileItem
        actionLabel={
          actionLabel ?? (renderer === "download" ? "Open" : "Preview")
        }
        extraAction={voiceAction}
        desktopActions={desktopActions}
        detail={fileItemDetail(
          typeLabel ?? artifactFileTypeLabel(sourceFilename, mediaType, t),
          sizeBytes,
        )}
        disabled={disabled}
        downloadState={download.state}
        iconKind={iconKind}
        mediaType={mediaType}
        name={filename}
        onCancelDownload={download.cancel}
        onDownload={download.start}
        onOpen={canOpen ? onOpen : undefined}
        sourceFilename={sourceFilename}
        variant={isOnlineDocument ? "online-document" : "attachment"}
        visual={icon}
      />
    </div>
  );
  return image ? (
    <MessageImage
      {...image}
      downloadState={download.state}
      fallback={item}
      action={overlay}
      filename={filename}
      key={`${image.documentId}:${image.versionId}`}
      onCancelDownload={download.cancel}
      onDownload={download.start}
    />
  ) : video ? (
    <MessageVideo
      fallback={item}
      action={overlay}
      filename={filename}
      key={video}
      versionId={video}
    />
  ) : (
    item
  );
}

/**
 * A video played in the chat at the size of an image. It streams from its
 * content URL, so only its metadata loads before someone plays it.
 */
function MessageVideo({
  action,
  fallback,
  filename,
  versionId,
}: {
  action: ReactNode;
  fallback: ReactNode;
  filename: string;
  versionId: string;
}) {
  const { client } = useTeamHubRuntime();
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    let dispose = () => {};
    client.getDocumentVersionContentLocation(versionId).then(
      (location) => {
        if (!active) {
          location.dispose();
          return;
        }
        dispose = location.dispose;
        setUrl(location.url);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
      dispose();
    };
  }, [client, versionId]);

  if (failed) return fallback;
  return (
    <div className="relative w-fit max-w-[min(28rem,100%)] overflow-hidden rounded-xl bg-black">
      {/* eslint-disable-next-line jsx-a11y/media-has-caption -- user-provided media has no caption track to reference */}
      <video
        aria-label={filename}
        className="block h-auto max-h-[360px] max-w-full"
        controls
        onError={() => setFailed(true)}
        playsInline
        preload="metadata"
        src={url}
      />
      {action}
    </div>
  );
}

/**
 * An image shown in the chat at a readable size; opening it shows it full
 * screen.
 */
function MessageImage({
  documentId,
  downloadState,
  action,
  fallback,
  filename,
  onCancelDownload,
  onDownload,
  versionId,
}: {
  documentId: string;
  downloadState: FileDownloadState;
  action: ReactNode;
  fallback: ReactNode;
  filename: string;
  onCancelDownload?: () => void;
  onDownload?: () => void;
  versionId: string;
}) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const container = useRef<HTMLDivElement>(null);
  const localFile = localMessageImage(documentId);
  const local = useDecodedImage(localFile);
  // A local file past the remembered limit falls back to the download.
  const hasLocalFile = localFile !== undefined;
  const [objectUrl, setObjectUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [viewing, setViewing] = useState(false);

  useEffect(() => {
    let active = true;
    let started = false;
    let dispose = () => {};
    const controller = new AbortController();
    setObjectUrl(undefined);
    setFailed(false);
    if (hasLocalFile) return;

    async function load() {
      if (started) return;
      started = true;
      try {
        const preview = await loadArtifactPreview({
          client,
          documentId,
          signal: controller.signal,
          versionId,
        });
        if (!active) {
          preview.dispose();
          return;
        }
        if (preview.decision.kind !== "image" || !preview.objectUrl) {
          preview.dispose();
          setFailed(true);
          return;
        }
        dispose = preview.dispose;
        setObjectUrl(preview.objectUrl);
      } catch {
        if (active) setFailed(true);
      }
    }

    // Defer the authenticated Blob transfer until this item approaches the
    // viewport (including scrollable Threads).
    const observer =
      typeof IntersectionObserver === "undefined"
        ? undefined
        : new IntersectionObserver(
            (entries) => {
              if (entries.some((entry) => entry.isIntersecting)) {
                observer?.disconnect();
                void load();
              }
            },
            { rootMargin: "300px" },
          );
    if (observer && container.current) observer.observe(container.current);
    else void load();

    return () => {
      active = false;
      observer?.disconnect();
      controller.abort();
      dispose();
    };
  }, [client, documentId, hasLocalFile, versionId]);

  if (failed) return fallback;
  return (
    // Only as wide as the image, so an own Message can align it right.
    <div className="relative w-fit max-w-full" ref={container}>
      {local || objectUrl ? (
        <button
          aria-label={t(chatMessages.previewFile, { name: filename })}
          className="block w-fit max-w-[min(28rem,100%)] overflow-hidden rounded-xl transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setViewing(true)}
          type="button"
        >
          <img
            alt={filename}
            className="block h-auto max-h-[360px] max-w-full object-contain"
            decoding="async"
            {...(local ? chatImageSize(local) : {})}
            onError={() => setFailed(true)}
            src={local?.url ?? objectUrl}
          />
        </button>
      ) : (
        <div
          aria-label={t(chatMessages.loadingFile, { name: filename })}
          className="flex h-40 w-80 max-w-full items-center justify-center rounded-xl bg-app-surface-soft text-sm text-app-muted"
          role="status"
        >
          {t(chatMessages.loadingImage)}
        </div>
      )}
      {action}
      {viewing && (local || objectUrl) ? (
        <MessageImageViewer
          downloadState={downloadState}
          filename={filename}
          onCancelDownload={onCancelDownload}
          onClose={() => setViewing(false)}
          onDownload={onDownload}
          src={local?.url ?? objectUrl ?? ""}
        />
      ) : null}
    </div>
  );
}

/** A Message image at full size over a dimmed screen. */
function MessageImageViewer({
  downloadState,
  filename,
  onCancelDownload,
  onClose,
  onDownload,
  src,
}: {
  downloadState: FileDownloadState;
  filename: string;
  onCancelDownload?: () => void;
  onClose: () => void;
  onDownload?: () => void;
  src: string;
}) {
  const t = useT();
  return (
    <ModalDialog
      ariaLabel={t(chatMessages.imageViewer, { name: filename })}
      className="chat-image-viewer flex items-center justify-center p-10"
      closeOnBackdrop
      onClose={onClose}
    >
      <div className="pointer-events-none absolute inset-x-0 top-0">
        <FileDownloadProgressBar filename={filename} state={downloadState} />
      </div>
      <img
        alt={filename}
        className="block max-h-full max-w-full rounded-lg object-contain shadow-2xl"
        src={src}
      />
      <div className="absolute top-4 right-4 flex items-center gap-2">
        {downloadState.status === "error" ? (
          <span
            className="rounded-lg bg-card/95 px-2.5 py-1 text-xs font-medium text-destructive shadow-sm"
            role="alert"
          >
            {t(filePreviewMessages.downloadFailedShort)}
          </span>
        ) : downloadState.status === "done" ||
          downloadState.status === "preparing" ? (
          <span className="sr-only" role="status">
            {t(
              downloadState.status === "done"
                ? filePreviewMessages.downloaded
                : filePreviewMessages.preparingDownload,
            )}
          </span>
        ) : null}
        {onDownload ? (
          <FileDownloadActionButton
            filename={filename}
            onCancel={onCancelDownload}
            onDownload={onDownload}
            state={downloadState}
            tone="subtle"
          />
        ) : null}
        <Button
          aria-label={t(commonMessages.close)}
          data-voice-close
          onClick={onClose}
          size="icon"
          title={t(commonMessages.close)}
          tone="subtle"
        >
          <Icon icon={Cancel01Icon} />
        </Button>
      </div>
    </ModalDialog>
  );
}
