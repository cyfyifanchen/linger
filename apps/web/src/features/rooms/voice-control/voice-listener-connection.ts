import type {
  LocalAudioTrack,
  Participant,
  Room,
  RoomEvent as LiveKitRoomEvent,
} from "livekit-client";
import type { Dispatch, SetStateAction } from "react";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubVoiceConnectionCredential,
  TeamHubVoiceMediaPolicy,
  TeamHubVoiceSession,
} from "@/features/teamhub/teamhub-types";
import {
  type VoiceRequestScope,
  waitForVoiceDelay as delay,
} from "@/features/teamhub/voice-request-scope";
import { translate } from "@/i18n/language";

import { VoiceMicrophoneError } from "./microphone-devices";
import { recordingMessages as m } from "./recording.messages";
import {
  resolveVoiceAsrFailureTerminal,
  VoiceAsrFailureError,
  type VoiceAsrFailure,
} from "./voice-asr-failure";
import type {
  VoiceConnectingPhase,
  VoiceListenerStatus,
} from "./voice-control-context";
import {
  describeError,
  isForegroundCapture,
  isRetryableVoiceRequestError,
} from "./voice-control-helpers";
import {
  readVoiceListeningCapture,
  resumeVoiceListening,
} from "./voice-control-storage";
import {
  type VoiceInputObserver,
  waitForVoiceInputReady,
} from "./voice-input-readiness";
import {
  openVoiceMicrophone,
  publishVoiceMicrophone,
} from "./voice-media-connection";
import { voicePollRetryDelay } from "./voice-poll-retry";
import {
  releaseVoicePublisherLease,
  tryAcquireVoicePublisherLease,
} from "./voice-publisher-lease";
import { releaseVoiceSession } from "./voice-session-release";
import type { VoiceControlRefs, VoiceTarget } from "./use-voice-control-state";

type LiveKit = typeof import("livekit-client");

/** Everything one listener connection attempt reads, writes or calls. */
export interface VoiceListenerConnection {
  automatic: boolean;
  controller: AbortController;
  attemptGeneration: number;
  refs: VoiceControlRefs;
  requests: VoiceRequestScope;
  client: TeamHubClient;
  tenantId: string;
  setAsrFailure: (failure: VoiceAsrFailure | undefined) => void;
  setAsrLoading: Dispatch<SetStateAction<boolean>>;
  setConnectingPhase: Dispatch<
    SetStateAction<VoiceConnectingPhase | undefined>
  >;
  setListenerError: Dispatch<SetStateAction<string | undefined>>;
  setListenerStatus: Dispatch<SetStateAction<VoiceListenerStatus>>;
  setVoiceSessionId: Dispatch<SetStateAction<string | undefined>>;
  adoptMicrophone: (deviceId: string | undefined) => Promise<void>;
  cleanupMedia: () => Promise<void>;
  ensureTarget: (activeRoomOverride?: string) => Promise<VoiceTarget>;
  failMedia: (
    room: Room,
    status: "error" | "device_disconnected",
    error?: unknown,
  ) => void;
  observeTrackSilence: (track: LocalAudioTrack) => void;
  resolveVoiceSession: (roomId: string) => Promise<TeamHubVoiceSession>;
  restoreActiveCapture: (roomId: string, signal?: AbortSignal) => Promise<void>;
}

/**
 * Takes the publisher lease, opens the bound microphone and publishes it into
 * the target Room's VoiceSession until the Runtime reports input ready.
 */
