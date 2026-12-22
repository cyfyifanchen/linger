#!/usr/bin/env node
/**
 * Deterministically mirrors `@open-skydive/core` and flat macOS Swift companion
 * sources one-way from the authoritative upstream `linger-skydive` repository
 * into Linger, recording a SHA-256 manifest (`packages/open-skydive/sync-manifest.json`)
 * and rejecting dirty local mirror edits, symlinks/traversal, wrong upstream
 * remotes, or dirty upstream worktrees.
 *
 * Usage:
 *   node scripts/sync-open-skydive.mjs [--source <dir>] [--check] [--force] [--allow-dirty-source]
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const lingerRoot = fileURLToPath(new URL("..", import.meta.url));
export const PRESERVED_PACKAGE_SRC_FILES = new Set(["sync-parity.test.ts"]);
export const SYNC_MANIFEST_REL_PATH =
  "packages/open-skydive/sync-manifest.json";
export const UPSTREAM_REPO_SLUG = "simplexai-labs/linger-skydive";
export const SKYDIVE_PACKAGED_EXECUTABLE_REL_PATH =
  "Contents/Resources/skydive/LingerSkydive.app/Contents/MacOS/linger-skydive";

const ALLOWED_MIRROR_PREFIXES = [
  "packages/open-skydive/",
  "apps/desktop/packaging/mac/skydive/",
  "apps/desktop/resources/linger-skydive.icns",
];

export class SyncConflictError extends Error {
  code;
  details;

  constructor(code, message, details = []) {
    super(message);
    this.name = "SyncConflictError";
    this.code = code;
    this.details = details;
  }
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

/**
 * Validates that `rel` is a safe canonical POSIX relative path within an
 * allowed mirror subtree and rejects any `..`, backslashes, absolute paths,
 * or symlinked ancestors/targets inside `targetRoot` [P1-7].
 */
export function resolveSafeMirrorTarget(targetRoot, rel) {
  if (
    typeof rel !== "string" ||
    rel.length === 0 ||
    rel.startsWith("/") ||
    rel.includes("\\") ||
    rel.includes("\0")
  ) {
    throw new SyncConflictError(
      "INVALID_MIRROR_PATH",
      `Invalid mirror relative path: ${String(rel)}`,
      [String(rel)],
    );
  }
  const normalized = path.posix.normalize(rel);
  if (
    normalized !== rel ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.split("/").includes("..")
  ) {
    throw new SyncConflictError(
      "INVALID_MIRROR_PATH",
      `Traversal or non-canonical mirror path forbidden: ${rel}`,
      [rel],
    );
  }
  if (
    rel !== SYNC_MANIFEST_REL_PATH &&
    !ALLOWED_MIRROR_PREFIXES.some(
      (prefix) =>
        rel === prefix || (prefix.endsWith("/") && rel.startsWith(prefix)),
    )
  ) {
    throw new SyncConflictError(
      "INVALID_MIRROR_PATH",
      `Mirror path outside allowed Skydive subtrees: ${rel}`,
      [rel],
    );
  }

  const rootResolved = path.resolve(targetRoot);
  const abs = path.resolve(rootResolved, rel);
  if (abs !== rootResolved && !abs.startsWith(`${rootResolved}${path.sep}`)) {
    throw new SyncConflictError(
      "INVALID_MIRROR_PATH",
      `Mirror path escapes targetRoot: ${rel}`,
      [rel],
    );
  }

  const rootLstat = lstatSync(rootResolved, { throwIfNoEntry: false });
  if (rootLstat?.isSymbolicLink()) {
    throw new SyncConflictError(
      "SYMLINK_TARGET_FORBIDDEN",
      `Mirror targetRoot must not be a symbolic link: ${rootResolved}`,
      [rootResolved],
    );
  }

  const segments = rel.split("/");
  let cursor = rootResolved;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    const st = lstatSync(cursor, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) {
      throw new SyncConflictError(
        "SYMLINK_TARGET_FORBIDDEN",
        `Symbolic link forbidden inside Skydive mirror path: ${rel}`,
        [rel],
      );
    }
  }

  if (rootLstat) {
    const realRoot = realpathSync(rootResolved);
    let probe = path.dirname(abs);
    while (!existsSync(probe) && probe !== rootResolved) {
      probe = path.dirname(probe);
    }
    if (existsSync(probe)) {
      const realProbe = realpathSync(probe);
      if (
        realProbe !== realRoot &&
        !realProbe.startsWith(`${realRoot}${path.sep}`)
      ) {
        throw new SyncConflictError(
          "SYMLINK_TARGET_FORBIDDEN",
          `Resolved parent directory escapes targetRoot: ${rel}`,
          [rel],
        );
      }
    }
  }

  return abs;
}

