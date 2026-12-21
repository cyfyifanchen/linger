import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { LocalAudioTrack } from "livekit-client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubVoiceCapture } from "@/features/teamhub/teamhub-types";

import { VoiceMicrophoneError } from "./microphone-devices";
import type { VoiceControlState } from "./use-voice-control-state";
import { useVoiceDeviceChange, useVoiceDevices } from "./use-voice-devices";
import { useVoiceSessionLifecycle } from "./use-voice-session-lifecycle";
import { deviceStorageKey, readDeviceBinding } from "./voice-control-storage";
import { tryAcquireVoicePublisherLease } from "./voice-publisher-lease";

const microphone = {
  deviceId: "mic-2",
  groupId: "group-2",
  label: "USB Microphone",
};

function makeState(track: LocalAudioTrack | undefined): VoiceControlState {
  const refs = {
    bindingRef: { current: undefined },
    capturePollGenerationRef: { current: 0 },
    captureRef: { current: undefined },
    connectionControllerRef: { current: undefined },
    enablePromiseRef: { current: undefined },
    manuallyDisabledRef: { current: false },
    microphoneMutedRef: { current: false },
    mountedRef: { current: true },
    publisherLeaseRef: { current: undefined },
    roomRef: { current: undefined },
    sessionStartedAtRef: { current: undefined },
    silenceCleanupRef: { current: undefined },
    startPromiseRef: { current: undefined },
    trackRef: { current: track },
  } as unknown as VoiceControlState["refs"];

  return {
    devices: [microphone],
    refs,
    setBoundDevice: vi.fn(),
    setDevices: vi.fn(),
    setListenerStatus: vi.fn(),
    setMicrophoneMutedState: vi.fn(),
    setMicrophoneSilent: vi.fn(),
    setSelectedDeviceId: vi.fn(),
  } as unknown as VoiceControlState;
}

function mountDevices(
  state: VoiceControlState,
  observeTrackSilence: (track: LocalAudioTrack) => void,
) {
  let api!: ReturnType<typeof useVoiceDevices>;
  function Harness() {
    api = useVoiceDevices(
      state,
      "tenant-1",
      vi.fn(async () => undefined),
      vi.fn(async () => undefined),
      observeTrackSilence,
    );
    return null;
  }
  render(<Harness />);
  return api;
}

afterEach(() => cleanup());