export async function connectVoiceListener(
  connection: VoiceListenerConnection,
) {
  const { controller, refs, tenantId } = connection;
  await refs.leavePromiseRef.current;
  if (connection.attemptGeneration !== refs.voiceSessionGenerationRef.current) {
    controller.abort();
  }
  controller.signal.throwIfAborted();
  const binding = refs.bindingRef.current;
  if (!binding) throw new VoiceMicrophoneError("no-binding");
  if (!refs.pageActiveRef.current && !refs.publisherLeaseRef.current) {
    throw new Error(translate(m.hardwareVoiceOtherTab));
  }
  if (refs.composerLeaseRef.current)
    throw new Error(translate(m.composerUsesMicrophone));
  refs.manuallyDisabledRef.current = false;
  if (!connection.automatic) resumeVoiceListening(tenantId);
  connection.setListenerError(undefined);
  connection.setAsrFailure(undefined);
  connection.setAsrLoading(false);
  const cleanup = connection.cleanupMedia();
  refs.connectionControllerRef.current = controller;
  await cleanup;
  try {
    if (!refs.publisherLeaseRef.current) {
      const release = await tryAcquireVoicePublisherLease(tenantId);
      if (controller.signal.aborted || !refs.mountedRef.current) {
        await release?.();
        controller.signal.throwIfAborted();
        return;
      }
      if (!release) {
        connection.setListenerStatus("standby");
        return;
      }
      refs.publisherLeaseRef.current = release;
    }
    connection.setConnectingPhase("microphone");
    connection.setListenerStatus("enabling");
    controller.signal.throwIfAborted();
    const livekit = await import("livekit-client");
    controller.signal.throwIfAborted();
    // Opening the microphone does not depend on the Room, VoiceSession or
    // publisher credential. Start it now so the device is ready when the
    // credential arrives instead of adding its latency afterwards.
    const microphone = openVoiceMicrophone(
      livekit,
      binding.deviceId,
      controller.signal,
      refs.publisherLeaseRef.current,
    );
    // A superseded or failed connection must never leave it open.
    microphone.catch(() => undefined);
    try {
      await joinVoiceSession(connection, livekit, microphone);
    } finally {
      // Whatever ended this attempt, only the adopted track may stay open.
      void microphone.then(
        (track) => {
          if (refs.trackRef.current !== track) track.stop();
        },
        () => undefined,
      );
    }
  } catch (error) {
    if (controller.signal.aborted) throw error;
    const cleanup = connection.cleanupMedia();
    void releaseVoicePublisherLease(refs.publisherLeaseRef);
    await cleanup;
    if (refs.mountedRef.current) {
      connection.setConnectingPhase(undefined);
      connection.setAsrFailure(
        error instanceof VoiceAsrFailureError
          ? { code: error.code, terminal: error.terminal }
          : undefined,
      );
      connection.setListenerError(describeError(error));
      connection.setListenerStatus("error");
    }
    throw error;
  }
}

async function joinVoiceSession(
  connection: VoiceListenerConnection,
  livekit: LiveKit,
  microphone: Promise<LocalAudioTrack>,
) {
  const { client, controller, refs, tenantId } = connection;
  let policy: TeamHubVoiceMediaPolicy | undefined;
  if (connection.automatic) policy = await readVoiceMediaPolicy(connection);
  const target = await connection.ensureTarget(policy?.active_room_id);
  controller.signal.throwIfAborted();
  if (connection.automatic && readVoiceListeningCapture(tenantId)?.stopped) {
    // A newly active Capture can supersede an older Stop from another
    // page. A completed Stop must not reconnect merely to listen again.
    await connection.restoreActiveCapture(target.roomId, controller.signal);
    controller.signal.throwIfAborted();
    if (readVoiceListeningCapture(tenantId)?.stopped) {
      refs.manuallyDisabledRef.current = true;
      connection.setConnectingPhase(undefined);
      connection.setListenerStatus("disabled");
      void releaseVoicePublisherLease(refs.publisherLeaseRef);
      return;
    }
  }
  const session = await connection.resolveVoiceSession(target.roomId);
  if (controller.signal.aborted || !refs.mountedRef.current) {
    void releaseVoiceSession(client, session, undefined).catch(() => undefined);
    controller.signal.throwIfAborted();
    return;
  }
  controller.signal.throwIfAborted();
  refs.voiceSessionGenerationRef.current += 1;
  refs.voiceSessionRef.current = session;
  connection.setVoiceSessionId(session.id);
  await connection.restoreActiveCapture(target.roomId, controller.signal);
  controller.signal.throwIfAborted();
  if (
    !refs.startPromiseRef.current &&
    refs.captureRef.current?.status === "finalizing"
  )
    return;
  let observedRoom: ReturnType<typeof observeVoiceRoom> | undefined;
  const { credential, room, track } = await publishVoiceMicrophone({
    livekit,
    client,
    voiceSessionId: session.id,
    microphone,
    signal: controller.signal,
    observe(room, RoomEvent, credential) {
      observedRoom = observeVoiceRoom(
        connection,
        session.id,
        room,
        RoomEvent,
        credential,
      );
    },
    async opened(track) {
      refs.trackRef.current = track;
      if (refs.microphoneMutedRef.current) await track.mute();
    },
    ended() {
      const room = refs.roomRef.current;
      if (refs.mountedRef.current && room)
        connection.failMedia(room, "device_disconnected");
    },
  });
  void connection.adoptMicrophone(
    track.mediaStreamTrack.getSettings().deviceId,
  );
  connection.observeTrackSilence(track);
  // Inspect participants already present once Room.connect completes.
  observedRoom?.syncParticipants();
  if (refs.mountedRef.current && refs.roomRef.current === room) {
    connection.setConnectingPhase("speech_recognition");
  }
  // The session clock starts where audio starts, which is also the
  // Start offset a Capture opened from here reports.
  refs.sessionStartedAtRef.current = performance.now();
  try {
    await waitForVoiceInputReady(
      (signal) => readVoiceSession(client, session.id, signal),
      credential.generation,
      () => refs.mountedRef.current && refs.roomRef.current === room,
      undefined,
      {
        getAsrFailure: () => refs.asrFailureRef.current,
        subscribeInput: observedRoom?.subscribeInput,
        onAsrFailure: (failure) => {
          if (refs.mountedRef.current && refs.roomRef.current === room) {
            connection.setAsrFailure(failure);
          }
        },
      },
    );
  } catch (error) {
    controller.signal.throwIfAborted();
    if (preserveForegroundCaptureOnAsrFailure(connection, room, error)) return;
    throw error;
  }
  controller.signal.throwIfAborted();
  if (!refs.mountedRef.current || refs.roomRef.current !== room) return;
  connection.setConnectingPhase(undefined);
  connection.setListenerStatus("listening");
}

