import {
  AlertCircleIcon,
  ArrowDown01Icon,
  Cancel01Icon,
  CheckmarkCircle01Icon,
  GridViewIcon,
  Upload01Icon,
  File01Icon,
  Link01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { AppLogo, AppLogoTile } from "@/features/apps/app-logo";
import { webSearchBackendFreeTier } from "@/features/web-search/web-search-backend-text";
import {
  isWebSearchKeyBackend,
  webSearchBackendInfoQueryOptions,
  webSearchBackendName,
} from "@/features/web-search/web-search-backends";
import { WebSearchKeyForm } from "@/features/web-search/web-search-key-form";
import { WebSearchKeysUnavailable } from "@/features/web-search/web-search-keys-unavailable";
import { webSearchBackendLogo } from "@/features/web-search/web-search-logos";
import {
  ConnectAppStatus,
  useConnectAppFlow,
} from "@/features/apps/connect-app-flow";
import {
  externalAppsQueryOptions,
  externalConnectionsQueryOptions,
} from "@/features/apps/connected-apps-queries";
import {
  activeExternalConnections,
  openPendingExternalConnection,
  accountIdentityText,
} from "@/features/apps/connection-state";
import { teamHubDone } from "@/features/teamhub/teamhub-api";
import {
  createTeamHubIdempotencyKey,
  TeamHubError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { translate, type Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { formatBytes } from "@/lib/format-bytes";
import { isImeComposition } from "@/lib/ime";
import type {
  TeamHubExternalApp,
  TeamHubExternalConnection,
  TeamHubMessageAttachmentUpload,
} from "@/features/teamhub/teamhub-types";

import { cardButtonClassName } from "./card-button-styles";
import {
  CardActions,
  CardBox,
  CardButton,
  CardDone,
  CardError,
  CardFlushList,
  CardHeader,
} from "./card-shell";
import { cardPromptsMessages } from "./card-prompts.messages";
import { expiredOutcomeMeta } from "./card-expired-outcome";
import { cardsMessages } from "./cards.messages";
import { ConnectedAppIcon } from "./connected-app-identity";
import { connectedAppDisplayName } from "./connected-app-names";
import type {
  DecisionMessageCard,
  DecisionProps,
} from "./room-message-card-contract";
import { useCardDecision } from "./use-card-decision";

type Card = DecisionMessageCard;

type Props = DecisionProps & { roomId: string };

// The sources card mirrors TeamHub's answer limits.
const MAX_LINKS = 5;
const MAX_LINK_LENGTH = 2048;
const MAX_FILES = 5;

const listClassName = "flex w-full flex-col";
const rowClassName = "flex min-h-12 min-w-0 items-center gap-2.5 p-2";

/** The AnotherMe setup decisions: connect an app, optionally add a web search
 * API key, then share links or files through the link and upload slot. An
 * answered card keeps its box with how it ended in place of the replies. */
export function ProfileSetupDecision(props: Props) {
  if (props.card.kind === "profile_setup_apps") {
    return <ProfileSetupApps {...props} />;
  }
  if (props.card.kind === "profile_setup_web_search") {
    return <ProfileSetupWebSearch {...props} />;
  }
  return <ProfileSetupSources {...props} />;
}

/** The Agent's ask, then the rows and the replies, or how it ended. */
function SetupCard({
  connectedCount = 0,
  actions,
  card,
  children,
  error,
}: {
  actions?: ReactNode;
  connectedCount?: number;
  card: Card;
  children?: ReactNode;
  error?: string | null;
}) {
  const t = useT();
  const done = card.status === "pending" ? null : setupDone(card, t);
  const apps = card.kind === "profile_setup_apps";
  const search = card.kind === "profile_setup_web_search";
  const hint = search
    ? cardPromptsMessages.profileSetupWebSearch
    : actions && !apps
      ? cardsMessages.setupSourcesHint
      : undefined;
  const badge =
    actions && connectedCount > 0 ? (
      <span className="card-hero-badge is-success">
        <Icon icon={CheckmarkCircle01Icon} size={13} />
        {t(cardsMessages.connectedCount, { count: connectedCount })}
      </span>
    ) : actions && !apps ? (
      <span className="card-hero-badge">{t(cardsMessages.optional)}</span>
    ) : undefined;
  return (
    <CardBox
      context={
        <CardHeader
          badge={badge}
          icon={<Icon icon={apps ? GridViewIcon : Link01Icon} size={19} />}
          iconVariant="system"
          subtitle={
            hint
              ? t(hint)
              : search
                ? t(cardsMessages.webSearch)
                : t(cardsMessages.setupStep, { step: apps ? 1 : 2 })
          }
          title={t(
            apps
              ? cardsMessages.setupAppsTitle
              : search
                ? cardsMessages.connectWebSearch
                : cardsMessages.setupSourcesTitle,
          )}
        />
      }
      label={t(cardsMessages.labelAnotherMeSetup)}
    >
      <div className="mt-3">{children}</div>
      {done ? (
        <CardDone icon={done.icon} text={done.text} tone={done.tone} />
      ) : actions ? (
        <CardActions>{actions}</CardActions>
      ) : null}
      {error ? <CardError>{error}</CardError> : null}
    </CardBox>
  );
}

/** How an answered setup card ended, in a few words. */
function setupDone(card: Card, t: Translate) {
  const decision =
    card.status === "answered" ? card.answer?.decision : undefined;
  const links = card.answer?.links?.length ?? 0;
  const files = card.answer?.attachment_upload_ids?.length ?? 0;
  const linkCount = t(cardsMessages.linkCount, { count: links });
  const fileCount = t(cardsMessages.fileCount, { count: files });
  if (decision === "connected")
    return {
      icon: Tick02Icon,
      text: t(cardsMessages.connected),
      tone: "success" as const,
    };
  if (decision === "done")
    return {
      icon: Tick02Icon,
      text:
        links && files
          ? t(cardsMessages.sharedLinksAndFiles, {
              files: fileCount,
              links: linkCount,
            })
          : links || files
            ? t(cardsMessages.sharedItems, {
                items: links ? linkCount : fileCount,
              })
            : t(cardsMessages.nothingShared),
      tone: "success" as const,
    };
  if (decision === "skipped")
    return {
      icon: Cancel01Icon,
      text: t(cardsMessages.skipped),
      tone: "muted" as const,
    };
  if (card.status === "denied")
    return {
      icon: Cancel01Icon,
      text: t(cardsMessages.denied),
      tone: "muted" as const,
    };
  if (card.status === "failed")
    return {
      icon: AlertCircleIcon,
      text: t(cardsMessages.failed),
      tone: "danger" as const,
    };
  if (card.status === "unknown")
    return {
      icon: AlertCircleIcon,
      text: t(cardsMessages.resultUnknown),
      tone: "warning" as const,
    };
  const expired = expiredOutcomeMeta(card);
  return {
    icon: expired.icon,
    text: t(expired.text),
    tone: expired.tone,
  };
}

/** What an answered sources card shared. */
function SharedSources({ card }: { card: Card }) {
  const t = useT();
  const links = card.answer?.links ?? [];
  const fileCount = card.answer?.attachment_upload_ids?.length ?? 0;
  if (card.answer?.decision !== "done" || (!links.length && !fileCount))
    return null;
  return (
    <section
      aria-label={t(cardsMessages.sharedSources)}
      className={listClassName}
    >
      {links.map((url) => (
        <SourceRow icon={Link01Icon} key={url} label={linkLabel(url)} />
      ))}
      {fileCount ? (
        <SourceRow
          icon={File01Icon}
          label={t(cardsMessages.fileCount, { count: fileCount })}
        />
      ) : null}
    </section>
  );
}

function ProfileSetupWebSearch(props: Props) {
  const t = useT();
  const decision = useCardDecision(props);
  const { card, canDecide } = decision;
  const { client } = useTeamHubRuntime();
  const list = useQuery(webSearchBackendInfoQueryOptions(client));
  const keyBackends = (list.data?.backends ?? []).filter(isWebSearchKeyBackend);
  const recommended = card.profile_setup?.web_search_backends ?? [
    "exa",
    "tavily",
  ];
  // Providers without a key-check endpoint can be ready with an unverified key.
  const providers = recommended.map((id) => {
    const backend = keyBackends.find((item) => item.id === id);
    return { id, backend, ready: backend?.status === "ready" };
  });
  const canSave = list.data?.can_save_keys !== false;

  return (
    <SetupCard
      actions={
        canDecide ? (
          <SetupReplies
            decision={decision}
            confirmDisabled={!providers.some((provider) => provider.ready)}
          />
        ) : undefined
      }
      card={card}
      error={decision.error}
    >
      <section
        aria-label={t(cardsMessages.connectWebSearch)}
        className={listClassName}
      >
        {providers.map(({ id, backend, ready }) => {
          const name = backend?.name ?? webSearchBackendName(id);
          const freeTier = backend && webSearchBackendFreeTier(backend, t);
          return (
            <div className="flex flex-col gap-1.5 p-2" key={id}>
              <div className="flex min-w-0 items-center gap-2.5">
                <AppLogoTile name={name} small url={webSearchBackendLogo(id)} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-app-ink">
                    {name}
                  </p>
                  {freeTier ? (
                    <p className="text-xs text-pretty text-app-muted [overflow-wrap:anywhere]">
                      {freeTier}
                    </p>
                  ) : null}
                </div>
                {ready ? (
                  <span className="flex shrink-0 items-center gap-1.5 text-xs text-app-muted">
                    <span
                      aria-hidden
                      className="size-1.5 shrink-0 rounded-full bg-[var(--app-status-success-text)]"
                    />
                    <span>{t(cardsMessages.connected)}</span>
                  </span>
                ) : null}
              </div>
              {canDecide && !ready && canSave ? (
                <div className="sm:pl-9.5">
                  <WebSearchKeyForm
                    backend={backend ?? { id, name }}
                    submitClassName={cardButtonClassName("primary", true)}
                  />
                </div>
              ) : null}
            </div>
          );
        })}
        {canDecide && !canSave ? (
          <div className="px-2 pt-1 text-xs">
            <WebSearchKeysUnavailable />
          </div>
        ) : null}
      </section>
    </SetupCard>
  );
}

function ProfileSetupApps(props: Props) {
  const t = useT();
  const decision = useCardDecision(props);
  const { card, canDecide } = decision;
  const { client } = useTeamHubRuntime();
  const catalog = useQuery(externalAppsQueryOptions(client));
  const connections = useQuery({
    ...externalConnectionsQueryOptions(client),
    enabled: canDecide,
  });
  const [expanded, setExpanded] = useState(false);
  const apps = card.profile_setup?.apps ?? [];
  const moreApps = card.profile_setup?.more_apps ?? [];
  const connectedApps = new Set(
    activeExternalConnections(connections.data?.connections ?? []).map(
      (connection) => connection.provider,
    ),
  );
  const catalogApp = (key: string) =>
    catalog.data?.apps.find((app) => app.key === key);

  return (
    <SetupCard
      connectedCount={
        [...apps, ...moreApps].filter((key) => connectedApps.has(key)).length
      }
      actions={canDecide ? <SetupReplies decision={decision} /> : undefined}
      card={card}
      error={decision.error}
    >
      <section aria-label={t(cardsMessages.connectYourApps)}>
        <CardFlushList>
          {[...apps, ...(expanded ? moreApps : [])].map((key) => (
            <SetupAppRow
              app={catalogApp(key)}
              appKey={key}
              connections={(connections.data?.connections ?? []).filter(
                (connection) => connection.provider === key,
              )}
              interactive={canDecide}
              key={key}
              catalogLoaded={catalog.isSuccess}
              showConnections={canDecide}
            />
          ))}
        </CardFlushList>
        {moreApps.length > 0 && !expanded && card.status === "pending" ? (
          <button
            className="mt-1.5 flex min-h-7 items-center gap-1.5 self-start rounded-md text-xs font-medium text-app-muted hover:text-app-ink"
            onClick={() => setExpanded(true)}
            type="button"
          >
            {t(cardsMessages.more)}
            <Icon icon={ArrowDown01Icon} size={14} />
          </button>
        ) : null}
      </section>
    </SetupCard>
  );
}

function SetupAppRow({
  app,
  appKey,
  catalogLoaded,
  connections,
  interactive,
  showConnections,
}: {
  app?: TeamHubExternalApp;
  appKey: string;
  catalogLoaded: boolean;
  connections: TeamHubExternalConnection[];
  interactive: boolean;
  showConnections: boolean;
}) {
  const t = useT();
  const flow = useConnectAppFlow();
  const name = appName(app, appKey);
  const active = showConnections
    ? activeExternalConnections(connections)[0]
    : undefined;
  const pending = openPendingExternalConnection(connections, appKey);
  const verifying = connections.some(
    (connection) =>
      connection.status === "pending" &&
      connection.status_error_code === "provider_identity_unavailable",
  );
  return (
    <div>
      <div className="flex min-h-12 items-center gap-3">
        <span className="flex size-5 shrink-0 items-center justify-center [&>img]:size-5 [&>img]:object-contain">
          {app?.logo_url ? (
            <AppLogo name={name} size="sm" url={app.logo_url} />
          ) : (
            <ConnectedAppIcon appKey={appKey} size={20} />
          )}
        </span>
        <span className="min-w-0 flex-auto truncate font-medium text-app-ink">
          {name}
        </span>
        {active ? (
          <span className="flex min-w-0 max-w-[60%] items-center gap-1.5 text-xs text-app-success">
            <Icon icon={CheckmarkCircle01Icon} size={15} className="shrink-0" />
            <span className="truncate">
              {accountIdentityText(active.provider, active.identity_label) ??
                t(cardsMessages.connected)}
            </span>
          </span>
        ) : verifying && showConnections ? (
          <span className="text-xs text-muted-foreground" role="status">
            {t(cardsMessages.verifyingConnection)}
          </span>
        ) : app && showConnections ? (
          <CardButton
            aria-label={t(cardsMessages.connectApp, { name })}
            disabled={
              !interactive || !flow.canStart(app) || flow.connection.isPending
            }
            onClick={() => flow.start(app, pending)}
            inline
            tone="subtle"
          >
            {t(
              pending
                ? cardsMessages.continueConnecting
                : cardsMessages.connect,
            )}
          </CardButton>
        ) : showConnections && catalogLoaded && !app ? (
          <span className="text-xs text-muted-foreground">
            {t(cardsMessages.notAvailableYet)}
          </span>
        ) : null}
      </div>
      {interactive ? <ConnectAppStatus className="mt-1.5" flow={flow} /> : null}
    </div>
  );
}

type SourceItem =
  | { kind: "link"; url: string }
  | {
      controller: AbortController;
      error?: string;
      file: File;
      id: string;
      kind: "file";
      progress: number;
      upload?: TeamHubMessageAttachmentUpload;
    };

function ProfileSetupSources(props: Props) {
  const t = useT();
  const { roomId } = props;
  const decision = useCardDecision(props, (cause) =>
    cause instanceof TeamHubError &&
    cause.code === "ATTACHMENT_UPLOAD_UNAVAILABLE"
      ? translate(cardsMessages.fileNoLongerAvailable)
      : undefined,
  );
  const { card, canDecide } = decision;
  const { client } = useTeamHubRuntime();
  const [items, setItems] = useState<SourceItem[]>([]);
  const [draft, setDraft] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const links = items.flatMap((item) =>
    item.kind === "link" ? [item.url] : [],
  );
  const files = items.filter((item) => item.kind === "file");
  const uploading = files.some((item) => !item.upload && !item.error);
  const failedUpload = files.some((item) => item.error);

  function updateFile(id: string, change: Partial<SourceItem>) {
    setItems((current) =>
      current.map((item) =>
        item.kind === "file" && item.id === id
          ? ({ ...item, ...change } as SourceItem)
          : item,
      ),
    );
  }

  function validateLink(link: string) {
    return !isProfileSourceLink(link)
      ? translate(cardsMessages.linkInvalid)
      : links.includes(link)
        ? translate(cardsMessages.linkAlreadyAdded)
        : links.length >= MAX_LINKS
          ? translate(cardsMessages.linkLimit, { max: MAX_LINKS })
          : null;
  }

  function addLink() {
    const link = draft.trim();
    if (!link) return;
    const error = validateLink(link);
    setInputError(error);
    if (error) return;
    setItems((current) => [...current, { kind: "link", url: link }]);
    setDraft("");
  }

  async function upload(id: string, file: File, controller: AbortController) {
    try {
      const result = await client.uploadMessageAttachment(
        roomId,
        file,
        createTeamHubIdempotencyKey(),
        {
          onProgress: (progress) => updateFile(id, { progress }),
          signal: controller.signal,
        },
      );
      // Removed while the upload finished: release it as the composer does.
      if (controller.signal.aborted) {
        await cancelAttachmentUpload(client, roomId, result.id);
        return;
      }
      updateFile(id, { progress: 1, upload: result });
    } catch (caught) {
      if (controller.signal.aborted) return;
      updateFile(id, {
        error:
          caught instanceof Error
            ? caught.message
            : translate(cardsMessages.uploadFailed),
      });
    }
  }

  function addFiles(selected: File[]) {
    const room = MAX_FILES - files.length;
    setInputError(
      selected.length > room
        ? translate(cardsMessages.fileLimit, { max: MAX_FILES })
        : null,
    );
    const added = selected.slice(0, Math.max(room, 0)).map((file) => ({
      controller: new AbortController(),
      file,
      id: createTeamHubIdempotencyKey(),
      kind: "file" as const,
      progress: 0,
    }));
    setItems((current) => [...current, ...added]);
    for (const item of added) void upload(item.id, item.file, item.controller);
  }

  function removeFile(id: string) {
    const item = files.find((candidate) => candidate.id === id);
    if (!item || item.kind !== "file") return;
    item.controller.abort();
    if (item.upload) {
      void cancelAttachmentUpload(client, roomId, item.upload.id);
    }
    setItems((current) =>
      current.filter(
        (candidate) => candidate.kind !== "file" || candidate.id !== id,
      ),
    );
    setInputError(null);
  }

  return (
    <SetupCard
      actions={
        canDecide ? (
          <SetupReplies
            decision={decision}
            confirmDisabled={uploading || failedUpload}
            onDone={() => {
              const pendingLink = draft.trim();
              const error = pendingLink ? validateLink(pendingLink) : null;
              if (error) {
                setInputError(error);
                return;
              }
              void decision.submit({
                decision: "done",
                attachmentUploadIds: files.flatMap((item) =>
                  item.kind === "file" && item.upload ? [item.upload.id] : [],
                ),
                links: pendingLink ? [...links, pendingLink] : links,
              });
            }}
          />
        ) : undefined
      }
      card={card}
      error={decision.error}
    >
      {canDecide ? (
        <>
          <section
            aria-label={t(cardsMessages.websiteOrFiles)}
            className={listClassName}
          >
            {items.map((item) =>
              item.kind === "link" ? (
                <LinkRow
                  key={item.url}
                  url={item.url}
                  onRemove={() =>
                    setItems((current) =>
                      current.filter((candidate) => candidate !== item),
                    )
                  }
                />
              ) : (
                <SourceRow
                  icon={File01Icon}
                  key={item.id}
                  label={item.file.name}
                  trailing={
                    <>
                      {item.error ? (
                        <span className="text-xs text-app-danger" role="alert">
                          {item.error}
                        </span>
                      ) : (
                        <span className="text-xs text-app-muted tabular-nums">
                          {item.upload
                            ? t(cardsMessages.uploadedSize, {
                                size: formatBytes(item.file.size),
                              })
                            : `${Math.round(item.progress * 100)}%`}
                        </span>
                      )}
                      <Button
                        data-voice-risk="never"
                        aria-label={t(cardsMessages.removeItem, {
                          name: item.file.name,
                        })}
                        onClick={() => removeFile(item.id)}
                        size="compactIcon"
                        tone="ghost"
                      >
                        <Icon icon={Cancel01Icon} size={14} />
                      </Button>
                    </>
                  }
                />
              ),
            )}
            <p className="mb-1.5 text-xs font-medium">
              {t(cardsMessages.personalLink)}
            </p>
            <div className="flex items-center gap-2">
              <input
                aria-label={t(cardsMessages.pasteLink)}
                className="ui-field-control min-w-0 flex-1 px-3 text-sm text-foreground outline-app-focus placeholder:text-app-placeholder"
                onChange={(event) => {
                  setDraft(event.target.value);
                  setInputError(null);
                }}
                onKeyDown={(event) => {
                  // Enter while an input method is composing picks a
                  // candidate; it must not add the draft.
                  if (event.key !== "Enter" || isImeComposition(event)) return;
                  event.preventDefault();
                  addLink();
                }}
                placeholder={t(cardsMessages.pasteLink)}
                value={draft}
              />
              <CardButton
                disabled={!draft.trim()}
                onClick={addLink}
                inline
                tone="subtle"
              >
                {t(cardsMessages.addLink)}
              </CardButton>
            </div>
            <Button
              disabled={files.length >= MAX_FILES}
              onClick={() => fileInput.current?.click()}
              className="mt-2 gap-2 self-start px-0 text-app-muted"
              size="compact"
              tone="ghost"
            >
              <Icon icon={Upload01Icon} size={15} />
              {t(cardsMessages.uploadFiles)}
            </Button>
            <input
              aria-label={t(cardsMessages.uploadFiles)}
              className="hidden"
              multiple
              onChange={(event) => {
                addFiles(Array.from(event.target.files ?? []));
                event.target.value = "";
              }}
              ref={fileInput}
              type="file"
            />
          </section>
          <p
            className={items.length ? "pb-1 text-xs text-app-muted" : "sr-only"}
            role="status"
          >
            {items.length
              ? t(cardsMessages.sourcesAddedHint)
              : t(cardsMessages.sourcesEmptyHint)}
          </p>
          {inputError ? (
            <p className="pb-1 text-xs text-app-danger" role="alert">
              {inputError}
            </p>
          ) : null}
        </>
      ) : (
        <SharedSources card={card} />
      )}
    </SetupCard>
  );
}

function LinkRow({ url, onRemove }: { url: string; onRemove: () => void }) {
  const t = useT();
  return (
    <SourceRow
      icon={Link01Icon}
      label={linkLabel(url)}
      trailing={
        <>
          <span className="text-xs text-app-muted">
            {t(cardsMessages.added)}
          </span>
          <Button
            data-voice-risk="never"
            aria-label={t(cardsMessages.removeItem, { name: url })}
            onClick={onRemove}
            size="compactIcon"
            tone="ghost"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </Button>
        </>
      }
    />
  );
}

function SourceRow({
  icon,
  label,
  trailing,
}: {
  icon: typeof Link01Icon;
  label: string;
  trailing?: ReactNode;
}) {
  return (
    <div className={rowClassName}>
      <span className="flex size-10 shrink-0 items-center justify-center [&>svg]:size-6 [&>img]:size-7 text-app-ink">
        <Icon icon={icon} size={16} />
      </span>
      <span className="min-w-0 flex-1 truncate text-sm text-app-ink">
        {label}
      </span>
      {trailing}
    </div>
  );
}

function SetupReplies({
  decision,
  confirmDisabled,
  onDone,
}: {
  decision: ReturnType<typeof useCardDecision>;
  confirmDisabled?: boolean;
  onDone?: () => void;
}) {
  const t = useT();
  return (
    <>
      <CardButton
        disabled={decision.submitting}
        onClick={() => void decision.submit({ decision: "skipped" })}
        tone="subtle"
      >
        {t(onDone ? cardsMessages.skip : cardsMessages.skipForNow)}
      </CardButton>
      <CardButton
        disabled={decision.submitting || confirmDisabled}
        onClick={
          onDone ?? (() => void decision.submit({ decision: "connected" }))
        }
        tone="primary"
      >
        {t(onDone ? cardsMessages.thatsAll : cardsMessages.replyConnected)}
      </CardButton>
    </>
  );
}

function appName(app: TeamHubExternalApp | undefined, key: string) {
  return app?.display_name ?? connectedAppDisplayName(key);
}

function isProfileSourceLink(value: string) {
  if (value.length > MAX_LINK_LENGTH || /\s/.test(value)) return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") && !!url.host
    );
  } catch {
    return false;
  }
}

function linkLabel(value: string) {
  const url = new URL(value);
  return url.pathname === "/" && !url.search
    ? url.hostname
    : `${url.hostname}${url.pathname}${url.search}`;
}

function cancelAttachmentUpload(
  client: TeamHubClient,
  roomId: string,
  attachmentUploadId: string,
) {
  return teamHubDone(
    client.api.DELETE(
      "/v0/rooms/{roomId}/message-attachment-uploads/{attachmentUploadId}",
      { params: { path: { roomId, attachmentUploadId } } },
    ),
  );
}
