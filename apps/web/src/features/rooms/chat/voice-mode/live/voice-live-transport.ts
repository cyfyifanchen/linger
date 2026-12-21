import type {
  LocalAudioTrack,
  RemoteParticipant,
  RemoteTrack,
  RemoteTrackPublication,
  Room,
} from "livekit-client";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import { type TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubVoiceLiveClientEvent,
  TeamHubVoiceLiveRuntimeEvent,
  TeamHubVoiceSession,
} from "@/features/teamhub/teamhub-types";
import {
  VoiceRequestScope,
  waitForVoiceDelay,
} from "@/features/teamhub/voice-request-scope";
import type {
  VoiceModeConnection,
  VoiceModeEvent,
  VoiceModeMicrophone,
} from "../voice-mode-controller";
import {
  openVoiceMicrophone,
  setVoiceMicrophoneMuted,
} from "@/features/rooms/voice-control/voice-media-connection";
import {
  acquireVoiceMicrophone,
  bounded,
  closeAbandonedVoiceSession,
  closeVoiceSessionQuietly,
  observeAudioLevel,
  sessionReadinessFailure,
} from "../voice-media-room";
import { VoiceModeDisconnectedError } from "../voice-mode-errors";
import {
  voiceLiveAudioBaseline,
  voiceLiveAudioStatsDelta,
  voiceLiveAudioStatsIntervalMs,
  voiceLiveAudioTotals,
} from "./voice-live-audio-stats";
import { getLanguage, subscribeToLanguage, translate } from "@/i18n/language";
import { voiceSessionMessages as m } from "../voice-session.messages";

export const voiceLiveTopic = "linger.voice.live";
export const voiceLiveReplyTrack = "linger-live-reply";
/** The browser's own identity; never a source of replies or events. */
const publisherPrefix = "publisher-";
/** The runtime's "0" while its provider session opens or reconnects. */
const providerReadyAttribute = "linger.voice_provider_ready";

export type VoiceLiveConnection = VoiceModeConnection & {
  voiceSessionId: string;
  /** False once the session failed, is closing, or the Human left. */
  active(): boolean;
  send(event: TeamHubVoiceLiveClientEvent): void;
  /** Silences the reply speaker only; the microphone is unaffected. */
  setSoundOff(soundOff: boolean): void;
};

/**
 * Opens a live Voice Mode session: the Human's microphone goes up as today,
 * the live model's reply comes back as one audio track played in this page
 * (so the browser's echo cancellation hears it), and transcripts, subtitles
 * and tool requests arrive as reliable data packets.
 */
