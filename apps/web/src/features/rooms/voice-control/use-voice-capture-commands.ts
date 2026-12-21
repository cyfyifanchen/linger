import { useCallback } from "react";
import type { NavigateFunction } from "react-router";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubVoiceCapture,
  TeamHubVoiceSession,
} from "@/features/teamhub/teamhub-types";
import {
  type VoiceRequestScope,
  waitForVoiceDelay as delay,
} from "@/features/teamhub/voice-request-scope";
import { translate } from "@/i18n/language";

import { recordingMessages as m } from "./recording.messages";
import {
  elapsedSessionMS,
  isActiveCapture,
  isForegroundCapture,
  isRetryableVoiceRequestError,
  voiceTargetRoomPath,
} from "./voice-control-helpers";
import { voicePollRetryDelay } from "./voice-poll-retry";
import { releaseVoicePublisherLease } from "./voice-publisher-lease";
import type { VoiceControlState, VoiceTarget } from "./use-voice-control-state";

const captureStartMaxRetries = 4;
const captureStartDeadlineMs = 20_000;

interface VoiceCaptureCommandsInput {
  state: VoiceControlState;
  runtime: TeamHubRuntime;
  tenantId: string;
  navigate: NavigateFunction;
  cleanupMedia: () => Promise<void>;
  enable: (automatic?: boolean) => Promise<void>;
  ensureTarget: (activeRoomOverride?: string) => Promise<VoiceTarget>;
  setMicrophoneMuted: (muted: boolean) => Promise<void>;
}

