import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Loading03Icon,
} from "@hugeicons/core-free-icons";
import { Link } from "react-router";

import { buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import {
  DocumentActionsMenu,
  type RoomDocumentMenuActions,
} from "@/features/rooms/documents/room-document-actions-menu";
import type {
  TeamHubDocument,
  TeamHubDocumentTreeSummary,
} from "@/features/teamhub/teamhub-types";
import {
  formatLocale,
  type Translate,
  type Translation,
} from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { formatDateTime, formatUpdatedAt } from "@/lib/date-format";

import { documentFileName } from "./document-display-name";
import { documentSourceLabels } from "./document-source-label";
import { LibraryFolderMenu, type FolderAction } from "./library-folder-actions";
import type { LibrarySelection } from "./use-library-selection";
import { type LibraryFolder, LibraryFolderRow } from "./library-folder-browser";
import type { LibrarySection } from "./library-sidebar";
import type { PendingDocumentUpload } from "./library-upload-queue";
import {
  DocumentRowsSkeleton,
  RecentCardsSkeleton,
} from "./library-loading-skeletons";
import { libraryMessages as m } from "./library.messages";
import { WorkspaceFileIcon } from "./workspace-file-icon";

/** Library rows come from the smart view (with access sources) or a folder's tree items. */
export type LibraryRowDocument = TeamHubDocumentTreeSummary &
  Partial<Pick<TeamHubDocument, "from">>;

/**
 * The most recently opened Documents as one row of cards above the tabs, so
 * the file a reader was just in is one click away.
 */
export function RecentDocumentCards({
  documents,
  error,
  pending,
  tenantId,
}: {
  documents: TeamHubDocument[];
  error: Error | null;
  pending: boolean;
  tenantId: string;
}) {
  const translation = useTranslation();
  const { t } = translation;
  // The row is only mounted with its cards, so it is measured again whenever
  // it comes back after loading or an error.
  const shown = !pending && !error;
  const carousel = useCarouselEdges(shown ? documents.length : -1);
  if (shown && documents.length === 0) return null;
  const arrow = buttonClassName({ size: "icon" });
  return (
    <section aria-label={t(m.recent)} className="workspace-recent">
      <div className="workspace-recent-head">
        <h3 className="workspace-recent-title">{t(m.recent)}</h3>
        <div className="flex gap-2">
          <button
            aria-label={t(m.recentPrevious)}
            className={arrow}
            disabled={!shown || carousel.atStart}
            onClick={() => carousel.page(-1)}
            type="button"
          >
            <Icon icon={ArrowLeft01Icon} size={16} />
          </button>
          <button
            aria-label={t(m.recentNext)}
            className={arrow}
            disabled={!shown || carousel.atEnd}
            onClick={() => carousel.page(1)}
            type="button"
          >
            <Icon icon={ArrowRight01Icon} size={16} />
          </button>
        </div>
      </div>
      {pending ? (
        <RecentCardsSkeleton label={t(m.loadingDocuments)} />
      ) : error ? (
        <p className="py-6 text-sm text-app-danger" role="alert">
          {error.message || t(m.recentUnavailable)}
        </p>
      ) : (
        <div
          className="workspace-recent-cards"
          data-more={carousel.atEnd ? undefined : ""}
          ref={carousel.ref}
        >
          {documents.map((document) => {
            const fileName = documentFileName(document);
            return (
              <article className="workspace-recent-card" key={document.id}>
                <Link
                  aria-label={fileName}
                  className="workspace-recent-link"
                  to={`/t/${encodeURIComponent(tenantId)}/documents/${encodeURIComponent(document.id)}`}
                >
                  <DocumentSketch document={document} fileName={fileName} />
                </Link>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

/**
 * A Document's card picture: a sketch of a page with its type icon, its title
 * and a few lines, not its content, so no Document is read to draw it.
 */
function DocumentSketch({
  document,
  fileName,
}: {
  document: TeamHubDocument;
  fileName: string;
}) {
  return (
    <span aria-hidden="true" className="workspace-recent-frame">
      <span className="workspace-recent-sheet">
        <span className="workspace-recent-sheet-head">
          <WorkspaceFileIcon filename={fileName} />
          <span className="truncate">{document.title}</span>
        </span>
        {/* Two line patterns, picked by ID, so neighbors do not look cloned. */}
        <span
          className="workspace-recent-lines"
          data-kind={
            document.id.charCodeAt(document.id.length - 1) % 2 ? "list" : "text"
          }
        >
          <span />
          <span />
          <span />
          <span />
        </span>
      </span>
    </span>
  );
}

/**
 * Which ends of a horizontal row are in view, and paging by most of a view.
 * `contents` changes whenever the row is rebuilt, so it is measured again.
 */
function useCarouselEdges(contents: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ atEnd: true, atStart: true });
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = () => {
      const atEnd =
        element.scrollLeft + element.clientWidth >= element.scrollWidth - 1;
      const atStart = element.scrollLeft <= 1;
      setEdges((edges) =>
        edges.atEnd === atEnd && edges.atStart === atStart
          ? edges
          : { atEnd, atStart },
      );
    };
    update();
    element.addEventListener("scroll", update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => {
      element.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, [contents]);
  return {
    ...edges,
    page(direction: -1 | 1) {
      const element = ref.current;
      element?.scrollBy({
        behavior: "smooth",
        left: direction * element.clientWidth * 0.8,
      });
    },
    ref,
  };
}

/**
 * Where a Document is visible. "No linked context" only says something when
 * some Document beside it does have a source, so a list where none do omits it.
 */
function documentContext(
  document: LibraryRowDocument,
  showUnlinked: boolean,
  t: Translate,
) {
  if (!document.from) return "";
  if (document.from.length)
    return t(m.visibleIn, {
      // Room and Task names, listed as they are, and the Personal Wiki.
      places: documentSourceLabels(
        document.from,
        t,
        (source) => source.binding_kind,
      ).join(", "),
    });
  return showUnlinked ? t(m.noLinkedContext) : "";
}

function anyLinked(documents: readonly LibraryRowDocument[]) {
  return documents.some((document) => (document.from?.length ?? 0) > 0);
}

export function LibraryDocumentResults({
  activeView,
  documents,
  error,
  examples,
  folders,
  onCopy,
  trailing,
  onOpenFolder,
  documentActions,
  pending,
  pendingUploads,
  selection,
  onFolderAction,
  section,
  tenantId,
}: {
  activeView: { empty: string; label: string };
  documents: LibraryRowDocument[];
  error: Error | null;
  /** Shown in place of the empty message when there is nothing at all. */
  examples?: ReactNode;
  folders: readonly LibraryFolder[];
  selection: LibrarySelection | null;
  onFolderAction: (action: FolderAction) => void;
  onCopy: (document: LibraryRowDocument) => void;
  onOpenFolder: (folderId: string) => void;
  documentActions: (
    document: TeamHubDocumentTreeSummary,
  ) => RoomDocumentMenuActions;
  pending: boolean;
  pendingUploads: readonly PendingDocumentUpload[];
  section: LibrarySection;
  tenantId: string;
  /** Rows after the listing, kept below every Document. */
  trailing?: ReactNode;
}) {
  const translation = useTranslation();
  const { t } = translation;
  if (pending) {
    return <DocumentRowsSkeleton label={t(m.loadingDocuments)} />;
  }
  if (error) {
    return (
      <p className="py-16 text-center text-sm text-app-danger" role="alert">
        {error.message || t(m.listUnavailable)}
      </p>
    );
  }
  const showUnlinked = anyLinked(documents);
  // Every page in My pages is the reader's own, so the owner says nothing;
  // its row says when it was last edited in place of the owner and time.
  const own = section === "my-documents";
  if (
    documents.length === 0 &&
    folders.length === 0 &&
    pendingUploads.length === 0
  ) {
    return (
      examples ?? (
        <p className="py-16 text-center text-sm text-app-muted">
          {activeView.empty}
        </p>
      )
    );
  }
  return (
    <div
      aria-label={t(m.viewDocuments, { view: activeView.label })}
      className="workspace-file-list"
    >
      {folders.map((folder) => (
        <LibraryFolderRow
          editedInline={own}
          folder={folder}
          actions={
            selection ? (
              <LibraryFolderMenu folder={folder} onAction={onFolderAction} />
            ) : (
              <span aria-hidden="true" />
            )
          }
          key={folder.id}
          onOpen={onOpenFolder}
        />
      ))}
      {pendingUploads.map((upload) => (
        <div
          aria-label={t(
            upload.status === "uploading" ? m.uploadUploading : m.uploadQueued,
            { filename: upload.filename },
          )}
          className="workspace-file-row text-app-muted"
          key={upload.id}
          role="status"
        >
          <span className="workspace-file-name">
            {upload.status === "uploading" ? (
              <Icon
                icon={Loading03Icon}
                className="shrink-0 animate-spin"
                size={16}
              />
            ) : (
              <WorkspaceFileIcon filename={upload.filename} />
            )}
            <strong className="truncate">{upload.filename}</strong>
          </span>
          {upload.status === "uploading" ? (
            <span aria-hidden="true" className="text-xs">
              {Math.round(upload.progress * 100)}%
            </span>
          ) : null}
        </div>
      ))}
      {documents.map((document) => (
        <DocumentRow
          context={
            own
              ? t(m.lastEdited, {
                  time: formatUpdatedAt(
                    document.updated_at,
                    undefined,
                    translation,
                  ),
                })
              : documentContext(document, showUnlinked, t)
          }
          editedInline={own}
          document={document}
          key={document.id}
          actions={documentActions(document)}
          selection={selection}
          onCopyToMyDocuments={
            section === "shared-with-me" && document.capabilities.duplicate
              ? () => onCopy(document)
              : undefined
          }
          tenantId={tenantId}
        />
      ))}
      {trailing}
    </div>
  );
}

/** The full date and time behind a relative label, shown on hover. */
function exactTime(iso: string, translation: Translation) {
  return Number.isFinite(Date.parse(iso))
    ? formatDateTime(iso, undefined, formatLocale(translation.language))
    : undefined;
}

function DocumentRow({
  context,
  selection,
  document,
  editedInline,
  actions,
  onCopyToMyDocuments,
  tenantId,
}: {
  context: string;
  selection: LibrarySelection | null;
  editedInline: boolean;
  document: LibraryRowDocument;
  actions: RoomDocumentMenuActions;
  onCopyToMyDocuments?: () => void;
  tenantId: string;
}) {
  const t = useT();
  const fileName = documentFileName(document);
  return (
    <div
      className="workspace-file-row"
      data-selecting={selection?.active || undefined}
      data-selected={selection?.ids.has(document.id) || undefined}
    >
      {selection?.active ? (
        <label className="library-file-check">
          <input
            type="checkbox"
            aria-label={t(m.selectFile, { name: fileName })}
            checked={selection.ids.has(document.id)}
            onChange={(event) =>
              selection.toggle(
                document.id,
                (event.nativeEvent as MouseEvent).shiftKey,
              )
            }
          />
        </label>
      ) : null}
      <Link
        aria-label={fileName}
        className="workspace-file-name"
        to={`/t/${encodeURIComponent(tenantId)}/documents/${encodeURIComponent(document.id)}`}
      >
        <WorkspaceFileIcon filename={fileName} />
        <span className="min-w-0">
          <strong>{fileName}</strong>
          {context ? (
            <span className="workspace-file-context">{context}</span>
          ) : null}
        </span>
      </Link>
      {editedInline ? null : <WorkspaceFileMetadata document={document} />}
      <DocumentActionsMenu
        actions={{ ...actions, onCopyToMyDocuments }}
        buttonClassName="workspace-file-action"
        label={t(m.actionsFor, { name: document.title })}
      />
    </div>
  );
}

function WorkspaceFileMetadata({
  document,
}: {
  document: TeamHubDocumentTreeSummary;
}) {
  const translation = useTranslation();
  const owner = document.owner;
  return (
    <div className="workspace-file-metadata">
      <span
        className="workspace-file-owner"
        data-kind={owner.kind}
        title={owner.display_name}
      >
        <ActorAvatar
          actorId={owner.id}
          kind={owner.kind}
          name={owner.display_name}
          size="micro"
        />
        <span>{owner.display_name}</span>
      </span>
      <time
        dateTime={document.updated_at}
        title={exactTime(document.updated_at, translation)}
      >
        {formatUpdatedAt(document.updated_at, undefined, translation)}
      </time>
    </div>
  );
}
