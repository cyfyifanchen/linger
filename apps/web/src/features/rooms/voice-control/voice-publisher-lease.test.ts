import { afterEach, describe, expect, it, vi } from "vitest";
import { tryAcquireVoicePublisherLease } from "./voice-publisher-lease";

afterEach(() => vi.unstubAllGlobals());

describe("voice publisher ownership", () => {
  it("keeps duplicate shutdown callers waiting for the same host acknowledgement", async () => {
    vi.stubGlobal("navigator", {});
    let finish!: () => void;
    const skydive = {
      tryAcquireMicrophone: vi.fn(async () => "owner"),
      releaseMicrophone: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      ),
    };
    vi.stubGlobal("window", { lingerDesktop: { platform: "darwin", skydive } });
    const release = await tryAcquireVoicePublisherLease("tenant");
    const first = release!();
    const closed = vi.fn();
    const again = Promise.resolve(release!()).then(closed);
    await Promise.resolve();
    expect(closed).not.toHaveBeenCalled();
    finish();
    await Promise.all([first, again]);
    expect(skydive.releaseMicrophone).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledOnce();
  });

  it("uses the host even without Web Locks and releases its own id once", async () => {
    const skydive = {
      tryAcquireMicrophone: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce("owner"),
      releaseMicrophone: vi.fn(async () => undefined),
    };
    vi.stubGlobal("window", { lingerDesktop: { platform: "darwin", skydive } });
    vi.stubGlobal("navigator", {});
    expect(await tryAcquireVoicePublisherLease("tenant")).toBeUndefined();
    const release = await tryAcquireVoicePublisherLease("tenant");
    expect(release).toBeTypeOf("function");
    await release!();
    await release!();
    await vi.waitFor(() =>
      expect(skydive.releaseMicrophone).toHaveBeenCalledOnce(),
    );
    expect(skydive.releaseMicrophone).toHaveBeenCalledWith("owner");
  });

  it("does not contact the host when another tab is publishing", async () => {
    const skydive = {
      tryAcquireMicrophone: vi.fn(),
      releaseMicrophone: vi.fn(),
    };
    vi.stubGlobal("window", { lingerDesktop: { platform: "darwin", skydive } });
    vi.stubGlobal("navigator", {
      locks: {
        request: async (
          _name: string,
          _options: unknown,
          claim: LockGrantedCallback<Promise<void>>,
        ) => claim(null),
      },
    });
    expect(await tryAcquireVoicePublisherLease("tenant")).toBeUndefined();
    expect(skydive.tryAcquireMicrophone).not.toHaveBeenCalled();
  });

  it("returns the Web Lock if the host is busy or fails", async () => {
    const skydive = {
      tryAcquireMicrophone: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce("owner"),
      releaseMicrophone: vi.fn(async () => undefined),
    };
    let held = false;
    vi.stubGlobal("window", { lingerDesktop: { platform: "darwin", skydive } });
    vi.stubGlobal("navigator", {
      locks: {
        request: async (
          name: string,
          _options: unknown,
          claim: LockGrantedCallback<Promise<void>>,
        ) => {
          expect(held).toBe(false);
          held = true;
          try {
            await claim({ name, mode: "exclusive" });
          } finally {
            held = false;
          }
        },
      },
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await tryAcquireVoicePublisherLease("tenant")).toBeUndefined();
      await vi.waitFor(() => expect(held).toBe(false));
    }
    const release = await tryAcquireVoicePublisherLease("tenant");
    expect(held).toBe(true);
    await release!();
    await vi.waitFor(() => expect(held).toBe(false));
    expect(skydive.releaseMicrophone).toHaveBeenCalledWith("owner");
  });

  it("keeps old desktops usable but rejects an incomplete microphone bridge", async () => {
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("window", {
      lingerDesktop: { platform: "darwin", skydive: {} },
    });
    const release = await tryAcquireVoicePublisherLease("tenant");
    expect(release).toBeTypeOf("function");
    await release!();
    const tryAcquireMicrophone = vi.fn(async () => "owner");
    vi.stubGlobal("window", {
      lingerDesktop: { platform: "darwin", skydive: { tryAcquireMicrophone } },
    });
    expect(await tryAcquireVoicePublisherLease("tenant")).toBeUndefined();
    expect(tryAcquireMicrophone).not.toHaveBeenCalled();
  });

  it("lets a second tab acquire only after the current publisher releases", async () => {
    let held = false;
    vi.stubGlobal("navigator", {
      locks: {
        request: async (
          name: string,
          options: { ifAvailable?: boolean; steal?: boolean },
          callback: (lock: { name: string } | null) => Promise<void>,
        ) => {
          expect(options.steal).not.toBe(true);
          if (held) return callback(null);
          held = true;
          try {
            await callback({ name });
          } finally {
            held = false;
          }
        },
      },
    });
    const release = await tryAcquireVoicePublisherLease("tenant");
    expect(release).toBeTypeOf("function");
    expect(await tryAcquireVoicePublisherLease("tenant")).toBeUndefined();
    await release!();
    await vi.waitFor(() => expect(held).toBe(false));
    const next = await tryAcquireVoicePublisherLease("tenant");
    expect(next).toBeTypeOf("function");
    await next!();
  });
});
