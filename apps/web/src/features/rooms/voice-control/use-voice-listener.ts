import type { LocalAudioTrack, Room } from "livekit-client";
import { useCallback, useEffect } from "react";

import type { TeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubVoiceSession } from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";

import { isVoiceAbortError } from "./microphone-devices";
import { recordingMessages as m } from "./recording.messages";
import { VoiceAsrFailureError } from "./voice-asr-failure";
import { describeError, withTimeout } from "./voice-control-helpers";
import { connectVoiceListener } from "./voice-listener-connection";
import { releaseVoicePublisherLease } from "./voice-publisher-lease";
import type { VoiceControlState, VoiceTarget } from "./use-voice-control-state";

const voiceConnectTimeoutMs = 45_000;

interface VoiceListenerInput {
  state: VoiceControlState;
  runtime: TeamHubRuntime;
  tenantId: string;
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
 * Connects the hardware listener and keeps it connected: automatically when a
 * bound microphone is idle, and by polling while another tab owns it.
 */
export function useVoiceListener({
  state,
  runtime,
  tenantId,
  adoptMicrophone,
  cleanupMedia,
  ensureTarget,
  failMedia,
  observeTrackSilence,
  resolveVoiceSession,
  restoreActiveCapture,
}: VoiceListenerInput) {
  const {
    boundDevice,
    listenerStatus,
    pageActive,
    refs,
    requests,
    setAsrFailure,
    setAsrLoading,
    setConnectingPhase,
    setListenerError,
    setListenerStatus,
    setVoiceSessionId,
  } = state;

  const enable = useCallback(
    async (automatic = false) => {
      if (refs.enablePromiseRef.current) return refs.enablePromiseRef.current;
      const controller = new AbortController();
      const pendingConnection = connectVoiceListener({
        automatic,
        controller,
        attemptGeneration: refs.voiceSessionGenerationRef.current,
        refs,
        requests,
        client: runtime.client,
        tenantId,
        setAsrFailure,
        setAsrLoading,
        setConnectingPhase,
        setListenerError,
        setListenerStatus,
        setVoiceSessionId,
        adoptMicrophone,
        cleanupMedia,
        ensureTarget,
        failMedia,
        observeTrackSilence,
        resolveVoiceSession,
        restoreActiveCapture,
      });
      const operation = withTimeout(
        pendingConnection,
        voiceConnectTimeoutMs,
        () => {
          const observed = refs.asrFailureRef.current;
          return observed
            ? new VoiceAsrFailureError(observed.code, observed.terminal)
            : new Error(translate(m.connectionTimedOut));
        },
      ).catch(async (error: unknown) => {
        if (refs.connectionControllerRef.current === controller) {
          const cleanup = cleanupMedia();
          void releaseVoicePublisherLease(refs.publisherLeaseRef);
          await cleanup;
          if (refs.mountedRef.current) {
            setConnectingPhase(undefined);
            setAsrFailure(
              error instanceof VoiceAsrFailureError
                ? { code: error.code, terminal: error.terminal }
                : undefined,
            );
            setListenerError(describeError(error));
            setListenerStatus("error");
          }
        }
        throw error;
      });
      refs.enablePromiseRef.current = operation;
      try {
        await operation;
      } finally {
        if (refs.enablePromiseRef.current === operation)
          refs.enablePromiseRef.current = undefined;
      }
    },
    [
      adoptMicrophone,
      cleanupMedia,
      ensureTarget,
      failMedia,
      observeTrackSilence,
      refs,
      requests,
      resolveVoiceSession,
      restoreActiveCapture,
      runtime.client,
      setAsrFailure,
      setAsrLoading,
      setConnectingPhase,
      setListenerError,
      setListenerStatus,
      setVoiceSessionId,
      tenantId,
    ],
  );

  useEffect(() => {
    if (
      !boundDevice ||
      !pageActive ||
      refs.manuallyDisabledRef.current ||
      listenerStatus !== "disabled"
    ) {
      return;
    }
    void enable(true).catch((error: unknown) => {
      if (!refs.mountedRef.current || isVoiceAbortError(error)) return;
      setListenerError(describeError(error));
      setListenerStatus("error");
    });
  }, [
    boundDevice,
    enable,
    listenerStatus,
    pageActive,
    refs,
    setListenerError,
    setListenerStatus,
  ]);

  useEffect(() => {
    if (!boundDevice || !pageActive || listenerStatus !== "standby") return;
    // Wait locally for the owner to release its microphone; foreground
    // changes alone must never replace another tab's publisher credential.
    const timer = window.setInterval(() => {
      if (refs.manuallyDisabledRef.current) return;
      void enable(true).catch((error: unknown) => {
        if (!refs.mountedRef.current || isVoiceAbortError(error)) return;
        setListenerError(describeError(error));
        setListenerStatus("error");
      });
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [
    boundDevice,
    enable,
    listenerStatus,
    pageActive,
    refs,
    setListenerError,
    setListenerStatus,
  ]);

  return enable;
}