async function loadPrettier() {
  try {
    const mod = await import("prettier");
    return mod.default ?? mod;
  } catch {
    return undefined;
  }
}

async function formatIfSupported(prettier, rel, content) {
  if (!prettier) return content;
  if (!/\.(?:ts|json|mjs)$/.test(rel)) return content;
  const formatted = await prettier.format(content.toString("utf8"), {
    filepath: path.join(lingerRoot, rel),
  });
  return Buffer.from(formatted, "utf8");
}

function resolveDefaultSourceDir() {
  const envDir = process.env.OPEN_SKYDIVE_DIR?.trim();
  if (envDir) return path.resolve(envDir);

  // Sole upstream repository is `linger-skydive` (never legacy `open-skydive`) [P1-5].
  const candidates = [
    path.resolve(lingerRoot, "../linger-skydive"),
    path.join(os.homedir(), "Desktop/linger-skydive"),
  ];
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "packages/core/src"))) {
      return candidate;
    }
  }
  return path.join(os.homedir(), "Desktop/linger-skydive");
}

export function parseArgs(argv) {
  let sourceDir;
  let explicitSource = false;
  let check = false;
  let force = false;
  let allowDirtySource = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--allow-dirty-source") {
      allowDirtySource = true;
    } else if (arg === "--source") {
      const next = argv[i + 1];
      if (!next) throw new Error("--source requires a directory path");
      sourceDir = path.resolve(next);
      explicitSource = true;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    sourceDir: sourceDir ?? resolveDefaultSourceDir(),
    explicitSource,
    check,
    force,
    allowDirtySource,
  };
}

function listFilesRelativeNoSymlinks(rootDir, prefix = "") {
  const results = [];
  const entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = path.join(rootDir, entry.name);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) {
      throw new SyncConflictError(
        "SYMLINK_TARGET_FORBIDDEN",
        `Symbolic link forbidden in Skydive tree: ${rel}`,
        [rel],
      );
    }
    if (st.isDirectory()) {
      results.push(...listFilesRelativeNoSymlinks(abs, rel));
    } else if (st.isFile()) {
      results.push(rel);
    }
  }
  return results;
}

export function renderPackageJson() {
  return `${JSON.stringify(
    {
      name: "@open-skydive/core",
      version: "0.1.0",
      private: true,
      type: "module",
      files: ["dist/**/*.js", "dist/**/*.d.ts"],
      exports: {
        ".": {
          types: "./src/index.ts",
          "linger-production": "./dist/index.js",
          default: "./src/index.ts",
        },
        "./protocol": {
          types: "./src/protocol/index.ts",
          "linger-production": "./dist/protocol/index.js",
          default: "./src/protocol/index.ts",
        },
      },
      scripts: {
        build: "tsc -p tsconfig.build.json",
        typecheck: "tsc -p tsconfig.json --noEmit",
        lint: "eslint --max-warnings=0 .",
        test: "vitest run --config vitest.config.ts",
        check: "pnpm typecheck && pnpm lint && pnpm test",
      },
      engines: {
        node: ">=26.5.0 <27",
      },
      devDependencies: {
        "@types/node": "26.0.1",
        typescript: "6.0.3",
        vitest: "4.1.9",
      },
    },
    null,
    2,
  )}\n`;
}

export function renderTsconfigJson() {
  return `${JSON.stringify(
    {
      extends: "../../tsconfig.base.json",
      compilerOptions: {
        declaration: true,
        outDir: "dist",
        types: ["node"],
        rootDir: ".",
      },
      include: ["src/**/*.ts", "vitest.config.ts"],
    },
    null,
    2,
  )}\n`;
}

