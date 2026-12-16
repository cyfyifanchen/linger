import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { MAX_ZIP_BYTES, readPluginZipEntries } from "./plugin-archive.js";
import { parsePluginBundle, PLUGIN_ID_PATTERN } from "./plugin-manifest.js";

import type { DesktopPluginImportResult } from "../shared/api.js";
import type { Logger } from "./log.js";

const NPM_INSTALL_TIMEOUT_MS = 180_000;

const BIN_FILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
export interface PluginNpmPackageItem {
  readonly npmPackage: string;
  readonly command: string;
}

export interface PluginNpmInstallContext {
  readonly pluginId: string;
  readonly npmPackage: string;
  readonly command: string;
  readonly packages?: readonly PluginNpmPackageItem[];
  readonly pluginDir: string;
}

export type PluginNpmPackageInstaller = (
  context: PluginNpmInstallContext,
) => Promise<void>;

export interface LocalPluginImporterHost {
  importZip(checkComputer: () => void): Promise<DesktopPluginImportResult>;
}

export interface LocalPluginImporterOptions {
  readonly daemonExecutable: () => Promise<string>;
  readonly pickZipFile: () => Promise<string | undefined>;
  readonly pluginsDir: string;
  readonly protect?: (directories: readonly string[]) => Promise<void>;
  readonly installNpmPackage?: PluginNpmPackageInstaller;
  readonly log?: Logger;
}

function hasLocalPluginBinary(pluginDir: string, command: string): boolean {
  if (path.isAbsolute(command)) {
    return existsSync(command);
  }
  const candidates =
    process.platform === "win32"
      ? [
          path.join(pluginDir, "bin", `${command}.exe`),
          path.join(pluginDir, "bin", `${command}.cmd`),
          path.join(pluginDir, "bin", command),
          path.join(
            pluginDir,
            "runtime",
            "node_modules",
            ".bin",
            `${command}.cmd`,
          ),
          path.join(
            pluginDir,
            "runtime",
            "node_modules",
            ".bin",
            `${command}.exe`,
          ),
          path.join(pluginDir, "runtime", "node_modules", ".bin", command),
        ]
      : [
          path.join(pluginDir, "bin", command),
          path.join(pluginDir, "runtime", "node_modules", ".bin", command),
        ];
  return candidates.some((candidate) => existsSync(candidate));
}

function findCommandOnPath(
  command: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (path.isAbsolute(command)) {
    return existsSync(command) ? command : undefined;
  }
  const rawPath = env.PATH ?? env.Path ?? "";
  const dirs = rawPath.split(path.delimiter).filter((dir) => dir.length > 0);
  if (process.platform !== "win32") {
    for (const extra of ["/opt/homebrew/bin", "/usr/local/bin"]) {
      if (!dirs.includes(extra) && existsSync(extra)) {
        dirs.push(extra);
      }
    }
  }
  const exts =
    process.platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, `${command}${ext}`);
      if (existsSync(full)) {
        return full;
      }
    }
  }
  return undefined;
}

function quoteWindowsCmdArg(value: string): string {
  return `"${value.replace(/"/gu, '""').replace(/%/gu, "%%")}"`;
}

function runPackageManagerCommand(
  program: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ readonly ok: boolean; readonly stderr: string }> {
  return new Promise((resolve) => {
    const isWinBatch =
      process.platform === "win32" && /\.(?:cmd|bat)$/iu.test(program);
    const spawnProgram = isWinBatch
      ? env.ComSpec || env.COMSPEC || "cmd.exe"
      : program;
    const spawnArgs = isWinBatch
      ? [
          "/d",
          "/s",
          "/c",
          `"${[program, ...args].map(quoteWindowsCmdArg).join(" ")}"`,
        ]
      : [...args];
    const child = spawn(spawnProgram, spawnArgs, {
      env,
      stdio: ["ignore", "ignore", "pipe"],
      shell: false,
      windowsHide: true,
      ...(isWinBatch ? { windowsVerbatimArguments: true } : {}),
    });
    const stderrChunks: Buffer[] = [];
    let settled = false;
    const finish = (ok: boolean, reason?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stderrText =
        reason ?? Buffer.concat(stderrChunks).toString("utf8").trim();
      resolve({ ok, stderr: stderrText.slice(-600) });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(false, "Package installation timed out.");
    }, NPM_INSTALL_TIMEOUT_MS);
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrChunks.length < 32) {
        stderrChunks.push(chunk);
      }
    });
    child.once("error", (err) => finish(false, err.message));
    child.once("close", (code) => finish(code === 0));
  });
}

