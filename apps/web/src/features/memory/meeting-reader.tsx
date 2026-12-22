import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useKnowledgeTranslation } from "@/components/use-knowledge-translation";
import { ReadOnlyBlockNoteDocumentLoader } from "@/components/read-only-blocknote-document-loader";
import { Button } from "@/components/ui/button";
import { DocumentBodySkeleton } from "@/features/rooms/documents/document-body-skeleton";
import { ArtifactContentRendererLoader } from "@/features/rooms/files/artifact-content-renderer-loader";
import {
  downloadArtifactPreview,
  loadArtifactPreview,
  triggerArtifactDownload,
  type LoadedArtifactPreview,
} from "@/features/rooms/files/artifact-preview-loader";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { MeetingAudioPlayer } from "./meeting-audio-player";
import {
  formatDownloadableMeetingSummary,
  parseMeetingSummary,
  TODO_LIST_TITLE,
} from "./meeting-overview";
import {
  MeetingKeywords,
  MeetingNextSteps,
  MeetingOutcomes,
  MeetingOverviewCard,
} from "./meeting-overview-card";
import { HideMeetingDialog } from "./hide-meeting-dialog";
import { formatMeetingWhen, meetingWhen } from "./meetings-calendar";
import { meetingsExtrasMessages } from "./meetings-extras.messages";
import { meetingsMessages as m } from "./meetings.messages";

const meetingSummaryHiddenSectionTitles = [
  "CRM Evidence Cache",
  "Workflow Evidence Cache",
  "Runtime Evidence",
  "Subject Relation Note",
] as const;

export type MeetingTab = "summary" | "transcript";

/**
 * One page per meeting: Summary and Transcript share the reading area as two
 * tabs, and the recording player closes the Summary tab. Summary opens first
 * once it exists; until then the transcript is shown.
 */
