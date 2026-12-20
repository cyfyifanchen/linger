import { execFileSync } from "node:child_process";
import { constants, existsSync, statSync } from "node:fs";
import {
  access,
  chmod,
  lstat,
  mkdtemp,
  readdir,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  isDirectRun,
  runPackagedInstallerPiSmoke,
} from "./desktop-smoke-helpers.mjs";

export function resolvePosixPackagePaths(target, packageRoot) {
  if (target === "darwin-arm64" || target === "darwin-x64") {
    return {
      appExecutable: join(packageRoot, "Contents", "MacOS", "Linger"),
      daemon: join(
        packageRoot,
        "Contents",
        "Resources",
        "computer",
        "linger-computer-daemon",
      ),
      windowShare: join(
        packageRoot,
        "Contents",
        "Resources",
        "computer",
        "LingerWindowShare.app",
        "Contents",
        "MacOS",
        "linger-window-share",
      ),
      skydiveApp: join(
        packageRoot,
        "Contents",
        "Resources",
        "skydive",
        "LingerSkydive.app",
      ),
      node: join(
        packageRoot,
        "Contents",
        "Resources",
        "runtime",
        "bin",
        "node",
      ),
      installer: join(
        packageRoot,
        "Contents",
        "Resources",
        "app",
        "dist",
        "installer",
        "installer.js",
      ),
      bundledPi: join(
        packageRoot,
        "Contents",
        "Resources",
        "cli",
        "computer-tools",
        "bin",
        "pi",
      ),
      extension: join(
        packageRoot,
        "Contents",
        "Resources",
        "cli",
        "computer-tools",
        "extensions",
        "pi-mcp.mjs",
      ),
      cuaDriverApp: join(
        packageRoot,
        "Contents",
        "Resources",
        "cli",
        "computer-tools",
        "cua",
        "CuaDriver.app",
      ),
    };
  }
  if (target === "linux-x64") {
    return {
      appExecutable: join(packageRoot, "linger"),
      daemon: join(
        packageRoot,
        "resources",
        "computer",
        "linger-computer-daemon",
      ),
      node: join(packageRoot, "resources", "runtime", "bin", "node"),
      installer: join(
        packageRoot,
        "resources",
        "app",
        "dist",
        "installer",
        "installer.js",
      ),
      bundledPi: join(
        packageRoot,
        "resources",
        "cli",
        "computer-tools",
        "bin",
        "pi",
      ),
      extension: join(
        packageRoot,
        "resources",
        "cli",
        "computer-tools",
        "extensions",
        "pi-mcp.mjs",
      ),
    };
  }
  throw new Error(`Unsupported POSIX desktop target: ${String(target)}`);
}

export async function verifyPosixPackageFiles(target, packageRoot) {
  const paths = resolvePosixPackagePaths(target, packageRoot);
  const executables = ["appExecutable", "daemon", "node", "bundledPi"];
  if (target === "darwin-arm64" || target === "darwin-x64") {
    executables.push("windowShare");
  }
  const files = ["installer", "extension"];

  for (const label of executables) {
    const filePath = paths[label];
    let info;
    try {
      info = await stat(filePath);
    } catch {
      throw new Error(
        `Missing required packaged binary (${label}): ${filePath}`,
      );
    }
    if (!info.isFile()) {
      throw new Error(
        `Expected packaged binary (${label}) to be a regular file: ${filePath}`,
      );
    }
    try {
      await access(filePath, constants.X_OK);
    } catch {
      throw new Error(
        `Packaged binary (${label}) is not executable: ${filePath}`,
      );
    }
  }

  for (const label of files) {
    const filePath = paths[label];
    let info;
    try {
      info = await stat(filePath);
    } catch {
      throw new Error(`Missing required packaged file (${label}): ${filePath}`);
    }
    if (!info.isFile()) {
      throw new Error(
        `Expected packaged file (${label}) to be a regular file: ${filePath}`,
      );
    }
    await access(filePath, constants.F_OK);
  }

  return paths;
}

function runVerifyCommand(exec, command, args) {
  try {
    exec(command, args, { stdio: "pipe", encoding: "utf8" });
  } catch (error) {
    const stderr = typeof error?.stderr === "string" ? error.stderr.trim() : "";
    const stdout = typeof error?.stdout === "string" ? error.stdout.trim() : "";
    const detail = stderr || stdout || error?.message || String(error);
    throw new Error(
      `macOS signature check failed (${command} ${args.join(" ")}): ${detail}`,
      { cause: error },
    );
  }
}

