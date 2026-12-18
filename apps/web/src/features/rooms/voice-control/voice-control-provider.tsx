/* oxlint-disable react-doctor/only-export-components -- Provider and lifecycle hook share one boundary. */
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { useNavigate } from "react-router";

import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

import {
  VoiceControlContext,
  type VoiceControlContextValue,
} from "./voice-control-context";
import { isForegroundCapture } from "./voice-control-helpers";
import {
  subscribeSpeechConfigChanged,
  subscribeVoiceMediaPolicy,
} from "./use-voice-media-policy";
import { useComposerMicrophone } from "./use-composer-microphone";
import { useVoiceCaptureCommands } from "./use-voice-capture-commands";
import { useVoiceCapturePolling } from "./use-voice-capture-polling";
import { useVoiceControlState } from "./use-voice-control-state";
import { useVoiceDeviceChange, useVoiceDevices } from "./use-voice-devices";
import { useVoiceListener } from "./use-voice-listener";
import { useVoiceMedia } from "./use-voice-media";
import { useVoiceSessionEvents } from "./use-voice-session-events";
import {
  useVoiceMountLifecycle,
  useVoiceSessionLifecycle,
} from "./use-voice-session-lifecycle";
import { useVoiceTarget, useVoiceTargetSelection } from "./use-voice-target";

export function LiveKitVoiceControlProvider({
  children,
  tenantId,
  activeRoomId,
  initialSpeechProvider,
}: {
  children: ReactNode;
  tenantId: string;
  activeRoomId?: string;
  initialSpeechProvider?: string;
}) {
  const value = useVoiceControlProviderValue(
    tenantId,
    activeRoomId,
    initialSpeechProvider,
  );
  return <VoiceControlContext value={value}>{children}</VoiceControlContext>;
}