export function MeetingReader({
  entry,
  file,
  onHidden,
  onSelectTab,
  resolveLink,
  tenantId,
}: {
  entry: TeamHubMemoryEntry;
  /** The `file` URL parameter; "recording" and none choose the default tab. */
  file: string | null;
  /** Leaves the page once the meeting is deleted from the reader's Meetings. */
  onHidden: () => void;
  onSelectTab: (tab: MeetingTab) => void;
  resolveLink?: (reference: string) => string | null | undefined;
  tenantId: string;
}) {
  const t = useT();
  const meeting = entry.meeting!;
  const pageT = useKnowledgeTranslation(
    meeting.summary_ready ? entry.content : "",
  );
  const [deleting, setDeleting] = useState(false);
  const tab: MeetingTab =
    file === "summary" || file === "transcript"
      ? file
      : meeting.summary_ready
        ? "summary"
        : "transcript";
  const when = meetingWhen(entry.path);
  const whenLabel = when
    ? formatMeetingWhen(when.date, when.time, t)
    : undefined;
  const generatedTitle = meeting.title?.trim() || undefined;
  const heading =
    generatedTitle ??
    (whenLabel ? t(m.meetingHeading, { when: whenLabel }) : entry.title);
  const displayName =
    generatedTitle ??
    (whenLabel ? t(m.meetingNamed, { when: whenLabel }) : entry.title);
  // The reader already shows the resolved title. Legacy H1s may be recording IDs.
  const summaryMarkdown = useMemo(
    () => entry.content.replace(/^#[ \t]+[^\n]*\n?/mu, ""),
    [entry.content],
  );
  // Keywords, Meeting Summary topics and the outcome lists are shown in
  // place; the rest stays the knowledge document around them.
  const blocks = useMemo(
    () => parseMeetingSummary(summaryMarkdown),
    [summaryMarkdown],
  );
  const summaryDocument = (markdown: string) => (
    <ReadOnlyBlockNoteDocumentLoader
      ariaLabel={t(m.summaryDocument)}
      hiddenSectionTitles={meetingSummaryHiddenSectionTitles}
      markdown={markdown}
      presentation="knowledge"
      resolveLink={resolveLink}
    />
  );
  const tabs: Array<{ id: MeetingTab; label: Message<string> }> = [
    { id: "summary", label: m.summary },
    { id: "transcript", label: m.transcript },
  ];
  return (
    <article
      className="meeting-document mx-auto w-full max-w-4xl px-5 py-7 md:px-10"
      aria-label={t(m.meeting)}
    >
      <header className="mb-4 flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="break-words text-[20px] font-semibold leading-[1.3] tracking-[-0.015em] text-app-ink">
            {heading}
          </h2>
          <p className="mt-1 text-xs text-app-muted">
            {generatedTitle && whenLabel
              ? `${whenLabel} · ${t(m.readOnly)}`
              : t(m.readOnly)}
          </p>
        </div>
        <Button
          data-voice-risk="never"
          onClick={() => setDeleting(true)}
          size="compact"
          tone="ghost"
        >
          {t(commonMessages.delete)}
        </Button>
      </header>
      {deleting ? (
        <HideMeetingDialog
          captureId={meeting.capture_id}
          name={displayName}
          onClose={() => setDeleting(false)}
          onHidden={onHidden}
          tenantId={tenantId}
        />
      ) : null}
      <div className="flex items-end justify-between gap-4 border-b border-app-border">
        <div
          aria-label={t(m.views)}
          className="flex items-center gap-5"
          role="tablist"
        >
          {tabs.map((item) => (
            <button
              aria-controls={`meeting-${item.id}`}
              aria-selected={tab === item.id}
              className={`-mb-px border-b-2 px-0 pb-2.5 pt-1 text-[14px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus ${
                tab === item.id
                  ? "border-app-ink text-app-ink"
                  : "border-transparent text-app-muted hover:text-app-ink"
              }`}
              id={`meeting-tab-${item.id}`}
              key={item.id}
              onClick={() => onSelectTab(item.id)}
              role="tab"
              type="button"
            >
              {t(item.label)}
            </button>
          ))}
        </div>
        {tab === "summary" && meeting.summary_ready && pageT ? (
          <div className="pb-1.5">
            <Button
              size="compact"
              tone="secondary"
              onClick={() => {
                const content = formatDownloadableMeetingSummary({
                  rawContent: entry.content,
                  summaryMarkdown,
                  title: heading,
                  whenLabel,
                  labels: {
                    nextSteps: pageT(meetingsExtrasMessages.nextSteps),
                    formatMeta: (meta) =>
                      pageT(meetingsExtrasMessages.nextStepMeta, { meta }),
                    metaSeparator: pageT(
                      meetingsExtrasMessages.nextStepMetaSeparator,
                    ),
                  },
                });
                triggerArtifactDownload(
                  new Blob([content], {
                    type: "text/markdown;charset=utf-8",
                  }),
                  "summary.md",
                );
              }}
            >
              {t(m.downloadSummary)}
            </Button>
          </div>
        ) : null}
      </div>
      <div
        aria-labelledby={`meeting-tab-${tab}`}
        className="pt-5"
        id={`meeting-${tab}`}
        role="tabpanel"
      >
        {tab === "summary" ? (
          <>
            {!pageT ? (
              <DocumentBodySkeleton />
            ) : meeting.summary_ready ? (
              <>
                {/* One reading surface: the table of contents reads every
                    heading inside it, the card's included. */}
                <article
                  aria-label={t(m.meetingSummary)}
                  className="[&>article:not(:first-child)]:pt-0 [&>article:not(:last-child)]:pb-0"
                  data-content-renderer="blocknote"
                  data-editable="false"
                >
                  {blocks.map((block, index) =>
                    block.kind === "overview" ? (
                      <div
                        className="meeting-lead-overview mb-5 rounded-r-lg border-l-[3px] border-lake-500 bg-lake-500/8 px-3.5 py-2.5"
                        key={index}
                      >
                        {summaryDocument(block.markdown)}
                      </div>
                    ) : block.kind === "markdown" ? (
                      <Fragment key={index}>
                        {summaryDocument(block.markdown)}
                      </Fragment>
                    ) : block.kind === "keywords" ? (
                      <MeetingKeywords
                        key={index}
                        keywords={block.keywords}
                        title={block.title}
                      />
                    ) : block.kind === "topics" ? (
                      <MeetingOverviewCard
                        pageT={pageT}
                        key={index}
                        topics={block.topics}
                      />
                    ) : block.kind === "nextSteps" ? (
                      <MeetingNextSteps
                        pageT={pageT}
                        key={block.kind}
                        steps={block.steps}
                      />
                    ) : (
                      <MeetingOutcomes
                        pageT={pageT}
                        key={block.title}
                        outcomes={block.outcomes}
                        title={
                          block.title === TODO_LIST_TITLE
                            ? pageT(meetingsExtrasMessages.todoList)
                            : block.title
                        }
                      />
                    ),
                  )}
                </article>
              </>
            ) : (
              <p className="text-sm text-app-muted" role="status">
                {t(m.summaryPending)}
              </p>
            )}
            {/* The recording closes the summary, ready to replay a moment. */}
            <div className="mt-8">
              <MeetingVersionReader
                key={meeting.recording_version_id}
                documentId={meeting.recording_document_id}
                versionId={meeting.recording_version_id}
                filename={meeting.recording_filename}
                variant="player"
              />
            </div>
          </>
        ) : (
          <MeetingVersionReader
            key={meeting.transcript_version_id}
            documentId={meeting.transcript_document_id}
            versionId={meeting.transcript_version_id}
            filename="transcript.md"
            variant="document"
          />
        )}
      </div>
    </article>
  );
}

/**
 * A meeting file read from its exact Version: the recording as a player row,
 * the transcript as the tab's document, each with its own download.
 */
function MeetingVersionReader({
  documentId,
  versionId,
  filename,
  variant,
}: {
  documentId: string;
  versionId: string;
  filename: string;
  variant: "player" | "document";
}) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const [preview, setPreview] = useState<LoadedArtifactPreview>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const transfer = useRef<AbortController | null>(null);
  const siblingRetries = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    transfer.current = controller;
    let dispose: (() => void) | undefined;
    setPreview(undefined);
    setError(undefined);
    void loadArtifactPreview({
      client,
      documentId,
      versionId,
      signal: controller.signal,
    })
      .then((result) => {
        if (controller.signal.aborted) {
          result.dispose();
          return;
        }
        dispose = result.dispose;
        setPreview(result);
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        // The preview cache drops every load when another file is refused,
        // and the recording and transcript load side by side here. A load
        // cancelled by its sibling retries instead of showing an error.
        if (
          failure instanceof DOMException &&
          failure.name === "AbortError" &&
          siblingRetries.current < 2
        ) {
          siblingRetries.current += 1;
          setAttempt((value) => value + 1);
          return;
        }
        setError(
          failure instanceof Error
            ? failure.message
            : translate(m.fileUnavailable),
        );
      });
    return () => {
      controller.abort();
      dispose?.();
    };
  }, [client, documentId, versionId, attempt]);
  async function download() {
    const signal = transfer.current?.signal;
    if (!preview || !signal || signal.aborted) return;
    setDownloading(true);
    try {
      triggerArtifactDownload(
        await downloadArtifactPreview({
          client,
          preview,
          signal,
        }),
        filename,
      );
    } catch (failure) {
      if (!signal.aborted)
        setError(
          failure instanceof Error
            ? failure.message
            : translate(m.downloadFailed),
        );
    } finally {
      if (!signal.aborted) setDownloading(false);
    }
  }
  const header = (
    <div className="mb-3 flex justify-end">
      <Button
        aria-label={t(m.downloadFile, { filename })}
        size="compact"
        tone="secondary"
        disabled={!preview || downloading}
        onClick={() => void download()}
      >
        {t(variant === "player" ? m.downloadRecording : m.downloadTranscript)}
      </Button>
    </div>
  );
  const body = error ? (
    <div className="text-sm text-app-danger" role="alert">
      {error}{" "}
      <Button
        onClick={() => setAttempt((value) => value + 1)}
        size="compact"
        tone="secondary"
      >
        {t(commonMessages.retry)}
      </Button>
    </div>
  ) : !preview ? (
    <p className="text-sm text-app-muted" role="status">
      {t(variant === "player" ? m.loadingRecording : m.loadingTranscript)}
    </p>
  ) : preview.decision.kind === "download" ? (
    <p className="text-sm text-app-muted">{t(m.previewUnavailable)}</p>
  ) : (
    <ArtifactContentRendererLoader
      kind={preview.decision.kind}
      filename={filename}
      mediaType={preview.version.media_type}
      blob={preview.blob}
      objectUrl={preview.objectUrl}
      previewUrl={preview.previewUrl}
      textContent={preview.textContent}
      sourceSizeBytes={preview.sourceSizeBytes}
      presentation="knowledge"
    />
  );
  if (variant === "player") {
    if (error)
      return (
        <section
          aria-label={t(m.recording)}
          className="flex items-center gap-3 rounded-xl border border-app-border bg-app-surface px-3 py-2.5 text-sm"
        >
          <span className="min-w-0 flex-1 text-app-danger" role="alert">
            {error}
          </span>
          <Button
            onClick={() => setAttempt((value) => value + 1)}
            size="compact"
            tone="secondary"
          >
            {t(commonMessages.retry)}
          </Button>
        </section>
      );
    const playable =
      preview?.objectUrl &&
      preview.decision.kind === "media" &&
      preview.version.media_type.toLowerCase().startsWith("audio/");
    return (
      <MeetingAudioPlayer
        downloadDisabled={!preview || downloading}
        filename={filename}
        mediaType={preview?.version.media_type}
        onDownload={() => void download()}
        src={playable ? preview.objectUrl : undefined}
        status={
          !preview
            ? t(commonMessages.loading)
            : playable
              ? undefined
              : t(m.previewUnavailableListen)
        }
      />
    );
  }
  return (
    <>
      {header}
      {body}
    </>
  );
}
