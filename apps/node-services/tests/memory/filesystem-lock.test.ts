import { once } from "node:events";
import { execFile, spawn } from "node:child_process";
import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import lockfile from "proper-lockfile";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canonicalRealDirectory,
  UnsafeDirectoryError,
  withDirectoryLock,
} from "../../src/memory/filesystem-lock.js";

import { symlinkDirectory } from "./symlink-directory.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    roots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

async function withPlatform<T>(
  platform: NodeJS.Platform,
  run: () => Promise<T>,
): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", {
    value: platform,
    configurable: true,
  });
  try {
    return await run();
  } finally {
    if (descriptor) {
      Object.defineProperty(process, "platform", descriptor);
    }
  }
}

function fakeDirectoryStat(dev = 1n, ino = 1n): BigIntStats {
  return {
    isDirectory: () => true,
    isSymbolicLink: () => false,
    dev,
    ino,
  } as BigIntStats;
}
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wiki-process-lock-"));
  roots.push(root);
  return root;
}

describe("Wiki filesystem writer lock", () => {
  it("serializes local callers and releases the lock after failure", async () => {
    const root = await fixture();
    const order: number[] = [];
    const first = withDirectoryLock(root, async () => {
      order.push(1);
      await new Promise((resolve) => setTimeout(resolve, 30));
      order.push(2);
      throw new Error("failed writer");
    });
    const second = withDirectoryLock(root, async () => {
      order.push(3);
    });
    await expect(first).rejects.toThrow("failed writer");
    await second;
    expect(order).toEqual([1, 2, 3]);
    await expect(fs.stat(`${root}.lock`)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("serializes independent CLI processes over the same directory", async () => {
    const root = await fixture();
    await fs.writeFile(path.join(root, "counter"), "0");
    const moduleUrl = new URL(
      "../../src/memory/filesystem-lock.ts",
      import.meta.url,
    ).href;
    const code = `import { withDirectoryLock } from ${JSON.stringify(moduleUrl)};
      import fs from 'node:fs/promises';
      await withDirectoryLock(${JSON.stringify(root)}, async () => {
        const file = ${JSON.stringify(path.join(root, "counter"))};
        const value = Number(await fs.readFile(file, 'utf8'));
        await new Promise(resolve => setTimeout(resolve, 200));
        await fs.writeFile(file, String(value + 1));
      });`;
    await Promise.all(
      [0, 1].map(() =>
        promisify(execFile)(process.execPath, [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          code,
        ]),
      ),
    );
    expect(await fs.readFile(path.join(root, "counter"), "utf8")).toBe("2");
    await expect(fs.stat(`${root}.lock`)).rejects.toMatchObject({
      code: "ENOENT",
    });
  }, 15_000);

  it("recovers an expired lock left by a killed CLI process", async () => {
    const root = await fixture();
    const moduleUrl = new URL(
      "../../src/memory/filesystem-lock.ts",
      import.meta.url,
    ).href;
    const code = `import { withDirectoryLock } from ${JSON.stringify(moduleUrl)};
      await withDirectoryLock(${JSON.stringify(root)}, async () => {
        process.stdout.write('locked');
        await new Promise(() => setInterval(() => {}, 1000));
      });`;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", code],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      await once(child.stdout, "data");
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      const stale = new Date(Date.now() - 121_000);
      await fs.utimes(`${root}.lock`, stale, stale);
      await expect(
        withDirectoryLock(root, async () => "recovered"),
      ).resolves.toBe("recovered");
    } finally {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
    }
  }, 15_000);

  it("allows a write root beneath a symlinked ancestor", async (ctx) => {
    const root = await fixture();
    const realParent = path.join(root, "real");
    const linkedParent = path.join(root, "linked");
    const target = path.join(linkedParent, "workspace");
    await fs.mkdir(realParent);
    if (!(await symlinkDirectory(realParent, linkedParent, ctx))) return;

    await expect(withDirectoryLock(target, async () => "locked")).resolves.toBe(
      "locked",
    );
  });

  it("allows a macOS /var path alias without treating it as a link", async () => {
    const root = await fixture();
    const aliasedParent = path.join(root, "var", "tmp");
    const canonicalParent = path.join(root, "private", "var", "tmp");
    const aliasedTarget = path.join(aliasedParent, "workspace");
    const canonicalTarget = path.join(canonicalParent, "workspace");
    await fs.mkdir(aliasedTarget, { recursive: true });
    await fs.mkdir(canonicalTarget, { recursive: true });
    const lstat = fs.lstat.bind(fs);
    const realpath = fs.realpath.bind(fs);
    const canonicalStat = await lstat(canonicalTarget, { bigint: true });
    vi.spyOn(fs, "lstat").mockImplementation(async (candidate, options) => {
      if (path.resolve(String(candidate)) === aliasedTarget) {
        return options && typeof options === "object" && options.bigint
          ? canonicalStat
          : lstat(canonicalTarget, options);
      }
      return lstat(candidate, options);
    });
    vi.spyOn(fs, "realpath").mockImplementation(async (candidate) => {
      const resolved = path.resolve(String(candidate));
      if (resolved === aliasedParent) return canonicalParent;
      if (resolved === aliasedTarget) return canonicalTarget;
      return realpath(candidate);
    });

    await expect(
      withDirectoryLock(aliasedTarget, async () => "locked"),
    ).resolves.toBe("locked");
  });

  it("allows a Windows 8.3 alias for the same inode", async () => {
    const root = await fixture();
    const parent = path.join(root, "workspaces");
    const shortTarget = path.join(parent, "WORKSP~1");
    const longTarget = path.join(parent, "workspace");
    await fs.mkdir(shortTarget, { recursive: true });
    await fs.mkdir(longTarget, { recursive: true });
    const lstat = fs.lstat.bind(fs);
    const realpath = fs.realpath.bind(fs);
    const longStat = await lstat(longTarget, { bigint: true });
    vi.spyOn(fs, "lstat").mockImplementation(async (candidate, options) => {
      if (path.resolve(String(candidate)) === shortTarget) {
        return options && typeof options === "object" && options.bigint
          ? longStat
          : lstat(longTarget, options);
      }
      return lstat(candidate, options);
    });
    vi.spyOn(fs, "realpath").mockImplementation(async (candidate) => {
      if (path.resolve(String(candidate)) === shortTarget)
        return realpath(longTarget);
      return realpath(candidate);
    });

    await withPlatform("win32", async () => {
      await expect(
        withDirectoryLock(shortTarget, async () => "locked"),
      ).resolves.toBe("locked");
    });
  });

  it("rejects a trailing-slash symlink in canonicalRealDirectory", async (ctx) => {
    const root = await fixture();
    const real = path.join(root, "real");
    const linked = path.join(root, "linked");
    await fs.mkdir(real);
    if (!(await symlinkDirectory(real, linked, ctx))) return;

    await expect(
      canonicalRealDirectory(`${linked}${path.sep}`, "Unsafe write directory"),
    ).rejects.toThrow("Unsafe write directory");
  });

  it("rejects a sibling-directory symlink and sibling reparse point under the same parent", async (ctx) => {
    const root = await fixture();
    const realSibling = path.join(root, "sibling-real");
    const linkedSibling = path.join(root, "sibling-link");
    await fs.mkdir(realSibling);
    if (!(await symlinkDirectory(realSibling, linkedSibling, ctx))) return;

    await expect(
      canonicalRealDirectory(linkedSibling, "Unsafe write directory"),
    ).rejects.toThrow("Unsafe write directory");

    // Simulate a Windows reparse point under the same parent whose lstat hides
    // isSymbolicLink and whose readlink fails with EINVAL, including an 8.3 name.
    const canonicalRoot = await fs.realpath(root);
    const canonicalSibling = path.join(canonicalRoot, "sibling-real");
    for (const aliasName of ["reparse-sibling", "SIBLIN~1"]) {
      vi.restoreAllMocks();
      const alias = path.join(root, aliasName);
      vi.spyOn(fs, "lstat").mockImplementation(async (candidate) => {
        const resolved = path.resolve(String(candidate));
        if (resolved === alias) return fakeDirectoryStat(1n, 100n);
        if (resolved === canonicalSibling) return fakeDirectoryStat(1n, 200n);
        throw new Error(`unexpected lstat: ${resolved}`);
      });
      vi.spyOn(fs, "readlink").mockRejectedValue(
        Object.assign(new Error("not a link"), { code: "EINVAL" }),
      );
      vi.spyOn(fs, "realpath").mockImplementation(async (candidate) => {
        const resolved = path.resolve(String(candidate));
        if (resolved === root) return canonicalRoot;
        if (resolved === alias) return canonicalSibling;
        throw new Error(`unexpected realpath: ${resolved}`);
      });

      await withPlatform("win32", async () => {
        await expect(
          canonicalRealDirectory(alias, "Unsafe write directory"),
        ).rejects.toThrow("Unsafe write directory");
      });
    }
  });

  it("rejects a reparse point that reports itself as a real directory", async () => {
    const root = await fixture();
    const target = path.join(root, "workspace");
    vi.spyOn(fs, "lstat").mockResolvedValue(fakeDirectoryStat());
    vi.spyOn(fs, "readlink").mockResolvedValue("reparse-target");
    await expect(
      canonicalRealDirectory(target, "Unsafe write directory"),
    ).rejects.toThrow("Unsafe write directory");
  });

  it("rejects a canonical target outside its canonical parent", async () => {
    const root = await fixture();
    const target = path.join(root, "workspace");
    const canonicalParent = path.join(root, "canonical-parent");
    const escapedTarget = path.join(root, "escaped", "workspace");
    vi.spyOn(fs, "lstat").mockResolvedValue(fakeDirectoryStat());
    vi.spyOn(fs, "readlink").mockRejectedValue(
      Object.assign(new Error("not a link"), { code: "EINVAL" }),
    );
    vi.spyOn(fs, "realpath").mockImplementation(async (candidate) => {
      const resolved = path.resolve(String(candidate));
      if (resolved === path.dirname(target)) return canonicalParent;
      if (resolved === target) return escapedTarget;
      throw new Error(`unexpected realpath: ${resolved}`);
    });
    await expect(
      canonicalRealDirectory(target, "Unsafe write directory"),
    ).rejects.toThrow("Unsafe write directory");
  });

  it("serializes Windows case-variant paths in the in-memory lock queue", async () => {
    const root = await fixture();
    const upper = path.join(root, "Workspace");
    const lower = path.join(root, "workspace");
    const mkdirSpy = vi.spyOn(fs, "mkdir");
    const lockSpy = vi.spyOn(lockfile, "lock");
    const order: number[] = [];
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let allowFirstFinish!: () => void;
    const firstHold = new Promise<void>((resolve) => {
      allowFirstFinish = resolve;
    });

    await withPlatform("win32", async () => {
      const first = withDirectoryLock(upper, async () => {
        order.push(1);
        releaseFirst();
        await firstHold;
        order.push(2);
      });
      let second: Promise<void> | undefined;
      try {
        await firstEntered;
        second = withDirectoryLock(lower, async () => {
          order.push(3);
        });
        // Flush microtasks; a separate queue key calls fs.mkdir immediately before any disk I/O.
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(mkdirSpy).toHaveBeenCalledTimes(1);
        expect(lockSpy).toHaveBeenCalledTimes(1);
      } finally {
        allowFirstFinish();
        await Promise.allSettled([first, ...(second ? [second] : [])]);
      }
      await Promise.all([first, second]);
    });

    expect(order).toEqual([1, 2, 3]);
    expect(mkdirSpy).toHaveBeenCalledTimes(2);
    expect(lockSpy).toHaveBeenCalledTimes(2);
  });

  it("rejects empty candidate paths instead of resolving process.cwd() and accepts trailing slashes on knownCanonicalParent", async () => {
    const root = await fixture();
    const child = path.join(root, "workspace");
    await fs.mkdir(child);
    const canonicalRoot = await fs.realpath(root);
    const canonicalChild = await fs.realpath(child);

    for (const empty of ["", "   "]) {
      await expect(
        canonicalRealDirectory(empty, "Unsafe write directory"),
      ).rejects.toThrow(UnsafeDirectoryError);
      await expect(
        withDirectoryLock(empty, async () => "locked"),
      ).rejects.toThrow(UnsafeDirectoryError);
    }

    await expect(
      canonicalRealDirectory(
        child,
        "Unsafe write directory",
        `${canonicalRoot}${path.sep}`,
      ),
    ).resolves.toBe(canonicalChild);
  });

  it("rejects Windows 8.3 short-name mismatches when dev/ino identity is zero or asymmetric", async () => {
    const root = await fixture();
    const canonicalRoot = await fs.realpath(root);
    const alias = path.join(root, "SIBLIN~1");
    const canonicalSibling = path.join(canonicalRoot, "sibling-real");

    // Zero identity on both stats must not bypass basename comparison via allowShortName.
    vi.spyOn(fs, "lstat").mockResolvedValue(fakeDirectoryStat(0n, 0n));
    vi.spyOn(fs, "readlink").mockRejectedValue(
      Object.assign(new Error("not a link"), { code: "EINVAL" }),
    );
    vi.spyOn(fs, "realpath").mockImplementation(async (candidate) => {
      const resolved = path.resolve(String(candidate));
      if (resolved === root) return canonicalRoot;
      if (resolved === alias) return canonicalSibling;
      throw new Error(`unexpected realpath: ${resolved}`);
    });
    await withPlatform("win32", async () => {
      await expect(
        canonicalRealDirectory(alias, "Unsafe write directory"),
      ).rejects.toThrow("Unsafe write directory");
    });

    // Asymmetric identity (non-zero on one stat, zero on the other) must fail closed even for matching names.
    vi.restoreAllMocks();
    const sameName = path.join(root, "workspace");
    const canonicalSameName = path.join(canonicalRoot, "workspace");
    for (const [firstId, secondId] of [
      [fakeDirectoryStat(1n, 10n), fakeDirectoryStat(0n, 0n)],
      [fakeDirectoryStat(0n, 0n), fakeDirectoryStat(1n, 10n)],
    ] as const) {
      vi.restoreAllMocks();
      let lstatCalls = 0;
      vi.spyOn(fs, "lstat").mockImplementation(async (candidate) => {
        const resolved = path.resolve(String(candidate));
        if (resolved !== sameName && resolved !== canonicalSameName) {
          throw new Error(`unexpected lstat: ${resolved}`);
        }
        lstatCalls += 1;
        return lstatCalls === 1 ? firstId : secondId;
      });
      vi.spyOn(fs, "readlink").mockRejectedValue(
        Object.assign(new Error("not a link"), { code: "EINVAL" }),
      );
      vi.spyOn(fs, "realpath").mockImplementation(async (candidate) => {
        const resolved = path.resolve(String(candidate));
        if (resolved === root) return canonicalRoot;
        if (resolved === sameName) return canonicalSameName;
        throw new Error(`unexpected realpath: ${resolved}`);
      });
      await expect(
        canonicalRealDirectory(sameName, "Unsafe write directory"),
      ).rejects.toThrow("Unsafe write directory");
      expect(lstatCalls).toBe(2);
    }
  });

  it("allows macOS case-variant leaf paths only when dev/ino identity matches", async () => {
    const root = await fixture();
    const canonicalRoot = await fs.realpath(root);
    const upper = path.join(root, "Workspace");
    const canonicalLower = path.join(canonicalRoot, "workspace");

    vi.spyOn(fs, "lstat").mockImplementation(async (candidate) => {
      const resolved = path.resolve(String(candidate));
      if (resolved === upper || resolved === canonicalLower) {
        return fakeDirectoryStat(1n, 42n);
      }
      throw new Error(`unexpected lstat: ${resolved}`);
    });
    vi.spyOn(fs, "readlink").mockRejectedValue(
      Object.assign(new Error("not a link"), { code: "EINVAL" }),
    );
    vi.spyOn(fs, "realpath").mockImplementation(async (candidate) => {
      const resolved = path.resolve(String(candidate));
      if (resolved === root) return canonicalRoot;
      if (resolved === upper) return canonicalLower;
      throw new Error(`unexpected realpath: ${resolved}`);
    });

    await withPlatform("darwin", async () => {
      await expect(
        canonicalRealDirectory(upper, "Unsafe write directory"),
      ).resolves.toBe(canonicalLower);
    });

    // Distinct inodes on a case-sensitive volume must still be rejected.
    vi.restoreAllMocks();
    vi.spyOn(fs, "lstat").mockImplementation(async (candidate) => {
      const resolved = path.resolve(String(candidate));
      if (resolved === upper) return fakeDirectoryStat(1n, 42n);
      if (resolved === canonicalLower) return fakeDirectoryStat(1n, 43n);
      throw new Error(`unexpected lstat: ${resolved}`);
    });
    vi.spyOn(fs, "readlink").mockRejectedValue(
      Object.assign(new Error("not a link"), { code: "EINVAL" }),
    );
    vi.spyOn(fs, "realpath").mockImplementation(async (candidate) => {
      const resolved = path.resolve(String(candidate));
      if (resolved === root) return canonicalRoot;
      if (resolved === upper) return canonicalLower;
      throw new Error(`unexpected realpath: ${resolved}`);
    });

    await withPlatform("darwin", async () => {
      await expect(
        canonicalRealDirectory(upper, "Unsafe write directory"),
      ).rejects.toThrow("Unsafe write directory");
    });
  });

  it("tolerates Windows non-NTFS readlink UNKNOWN and ENOTSUP errors and still enforces realpath checks", async () => {
    const root = await fixture();
    const target = path.join(root, "workspace");
    await fs.mkdir(target);
    const canonicalTarget = await fs.realpath(target);

    for (const code of ["UNKNOWN", "ENOTSUP"] as const) {
      vi.restoreAllMocks();
      vi.spyOn(fs, "readlink").mockRejectedValue(
        Object.assign(new Error("unsupported"), { code }),
      );
      await withPlatform("win32", async () => {
        await expect(
          canonicalRealDirectory(target, "Unsafe write directory"),
        ).resolves.toBe(canonicalTarget);
      });
    }
  });

  it("rejects a symlink write root", async (ctx) => {
    const root = await fixture();
    const linked = path.join(root, "link");
    if (!(await symlinkDirectory(root, linked, ctx))) return;
    await expect(
      withDirectoryLock(linked, async () => undefined),
    ).rejects.toThrow("symbolic link");
  });
});
