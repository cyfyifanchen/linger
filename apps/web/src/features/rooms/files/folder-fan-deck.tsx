import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
  ArrowUpRight01Icon,
  CheckmarkCircle02Icon,
  Download04Icon,
  File01Icon,
  Folder01Icon,
  FolderExportIcon,
  FolderOpenIcon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { desktopPlatform } from "@/app/desktop-shell";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import {
  useOptionalTeamHubRuntime,
  type TeamHubDocumentPreviewTarget,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubArtifactTreePreviewItem,
  TeamHubMessageArtifactTreeSegment,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatBytes } from "@/lib/format-bytes";
import {
  CardBox,
  CardButton,
  CardError,
  CardIconButton,
} from "../cards/card-shell";

import { triggerArtifactDownload } from "./artifact-preview-loader";
import {
  desktopArtifactFolders,
  folderBadgeTone,
  folderFileExtTag,
  folderHasMixedTypes,
  folderOpenActionKind,
  markArtifactZipDownloaded,
  safeZipDownloadName,
  useDesktopArtifactZipDownloaded,
} from "./desktop-artifact-folders";
import { folderFanMessages as m } from "./folder-fan.messages";

const CARD_STRIDE_PX = 160;
const DEFAULT_VISIBLE_COUNT = 3;
const STEP_CARD_COUNT = 2;
const SCROLL_EDGE_EPSILON_PX = 8;
const TOAST_DURATION_MS = 2200;

function publicationGroupItemsQueryKey(
  publicationGroupId: string,
  roomId?: string,
) {
  return [
    "document-publication-group-items",
    publicationGroupId,
    roomId ?? "",
  ] as const;
}

const TEXT_LIKE_MEDIA_TYPES = new Set([
  "application/graphql",
  "application/javascript",
  "application/json",
  "application/ld+json",
  "application/sql",
  "application/toml",
  "application/typescript",
  "application/x-javascript",
  "application/x-sh",
  "application/x-yaml",
  "application/xml",
  "application/yaml",
  "image/svg+xml",
]);

const TEXT_LIKE_EXTENSIONS = new Set([
  "bash",
  "c",
  "cc",
  "cjs",
  "conf",
  "cpp",
  "css",
  "csv",
  "env",
  "go",
  "graphql",
  "h",
  "hpp",
  "htm",
  "html",
  "ini",
  "java",
  "js",
  "json",
  "jsonl",
  "jsx",
  "kt",
  "log",
  "markdown",
  "md",
  "mdx",
  "mjs",
  "py",
  "rs",
  "scss",
  "sh",
  "sql",
  "svg",
  "swift",
  "toml",
  "ts",
  "tsv",
  "tsx",
  "txt",
  "xml",
  "yaml",
  "yml",
  "zsh",
]);

function isTextLikeItem(mediaType: string, filename: string): boolean {
  const normalizedType = mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (
    normalizedType.startsWith("text/") ||
    TEXT_LIKE_MEDIA_TYPES.has(normalizedType) ||
    normalizedType.endsWith("+json") ||
    normalizedType.endsWith("+xml")
  ) {
    return true;
  }
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return false;
  return TEXT_LIKE_EXTENSIONS.has(filename.slice(dot + 1).toLowerCase());
}

/**
 * Lazy-loaded horizontal scrollable folder deck rendered when a user expands
 * `FolderFanCard`. Fetches the complete readable child manifest on demand,
 * supports trackpad/wheel/stepper horizontal scrolling, opens individual files
 * straight into the right preview panel, and offers ZIP download plus Finder /
 * Explorer reveal (or a searchable directory modal on Web).
 */