/**
 * Keeps the microphone published for the independent recorder when ASR fails
 * during a foreground Capture ("starting" or "recording") while the room is
 * still current.
 */
function preserveForegroundCaptureOnAsrFailure(
  connection: VoiceListenerConnection,
  room: Room,
  error: unknown,
): boolean {
  const { refs } = connection;
  if (
    !(error instanceof VoiceAsrFailureError) ||
    !refs.mountedRef.current ||
    refs.roomRef.current !== room ||
    !isForegroundCapture(refs.captureRef.current)
  ) {
    return false;
  }
  connection.setConnectingPhase(undefined);
  connection.setAsrFailure({
    code: error.code,
    terminal: error.terminal,
  });
  connection.setListenerStatus("listening");
  return true;
}

// Retry only this read. The connection deadline and cleanup abort the same
// signal before credentials or a publisher are created.
async function readVoiceMediaPolicy(
  connection: VoiceListenerConnection,
): Promise<TeamHubVoiceMediaPolicy> {
  const { client, controller, tenantId } = connection;
  let failures = 0;
  for (;;) {
    controller.signal.throwIfAborted();
    try {
      return await connection.requests.run(
        (signal) =>
          teamHubData(
            client.api.GET("/v0/tenants/{tenantId}/voice-media-policy", {
              params: { path: { tenantId } },
              signal,
            }),
          ),
        controller.signal,
      );
    } catch (error) {
      if (controller.signal.aborted || !isRetryableVoiceRequestError(error))
        throw error;
      await delay(voicePollRetryDelay(++failures), controller.signal);
    }
  }
}

