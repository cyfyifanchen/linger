import { Link } from "react-router";
import { splitPluginModelId } from "@/features/local-computer/local-plugin-brand";
import { pluginsMessages } from "@/features/plugins/plugins.messages";
import { formatLocale } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { formatDateTime } from "@/lib/date-format";
import {
  type PropsWithChildren,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";

import { localRuntimeMessage } from "@/features/local-computer/local-runtime-message";
import type {
  TeamHubLocalComputer,
  TeamHubRoom,
  TeamHubTenantAgent,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";
import {
  ChatComposerNotice,
  ChatNoticeRetryButton,
  ChatSoftBanner,
} from "./chat-notice-bar";
import {
  clearDismissedRuntimeNotice,
  dismissRuntimeNotice,
  readDismissedRuntimeNotice,
  subscribeChatNoticeDismissals,
} from "./chat-notice-dismissal";
import { composerMessages } from "./composer.messages";

export function projectDirectPeerState(
  room: TeamHubRoom,
  agents: TeamHubTenantAgent[] | undefined,
  availabilitySnapshots: TeamHubTenantAgentAvailabilitySnapshot[] | undefined,
  computers?: readonly TeamHubLocalComputer[],
) {
  const directAgent =
    room.kind === "direct" && room.direct_peer?.kind === "agent"
      ? agents?.find((agent) => agent.actor.id === room.direct_peer?.id)
      : undefined;
  const runtimeStatus = availabilitySnapshots?.find(
    (snapshot) => snapshot.actor_id === directAgent?.actor.id,
  )?.local_runtime_status;
  const placement = directAgent?.runtime.placement;
  const pluginId =
    placement?.runtime_type === "acp"
      ? splitPluginModelId(directAgent?.runtime.model)?.pluginId
      : undefined;
  const computer = pluginId
    ? computers?.find((c) => c.computer_id === placement?.computer_id)
    : undefined;
  const plugin = computer?.local_plugins?.find((p) => p.id === pluginId);
  // A missing inventory from a legacy or disconnected Computer is inconclusive.
  const blockedPlugin =
    computer?.status === "online" &&
    (computer.local_plugins !== undefined ||
      computer.allow_unverified_plugins !== undefined) &&
    (!plugin?.enabled || plugin.status !== "ready")
      ? `/t/${encodeURIComponent(room.tenant_id)}/settings/plugins?computer=${encodeURIComponent(computer.computer_id)}`
      : undefined;
  const runtimeHealthy =
    directAgent?.runtime.placement?.type === "local" &&
    runtimeStatus?.status === "ready" &&
    (!runtimeStatus.connection_status ||
      runtimeStatus.connection_status === "connected");

  return {
    scopeId: `${room.tenant_id}:${room.id}`,
    deleted: room.kind === "direct" && room.direct_peer_active === false,
    directoryUnavailable:
      room.kind === "direct" &&
      room.direct_peer?.kind === "agent" &&
      !directAgent &&
      (agents !== undefined || room.direct_peer_active !== true),
    blockedPlugin,
    runtimeHealthy,
    runtimeStatusUnavailable:
      directAgent?.runtime.placement?.type === "local" && !runtimeStatus,
    runtimeIssue: runtimeHealthy ? undefined : runtimeStatus,
  };
}

export const directPeerCanCompose = (
  state: ReturnType<typeof projectDirectPeerState>,
): boolean => !state.deleted && !state.directoryUnavailable;

function runtimeNoticeSignature(
  state: ReturnType<typeof projectDirectPeerState>,
): string | undefined {
  if (state.runtimeStatusUnavailable) return "status_unavailable";
  const status = state.runtimeIssue;
  if (!status) return undefined;
  return [
    status.computer_id,
    status.runtime_type,
    status.status,
    status.connection_status ?? "",
    status.error_code ?? "",
  ].join(":");
}

function DirectPeerAvailability({
  children,
  onRetry,
  state,
}: PropsWithChildren<{
  onRetry: () => void;
  state: ReturnType<typeof projectDirectPeerState>;
}>) {
  const t = useT();
  const signature = runtimeNoticeSignature(state);
  const dismissedSignature = useSyncExternalStore(
    subscribeChatNoticeDismissals,
    () => readDismissedRuntimeNotice(state.scopeId),
    () => undefined,
  );

  // Clear persisted dismissal once the local runtime is confirmed healthy so a
  // later outage or auth drop surfaces again.
  useEffect(() => {
    if (state.runtimeHealthy) {
      clearDismissedRuntimeNotice(state.scopeId);
    }
  }, [state.runtimeHealthy, state.scopeId]);

  if (state.deleted) return null;
  if (state.directoryUnavailable) {
    return <AgentDirectoryUnavailableNotice onRetry={onRetry} />;
  }
  const dismissed = Boolean(signature && dismissedSignature === signature);
  return (
    <>
      {state.blockedPlugin ? (
        <ChatComposerNotice
          role="status"
          tone="neutral"
          action={
            <Link className="shrink-0 underline" to={state.blockedPlugin}>
              {t(pluginsMessages.manage)}
            </Link>
          }
        >
          {t(pluginsMessages.unavailable)}
        </ChatComposerNotice>
      ) : !dismissed && state.runtimeStatusUnavailable ? (
        <ChatComposerNotice
          onDismiss={
            signature
              ? () => dismissRuntimeNotice(state.scopeId, signature)
              : undefined
          }
          role="status"
          tone="neutral"
        >
          {t(composerMessages.localAgentStatusUnavailable)}
        </ChatComposerNotice>
      ) : !dismissed && state.runtimeIssue ? (
        <LocalRuntimeAttentionNotice
          onDismiss={
            signature
              ? () => dismissRuntimeNotice(state.scopeId, signature)
              : undefined
          }
          status={state.runtimeIssue}
        />
      ) : null}
      {children}
    </>
  );
}

export function RoomComposerDock({
  children,
  onRetry,
  outboxError,
  state,
}: PropsWithChildren<{
  onRetry: () => void;
  outboxError?: string;
  state: ReturnType<typeof projectDirectPeerState>;
}>) {
  const [dismissedOutboxError, setDismissedOutboxError] = useState<
    string | undefined
  >();
  if (!outboxError && dismissedOutboxError !== undefined) {
    setDismissedOutboxError(undefined);
  }
  return (
    <div className="room-composer-dock shrink-0 px-3">
      {outboxError && dismissedOutboxError !== outboxError ? (
        <ChatComposerNotice
          onDismiss={() => setDismissedOutboxError(outboxError)}
          role="alert"
          tone="danger"
        >
          {outboxError}
        </ChatComposerNotice>
      ) : null}
      <DirectPeerAvailability onRetry={onRetry} state={state}>
        {children}
      </DirectPeerAvailability>
    </div>
  );
}

function AgentDirectoryUnavailableNotice({ onRetry }: { onRetry: () => void }) {
  const t = useT();
  return (
    <div className="py-2">
      <ChatSoftBanner
        action={<ChatNoticeRetryButton onClick={onRetry} />}
        role="alert"
        tone="danger"
      >
        {t(composerMessages.agentStatusUnavailable)}
      </ChatSoftBanner>
    </div>
  );
}

function LocalRuntimeAttentionNotice({
  onDismiss,
  status,
}: {
  onDismiss?: () => void;
  status: NonNullable<
    TeamHubTenantAgentAvailabilitySnapshot["local_runtime_status"]
  >;
}) {
  const { language, t } = useTranslation();
  const reconnecting = status.connection_status === "reconnecting";
  const unknown =
    status.status === "unknown" || status.connection_status === "unknown";
  const transient =
    (reconnecting || unknown) &&
    (status.status === "ready" || status.status === "unknown");
  const reason = transient
    ? t(
        reconnecting
          ? composerMessages.reconnectingLocalComputer
          : composerMessages.checkingLocalComputer,
        { computer: status.display_name },
      )
    : (localRuntimeMessage(
        status,
        status.runtime_type,
        status.display_name,
        t,
      ) ?? t(composerMessages.checkLocalRuntime));

  return (
    <ChatComposerNotice
      onDismiss={transient ? undefined : onDismiss}
      pulse={transient}
      role="status"
      title={
        status.observed_at
          ? t(composerMessages.lastConfirmedAt, {
              time: formatDateTime(
                status.observed_at,
                undefined,
                formatLocale(language),
              ),
            })
          : status.message
      }
      tone={transient ? "neutral" : "warning"}
    >
      <span
        className={transient ? "text-app-muted" : "font-medium text-app-ink"}
      >
        {reason}
      </span>
    </ChatComposerNotice>
  );
}
