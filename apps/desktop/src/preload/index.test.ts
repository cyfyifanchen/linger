import { afterEach, describe, expect, it, vi } from "vitest";

import { IPC, type LingerDesktopApi } from "../shared/api.js";

const exposed = vi.hoisted(() => new Map<string, unknown>());
const invoke = vi.hoisted(() =>
  vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>(),
);
const on = vi.hoisted(() => vi.fn());
const off = vi.hoisted(() => vi.fn());

vi.mock("electron", () => ({
  contextBridge: {
    exposeInMainWorld: (key: string, value: unknown) => {
      exposed.set(key, value);
    },
  },
  ipcRenderer: {
    invoke,
    on,
    off,
  },
}));

afterEach(() => {
  exposed.clear();
  invoke.mockReset();
  on.mockReset();
  off.mockReset();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("preload lingerDesktop bridge", () => {
  it("exposes localModelsStorage picker methods wired to their IPC channels without leaking ipcRenderer", async () => {
    vi.stubGlobal("__DESKTOP_VERSION__", "0.16.20");
    vi.stubGlobal("document", {
      documentElement: { setAttribute: vi.fn() },
      addEventListener: vi.fn(),
    });

    await import("./index.js");

    const api = exposed.get("lingerDesktop") as LingerDesktopApi | undefined;
    expect(api).toBeDefined();
    expect("ipcRenderer" in (api as object)).toBe(false);
    expect(typeof api?.localModelsStorage?.pickDirectory).toBe("function");
    expect(typeof api?.localModelsStorage?.pickModelFile).toBe("function");

    invoke.mockResolvedValueOnce({ ok: true, path: "/Users/alice/Models" });
    expect(await api?.localModelsStorage?.pickDirectory?.()).toEqual({
      ok: true,
      path: "/Users/alice/Models",
    });
    expect(invoke).toHaveBeenLastCalledWith(
      IPC.localModelsStoragePickDirectory,
    );

    invoke.mockResolvedValueOnce({
      ok: true,
      path: "/Users/alice/Models/qwen.gguf",
    });
    expect(await api?.localModelsStorage?.pickModelFile?.()).toEqual({
      ok: true,
      path: "/Users/alice/Models/qwen.gguf",
    });
    expect(invoke).toHaveBeenLastCalledWith(
      IPC.localModelsStoragePickModelFile,
    );

    invoke.mockResolvedValueOnce({ ok: true });
    expect(
      await api?.localModelsStorage?.revealPath(
        "/Users/alice/models/qwen.gguf",
      ),
    ).toEqual({ ok: true });
    expect(invoke).toHaveBeenLastCalledWith(
      IPC.localModelsStorageRevealPath,
      "/Users/alice/models/qwen.gguf",
    );
  });
});
