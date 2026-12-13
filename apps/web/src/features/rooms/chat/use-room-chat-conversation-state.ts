import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import type {
  TeamHubActorRef,
  TeamHubDocument,
  TeamHubLocalComputer,
  TeamHubMessage,
  TeamHubRoomMember,
  TeamHubSkillManifest,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";

import { useT } from "@/i18n/use-translation";
import { readRoomComposerDraft } from "../room-drafts";
import { anotherMeQueryOptions, roomDocumentsQueryKey } from "../room-queries";
import { useDocumentCardMetadata } from "../files/use-document-card-metadata";
import {
  hasAgentStreamingStatusDockEntries,
  type MessageTimelineBottomClearance,
} from "./message-timeline";
import type { MessageSkillOption } from "./message-composer-references";
import type { VoiceLiveLine } from "./voice-mode/live/voice-live-arbiter";
import type { VoiceModePresentation } from "./voice-mode/voice-mode-controls";
import {
  countVoiceLiveDraftEntries,
  resolveRoomLiveReplies,
  type VoiceLiveDraft,
  type VoiceLiveReply,
} from "./voice-mode/voice-live-draft";
import { collectPendingVoiceTurnIds } from "./voice-mode/voice-turn-key";
import { voiceModeStatusLabel } from "./voice-mode/voice-mode-presentation";
import { useOptionalVoiceModeSession } from "./voice-mode/voice-mode-session";
import { createDirectRoomMessagePresenter } from "./direct-room-message";
import { useRoomBackgroundTasks } from "./use-room-background-tasks";
import { useRoomMentionOptions } from "./use-room-mention-options";
import {
  orderRoomMessages,
  useRoomConversation,
} from "./use-room-conversation";
import { useRoomMessageInteractions } from "./use-room-message-interactions";
import { useAnotherMeOnboarding } from "./use-another-me-onboarding";
import { useRoomTimelineScroll } from "./use-room-timeline-scroll";
import type { RoomChatData } from "./use-room-chat-data";

const EMPTY_LIVE_REPLY_IDS: ReadonlySet<string> = new Set();
const EMPTY_LOCAL_COMPUTERS: readonly TeamHubLocalComputer[] = [];
const SKILL_MANIFEST_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
// Matches TeamHub's 60s post-close acceptance window for live-worker reply
// persistence retries so late-arriving spoken replies are still recognized.
const POST_CLOSE_LIVE_REPLY_WINDOW_MS = 60_000;

interface RetainedClosedLiveSession {
  readonly actor: TeamHubActorRef | undefined;
  readonly excludedMessageIdsByLineId: ReadonlyMap<string, ReadonlySet<string>>;
  readonly roomId: string;
  readonly startedAt: string;
  readonly transcript: readonly VoiceLiveLine[];
}

/**
 * Owns the Room conversation: presented messages, composer options, message
 * delivery, the voice live draft and timeline scrolling.
 */
export function useRoomChatConversationState({
  client,
  composerDocuments,
  composition,
  identity,
  linkedInTimeline,
  linkedMessage,
  linkedMessageId,
  members,
  messages,
  messagesQuery,
  navigation,
  recordMessagePresentation,
  room,
  roomDocuments,
  roomId,
  skillManifests,
  tenantId,
}: RoomChatData) {
  const onboarding = useAnotherMeOnboarding({
    accountId: identity.account.id,
    pages: messages.data.pages,
    room,
  });
  const {
    interactionMessages,
    linkedPresentedMessage,
    orderedMessages,
    presentedMessages,
  } = usePresentedRoomMessages({
    directPeer: room.direct_peer,
    linkedMessage: linkedMessage.data,
    pages: onboarding.pages,
  });
  const firstMessageId = orderedMessages[0]?.id;
  const draftScope = { accountId: identity.account.id, roomId, tenantId };
  const initialDraft = readRoomComposerDraft(draftScope);
  const currentActorId = identity.actors.find(
    (actor) => actor.tenant_id === tenantId,
  )?.id;
  const { agentAvailability, agentDirectory, mentionOptions } =
    useRoomMentionOptions({
      client,
      currentActorId,
      members,
      tenantId,
    });
  const { metadata: documentMetadata, loadingIds: loadingDocumentIds } =
    useDocumentCardMetadata(
      client,
      tenantId,
      roomDocuments.data?.items ?? [],
      interactionMessages,
      { documentsPending: roomDocuments.isPending },
    );
  const localComputers = useQuery(localComputersQueryOptions(client, tenantId));
  const { documentOptions, documentTitles, skillOptions } =
    useRoomComposerOptions(
      composerDocuments,
      agentDirectory.data?.items ?? [],
      members.items,
      skillManifests.data ?? [],
      localComputers.data?.items ?? EMPTY_LOCAL_COMPUTERS,
      tenantId,
    );
  const interactions = useRoomMessageInteractions({
    currentActorId,
    mentionOptions,
    roomId,
    tenantId,
  });
  const conversation = useRoomConversation({
    client,
    composition,
    currentActorId,
    directPeerAgentId:
      room.kind === "direct" && room.direct_peer?.kind === "agent"
        ? room.direct_peer.id
        : undefined,
    documentsQueryKey: roomDocumentsQueryKey(tenantId, roomId),
    enabled: room.participation !== "left",
    messages: orderedMessages,
    messagesQueryKey: messagesQuery.queryKey,
    onMessagePresented: recordMessagePresentation,
    openLiveActivity: navigation.openLiveActivity,
    outboxScope: draftScope,
    roomId,
    tenantId,
  });
  const t = useT();
  const { agentStreaming, delivery } = conversation;
  const backgroundTasks = useRoomBackgroundTasks({
    client,
    enabled: room.participation !== "left",
    roomId,
    tenantId,
  });
  const currentActor = identity.actors.find(
    (actor) => actor.tenant_id === tenantId && actor.id === currentActorId,
  );
  const voiceSession = useOptionalVoiceModeSession()?.session;
  const roomVoiceSession =
    voiceSession?.entered &&
    !voiceSession.closing &&
    voiceSession.target.roomId === roomId
      ? voiceSession
      : undefined;
  const roomLiveSession = roomVoiceSession?.live ? roomVoiceSession : undefined;
  const activeRoomLiveSession =
    voiceSession?.live &&
    voiceSession.target.roomId === roomId &&
    (voiceSession.entered || voiceSession.closing)
      ? voiceSession
      : undefined;
  const groupAnotherMeQuery = useQuery({
    ...anotherMeQueryOptions(client, tenantId),
    enabled: Boolean(activeRoomLiveSession && room.kind !== "direct"),
  });
  const groupLiveReplyActor = groupAnotherMeQuery.data?.agent_actor_id
    ? members.items.find(
        (member) =>
          member.actor.kind === "agent" &&
          member.actor.id === groupAnotherMeQuery.data.agent_actor_id,
      )?.actor
    : undefined;
  const liveReplyActor =
    activeRoomLiveSession?.target.recipient ??
    (room.direct_peer?.kind === "agent"
      ? room.direct_peer
      : groupLiveReplyActor);
  const liveTypingAgent =
    roomLiveSession?.live?.thinking && liveReplyActor
      ? {
          display_name: liveReplyActor.display_name,
          id: liveReplyActor.id,
        }
      : undefined;
  // Paced setup or a live voice turn waiting for its first spoken words shows
  // the Agent's thinking dots in the Dock while no Room Run exists.
  const typingAgent = onboarding.typingAgent ?? liveTypingAgent;
  const dock = typingAgent
    ? { ...conversation.dock, typingAgent }
    : conversation.dock;
  const dockVisible = hasAgentStreamingStatusDockEntries({
    ...dock,
    t,
  });
  const reserveDockSlot = Boolean(roomVoiceSession || activeRoomLiveSession);
  const timelineBottomClearance: MessageTimelineBottomClearance =
    (dockVisible || reserveDockSlot) && backgroundTasks.length > 0
      ? "dock_with_pill"
      : backgroundTasks.length > 0
        ? "pill"
        : "default";
  const liveSessionKey = activeRoomLiveSession
    ? `${roomId}:${activeRoomLiveSession.startedAt}`
    : "";
  const [liveReplyBaseline, setLiveReplyBaseline] = useState<{
    excludedByLineId: Map<string, ReadonlySet<string>>;
    sessionKey: string;
  }>(() => ({ excludedByLineId: new Map(), sessionKey: "" }));
  let excludedMessageIdsByLineId =
    liveReplyBaseline.sessionKey === liveSessionKey
      ? liveReplyBaseline.excludedByLineId
      : undefined;
  if (activeRoomLiveSession?.live) {
    const base =
      liveReplyBaseline.sessionKey === liveSessionKey
        ? liveReplyBaseline.excludedByLineId
        : new Map<string, ReadonlySet<string>>();
    const pendingWithoutBaseline = activeRoomLiveSession.live.transcript.filter(
      (line) => line.speaker === "live" && line.pending && !base.has(line.id),
    );
    if (
      liveReplyBaseline.sessionKey !== liveSessionKey ||
      pendingWithoutBaseline.length > 0
    ) {
      const nextMap = new Map(base);
      if (pendingWithoutBaseline.length > 0) {
        const existingMessageIds = new Set(
          presentedMessages.map((message) => message.id),
        );
        for (const line of pendingWithoutBaseline) {
          nextMap.set(line.id, existingMessageIds);
        }
      }
      excludedMessageIdsByLineId = nextMap;
      setLiveReplyBaseline({
        excludedByLineId: nextMap,
        sessionKey: liveSessionKey,
      });
    }
  } else if (liveReplyBaseline.sessionKey !== "") {
    setLiveReplyBaseline({ excludedByLineId: new Map(), sessionKey: "" });
  }
  const activeLiveResolution = useMemo(() => {
    if (!activeRoomLiveSession?.live) return undefined;
    return resolveRoomLiveReplies({
      actor: liveReplyActor,
      excludedMessageIdsByLineId,
      messages: presentedMessages,
      pendingMessages: delivery.outgoing,
      startedAt: activeRoomLiveSession.startedAt,
      transcript: activeRoomLiveSession.live.transcript,
    });
  }, [
    activeRoomLiveSession,
    delivery.outgoing,
    excludedMessageIdsByLineId,
    liveReplyActor,
    presentedMessages,
  ]);
  const unsettledLiveLines = useMemo<readonly VoiceLiveLine[]>(() => {
    const lines: VoiceLiveLine[] = [];
    for (const reply of activeLiveResolution?.replies ?? []) {
      if (reply.id.endsWith(":reply") && reply.text.trim()) {
        lines.push({
          id: reply.id,
          speaker: "live",
          text: reply.text,
        });
      }
    }
    return lines;
  }, [activeLiveResolution]);
  const latestPresentedMessageId = presentedMessages.at(-1)?.id ?? "";
  const activeSnapshotKey = activeRoomLiveSession
    ? `${activeRoomLiveSession.startedAt}|${liveReplyActor?.id ?? ""}|${presentedMessages.length}:${latestPresentedMessageId}|${unsettledLiveLines.map((line) => `${line.id}:${line.text}`).join("\0")}`
    : "";
  const [liveCarryover, setLiveCarryover] = useState<{
    active: {
      key: string;
      snapshot: RetainedClosedLiveSession;
    } | null;
    closed: RetainedClosedLiveSession | null;
    roomId: string;
  }>(() => ({ active: null, closed: null, roomId }));
  let effectiveCarryover = liveCarryover;
  if (liveCarryover.roomId !== roomId) {
    effectiveCarryover = { active: null, closed: null, roomId };
    setLiveCarryover(effectiveCarryover);
  } else if (activeRoomLiveSession) {
    if (
      liveCarryover.active?.key !== activeSnapshotKey ||
      liveCarryover.closed !== null
    ) {
      // Exclude every message already present while Voice Mode is active from
      // post-close matching (even if an earlier turn spoke identical text).
      const existingIds = new Set(
        presentedMessages.map((message) => message.id),
      );
      const excluded = new Map<string, ReadonlySet<string>>();
      for (const line of unsettledLiveLines) {
        excluded.set(line.id, existingIds);
      }
      effectiveCarryover = {
        active: {
          key: activeSnapshotKey,
          snapshot: {
            actor: liveReplyActor,
            excludedMessageIdsByLineId: excluded,
            roomId,
            startedAt: activeRoomLiveSession.startedAt,
            transcript: unsettledLiveLines,
          },
        },
        closed: null,
        roomId,
      };
      setLiveCarryover(effectiveCarryover);
    }
  } else if (liveCarryover.active !== null) {
    effectiveCarryover = {
      active: null,
      closed:
        liveCarryover.active.snapshot.transcript.length > 0
          ? liveCarryover.active.snapshot
          : null,
      roomId,
    };
    setLiveCarryover(effectiveCarryover);
  }
  const closedLiveSession = activeRoomLiveSession
    ? null
    : effectiveCarryover.closed;
  const closedLiveResolution = useMemo(() => {
    if (!closedLiveSession) return undefined;
    return resolveRoomLiveReplies({
      actor: closedLiveSession.actor,
      excludedMessageIdsByLineId: closedLiveSession.excludedMessageIdsByLineId,
      messages: presentedMessages,
      startedAt: closedLiveSession.startedAt,
      transcript: closedLiveSession.transcript,
    });
  }, [closedLiveSession, presentedMessages]);
  const closedAllSettled =
    closedLiveSession !== null &&
    closedLiveResolution !== undefined &&
    closedLiveResolution.replies.length === 0;
  useEffect(() => {
    if (!closedLiveSession) return;
    const delayMs = closedAllSettled ? 0 : POST_CLOSE_LIVE_REPLY_WINDOW_MS;
    const timer = setTimeout(() => {
      setLiveCarryover((current) =>
        current.closed === closedLiveSession
          ? { ...current, closed: null }
          : current,
      );
    }, delayMs);
    return () => clearTimeout(timer);
  }, [closedAllSettled, closedLiveSession]);
  const voiceLiveReplies: readonly VoiceLiveReply[] = roomLiveSession?.live
    ? (activeLiveResolution?.replies ?? [])
    : [];
  const settledLiveReplyMessageIds: ReadonlySet<string> =
    activeRoomLiveSession?.live
      ? (activeLiveResolution?.settledMessageIds ?? EMPTY_LIVE_REPLY_IDS)
      : (closedLiveResolution?.settledMessageIds ?? EMPTY_LIVE_REPLY_IDS);
  const [voiceLiveDraft, setVoiceLiveDraft] = useState<VoiceLiveDraft | null>(
    null,
  );
  function updateVoiceLiveDraft(presentation: VoiceModePresentation) {
    if (
      !presentation.entered ||
      !currentActor ||
      (!presentation.text && !presentation.error)
    ) {
      setVoiceLiveDraft(null);
      return;
    }
    const statusLabel = voiceModeStatusLabel(presentation, t);
    setVoiceLiveDraft((previous) => ({
      actor: currentActor,
      error: presentation.error,
      errorCode: presentation.errorCode,
      turns: presentation.heardTurns,
      speakingText: presentation.speakingText,
      speakingTurnId: presentation.speakingTurnId,
      startedAt: previous?.startedAt ?? Date.now(),
      statusLabel,
      text: presentation.text,
    }));
  }
  const isLiveVoiceActive = Boolean(roomLiveSession?.live);
  const effectiveVoiceLiveDraft = useMemo(() => {
    if (!voiceLiveDraft) return null;
    const settledTurnIds = activeLiveResolution?.finalizedUserTurnIds.size
      ? activeLiveResolution.finalizedUserTurnIds
      : undefined;
    if (!isLiveVoiceActive && !settledTurnIds) return voiceLiveDraft;
    return {
      ...voiceLiveDraft,
      ...(isLiveVoiceActive ? { live: true } : {}),
      ...(settledTurnIds ? { settledTurnIds } : {}),
    };
  }, [
    activeLiveResolution?.finalizedUserTurnIds,
    isLiveVoiceActive,
    voiceLiveDraft,
  ]);
  const liveRepliesVersion = voiceLiveReplies
    .map((reply) => `${reply.id}:${reply.pending ? 1 : 0}:${reply.text}`)
    .join("|");
  const pendingVoiceTurnIds = useMemo(
    () => collectPendingVoiceTurnIds(delivery.outgoing),
    [delivery.outgoing],
  );
  const voiceLiveDraftCount = countVoiceLiveDraftEntries(
    effectiveVoiceLiveDraft,
    voiceLiveReplies,
    pendingVoiceTurnIds,
  );
  const timeline = useRoomTimelineScroll({
    scope: draftScope,
    firstMessageId,
    linkedMessageId,
    linkedMessageReady:
      linkedInTimeline || linkedMessage.data?.id === linkedMessageId,
    messageCount: orderedMessages.length,
    pendingMessageCount:
      delivery.outgoing.length + voiceLiveDraftCount + voiceLiveReplies.length,
    progressVersion: `${agentStreaming.progressVersion}:${voiceLiveDraft?.statusLabel ?? ""}:${voiceLiveDraft?.text ?? ""}:${liveRepliesVersion}:${timelineBottomClearance}`,
    smoothAutoFollow: Boolean(roomVoiceSession),
  });
  const pinnedVoiceSourceIdRef = useRef<string | undefined>(undefined);
  const activeVoiceSourceId = roomVoiceSession?.sourceId;
  useEffect(() => {
    if (!activeVoiceSourceId) {
      pinnedVoiceSourceIdRef.current = undefined;
      return;
    }
    if (pinnedVoiceSourceIdRef.current === activeVoiceSourceId) return;
    pinnedVoiceSourceIdRef.current = activeVoiceSourceId;
    timeline.scrollToLatest();
  }, [activeVoiceSourceId, timeline]);
  return {
    agentAvailability,
    agentDirectory,
    localComputers,
    agentStreaming,
    backgroundTasks,
    conversation,
    currentActor,
    currentActorId,
    delivery,
    dock,
    dockVisible,
    documentMetadata,
    documentOptions,
    loadingDocumentIds,
    documentTitles,
    draftScope,
    initialDraft,
    interactionMessages,
    interactions,
    linkedPresentedMessage,
    mentionOptions,
    onboarding,
    orderedMessages,
    presentedMessages,
    reserveDockSlot,
    settledLiveReplyMessageIds,
    skillOptions,
    timeline,
    timelineBottomClearance,
    updateVoiceLiveDraft,
    voiceLiveDraft: effectiveVoiceLiveDraft,
    voiceLiveReplies,
  };
}

export type RoomChatConversationState = ReturnType<
  typeof useRoomChatConversationState
>;

function usePresentedRoomMessages({
  directPeer,
  linkedMessage,
  pages,
}: {
  directPeer: Parameters<typeof createDirectRoomMessagePresenter>[0];
  linkedMessage?: TeamHubMessage;
  pages: readonly { items: TeamHubMessage[] }[];
}) {
  const orderedMessages = useMemo(() => orderRoomMessages(pages), [pages]);
  const present = useMemo(
    () => createDirectRoomMessagePresenter(directPeer),
    [directPeer],
  );
  const presentedMessages = useMemo(
    () => orderedMessages.map(present),
    [orderedMessages, present],
  );
  const linkedPresentedMessage = useMemo(
    () => (linkedMessage ? present(linkedMessage) : undefined),
    [linkedMessage, present],
  );
  const interactionMessages = useMemo(() => {
    if (
      !linkedPresentedMessage ||
      presentedMessages.some(
        (message) => message.id === linkedPresentedMessage.id,
      )
    ) {
      return presentedMessages;
    }
    return [...presentedMessages, linkedPresentedMessage].sort(
      (first, second) =>
        Date.parse(first.created_at) - Date.parse(second.created_at) ||
        first.id.localeCompare(second.id),
    );
  }, [linkedPresentedMessage, presentedMessages]);

  return {
    interactionMessages,
    linkedPresentedMessage,
    orderedMessages,
    presentedMessages,
  };
}

function useRoomComposerOptions(
  documents: TeamHubDocument[],
  agents: TeamHubTenantAgent[],
  members: TeamHubRoomMember[],
  skillManifests: TeamHubSkillManifest[],
  localComputers: readonly TeamHubLocalComputer[],
  tenantId: string,
) {
  return useMemo(() => {
    const documentOptions = documents
      .map((document) => ({
        documentId: document.id,
        name: document.title,
        tenantId,
        updatedAt: document.updated_at,
      }))
      .sort(
        (left, right) =>
          Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
          left.name.localeCompare(right.name),
      );
    const documentTitles = Object.fromEntries(
      documentOptions.map((document) => [document.documentId, document.name]),
    );

    const roomAgentIds = new Set<string>();
    for (const member of members) {
      if (member.actor.kind === "agent") roomAgentIds.add(member.actor.id);
    }
    const skillOptions: MessageSkillOption[] = [];
    const manifestsByIdentity = new Map(
      skillManifests.map((manifest) => [
        `${manifest.skill_id}\u0000${manifest.manifest_version}`,
        manifest,
      ]),
    );
    const computersById = new Map(
      localComputers.map((computer) => [computer.computer_id, computer]),
    );
    for (const agent of agents) {
      if (!roomAgentIds.has(agent.actor.id)) {
        continue;
      }
      const seenNames = new Set<string>();
      for (const skill of agent.skill_bindings) {
        const manifest = manifestsByIdentity.get(
          `${skill.skill_id}\u0000${skill.manifest_version}`,
        );
        seenNames.add(skill.name.toLocaleLowerCase());
        skillOptions.push({
          agent: agent.actor,
          description: skill.description ?? manifest?.description,
          manifestVersion: skill.manifest_version,
          name: skill.name,
          skillId: skill.skill_id,
        });
      }
      const computerId =
        agent.runtime.placement?.type === "local"
          ? agent.runtime.placement.computer_id
          : undefined;
      if (computerId) {
        const computer = computersById.get(computerId);
        for (const plugin of computer?.local_plugins ?? []) {
          if (!plugin.enabled) continue;
          const manifestVersion =
            plugin.plugin_version &&
            SKILL_MANIFEST_VERSION_PATTERN.test(plugin.plugin_version)
              ? plugin.plugin_version
              : "1.0.0";
          for (const skill of plugin.skills ?? []) {
            if (
              skill.has_scripts &&
              plugin.source === "local" &&
              !computer?.allow_unverified_plugins
            ) {
              continue;
            }
            const normalizedName = skill.name.toLocaleLowerCase();
            if (seenNames.has(normalizedName)) continue;
            seenNames.add(normalizedName);
            skillOptions.push({
              agent: agent.actor,
              description: skill.description,
              localOnly: true,
              manifestVersion,
              name: skill.name,
              skillId: `plugin:${plugin.id}:${skill.name}`.slice(0, 128),
            });
          }
        }
      }
    }
    skillOptions.sort(
      (left, right) =>
        left.name.localeCompare(right.name) ||
        left.agent.display_name.localeCompare(right.agent.display_name),
    );
    return { documentOptions, documentTitles, skillOptions };
  }, [agents, documents, localComputers, members, skillManifests, tenantId]);
}
