import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ConfigStore,
  IMessageHandlesError,
  normalizeIMessageHandle,
  normalizeIMessageHandles,
  openConfig,
  skydiveCodexBinaryPath,
  skydiveCodexRuntime,
} from "./config.js";
import { tempDirectory } from "./test-support.js";

vi.mock("node:fs", { spy: true });

const roots: string[] = [];

function createTempDir(prefix = "linger-config-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

const SAVED = {
  serverUrl: "http://127.0.0.1:3000",
  computerId: "computer-1",
  workspaceGrants: [],
};

const configFile = (text?: string): string => {
  const file = path.join(tempDirectory(), "config.json");
  if (text !== undefined) fs.writeFileSync(file, text);
  return file;
};

const log = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  for (const dir of roots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("skydiveCodexBinaryPath", () => {
  it("keeps absolute Codex profiles paired with their selected installation", () => {
    const env = { LINGER_CODEX_PATH: process.execPath, CODEX_HOME: "/user" };
    function select(runtimeEnvironment: Record<string, string>) {
      const runtime = skydiveCodexRuntime(
        { runtimeEnvironment },
        env,
        "darwin",
      );
      expect(JSON.stringify(runtime)).toBe(
        JSON.stringify({ binaryPath: process.execPath }),
      );
      return {
        binaryPath: runtime.binaryPath,
        codexHome: runtime.codexEnv?.().CODEX_HOME,
      };
    }
    expect(
      select({ LINGER_CODEX_PATH: process.execPath, CODEX_HOME: "/managed" }),
    ).toEqual({ binaryPath: process.execPath, codexHome: "/managed" });
    expect(select({ CODEX_HOME: "/profile-only" }).codexHome).toBe(
      "/profile-only",
    );
    expect(select({ CODEX_HOME: "relative" }).codexHome).toBe("/user");
    expect(
      select({
        LINGER_CODEX_PATH: path.join(tempDirectory(), "missing"),
        CODEX_HOME: "/managed",
      }),
    ).toEqual({ binaryPath: process.execPath, codexHome: "/user" });
  });

  it("prefers the installed runtime, overrides and PATH before Mac app bundles", () => {
    const chatGPT =
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";
    const codex = "/Applications/Codex.app/Contents/Resources/codex";
    const executables = new Set([
      "/installed/codex",
      "/custom/codex",
      "/bin/codex",
      chatGPT,
      codex,
    ]);
    const stat = fs.statSync(process.execPath);
    vi.mocked(fs.accessSync).mockImplementation((file, mode) => {
      if (mode !== fs.constants.X_OK || !executables.has(String(file))) {
        throw new Error("Not executable");
      }
    });
    vi.mocked(fs.statSync).mockReturnValue(stat);
    const resolve = () =>
      skydiveCodexBinaryPath(
        { runtimeEnvironment: { LINGER_CODEX_PATH: "/installed/codex" } },
        { LINGER_CODEX_PATH: "/custom/codex", PATH: "./local:/bin" },
        "darwin",
      );
    try {
      for (const candidate of [...executables]) {
        expect(resolve()).toBe(candidate);
        executables.delete(candidate);
      }
      expect(resolve()).toBeUndefined();
    } finally {
      vi.mocked(fs.statSync).mockReset();
      vi.mocked(fs.accessSync).mockReset();
    }
  });
});

describe("ConfigStore", () => {
  it("initializes defaults cleanly when the config file does not exist", () => {
    const file = path.join(createTempDir(), "missing", "config.json");
    const store = new ConfigStore(file);

    expect(store.unreadable()).toBeUndefined();
    expect(store.get()).toEqual({
      workspaceGrants: [],
      preventSleep: false,
      permissionsAsked: [],
      updateChannel: "stable",
      imessage: { enabled: false, handles: [], automationAsked: false },
    });
    expect(fs.existsSync(file)).toBe(false);

    const withDefaults = new ConfigStore(file, {
      serverUrl: "http://127.0.0.1:3000",
      preventSleep: true,
    });
    expect(withDefaults.unreadable()).toBeUndefined();
    expect(withDefaults.get()).toMatchObject({
      serverUrl: "http://127.0.0.1:3000",
      preventSleep: true,
      workspaceGrants: [],
      permissionsAsked: [],
    });
    expect(fs.existsSync(file)).toBe(false);
  });

  it("reads a file saved with a UTF-8 byte order mark", () => {
    const config = new ConfigStore(
      configFile(`\uFEFF${JSON.stringify(SAVED, null, 2)}\r\n`),
    );
    expect(config.unreadable()).toBeUndefined();
    expect(config.get()).toMatchObject(SAVED);
  });

  it.each([
    ["truncated JSON", '{"serverUrl":"http://127.0.0.1:3000'],
    ["empty file", ""],
    ["NUL-corrupted bytes", "\u0000\u0000"],
  ])(
    "falls back to defaults on %s without throwing or modifying the file on disk",
    (_label, damaged) => {
      const file = path.join(createTempDir(), "config.json");
      fs.writeFileSync(file, damaged, { mode: 0o600 });

      const store = new ConfigStore(file, {
        serverUrl: "http://127.0.0.1:3000",
      });

      expect(store.unreadable()).toEqual({ file, reason: expect.any(String) });
      expect(store.get()).toEqual({
        serverUrl: "http://127.0.0.1:3000",
        workspaceGrants: [],
        preventSleep: false,
        permissionsAsked: [],
        updateChannel: "stable",
        imessage: { enabled: false, handles: [], automationAsked: false },
      });
      expect(fs.readFileSync(file, "utf8")).toBe(damaged);
    },
  );

  it.each([
    ["not JSON", "{ computerId: "],
    ["not an object", "[]"],
    ["null", "null"],
    ["the wrong shape", JSON.stringify({ ...SAVED, workspaceGrants: "x" })],
  ])("reports a file that is %s and never writes over it", (_, text) => {
    const file = configFile(text);
    const config = new ConfigStore(file);
    expect(config.unreadable()).toEqual({ file, reason: expect.any(String) });
    expect(config.unreadable()!.reason).not.toBe("");
    expect(config.get().computerId).toBeUndefined();
    config.update({
      language: "en",
      window: { x: 0, y: 0, width: 9, height: 9 },
    });
    expect(fs.readFileSync(file, "utf8")).toBe(text);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["config.json"]);
  });

  it("names the field of the wrong shape", () => {
    const config = new ConfigStore(
      configFile(JSON.stringify({ ...SAVED, workspaceGrants: "x" })),
    );
    expect(config.unreadable()?.reason).toMatch(/^workspaceGrants: /);
  });

  it("reports a file it may not read", () => {
    // A folder in its place fails the read the way a denied file does on
    // every platform (EISDIR rather than EACCES).
    const file = configFile();
    fs.mkdirSync(file);
    const config = new ConfigStore(file);
    expect(config.unreadable()?.file).toBe(file);
    config.update({ language: "en" });
    expect(fs.readdirSync(path.dirname(file))).toEqual(["config.json"]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports a file without read permission",
    () => {
      const file = configFile(JSON.stringify(SAVED));
      fs.chmodSync(file, 0o000);
      const config = new ConfigStore(file);
      expect(config.unreadable()?.reason).toMatch(/EACCES/);
      fs.chmodSync(file, 0o600);
      expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(SAVED);
    },
  );

  it("writes updates when the file was read", () => {
    const file = configFile(JSON.stringify(SAVED));
    new ConfigStore(file).update({ language: "en" });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({
      ...SAVED,
      language: "en",
    });
  });

  it("drops invalid optional fields individually while preserving valid sibling fields", () => {
    const file = path.join(createTempDir(), "config.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        serverUrl: "http://127.0.0.1:3000",
        computerId: "computer-1",
        preventSleep: true,
        language: "zz",
        preferredRuntime: "unknown",
        updateFeedUrl: "not-a-url",
        diagnosticsUploadUrl: "http://evil.example",
      }),
      { mode: 0o600 },
    );

    const config = new ConfigStore(file).get();

    expect(config.serverUrl).toBe("http://127.0.0.1:3000");
    expect(config.computerId).toBe("computer-1");
    expect(config.preventSleep).toBe(true);
    expect(config.language).toBeUndefined();
    expect(config.preferredRuntime).toBeUndefined();
    expect(config.updateFeedUrl).toBeUndefined();
    expect(config.diagnosticsUploadUrl).toBeUndefined();
  });

  it("persists and reloads under non-ASCII paths with spaces using private permissions and no leftover temp files", () => {
    const dir = createTempDir("linger-config-caf\u00e9 \u30c6\u30b9\u30c8-");
    const nestedDir = path.join(dir, "profile caf\u00e9 \u30c6\u30b9\u30c8");
    const file = path.join(nestedDir, "config.json");

    const store = new ConfigStore(file);
    const updated = store.update({
      serverUrl: "http://127.0.0.1:3000",
      computerId: "computer-non-ascii",
      preventSleep: true,
    });

    expect(new ConfigStore(file).get()).toEqual(updated);
    expect(fs.readdirSync(nestedDir)).toEqual(["config.json"]);
    if (process.platform !== "win32") {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(nestedDir).mode & 0o777).toBe(0o700);
    }
  });

  it("keeps the previously saved config.json byte-identical on disk when a staged write fails before rename", () => {
    const dir = createTempDir();
    const file = path.join(dir, "config.json");

    const store = new ConfigStore(file);
    store.update({
      serverUrl: "http://127.0.0.1:3000",
      computerId: "computer-original",
      preventSleep: true,
    });
    const originalBytes = fs.readFileSync(file);

    const writeError = Object.assign(new Error("ENOSPC: disk full"), {
      code: "ENOSPC",
    });
    const writeSpy = vi.spyOn(fs, "writeFileSync");
    const renameSpy = vi.spyOn(fs, "renameSync");
    writeSpy.mockClear();
    renameSpy.mockClear();
    writeSpy.mockImplementationOnce((target) => {
      expect(String(target)).toMatch(/\.tmp$/);
      throw writeError;
    });

    expect(() =>
      store.update({
        serverUrl: "http://127.0.0.1:4000",
        computerId: "computer-updated",
      }),
    ).toThrow(writeError);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(renameSpy).not.toHaveBeenCalled();
    expect(fs.readFileSync(file).equals(originalBytes)).toBe(true);
    expect(new ConfigStore(file).get()).toMatchObject({
      serverUrl: "http://127.0.0.1:3000",
      computerId: "computer-original",
      preventSleep: true,
    });

    const renameError = Object.assign(new Error("EACCES: rename refused"), {
      code: "EACCES",
    });
    renameSpy.mockImplementationOnce(() => {
      throw renameError;
    });

    expect(() =>
      store.update({
        serverUrl: "http://127.0.0.1:5000",
        computerId: "computer-rename-failed",
      }),
    ).toThrow(renameError);
    expect(fs.readFileSync(file).equals(originalBytes)).toBe(true);
    expect(new ConfigStore(file).get()).toMatchObject({
      serverUrl: "http://127.0.0.1:3000",
      computerId: "computer-original",
      preventSleep: true,
    });
  });
});

