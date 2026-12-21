import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  describeVoiceMediaError,
  discoverVoiceMicrophones,
  isContinuityMicrophone,
  listVoiceMicrophones,
  matchBoundVoiceMicrophone,
  openBoundMicrophone,
  requestVoiceMicrophones,
  retryOnVoiceMediaAbort,
  VoiceMicrophoneError,
} from "./microphone-devices";
import { deviceStorageKey, readDeviceBinding } from "./voice-control-storage";

describe("requestVoiceMicrophones", () => {
  it("waits for the desktop microphone before asking for device access", async () => {
    const skydive = {
      tryAcquireMicrophone: vi.fn(async () => undefined),
      releaseMicrophone: vi.fn(),
    };
    vi.stubGlobal("window", { lingerDesktop: { platform: "darwin", skydive } });
    const getUserMedia = vi.fn();
    try {
      await expect(
        requestVoiceMicrophones({
          tenantId: "tenant",
          mediaDevices: { getUserMedia, enumerateDevices: vi.fn() },
        }),
      ).rejects.toThrow();
      expect(skydive.tryAcquireMicrophone).toHaveBeenCalledOnce();
      expect(getUserMedia).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not reopen a microphone after cancellation during retry backoff", async () => {
    vi.useFakeTimers();
    try {
      const caller = new AbortController();
      const operation = vi
        .fn()
        .mockRejectedValueOnce(new DOMException("Interrupted", "AbortError"))
        .mockResolvedValue("opened");
      const pending = retryOnVoiceMediaAbort(operation, caller.signal).then(
        () => "resolved",
        () => "cancelled",
      );
      await vi.advanceTimersByTimeAsync(0);
      caller.abort();
      await vi.advanceTimersByTimeAsync(120);
      expect(operation).toHaveBeenCalledOnce();
      expect(await pending).toBe("cancelled");
    } finally {
      vi.useRealTimers();
    }
  });
  it("times out a pending device connection and closes a late stream", async () => {
    vi.useFakeTimers();
    const skydive = {
      tryAcquireMicrophone: vi.fn(async () => "owner"),
      releaseMicrophone: vi.fn(async () => undefined),
    };
    vi.stubGlobal("window", { lingerDesktop: { platform: "darwin", skydive } });
    const stop = vi.fn();
    let resolveStream!: (stream: MediaStream) => void;
    const opening = requestVoiceMicrophones({
      mediaDevices: {
        enumerateDevices: vi.fn(async () => []),
        getUserMedia: vi.fn(
          () =>
            new Promise<MediaStream>((resolve) => {
              resolveStream = resolve;
            }),
        ),
      },
      timeoutMs: 1_000,
    });
    const assertion = expect(opening).rejects.toThrow(
      "Microphone connection timed out",
    );

    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;
    expect(skydive.releaseMicrophone).not.toHaveBeenCalled();
    resolveStream({ getTracks: () => [{ stop }] } as unknown as MediaStream);
    await vi.runAllTimersAsync();

    expect(stop).toHaveBeenCalledOnce();
    expect(skydive.releaseMicrophone).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledBefore(skydive.releaseMicrophone);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("uses a remembered device when it is still connected and releases permission tracks", async () => {
    const stop = vi.fn();
    const mediaDevices = {
      enumerateDevices: vi.fn(async () => [
        device("built-in", "MacBook Microphone"),
        device("wireless", "Wireless microphone"),
      ]),
      getUserMedia: vi.fn(
        async () =>
          ({
            getAudioTracks: () => [
              { getSettings: () => ({ deviceId: "built-in" }) },
            ],
            getTracks: () => [{ stop }],
          }) as unknown as MediaStream,
      ),
    };

    await expect(
      requestVoiceMicrophones({
        mediaDevices,
        preferredDeviceId: "wireless",
      }),
    ).resolves.toEqual({
      devices: [
        {
          deviceId: "built-in",
          groupId: "built-in-group",
          label: "MacBook Microphone",
        },
        {
          deviceId: "wireless",
          groupId: "wireless-group",
          label: "Wireless microphone",
        },
      ],
      selectedDeviceId: "wireless",
    });
    expect(stop).toHaveBeenCalledOnce();
  });

  it("lists labeled microphones without opening a new capture", async () => {
    const mediaDevices = {
      enumerateDevices: vi.fn(async () => [
        device("built-in", "MacBook Air Microphone (Built-in)"),
        device("wireless", "Wireless microphone"),
      ]),
      getUserMedia: vi.fn(),
    };

    await expect(
      discoverVoiceMicrophones({
        mediaDevices,
        preferredDeviceId: "wireless",
      }),
    ).resolves.toEqual({
      devices: [
        {
          deviceId: "built-in",
          groupId: "built-in-group",
          label: "MacBook Air Microphone (Built-in)",
        },
        {
          deviceId: "wireless",
          groupId: "wireless-group",
          label: "Wireless microphone",
        },
      ],
      selectedDeviceId: "wireless",
    });
    expect(mediaDevices.getUserMedia).not.toHaveBeenCalled();
  });

  it("requests permission when device labels are still hidden", async () => {
    const stop = vi.fn();
    const mediaDevices = {
      enumerateDevices: vi.fn(async () => [
        device("built-in", ""),
        device("wireless", ""),
      ]),
      getUserMedia: vi.fn(
        async () =>
          ({
            getAudioTracks: () => [
              { getSettings: () => ({ deviceId: "built-in" }) },
            ],
            getTracks: () => [{ stop }],
          }) as unknown as MediaStream,
      ),
    };

    await expect(
      discoverVoiceMicrophones({ mediaDevices }),
    ).resolves.toMatchObject({
      selectedDeviceId: "built-in",
    });
    expect(mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("asks the browser which microphone it grants when none is remembered", async () => {
    const stop = vi.fn();
    const mediaDevices = {
      enumerateDevices: vi.fn(async () => [
        device("built-in", "MacBook Microphone"),
        device("external", "External microphone"),
      ]),
      getUserMedia: vi.fn(
        async () =>
          ({
            getAudioTracks: () => [
              { getSettings: () => ({ deviceId: "external" }) },
            ],
            getTracks: () => [{ stop }],
          }) as unknown as MediaStream,
      ),
    };

    await expect(
      discoverVoiceMicrophones({ mediaDevices }),
    ).resolves.toMatchObject({ selectedDeviceId: "external" });
    expect(mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("avoids waking a Continuity iPhone microphone when a local microphone is labeled", async () => {
    const mediaDevices = {
      enumerateDevices: vi.fn(async () => [
        device("iphone", "Alex's iPhone Microphone"),
        device("built-in", "MacBook Pro Microphone"),
      ]),
      getUserMedia: vi.fn(),
    };

    await expect(
      discoverVoiceMicrophones({ mediaDevices }),
    ).resolves.toMatchObject({ selectedDeviceId: "built-in" });
    expect(mediaDevices.getUserMedia).not.toHaveBeenCalled();
  });

  it("honors a non-Continuity OS default even when a Continuity iPhone is also listed", async () => {
    const mediaDevices = {
      enumerateDevices: vi.fn(async () => [
        device("default", "Default - AirPods Pro", "airpods-group"),
        device("built-in", "MacBook Pro Microphone", "built-in-group"),
        device("airpods", "AirPods Pro", "airpods-group"),
        device("iphone", "Alex's iPhone Microphone", "iphone-group"),
      ]),
      getUserMedia: vi.fn(),
    };

    await expect(
      discoverVoiceMicrophones({ mediaDevices }),
    ).resolves.toMatchObject({ selectedDeviceId: "airpods" });
    expect(mediaDevices.getUserMedia).not.toHaveBeenCalled();

    const open = vi.fn().mockResolvedValueOnce("opened-default");
    await expect(
      openBoundMicrophone(undefined, open, mediaDevices),
    ).resolves.toBe("opened-default");
    expect(open).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("overrides a Continuity OS default with a local microphone in openBoundMicrophone", async () => {
    const open = vi.fn().mockResolvedValueOnce("opened-local");
    await expect(
      openBoundMicrophone(undefined, open, {
        enumerateDevices: vi.fn(async () => [
          device(
            "default",
            "Default - Alex's iPhone Microphone",
            "iphone-group",
          ),
          device("iphone", "Alex's iPhone Microphone", "iphone-group"),
          device("built-in", "MacBook Pro Microphone", "built-in-group"),
        ]),
      }),
    ).resolves.toBe("opened-local");
    expect(open).toHaveBeenCalledExactlyOnceWith({ exact: "built-in" });
  });

  it("prefers a local microphone even when macOS grants a Continuity iPhone first", async () => {
    const stop = vi.fn();
    const mediaDevices = {
      enumerateDevices: vi.fn(async () => [
        device("iphone", "Alex\u7684iPhone\u9ea6\u514b\u98ce"),
        device("built-in", "MacBook Pro Microphone"),
      ]),
      getUserMedia: vi.fn(
        async () =>
          ({
            getAudioTracks: () => [
              { getSettings: () => ({ deviceId: "iphone" }) },
            ],
            getTracks: () => [{ stop }],
          }) as unknown as MediaStream,
      ),
    };

    await expect(
      requestVoiceMicrophones({ mediaDevices }),
    ).resolves.toMatchObject({ selectedDeviceId: "built-in" });
    expect(
      isContinuityMicrophone({ label: "Alex\u7684iPhone\u9ea6\u514b\u98ce" }),
    ).toBe(true);
    expect(isContinuityMicrophone({ label: "MacBook Pro Microphone" })).toBe(
      false,
    );
    expect(stop).toHaveBeenCalledOnce();
  });

  it("falls back to a local microphone in openBoundMicrophone when the bound device disappears", async () => {
    const open = vi
      .fn()
      .mockRejectedValueOnce(new DOMException("Missing", "NotFoundError"))
      .mockResolvedValueOnce("opened-local");

    await expect(
      openBoundMicrophone("iphone", open, {
        enumerateDevices: vi.fn(async () => [
          device("iphone-other", "Alex's iPhone Microphone"),
          device("built-in", "MacBook Pro Microphone"),
        ]),
      }),
    ).resolves.toBe("opened-local");
    expect(open).toHaveBeenNthCalledWith(1, { exact: "iphone" });
    expect(open).toHaveBeenNthCalledWith(2, { exact: "built-in" });
  });

  it("drops legacy auto-selected Continuity bindings while keeping manual ones", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      },
    });
    try {
      const key = deviceStorageKey("tenant-1");
      store.set(
        key,
        JSON.stringify({
          deviceId: "iphone",
          groupId: "g-iphone",
          label: "Alex's iPhone Microphone",
        }),
      );
      expect(readDeviceBinding("tenant-1")).toBeUndefined();
      expect(store.has(key)).toBe(false);

      store.set(
        key,
        JSON.stringify({
          deviceId: "iphone",
          groupId: "g-iphone",
          label: "Alex's iPhone Microphone",
          manual: true,
        }),
      );
      expect(readDeviceBinding("tenant-1")).toMatchObject({
        deviceId: "iphone",
        manual: true,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("retries a transient getUserMedia abort and then opens the microphone", async () => {
    const getUserMedia = vi
      .fn()
      .mockRejectedValueOnce(
        new DOMException("signal is aborted without reason", "AbortError"),
      )
      .mockResolvedValueOnce({
        getAudioTracks: () => [],
        getTracks: () => [{ stop: vi.fn() }],
      });

    await expect(
      requestVoiceMicrophones({
        mediaDevices: {
          enumerateDevices: vi.fn(async () => [
            device("built-in", "MacBook Microphone"),
          ]),
          getUserMedia,
        },
        timeoutMs: 1_000,
      }),
    ).resolves.toMatchObject({ selectedDeviceId: "built-in" });
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it("does not show the browser abort string for microphone interruptions", () => {
    expect(
      describeVoiceMediaError(
        new DOMException("signal is aborted without reason", "AbortError"),
      ),
    ).toBe("Microphone connection was interrupted");
  });

  it("recovers a binding when the browser rotates its device ID", () => {
    const devices = [device("rotated", "Wireless microphone", "wireless")].map(
      (item) => ({
        deviceId: item.deviceId,
        groupId: item.groupId,
        label: item.label,
      }),
    );
    expect(
      matchBoundVoiceMicrophone(devices, {
        deviceId: "old-id",
        groupId: "wireless",
        label: "Wireless microphone",
      }),
    ).toEqual(devices[0]);
  });

  it("migrates a previously saved default alias to its physical input", () => {
    const physical = {
      deviceId: "built-in",
      groupId: "built-in-group",
      label: "MacBook Air Microphone (Built-in)",
    };

    expect(
      matchBoundVoiceMicrophone([physical], {
        deviceId: "default",
        groupId: "built-in-group",
        label: "Default - MacBook Air Microphone (Built-in)",
      }),
    ).toEqual(physical);
  });

  it("omits the mutable system default alias and deduplicates physical devices", async () => {
    const mediaDevices = {
      enumerateDevices: vi.fn(async () => [
        device(
          "default",
          "Default - MacBook Air Microphone (Built-in)",
          "built-in-group",
        ),
        device(
          "built-in",
          "MacBook Air Microphone (Built-in)",
          "built-in-group",
        ),
        device("wireless", "Wireless microphone", "wireless-group"),
        device("wireless-copy", "Wireless microphone", "wireless-group"),
      ]),
    };

    await expect(listVoiceMicrophones(mediaDevices)).resolves.toEqual([
      {
        deviceId: "built-in",
        groupId: "built-in-group",
        label: "MacBook Air Microphone (Built-in)",
      },
      {
        deviceId: "wireless",
        groupId: "wireless-group",
        label: "Wireless microphone",
      },
    ]);
  });
});

function device(
  deviceId: string,
  label: string,
  groupId = `${deviceId}-group`,
) {
  return {
    deviceId,
    groupId,
    kind: "audioinput",
    label,
  } as MediaDeviceInfo;
}

describe("VoiceMicrophoneError", () => {
  afterEach(() => resetLanguageForTest());

  it("is told apart by its code and worded in the language on screen", async () => {
    const unbound = new VoiceMicrophoneError("no-binding");
    const timedOut = new VoiceMicrophoneError("timeout");
    expect(unbound.code).toBe("no-binding");
    expect(describeVoiceMediaError(unbound)).toBe(
      "Connect a microphone before enabling voice",
    );

    await setLanguage("zh-CN");

    expect(describeVoiceMediaError(unbound)).toBe(
      zhCN.recording.connectMicrophone,
    );
    expect(describeVoiceMediaError(timedOut)).toBe(
      zhCN.recording.microphoneTimedOut,
    );
  });
});

describe("a refused microphone", () => {
  const refused = new DOMException("Permission denied", "NotAllowedError");

  afterEach(() => {
    vi.unstubAllGlobals();
    resetLanguageForTest();
  });

  it("says the browser refused it in a browser", () => {
    expect(describeVoiceMediaError(refused)).toBe(
      "Microphone permission was denied",
    );
  });

  it("points the Mac desktop app to System Settings", async () => {
    vi.stubGlobal("window", { lingerDesktop: { platform: "darwin" } });
    expect(describeVoiceMediaError(refused)).toBe(
      "Linger can't use the microphone. Allow Linger in System Settings › Privacy & Security › Microphone, then try again.",
    );

    await setLanguage("zh-CN");

    expect(describeVoiceMediaError(refused)).toBe(
      zhCN.recording.microphoneBlockedOnMac,
    );
  });

  it("keeps the browser wording in the desktop app off macOS", () => {
    vi.stubGlobal("window", { lingerDesktop: { platform: "win32" } });
    expect(describeVoiceMediaError(refused)).toBe(
      "Microphone permission was denied",
    );
  });
});