/** Starts, restarts and stops hardware Captures. */
export function useVoiceCaptureCommands({
  state,
  runtime,
  tenantId,
  navigate,
  cleanupMedia,
  enable,
  ensureTarget,
  setMicrophoneMuted,
}: VoiceCaptureCommandsInput) {
  const {
    refs,
    requests,
    setAsrFailure,
    setCapture,
    setCaptureSyncStatus,
    setListenerError,
    setPartialTranscript,
    setTranscriptItems,
    setVoiceSessionId,
  } = state;

  const startCapture = useCallback(() => {
    if (refs.startPromiseRef.current) return refs.startPromiseRef.current;
    const controller = new AbortController();
    refs.startControllerRef.current = controller;
    const operation = (async () => {
      const target = await ensureTarget();
      controller.signal.throwIfAborted();
      if (refs.enablePromiseRef.current) {
        await refs.enablePromiseRef.current;
      }
      controller.signal.throwIfAborted();
      const currentCapture = refs.captureRef.current;
      const currentSession = refs.voiceSessionRef.current;
      if (
        currentCapture?.status === "finalizing" &&
        currentSession &&
        currentSession.id === currentCapture.voice_session_id
      ) {
        // Detach the draining session locally and on TeamHub before opening a
        // fresh foreground session so the new recording cannot publish audio
        // into the finalizing LiveKit Room or hit 409 VOICE_CAPTURE_CONFLICT.
        refs.voiceSessionGenerationRef.current += 1;
        refs.voiceSessionRef.current = undefined;
        if (refs.mountedRef.current) setVoiceSessionId(undefined);
        await Promise.all([
          cleanupMedia(),
          releaseVoicePublisherLease(refs.publisherLeaseRef),
        ]);
        await teamHubData(
          runtime.client.api.DELETE("/v0/voice-sessions/{voiceSessionId}", {
            params: { path: { voiceSessionId: currentSession.id } },
            keepalive: true,
          }),
        ).catch(() => undefined);
        controller.signal.throwIfAborted();
      }
      // Publishing the microphone precedes Runtime subscription and ASR input.
      // Wait for the current handshake even when the local track already exists,
      // so the recorder cannot start ahead of live transcript coverage.
      if (refs.enablePromiseRef.current) {
        await refs.enablePromiseRef.current;
      } else if (!refs.roomRef.current || !refs.trackRef.current) {
        await enable();
      }
      controller.signal.throwIfAborted();
      if (
        refs.captureRef.current &&
        isForegroundCapture(refs.captureRef.current)
      )
        return refs.captureRef.current;
      // A stopped capture can leave its session visible while the next enable
      // returns in standby. A session id alone never grants publishing rights.
      const session = refs.voiceSessionRef.current;
      const generation = refs.voiceSessionGenerationRef.current;
      const lease = refs.publisherLeaseRef.current;
      const room = refs.roomRef.current;
      const track = refs.trackRef.current;
      if (!lease || refs.composerLeaseRef.current)
        throw new Error(translate(m.microphoneBusy));
      if (!session || session.room_id !== target.roomId || !room || !track)
        throw new Error(translate(m.microphoneUnavailable));
      const isCurrent = () =>
        refs.mountedRef.current &&
        !controller.signal.aborted &&
        refs.voiceSessionRef.current?.id === session.id &&
        refs.voiceSessionGenerationRef.current === generation &&
        refs.targetRef.current?.roomId === target.roomId;
      const canPublish = () =>
        refs.voiceSessionRef.current?.room_id === target.roomId &&
        refs.voiceSessionRef.current.status !== "closed" &&
        refs.publisherLeaseRef.current === lease &&
        !refs.composerLeaseRef.current &&
        refs.roomRef.current === room &&
        refs.trackRef.current === track &&
        !refs.microphoneMutedRef.current &&
        !track.isMuted &&
        track.mediaStreamTrack.readyState === "live" &&
        track.mediaStreamTrack.enabled;
      // Pausing mutes the shared microphone, and that outlives the Capture it
      // paused; a new Capture starts with the microphone on, as its window shows.
      if (refs.microphoneMutedRef.current) await setMicrophoneMuted(false);
      controller.signal.throwIfAborted();
      const previousCaptureId = refs.captureRef.current?.id;
      const started = await requestVoiceCaptureStart({
        client: runtime.client,
        requests,
        signal: controller.signal,
        session,
        target,
        previousCaptureId,
        startOffsetMs: elapsedSessionMS(refs.sessionStartedAtRef.current),
        currentCapture: () => refs.captureRef.current,
        isCurrent,
        canPublish,
        recovering: () => setCaptureSyncStatus("recovering"),
      });
      if (started.superseded) return started.capture;
      const capture = started.capture;
      if (!isCurrent() || !capture)
        throw new DOMException("Voice Start was superseded", "AbortError");
      const currentAfterResponse = refs.captureRef.current;
      if (currentAfterResponse?.id !== previousCaptureId)
        return currentAfterResponse;
      setCapture(capture);
      await navigate(voiceTargetRoomPath(tenantId, target.roomId));
      return capture;
    })();
    refs.startPromiseRef.current = operation;
    const clear = () => {
      if (refs.startPromiseRef.current === operation) {
        refs.startPromiseRef.current = undefined;
        if (
          refs.mountedRef.current &&
          !isForegroundCapture(refs.captureRef.current)
        )
          setCaptureSyncStatus("idle");
      }
      if (refs.startControllerRef.current === controller)
        refs.startControllerRef.current = undefined;
    };
    void operation.then(clear, clear);
    return operation;
  }, [
    cleanupMedia,
    enable,
    ensureTarget,
    navigate,
    refs,
    requests,
    runtime.client,
    setCapture,
    setCaptureSyncStatus,
    setMicrophoneMuted,
    setVoiceSessionId,
    tenantId,
  ]);

  const startNewCapture = useCallback(async () => {
    const previous = refs.captureRef.current;
    if (!previous || isActiveCapture(previous)) {
      await startCapture();
      return;
    }
    // A completed or failed Capture remains durable server history. Remove
    // only its local projection before starting so a rejected new Start shows
    // its own error instead of dropping the user back into the old failure.
    refs.capturePollGenerationRef.current += 1;
    setCapture(undefined);
    setTranscriptItems([]);
    setPartialTranscript(undefined);
    setAsrFailure(undefined);
    setListenerError(undefined);
    await startCapture();
  }, [
    refs,
    setAsrFailure,
    setCapture,
    setListenerError,
    setPartialTranscript,
    setTranscriptItems,
    startCapture,
  ]);

  const stopCapture = useCallback(() => {
    const capture = refs.captureRef.current;
    if (!capture || !isForegroundCapture(capture))
      return Promise.resolve(capture);
    if (refs.stopPromiseRef.current?.captureId === capture.id)
      return refs.stopPromiseRef.current.promise;
    const operation = (async () => {
      let stopped: TeamHubVoiceCapture;
      try {
        stopped = await requests.run((signal) =>
          teamHubData(
            runtime.client.api.POST(
              "/v0/voice-captures/{captureSessionId}/stop",
              {
                params: { path: { captureSessionId: capture.id } },
                signal,
              },
            ),
          ),
        );
      } catch (error) {
        if (!refs.mountedRef.current) throw error;
        const current = refs.captureRef.current;
        if (current?.id !== capture.id || !isForegroundCapture(current))
          return current;
        try {
          stopped = await requests.run((signal) =>
            teamHubData(
              runtime.client.api.GET("/v0/voice-captures/{captureSessionId}", {
                params: { path: { captureSessionId: capture.id } },
                signal,
              }),
            ),
          );
        } catch {
          throw error;
        }
        if (stopped.status === "starting" || stopped.status === "recording")
          throw error;
      }
      if (
        refs.mountedRef.current &&
        refs.captureRef.current?.id === capture.id &&
        isForegroundCapture(refs.captureRef.current)
      )
        setCapture(stopped);
      return refs.captureRef.current;
    })();
    refs.stopPromiseRef.current = { captureId: capture.id, promise: operation };
    const clear = () => {
      if (refs.stopPromiseRef.current?.promise === operation)
        refs.stopPromiseRef.current = undefined;
    };
    void operation.then(clear, clear);
    return operation;
  }, [refs, requests, runtime.client, setCapture]);

  return { startCapture, startNewCapture, stopCapture };
}