// The sub-hooks are called in the order their effects must run: page
// activity, listener reconnection, Capture polling, page exit, the event
// feed, then mount and device changes.
function useVoiceControlProviderValue(
  tenantId: string,
  activeRoomId?: string,
  initialSpeechProvider?: string,
): VoiceControlContextValue {
  const runtime = useTeamHubRuntime();
  const navigate = useNavigate();
  const state = useVoiceControlState(tenantId, runtime);
  const {
    asrFailure,
    asrLoading,
    boundDevice,
    captureState,
    captureSyncStatus,
    composerMicrophoneActive,
    connectingPhase,
    devices,
    listenerError,
    listenerStatus,
    microphoneMuted,
    microphoneSilent,
    partialTranscript,
    selectedDeviceId,
    stopFailure,
    targetAgentName,
    targetRoomId,
    transcriptItems,
    transcriptStatus,
  } = state;
  const { ensureTarget, resolveVoiceSession } = useVoiceTarget(
    state,
    runtime,
    tenantId,
    activeRoomId,
  );
  const {
    cleanupMedia,
    failMedia,
    observeTrackSilence,
    restoreActiveCapture,
    adoptMicrophone,
  } = useVoiceMedia(state, runtime, tenantId);
  const enable = useVoiceListener({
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
  });
  useVoiceCapturePolling(state, runtime, cleanupMedia);
  const {
    discoverDevices,
    selectDevice,
    connectDevice,
    setMicrophoneMuted,
    disable,
  } = useVoiceDevices(
    state,
    tenantId,
    enable,
    cleanupMedia,
    observeTrackSilence,
  );
  const { startCapture, startNewCapture, stopCapture } =
    useVoiceCaptureCommands({
      state,
      runtime,
      tenantId,
      navigate,
      cleanupMedia,
      enable,
      ensureTarget,
      setMicrophoneMuted,
    });
  const { leavePage, disconnectDevice, clearDeviceBinding } =
    useVoiceSessionLifecycle(state, runtime, tenantId, cleanupMedia, disable);
  const selectTargetRoom = useVoiceTargetSelection(
    state,
    runtime,
    tenantId,
    disable,
  );
  useVoiceSessionEvents(state, runtime, cleanupMedia);
  const acquireComposerMicrophone = useComposerMicrophone(
    state,
    tenantId,
    enable,
    leavePage,
    cleanupMedia,
  );
  useVoiceMountLifecycle(state, cleanupMedia, ensureTarget);
  useVoiceDeviceChange(state, connectDevice, failMedia);

  const lastActiveSpeechProviderRef = useRef<string | undefined>(
    initialSpeechProvider,
  );
  const pendingSpeechRetirementRef = useRef(false);
  const watchedBusyPromiseRef = useRef<Promise<unknown> | undefined>(undefined);
  const enableRef = useRef(enable);
  useLayoutEffect(() => {
    enableRef.current = enable;
  }, [enable]);
  useEffect(() => {
    if (
      lastActiveSpeechProviderRef.current === undefined &&
      initialSpeechProvider !== undefined
    ) {
      lastActiveSpeechProviderRef.current = initialSpeechProvider;
    }
  }, [initialSpeechProvider]);

  const retireOrDeferRef = useRef<() => void>(() => undefined);
  useLayoutEffect(() => {
    retireOrDeferRef.current = () => {
      const busyPromise =
        state.refs.startPromiseRef.current ??
        state.refs.enablePromiseRef.current ??
        state.refs.leavePromiseRef.current;
      if (
        isForegroundCapture(state.refs.captureRef.current) ||
        state.refs.composerLeaseRef.current ||
        busyPromise
      ) {
        pendingSpeechRetirementRef.current = true;
        if (busyPromise && watchedBusyPromiseRef.current !== busyPromise) {
          watchedBusyPromiseRef.current = busyPromise;
          void busyPromise
            .catch(() => undefined)
            .finally(() => {
              if (watchedBusyPromiseRef.current === busyPromise) {
                watchedBusyPromiseRef.current = undefined;
              }
              if (
                pendingSpeechRetirementRef.current &&
                state.refs.mountedRef.current
              ) {
                queueMicrotask(() => retireOrDeferRef.current());
              }
            });
        }
        return;
      }
      if (!state.refs.voiceSessionRef.current) {
        pendingSpeechRetirementRef.current = false;
        return;
      }
      pendingSpeechRetirementRef.current = false;
      const shouldReopen = !state.refs.manuallyDisabledRef.current;
      const leaveOperation = state.refs.leavePageRef.current();
      const retirementGeneration = state.refs.voiceSessionGenerationRef.current;
      const retirementPollGeneration =
        state.refs.capturePollGenerationRef.current;
      void leaveOperation
        .catch(() => undefined)
        .finally(() => {
          if (
            !shouldReopen ||
            !state.refs.mountedRef.current ||
            state.refs.voiceSessionGenerationRef.current !==
              retirementGeneration ||
            state.refs.capturePollGenerationRef.current !==
              retirementPollGeneration
          ) {
            return;
          }
          state.refs.manuallyDisabledRef.current = false;
          void enableRef.current(true).catch(() => undefined);
        });
    };
  });

  useEffect(() => {
    const unsubscribeConfig = subscribeSpeechConfigChanged((changedTenant) => {
      if (changedTenant === tenantId) retireOrDeferRef.current();
    });
    const unsubscribePolicy = subscribeVoiceMediaPolicy(
      (publishedTenant, policy) => {
        if (publishedTenant !== tenantId) return;
        const previous = lastActiveSpeechProviderRef.current;
        lastActiveSpeechProviderRef.current = policy.active_speech_provider;
        if (previous && previous !== policy.active_speech_provider) {
          retireOrDeferRef.current();
        }
      },
    );
    return () => {
      unsubscribeConfig();
      unsubscribePolicy();
    };
  }, [tenantId]);

  useEffect(() => {
    if (!pendingSpeechRetirementRef.current) return;
    retireOrDeferRef.current();
  }, [captureState.status, composerMicrophoneActive, listenerStatus]);

  const currentCapture =
    "capture" in captureState ? captureState.capture : undefined;
  // Stale once the Capture changed or TeamHub reported it stopped.
  const retryStop =
    stopFailure?.captureId === currentCapture?.id &&
    (currentCapture?.status === "starting" ||
      currentCapture?.status === "recording")
      ? stopFailure?.retry
      : undefined;
  const visibleTranscriptItems = useMemo(() => {
    if (captureState.status === "completed") return [];
    return transcriptItems.filter((item) =>
      currentCapture
        ? item.captureId
          ? item.captureId === currentCapture.id
          : item.createdAtMs >= Date.parse(currentCapture.created_at)
        : !item.captureId,
    );
  }, [captureState.status, currentCapture, transcriptItems]);

  return useMemo(
    () => ({
      acquireComposerMicrophone,
      adoptMicrophone,
      asrFailure,
      asrLoading,
      boundDevice,
      captureSyncStatus,
      captureState,
      composerMicrophoneActive,
      connectingPhase,
      clearDeviceBinding,
      connectDevice,
      devices,
      discoverDevices,
      disconnectDevice,
      disable,
      enable,
      leavePage,
      listenerError,
      listenerStatus,
      microphoneMuted,
      microphoneSilent,
      partialTranscript:
        captureState.status === "completed" ? undefined : partialTranscript,
      retryStop,
      selectedDeviceId,
      selectDevice,
      selectTargetRoom,
      setMicrophoneMuted,
      startCapture,
      startNewCapture,
      stopCapture,
      targetAgentName,
      targetRoomId,
      tenantId,
      transcriptItems: visibleTranscriptItems,
      transcriptStatus,
    }),
    [
      acquireComposerMicrophone,
      adoptMicrophone,
      asrFailure,
      asrLoading,
      boundDevice,
      captureSyncStatus,
      captureState,
      composerMicrophoneActive,
      connectingPhase,
      clearDeviceBinding,
      connectDevice,
      devices,
      discoverDevices,
      disconnectDevice,
      disable,
      enable,
      leavePage,
      listenerError,
      listenerStatus,
      microphoneMuted,
      microphoneSilent,
      partialTranscript,
      retryStop,
      selectedDeviceId,
      selectDevice,
      selectTargetRoom,
      setMicrophoneMuted,
      startCapture,
      startNewCapture,
      stopCapture,
      targetAgentName,
      targetRoomId,
      tenantId,
      visibleTranscriptItems,
      transcriptStatus,
    ],
  );
}