export function verifyMacSignature(
  appPath,
  { dmgPath, requireNotarized = false, execFileSync: exec = execFileSync } = {},
) {
  const paths = resolvePosixPackagePaths("darwin-arm64", appPath);
  const windowShareApp = join(
    appPath,
    "Contents",
    "Resources",
    "computer",
    "LingerWindowShare.app",
  );
  const targets = [appPath, paths.daemon, windowShareApp, paths.node];
  if (existsSync(paths.cuaDriverApp)) {
    targets.push(paths.cuaDriverApp);
  }
  if (existsSync(paths.skydiveApp)) {
    targets.push(paths.skydiveApp);
  }
  for (const target of targets) {
    runVerifyCommand(exec, "codesign", ["--verify", "--strict", target]);
  }
  if (requireNotarized) {
    const codeResourcesPath = join(appPath, "Contents", "CodeResources");
    let ticketStat;
    try {
      ticketStat = statSync(codeResourcesPath);
    } catch {
      throw new Error(
        `Missing stapled notarization ticket at ${codeResourcesPath}`,
      );
    }
    if (!ticketStat.isFile() || ticketStat.size <= 0) {
      throw new Error(
        `Stapled notarization ticket at ${codeResourcesPath} is empty or not a regular file`,
      );
    }
    runVerifyCommand(exec, "xcrun", ["stapler", "validate", appPath]);
    if (dmgPath) {
      runVerifyCommand(exec, "xcrun", ["stapler", "validate", dmgPath]);
    }
    runVerifyCommand(exec, "spctl", [
      "--assess",
      "--type",
      "execute",
      "--verbose=2",
      appPath,
    ]);
  }
}

async function makeTreeWritable(entryPath) {
  let info;
  try {
    info = await lstat(entryPath);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  // Never follow symlinks so external targets are never chmodded.
  if (info.isSymbolicLink() || !info.isDirectory()) return;
  await chmod(entryPath, 0o700).catch((error) => {
    if (error?.code !== "ENOENT") throw error;
  });
  let entries;
  try {
    entries = await readdir(entryPath);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  for (const name of entries) {
    await makeTreeWritable(join(entryPath, name));
  }
}

// Restores directory write bits before removing a smoke home so sealed
// read-only toolkit trees (for example localmodels 0555/0444) unlink cleanly.
export async function removeSmokeHome(dir) {
  await makeTreeWritable(dir);
  await rm(dir, { recursive: true, force: true });
}

async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      target: { type: "string" },
      "package-root": { type: "string" },
      dmg: { type: "string" },
      home: { type: "string" },
      "verify-codesign": { type: "boolean", default: false },
      "require-notarized": { type: "boolean", default: false },
    },
    strict: true,
  });

  const target = values.target;
  if (
    target !== "darwin-arm64" &&
    target !== "darwin-x64" &&
    target !== "linux-x64"
  ) {
    throw new Error(
      `Expected --target darwin-arm64, darwin-x64, or linux-x64, got ${String(target)}`,
    );
  }
  if (!values["package-root"]) {
    throw new Error("Expected --package-root <dir>");
  }
  const packageRoot = resolve(values["package-root"]);
  const dmgPath = values.dmg ? resolve(values.dmg) : undefined;

  const filesStart = performance.now();
  const paths = await verifyPosixPackageFiles(target, packageRoot);
  console.log(
    JSON.stringify({
      phase: "package_files",
      target,
      result: "passed",
      elapsed_ms: Math.round(performance.now() - filesStart),
    }),
  );

  if (
    (target === "darwin-arm64" || target === "darwin-x64") &&
    (values["verify-codesign"] || values["require-notarized"])
  ) {
    const sigStart = performance.now();
    const requireNotarized = Boolean(values["require-notarized"]);
    verifyMacSignature(packageRoot, { dmgPath, requireNotarized });
    console.log(
      JSON.stringify({
        phase: "macos_signature",
        notarized: requireNotarized,
        result: "passed",
        elapsed_ms: Math.round(performance.now() - sigStart),
      }),
    );
  }

  const ownedHome = !values.home;
  const home = values.home
    ? resolve(values.home)
    : await mkdtemp(join(tmpdir(), "linger-posix-smoke-"));
  const platform =
    target === "darwin-arm64" || target === "darwin-x64" ? "darwin" : "linux";
  try {
    await runPackagedInstallerPiSmoke({
      nodeExecutable: paths.node,
      installerEntry: paths.installer,
      home,
      bundledPi: paths.bundledPi,
      extension: paths.extension,
      platform,
    });
  } finally {
    if (ownedHome) {
      await removeSmokeHome(home);
    }
  }
}

if (isDirectRun(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.message ?? String(error));
    process.exitCode = 1;
  });
}