export async function openVoiceLive(input: {
  client: TeamHubClient;
  roomId: string;
  liveEngine?: "xai" | "openai" | "cascaded";
  acquireMicrophone: () => Promise<() => Promise<void>>;
  deviceId?: string;
  /** Transcripts, in the dictation event shape the controller queues. */
  receive: (event: VoiceModeEvent) => void;
  /** Every other runtime event: replies and tool requests. */
  runtime: (event: TeamHubVoiceLiveRuntimeEvent) => void;
  fail: (error: unknown) => void;
  level: (level: number) => void;
  onSilenceChange?: (silent: boolean) => void;
  microphone?: (microphone: VoiceModeMicrophone | undefined) => void;
  /** The data channel is usable, before runtime readiness completes. */
  channel?: (connection: VoiceLiveConnection) => void;
  /** The reply playback became audible after silence. */
  audible?: () => void;
  /**
   * Whether the live model itself is connected, once the call listens: false
   * while the runtime still opens or reconnects its provider session.
   */
  providerReady?: (ready: boolean) => void;
  /** Runs after capture and playback stop, before the session closes. */
  beforeClose?: () => Promise<void>;
  soundOff: boolean;
  signal: AbortSignal;
}): Promise<VoiceLiveConnection> {
  const requests = new VoiceRequestScope();
  const { client, signal } = input;
  signal.throwIfAborted();
  const livekitModulePromise = import("livekit-client");
  const release = await acquireVoiceMicrophone(input.acquireMicrophone, signal);
  let session: TeamHubVoiceSession | undefined;
  let creating: Promise<TeamHubVoiceSession> | undefined;
  let room: Room | undefined;
  let track: LocalAudioTrack | undefined;
  let meter: (() => void) | undefined;
  let replyTrack: RemoteTrack | undefined;
  let replyAudible = false;
  let audioStats: ReturnType<typeof setInterval> | undefined;
  let unsubscribeLanguage: (() => void) | undefined;
  let audio: HTMLAudioElement | undefined;
  let soundOff = input.soundOff;
  let closed = false;
  let stopping = false;
  let closing: Promise<void> | undefined;
  let activity = false;
  let turns = 0;
  let runtimeIdentity: string | undefined;
  const live = () => !closed && !stopping && !signal.aborted;
  const failed = (error: unknown) => {
    if (live()) input.fail(error);
  };
  // Leaving stops what the Human hears and says at once.
  const stopMedia = () => {
    meter?.();
    meter = undefined;
    track?.stop();
    input.level(0);
    input.onSilenceChange?.(false);
    input.microphone?.(undefined);
    replyAudible = false;
    unsubscribeLanguage?.();
    unsubscribeLanguage = undefined;
    clearInterval(audioStats);
    audioStats = undefined;
    replyTrack = undefined;
    if (audio) {
      audio.srcObject = null;
      audio.remove();
      audio = undefined;
    }
  };
  signal.addEventListener("abort", stopMedia, { once: true });
  const fromRuntime = (participant: RemoteParticipant | undefined) =>
    participant !== undefined &&
    !participant.identity.startsWith(publisherPrefix);
  const receiveData = (
    payload: Uint8Array,
    participant?: RemoteParticipant,
    _kind?: unknown,
    topic?: string,
  ) => {
    if (topic !== voiceLiveTopic || !fromRuntime(participant) || !live())
      return;
    let event: TeamHubVoiceLiveRuntimeEvent;
    try {
      event = JSON.parse(new TextDecoder().decode(payload));
    } catch {
      return;
    }
    if (typeof event?.type !== "string") return;
    activity = true;
    runtimeIdentity = participant!.identity;
    // Offsets only order partials against turns for the controller.
    if (event.type === "user_partial") {
      input.receive({
        kind: "partial",
        ...(input.liveEngine === "openai" && event.turn_id
          ? { id: event.turn_id }
          : {}),
        text: event.text ?? "",
        endOffsetMs: turns * 2 + 1,
      });
      input.runtime(event);
    } else if (event.type === "user_turn") {
      if (!event.turn_id) return;
      turns += 1;
      input.receive({
        kind: "turn",
        id: event.turn_id,
        text: event.text ?? "",
        continuationOf: event.continuation_of,
        endOffsetMs: turns * 2,
      });
      // Empty finalized barge-in turns skip prepareTurn in the controller;
      // forward them so the arbiter clears any pending partial-turn state.
      if (!event.text?.trim()) input.runtime(event);
    } else if (event.type === "session_failure")
      failed(
        new Error(translate(m.liveStopped, { code: event.code ?? "unknown" })),
      );
    else input.runtime(event);
  };
  const play = (remote: RemoteTrack) => {
    if (!live()) return;
    if (!audio) {
      audio = document.createElement("audio");
      audio.autoplay = true;
      audio.hidden = true;
      document.body.append(audio);
    }
    audio.muted = soundOff;
    remote.attach(audio);
    replyTrack = remote;
    replyAudible = false;
  };
  try {
    signal.throwIfAborted();
    creating = teamHubData(
      client.api.POST("/v0/rooms/{roomId}/voice-sessions", {
        params: { path: { roomId: input.roomId } },
        body: input.liveEngine
          ? { purpose: "chat_live", live_engine: input.liveEngine }
          : { purpose: "chat_live" },
      }),
    );
    closeAbandonedVoiceSession(client, creating, () => !live());
    const livekit = await livekitModulePromise;
    const { Room, RoomEvent, Track } = livekit;
    const creatingTrack = openVoiceMicrophone(
      livekit,
      input.deviceId,
      signal,
      release,
    );
    void creatingTrack.then(
      (created) => {
        if (closed || signal.aborted) created.stop();
        else track = created;
      },
      () => undefined,
    );
    session = await bounded(creating, 10_000, signal);
    if (session.purpose !== "chat_live")
      throw new Error(translate(m.liveNotConfirmed));
    const sessionId = session.id;
    const credential = await bounded(
      teamHubData(
        client.api.POST(
          "/v0/voice-sessions/{voiceSessionId}/connection-credentials",
          { params: { path: { voiceSessionId: sessionId } } },
        ),
      ),
      5_000,
      signal,
    );
    signal.throwIfAborted();
    const media = new Room({
      adaptiveStream: false,
      disconnectOnPageLeave: true,
      dynacast: false,
    });
    room = media;
    // Only the live reply is ever subscribed; nothing else is heard.
    const subscribe = (
      publication: RemoteTrackPublication,
      participant: RemoteParticipant,
    ) => {
      if (
        publication.trackName === voiceLiveReplyTrack &&
        fromRuntime(participant)
      )
        publication.setSubscribed(true);
    };
    media.on(RoomEvent.TrackPublished, subscribe);
    media.on(RoomEvent.TrackSubscribed, (remote, publication, participant) => {
      if (
        publication.trackName === voiceLiveReplyTrack &&
        fromRuntime(participant)
      ) {
        runtimeIdentity = participant.identity;
        play(remote);
      }
    });
    // Detect audible reply transitions from LiveKit's server-computed RTP
    // active-speaker updates instead of tapping the remote MediaStreamTrack
    // with a second AudioContext, which can disturb Chromium/macOS WebRTC echo
    // cancellation reference routing. Note: ActiveSpeakersChanged is smoothed
    // and throttled server-side, so `first_audible_ms` reflects speaker-update
    // arrival rather than local audio element playout onset.
    media.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
      if (!live()) return;
      const now = speakers.some((speaker) =>
        fromRuntime(speaker as RemoteParticipant),
      );
      if (now && !replyAudible) input.audible?.();
      replyAudible = now;
    });
    media.on(RoomEvent.DataReceived, receiveData);
    media.on(RoomEvent.Disconnected, () =>
      failed(new VoiceModeDisconnectedError(translate(m.liveConnectionLost))),
    );
    media.on(RoomEvent.MediaDevicesError, failed);
    media.on(RoomEvent.ParticipantDisconnected, (participant) => {
      if (participant.identity === runtimeIdentity)
        failed(new Error(translate(m.liveRuntimeDisconnected)));
    });
    const [, createdTrack] = await Promise.all([
      bounded(
        media.connect(credential.endpoint, credential.credential, {
          autoSubscribe: false,
        }),
        15_000,
        signal,
      ),
      creatingTrack,
    ]);
    track = createdTrack;
    signal.throwIfAborted();
    for (const participant of media.remoteParticipants.values())
      for (const publication of participant.trackPublications.values())
        subscribe(publication, participant);
    track.mediaStreamTrack.addEventListener("ended", () =>
      failed(
        new VoiceModeDisconnectedError(translate(m.microphoneDisconnected)),
      ),
    );
    await bounded(
      media.localParticipant.publishTrack(track, {
        source: Track.Source.Microphone,
        dtx: false,
        red: true,
      }),
      10_000,
      signal,
    );
    signal.throwIfAborted();
    meter = observeAudioLevel(track.mediaStreamTrack, input.level, {
      onSilenceChange: input.onSilenceChange,
    });
    const microphone: VoiceModeMicrophone = {
      async setMuted(muted) {
        if (!live() || !track) return;
        await setVoiceMicrophoneMuted(track, muted, release);
      },
    };
    input.microphone?.(microphone);
    const encoder = new TextEncoder();
    const connection: VoiceLiveConnection = {
      voiceSessionId: sessionId,
      active: live,
      send(event) {
        if (!live()) return;
        void media.localParticipant
          .publishData(encoder.encode(JSON.stringify(event)), {
            reliable: true,
            topic: voiceLiveTopic,
          })
          .catch(() => undefined);
      },
      setSoundOff(next) {
        soundOff = next;
        if (audio) audio.muted = next;
      },
      // The live model ends turns itself; there is nothing to flush.
      async commit() {},
      setMuted: microphone.setMuted,
      close() {
        if (closing) return closing;
        stopping = true;
        stopMedia();
        closing = (async () => {
          try {
            if (track)
              await bounded(
                media.localParticipant
                  .unpublishTrack(track)
                  .then(() => undefined),
                3_000,
              ).catch(() => undefined);
            await input.beforeClose?.();
          } finally {
            closed = true;
            requests.cancel();
            signal.removeEventListener("abort", stopMedia);
            await bounded(media.disconnect(), 3_000).catch(() => undefined);
            try {
              await teamHubData(
                client.api.DELETE("/v0/voice-sessions/{voiceSessionId}", {
                  params: { path: { voiceSessionId: sessionId } },
                  signal: AbortSignal.timeout(5_000),
                  keepalive: true,
                }),
              );
            } finally {
              await bounded(release(), 3_000).catch(() => undefined);
            }
          }
        })();
        return closing;
      },
    };
    // The browser's view of the reply audio goes to the Live worker's log;
    // a reading that fails is skipped and never touches the call.
    let audioTotals = voiceLiveAudioTotals(Date.now(), undefined, undefined);
    // The tracks the previous reading came from: a replaced one starts at zero.
    let readReply: RemoteTrack | undefined;
    let readMicrophone: LocalAudioTrack | undefined;
    let readingStats = false;
    audioStats = setInterval(() => {
      if (readingStats || !live()) return;
      readingStats = true;
      const reply = replyTrack;
      const microphone = track;
      void (async () => {
        try {
          const [replyReport, microphoneReport] = await Promise.all([
            reply?.getRTCStatsReport(),
            microphone?.getRTCStatsReport(),
          ]);
          if (!live()) return;
          const current = voiceLiveAudioTotals(
            Date.now(),
            replyReport,
            microphoneReport,
          );
          const stats = voiceLiveAudioStatsDelta(
            voiceLiveAudioBaseline(audioTotals, {
              reply: reply !== readReply,
              microphone: microphone !== readMicrophone,
            }),
            current,
          );
          audioTotals = current;
          readReply = reply;
          readMicrophone = microphone;
          if (stats) connection.send({ type: "audio_stats", audio: stats });
        } catch {
          // Statistics are diagnostics only.
        } finally {
          readingStats = false;
        }
      })();
    }, voiceLiveAudioStatsIntervalMs);
    input.channel?.(connection);
    const readyDeadline = Date.now() + 15_000;
    // The live Runtime is a visible Agent participant, so its readiness
    // attribute ends the wait without another TeamHub poll. Readiness only
    // starts listening; it never authorizes anything.
    const generation = String(credential.generation);
    const runtimeReady = () =>
      [...media.remoteParticipants.values()].some(
        (participant) =>
          participant.isAgent &&
          participant.attributes["linger.voice_ready_generation"] ===
            generation,
      );
    let wakeReady: (() => void) | undefined;
    let listening = false;
    let providerReady: boolean | undefined;
    const sendLanguage = () =>
      connection.send({ type: "language", language: getLanguage() });
    // A runtime that never reports its provider is taken as connected.
    const reportProvider = () => {
      const runtime = [...media.remoteParticipants.values()].find(
        (participant) =>
          participant.isAgent &&
          participant.attributes["linger.voice_ready_generation"] ===
            generation,
      );
      // Until the runtime shows here, nothing is known: listening may have
      // started on TeamHub's word before its attributes arrive.
      if (!runtime) return;
      const next = runtime.attributes[providerReadyAttribute] !== "0";
      if (next === providerReady || !live()) return;
      providerReady = next;
      if (next && input.liveEngine === "cascaded") sendLanguage();
      input.providerReady?.(next);
    };
    media.on(RoomEvent.ParticipantAttributesChanged, () => {
      if (runtimeReady()) wakeReady?.();
      if (listening) reportProvider();
    });
    for (;;) {
      if (activity || runtimeReady()) break;
      const ready = new Promise<undefined>((resolve) => {
        wakeReady = () => resolve(undefined);
      });
      const current = await Promise.race([
        requests.run(
          (requestSignal) =>
            teamHubData(
              client.api.GET("/v0/voice-sessions/{voiceSessionId}", {
                params: { path: { voiceSessionId: sessionId } },
                signal: requestSignal,
              }),
            ),
          signal,
        ),
        ready,
      ]);
      if (!current) break;
      if (current.purpose !== "chat_live")
        throw new Error(translate(m.authorizationChanged));
      const failure = sessionReadinessFailure(current);
      if (failure)
        throw new Error(translate(m.liveUnavailable, { code: failure }));
      // An event from the runtime proves it is listening, like readiness.
      if (current.input_ready_generation === credential.generation || activity)
        break;
      if (Date.now() >= readyDeadline)
        throw new Error(translate(m.liveNotReady, { seconds: 15 }));
      await waitForVoiceDelay(200, signal);
      signal.throwIfAborted();
    }
    listening = true;
    reportProvider();
    if (input.liveEngine === "cascaded") {
      if (providerReady === undefined) sendLanguage();
      unsubscribeLanguage = subscribeToLanguage(sendLanguage);
    }
    return connection;
  } catch (error) {
    closed = true;
    stopping = true;
    requests.cancel();
    stopMedia();
    if (room) await bounded(room.disconnect(), 3_000).catch(() => undefined);
    signal.removeEventListener("abort", stopMedia);
    try {
      // A live session that is still being created must be closed before the
      // caller falls back, because a Human may own only one active session.
      session ??= await bounded(
        creating ?? Promise.reject(new Error("Live session was not created")),
        10_000,
      ).catch(() => undefined);
      if (session) await closeVoiceSessionQuietly(client, session.id);
    } finally {
      // A pending permission prompt keeps the lease after the UI times out.
      await bounded(release(), 3_000).catch(() => undefined);
    }
    throw error;
  }
}