describe("openConfig", () => {
  it("opens a readable file without asking", async () => {
    const ask = vi.fn();
    const logger = log();
    const config = await openConfig(
      configFile(`\uFEFF${JSON.stringify(SAVED)}`),
      {},
      logger,
      ask,
    );
    expect(config?.get().computerId).toBe("computer-1");
    expect(ask).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("logs an unreadable file and quits when the person quits", async () => {
    const text = "{ broken";
    const file = configFile(text);
    const logger = log();
    const ask = vi.fn().mockResolvedValue(false);
    expect(await openConfig(file, {}, logger, ask)).toBeUndefined();
    expect(ask).toHaveBeenCalledWith({ file, reason: expect.any(String) });
    expect(logger.error).toHaveBeenCalledWith("desktop.config_unreadable", {
      file,
      error: expect.any(String),
    });
    expect(fs.readFileSync(file, "utf8")).toBe(text);
  });

  it("reads the file again on Try Again", async () => {
    const file = configFile("{ broken");
    const ask = vi.fn().mockImplementation(async () => {
      fs.writeFileSync(file, JSON.stringify(SAVED));
      return true;
    });
    const config = await openConfig(file, {}, log(), ask);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(config?.unreadable()).toBeUndefined();
    expect(config?.get().computerId).toBe("computer-1");
  });

  it("starts fresh once the person removed the file", async () => {
    const file = configFile("{ broken");
    const config = await openConfig(
      file,
      {},
      log(),
      vi.fn().mockImplementation(async () => {
        fs.rmSync(file);
        return true;
      }),
    );
    expect(config?.unreadable()).toBeUndefined();
    expect(config?.get().computerId).toBeUndefined();
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe("ConfigStore iMessage settings", () => {
  it("reads a config file from before iMessage", () => {
    const file = path.join(tempDirectory(), "config.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        serverUrl: "http://localhost:3000",
        computerId: "c1",
        permissionsAsked: ["automation"],
      }),
    );
    const config = new ConfigStore(file).get();
    expect(config.computerId).toBe("c1");
    expect(config.imessage).toEqual({
      enabled: false,
      handles: [],
      automationAsked: false,
    });
  });

  it("resets only a damaged iMessage block", () => {
    const file = path.join(tempDirectory(), "config.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        computerId: "c1",
        imessage: { enabled: true, handles: [42] },
      }),
    );
    const config = new ConfigStore(file).get();
    expect(config.computerId).toBe("c1");
    expect(config.imessage.enabled).toBe(false);
  });

  it("resets only a damaged skydive block without losing enrollment", () => {
    const file = path.join(tempDirectory(), "config.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        serverUrl: "http://localhost:3000",
        computerId: "c1",
        skydive: { mode: "invalid-mode", displayFrameRate: 999 },
      }),
    );
    const store = new ConfigStore(file);
    expect(store.unreadable()).toBeUndefined();
    expect(store.get().computerId).toBe("c1");
    expect(store.get().skydive).toBeUndefined();
  });
});