interface VoiceCaptureStartRequest {
  client: TeamHubClient;
  requests: VoiceRequestScope;
  signal: AbortSignal;
  session: TeamHubVoiceSession;
  target: VoiceTarget;
  previousCaptureId: string | undefined;
  startOffsetMs: number;
  currentCapture: () => TeamHubVoiceCapture | undefined;
  isCurrent: () => boolean;
  canPublish: () => boolean;
  recovering: () => void;
}

/**
 * Posts Start until it is accepted or proven by a live Capture of this
 * session. `superseded` reports that another Capture replaced the previous
 * one meanwhile; the caller then adopts `capture` as it is.
 */
async function requestVoiceCaptureStart(
  request: VoiceCaptureStartRequest,
): Promise<{ capture: TeamHubVoiceCapture | undefined; superseded: boolean }> {
  const { client, previousCaptureId, session, signal, target } = request;
  let failures = 0;
  const deadline = Date.now() + captureStartDeadlineMs;
  let capture: TeamHubVoiceCapture | undefined;
  const waitForRetryOrThrow = async (error: unknown) => {
    const remaining = deadline - Date.now();
    if (failures >= captureStartMaxRetries || remaining <= 0) {
      throw error;
    }
    const retryDelayMs = Math.min(voicePollRetryDelay(++failures), remaining);
    await delay(retryDelayMs, signal);
  };
  while (request.isCurrent()) {
    const currentBeforeRequest = request.currentCapture();
    if (currentBeforeRequest?.id !== previousCaptureId)
      return { capture: currentBeforeRequest, superseded: true };
    // Unmute and retry delays can both outlive the original publisher.
    // A later mute must not hide a capture already accepted by the server.
    if (!request.canPublish())
      throw new Error(translate(m.microphoneInterrupted));
    try {
      capture = await request.requests.run(
        (requestSignal) =>
          teamHubData(
            client.api.POST("/v0/voice-sessions/{voiceSessionId}/captures", {
              params: { path: { voiceSessionId: session.id } },
              body: {
                room_id: target.roomId,
                start_offset_ms: request.startOffsetMs,
              },
              signal: requestSignal,
            }),
          ),
        signal,
      );
    } catch (error) {
      if (!request.isCurrent()) throw error;
      const currentAfterFailure = request.currentCapture();
      if (currentAfterFailure?.id !== previousCaptureId)
        return { capture: currentAfterFailure, superseded: true };
      // A transport timeout does not prove that Start was rejected, and a
      // 409 after a timed-out Start can be that first Start committing.
      // Read server truth first and adopt a live Capture of this session.
      request.recovering();
      try {
        capture =
          (await request.requests.run(
            (requestSignal) =>
              teamHubData(
                client.api.GET("/v0/rooms/{roomId}/active-voice-capture", {
                  params: { path: { roomId: target.roomId } },
                  signal: requestSignal,
                }),
              ),
            signal,
          )) ?? undefined;
      } catch (readError) {
        if (!request.isCurrent()) throw readError;
        if (!isRetryableVoiceRequestError(error)) throw error;
        if (
          !isRetryableVoiceRequestError(readError) &&
          !(readError instanceof TeamHubError && readError.status === 404)
        )
          throw readError;
        await waitForRetryOrThrow(error);
        continue;
      }
      // The room query also returns older recordings awaiting transcript
      // recovery. Only a different, live Capture in this session proves Start.
      if (
        !capture ||
        capture.id === previousCaptureId ||
        capture.voice_session_id !== session.id ||
        capture.room_id !== target.roomId ||
        !isActiveCapture(capture)
      ) {
        capture = undefined;
        if (!isRetryableVoiceRequestError(error)) throw error;
        await waitForRetryOrThrow(error);
        continue;
      }
    }
    break;
  }
  return { capture, superseded: false };
}