export function createDefaultNpmPackageProvisioner(options: {
  readonly resolveEnv: () =>
    | Promise<Readonly<Record<string, string | undefined>>>
    | Readonly<Record<string, string | undefined>>;
  readonly log?: Logger;
}): PluginNpmPackageInstaller {
  return async (context) => {
    const { pluginId, pluginDir } = context;
    const requested =
      context.packages && context.packages.length > 0
        ? context.packages
        : [{ npmPackage: context.npmPackage, command: context.command }];

    const rawEnv = await options.resolveEnv();
    const missing = requested.filter(
      (item) =>
        !hasLocalPluginBinary(pluginDir, item.command) &&
        !findCommandOnPath(item.command, rawEnv),
    );
    if (missing.length === 0) {
      return;
    }

    const childEnv: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(rawEnv)) {
      if (typeof value !== "string") continue;
      if (
        ["http_proxy", "https_proxy", "all_proxy"].includes(key.toLowerCase())
      ) {
        const proxy = URL.parse(value);
        if (
          proxy?.hostname &&
          !proxy.username &&
          !proxy.password &&
          !proxy.search &&
          !proxy.hash &&
          (!proxy.pathname || proxy.pathname === "/") &&
          ["http:", "https:", "socks5:", "socks5h:"].includes(proxy.protocol)
        )
          childEnv[key] = value;
        continue;
      }
      if (
        [
          "path",
          "home",
          "userprofile",
          "systemroot",
          "localappdata",
          "appdata",
          "tmpdir",
          "tmp",
          "temp",
          "lang",
          "pathext",
          "windir",
          "comspec",
          "no_proxy",
        ].includes(key.toLowerCase())
      )
        childEnv[key] = value;
    }
    if (process.platform !== "win32") {
      const pathParts = (childEnv.PATH ?? "")
        .split(path.delimiter)
        .filter(Boolean);
      for (const extra of ["/opt/homebrew/bin", "/usr/local/bin"]) {
        if (!pathParts.includes(extra) && existsSync(extra)) {
          pathParts.push(extra);
        }
      }
      childEnv.PATH = pathParts.join(path.delimiter);
    }

    const packageSpecs = [...new Set(missing.map((item) => item.npmPackage))];
    for (const spec of packageSpecs) {
      if (
        !/@(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9a-z-]+(?:\.[0-9a-z-]+)*)?$/iu.test(
          spec,
        )
      )
        throw new Error(
          "Automatic installation requires an exact npm_package version, such as package@1.2.3.",
        );
    }
    const packageLabel = packageSpecs.join(", ");
    const stageDir = path.join(pluginDir, `.runtime.${randomUUID()}.tmp`);
    await mkdir(stageDir, { recursive: true, mode: 0o700 });
    try {
      const pkgManifest = {
        name: "linger-plugin-runtime",
        private: true,
      };
      await writeFile(
        path.join(stageDir, "package.json"),
        `${JSON.stringify(pkgManifest, null, 2)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      let installed = false;
      let lastError = "";

      const pnpmBin = findCommandOnPath("pnpm", childEnv);
      if (pnpmBin) {
        const pnpmArgs = [
          "add",
          "--prefer-offline",
          "--ignore-workspace",
          "--dir",
          stageDir,
          "--ignore-scripts",
          "--save-exact",
          "--",
          ...packageSpecs,
        ];
        const res = await runPackageManagerCommand(pnpmBin, pnpmArgs, childEnv);
        if (res.ok) {
          installed = true;
        } else {
          lastError = res.stderr;
          await rm(path.join(stageDir, "node_modules"), {
            recursive: true,
            force: true,
          }).catch(() => undefined);
        }
      }

      if (!installed) {
        const npmBin = findCommandOnPath("npm", childEnv);
        if (!npmBin) {
          throw new Error(
            `Node.js/npm was not found on PATH to install ${packageLabel}.`,
          );
        }
        const npmArgs = [
          "install",
          "--prefix",
          stageDir,
          "--no-audit",
          "--no-fund",
          "--loglevel=error",
          "--ignore-scripts",
          "--save-exact",
          "--",
          ...packageSpecs,
        ];
        const res = await runPackageManagerCommand(npmBin, npmArgs, childEnv);
        if (!res.ok) {
          throw new Error(
            res.stderr || `Failed to install ${packageLabel} with npm.`,
          );
        }
      }

      const binDir = path.join(stageDir, "node_modules", ".bin");
      for (const item of missing) {
        const expectedBins =
          process.platform === "win32"
            ? [
                path.join(binDir, `${item.command}.cmd`),
                path.join(binDir, `${item.command}.exe`),
                path.join(binDir, item.command),
              ]
            : [path.join(binDir, item.command)];
        if (!expectedBins.some((candidate) => existsSync(candidate))) {
          throw new Error(
            lastError ||
              `Package ${item.npmPackage} did not provide executable "${item.command}".`,
          );
        }
      }

      const targetRuntimeDir = path.join(pluginDir, "runtime");
      await rm(targetRuntimeDir, { recursive: true, force: true });
      await rename(stageDir, targetRuntimeDir);
      options.log?.info("local_plugin.runtime_provisioned", {
        plugin_id: pluginId,
        npm_package: packageLabel,
      });
    } catch (error) {
      await rm(stageDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
      throw error;
    }
  };
}

// Count flat manifests and reserved package directories, including concurrent
// imports. Hidden staging trees are never visible to the Computer.
const MAX_INSTALLED_PLUGINS = 32;

async function checkPluginCapacity(pluginsDir: string, additional: number) {
  const entries = await readdir(pluginsDir, { withFileTypes: true });
  const occupied = entries.filter((entry) =>
    entry.isDirectory()
      ? PLUGIN_ID_PATTERN.test(entry.name)
      : entry.isFile() && /\.(?:json|ya?ml)$/iu.test(entry.name),
  ).length;
  if (occupied + additional > MAX_INSTALLED_PLUGINS) {
    throw new Error(
      `This computer supports up to ${MAX_INSTALLED_PLUGINS} plugins. Uninstall one before importing another.`,
    );
  }
}

async function importPluginZipArchive(
  daemon: string,
  zipFilePath: string,
  pluginsDir: string,
  protect?: (directories: readonly string[]) => Promise<void>,
  installNpmPackage?: PluginNpmPackageInstaller,
  checkComputer?: () => void,
): Promise<{ readonly pluginId: string; readonly name: string }> {
  const fileStat = await lstat(zipFilePath);
  if (!fileStat.isFile() || fileStat.size > MAX_ZIP_BYTES) {
    throw new Error("Plugin archive must be a regular file up to 16 MiB.");
  }
  const archive = await readFile(zipFilePath);
  const entries = readPluginZipEntries(archive);
  const { manifest, bundledSkills, serialized } = await parsePluginBundle(
    entries,
    daemon,
  );

  await mkdir(pluginsDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(pluginsDir, 0o700);
  }
  const pluginDir = path.join(pluginsDir, manifest.id);
  const relative = path.relative(pluginsDir, pluginDir);
  if (relative !== manifest.id) {
    throw new Error("Resolved plugin directory escaped plugins root.");
  }

  const duplicate = () =>
    new Error(
      "A plugin with this ID already exists. Uninstall it before importing a replacement.",
    );
  if (
    ["", ".json", ".yaml", ".yml"].some((suffix) =>
      existsSync(pluginDir + suffix),
    )
  )
    throw duplicate();
  await checkPluginCapacity(pluginsDir, 1);
  const stagePluginDir = path.join(
    pluginsDir,
    `.import-${manifest.id}-${randomUUID()}.tmp`,
  );
  await mkdir(stagePluginDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(stagePluginDir, 0o700);
  }

  try {
    const bundledBins: Array<{ readonly name: string; readonly data: Buffer }> =
      [];
    for (const [entryKey, content] of entries) {
      if (!entryKey.startsWith("bin/")) continue;
      const subName = entryKey.slice(4);
      if (!BIN_FILE_NAME_PATTERN.test(subName)) {
        throw new Error(`Invalid bundled binary filename "${subName}".`);
      }
      bundledBins.push({ name: subName, data: content });
    }
    if (bundledBins.length > 0) {
      const binDir = path.join(stagePluginDir, "bin");
      await mkdir(binDir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") {
        await chmod(binDir, 0o700);
      }
      for (const binEntry of bundledBins) {
        const targetBin = path.join(binDir, binEntry.name);
        await writeFile(targetBin, binEntry.data, { mode: 0o700 });
        if (process.platform !== "win32") {
          await chmod(targetBin, 0o700);
        }
      }
    }

    if (bundledSkills.size > 0) {
      const skillsDir = path.join(stagePluginDir, "skills");
      await mkdir(skillsDir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") {
        await chmod(skillsDir, 0o700);
      }
      for (const [skillName, skillFiles] of bundledSkills) {
        const targetSkillDir = path.join(skillsDir, skillName);
        await mkdir(targetSkillDir, { recursive: true, mode: 0o700 });
        if (process.platform !== "win32") {
          await chmod(targetSkillDir, 0o700);
        }
        for (const [relPath, content] of skillFiles) {
          const destFile = path.join(targetSkillDir, ...relPath.split("/"));
          const relCheck = path.relative(targetSkillDir, destFile);
          if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
            throw new Error(
              `Bundled skill file "${relPath}" escaped skill root.`,
            );
          }
          await mkdir(path.dirname(destFile), {
            recursive: true,
            mode: 0o700,
          });
          const fileMode = relPath.startsWith("scripts/") ? 0o700 : 0o600;
          await writeFile(destFile, content, { mode: fileMode, flag: "wx" });
          if (process.platform !== "win32") {
            await chmod(destFile, fileMode);
          }
        }
      }
    }

    if (installNpmPackage) {
      const packagesToInstall: PluginNpmPackageItem[] = [];
      if (manifest.command && manifest.npm_package) {
        packagesToInstall.push({
          npmPackage: manifest.npm_package,
          command: manifest.command,
        });
      }
      for (const conn of manifest.connectors ?? []) {
        if (conn.transport === "stdio" && conn.command && conn.npm_package) {
          packagesToInstall.push({
            npmPackage: conn.npm_package,
            command: conn.command,
          });
        }
      }
      const missingPackages = packagesToInstall.filter(
        (item) => !hasLocalPluginBinary(stagePluginDir, item.command),
      );
      if (missingPackages.length > 0) {
        await installNpmPackage({
          pluginId: manifest.id,
          npmPackage: missingPackages[0]!.npmPackage,
          command: missingPackages[0]!.command,
          packages: missingPackages,
          pluginDir: stagePluginDir,
        });
      }
    }

    const stagedManifestPath = path.join(stagePluginDir, "manifest.json");
    await writeFile(stagedManifestPath, serialized, {
      encoding: "utf8",
      mode: 0o600,
    });
    if (process.platform !== "win32") {
      await chmod(stagedManifestPath, 0o600);
    }

    // Reserve the ID exclusively. Discovery only sees a completed package.
    try {
      await mkdir(pluginDir, { mode: 0o700 });
    } catch (error) {
      if (existsSync(pluginDir)) throw duplicate();
      throw error;
    }
    try {
      await checkPluginCapacity(pluginsDir, 0);
      for (const entry of await readdir(stagePluginDir)) {
        if (entry !== "manifest.json")
          await rename(
            path.join(stagePluginDir, entry),
            path.join(pluginDir, entry),
          );
      }
      if (protect) await protect([pluginsDir, pluginDir]);
      checkComputer?.();
      await rename(stagedManifestPath, path.join(pluginDir, "manifest.json"));
    } catch (error) {
      await rm(pluginDir, { recursive: true, force: true });
      throw error;
    }
    await rm(stagePluginDir, { recursive: true, force: true }).catch(
      () => undefined,
    );
  } catch (error) {
    await rm(stagePluginDir, { recursive: true, force: true }).catch(
      () => undefined,
    );
    throw error;
  }

  return { pluginId: manifest.id, name: manifest.name };
}

export class LocalPluginImporter implements LocalPluginImporterHost {
  readonly #daemonExecutable: () => Promise<string>;
  readonly #pickZipFile: () => Promise<string | undefined>;
  readonly #pluginsDir: string;
  readonly #protect:
    | ((directories: readonly string[]) => Promise<void>)
    | undefined;
  readonly #installNpmPackage: PluginNpmPackageInstaller | undefined;
  readonly #log: Logger | undefined;

  constructor(options: LocalPluginImporterOptions) {
    this.#daemonExecutable = options.daemonExecutable;
    this.#pickZipFile = options.pickZipFile;
    this.#pluginsDir = options.pluginsDir;
    this.#protect = options.protect;
    this.#installNpmPackage = options.installNpmPackage;
    this.#log = options.log;
  }

  async importZip(
    checkComputer?: () => void,
  ): Promise<DesktopPluginImportResult> {
    try {
      checkComputer?.();
      const selected = await this.#pickZipFile();
      if (!selected) {
        return { ok: false, canceled: true };
      }
      checkComputer?.();
      const imported = await importPluginZipArchive(
        await this.#daemonExecutable(),
        selected,
        this.#pluginsDir,
        this.#protect,
        this.#installNpmPackage,
        checkComputer,
      );
      this.#log?.info("local_plugin.imported", {
        plugin_id: imported.pluginId,
      });
      return {
        ok: true,
        pluginId: imported.pluginId,
        name: imported.name,
      };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Could not import plugin ZIP.";
      this.#log?.warn("local_plugin.import_failed", { error: message });
      return { ok: false, message };
    }
  }
}