function observeVoiceRoom(
  connection: VoiceListenerConnection,
  voiceSessionId: string,
  room: Room,
  RoomEvent: typeof LiveKitRoomEvent,
  credential: TeamHubVoiceConnectionCredential,
) {
  const { refs } = connection;
  refs.roomRef.current = room;
  const generation = String(credential.generation);
  let runtimeIdentity: string | undefined;
  const inputObservers = new Set<VoiceInputObserver>();
  const isCurrent = () =>
    refs.mountedRef.current && refs.roomRef.current === room;
  const reportAsrFailure = (failure: VoiceAsrFailure | undefined) => {
    if (!isCurrent()) return;
    connection.setAsrFailure(failure);
    for (const observer of inputObservers) observer.onFailure(failure);
  };
  const inspectParticipant = (
    participant: Participant,
    changedAttributes?: Record<string, string>,
  ) => {
    if (!isCurrent() || !participant.isAgent) return;
    const attributes = {
      ...participant.attributes,
      ...changedAttributes,
    };
    const failureCode = attributes["linger.voice_asr_failure_code"]?.trim();
    const failureGeneration = attributes["linger.voice_asr_failure_generation"];
    const hasCurrentFailure =
      Boolean(failureCode) && failureGeneration === generation;
    const readyTrack = attributes["linger.voice_ready_track"];
    const readyGeneration = attributes["linger.voice_ready_generation"];
    // A republished microphone can have a new SID in the same generation.
    if (
      !hasCurrentFailure &&
      readyGeneration &&
      readyGeneration !== "0" &&
      (readyGeneration !== generation ||
        (readyTrack && readyTrack !== refs.trackRef.current?.sid))
    )
      return;
    // The recorder agent shares this Room but has no ASR state.
    if (
      readyGeneration === generation ||
      failureGeneration === generation ||
      attributes["linger.voice_purpose"] === "hardware_control"
    )
      runtimeIdentity = participant.identity;
    if (!runtimeIdentity || participant.identity !== runtimeIdentity) return;
    connection.setAsrLoading(
      !hasCurrentFailure && attributes["linger.voice_asr_loading"] === "1",
    );
    if (readyGeneration === generation && !failureCode) {
      reportAsrFailure(undefined);
      if (readyTrack) {
        for (const observer of inputObservers) observer.onReady();
      }
      return;
    }
    if (failureCode && hasCurrentFailure) {
      reportAsrFailure({
        code: failureCode,
        terminal: resolveVoiceAsrFailureTerminal(
          failureCode,
          attributes["linger.voice_asr_failure_terminal"],
        ),
      });
      return;
    }
    if (
      changedAttributes &&
      "linger.voice_asr_failure_code" in changedAttributes &&
      !failureCode
    ) {
      reportAsrFailure(undefined);
    }
  };
  const syncParticipants = () => {
    if (!room.remoteParticipants) return;
    for (const participant of room.remoteParticipants.values()) {
      inspectParticipant(participant);
    }
  };
  const subscribeInput = (observer: VoiceInputObserver) => {
    inputObservers.add(observer);
    return () => {
      inputObservers.delete(observer);
    };
  };
  if (RoomEvent.ParticipantAttributesChanged) {
    room.on(
      RoomEvent.ParticipantAttributesChanged,
      (attributes, participant) => {
        inspectParticipant(participant, attributes);
      },
    );
  }
  if (RoomEvent.ParticipantConnected) {
    room.on(RoomEvent.ParticipantConnected, (participant) => {
      inspectParticipant(participant);
    });
  }
  syncParticipants();
  room.on(RoomEvent.Reconnecting, () => {
    if (isCurrent()) {
      connection.setConnectingPhase("microphone");
      connection.setListenerStatus("enabling");
    }
  });
  room.on(RoomEvent.Reconnected, () => {
    if (!isCurrent()) return;
    syncParticipants();
    connection.setConnectingPhase("speech_recognition");
    void waitForVoiceInputReady(
      (signal) => readVoiceSession(connection.client, voiceSessionId, signal),
      credential.generation,
      isCurrent,
      undefined,
      {
        getAsrFailure: () => refs.asrFailureRef.current,
        subscribeInput,
        onAsrFailure: (failure) => {
          if (isCurrent()) connection.setAsrFailure(failure);
        },
      },
    ).then(
      () => {
        if (isCurrent()) {
          connection.setConnectingPhase(undefined);
          connection.setListenerStatus("listening");
        }
      },
      (error: unknown) => {
        if (!isCurrent()) return;
        // Keep microphone audio flowing to the independent recorder when ASR
        // fails during a foreground meeting capture.
        if (preserveForegroundCaptureOnAsrFailure(connection, room, error))
          return;
        connection.failMedia(room, "error", error);
      },
    );
  });
  room.on(RoomEvent.Disconnected, () => {
    if (
      !refs.mountedRef.current ||
      refs.manuallyDisabledRef.current ||
      refs.roomRef.current !== room
    )
      return;
    connection.failMedia(room, "device_disconnected");
  });
  room.on(RoomEvent.MediaDevicesError, (error) => {
    connection.failMedia(room, "error", error);
  });
  return { subscribeInput, syncParticipants };
}

function readVoiceSession(
  client: TeamHubClient,
  voiceSessionId: string,
  signal: AbortSignal,
) {
  return teamHubData(
    client.api.GET("/v0/voice-sessions/{voiceSessionId}", {
      params: { path: { voiceSessionId } },
      signal,
    }),
  );
}
