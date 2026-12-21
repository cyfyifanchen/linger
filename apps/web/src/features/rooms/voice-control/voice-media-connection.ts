import type {
  LocalAudioTrack,
  LocalTrackPublication,
  Room,
  RoomEvent,
} from "livekit-client";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubVoiceConnectionCredential } from "@/features/teamhub/teamhub-types";

import {
  openBoundMicrophone,
  retryOnVoiceMediaAbort,
  voiceMicrophoneConstraints,
} from "./microphone-devices";
import { translate } from "@/i18n/language";
import { recordingMessages as m } from "./recording.messages";
import {
  beforeVoiceMicrophoneRelease,
  type VoicePublisherLease,
} from "./voice-publisher-lease";

/**
 * The LiveKit steps the recording window and Voice Mode share. Each caller
 * decides where its VoiceSession comes from, when it is ready, what an ended
 * track means and how it is released; every step here has its own limit.
 */
type LiveKit = typeof import("livekit-client");

/**
 * Opens the bound microphone, or the system default when that device is gone,
 * so it is ready when the Room is. An attempt abandoned meanwhile stops it.
 */
export async function openVoiceMicrophone(
  livekit: LiveKit,
  deviceId: string | undefined,
  signal: AbortSignal,
  lease?: VoicePublisherLease,
) {
  const cancel = new AbortController();
  const active = AbortSignal.any([signal, cancel.signal]);
  // getUserMedia itself cannot be aborted. Keep ownership until the underlying
  // LiveKit request settles, even after the caller's shorter deadline.
  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    cancel.abort();
    return (stopping ??= opening.then(
      (track) => {
        if (track.mediaStreamTrack.readyState !== "ended") track.stop();
      },
      () => undefined,
    ));
  };
  const unregister = beforeVoiceMicrophoneRelease(lease, stop);
  const opening = retryOnVoiceMediaAbort(
    () =>
      openBoundMicrophone(deviceId, (device) => {
        active.throwIfAborted();
        return livekit.createLocalAudioTrack({
          ...voiceMicrophoneConstraints,
          deviceId: device,
        });
      }),
    active,
  );
  try {
    return await bounded(opening, 30_000, active);
  } catch (error) {
    void stop().then(unregister, () => undefined);
    throw error;
  }
}

/**
 * Connects the session's Room and publishes the microphone. The caller
 * registers its Room events before the connection starts; a failed attempt
 * disconnects the Room and stops the microphone.
 */
export async function publishVoiceMicrophone(input: {
  livekit: LiveKit;
  client: Pick<TeamHubClient, "api">;
  voiceSessionId: string;
  microphone: Promise<LocalAudioTrack>;
  signal: AbortSignal;
  observe(
    room: Room,
    events: typeof RoomEvent,
    credential: TeamHubVoiceConnectionCredential,
  ): void;
  /** The microphone opened and the Room connected; publishing is next. */
  opened?(track: LocalAudioTrack): void | Promise<void>;
  /** The microphone ended: unplugged or its permission revoked. */
  ended(): void;
}): Promise<{
  credential: TeamHubVoiceConnectionCredential;
  room: Room;
  track: LocalAudioTrack;
  publication: LocalTrackPublication;
}> {
  const { livekit, signal } = input;
  let room: Room | undefined;
  let published = false;
  try {
    const credential = await bounded(
      teamHubData(
        input.client.api.POST(
          "/v0/voice-sessions/{voiceSessionId}/connection-credentials",
          { params: { path: { voiceSessionId: input.voiceSessionId } } },
        ),
      ),
      5_000,
      signal,
    );
    room = new livekit.Room({
      adaptiveStream: false,
      disconnectOnPageLeave: true,
      dynacast: false,
    });
    input.observe(room, livekit.RoomEvent, credential);
    const [, track] = await Promise.all([
      bounded(
        room.connect(credential.endpoint, credential.credential, {
          autoSubscribe: false,
        }),
        15_000,
        signal,
      ),
      input.microphone,
    ]);
    signal.throwIfAborted();
    track.mediaStreamTrack.addEventListener("ended", () => {
      if (!signal.aborted) input.ended();
    });
    await input.opened?.(track);
    const publication = await bounded(
      room.localParticipant.publishTrack(track, {
        source: livekit.Track.Source.Microphone,
        dtx: false,
        red: true,
      }),
      10_000,
      signal,
    );
    signal.throwIfAborted();
    published = true;
    return { credential, room, track, publication };
  } finally {
    if (!published) {
      void input.microphone.then(
        (track) => track.stop(),
        () => undefined,
      );
      if (room) await bounded(room.disconnect(), 3_000).catch(() => undefined);
    }
  }
}

export async function setVoiceMicrophoneMuted(
  track: LocalAudioTrack,
  muted: boolean,
  lease?: VoicePublisherLease,
) {
  if (muted) await track.mute();
  else await updateVoiceMicrophone(track, lease, () => track.unmute());
}

/** Changing input or unmuting can replace the underlying MediaStreamTrack. */
export async function updateVoiceMicrophone(
  track: LocalAudioTrack,
  lease: VoicePublisherLease | undefined,
  update: () => Promise<unknown>,
) {
  let changing: Promise<unknown> | undefined;
  const unregister = beforeVoiceMicrophoneRelease(lease, async () => {
    await changing?.catch(() => undefined);
    if (track.mediaStreamTrack.readyState !== "ended") track.stop();
  });
  try {
    changing = update();
    await changing;
  } finally {
    unregister?.();
  }
}

export async function bounded<T>(
  operation: Promise<T>,
  milliseconds: number,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(translate(m.requestTimedOut))),
          milliseconds,
        );
        abort = () =>
          reject(
            signal?.reason ??
              new DOMException("Voice input closed", "AbortError"),
          );
        signal?.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener("abort", abort);
  }
}