describe("normalizeIMessageHandle", () => {
  it("normalizes phone numbers and emails", () => {
    expect(normalizeIMessageHandle("+86 138-0013-8000")).toBe("+8613800138000");
    expect(normalizeIMessageHandle(" +1 (415) 555.0100 ")).toBe("+14155550100");
    expect(normalizeIMessageHandle(" Me@iCloud.COM ")).toBe("me@icloud.com");
  });

  it("rejects what is neither", () => {
    expect(normalizeIMessageHandle("12345")).toBeUndefined();
    expect(normalizeIMessageHandle("+12345")).toBeUndefined();
    expect(normalizeIMessageHandle("+1234567890123456")).toBeUndefined();
    expect(normalizeIMessageHandle("me@")).toBeUndefined();
    expect(normalizeIMessageHandle("")).toBeUndefined();
  });
});

describe("normalizeIMessageHandles", () => {
  it("deduplicates after normalizing", () => {
    expect(
      normalizeIMessageHandles(["+1 415 555 0100", "+14155550100", "A@b.co"]),
    ).toEqual(["+14155550100", "a@b.co"]);
  });

  it("rejects an invalid handle with a typed error", () => {
    expect(() => normalizeIMessageHandles(["a@b.co", "12345"])).toThrow(
      expect.objectContaining({ code: "invalid_handle" }),
    );
  });

  it("rejects more than ten handles", () => {
    const handles = Array.from({ length: 11 }, (_, i) => `+1415555010${i}`);
    let error: unknown;
    try {
      normalizeIMessageHandles(handles);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(IMessageHandlesError);
    expect((error as IMessageHandlesError).code).toBe("too_many_handles");
  });
});
