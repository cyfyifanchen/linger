// Builds the Go Local Computer daemon that the app runs as its child, into
// dist/computer/<platform>-<arch>/ (Node's names). It reports the Computer
// release of apps/computer, which the Runner Gateway checks.
//
//   node scripts/build-daemon.mjs [--target darwin-arm64 ...] [--all]
//   node scripts/build-daemon.mjs --skydive-prebuilt OUTPUT_DIR
//
// Without a target it builds for this machine.
import { spawn } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const localDaemon = path.join(desktop, "../computer/local-daemon");
const windowShareSource = path.join(
  desktop,
  "packaging/mac/linger-window-share.swift",
);
const windowSharePipSource = path.join(
  desktop,
  "packaging/mac/FloatingPIP.swift",
);
const windowShareIcon = path.join(desktop, "resources/linger.icns");
const skydiveIcon = path.join(desktop, "resources/linger-skydive.icns");
const WINDOW_SHARE_APP_NAME = "LingerWindowShare.app";
const WINDOW_SHARE_BUNDLE_ID = "com.heylinger.window-share";
const skydiveSourceDir = path.join(desktop, "packaging/mac/skydive");
const skydiveEntitlements = path.join(
  desktop,
  "packaging/mac/skydive-entitlements.plist",
);
const SKYDIVE_APP_NAME = "LingerSkydive.app";
const SKYDIVE_EXECUTABLE = "linger-skydive";
const SKYDIVE_NOTICES = "SkydiveAEC3-NOTICES.txt";

// Node platform-arch -> Go GOOS/GOARCH.
export const DAEMON_TARGETS = {
  "darwin-arm64": {
    goos: "darwin",
    goarch: "arm64",
    swiftTarget: "arm64-apple-macos14.0",
  },
  "darwin-x64": {
    goos: "darwin",
    goarch: "amd64",
    swiftTarget: "x86_64-apple-macos14.0",
  },
  "linux-x64": { goos: "linux", goarch: "amd64" },
  "linux-arm64": { goos: "linux", goarch: "arm64" },
  "win32-x64": { goos: "windows", goarch: "amd64" },
};
// The targets CI compiles; packaging builds the one it ships.
const ALL_TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64", "win32-x64"];

export const daemonFileName = (target) =>
  target.startsWith("win32-")
    ? "linger-computer-daemon.exe"
    : "linger-computer-daemon";

export function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit", ...options });
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`${command} ${args.join(" ")} failed (${code})`)),
    );
  });
}

export function resolveMaxBuildConcurrency(
  env = process.env,
  platform = process.platform,
) {
  const raw = Number(env.LINGER_BUILD_DAEMON_CONCURRENCY);
  if (Number.isInteger(raw) && raw >= 1) {
    return Math.min(8, raw);
  }
  return platform === "darwin" ? 1 : 2;
}

export async function runWithConcurrency(items, maxConcurrency, worker) {
  const limit = Math.max(1, Math.trunc(maxConcurrency));
  const results = new Array(items.length);
  let nextIndex = 0;
  const runners = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (nextIndex < items.length) {
        const idx = nextIndex++;
        results[idx] = await worker(items[idx], idx);
      }
    },
  );
  await Promise.all(runners);
  return results;
}

export const buildDaemon = async (targets) => {
  const { version } = JSON.parse(
    await readFile(path.join(desktop, "../computer/package.json"), "utf8"),
  );
  await rm(path.join(desktop, "dist/computer"), {
    recursive: true,
    force: true,
  });
  await rm(path.join(desktop, "dist/skydive"), {
    recursive: true,
    force: true,
  });
  const concurrency = resolveMaxBuildConcurrency();
  await runWithConcurrency(targets, concurrency, async (target) => {
    const go = DAEMON_TARGETS[target];
    if (!go) throw new Error(`Unknown daemon target ${target}`);
    const output = path.join(
      desktop,
      "dist/computer",
      target,
      daemonFileName(target),
    );
    await run(
      "go",
      [
        "build",
        "-trimpath",
        "-ldflags",
        `-s -w -X github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport.ReleaseVersion=${version}`,
        "-o",
        output,
        "./cmd/linger-computer-daemon",
      ],
      {
        cwd: localDaemon,
        env: {
          ...process.env,
          CGO_ENABLED: "0",
          GOOS: go.goos,
          GOARCH: go.goarch,
        },
      },
    ).catch((error) => {
      if (error?.code === "ENOENT") throw error;
      throw new Error(`Go build of the daemon for ${target} failed`);
    });
    await stageWindowShareHelper(target, go, version);
    await stageSkydiveHelper(target, go);
  });
};