describe("useVoiceDevices.selectDevice", () => {
  it.each(["switch", "unmute"])(
    "keeps host ownership until a pending %s stops its replacement track",
    async (operation) => {
      const skydive = {
        tryAcquireMicrophone: vi.fn(async () => "owner"),
        releaseMicrophone: vi.fn(async () => undefined),
      };
      vi.stubGlobal("lingerDesktop", { platform: "darwin", skydive });
      const release = await tryAcquireVoicePublisherLease("tenant-1");
      let finish!: () => void;
      const restart = () =>
        new Promise<void>((done) => {
          finish = done;
        });
      const stop = vi.fn();
      const track = {
        setDeviceId: restart,
        unmute: restart,
        mediaStreamTrack: { readyState: "live" },
        stop,
      } as unknown as LocalAudioTrack;
      const state = makeState(track);
      state.refs.publisherLeaseRef.current = release;
      const api = mountDevices(state, vi.fn());
      const changing =
        operation === "switch"
          ? api.selectDevice(microphone.deviceId)
          : api.setMicrophoneMuted(false);
      state.refs.trackRef.current = undefined;
      const released = release!();
      expect(skydive.releaseMicrophone).not.toHaveBeenCalled();
      finish();
      await Promise.all([changing, released]);
      await waitFor(() =>
        expect(skydive.releaseMicrophone).toHaveBeenCalledOnce(),
      );
      expect(stop).toHaveBeenCalledBefore(skydive.releaseMicrophone);
    },
  );

  it("re-attaches silence observation to the active track after switching devices", async () => {
    const track = {
      setDeviceId: vi.fn(async () => undefined),
    } as unknown as LocalAudioTrack;
    const state = makeState(track);
    const observeTrackSilence = vi.fn();
    const api = mountDevices(state, observeTrackSilence);

    await act(async () => {
      await api.selectDevice(microphone.deviceId);
    });

    expect(track.setDeviceId).toHaveBeenCalledWith(microphone.deviceId);
    expect(observeTrackSilence).toHaveBeenCalledExactlyOnceWith(track);
  });

  it("skips silence observation if media tears down while setDeviceId is in flight", async () => {
    let resolveSwitch!: () => void;
    const track = {
      setDeviceId: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveSwitch = resolve;
          }),
      ),
    } as unknown as LocalAudioTrack;
    const state = makeState(track);
    const observeTrackSilence = vi.fn();
    const api = mountDevices(state, observeTrackSilence);

    const pending = api.selectDevice(microphone.deviceId);
    // Media tears down before setDeviceId settles.
    state.refs.trackRef.current = undefined;
    resolveSwitch();
    await expect(pending).resolves.toBeUndefined();
    expect(observeTrackSilence).not.toHaveBeenCalled();
  });

  it("skips silence observation if the hook unmounts or the track is replaced during setDeviceId", async () => {
    let resolveSwitch!: () => void;
    const track = {
      setDeviceId: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveSwitch = resolve;
          }),
      ),
    } as unknown as LocalAudioTrack;
    const replacement = {
      setDeviceId: vi.fn(async () => undefined),
    } as unknown as LocalAudioTrack;
    const state = makeState(track);
    const observeTrackSilence = vi.fn();
    const api = mountDevices(state, observeTrackSilence);

    const pending = api.selectDevice(microphone.deviceId);
    state.refs.trackRef.current = replacement;
    state.refs.mountedRef.current = false;
    resolveSwitch();
    await expect(pending).resolves.toBeUndefined();
    expect(observeTrackSilence).not.toHaveBeenCalled();
  });

  it("refreshes enumerated devices on a cache miss and throws unavailable when gone", async () => {
    const enumerateDevices = vi.fn(async () => [
      {
        deviceId: "built-in",
        groupId: "group-built-in",
        kind: "audioinput",
        label: "MacBook Pro Microphone",
      } as MediaDeviceInfo,
    ]);
    vi.stubGlobal("navigator", {
      mediaDevices: { enumerateDevices },
    });
    try {
      const state = makeState(undefined);
      const api = mountDevices(state, vi.fn());

      await act(async () => {
        await api.selectDevice("built-in", { manual: true });
      });
      expect(enumerateDevices).toHaveBeenCalledOnce();
      expect(state.setBoundDevice).toHaveBeenCalledWith({
        deviceId: "built-in",
        groupId: "group-built-in",
        label: "MacBook Pro Microphone",
        manual: true,
      });

      await expect(api.selectDevice("vanished-iphone")).rejects.toMatchObject({
        name: "VoiceMicrophoneError",
        code: "unavailable",
      } satisfies Partial<VoiceMicrophoneError>);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves manual: true across internal reconnects and devicechange events for the same device", async () => {
    const iphone = {
      deviceId: "iphone-1",
      groupId: "group-iphone",
      label: "Alex's iPhone Microphone",
    };
    const iphoneRotated = {
      deviceId: "iphone-2",
      groupId: "group-iphone",
      label: "Alex's iPhone Microphone",
    };
    const listeners = new Map<string, () => void>();
    const enumerateDevices = vi.fn(async () => [
      { ...iphoneRotated, kind: "audioinput" } as MediaDeviceInfo,
      { ...microphone, kind: "audioinput" } as MediaDeviceInfo,
    ]);
    vi.stubGlobal("navigator", {
      mediaDevices: {
        enumerateDevices,
        addEventListener: vi.fn((event: string, cb: () => void) => {
          listeners.set(event, cb);
        }),
        removeEventListener: vi.fn((event: string) => {
          listeners.delete(event);
        }),
      },
    });
    window.localStorage.removeItem(deviceStorageKey("tenant-1"));
    try {
      const state = makeState(undefined);
      state.devices = [iphone, microphone];
      state.listenerStatus = "device_disconnected";
      const connectDeviceSpy = vi.fn(async (deviceId: string) => {
        await api.selectDevice(deviceId);
      });
      let api!: ReturnType<typeof useVoiceDevices>;
      function Harness() {
        api = useVoiceDevices(
          state,
          "tenant-1",
          vi.fn(async () => undefined),
          vi.fn(async () => undefined),
          vi.fn(),
        );
        useVoiceDeviceChange(state, connectDeviceSpy, vi.fn());
        return null;
      }
      const { unmount } = render(<Harness />);

      // Explicit user selection stores manual: true.
      await act(async () => {
        await api.selectDevice(iphone.deviceId, { manual: true });
      });
      expect(state.refs.bindingRef.current).toEqual({
        ...iphone,
        manual: true,
      });
      expect(readDeviceBinding("tenant-1")).toEqual({
        ...iphone,
        manual: true,
      });

      // Internal reconnect / devicechange keeps manual: true even if deviceId rotated.
      await act(async () => {
        listeners.get("devicechange")?.();
      });
      await waitFor(() =>
        expect(connectDeviceSpy).toHaveBeenCalledWith(iphoneRotated.deviceId),
      );
      expect(state.refs.bindingRef.current).toEqual({
        ...iphoneRotated,
        manual: true,
      });
      expect(readDeviceBinding("tenant-1")).toEqual({
        ...iphoneRotated,
        manual: true,
      });

      // Selecting a different device without { manual: true } does not carry manual forward.
      await act(async () => {
        await api.selectDevice(microphone.deviceId);
      });
      expect(state.refs.bindingRef.current).toEqual(microphone);
      expect(readDeviceBinding("tenant-1")).toEqual(microphone);
      unmount();
    } finally {
      window.localStorage.removeItem(deviceStorageKey("tenant-1"));
      vi.unstubAllGlobals();
    }
  });
});