export function FolderFanDeck({
  metaText,
  onCollapse,
  onOpenArtifact,
  roomId,
  segment,
  selectedDocumentId,
}: {
  metaText: string;
  onCollapse: () => void;
  onOpenArtifact: (document: TeamHubDocumentPreviewTarget) => void;
  roomId?: string;
  segment: TeamHubMessageArtifactTreeSegment;
  selectedDocumentId: string | null;
}) {
  const client = useOptionalTeamHubRuntime()?.client;
  const t = useT();
  const viewportRef = useRef<HTMLDivElement>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const [scrollState, setScrollState] = useState({
    visibleCount: DEFAULT_VISIBLE_COUNT,
    canLeft: false,
    canRight: segment.file_count > DEFAULT_VISIBLE_COUNT,
    startIndex: 0,
  });
  const [downloadingZip, setDownloadingZip] = useState(false);
  const [revealingZip, setRevealingZip] = useState(false);
  const [openingFolder, setOpeningFolder] = useState(false);
  const [browsingModal, setBrowsingModal] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [feedback, setFeedback] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const groupId = segment.publication_group_id;
  const zipDownloaded = useDesktopArtifactZipDownloaded(groupId);
  const embeddedPreviews = segment.preview_items ?? [];
  const { data, isError, isPending, refetch } = useQuery({
    enabled: Boolean(client),
    queryFn: () => {
      if (!client) {
        throw new Error("TeamHub runtime is not available.");
      }
      return teamHubData(
        client.api.GET(
          "/v0/document-publication-groups/{publicationGroupId}/items",
          {
            params: {
              path: { publicationGroupId: groupId },
              query: roomId ? { room_id: roomId } : undefined,
            },
          },
        ),
      );
    },
    queryKey: publicationGroupItemsQueryKey(groupId, roomId),
    staleTime: 60_000,
  });

  const items: readonly TeamHubArtifactTreePreviewItem[] =
    data?.items ?? embeddedPreviews;
  const totalCount = data?.items.length ?? segment.file_count;
  const hasMixedTypes = folderHasMixedTypes(items);
  const showStepper = items.length > scrollState.visibleCount;
  const desktopOpener = desktopArtifactFolders();
  const platform = desktopPlatform();
  const openKind = folderOpenActionKind(platform, Boolean(desktopOpener));

  const showToast = useCallback((message: string) => {
    setFeedback(message);
    clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setFeedback(null);
    }, TOAST_DURATION_MS);
  }, []);

  useEffect(() => () => clearTimeout(toastTimerRef.current), []);

  const syncScrollMetrics = useCallback(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    // The rail can shrink to one preview in a narrow Room or thread.
    if (!vp.clientWidth) return;
    const visibleCount = Math.max(
      1,
      Math.floor((vp.clientWidth + SCROLL_EDGE_EPSILON_PX) / CARD_STRIDE_PX),
    );
    const canLeft = vp.scrollLeft > SCROLL_EDGE_EPSILON_PX;
    const canRight =
      vp.scrollLeft + vp.clientWidth < vp.scrollWidth - SCROLL_EDGE_EPSILON_PX;
    const maxStart = Math.max(0, items.length - visibleCount);
    const startIndex = !canLeft
      ? 0
      : !canRight
        ? maxStart
        : Math.min(maxStart, Math.round(vp.scrollLeft / CARD_STRIDE_PX));
    setScrollState((current) =>
      current.visibleCount === visibleCount &&
      current.canLeft === canLeft &&
      current.canRight === canRight &&
      current.startIndex === startIndex
        ? current
        : { visibleCount, canLeft, canRight, startIndex },
    );
  }, [items.length]);

  useEffect(() => {
    syncScrollMetrics();
    const vp = viewportRef.current;
    if (!vp) return;
    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const maxScroll = vp.scrollWidth - vp.clientWidth;
      if (maxScroll <= 1) return;
      const scrollingRight = event.deltaY > 0;
      const atStart = vp.scrollLeft <= 0 && !scrollingRight;
      const atEnd = vp.scrollLeft >= maxScroll - 1 && scrollingRight;
      if (atStart || atEnd) return;
      event.preventDefault();
      vp.scrollLeft += event.deltaY;
    };
    vp.addEventListener("wheel", onWheel, { passive: false });
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(syncScrollMetrics);
    observer?.observe(vp);
    return () => {
      vp.removeEventListener("wheel", onWheel);
      observer?.disconnect();
    };
  }, [syncScrollMetrics]);

  const stepRail = (direction: -1 | 1) => {
    const vp = viewportRef.current;
    if (!vp) return;
    const maxStart = Math.max(0, items.length - scrollState.visibleCount);
    const step = Math.min(STEP_CARD_COUNT, scrollState.visibleCount);
    const nextStart = Math.max(
      0,
      Math.min(maxStart, scrollState.startIndex + direction * step),
    );
    const reduceMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const targetLeft = nextStart * CARD_STRIDE_PX;
    if (typeof vp.scrollTo === "function") {
      vp.scrollTo({
        behavior: reduceMotion ? "auto" : "smooth",
        left: targetLeft,
      });
    } else {
      vp.scrollLeft = targetLeft;
    }
    setScrollState((current) => ({
      ...current,
      canLeft: nextStart > 0,
      canRight: nextStart < maxStart,
      startIndex: nextStart,
    }));
  };

  const desktopZipSupported = Boolean(
    desktopOpener?.downloadZip && desktopOpener?.revealZip,
  );

  const handleDownloadZip = async () => {
    if (downloadingZip || revealingZip) return;
    if (desktopZipSupported && desktopOpener?.downloadZip) {
      setActionError(null);
      if (zipDownloaded && desktopOpener.revealZip) {
        setRevealingZip(true);
        try {
          const result = await desktopOpener.revealZip({
            publicationGroupId: groupId,
            rootPath: segment.root_path,
            ...(roomId ? { roomId } : {}),
          });
          if (!result.ok) {
            if (result.code !== "CANCELLED") {
              setActionError(t(m.downloadFailed));
            }
            return;
          }
          const stem = safeZipDownloadName(segment.root_path).replace(
            /\.zip$/i,
            "",
          );
          const toastMsg = result.redownloaded
            ? openKind === "finder"
              ? m.zipRedownloadedAndShownInFinder
              : openKind === "explorer"
                ? m.zipRedownloadedAndShownInExplorer
                : m.zipRedownloadedAndShownInFolder
            : openKind === "finder"
              ? m.zipShownInFinder
              : openKind === "explorer"
                ? m.zipShownInExplorer
                : m.zipShownInFolder;
          showToast(t(toastMsg, { name: stem }));
        } catch {
          setActionError(t(m.downloadFailed));
        } finally {
          setRevealingZip(false);
        }
        return;
      }

      setDownloadingZip(true);
      try {
        const result = await desktopOpener.downloadZip({
          publicationGroupId: groupId,
          rootPath: segment.root_path,
          ...(roomId ? { roomId } : {}),
        });
        if (!result.ok) {
          if (result.code !== "CANCELLED") {
            setActionError(t(m.downloadFailed));
          }
          return;
        }
        markArtifactZipDownloaded(groupId);
        const filename = safeZipDownloadName(segment.root_path);
        showToast(
          t(m.zipDownloaded, { name: filename.replace(/\.zip$/i, "") }),
        );
      } catch {
        setActionError(t(m.downloadFailed));
      } finally {
        setDownloadingZip(false);
      }
      return;
    }

    if (!client) return;
    setActionError(null);
    setDownloadingZip(true);
    try {
      const response = await client.api.GET(
        "/v0/document-publication-groups/{publicationGroupId}/archive.zip",
        {
          params: {
            path: { publicationGroupId: groupId },
            query: roomId ? { room_id: roomId } : undefined,
          },
          parseAs: "blob",
        },
      );
      if (!response.response.ok || !(response.data instanceof Blob)) {
        setActionError(t(m.downloadFailed));
        return;
      }
      const filename = safeZipDownloadName(segment.root_path);
      triggerArtifactDownload(response.data, filename);
      showToast(
        t(m.downloadStarted, { name: filename.replace(/\.zip$/i, "") }),
      );
    } catch {
      setActionError(t(m.downloadFailed));
    } finally {
      setDownloadingZip(false);
    }
  };

  const handlePrimaryAction = async () => {
    if (openKind === "browse" || !desktopOpener) {
      setFilterText("");
      setBrowsingModal(true);
      return;
    }
    if (openingFolder) return;
    setActionError(null);
    setOpeningFolder(true);
    try {
      const result = await desktopOpener.openFolder({
        publicationGroupId: groupId,
        rootPath: segment.root_path,
        ...(roomId ? { roomId } : {}),
      });
      if (!result.ok) {
        if (result.code !== "CANCELLED") {
          setActionError(t(m.openFolderFailed));
        }
        return;
      }
      const toastMsg =
        openKind === "finder"
          ? m.openedInFinder
          : openKind === "explorer"
            ? m.openedInExplorer
            : m.openedFolder;
      showToast(t(toastMsg, { name: segment.root_path }));
    } catch {
      setActionError(t(m.openFolderFailed));
    } finally {
      setOpeningFolder(false);
    }
  };

  const openSingleItem = (item: TeamHubArtifactTreePreviewItem) => {
    onOpenArtifact({
      current_version: { id: item.document_version_id },
      id: item.document_id,
      title: item.name,
    });
  };

  const zipButtonLabel = downloadingZip
    ? t(m.downloadingZip)
    : desktopZipSupported && zipDownloaded
      ? openKind === "finder"
        ? t(m.showZipInFinder)
        : openKind === "explorer"
          ? t(m.showZipInExplorer)
          : t(m.showZipInFolder)
      : t(m.downloadZip);

  const primaryLabel = openingFolder
    ? t(m.openingFolder)
    : openKind === "finder"
      ? t(m.openInFinder)
      : openKind === "explorer"
        ? t(m.openInExplorer)
        : openKind === "folder"
          ? t(m.openFolder)
          : t(m.browseFolder);

  const rangeStart = Math.min(items.length, scrollState.startIndex + 1);
  const rangeEnd = Math.min(
    items.length,
    scrollState.startIndex + scrollState.visibleCount,
  );
  const hasEntryPreview = Boolean(
    segment.entry_document_id && segment.entry_document_version_id,
  );

  const normalizedFilter = filterText.trim().toLowerCase();
  const filteredItems = normalizedFilter
    ? items.filter(
        (item) =>
          item.relative_path.toLowerCase().includes(normalizedFilter) ||
          (item.excerpt ?? "").toLowerCase().includes(normalizedFilter),
      )
    : items;

  const showSkeleton = Boolean(client) && isPending && items.length === 0;
  const hasLoadError = Boolean(client) && isError && !data;
  const loadError = hasLoadError ? (
    <div
      className="card-inset flex items-center justify-between gap-3 text-app-muted"
      role="alert"
    >
      <span>{t(m.loadFailed)}</span>
      <CardButton inline tone="subtle" onClick={() => void refetch()}>
        {t(m.retryLoad)}
      </CardButton>
    </div>
  ) : null;
  const zipAction = (
    <CardButton
      inline
      tone="subtle"
      disabled={
        downloadingZip || revealingZip || (!desktopZipSupported && !client)
      }
      onClick={() => void handleDownloadZip()}
    >
      <Icon
        icon={
          desktopZipSupported && zipDownloaded ? Folder01Icon : Download04Icon
        }
        size={13}
      />
      <span>{zipButtonLabel}</span>
    </CardButton>
  );

  return (
    <>
      <CardBox wide label={segment.root_path} className="folder-deck mt-0">
        <div className="folder-deck-hdr">
          <div className="folder-deck-hdr-left">
            <span aria-hidden="true" className="folder-deck-emblem-sm">
              <Icon icon={Folder01Icon} size={15} />
            </span>
            <div className="min-w-0">
              <div className="folder-deck-title">{segment.root_path}</div>
              <div className="folder-deck-sub">{metaText}</div>
            </div>
          </div>
          <div className="folder-deck-actions">
            {hasEntryPreview ? (
              <CardButton
                aria-label={t(m.previewFolderEntry, {
                  name: segment.root_path,
                })}
                inline
                tone="subtle"
                onClick={() =>
                  onOpenArtifact({
                    current_version: { id: segment.entry_document_version_id! },
                    id: segment.entry_document_id!,
                    title: segment.root_path,
                  })
                }
              >
                <span>{t(m.previewEntry)}</span>
                <Icon icon={ArrowUpRight01Icon} size={11} />
              </CardButton>
            ) : null}
            <CardButton
              aria-expanded={true}
              aria-label={t(m.collapseFolder, { name: segment.root_path })}
              inline
              tone="subtle"
              onClick={onCollapse}
            >
              <span>{t(m.collapse)}</span>
              <Icon icon={ArrowUp01Icon} size={12} />
            </CardButton>
          </div>
        </div>

        {!hasLoadError || items.length > 0 ? (
          <div
            className={cn(
              "folder-deck-rail-wrap",
              scrollState.canLeft && "can-left",
              scrollState.canRight && "can-right",
            )}
          >
            <div
              aria-busy={showSkeleton || undefined}
              className="folder-deck-rail-viewport"
              onScroll={syncScrollMetrics}
              ref={viewportRef}
            >
              <div className="folder-deck-rail-track">
                {showSkeleton
                  ? Array.from(
                      {
                        length: Math.min(
                          DEFAULT_VISIBLE_COUNT,
                          Math.max(1, totalCount),
                        ),
                      },
                      (_, idx) => (
                        <div
                          aria-label={idx === 0 ? t(m.loadingFiles) : undefined}
                          className="folder-deck-card folder-deck-card-skeleton animate-pulse"
                          key={`skeleton-${idx}`}
                          role={idx === 0 ? "status" : undefined}
                        >
                          <div className="h-2.5 w-10 rounded-full bg-foreground/[0.08]" />
                          <div className="space-y-1.5">
                            <div className="h-2.5 w-[82%] rounded-full bg-foreground/[0.09]" />
                            <div className="h-2 w-[92%] rounded-full bg-foreground/[0.06]" />
                            <div className="h-2 w-[66%] rounded-full bg-foreground/[0.06]" />
                          </div>
                          <div className="h-2 w-9 rounded-full bg-foreground/[0.06]" />
                        </div>
                      ),
                    )
                  : items.map((item) => {
                      const tag = folderFileExtTag(item.name, item.media_type);
                      const tone = folderBadgeTone(tag, hasMixedTypes);
                      const selected = selectedDocumentId === item.document_id;
                      const trimmedExcerpt = item.excerpt?.trim() ?? "";
                      const excerpt =
                        trimmedExcerpt ||
                        (isTextLikeItem(item.media_type, item.name)
                          ? ""
                          : t(m.emptyExcerptBinary));
                      return (
                        <button
                          aria-label={t(m.openFileItem, { name: item.name })}
                          aria-pressed={selected || undefined}
                          className={cn(
                            "folder-deck-card",
                            selected && "is-selected",
                          )}
                          key={item.document_id}
                          onClick={() => openSingleItem(item)}
                          title={item.relative_path}
                          type="button"
                        >
                          <div className="w-full min-w-0">
                            <div className="folder-deck-card-top">
                              <span
                                className={cn(
                                  "folder-deck-card-tag",
                                  tone !== "neutral" && `tone-${tone}`,
                                )}
                              >
                                <Icon icon={File01Icon} size={13} />
                                <span className="folder-deck-card-ext">
                                  {tag}
                                </span>
                              </span>
                              <span
                                aria-hidden="true"
                                className="folder-deck-card-arrow"
                              >
                                <Icon icon={ArrowUpRight01Icon} size={12} />
                              </span>
                            </div>
                            <div className="folder-deck-doc-name">
                              {item.name}
                            </div>
                            {excerpt ? (
                              <div className="folder-deck-doc-excerpt">
                                {excerpt}
                              </div>
                            ) : null}
                          </div>
                          <div className="folder-deck-doc-size">
                            {formatBytes(item.size_bytes)}
                          </div>
                        </button>
                      );
                    })}
              </div>
            </div>
          </div>
        ) : null}
        {loadError}
        {actionError ? <CardError>{actionError}</CardError> : null}

        <div className="folder-deck-footer">
          {showStepper ? (
            <div className="folder-deck-nav">
              <div className="folder-deck-steps">
                <CardIconButton
                  aria-label={t(m.previousFiles)}
                  disabled={!scrollState.canLeft}
                  onClick={() => stepRail(-1)}
                >
                  <Icon icon={ArrowLeft01Icon} size={13} />
                </CardIconButton>
                <CardIconButton
                  aria-label={t(m.nextFiles)}
                  disabled={!scrollState.canRight}
                  onClick={() => stepRail(1)}
                >
                  <Icon icon={ArrowRight01Icon} size={13} />
                </CardIconButton>
              </div>
              <span className="folder-deck-range whitespace-nowrap shrink-0">
                {rangeStart === rangeEnd
                  ? t(m.positionLabel, {
                      current: rangeStart,
                      total: items.length,
                    })
                  : t(m.rangeLabel, {
                      end: rangeEnd,
                      start: rangeStart,
                      total: items.length,
                    })}
              </span>
            </div>
          ) : null}
          <div className="folder-deck-actions">
            {zipAction}
            <CardButton
              inline
              tone="primary"
              disabled={openingFolder}
              onClick={() => void handlePrimaryAction()}
            >
              <Icon
                icon={openKind === "browse" ? FolderOpenIcon : FolderExportIcon}
                size={13}
              />
              <span>{primaryLabel}</span>
            </CardButton>
          </div>
        </div>
      </CardBox>

      {feedback && typeof document !== "undefined"
        ? createPortal(
            <div aria-live="polite" className="folder-deck-toast" role="status">
              <Icon icon={CheckmarkCircle02Icon} size={14} />
              <span>{feedback}</span>
            </div>,
            document.body,
          )
        : null}

      {browsingModal ? (
        <ModalDialog
          closeOnBackdrop
          description={metaText}
          footer={
            <div className="folder-deck-actions">
              {zipAction}
              <CardButton
                inline
                tone="primary"
                data-voice-close
                onClick={() => setBrowsingModal(false)}
              >
                {t(m.closeBrowser)}
              </CardButton>
            </div>
          }
          onClose={() => setBrowsingModal(false)}
          size="md"
          title={t(m.browseFolderTitle, { name: segment.root_path })}
        >
          <div className="space-y-3">
            {loadError}
            {items.length > 6 ? (
              <input
                aria-label={t(m.filterPlaceholder)}
                className="w-full rounded-lg border border-foreground/[0.1] bg-background px-3 py-1.5 text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                onChange={(event) => setFilterText(event.target.value)}
                placeholder={t(m.filterPlaceholder)}
                type="search"
                value={filterText}
              />
            ) : null}
            {filteredItems.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted-foreground">
                {t(m.noMatchingFiles)}
              </p>
            ) : (
              <ul className="max-h-[360px] divide-y divide-foreground/[0.06] overflow-y-auto rounded-xl border border-foreground/[0.08] bg-card">
                {filteredItems.map((item) => {
                  const tag = folderFileExtTag(item.name, item.media_type);
                  const tone = folderBadgeTone(tag, hasMixedTypes);
                  return (
                    <li key={item.document_id}>
                      <button
                        className="flex w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none"
                        onClick={() => {
                          openSingleItem(item);
                          setBrowsingModal(false);
                        }}
                        type="button"
                      >
                        <span
                          className={cn(
                            "folder-fan-mini-badge",
                            tone !== "neutral" && `tone-${tone}`,
                          )}
                        >
                          {tag}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13px] font-medium text-foreground">
                            {item.relative_path}
                          </span>
                          {item.excerpt ? (
                            <span className="block truncate text-xs text-muted-foreground">
                              {item.excerpt}
                            </span>
                          ) : null}
                        </span>
                        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                          {formatBytes(item.size_bytes)}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </ModalDialog>
      ) : null}
    </>
  );
}