function windowShareInfoPlist(version) {
  const safeVersion = String(version || "1.0.0").replace(/[<>&]/g, "");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>Linger</string>
  <key>CFBundleExecutable</key>
  <string>linger-window-share</string>
  <key>CFBundleIconFile</key>
  <string>linger</string>
  <key>CFBundleIdentifier</key>
  <string>${WINDOW_SHARE_BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Linger</string>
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
</dict>
</plist>
`;
}

function resolvePrebuiltDarwinHelper(target, prefix) {
  const archSuffix = target.endsWith("-x64")
    ? "X64"
    : target.endsWith("-arm64")
      ? "ARM64"
      : "";
  if (archSuffix) {
    const specific = process.env[`${prefix}_${archSuffix}_BIN`]?.trim();
    if (specific) return specific;
  }
  return process.env[`${prefix}_BIN`]?.trim();
}

async function stageWindowShareHelper(target, go, version) {
  if (go.goos !== "darwin") return;
  const outputDir = path.join(desktop, "dist/computer", target);
  const bundleContents = path.join(
    outputDir,
    WINDOW_SHARE_APP_NAME,
    "Contents",
  );
  const macosDir = path.join(bundleContents, "MacOS");
  const resourcesDir = path.join(bundleContents, "Resources");
  const output = path.join(macosDir, "linger-window-share");
  const prebuilt = resolvePrebuiltDarwinHelper(
    target,
    "LINGER_MACOS_WINDOW_SHARE",
  );
  if (prebuilt) {
    await mkdir(macosDir, { recursive: true });
    await mkdir(resourcesDir, { recursive: true });
    await copyFile(prebuilt, output);
    await chmod(output, 0o755);
  } else {
    if (process.platform !== "darwin" || !go.swiftTarget) return;
    await mkdir(macosDir, { recursive: true });
    await mkdir(resourcesDir, { recursive: true });
    await run("swiftc", [
      "-O",
      "-target",
      go.swiftTarget,
      windowShareSource,
      windowSharePipSource,
      "-o",
      output,
    ]);
    await chmod(output, 0o755);
  }
  await writeFile(
    path.join(bundleContents, "Info.plist"),
    windowShareInfoPlist(version),
    "utf8",
  );
  await copyFile(windowShareIcon, path.join(resourcesDir, "linger.icns"));
}

// The macOS runner and local builds must link the same pinned static library.
async function prepareSkydiveHelper(target, output, resourcesDir, prebuilt) {
  const go = DAEMON_TARGETS[target];
  const notices = path.join(resourcesDir, SKYDIVE_NOTICES);
  await mkdir(path.dirname(output), { recursive: true });
  await mkdir(resourcesDir, { recursive: true });
  if (prebuilt) {
    const dir = path.dirname(prebuilt);
    const source =
      path.basename(dir) === "MacOS" &&
      path.basename(path.dirname(dir)) === "Contents"
        ? path.join(dir, "../Resources")
        : dir;
    await copyFile(prebuilt, output);
    await copyFile(path.join(source, SKYDIVE_NOTICES), notices);
  } else {
    const entries = await readdir(skydiveSourceDir);
    const swiftSources = entries
      .filter((name) => name.endsWith(".swift"))
      .sort()
      .map((name) => path.join(skydiveSourceDir, name));
    if (!swiftSources.length) throw new Error("Missing Skydive Swift sources");
    const arch = go.swiftTarget.split("-")[0];
    const root = path.join(desktop, "node_modules/.cache/skydive-aec3-2.1");
    const aec = path.join(root, arch);
    await run("/usr/bin/python3", [
      "-I",
      path.join(skydiveSourceDir, "AEC3/build-aec3.py"),
      "--arch",
      arch,
      "--output",
      aec,
      "--cache",
      path.join(root, "sources"),
    ]);
    await copyFile(path.join(aec, SKYDIVE_NOTICES), notices);
    await run("swiftc", [
      "-O",
      "-target",
      go.swiftTarget,
      "-DSKYDIVE_REQUIRE_AEC3",
      "-I",
      aec,
      "-Xlinker",
      path.join(aec, "libSkydiveAEC3.a"),
      "-Xlinker",
      "-lc++",
      "-package-name",
      "OpenSkydiveMacOS",
      ...swiftSources,
      "-o",
      output,
    ]);
  }
  await chmod(output, 0o755);
  await chmod(notices, 0o644);
  await run(process.platform === "darwin" ? "/usr/bin/python3" : "python3", [
    "-IB",
    path.join(desktop, "packaging/mac/package.py"),
    "--arch",
    target.slice("darwin-".length),
    "--verify-skydive",
    output,
  ]);
}

async function buildSkydivePrebuilt(directory) {
  if (process.platform !== "darwin" || !directory) {
    throw new Error(
      "--skydive-prebuilt requires macOS and an output directory",
    );
  }
  const root = path.resolve(directory);
  for (const arch of ["arm64", "x64"]) {
    const binary = arch === "arm64" ? SKYDIVE_EXECUTABLE : "linger-skydive-x64";
    await prepareSkydiveHelper("darwin-" + arch, path.join(root, binary), root);
  }
}

async function stageSkydiveHelper(target, go) {
  if (go.goos !== "darwin") return;
  const prebuilt = resolvePrebuiltDarwinHelper(target, "LINGER_MACOS_SKYDIVE");
  if (!prebuilt && process.platform !== "darwin") return;
  const bundleDir = path.join(
    desktop,
    "dist/skydive",
    target,
    SKYDIVE_APP_NAME,
  );
  const bundleContents = path.join(bundleDir, "Contents");
  const resourcesDir = path.join(bundleContents, "Resources");
  const output = path.join(bundleContents, "MacOS", SKYDIVE_EXECUTABLE);
  await prepareSkydiveHelper(target, output, resourcesDir, prebuilt);

  await copyFile(
    path.join(skydiveSourceDir, "Info.plist"),
    path.join(bundleContents, "Info.plist"),
  );
  await copyFile(skydiveIcon, path.join(resourcesDir, "linger-skydive.icns"));

  if (process.platform === "darwin") {
    await run("codesign", [
      "--force",
      "--deep",
      "--sign",
      "-",
      "--entitlements",
      skydiveEntitlements,
      bundleDir,
    ]);
  }
}

export async function buildTeamhubLauncher(target, outputPath) {
  const go = DAEMON_TARGETS[target];
  if (!go) throw new Error(`Unknown daemon target ${target}`);
  const resolvedOutput = path.resolve(outputPath);
  await run(
    "go",
    [
      "build",
      "-trimpath",
      "-buildvcs=false",
      "-ldflags",
      "-s -w",
      "-o",
      resolvedOutput,
      "./cmd/linger-teamhub-launcher",
    ],
    {
      cwd: localDaemon,
      env: {
        ...process.env,
        CGO_ENABLED: "0",
        GOOS: go.goos,
        GOARCH: go.goarch,
      },
    },
  ).catch((error) => {
    if (error?.code === "ENOENT") throw error;
    throw new Error(`Go build of the teamhub launcher for ${target} failed`);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] === "--skydive-prebuilt") {
    await buildSkydivePrebuilt(args[1]);
  } else {
    const targets = args.includes("--all")
      ? ALL_TARGETS
      : args.flatMap((arg, index) =>
          args[index - 1] === "--target" ? [arg] : [],
        );
    await buildDaemon(
      targets.length > 0 ? targets : [`${process.platform}-${process.arch}`],
    );
  }
}