describe("useVoiceSessionLifecycle.clearDeviceBinding", () => {
  it("clears the remembered binding without disturbing an active composer lease or recovering capture", async () => {
    const disable = vi.fn(async () => undefined);
    const deleteSession = vi.fn(async () => ({ data: undefined }));
    const runtime = {
      client: { api: { DELETE: deleteSession } },
    } as unknown as TeamHubRuntime;
    const state = makeState(undefined);
    state.setAsrFailure = vi.fn();
    state.setCapture = vi.fn();
    state.setListenerError = vi.fn();
    state.setPartialTranscript = vi.fn();
    state.setStopFailure = vi.fn();
    state.setTranscriptItems = vi.fn();
    state.setVoiceSessionId = vi.fn();
    const activeSession = { id: "sess-active" } as never;
    state.refs.bindingRef.current = { ...microphone, manual: true };
    state.refs.composerLeaseRef = { current: true };
    state.refs.publisherLeaseRef = { current: vi.fn(() => undefined) };
    state.refs.voiceSessionRef = { current: activeSession };
    state.refs.voiceSessionGenerationRef = { current: 0 };
    state.refs.startControllerRef = { current: undefined };
    state.refs.leavePageRef = { current: vi.fn(async () => undefined) };
    state.refs.leavePromiseRef = { current: undefined };
    window.localStorage.setItem(
      deviceStorageKey("tenant-1"),
      JSON.stringify({ ...microphone, manual: true }),
    );

    let lifecycle!: ReturnType<typeof useVoiceSessionLifecycle>;
    function Harness() {
      lifecycle = useVoiceSessionLifecycle(
        state,
        runtime,
        "tenant-1",
        vi.fn(async () => undefined),
        disable,
      );
      return null;
    }
    render(<Harness />);

    // Active Live Voice / Voice Mode composer lease: binding clears, lease & listener stay intact.
    await act(async () => {
      await lifecycle.clearDeviceBinding();
    });
    expect(state.refs.bindingRef.current).toBeUndefined();
    expect(state.setBoundDevice).toHaveBeenCalledWith(undefined);
    expect(state.setSelectedDeviceId).toHaveBeenCalledWith("");
    expect(
      window.localStorage.getItem(deviceStorageKey("tenant-1")),
    ).toBeNull();
    expect(disable).not.toHaveBeenCalled();
    expect(deleteSession).not.toHaveBeenCalled();
    expect(state.refs.voiceSessionRef.current).toBe(activeSession);
    expect(state.setCapture).not.toHaveBeenCalled();
    expect(state.setTranscriptItems).not.toHaveBeenCalled();
    expect(state.refs.publisherLeaseRef.current).toBeDefined();

    // In-flight Meeting start: binding clears, start controller and session stay intact.
    const startController = new AbortController();
    state.refs.composerLeaseRef.current = false;
    state.refs.startControllerRef.current = startController;
    state.refs.startPromiseRef.current = new Promise(() => undefined);
    state.refs.enablePromiseRef.current = new Promise(() => undefined);
    state.refs.bindingRef.current = { ...microphone, manual: true };
    await act(async () => {
      await lifecycle.clearDeviceBinding();
    });
    expect(state.refs.bindingRef.current).toBeUndefined();
    expect(startController.signal.aborted).toBe(false);
    expect(state.refs.voiceSessionRef.current).toBe(activeSession);
    expect(disable).not.toHaveBeenCalled();
    expect(deleteSession).not.toHaveBeenCalled();

    // Recovering capture: binding clears, capture and transcript items remain untouched.
    state.refs.startPromiseRef.current = undefined;
    state.refs.enablePromiseRef.current = undefined;
    state.refs.captureRef.current = {
      id: "cap-recovering",
      status: "finalized",
    } as TeamHubVoiceCapture;
    state.refs.bindingRef.current = { ...microphone, manual: true };
    await act(async () => {
      await lifecycle.clearDeviceBinding();
    });
    expect(state.refs.bindingRef.current).toBeUndefined();
    expect(state.refs.voiceSessionRef.current).toBe(activeSession);
    expect(disable).not.toHaveBeenCalled();
    expect(deleteSession).not.toHaveBeenCalled();
    expect(state.setCapture).not.toHaveBeenCalled();
    expect(state.setTranscriptItems).not.toHaveBeenCalled();

    // Truly idle hardware listener: binding clears and idle listener tears down cleanly.
    state.refs.captureRef.current = undefined;
    state.refs.voiceSessionRef.current = {
      id: "sess-idle",
    } as never;
    deleteSession.mockRejectedValueOnce(new Error("network down"));
    await act(async () => {
      await lifecycle.clearDeviceBinding();
    });
    expect(state.refs.bindingRef.current).toBeUndefined();
    expect(state.refs.voiceSessionRef.current).toBeUndefined();
    expect(disable).toHaveBeenCalledOnce();
    expect(deleteSession).toHaveBeenCalledOnce();
    expect(state.setCapture).not.toHaveBeenCalled();
    expect(state.setTranscriptItems).not.toHaveBeenCalled();
  });
});
