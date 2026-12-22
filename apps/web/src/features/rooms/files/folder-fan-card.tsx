import { ArrowDown01Icon, Folder01Icon } from "@hugeicons/core-free-icons";
import { lazy, Suspense, useState } from "react";

import { Icon } from "@/components/ui/icon";
import type { TeamHubDocumentPreviewTarget } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubArtifactTreePreviewItem,
  TeamHubMessageArtifactTreeSegment,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatBytes } from "@/lib/format-bytes";

import { chatMessages } from "../chat/chat.messages";
import {
  folderBadgeTone,
  folderFileExtTag,
  folderFileStem,
  folderHasMixedTypes,
} from "./desktop-artifact-folders";
import { folderFanMessages as m } from "./folder-fan.messages";

const LazyFolderFanDeck = lazy(async () => ({
  default: (await import("./folder-fan-deck")).FolderFanDeck,
}));

function FanSheet({
  hasMixedTypes,
  item,
  slot,
}: {
  hasMixedTypes: boolean;
  item?: TeamHubArtifactTreePreviewItem;
  slot: "left" | "mid" | "right";
}) {
  const isMid = slot === "mid";
  const tag = item ? folderFileExtTag(item.name, item.media_type) : undefined;
  const tone = tag ? folderBadgeTone(tag, hasMixedTypes) : "neutral";
  return (
    <div
      aria-hidden="true"
      className={cn(
        "folder-fan-sheet",
        slot === "left" && "is-left",
        slot === "mid" && "is-mid",
        slot === "right" && "is-right",
        !item && "is-paper-only",
      )}
    >
      {item ? (
        <>
          <div className="folder-fan-mini-top">
            <span
              className={cn(
                "folder-fan-mini-badge",
                tone !== "neutral" && `tone-${tone}`,
              )}
            >
              {tag}
            </span>
            <span className="folder-fan-mini-title">
              {folderFileStem(item.name)}
            </span>
          </div>
          <div className="folder-fan-mini-lines">
            <span
              className={cn(
                "folder-fan-mini-line",
                isMid ? "w-[90%]" : slot === "left" ? "w-[86%]" : "w-[82%]",
              )}
            />
            <span
              className={cn(
                "folder-fan-mini-line",
                isMid ? "w-[72%]" : slot === "left" ? "w-[62%]" : "w-[56%]",
              )}
            />
            {isMid ? <span className="folder-fan-mini-line w-[50%]" /> : null}
          </div>
        </>
      ) : (
        <div className="folder-fan-mini-lines is-legacy">
          <span
            className={cn(
              "folder-fan-mini-line is-heading",
              isMid ? "w-[64%]" : "w-[58%]",
            )}
          />
          <span
            className={cn(
              "folder-fan-mini-line",
              isMid ? "w-[90%]" : "w-[84%]",
            )}
          />
          <span
            className={cn(
              "folder-fan-mini-line",
              isMid ? "w-[70%]" : "w-[60%]",
            )}
          />
          {isMid ? <span className="folder-fan-mini-line w-[48%]" /> : null}
        </div>
      )}
    </div>
  );
}

/**
 * Interactive chat folder card for published `artifact_tree` segments (both
 * pure-document/Markdown folders without `index.html` and HTML bundles).
 * Renders a sculpted 3-card fan pocket when collapsed and lazy-loads the
 * horizontal scrollable deck on expand. Legacy messages without embedded
 * `preview_items` degrade gracefully to minimalist paper-lines fan sheets and
 * fetch their children on expand.
 */
export function FolderFanCard({
  defaultExpanded = false,
  onOpenArtifact,
  roomId,
  segment,
}: {
  defaultExpanded?: boolean;
  onOpenArtifact: (document: TeamHubDocumentPreviewTarget) => void;
  roomId?: string;
  segment: TeamHubMessageArtifactTreeSegment;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [selectedDocumentId, setSelectedDocumentId] = useState<string | null>(
    null,
  );

  const previews = segment.preview_items ?? [];
  const isLegacy = previews.length === 0;
  const hasMixedTypes = folderHasMixedTypes(previews);
  const metaText = t(m.folderMeta, {
    files: t(chatMessages.fileCount, { count: segment.file_count }),
    size: formatBytes(segment.total_bytes),
  });

  // Match the visual hierarchy: first file sits prominently in the center sheet
  // (z-index 3), second on the left, third on the right.
  const midItem = previews[0];
  const leftItem = previews[1];
  const rightItem = previews[2];

  const collapsedPocket = (
    <button
      aria-expanded={false}
      aria-label={t(m.expandFolder, { name: segment.root_path })}
      className="card-surface folder-fan-trigger"
      data-legacy-fan={isLegacy ? "true" : undefined}
      onClick={() => setExpanded(true)}
      type="button"
    >
      <div className="folder-fan-stage">
        <FanSheet hasMixedTypes={hasMixedTypes} item={leftItem} slot="left" />
        <FanSheet hasMixedTypes={hasMixedTypes} item={midItem} slot="mid" />
        <FanSheet hasMixedTypes={hasMixedTypes} item={rightItem} slot="right" />
      </div>
      <div className="folder-fan-pocket-wrap">
        <span aria-hidden="true" className="folder-fan-emblem">
          <Icon icon={Folder01Icon} size={24} />
        </span>
        <div className="folder-fan-pocket">
          <span className="folder-fan-info">
            <span className="folder-fan-name">{segment.root_path}</span>
            <span className="folder-fan-meta">{metaText}</span>
          </span>
          <span className="card-inline-action card-secondary folder-fan-expand-cue">
            <span>{t(m.expand)}</span>
            <Icon icon={ArrowDown01Icon} size={12} />
          </span>
        </div>
      </div>
    </button>
  );

  return (
    <div
      className="min-w-0 max-w-full"
      data-folder-fan-card
      data-message-file-item
    >
      {expanded ? (
        <Suspense fallback={collapsedPocket}>
          <LazyFolderFanDeck
            metaText={metaText}
            onCollapse={() => setExpanded(false)}
            onOpenArtifact={(target) => {
              setSelectedDocumentId(target.id);
              onOpenArtifact(target);
            }}
            roomId={roomId}
            segment={segment}
            selectedDocumentId={selectedDocumentId}
          />
        </Suspense>
      ) : (
        collapsedPocket
      )}
    </div>
  );
}
