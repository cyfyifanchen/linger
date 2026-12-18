#!/usr/bin/env node
/**
 * Deterministically syncs `@open-skydive/core` and flat macOS Swift companion
 * sources from the sibling `open-skydive` repository into Linger.
 *
 * Usage:
 *   node scripts/sync-open-skydive.mjs [--source <dir>] [--check]
 */
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const lingerRoot = fileURLToPath(new URL("..", import.meta.url));
const PRESERVED_PACKAGE_SRC_FILES = new Set(["sync-parity.test.ts"]);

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

export function parseArgs(argv) {
  let sourceDir =
    process.env.OPEN_SKYDIVE_DIR?.trim() ||
    path.join(os.homedir(), "open-skydive");
  let check = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--source") {
      const next = argv[i + 1];
      if (!next) throw new Error("--source requires a directory path");
      sourceDir = path.resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { sourceDir: path.resolve(sourceDir), check };
}

function listFilesRelative(rootDir, prefix = "") {
  const results = [];
  const entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRelative(abs, rel));
    } else if (entry.isFile()) {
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

export async function collectDesiredSyncFiles(sourceDir) {
  const coreSrcDir = path.join(sourceDir, "packages/core/src");
  const swiftKitDir = path.join(sourceDir, "native/macos/Sources/SkydiveKit");
  const swiftAppMain = path.join(
    sourceDir,
    "native/macos/Sources/SkydiveApp/main.swift",
  );

  for (const required of [coreSrcDir, swiftKitDir, swiftAppMain]) {
    if (!statSync(required, { throwIfNoEntry: false })) {
      throw new Error(`Missing open-skydive source path: ${required}`);
    }
  }

  const prettier = await loadPrettier();
  const desired = new Map();

  for (const rel of listFilesRelative(coreSrcDir)) {
    if (!rel.endsWith(".ts")) continue;
    const targetRel = `packages/open-skydive/src/${rel}`;
    desired.set(
      targetRel,
      await formatIfSupported(
        prettier,
        targetRel,
        readFileSync(path.join(coreSrcDir, rel)),
      ),
    );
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
  }

  for (const rel of listFilesRelative(swiftKitDir)) {
    if (!rel.endsWith(".swift")) continue;
    desired.set(
      `apps/desktop/packaging/mac/skydive/${rel}`,
      readFileSync(path.join(swiftKitDir, rel)),
    );
  }
  desired.set(
    "apps/desktop/packaging/mac/skydive/main.swift",
    readFileSync(swiftAppMain),
  );
  desired.set(
    "apps/desktop/packaging/mac/skydive/Info.plist",
    Buffer.from(renderSkydiveInfoPlist(), "utf8"),
  );
  const skydiveIcns = path.join(
    sourceDir,
    "native/macos/Resources/linger-skydive.icns",
  );
  if (statSync(skydiveIcns, { throwIfNoEntry: false })) {
    desired.set(
      "apps/desktop/resources/linger-skydive.icns",
      readFileSync(skydiveIcns),
    );
  }

  return desired;
}

export async function syncOpenSkydive({
  sourceDir,
  targetRoot = lingerRoot,
  check = false,
}) {
  const desired = await collectDesiredSyncFiles(sourceDir);
  const drift = [];
  let written = 0;

  // Detect stale files in synced target trees.
  const pkgSrcTarget = path.join(targetRoot, "packages/open-skydive/src");
  if (statSync(pkgSrcTarget, { throwIfNoEntry: false })?.isDirectory()) {
    for (const rel of listFilesRelative(pkgSrcTarget)) {
      if (PRESERVED_PACKAGE_SRC_FILES.has(rel)) continue;
      const fullRel = `packages/open-skydive/src/${rel}`;
      if (!desired.has(fullRel)) {
        drift.push(`stale:${fullRel}`);
        if (!check) {
          rmSync(path.join(targetRoot, fullRel), { force: true });
        }
      }
    }
  }

  const swiftTarget = path.join(
    targetRoot,
    "apps/desktop/packaging/mac/skydive",
  );
  if (statSync(swiftTarget, { throwIfNoEntry: false })?.isDirectory()) {
    for (const rel of listFilesRelative(swiftTarget)) {
      const fullRel = `apps/desktop/packaging/mac/skydive/${rel}`;
      if (!desired.has(fullRel)) {
        drift.push(`stale:${fullRel}`);
        if (!check) {
          rmSync(path.join(targetRoot, fullRel), { force: true });
        }
      }
    }
  }

  for (const [rel, expectedBuf] of [...desired.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const abs = path.join(targetRoot, rel);
    const existing = statSync(abs, { throwIfNoEntry: false })?.isFile()
      ? readFileSync(abs)
      : undefined;
    if (existing && existing.equals(expectedBuf)) {
      continue;
    }
    drift.push(existing ? `modified:${rel}` : `missing:${rel}`);
    if (!check) {
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, expectedBuf);
      written += 1;
    }
  }

  return {
    totalFiles: desired.size,
    written,
    drift,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { sourceDir, check } = parseArgs(process.argv.slice(2));
  const result = await syncOpenSkydive({ sourceDir, check });
  if (check) {
    if (result.drift.length > 0) {
      console.error(
        `open-skydive sync drift detected (${result.drift.length}):\n${result.drift.join("\n")}`,
      );
      process.exit(1);
    }
    console.log(
      `open-skydive sync parity OK (${result.totalFiles} files verified against ${sourceDir})`,
    );
  } else {
    console.log(
      `Synced ${result.totalFiles} files from ${sourceDir} (${result.written} updated)`,
    );
  }
}
