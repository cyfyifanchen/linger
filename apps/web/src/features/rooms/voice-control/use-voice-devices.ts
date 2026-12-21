import type { LocalAudioTrack, Room } from "livekit-client";
import { useCallback, useEffect } from "react";

import { abortVoiceRequest } from "@/features/teamhub/voice-request-scope";

import {
  discoverVoiceMicrophones,
  isVoiceAbortError,
  listVoiceMicrophones,
  matchBoundVoiceMicrophone,
  VoiceMicrophoneError,
  type VoiceMicrophoneBinding,
} from "./microphone-devices";
import { describeError } from "./voice-control-helpers";
import { deviceStorageKey, writeStorage } from "./voice-control-storage";
import {
  setVoiceMicrophoneMuted,
  updateVoiceMicrophone,
} from "./voice-media-connection";
import type { VoiceControlState } from "./use-voice-control-state";
import { releaseVoicePublisherLease } from "./voice-publisher-lease";

/** Lists, binds, connects, mutes and disables the hardware microphone. */
export function useVoiceDevices(
  state: VoiceControlState,
  tenantId: string,
  enable: (automatic?: boolean) => Promise<void>,
  cleanupMedia: () => Promise<void>,
  observeTrackSilence?: (track: LocalAudioTrack) => void,
) {
  const {
    devices,
    refs,
    setAsrFailure,
    setBoundDevice,
    setDevices,
    setListenerStatus,
    setMicrophoneMutedState,
    setMicrophoneSilent,
    setSelectedDeviceId,
  } = state;

  const discoverDevices = useCallback(async () => {
    const result = await discoverVoiceMicrophones({
      tenantId,
      preferredDeviceId: refs.bindingRef.current?.deviceId,
    });
    setDevices(result.devices);
    setSelectedDeviceId(result.selectedDeviceId);
    // The browser's chosen microphone comes first so callers taking the first
    // device honor it.
    return [
      ...result.devices.filter(
        (device) => device.deviceId === result.selectedDeviceId,
      ),
      ...result.devices.filter(
        (device) => device.deviceId !== result.selectedDeviceId,
      ),
    ];
  }, [refs, setDevices, setSelectedDeviceId, tenantId]);

  const selectDevice = useCallback(
    async (deviceId: string, options?: { manual?: boolean }) => {
      let available =
        devices.length > 0 ? devices : await listVoiceMicrophones();
      let device = available.find(
        (candidate) => candidate.deviceId === deviceId,
      );
      if (!device && devices.length > 0) {
        available = await listVoiceMicrophones();
        device = available.find((candidate) => candidate.deviceId === deviceId);
      }
      if (!device) throw new VoiceMicrophoneError("unavailable");
      const existingBinding = refs.bindingRef.current;
      const preserveManual =
        existingBinding?.manual === true &&
        matchBoundVoiceMicrophone([device], existingBinding) !== undefined;
      const binding: VoiceMicrophoneBinding =
        options?.manual || preserveManual
          ? { ...device, manual: true }
          : device;
      refs.bindingRef.current = binding;
      setBoundDevice(binding);
      setSelectedDeviceId(binding.deviceId);
      setDevices(available);
      writeStorage(deviceStorageKey(tenantId), JSON.stringify(binding));
      const track = refs.trackRef.current;
      if (track) {
        await updateVoiceMicrophone(track, refs.publisherLeaseRef.current, () =>
          track.setDeviceId(binding.deviceId),
        );
        if (refs.mountedRef.current && refs.trackRef.current === track) {
          observeTrackSilence?.(track);
        }
      }
    },
    [
      devices,
      observeTrackSilence,
      refs,
      setBoundDevice,
      setDevices,
      setSelectedDeviceId,
      tenantId,
    ],
  );

  const connectDevice = useCallback(
    async (deviceId: string) => {
      await selectDevice(deviceId);
      const previous = refs.enablePromiseRef.current;
      if (previous) {
        abortVoiceRequest(
          refs.connectionControllerRef.current,
          "Restarting microphone connection",
        );
        await previous.catch(() => undefined);
        if (refs.enablePromiseRef.current === previous) {
          refs.enablePromiseRef.current = undefined;
        }
      }
      await enable();
    },
    [enable, refs, selectDevice],
  );

  const setMicrophoneMuted = useCallback(
    async (muted: boolean) => {
      refs.microphoneMutedRef.current = muted;
      setMicrophoneMutedState(muted);
      if (muted) setMicrophoneSilent(false);
      const track = refs.trackRef.current;
      if (track)
        await setVoiceMicrophoneMuted(
          track,
          muted,
          refs.publisherLeaseRef.current,
        );
    },
    [refs, setMicrophoneMutedState, setMicrophoneSilent],
  );

  const disable = useCallback(async () => {
    refs.manuallyDisabledRef.current = true;
    refs.capturePollGenerationRef.current += 1;
    await Promise.all([
      cleanupMedia(),
      releaseVoicePublisherLease(refs.publisherLeaseRef),
    ]);
    setAsrFailure(undefined);
    setListenerStatus("disabled");
  }, [cleanupMedia, refs, setAsrFailure, setListenerStatus]);

  return {
    discoverDevices,
    selectDevice,
    connectDevice,
    setMicrophoneMuted,
    disable,
  };
}

/**
 * Follows the bound microphone across device changes: an unplugged device
 * fails the listener and a returning one reconnects it.
 */
export function useVoiceDeviceChange(
  state: VoiceControlState,
  connectDevice: (deviceId: string) => Promise<void>,
  failMedia: (room: Room, status: "device_disconnected") => void,
) {
  const {
    listenerStatus,
    refs,
    setBoundDevice,
    setDevices,
    setListenerError,
    setListenerStatus,
  } = state;

  useEffect(() => {
    if (!navigator.mediaDevices?.addEventListener) return;
    const changed = () => {
      const binding = refs.bindingRef.current;
      const room = refs.roomRef.current;
      void listVoiceMicrophones().then((available) => {
        if (!refs.mountedRef.current || binding !== refs.bindingRef.current)
          return;
        setDevices(available);
        if (!binding) return;
        const matched = matchBoundVoiceMicrophone(available, binding);
        if (!matched) {
          if (room) failMedia(room, "device_disconnected");
          else setListenerStatus("device_disconnected");
          return;
        }
        const nextBinding: VoiceMicrophoneBinding = binding.manual
          ? { ...matched, manual: true }
          : matched;
        refs.bindingRef.current = nextBinding;
        setBoundDevice(nextBinding);
        // A microphone that comes back resumes the listener it interrupted,
        // and with it the Capture that was still recording.
        if (
          listenerStatus === "device_disconnected" &&
          !refs.manuallyDisabledRef.current
        ) {
          void connectDevice(matched.deviceId).catch((error: unknown) => {
            if (!refs.mountedRef.current || isVoiceAbortError(error)) return;
            setListenerError(describeError(error));
          });
        }
      });
    };
    navigator.mediaDevices.addEventListener("devicechange", changed);
    return () =>
      navigator.mediaDevices.removeEventListener("devicechange", changed);
  }, [
    connectDevice,
    failMedia,
    listenerStatus,
    refs,
    setBoundDevice,
    setDevices,
    setListenerError,
    setListenerStatus,
  ]);
}
