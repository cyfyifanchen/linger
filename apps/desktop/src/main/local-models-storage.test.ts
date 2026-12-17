import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LocalModelsStorage,
  isAbsolutePlatformPath,
  isPathWithinRoot,
  normalizePlatformPath,
  sanitizePickedPath,
  stripWindowsExtendedPrefix,
  type LocalModelsOpenDialog,
  type LocalModelsStorageFs,
} from "./local-models-storage.js";

const tempRoots: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "linger-model-storage-"));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempRoots
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("path helpers", () => {
  it("strips Windows extended-length prefixes including UNC", () => {
    expect(stripWindowsExtendedPrefix("\\\\?\\C:\\Users\\Alice\\models")).toBe(
      "C:\\Users\\Alice\\models",
    );
    expect(
      stripWindowsExtendedPrefix("\\\\?\\UNC\\fileserver\\share\\models"),
    ).toBe("\\\\fileserver\\share\\models");
    expect(stripWindowsExtendedPrefix("D:\\program\\Linger\\models")).toBe(
      "D:\\program\\Linger\\models",
    );
  });

  it("validates absolute paths per platform", () => {
    expect(isAbsolutePlatformPath("/Users/alice/models", "darwin")).toBe(true);
    expect(isAbsolutePlatformPath("relative/models", "darwin")).toBe(false);
    expect(isAbsolutePlatformPath("/Users/alice/\0bad", "linux")).toBe(false);
    expect(
      isAbsolutePlatformPath("D:\\program\\Linger\\runtime\\models", "win32"),
    ).toBe(true);
    expect(
      isAbsolutePlatformPath("\\\\?\\C:\\Users\\Alice\\models", "win32"),
    ).toBe(true);
    expect(isAbsolutePlatformPath("C:relative\\path", "win32")).toBe(false);
    expect(isAbsolutePlatformPath("\\drive-relative\\path", "win32")).toBe(
      false,
    );
  });

  it("enforces strict root containment across Windows and POSIX", () => {
    expect(
      isPathWithinRoot(
        "D:\\program\\Linger\\runtime\\localmodels\\models\\models",
        "d:\\program\\linger\\runtime\\localmodels\\models\\models\\qwen.gguf",
        "win32",
      ),
    ).toBe(true);
    expect(
      isPathWithinRoot(
        "\\\\?\\C:\\Users\\Alice\\.simplexai\\runtime\\localmodels\\models\\models",
        "C:\\Users\\Alice\\.simplexai\\runtime\\localmodels\\models\\models\\assets\\mmproj.gguf",
        "win32",
      ),
    ).toBe(true);
    // Cross-drive escape must be rejected.
    expect(
      isPathWithinRoot(
        "C:\\Users\\Alice\\.simplexai\\runtime\\localmodels\\models\\models",
        "D:\\Users\\Alice\\.simplexai\\runtime\\localmodels\\models\\models\\qwen.gguf",
        "win32",
      ),
    ).toBe(false);
    // Prefix-sibling directory and parent traversal must be rejected.
    expect(
      isPathWithinRoot(
        "C:\\Linger\\models\\models",
        "C:\\Linger\\models\\models-evil\\payload.exe",
        "win32",
      ),
    ).toBe(false);
    expect(
      isPathWithinRoot(
        "C:\\Linger\\models\\models",
        "C:\\Linger\\models\\engines\\llama-server.exe",
        "win32",
      ),
    ).toBe(false);
    // POSIX containment, including filenames starting with two dots inside root.
    expect(
      isPathWithinRoot(
        "/home/alice/models",
        "/home/alice/models/..a.gguf",
        "linux",
      ),
    ).toBe(true);
    expect(
      isPathWithinRoot(
        "/home/alice/models",
        "/home/alice/models/../engines",
        "linux",
      ),
    ).toBe(false);
    expect(
      isPathWithinRoot(
        "/home/alice/models",
        "/home/alice/models-other/a.gguf",
        "linux",
      ),
    ).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")(
  "LocalModelsStorage (real filesystem POSIX)",
  () => {
    it("opens <baseDir>/models on macOS and excludes sibling engines/deployments", async () => {
      const baseDir = await makeTempDir();
      const modelsRoot = path.join(baseDir, "models");
      const enginesDir = path.join(baseDir, "engines");
      const deployDir = path.join(baseDir, "deployments", "d1");
      await fs.mkdir(path.join(modelsRoot, "inkling-2-mini"), {
        recursive: true,
      });
      await fs.mkdir(enginesDir, { recursive: true });
      await fs.mkdir(deployDir, { recursive: true });
      const weightFile = path.join(modelsRoot, "qwen3.gguf");
      const bundleDir = path.join(modelsRoot, "inkling-2-mini");
      const apiKeyFile = path.join(deployDir, "api-key");
      const engineBin = path.join(enginesDir, "llama-server");
      await fs.writeFile(weightFile, "weights");
      await fs.writeFile(apiKeyFile, "secret");
      await fs.writeFile(engineBin, "binary");

      const openPath = vi.fn(async () => "");
      const showItemInFolder = vi.fn();
      const storage = new LocalModelsStorage({
        platform: "darwin",
        resolveBaseDir: () => baseDir,
        openPath,
        showItemInFolder,
      });

      const realModelsRoot = await fs.realpath(modelsRoot);
      const realWeight = await fs.realpath(weightFile);
      const realBundleDir = await fs.realpath(bundleDir);

      expect(await storage.openFolder()).toEqual({ ok: true });
      expect(openPath).toHaveBeenCalledExactlyOnceWith(realModelsRoot);
      expect(showItemInFolder).not.toHaveBeenCalled();

      // Revealing a file MUST call showItemInFolder and NEVER openPath.
      expect(await storage.revealPath(weightFile)).toEqual({ ok: true });
      expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(realWeight);
      expect(openPath).toHaveBeenCalledOnce();

      // A directory below modelsRoot (a macOS .app bundle would launch under
      // openPath) is revealed in its parent, never opened.
      expect(await storage.revealPath(bundleDir)).toEqual({ ok: true });
      expect(showItemInFolder).toHaveBeenLastCalledWith(realBundleDir);
      expect(openPath).toHaveBeenCalledOnce();

      // Revealing the root itself opens it.
      expect(await storage.revealPath(modelsRoot)).toEqual({ ok: true });
      expect(openPath).toHaveBeenLastCalledWith(realModelsRoot);

      // Sibling secrets and binaries under baseDir are strictly outside modelsRoot.
      expect(await storage.revealPath(apiKeyFile)).toEqual({
        ok: false,
        code: "OUTSIDE_ROOT",
      });
      expect(await storage.revealPath(engineBin)).toEqual({
        ok: false,
        code: "OUTSIDE_ROOT",
      });
      expect(
        await storage.revealPath(
          path.join(modelsRoot, "..", "deployments", "d1", "api-key"),
        ),
      ).toEqual({
        ok: false,
        code: "OUTSIDE_ROOT",
      });
    });

    it("allows symlinks pointing inside modelsRoot and rejects symlinks escaping it", async () => {
      const baseDir = await makeTempDir();
      const outsideDir = await makeTempDir();
      const modelsRoot = path.join(baseDir, "models");
      await fs.mkdir(modelsRoot, { recursive: true });
      const insideTarget = path.join(modelsRoot, "real.gguf");
      const outsideTarget = path.join(outsideDir, "evil.sh");
      await fs.writeFile(insideTarget, "ok");
      await fs.writeFile(outsideTarget, "#!/bin/sh\n");

      const insideLink = path.join(modelsRoot, "alias.gguf");
      const escapeLink = path.join(modelsRoot, "escape.gguf");
      const brokenLink = path.join(modelsRoot, "broken.gguf");
      await fs.symlink(insideTarget, insideLink);
      await fs.symlink(outsideTarget, escapeLink);
      await fs.symlink(
        path.join(modelsRoot, "does-not-exist.gguf"),
        brokenLink,
      );

      const openPath = vi.fn(async () => "");
      const showItemInFolder = vi.fn();
      const storage = new LocalModelsStorage({
        platform: "darwin",
        resolveBaseDir: () => baseDir,
        openPath,
        showItemInFolder,
      });

      const realInside = await fs.realpath(insideTarget);
      expect(await storage.revealPath(insideLink)).toEqual({ ok: true });
      expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(realInside);
      expect(openPath).not.toHaveBeenCalled();

      expect(await storage.revealPath(escapeLink)).toEqual({
        ok: false,
        code: "OUTSIDE_ROOT",
      });
      expect(await storage.revealPath(brokenLink)).toEqual({
        ok: false,
        code: "NOT_FOUND",
      });
    });

    it("handles macOS /var-style symlinked baseDir and target paths without false containment failures", async () => {
      const outer = await makeTempDir();
      const privateBase = path.join(outer, "private-var", "linger", "models");
      const privateModelsRoot = path.join(privateBase, "models");
      const privateDeployDir = path.join(privateBase, "deployments", "d1");
      await fs.mkdir(privateModelsRoot, { recursive: true });
      await fs.mkdir(privateDeployDir, { recursive: true });
      const weightFile = path.join(privateModelsRoot, "qwen3.gguf");
      const apiKeyFile = path.join(privateDeployDir, "api-key");
      await fs.writeFile(weightFile, "weights");
      await fs.writeFile(apiKeyFile, "secret");

      const varAlias = path.join(outer, "var-alias");
      await fs.symlink(path.join(outer, "private-var"), varAlias);
      const symlinkBase = path.join(varAlias, "linger", "models");
      const symlinkModelsRoot = path.join(symlinkBase, "models");
      const symlinkWeight = path.join(symlinkModelsRoot, "qwen3.gguf");
      const realModelsRoot = await fs.realpath(privateModelsRoot);
      const realWeight = await fs.realpath(weightFile);

      // Configured baseDir uses the /var symlink spelling; both symlink and resolved targets work.
      const openPath = vi.fn(async () => "");
      const showItemInFolder = vi.fn();
      const symlinkRooted = new LocalModelsStorage({
        platform: "darwin",
        resolveBaseDir: () => symlinkBase,
        openPath,
        showItemInFolder,
      });
      expect(await symlinkRooted.openFolder()).toEqual({ ok: true });
      expect(openPath).toHaveBeenCalledExactlyOnceWith(realModelsRoot);
      expect(await symlinkRooted.revealPath(symlinkWeight)).toEqual({
        ok: true,
      });
      expect(showItemInFolder).toHaveBeenLastCalledWith(realWeight);
      expect(await symlinkRooted.revealPath(weightFile)).toEqual({ ok: true });
      expect(showItemInFolder).toHaveBeenLastCalledWith(realWeight);
      expect(openPath).toHaveBeenCalledOnce();
      expect(
        await symlinkRooted.revealPath(
          path.join(symlinkModelsRoot, "..", "deployments", "d1", "api-key"),
        ),
      ).toEqual({ ok: false, code: "OUTSIDE_ROOT" });

      // Configured baseDir uses the resolved /private/var spelling while target preserves /var.
      const showResolved = vi.fn();
      const openResolved = vi.fn(async () => "");
      const resolvedRooted = new LocalModelsStorage({
        platform: "darwin",
        resolveBaseDir: () => privateBase,
        openPath: openResolved,
        showItemInFolder: showResolved,
      });
      expect(await resolvedRooted.revealPath(symlinkWeight)).toEqual({
        ok: true,
      });
      expect(showResolved).toHaveBeenCalledExactlyOnceWith(realWeight);
      expect(openResolved).not.toHaveBeenCalled();
    });

    it("returns NOT_FOUND before first download and NOT_AVAILABLE when unconfigured", async () => {
      const baseDir = await makeTempDir();
      const storage = new LocalModelsStorage({
        platform: "darwin",
        resolveBaseDir: () => baseDir,
        openPath: vi.fn(async () => ""),
        showItemInFolder: vi.fn(),
      });
      expect(await storage.openFolder()).toEqual({
        ok: false,
        code: "NOT_FOUND",
      });

      const unconfigured = new LocalModelsStorage({
        platform: "darwin",
        resolveBaseDir: () => undefined,
        openPath: vi.fn(async () => ""),
        showItemInFolder: vi.fn(),
      });
      expect(await unconfigured.openFolder()).toEqual({
        ok: false,
        code: "NOT_AVAILABLE",
      });
      expect(await unconfigured.revealPath("/tmp/model.gguf")).toEqual({
        ok: false,
        code: "NOT_AVAILABLE",
      });
    });
  },
);

describe("LocalModelsStorage (cross-platform validation)", () => {
  it("rejects invalid paths before touching the filesystem", async () => {
    const realpath = vi.fn();
    const storage = new LocalModelsStorage({
      platform: "darwin",
      resolveBaseDir: () =>
        "/Users/alice/.simplexai/runtime/localmodels/models",
      fs: { realpath, stat: vi.fn() },
      openPath: vi.fn(async () => ""),
      showItemInFolder: vi.fn(),
    });
    expect(await storage.revealPath("")).toEqual({
      ok: false,
      code: "INVALID_PATH",
    });
    expect(await storage.revealPath("relative.gguf")).toEqual({
      ok: false,
      code: "INVALID_PATH",
    });
    expect(await storage.revealPath("/Users/alice/\0evil")).toEqual({
      ok: false,
      code: "INVALID_PATH",
    });
    expect(realpath).not.toHaveBeenCalled();
  });
});

describe("LocalModelsStorage (Windows & Linux semantics)", () => {
  it("normalizes Windows paths, strips \\\\?\\ prefix, supports custom drives, and never calls openPath on files", async () => {
    const baseDir = "D:\\program\\Linger\\runtime\\localmodels\\models";
    const modelsRoot = `${baseDir}\\models`;
    const fileTarget = `${modelsRoot}\\Qwen3.8-27B.gguf`;
    const fakeFs: LocalModelsStorageFs = {
      realpath: vi.fn(async (p: string) => {
        const clean = normalizePlatformPath(p, "win32");
        if (clean.toLowerCase() === modelsRoot.toLowerCase()) {
          return `\\\\?\\${modelsRoot}`;
        }
        if (clean.toLowerCase() === fileTarget.toLowerCase()) {
          return `\\\\?\\${fileTarget}`;
        }
        if (clean.toLowerCase().startsWith("c:\\")) {
          return clean;
        }
        const err = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        throw err;
      }),
      stat: vi.fn(async (p: string) => ({
        isDirectory: () => p.endsWith("\\models"),
        isFile: () => p.endsWith(".gguf"),
      })),
    };
    const openPath = vi.fn(async () => "");
    const showItemInFolder = vi.fn();
    const storage = new LocalModelsStorage({
      platform: "win32",
      resolveBaseDir: () => baseDir,
      fs: fakeFs,
      openPath,
      showItemInFolder,
    });

    expect(await storage.openFolder()).toEqual({ ok: true });
    expect(openPath).toHaveBeenCalledExactlyOnceWith(modelsRoot);

    // Mixed forward slashes from older plans still reveal with clean backslashes and no \\?\.
    expect(
      await storage.revealPath(
        "D:\\program\\Linger\\runtime\\localmodels\\models/models/Qwen3.8-27B.gguf",
      ),
    ).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(fileTarget);
    expect(openPath).toHaveBeenCalledOnce();

    // Cross-drive path is strictly rejected.
    expect(await storage.revealPath("C:\\Windows\\System32\\cmd.exe")).toEqual({
      ok: false,
      code: "OUTSIDE_ROOT",
    });
  });

  it("handles Linux headless sessions and xdg-open failures cleanly", async () => {
    const baseDir = "/home/alice/.simplexai/runtime/localmodels/models";
    const modelsRoot = `${baseDir}/models`;
    const modelFile = `${modelsRoot}/qwen.gguf`;
    const fakeFs: LocalModelsStorageFs = {
      realpath: vi.fn(async (p: string) => p),
      stat: vi.fn(async (p: string) => ({
        isDirectory: () => p === modelsRoot,
        isFile: () => p === modelFile,
      })),
    };

    // Headless Linux (no DISPLAY / WAYLAND_DISPLAY) returns OPEN_FAILED instead of silently no-oping.
    const showHeadless = vi.fn();
    const xdgHeadless = vi.fn(async () => {});
    const headless = new LocalModelsStorage({
      platform: "linux",
      env: {},
      resolveBaseDir: () => baseDir,
      fs: fakeFs,
      openPath: vi.fn(async () => ""),
      openWithXdg: xdgHeadless,
      showItemInFolder: showHeadless,
    });
    expect(await headless.openFolder()).toMatchObject({
      ok: false,
      code: "OPEN_FAILED",
    });
    expect(await headless.revealPath(modelFile)).toMatchObject({
      ok: false,
      code: "OPEN_FAILED",
    });
    expect(xdgHeadless).not.toHaveBeenCalled();
    expect(showHeadless).not.toHaveBeenCalled();

    // Graphical Linux with failing xdg-open surfaces OPEN_FAILED.
    const failingXdg = new LocalModelsStorage({
      platform: "linux",
      env: { DISPLAY: ":0" },
      resolveBaseDir: () => baseDir,
      fs: fakeFs,
      openPath: vi.fn(async () => ""),
      openWithXdg: vi.fn(async () => {
        throw new Error("spawn xdg-open ENOENT");
      }),
      showItemInFolder: vi.fn(),
    });
    expect(await failingXdg.openFolder()).toEqual({
      ok: false,
      code: "OPEN_FAILED",
      message: "spawn xdg-open ENOENT",
    });

    // Graphical Linux with working Wayland session succeeds via openWithXdg / showItemInFolder.
    const showWayland = vi.fn();
    const openWayland = vi.fn(async () => {});
    const wayland = new LocalModelsStorage({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0" },
      resolveBaseDir: () => baseDir,
      fs: fakeFs,
      openPath: vi.fn(async () => ""),
      openWithXdg: openWayland,
      showItemInFolder: showWayland,
    });
    expect(await wayland.openFolder()).toEqual({ ok: true });
    expect(openWayland).toHaveBeenCalledExactlyOnceWith(modelsRoot);
    expect(await wayland.revealPath(modelFile)).toEqual({ ok: true });
    expect(showWayland).toHaveBeenCalledExactlyOnceWith(modelFile);
  });
});

describe("LocalModelsStorage native pickers", () => {
  it("picks directories and GGUF files on macOS with safe options, parent window, and preserved symlinks", async () => {
    const parentWindow = { id: "main-window" };
    const realpath = vi.fn();
    const showOpenDialog = vi.fn<LocalModelsOpenDialog<typeof parentWindow>>(
      async (options) => {
        if (options.properties.includes("openDirectory")) {
          return {
            canceled: false,
            filePaths: ["/Volumes/External SSD/AI Models/"],
          };
        }
        return {
          canceled: false,
          filePaths: [
            "/Users/alice/.cache/huggingface/hub/models--qwen/snapshots/abc/qwen-00001-of-00002.gguf",
          ],
        };
      },
    );
    const storage = new LocalModelsStorage({
      platform: "darwin",
      resolveBaseDir: () => undefined,
      fs: { realpath, stat: vi.fn() },
      openPath: vi.fn(async () => ""),
      showItemInFolder: vi.fn(),
      showOpenDialog,
    });

    expect(await storage.pickDirectory(parentWindow)).toEqual({
      ok: true,
      path: "/Volumes/External SSD/AI Models",
    });
    expect(showOpenDialog).toHaveBeenNthCalledWith(
      1,
      { properties: ["openDirectory", "dontAddToRecent"] },
      parentWindow,
    );
    // Explicitly ensure createDirectory, multiSelections, and noResolveAliases are not set for directories.
    const dirOptions = showOpenDialog.mock.calls[0]?.[0];
    expect(dirOptions?.properties).not.toContain("createDirectory");
    expect(dirOptions?.properties).not.toContain("multiSelections");
    expect(dirOptions?.properties).not.toContain("noResolveAliases");
    expect(dirOptions?.filters).toBeUndefined();

    expect(await storage.pickModelFile(parentWindow)).toEqual({
      ok: true,
      path: "/Users/alice/.cache/huggingface/hub/models--qwen/snapshots/abc/qwen-00001-of-00002.gguf",
    });
    expect(showOpenDialog).toHaveBeenNthCalledWith(
      2,
      {
        properties: ["openFile", "dontAddToRecent", "noResolveAliases"],
        filters: [{ name: "GGUF Models", extensions: ["gguf"] }],
      },
      parentWindow,
    );
    // Symlink paths must NOT be rewritten via realpath in Electron.
    expect(realpath).not.toHaveBeenCalled();

    // Undefined parent window falls back cleanly.
    expect(await storage.pickDirectory(undefined)).toEqual({
      ok: true,
      path: "/Volumes/External SSD/AI Models",
    });
    expect(showOpenDialog).toHaveBeenNthCalledWith(
      3,
      { properties: ["openDirectory", "dontAddToRecent"] },
      undefined,
    );
  });

  it("handles Windows drive paths, mixed slashes, and strips \\\\?\\ drive prefixes", async () => {
    const showOpenDialog = vi
      .fn<LocalModelsOpenDialog>()
      .mockResolvedValueOnce({
        canceled: false,
        filePaths: ["D:\\AI\\Models"],
      })
      .mockResolvedValueOnce({
        canceled: false,
        filePaths: ["\\\\?\\D:\\AI\\Models\\"],
      })
      .mockResolvedValueOnce({
        canceled: false,
        filePaths: ["\\\\?\\D:\\AI\\Models\\Qwen3-8B-Q4_K_M.gguf"],
      })
      .mockResolvedValueOnce({
        canceled: false,
        filePaths: ["E:/Local/Models/model.gguf"],
      });
    const storage = new LocalModelsStorage({
      platform: "win32",
      resolveBaseDir: () => undefined,
      openPath: vi.fn(async () => ""),
      showItemInFolder: vi.fn(),
      showOpenDialog,
    });

    expect(await storage.pickDirectory()).toEqual({
      ok: true,
      path: "D:\\AI\\Models",
    });
    expect(await storage.pickDirectory()).toEqual({
      ok: true,
      path: "D:\\AI\\Models",
    });
    expect(await storage.pickModelFile()).toEqual({
      ok: true,
      path: "D:\\AI\\Models\\Qwen3-8B-Q4_K_M.gguf",
    });
    expect(await storage.pickModelFile()).toEqual({
      ok: true,
      path: "E:\\Local\\Models\\model.gguf",
    });

    // Filesystem roots are preserved for directory picks.
    expect(sanitizePickedPath("/", "darwin", "directory")).toEqual({
      ok: true,
      path: "/",
    });
    expect(sanitizePickedPath("D:\\", "win32", "directory")).toEqual({
      ok: true,
      path: "D:\\",
    });
    expect(sanitizePickedPath("\\\\?\\D:\\", "win32", "directory")).toEqual({
      ok: true,
      path: "D:\\",
    });
  });

  it("returns CANCELLED when the user cancels or no path is returned", async () => {
    const showOpenDialog = vi
      .fn<LocalModelsOpenDialog>()
      .mockResolvedValueOnce({ canceled: true, filePaths: [] })
      .mockResolvedValueOnce({
        canceled: true,
        filePaths: ["/Users/alice/Models"],
      })
      .mockResolvedValueOnce({ canceled: false, filePaths: [] });
    const storage = new LocalModelsStorage({
      platform: "darwin",
      resolveBaseDir: () => undefined,
      openPath: vi.fn(async () => ""),
      showItemInFolder: vi.fn(),
      showOpenDialog,
    });

    expect(await storage.pickDirectory()).toEqual({
      ok: false,
      code: "CANCELLED",
    });
    expect(await storage.pickModelFile()).toEqual({
      ok: false,
      code: "CANCELLED",
    });
    expect(await storage.pickDirectory()).toEqual({
      ok: false,
      code: "CANCELLED",
    });
  });

  it("rejects UNC network shares, device paths, control chars, and invalid file paths", async () => {
    const networkAndDevicePaths = [
      "\\\\nas\\models",
      "//nas/models",
      "\\\\?\\UNC\\nas\\models",
      "\\\\?\\unc\\nas\\models\\qwen.gguf",
      "\\/nas\\models",
      "\\\\.\\PhysicalDrive0",
      "\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\models",
      "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\model.gguf",
    ];
    for (const platform of ["win32", "darwin", "linux"] as const) {
      for (const candidate of networkAndDevicePaths) {
        expect(sanitizePickedPath(candidate, platform, "directory")).toEqual({
          ok: false,
          code: "INVALID_PATH",
          message: "Network and device paths are not supported.",
        });
        expect(sanitizePickedPath(candidate, platform, "file")).toEqual({
          ok: false,
          code: "INVALID_PATH",
          message: "Network and device paths are not supported.",
        });
      }
    }

    // ASCII control characters and NUL bytes.
    for (const bad of [
      "/Users/alice/\0bad",
      "/Users/alice/line\nbreak",
      "/Users/alice/tab\tchar",
      "/Users/alice/cr\rchar",
      "/Users/alice/ctrl\x1fchar",
      "/Users/alice/del\x7fchar",
      "",
      "   ",
      `/${"a".repeat(4096)}`,
    ]) {
      expect(sanitizePickedPath(bad, "darwin", "directory")).toEqual({
        ok: false,
        code: "INVALID_PATH",
      });
      expect(sanitizePickedPath(bad, "darwin", "file")).toEqual({
        ok: false,
        code: "INVALID_PATH",
      });
    }

    // Relative, drive-relative, and non-file paths.
    expect(
      sanitizePickedPath("relative/models", "darwin", "directory"),
    ).toEqual({ ok: false, code: "INVALID_PATH" });
    expect(
      sanitizePickedPath("C:relative\\path", "win32", "directory"),
    ).toEqual({ ok: false, code: "INVALID_PATH" });
    expect(
      sanitizePickedPath("\\root-relative\\path", "win32", "directory"),
    ).toEqual({ ok: false, code: "INVALID_PATH" });
    expect(sanitizePickedPath("/", "darwin", "file")).toEqual({
      ok: false,
      code: "INVALID_PATH",
    });
    expect(
      sanitizePickedPath("/Users/alice/models/", "darwin", "file"),
    ).toEqual({ ok: false, code: "INVALID_PATH" });
    expect(sanitizePickedPath("D:\\", "win32", "file")).toEqual({
      ok: false,
      code: "INVALID_PATH",
    });
    expect(sanitizePickedPath("D:\\AI\\Models\\", "win32", "file")).toEqual({
      ok: false,
      code: "INVALID_PATH",
    });

    // Traversal ("..") segments and trailing "." file segments are rejected before normalization.
    expect(
      sanitizePickedPath("/Users/alice/models/..", "darwin", "file"),
    ).toEqual({ ok: false, code: "INVALID_PATH" });
    expect(
      sanitizePickedPath("/Users/alice/models/..", "darwin", "directory"),
    ).toEqual({ ok: false, code: "INVALID_PATH" });
    expect(
      sanitizePickedPath(
        "/Users/alice/models/../other/qwen.gguf",
        "darwin",
        "file",
      ),
    ).toEqual({ ok: false, code: "INVALID_PATH" });
    expect(
      sanitizePickedPath(
        "\\\\?\\C:\\models\\..\\Windows",
        "win32",
        "directory",
      ),
    ).toEqual({ ok: false, code: "INVALID_PATH" });
    expect(
      sanitizePickedPath(
        "\\\\?\\C:\\models\\..\\Windows\\evil.gguf",
        "win32",
        "file",
      ),
    ).toEqual({ ok: false, code: "INVALID_PATH" });
    expect(
      sanitizePickedPath("/Users/alice/models/.", "darwin", "file"),
    ).toEqual({ ok: false, code: "INVALID_PATH" });
    expect(
      sanitizePickedPath("/Users/alice/models/./", "darwin", "file"),
    ).toEqual({ ok: false, code: "INVALID_PATH" });
    expect(sanitizePickedPath("D:\\AI\\Models\\.", "win32", "file")).toEqual({
      ok: false,
      code: "INVALID_PATH",
    });
    // Filenames containing dots remain valid.
    expect(
      sanitizePickedPath("/Users/alice/models/..a.gguf", "darwin", "file"),
    ).toEqual({ ok: true, path: "/Users/alice/models/..a.gguf" });
    expect(
      sanitizePickedPath("/Users/alice/models/.hidden.gguf", "darwin", "file"),
    ).toEqual({ ok: true, path: "/Users/alice/models/.hidden.gguf" });

    // End-to-end through pickDirectory / pickModelFile.
    const showOpenDialog = vi
      .fn<LocalModelsOpenDialog>()
      .mockResolvedValueOnce({
        canceled: false,
        filePaths: ["\\\\?\\UNC\\nas\\models"],
      })
      .mockResolvedValueOnce({
        canceled: false,
        filePaths: ["\\\\.\\PhysicalDrive0"],
      })
      .mockResolvedValueOnce({
        canceled: false,
        filePaths: ["D:\\AI\\bad\x07.gguf"],
      });
    const storage = new LocalModelsStorage({
      platform: "win32",
      resolveBaseDir: () => undefined,
      openPath: vi.fn(async () => ""),
      showItemInFolder: vi.fn(),
      showOpenDialog,
    });
    expect(await storage.pickDirectory()).toEqual({
      ok: false,
      code: "INVALID_PATH",
      message: "Network and device paths are not supported.",
    });
    expect(await storage.pickModelFile()).toEqual({
      ok: false,
      code: "INVALID_PATH",
      message: "Network and device paths are not supported.",
    });
    expect(await storage.pickModelFile()).toEqual({
      ok: false,
      code: "INVALID_PATH",
    });
  });

  it("returns NOT_AVAILABLE on headless Linux or without a dialog host, and succeeds with DISPLAY or WAYLAND_DISPLAY", async () => {
    const showHeadless = vi.fn<LocalModelsOpenDialog>(async () => ({
      canceled: false,
      filePaths: ["/home/alice/models"],
    }));
    const headless = new LocalModelsStorage({
      platform: "linux",
      env: {},
      resolveBaseDir: () => undefined,
      openPath: vi.fn(async () => ""),
      showItemInFolder: vi.fn(),
      showOpenDialog: showHeadless,
    });
    expect(await headless.pickDirectory()).toEqual({
      ok: false,
      code: "NOT_AVAILABLE",
      message: "No graphical desktop session is available.",
    });
    expect(await headless.pickModelFile()).toEqual({
      ok: false,
      code: "NOT_AVAILABLE",
      message: "No graphical desktop session is available.",
    });
    expect(showHeadless).not.toHaveBeenCalled();

    const unconfigured = new LocalModelsStorage({
      platform: "darwin",
      resolveBaseDir: () => undefined,
      openPath: vi.fn(async () => ""),
      showItemInFolder: vi.fn(),
    });
    expect(await unconfigured.pickDirectory()).toEqual({
      ok: false,
      code: "NOT_AVAILABLE",
    });
    expect(await unconfigured.pickModelFile()).toEqual({
      ok: false,
      code: "NOT_AVAILABLE",
    });

    const x11 = new LocalModelsStorage({
      platform: "linux",
      env: { DISPLAY: ":0" },
      resolveBaseDir: () => undefined,
      openPath: vi.fn(async () => ""),
      showItemInFolder: vi.fn(),
      showOpenDialog: vi.fn(async () => ({
        canceled: false,
        filePaths: ["/home/alice/models"],
      })),
    });
    expect(await x11.pickDirectory()).toEqual({
      ok: true,
      path: "/home/alice/models",
    });

    const wayland = new LocalModelsStorage({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0" },
      resolveBaseDir: () => undefined,
      openPath: vi.fn(async () => ""),
      showItemInFolder: vi.fn(),
      showOpenDialog: vi.fn(async () => ({
        canceled: false,
        filePaths: ["/home/alice/models/qwen.gguf"],
      })),
    });
    expect(await wayland.pickModelFile()).toEqual({
      ok: true,
      path: "/home/alice/models/qwen.gguf",
    });
  });

  it("enforces a single-flight concurrency guard and releases it after completion or failure", async () => {
    let resolveFirst!: (value: {
      canceled: boolean;
      filePaths: string[];
    }) => void;
    const firstPromise = new Promise<{
      canceled: boolean;
      filePaths: string[];
    }>((resolve) => {
      resolveFirst = resolve;
    });
    const showOpenDialog = vi
      .fn<LocalModelsOpenDialog>()
      .mockReturnValueOnce(firstPromise)
      .mockRejectedValueOnce(new Error("dialog crashed"))
      .mockResolvedValueOnce({
        canceled: false,
        filePaths: ["/Users/alice/Models/qwen.gguf"],
      });
    const storage = new LocalModelsStorage({
      platform: "darwin",
      resolveBaseDir: () => undefined,
      openPath: vi.fn(async () => ""),
      showItemInFolder: vi.fn(),
      showOpenDialog,
    });

    const pendingDir = storage.pickDirectory();
    // Concurrent double-click and cross-picker calls return CANCELLED without opening a second dialog.
    expect(await storage.pickDirectory()).toEqual({
      ok: false,
      code: "CANCELLED",
    });
    expect(await storage.pickModelFile()).toEqual({
      ok: false,
      code: "CANCELLED",
    });
    expect(showOpenDialog).toHaveBeenCalledOnce();

    resolveFirst({ canceled: false, filePaths: ["/Users/alice/Models"] });
    expect(await pendingDir).toEqual({
      ok: true,
      path: "/Users/alice/Models",
    });

    // Dialog error surfaces as FAILED and releases the single-flight lock.
    expect(await storage.pickDirectory()).toEqual({
      ok: false,
      code: "FAILED",
      message: "dialog crashed",
    });

    // Next picker call succeeds cleanly after failure.
    expect(await storage.pickModelFile()).toEqual({
      ok: true,
      path: "/Users/alice/Models/qwen.gguf",
    });
    expect(showOpenDialog).toHaveBeenCalledTimes(3);
  });

  it("keeps revealPath strictly sandboxed to <baseDir>/models even after picking external paths", async () => {
    const baseDir =
      process.platform === "win32"
        ? "C:\\Users\\Alice\\.simplexai\\runtime\\localmodels"
        : await makeTempDir();
    const externalDir =
      process.platform === "win32"
        ? "D:\\External\\Models"
        : await makeTempDir();
    const externalFile =
      process.platform === "win32"
        ? `${externalDir}\\qwen.gguf`
        : path.join(externalDir, "qwen.gguf");

    let storage: LocalModelsStorage;
    if (process.platform === "win32") {
      const modelsRoot = `${baseDir}\\models`;
      storage = new LocalModelsStorage({
        platform: "win32",
        resolveBaseDir: () => baseDir,
        fs: {
          realpath: vi.fn(async (p: string) => p),
          stat: vi.fn(async (p: string) => ({
            isDirectory: () => p === modelsRoot || p === externalDir,
            isFile: () => p === externalFile,
          })),
        },
        openPath: vi.fn(async () => ""),
        showItemInFolder: vi.fn(),
        showOpenDialog: vi.fn(async () => ({
          canceled: false,
          filePaths: [externalFile],
        })),
      });
    } else {
      await fs.mkdir(path.join(baseDir, "models"), { recursive: true });
      await fs.writeFile(externalFile, "gguf");
      storage = new LocalModelsStorage({
        platform: "darwin",
        resolveBaseDir: () => baseDir,
        openPath: vi.fn(async () => ""),
        showItemInFolder: vi.fn(),
        showOpenDialog: vi.fn(async () => ({
          canceled: false,
          filePaths: [externalFile],
        })),
      });
    }

    const picked = await storage.pickModelFile();
    expect(picked).toEqual({ ok: true, path: externalFile });
    // revealPath MUST remain restricted to <baseDir>/models and return OUTSIDE_ROOT.
    expect(await storage.revealPath(externalFile)).toEqual({
      ok: false,
      code: "OUTSIDE_ROOT",
    });
    expect(await storage.revealPath(externalDir)).toEqual({
      ok: false,
      code: "OUTSIDE_ROOT",
    });
  });
});