export function renderTsconfigBuildJson() {
  return `${JSON.stringify(
    {
      extends: "./tsconfig.json",
      compilerOptions: {
        noCheck: true,
        rootDir: "src",
      },
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
    },
    null,
    2,
  )}\n`;
}

export function renderVitestConfigTs() {
  return [
    'import { defineConfig } from "vitest/config";',
    "",
    "export default defineConfig({",
    "  test: {",
    "    testTimeout: 10_000,",
    '    include: ["src/**/*.test.ts"],',
    "  },",
    "});",
    "",
  ].join("\n");
}

export function renderSkydiveInfoPlist(version = "0.1.0") {
  const safeVersion = String(version || "0.1.0").replace(/[<>&]/g, "");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>Linger Skydive</string>
  <key>CFBundleExecutable</key>
  <string>linger-skydive</string>
  <key>CFBundleIconFile</key>
  <string>linger-skydive</string>
  <key>CFBundleIdentifier</key>
  <string>com.heylinger.skydive</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>LingerSkydive</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${safeVersion}</string>
  <key>CFBundleVersion</key>
  <string>${safeVersion}</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSAppleEventsUsageDescription</key>
  <string>Linger Skydive uses Apple Events when an authorized action opens or focuses macOS apps.</string>
  <key>NSMicrophoneUsageDescription</key>
  <string>Linger Skydive uses the microphone for push-to-talk voice commands you start.</string>
  <key>NSScreenCaptureUsageDescription</key>
  <string>Linger Skydive captures your screen when you ask it to observe or guide actions.</string>
  <key>NSSpeechRecognitionUsageDescription</key>
  <string>Linger Skydive uses speech recognition to transcribe your voice requests.</string>
</dict>
</plist>
`;
}

export function resolveUpstreamGitMeta(
  sourceDir,
  { allowDirtySource = false } = {},
) {
  let commit;
  try {
    commit = execFileSync("git", ["-C", sourceDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    throw new SyncConflictError(
      "UPSTREAM_NOT_GIT_REPO",
      `Upstream source ${sourceDir} is not a git repository`,
    );
  }

  // Enforce sole upstream repository identity (`simplexai-labs/linger-skydive`) unconditionally [P1-5].
  let originUrl;
  try {
    originUrl = execFileSync(
      "git",
      ["-C", sourceDir, "remote", "get-url", "origin"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
  } catch {
    throw new SyncConflictError(
      "UPSTREAM_REPO_MISMATCH",
      `Upstream git repository at ${sourceDir} has no 'origin' remote configured for ${UPSTREAM_REPO_SLUG}`,
    );
  }

  if (
    !/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)simplexai-labs\/linger-skydive(?:\.git)?\/?$/i.test(
      originUrl,
    )
  ) {
    throw new SyncConflictError(
      "UPSTREAM_REPO_MISMATCH",
      `Upstream 'origin' remote (${originUrl}) does not match authoritative ${UPSTREAM_REPO_SLUG}`,
      [originUrl],
    );
  }

  if (!allowDirtySource) {
    const status = execFileSync(
      "git",
      ["-C", sourceDir, "status", "--porcelain"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    if (status.length > 0) {
      const dirtyLines = status.split(/\r?\n/);
      throw new SyncConflictError(
        "UPSTREAM_WORKTREE_DIRTY",
        `Upstream linger-skydive worktree at ${sourceDir} has uncommitted changes (${dirtyLines.length}). Commit upstream first before mirroring into Linger.`,
        dirtyLines,
      );
    }
  }

  return { commit };
}

export async function collectDesiredSyncFiles(
  sourceDir,
  { upstreamCommit = "untracked-fixture" } = {},
) {
  const coreSrcDir = path.join(sourceDir, "packages/core/src");
  const swiftKitDir = path.join(sourceDir, "native/macos/Sources/SkydiveKit");
  const swiftAppMain = path.join(
    sourceDir,
    "native/macos/Sources/SkydiveApp/main.swift",
  );

  for (const required of [coreSrcDir, swiftKitDir, swiftAppMain]) {
    const st = lstatSync(required, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) {
      throw new Error(
        `Missing or symlinked linger-skydive source path: ${required}`,
      );
    }
  }

  const prettier = await loadPrettier();
  const desired = new Map();
  const provenance = new Map();

  for (const rel of listFilesRelativeNoSymlinks(coreSrcDir)) {
    if (!rel.endsWith(".ts")) continue;
    const targetRel = `packages/open-skydive/src/${rel}`;
    const sourceRel = `packages/core/src/${rel}`;
    desired.set(
      targetRel,
      await formatIfSupported(
        prettier,
        targetRel,
        readFileSync(path.join(coreSrcDir, rel)),
      ),
    );
    provenance.set(targetRel, sourceRel);
  }
  for (const [targetRel, raw] of [
    ["packages/open-skydive/package.json", renderPackageJson()],
    ["packages/open-skydive/tsconfig.json", renderTsconfigJson()],
    ["packages/open-skydive/tsconfig.build.json", renderTsconfigBuildJson()],
    ["packages/open-skydive/vitest.config.ts", renderVitestConfigTs()],
  ]) {
    desired.set(
      targetRel,
      await formatIfSupported(prettier, targetRel, Buffer.from(raw, "utf8")),
    );
    provenance.set(targetRel, "generated:scripts/sync-open-skydive.mjs");
  }

  // Only the pinned native source and adapter are mirrored. Never copy
  // downloaded archives, compiler caches, local binaries or unlisted tools.
  const aecDir = path.join(sourceDir, "native/macos/AEC3");
  const aec = lstatSync(aecDir, { throwIfNoEntry: false });
  if (aec && (!aec.isDirectory() || aec.isSymbolicLink())) {
    throw new Error("Invalid native AEC3 source path");
  }
  if (aec) {
    const entries = new Set(listFilesRelativeNoSymlinks(aecDir));
    for (const name of [
      "build-aec3.py",
      "SkydiveAEC3.cpp",
      "SkydiveAEC3.h",
      "module.modulemap",
    ]) {
      if (!entries.has(name)) throw new Error("Missing AEC3 source: " + name);
      const target = "apps/desktop/packaging/mac/skydive/AEC3/" + name;
      desired.set(target, readFileSync(path.join(aecDir, name)));
      provenance.set(target, "native/macos/AEC3/" + name);
    }
  } else if (existsSync(path.join(swiftKitDir, "WebRTCEchoCanceller.swift"))) {
    throw new Error("Missing native AEC3 sources");
  }

  for (const rel of listFilesRelativeNoSymlinks(swiftKitDir)) {
    if (!rel.endsWith(".swift")) continue;
    const targetRel = `apps/desktop/packaging/mac/skydive/${rel}`;
    desired.set(targetRel, readFileSync(path.join(swiftKitDir, rel)));
    provenance.set(targetRel, `native/macos/Sources/SkydiveKit/${rel}`);
  }
  desired.set(
    "apps/desktop/packaging/mac/skydive/main.swift",
    readFileSync(swiftAppMain),
  );
  provenance.set(
    "apps/desktop/packaging/mac/skydive/main.swift",
    "native/macos/Sources/SkydiveApp/main.swift",
  );

  desired.set(
    "apps/desktop/packaging/mac/skydive/Info.plist",
    Buffer.from(renderSkydiveInfoPlist(), "utf8"),
  );
  provenance.set(
    "apps/desktop/packaging/mac/skydive/Info.plist",
    "generated:scripts/sync-open-skydive.mjs",
  );

  const skydiveIcns = path.join(
    sourceDir,
    "native/macos/Resources/linger-skydive.icns",
  );
  const icnsStat = lstatSync(skydiveIcns, { throwIfNoEntry: false });
  if (icnsStat?.isSymbolicLink()) {
    throw new SyncConflictError(
      "SYMLINK_TARGET_FORBIDDEN",
      "Symbolic link forbidden for linger-skydive.icns",
      ["native/macos/Resources/linger-skydive.icns"],
    );
  }
  if (icnsStat?.isFile()) {
    desired.set(
      "apps/desktop/resources/linger-skydive.icns",
      readFileSync(skydiveIcns),
    );
    provenance.set(
      "apps/desktop/resources/linger-skydive.icns",
      "native/macos/Resources/linger-skydive.icns",
    );
  }

  const manifestFiles = {};
  for (const [rel, buf] of [...desired.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    manifestFiles[rel] = {
      bytes: buf.byteLength,
      sha256: sha256Hex(buf),
      source: provenance.get(rel) ?? "unknown",
    };
  }

  const manifestObj = {
    schemaVersion: 1,
    upstreamRepo: UPSTREAM_REPO_SLUG,
    upstreamCommit,
    companionExecutableRelPath: SKYDIVE_PACKAGED_EXECUTABLE_REL_PATH,
    fileCount: Object.keys(manifestFiles).length,
    files: manifestFiles,
  };
  const manifestBuf = await formatIfSupported(
    prettier,
    SYNC_MANIFEST_REL_PATH,
    Buffer.from(`${JSON.stringify(manifestObj, null, 2)}\n`, "utf8"),
  );
  desired.set(SYNC_MANIFEST_REL_PATH, manifestBuf);

  return desired;
}

function findPreexistingUnmanifestedFiles(targetRoot) {
  const existing = [];
  for (const rel of [
    "packages/open-skydive/package.json",
    "packages/open-skydive/tsconfig.json",
    "packages/open-skydive/tsconfig.build.json",
    "packages/open-skydive/vitest.config.ts",
    "apps/desktop/resources/linger-skydive.icns",
  ]) {
    if (lstatSync(path.join(targetRoot, rel), { throwIfNoEntry: false })) {
      existing.push(`unmanifested:${rel}`);
    }
  }
  for (const [dirRel, preserveSet] of [
    ["packages/open-skydive/src", PRESERVED_PACKAGE_SRC_FILES],
    ["apps/desktop/packaging/mac/skydive", new Set()],
  ]) {
    const absDir = path.join(targetRoot, dirRel);
    const st = lstatSync(absDir, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) {
      existing.push(`symlink_forbidden:${dirRel}`);
    } else if (st?.isDirectory()) {
      for (const rel of listFilesRelativeNoSymlinks(absDir)) {
        if (preserveSet.has(rel)) continue;
        existing.push(`unmanifested:${dirRel}/${rel}`);
      }
    }
  }
  return existing;
}

/**
 * Self-contained SHA-256 verification of mirrored files in Linger against
 * `packages/open-skydive/sync-manifest.json` [P1-7, P1-8, P2-13].
 */
export function verifyLocalMirrorManifest(targetRoot = lingerRoot) {
  let manifestPath;
  try {
    manifestPath = resolveSafeMirrorTarget(targetRoot, SYNC_MANIFEST_REL_PATH);
  } catch (error) {
    return {
      hasManifest: false,
      hasPreexistingMirrorFiles: true,
      hasSymlinkViolation: true,
      ok: false,
      drift: [
        `symlink_forbidden:${error instanceof Error ? error.message : String(error)}`,
      ],
      manifest: undefined,
    };
  }

  const manifestStat = lstatSync(manifestPath, { throwIfNoEntry: false });
  if (!manifestStat?.isFile()) {
    let preexisting;
    try {
      preexisting = findPreexistingUnmanifestedFiles(targetRoot);
    } catch (error) {
      preexisting = [
        `symlink_forbidden:${error instanceof Error ? error.message : String(error)}`,
      ];
    }
    return {
      hasManifest: false,
      hasPreexistingMirrorFiles: preexisting.length > 0,
      ok: false,
      drift: [`missing_manifest:${SYNC_MANIFEST_REL_PATH}`, ...preexisting],
      manifest: undefined,
    };
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    return {
      hasManifest: true,
      hasPreexistingMirrorFiles: true,
      ok: false,
      drift: [
        `invalid_manifest_json:${error instanceof Error ? error.message : String(error)}`,
      ],
      manifest: undefined,
    };
  }

  if (
    !isPlainObject(manifest) ||
    manifest.schemaVersion !== 1 ||
    manifest.upstreamRepo !== UPSTREAM_REPO_SLUG ||
    typeof manifest.upstreamCommit !== "string" ||
    manifest.upstreamCommit.length === 0 ||
    !Number.isSafeInteger(manifest.fileCount) ||
    manifest.fileCount < 0 ||
    !isPlainObject(manifest.files)
  ) {
    return {
      hasManifest: true,
      hasPreexistingMirrorFiles: true,
      ok: false,
      drift: ["invalid_manifest_schema"],
      manifest: undefined,
    };
  }

  const entries = Object.entries(manifest.files).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  if (entries.length !== manifest.fileCount) {
    return {
      hasManifest: true,
      hasPreexistingMirrorFiles: true,
      ok: false,
      drift: ["invalid_manifest_schema"],
      manifest: undefined,
    };
  }

  for (const [, meta] of entries) {
    if (
      !isPlainObject(meta) ||
      typeof meta.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(meta.sha256) ||
      !Number.isSafeInteger(meta.bytes) ||
      meta.bytes < 0 ||
      typeof meta.source !== "string"
    ) {
      return {
        hasManifest: true,
        hasPreexistingMirrorFiles: true,
        ok: false,
        drift: ["invalid_manifest_schema"],
        manifest: undefined,
      };
    }
  }

  const drift = [];
  if (
    manifest.companionExecutableRelPath !== SKYDIVE_PACKAGED_EXECUTABLE_REL_PATH
  ) {
    drift.push(
      `companion_path_mismatch:${String(manifest.companionExecutableRelPath)}`,
    );
  }

  const tracked = new Set(Object.keys(manifest.files));

  for (const [rel, meta] of entries) {
    let abs;
    try {
      abs = resolveSafeMirrorTarget(targetRoot, rel);
    } catch {
      drift.push(`invalid_or_symlink_path:${rel}`);
      continue;
    }
    const st = lstatSync(abs, { throwIfNoEntry: false });
    if (!st?.isFile()) {
      drift.push(`missing:${rel}`);
      continue;
    }
    const buf = readFileSync(abs);
    const actualSha = sha256Hex(buf);
    if (actualSha !== meta.sha256 || buf.byteLength !== meta.bytes) {
      drift.push(`hash_mismatch:${rel}`);
    }
  }

  for (const [dirRel, preserveSet] of [
    ["packages/open-skydive/src", PRESERVED_PACKAGE_SRC_FILES],
    ["apps/desktop/packaging/mac/skydive", new Set()],
  ]) {
    let absDir;
    try {
      absDir = resolveSafeMirrorTarget(targetRoot, `${dirRel}/placeholder`);
      absDir = path.dirname(absDir);
    } catch {
      drift.push(`symlink_forbidden:${dirRel}`);
      continue;
    }
    const dirStat = lstatSync(absDir, { throwIfNoEntry: false });
    if (dirStat?.isSymbolicLink()) {
      drift.push(`symlink_forbidden:${dirRel}`);
      continue;
    }
    if (dirStat?.isDirectory()) {
      try {
        for (const rel of listFilesRelativeNoSymlinks(absDir)) {
          if (preserveSet.has(rel)) continue;
          const fullRel = `${dirRel}/${rel}`;
          if (!tracked.has(fullRel)) {
            drift.push(`untracked_local_file:${fullRel}`);
          }
        }
      } catch {
        drift.push(`symlink_forbidden:${dirRel}`);
      }
    }
  }

  return {
    hasManifest: true,
    hasPreexistingMirrorFiles: true,
    ok: drift.length === 0,
    drift,
    manifest,
  };
}

export async function syncOpenSkydive({
  sourceDir,
  targetRoot = lingerRoot,
  check = false,
  force = false,
  allowDirtySource = false,
  requireUpstreamOnCheck = false,
}) {
  // Always reject symlinked targetRoot or symlinked sync-manifest.json upfront, even with --force [P1-7].
  resolveSafeMirrorTarget(targetRoot, SYNC_MANIFEST_REL_PATH);
  const localVerification = verifyLocalMirrorManifest(targetRoot);

  if (check) {
    const hasUpstream =
      Boolean(sourceDir) &&
      existsSync(path.join(sourceDir, "packages/core/src"));
    if (!hasUpstream && !requireUpstreamOnCheck) {
      return {
        mode: "manifest-only",
        totalFiles: localVerification.manifest?.fileCount ?? 0,
        written: 0,
        drift: localVerification.drift,
        upstreamCommit: localVerification.manifest?.upstreamCommit,
      };
    }
  }

  // Reject overwriting dirty or unmanifested pre-existing mirror files unless --force [P1-8].
  if (
    !check &&
    !force &&
    ((localVerification.hasManifest && !localVerification.ok) ||
      (!localVerification.hasManifest &&
        localVerification.hasPreexistingMirrorFiles))
  ) {
    throw new SyncConflictError(
      "LOCAL_MIRROR_DIRTY",
      `Refusing one-way sync into ${targetRoot}: mirrored Skydive files were modified directly or lack a valid manifest (${localVerification.drift.join(", ")}). Edit upstream linger-skydive first, or pass --force to discard local mirror drift.`,
      localVerification.drift,
    );
  }

  // `--check --source <dir>` also enforces clean upstream worktree unless explicit `--allow-dirty-source` [P1-6].
  const { commit: upstreamCommit } = resolveUpstreamGitMeta(sourceDir, {
    allowDirtySource,
  });

  const desired = await collectDesiredSyncFiles(sourceDir, { upstreamCommit });
  const drift = [...(check ? localVerification.drift : [])];
  const seenDrift = new Set(drift);
  const recordDrift = (entry) => {
    if (!seenDrift.has(entry)) {
      seenDrift.add(entry);
      drift.push(entry);
    }
  };
  let written = 0;

  for (const [dirRel, preserveSet] of [
    ["packages/open-skydive/src", PRESERVED_PACKAGE_SRC_FILES],
    ["apps/desktop/packaging/mac/skydive", new Set()],
  ]) {
    const absDir = path.dirname(
      resolveSafeMirrorTarget(targetRoot, `${dirRel}/placeholder`),
    );
    const dirStat = lstatSync(absDir, { throwIfNoEntry: false });
    if (dirStat?.isDirectory()) {
      for (const rel of listFilesRelativeNoSymlinks(absDir)) {
        if (preserveSet.has(rel)) continue;
        const fullRel = `${dirRel}/${rel}`;
        if (!desired.has(fullRel)) {
          recordDrift(`stale:${fullRel}`);
          if (!check) {
            const safeStaleAbs = resolveSafeMirrorTarget(targetRoot, fullRel);
            rmSync(safeStaleAbs, { force: true });
          }
        }
      }
    }
  }

  for (const [rel, expectedBuf] of [...desired.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const abs = resolveSafeMirrorTarget(targetRoot, rel);
    const existingStat = lstatSync(abs, { throwIfNoEntry: false });
    const existing = existingStat?.isFile() ? readFileSync(abs) : undefined;
    if (existing && existing.equals(expectedBuf)) {
      continue;
    }
    recordDrift(existing ? `modified:${rel}` : `missing:${rel}`);
    if (!check) {
      mkdirSync(path.dirname(abs), { recursive: true });
      // Re-verify parent realpath and non-symlink status immediately before write [P1-7].
      resolveSafeMirrorTarget(targetRoot, rel);
      writeFileSync(abs, expectedBuf);
      written += 1;
    }
  }

  return {
    mode: "upstream+manifest",
    totalFiles: desired.size,
    written,
    drift,
    upstreamCommit,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { sourceDir, explicitSource, check, force, allowDirtySource } =
    parseArgs(process.argv.slice(2));
  const result = await syncOpenSkydive({
    sourceDir,
    check,
    force,
    allowDirtySource,
    requireUpstreamOnCheck: explicitSource,
  });
  if (check) {
    if (result.drift.length > 0) {
      console.error(
        `open-skydive sync drift detected (${result.drift.length}):\n${result.drift.join("\n")}`,
      );
      process.exit(1);
    }
    console.log(
      `open-skydive sync parity OK (${result.totalFiles} files verified, mode=${result.mode}, commit=${result.upstreamCommit ?? "n/a"})`,
    );
  } else {
    console.log(
      `Synced ${result.totalFiles} files from ${sourceDir} @ ${result.upstreamCommit} (${result.written} updated)`,
    );
  }
}
