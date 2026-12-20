import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  SKYDIVE_COMPANION_BUNDLE_ID,
  SKYDIVE_PACKAGED_EXECUTABLE_REL_PATH,
  SKYDIVE_TCC_OWNERSHIP_MATRIX,
} from "./protocol/index.js";

const srcDir = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(srcDir, "..");
const repoRoot = path.resolve(pkgDir, "../..");

function listFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFiles(abs));
    } else if (entry.isFile()) {
      results.push(abs);
    }
  }
  return results.sort();
}

describe("@open-skydive/core workspace sync & invariants", () => {
  it("contains zero process.env reads inside packages/open-skydive/src", () => {
    const files = listFiles(srcDir).filter(
      (file) => !file.endsWith(".test.ts"),
    );
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      expect(content, `Unexpected process env read in ${file}`).not.toMatch(
        /\bprocess\.env\b/,
      );
    }
  });

  it("declares @open-skydive/core subpath exports and check scripts", () => {
    const pkg = JSON.parse(
      readFileSync(path.join(pkgDir, "package.json"), "utf8"),
    ) as {
      readonly name: string;
      readonly exports: Record<string, Record<string, string>>;
      readonly scripts: Record<string, string>;
    };
    expect(pkg.name).toBe("@open-skydive/core");
    expect(pkg.exports["."]?.types).toBe("./src/index.ts");
    expect(pkg.exports["./protocol"]?.types).toBe("./src/protocol/index.ts");
    expect(pkg.scripts.typecheck).toBeTruthy();
    expect(pkg.scripts.lint).toBeTruthy();
    expect(pkg.scripts.test).toBeTruthy();
  });

  it("stages flat macOS Swift companion sources, TCC Info.plist keys, and single canonical bundle path [D1-06, D4-05]", () => {
    const swiftDir = path.join(repoRoot, "apps/desktop/packaging/mac/skydive");
    expect(existsSync(path.join(swiftDir, "main.swift"))).toBe(true);
    expect(existsSync(path.join(swiftDir, "SkydiveCoordinator.swift"))).toBe(
      true,
    );
    const plist = readFileSync(path.join(swiftDir, "Info.plist"), "utf8");
    expect(plist).toContain(`<string>${SKYDIVE_COMPANION_BUNDLE_ID}</string>`);
    expect(plist).toContain("<string>14.0</string>");
    expect(plist).toContain("<key>LSUIElement</key>");
    for (const entry of Object.values(SKYDIVE_TCC_OWNERSHIP_MATRIX)) {
      for (const usageKey of entry.companionInfoPlistUsageKeys) {
        expect(plist).toContain(`<key>${usageKey}</key>`);
      }
    }

    const packagePy = readFileSync(
      path.join(repoRoot, "apps/desktop/packaging/mac/package.py"),
      "utf8",
    );
    expect(SKYDIVE_PACKAGED_EXECUTABLE_REL_PATH).toBe(
      "Contents/Resources/skydive/LingerSkydive.app/Contents/MacOS/linger-skydive",
    );
    expect(packagePy).toContain(
      'SKYDIVE_APP_EXEC = f"Contents/Resources/skydive/{SKYDIVE_APP}/Contents/MacOS/{SKYDIVE_EXECUTABLE}"',
    );
    expect(packagePy).not.toContain("Contents/Helpers/LingerSkydive.app");
  });

  it("verifies self-contained SHA-256 sync-manifest.json parity without drift", () => {
    const manifestPath = path.join(pkgDir, "sync-manifest.json");
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      readonly schemaVersion: number;
      readonly upstreamRepo: string;
      readonly upstreamCommit: string;
      readonly companionExecutableRelPath: string;
      readonly fileCount: number;
      readonly files: Record<string, { sha256: string; bytes: number }>;
    };
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.upstreamRepo).toBe("simplexai-labs/linger-skydive");
    expect(manifest.upstreamCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(manifest.companionExecutableRelPath).toBe(
      SKYDIVE_PACKAGED_EXECUTABLE_REL_PATH,
    );
    expect(manifest.fileCount).toBeGreaterThanOrEqual(70);

    const output = execFileSync(
      process.execPath,
      [path.join(repoRoot, "scripts/sync-open-skydive.mjs"), "--check"],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          OPEN_SKYDIVE_DIR: path.join(
            os.tmpdir(),
            "nonexistent-linger-skydive",
          ),
        },
      },
    );
    expect(output).toContain("open-skydive sync parity OK");
    expect(output).toContain("mode=manifest-only");
  });

  it("enforces dirty-mirror, unmanifested-mirror, symlink/traversal, wrong-remote, corrupted-manifest, and dirty-upstream guards", async () => {
    const syncModulePath = path.join(repoRoot, "scripts/sync-open-skydive.mjs");
    const syncMod = (await import(syncModulePath)) as {
      verifyLocalMirrorManifest: (targetRoot: string) => {
        ok: boolean;
        drift: string[];
      };
      syncOpenSkydive: (opts: {
        sourceDir: string;
        targetRoot: string;
        check?: boolean;
        force?: boolean;
        allowDirtySource?: boolean;
        requireUpstreamOnCheck?: boolean;
      }) => Promise<{ totalFiles: number; written: number; drift: string[] }>;
    };

    const tempRoot = mkdtempSync(path.join(os.tmpdir(), "skydive-sync-test-"));
    const fakeUpstream = path.join(tempRoot, "upstream");
    const fakeTarget = path.join(tempRoot, "target");
    const outsideFile = path.join(tempRoot, "outside.txt");
    writeFileSync(outsideFile, "do-not-clobber\n");

    try {
      mkdirSync(path.join(fakeUpstream, "packages/core/src"), {
        recursive: true,
      });
      mkdirSync(path.join(fakeUpstream, "native/macos/Sources/SkydiveKit"), {
        recursive: true,
      });
      mkdirSync(path.join(fakeUpstream, "native/macos/Sources/SkydiveApp"), {
        recursive: true,
      });
      writeFileSync(
        path.join(fakeUpstream, "packages/core/src/index.ts"),
        'export const VERSION = "1.1";\n',
      );
      writeFileSync(
        path.join(
          fakeUpstream,
          "native/macos/Sources/SkydiveKit/WireProtocol.swift",
        ),
        "public enum Wire {}\n",
      );
      writeFileSync(
        path.join(fakeUpstream, "native/macos/Sources/SkydiveApp/main.swift"),
        "print(1)\n",
      );

      execFileSync("git", ["init"], { cwd: fakeUpstream, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: fakeUpstream,
        stdio: "ignore",
      });
      execFileSync("git", ["config", "user.name", "Test"], {
        cwd: fakeUpstream,
        stdio: "ignore",
      });
      execFileSync(
        "git",
        [
          "remote",
          "add",
          "origin",
          "https://github.com/simplexai-labs/open-skydive.git",
        ],
        { cwd: fakeUpstream, stdio: "ignore" },
      );
      execFileSync("git", ["add", "-A"], {
        cwd: fakeUpstream,
        stdio: "ignore",
      });
      execFileSync("git", ["commit", "-m", "initial"], {
        cwd: fakeUpstream,
        stdio: "ignore",
      });

      // 1. Legacy `open-skydive` remote is rejected fail-closed [P1-5]
      await expect(
        syncMod.syncOpenSkydive({
          sourceDir: fakeUpstream,
          targetRoot: fakeTarget,
        }),
      ).rejects.toMatchObject({ code: "UPSTREAM_REPO_MISMATCH" });

      execFileSync(
        "git",
        [
          "remote",
          "set-url",
          "origin",
          "https://github.com/simplexai-labs/linger-skydive.git",
        ],
        { cwd: fakeUpstream, stdio: "ignore" },
      );

      // 2. Pre-existing unmanifested mirror file is protected from overwrite [P1-8]
      mkdirSync(path.join(fakeTarget, "packages/open-skydive/src"), {
        recursive: true,
      });
      writeFileSync(
        path.join(fakeTarget, "packages/open-skydive/src/legacy.ts"),
        "export const LEGACY = 1;\n",
      );
      await expect(
        syncMod.syncOpenSkydive({
          sourceDir: fakeUpstream,
          targetRoot: fakeTarget,
        }),
      ).rejects.toMatchObject({ code: "LOCAL_MIRROR_DIRTY" });
      rmSync(fakeTarget, { recursive: true, force: true });

      // 3. Clean initial sync into empty target succeeds
      const first = await syncMod.syncOpenSkydive({
        sourceDir: fakeUpstream,
        targetRoot: fakeTarget,
      });
      expect(first.written).toBeGreaterThan(0);

      // 4. Corrupted manifest (`files: null` or `fileEntry: null`) returns structured drift without crashing [P2-13]
      const manifestFile = path.join(
        fakeTarget,
        "packages/open-skydive/sync-manifest.json",
      );
      const origManifest = readFileSync(manifestFile, "utf8");
      writeFileSync(
        manifestFile,
        JSON.stringify({ schemaVersion: 1, files: null }),
      );
      expect(syncMod.verifyLocalMirrorManifest(fakeTarget)).toMatchObject({
        ok: false,
        drift: ["invalid_manifest_schema"],
      });

      // 5. Traversal path in manifest is rejected cleanly [P1-7]
      writeFileSync(
        manifestFile,
        JSON.stringify({
          schemaVersion: 1,
          upstreamRepo: "simplexai-labs/linger-skydive",
          upstreamCommit: "a".repeat(40),
          companionExecutableRelPath: SKYDIVE_PACKAGED_EXECUTABLE_REL_PATH,
          fileCount: 1,
          files: {
            "../outside.txt": {
              bytes: 15,
              sha256: "a".repeat(64),
              source: "evil",
            },
          },
        }),
      );
      expect(syncMod.verifyLocalMirrorManifest(fakeTarget).drift).toContain(
        "invalid_or_symlink_path:../outside.txt",
      );
      writeFileSync(manifestFile, origManifest);

      // 6. Symlink inside mirror target OR on sync-manifest.json itself is rejected even with `--force` [P1-7]
      const mirroredIndex = path.join(
        fakeTarget,
        "packages/open-skydive/src/index.ts",
      );
      rmSync(mirroredIndex);
      symlinkSync(outsideFile, mirroredIndex);
      await expect(
        syncMod.syncOpenSkydive({
          sourceDir: fakeUpstream,
          targetRoot: fakeTarget,
          force: true,
        }),
      ).rejects.toMatchObject({ code: "SYMLINK_TARGET_FORBIDDEN" });
      expect(readFileSync(outsideFile, "utf8")).toBe("do-not-clobber\n");
      rmSync(mirroredIndex, { force: true });

      rmSync(manifestFile);
      symlinkSync(outsideFile, manifestFile);
      await expect(
        syncMod.syncOpenSkydive({
          sourceDir: fakeUpstream,
          targetRoot: fakeTarget,
          force: true,
        }),
      ).rejects.toMatchObject({ code: "SYMLINK_TARGET_FORBIDDEN" });
      expect(readFileSync(outsideFile, "utf8")).toBe("do-not-clobber\n");
      rmSync(manifestFile, { force: true });
      writeFileSync(manifestFile, origManifest);

      // 7. Dirty local mirror file is rejected by default, recovered with --force
      writeFileSync(
        mirroredIndex,
        'export const VERSION = "locally-tampered";\n',
      );
      await expect(
        syncMod.syncOpenSkydive({
          sourceDir: fakeUpstream,
          targetRoot: fakeTarget,
        }),
      ).rejects.toMatchObject({ code: "LOCAL_MIRROR_DIRTY" });
      await syncMod.syncOpenSkydive({
        sourceDir: fakeUpstream,
        targetRoot: fakeTarget,
        force: true,
      });

      // 8. Uncommitted upstream edit is rejected on BOTH sync and `--check --source` [P1-6]
      writeFileSync(
        path.join(fakeUpstream, "packages/core/src/index.ts"),
        'export const VERSION = "uncommitted";\n',
      );
      await expect(
        syncMod.syncOpenSkydive({
          sourceDir: fakeUpstream,
          targetRoot: fakeTarget,
        }),
      ).rejects.toMatchObject({ code: "UPSTREAM_WORKTREE_DIRTY" });
      await expect(
        syncMod.syncOpenSkydive({
          sourceDir: fakeUpstream,
          targetRoot: fakeTarget,
          check: true,
          requireUpstreamOnCheck: true,
        }),
      ).rejects.toMatchObject({ code: "UPSTREAM_WORKTREE_DIRTY" });
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
