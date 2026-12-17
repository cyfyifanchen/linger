import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { extractArchiveFallback } from "@linger/local-installation/archive";
import {
  removeRetrying,
  renameRetrying,
} from "@linger/local-installation/fs-retry";
import {
  DENYLIST_SCHEMA,
  parseDenylistState,
  parseLocalReleaseDescriptor,
  parseReleasePointer,
  readJsonIfExists,
  resolveSafeHomePath,
  writeJsonAtomic,
  type BundleModuleId,
  type DenylistEntry,
  type DenylistState,
  type LocalReleaseDescriptor,
  type OptionalBundleModuleId,
  type ReleaseModuleEntry,
  type ReleasePointer,
} from "@linger/local-installation/release-descriptor";

import type { Module, ModuleContext } from "./modules.js";
import { compareVersions } from "./update-manifest.js";

export interface BundleStoreOptions {
  readonly home: string | (() => string);
  readonly seedDirectory?: string;
  readonly target?: string;
  /**
   * Optional predicate gating cold-start offline seed import (e.g. skip seed
   * import in Thin Client mode when connected to a remote server).
   */
  readonly shouldImportSeed?: () => Promise<boolean> | boolean;
}

export interface GcOptions {
  readonly nowMs?: number;
  readonly minAgeMs?: number;
}

export interface GcResult {
  readonly removedReleases: readonly string[];
  readonly removedModules: readonly string[];
  readonly removedNodeDeps: readonly string[];
}

export interface ArchiveSeedManifest {
  readonly schema: 1;
  readonly mode?: "archive";
  readonly appVersion: string;
  readonly channel: "stable" | "beta" | "canary";
  readonly target: string;
  readonly compat: LocalReleaseDescriptor["compat"];
  readonly infra: LocalReleaseDescriptor["infra"];
  readonly bundles: Readonly<
    Record<
      BundleModuleId | "node-native-deps",
      {
        readonly artifactId: string;
        readonly file: string;
        readonly sha256: string;
        readonly bytes: number;
        readonly inputHash?: string;
      }
    >
  >;
}

export interface ShellBaselineOptionalBundleEntry {
  readonly artifactId: string;
  readonly inputHash: string;
  readonly version?: string;
  readonly sha256?: string;
  readonly targetSha256?: Readonly<Record<string, string>>;
}

export interface ShellBaselineSeedManifest {
  readonly schema: 1;
  readonly mode: "shell-baseline";
  readonly appVersion: string;
  readonly channel: "stable" | "beta" | "canary";
  readonly compat: LocalReleaseDescriptor["compat"];
  readonly infra: {
    readonly node: string;
    readonly postgres?: string;
    readonly voiceTools?: string;
    readonly nodeDeps: string;
  };
  readonly bundles: Readonly<
    Record<
      BundleModuleId | "node-native-deps",
      {
        readonly artifactId: string;
        readonly inputHash: string;
      }
    >
  > & {
    readonly localmodels?: ShellBaselineOptionalBundleEntry;
    readonly "localmodels-python"?: ShellBaselineOptionalBundleEntry;
  };
}

export type SeedManifest = ArchiveSeedManifest | ShellBaselineSeedManifest;

export interface LocalmodelsDenylistEntry {
  readonly version: string;
  readonly sha256: string;
  readonly attempts: number;
  readonly permanent: boolean;
  readonly reason: string;
  readonly failedAt: string;
  readonly retryAfter?: string;
}

export interface LocalmodelsDenylistState {
  readonly schema: 1;
  readonly entries: readonly LocalmodelsDenylistEntry[];
}

export interface SignedManifestSnapshot {
  readonly rawBytes: Buffer;
  readonly signature: string;
}

const VERIFIED_MARKER = "verified.json";
const LOCALMODELS_ARCHIVE_FILE = "archive.tgz";
const LOCALMODELS_DENYLIST_FILE = "localmodels-denylist.json";
const LOCALMODELS_BACKOFF_BASE_MS = 5 * 60_000;
const LOCALMODELS_BACKOFF_MAX_MS = 6 * 60 * 60_000;
const LOCALMODELS_MAX_TRANSIENT_ATTEMPTS = 6;
const LOCALMODELS_MAX_DENYLIST_ENTRIES = 64;
const DEFAULT_GC_MIN_AGE_MS = 24 * 60 * 60_000;

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

async function extractTarZstArchive(
  archivePath: string,
  destinationDir: string,
): Promise<void> {
  await mkdir(destinationDir, { recursive: true, mode: 0o700 });
  await extractArchiveFallback(archivePath, destinationDir, { strip: 0 });
}

/**
 * Owns `<LINGER_HOME>/{infra,store,releases,state,downloads}` for V2 modular
 * releases: immutable content-addressed storage, crash-safe JSON pointers,
 * cold-start seed import, and reference-counted garbage collection.
 */
export class BundleStoreModule implements Module {
  readonly name = "BundleStore";
  readonly dependsOn = ["Config"];
  readonly #options: BundleStoreOptions;
  #ctx: ModuleContext | undefined;

  constructor(options: BundleStoreOptions) {
    this.#options = options;
  }

  get home(): string {
    const raw =
      typeof this.#options.home === "function"
        ? this.#options.home()
        : this.#options.home;
    return path.resolve(raw);
  }

  get stateDir(): string {
    return path.join(this.home, "state");
  }

  get releasesDir(): string {
    return path.join(this.home, "releases");
  }

  get storeDir(): string {
    return path.join(this.home, "store");
  }

  get infraDir(): string {
    return path.join(this.home, "infra");
  }

  get downloadsDir(): string {
    return path.join(this.home, "downloads");
  }

  get upgradeWriteFencePath(): string {
    return path.join(this.stateDir, "upgrade-write-fence");
  }

  async enableUpgradeWriteFence(appVersion: string): Promise<string> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    await writeJsonAtomic(this.upgradeWriteFencePath, {
      appVersion,
      createdAt: new Date().toISOString(),
    });
    this.#ctx?.log.info("bundle_store.write_fence_enabled", {
      appVersion,
      fenceFile: this.upgradeWriteFencePath,
    });
    return this.upgradeWriteFencePath;
  }

  async clearUpgradeWriteFence(): Promise<void> {
    const existed = existsSync(this.upgradeWriteFencePath);
    await rm(this.upgradeWriteFencePath, { force: true });
    if (existed) {
      this.#ctx?.log.info("bundle_store.write_fence_cleared", {
        fenceFile: this.upgradeWriteFencePath,
      });
    }
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    await mkdir(this.releasesDir, { recursive: true, mode: 0o700 });
    await mkdir(this.storeDir, { recursive: true, mode: 0o700 });
    await mkdir(this.infraDir, { recursive: true, mode: 0o700 });
    await mkdir(this.downloadsDir, { recursive: true, mode: 0o700 });

    // Crash recovery: preserve both `pending.json` and `upgrade-write-fence`
    // whenever a valid `pending.json` exists on startup so ReleaseOrchestrator
    // can stop any fenced process, restore `dbBackupFile` if needed, denylist
    // the interrupted release, and restore `current.json` BEFORE LocalServer
    // resumes. Only discard an orphaned fence (no valid `pending.json`) or a
    // corrupt unreadable `pending.json`.
    let hasInterruptedPending = false;
    try {
      const pending = await this.readPending();
      if (pending) {
        hasInterruptedPending = true;
        ctx.log.warn("bundle_store.interrupted_pending_detected", {
          appVersion: pending.appVersion,
          hasDbBackup: Boolean(pending.dbBackupFile),
          writeFenceActive: existsSync(this.upgradeWriteFencePath),
        });
      }
    } catch (error) {
      ctx.log.warn("bundle_store.discarded_corrupt_pending", {
        error: error instanceof Error ? error.message : String(error),
      });
      await rm(this.#pointerPath("pending"), { force: true });
    }

    if (!hasInterruptedPending && existsSync(this.upgradeWriteFencePath)) {
      ctx.log.warn("bundle_store.discarded_stale_write_fence", {
        fenceFile: this.upgradeWriteFencePath,
      });
      await rm(this.upgradeWriteFencePath, { force: true });
    }

    if (!hasInterruptedPending) {
      await this.ensureSeeded();
    }
  }

  /**
   * Idempotently ensures the local V2 store has a baseline release seeded from
   * `seedDirectory/seed-manifest.json` when running in local server mode.
   *
   * Imports when no `state/current.json` exists yet OR when the bundled Shell
   * seed version is strictly newer than the currently active release
   * (Shell upgrade). Never overwrites an equal or newer V2 release or a store
   * awaiting interrupted-pending crash recovery.
   */
  async ensureSeeded(): Promise<boolean> {
    if (existsSync(this.#pointerPath("pending"))) return false;
    const allowSeed = this.#options.shouldImportSeed
      ? await this.#options.shouldImportSeed()
      : true;
    if (!allowSeed || !this.#options.seedDirectory) return false;
    const seedManifestPath = path.join(
      this.#options.seedDirectory,
      "seed-manifest.json",
    );
    if (!existsSync(seedManifestPath)) return false;

    const seed = JSON.parse(
      await readFile(seedManifestPath, "utf8"),
    ) as SeedManifest;
    const current = await this.readCurrent();
    if (current && compareVersions(seed.appVersion, current.appVersion) <= 0) {
      return false;
    }

    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    await mkdir(this.releasesDir, { recursive: true, mode: 0o700 });
    await mkdir(this.storeDir, { recursive: true, mode: 0o700 });
    await mkdir(this.infraDir, { recursive: true, mode: 0o700 });
    await mkdir(this.downloadsDir, { recursive: true, mode: 0o700 });

    await this.importSeed(this.#options.seedDirectory);
    return true;
  }

  async stop(): Promise<void> {}

  #pointerPath(kind: "current" | "pending" | "previous"): string {
    return path.join(this.stateDir, `${kind}.json`);
  }

  #denylistPath(): string {
    return path.join(this.stateDir, "denylist.json");
  }

  #localmodelsDenylistPath(): string {
    return path.join(this.stateDir, LOCALMODELS_DENYLIST_FILE);
  }

  moduleDir(
    moduleId: BundleModuleId | OptionalBundleModuleId,
    artifactId: string,
  ): string {
    return path.join(this.storeDir, moduleId, artifactId);
  }

  moduleRelativePath(
    moduleId: BundleModuleId | OptionalBundleModuleId,
    artifactId: string,
  ): string {
    return `store/${moduleId}/${artifactId}`;
  }

  localmodelsArchivePath(
    moduleId: OptionalBundleModuleId,
    artifactId: string,
  ): string {
    return path.join(
      this.moduleDir(moduleId, artifactId),
      LOCALMODELS_ARCHIVE_FILE,
    );
  }

  async hasVerifiedLocalmodelsArchive(
    moduleId: OptionalBundleModuleId,
    artifactId: string,
    expectedSha256: string,
  ): Promise<boolean> {
    const dir = this.moduleDir(moduleId, artifactId);
    const markerPath = path.join(dir, VERIFIED_MARKER);
    const archivePath = path.join(dir, LOCALMODELS_ARCHIVE_FILE);
    if (!existsSync(archivePath)) return false;
    try {
      const raw = JSON.parse(await readFile(markerPath, "utf8")) as {
        artifactId?: string;
        sha256?: string;
        format?: string;
      };
      return (
        raw.artifactId === artifactId &&
        raw.sha256 === expectedSha256 &&
        raw.format === "tgz"
      );
    } catch {
      return false;
    }
  }

  async stageLocalmodelsArchive(
    moduleId: OptionalBundleModuleId,
    artifactId: string,
    archivePath: string,
    expectedSha256: string,
  ): Promise<string> {
    if (
      await this.hasVerifiedLocalmodelsArchive(
        moduleId,
        artifactId,
        expectedSha256,
      )
    ) {
      return this.localmodelsArchivePath(moduleId, artifactId);
    }
    const actualSha = await sha256File(archivePath);
    if (actualSha !== expectedSha256) {
      throw new Error(
        `Archive digest mismatch for ${moduleId}/${artifactId}: expected ${expectedSha256}, got ${actualSha}`,
      );
    }
    const finalDir = this.moduleDir(moduleId, artifactId);
    const stagingDir = `${finalDir}.staging-${process.pid}-${Date.now()}`;
    await mkdir(path.dirname(finalDir), { recursive: true, mode: 0o700 });
    await removeRetrying(stagingDir);
    try {
      await mkdir(stagingDir, { recursive: true, mode: 0o700 });
      await copyFile(
        archivePath,
        path.join(stagingDir, LOCALMODELS_ARCHIVE_FILE),
      );
      await writeJsonAtomic(path.join(stagingDir, VERIFIED_MARKER), {
        artifactId,
        sha256: expectedSha256,
        format: "tgz",
        verifiedAt: new Date().toISOString(),
      });
      await removeRetrying(finalDir);
      await renameRetrying(stagingDir, finalDir);
      return this.localmodelsArchivePath(moduleId, artifactId);
    } catch (error) {
      await removeRetrying(stagingDir).catch(() => undefined);
      throw error;
    }
  }

  nodeDepsDir(shortId: string): string {
    return path.join(this.infraDir, "node-deps", shortId);
  }

  nodeDepsRelativePath(shortId: string): string {
    return `infra/node-deps/${shortId}`;
  }

  async hasVerifiedModule(
    moduleId: BundleModuleId,
    artifactId: string,
    expectedSha256: string,
  ): Promise<boolean> {
    const markerPath = path.join(
      this.moduleDir(moduleId, artifactId),
      VERIFIED_MARKER,
    );
    try {
      const raw = JSON.parse(await readFile(markerPath, "utf8")) as {
        artifactId?: string;
        sha256?: string;
      };
      return raw.artifactId === artifactId && raw.sha256 === expectedSha256;
    } catch {
      return false;
    }
  }

  async hasVerifiedNodeDeps(
    shortId: string,
    expectedSha256?: string,
  ): Promise<boolean> {
    const markerPath = path.join(this.nodeDepsDir(shortId), VERIFIED_MARKER);
    try {
      const raw = JSON.parse(await readFile(markerPath, "utf8")) as {
        shortId?: string;
        sha256?: string;
      };
      if (raw.shortId !== shortId) return false;
      return expectedSha256 ? raw.sha256 === expectedSha256 : true;
    } catch {
      return false;
    }
  }

  async stageModuleArchive(
    moduleId: BundleModuleId,
    artifactId: string,
    archivePath: string,
    expectedSha256: string,
  ): Promise<string> {
    if (await this.hasVerifiedModule(moduleId, artifactId, expectedSha256)) {
      return this.moduleDir(moduleId, artifactId);
    }
    const actualSha = await sha256File(archivePath);
    if (actualSha !== expectedSha256) {
      throw new Error(
        `Archive digest mismatch for ${moduleId}/${artifactId}: expected ${expectedSha256}, got ${actualSha}`,
      );
    }
    const finalDir = this.moduleDir(moduleId, artifactId);
    const stagingDir = `${finalDir}.staging-${process.pid}-${Date.now()}`;
    await mkdir(path.dirname(finalDir), { recursive: true, mode: 0o700 });
    await rm(stagingDir, { recursive: true, force: true });
    try {
      await extractTarZstArchive(archivePath, stagingDir);
      await writeJsonAtomic(path.join(stagingDir, VERIFIED_MARKER), {
        artifactId,
        sha256: expectedSha256,
        verifiedAt: new Date().toISOString(),
      });
      await removeRetrying(finalDir);
      await renameRetrying(stagingDir, finalDir);
      return finalDir;
    } catch (error) {
      await removeRetrying(stagingDir).catch(() => undefined);
      throw error;
    }
  }

  async stageNodeDepsArchive(
    shortId: string,
    archivePath: string,
    expectedSha256: string,
  ): Promise<string> {
    if (await this.hasVerifiedNodeDeps(shortId, expectedSha256)) {
      return this.nodeDepsDir(shortId);
    }
    const actualSha = await sha256File(archivePath);
    if (actualSha !== expectedSha256) {
      throw new Error(
        `node-native-deps digest mismatch for ${shortId}: expected ${expectedSha256}, got ${actualSha}`,
      );
    }
    const finalDir = this.nodeDepsDir(shortId);
    const stagingDir = `${finalDir}.staging-${process.pid}-${Date.now()}`;
    await mkdir(path.dirname(finalDir), { recursive: true, mode: 0o700 });
    await removeRetrying(stagingDir);
    try {
      await extractTarZstArchive(archivePath, stagingDir);
      await writeJsonAtomic(path.join(stagingDir, VERIFIED_MARKER), {
        shortId,
        sha256: expectedSha256,
        verifiedAt: new Date().toISOString(),
      });
      await removeRetrying(finalDir);
      await renameRetrying(stagingDir, finalDir);
      return finalDir;
    } catch (error) {
      await removeRetrying(stagingDir).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Imports a bundled Shell seed into `<LINGER_HOME>` so new or Shell-upgraded
   * installations establish a V2 baseline immediately.
   *
   * Supports both zero-bloat `mode: "shell-baseline"` manifests (writes only
   * `release.json` + `state/current.json` with zero archive extraction) and
   * legacy offline archive seeds (`mode !== "shell-baseline"`).
   */
  async importSeed(seedDir: string): Promise<LocalReleaseDescriptor> {
    const manifestPath = path.join(seedDir, "seed-manifest.json");
    const seed = JSON.parse(
      await readFile(manifestPath, "utf8"),
    ) as SeedManifest;
    const moduleIds: readonly BundleModuleId[] = ["web", "backend"];
    const optionalModuleIds: readonly OptionalBundleModuleId[] = [
      "localmodels",
      "localmodels-python",
    ];

    const modules = {} as Record<BundleModuleId, ReleaseModuleEntry> & {
      localmodels?: ReleaseModuleEntry;
      "localmodels-python"?: ReleaseModuleEntry;
    };
    let infra: LocalReleaseDescriptor["infra"];

    if (seed.mode === "shell-baseline") {
      infra = {
        node: seed.infra.node,
        postgres: seed.infra.postgres ?? "bundled",
        voiceTools: seed.infra.voiceTools ?? "bundled",
        nodeDeps: seed.infra.nodeDeps,
      };
      for (const mod of moduleIds) {
        const entry = seed.bundles[mod];
        const sentinelSha = createHash("sha256")
          .update(`shell-baseline:${mod}:${entry.inputHash}`)
          .digest("hex");
        modules[mod] = {
          artifactId: entry.artifactId,
          originAppVersion: seed.appVersion,
          sha256: sentinelSha,
          path: `shell/${mod}`,
          inputHash: entry.inputHash,
          source: "shell",
        };
      }
      const target = this.#options.target;
      for (const mod of optionalModuleIds) {
        const entry = seed.bundles[mod];
        if (!entry) continue;
        const resolvedSha =
          entry.sha256 ??
          (target ? entry.targetSha256?.[target] : undefined) ??
          createHash("sha256")
            .update(`shell-baseline:${mod}:${entry.inputHash}`)
            .digest("hex");
        const resolvedVersion = entry.version;
        modules[mod] = {
          artifactId: entry.artifactId,
          originAppVersion: seed.appVersion,
          sha256: resolvedSha,
          path: `shell/${mod}`,
          inputHash: entry.inputHash,
          source: "shell",
          ...(resolvedVersion ? { version: resolvedVersion } : {}),
        };
      }
    } else {
      const nodeDepsEntry = seed.bundles["node-native-deps"];
      const nodeDepsShortId = path.basename(seed.infra.nodeDeps);
      await this.stageNodeDepsArchive(
        nodeDepsShortId,
        path.join(seedDir, nodeDepsEntry.file),
        nodeDepsEntry.sha256,
      );
      infra = seed.infra;
      for (const mod of moduleIds) {
        const entry = seed.bundles[mod];
        await this.stageModuleArchive(
          mod,
          entry.artifactId,
          path.join(seedDir, entry.file),
          entry.sha256,
        );
        modules[mod] = {
          artifactId: entry.artifactId,
          originAppVersion: seed.appVersion,
          sha256: entry.sha256,
          path: this.moduleRelativePath(mod, entry.artifactId),
          ...(entry.inputHash ? { inputHash: entry.inputHash } : {}),
          source: "store",
        };
      }
    }

    const descriptor: LocalReleaseDescriptor = {
      schema: 1,
      appVersion: seed.appVersion,
      channel: seed.channel,
      installedAt: new Date().toISOString(),
      source: "shell-seed",
      compat: seed.compat,
      infra,
      modules,
    };
    await this.writeReleaseDescriptor(descriptor);
    const now = new Date().toISOString();
    await writeJsonAtomic(this.#pointerPath("current"), {
      appVersion: seed.appVersion,
      releaseFile: `releases/${seed.appVersion}/release.json`,
      updatedAt: now,
      confirmedAt: now,
    } satisfies ReleasePointer);
    this.#ctx?.log.info("bundle_store.seed_imported", {
      appVersion: seed.appVersion,
      mode: seed.mode ?? "archive",
    });
    return descriptor;
  }

  async writeReleaseDescriptor(
    descriptor: LocalReleaseDescriptor,
  ): Promise<string> {
    const validated = parseLocalReleaseDescriptor(descriptor);
    const relFile = `releases/${validated.appVersion}/release.json`;
    const absFile = resolveSafeHomePath(this.home, relFile);
    await writeJsonAtomic(absFile, validated);
    return relFile;
  }

  async writeSignedManifestSnapshot(
    appVersion: string,
    rawBytes: Buffer,
    signature: string,
  ): Promise<void> {
    const dir = resolveSafeHomePath(this.home, `releases/${appVersion}`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const manifestTmp = path.join(
      dir,
      `app-manifest.json.tmp-${process.pid}-${Date.now()}`,
    );
    const sigTmp = path.join(
      dir,
      `app-manifest.json.sig.tmp-${process.pid}-${Date.now()}`,
    );
    await writeFile(manifestTmp, rawBytes, { mode: 0o600 });
    await renameRetrying(manifestTmp, path.join(dir, "app-manifest.json"));
    await writeFile(sigTmp, `${signature.trim()}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await renameRetrying(sigTmp, path.join(dir, "app-manifest.json.sig"));
  }

  async readSignedManifestSnapshot(
    appVersion: string,
  ): Promise<SignedManifestSnapshot | undefined> {
    const dir = resolveSafeHomePath(this.home, `releases/${appVersion}`);
    const manifestPath = path.join(dir, "app-manifest.json");
    const sigPath = path.join(dir, "app-manifest.json.sig");
    if (!existsSync(manifestPath) || !existsSync(sigPath)) return undefined;
    try {
      const [rawBytes, sigText] = await Promise.all([
        readFile(manifestPath),
        readFile(sigPath, "utf8"),
      ]);
      const signature = sigText.trim();
      if (rawBytes.length === 0 || !signature) return undefined;
      return { rawBytes, signature };
    } catch {
      return undefined;
    }
  }

  async readRelease(
    appVersion: string,
  ): Promise<LocalReleaseDescriptor | undefined> {
    const file = path.join(this.releasesDir, appVersion, "release.json");
    return readJsonIfExists(file, parseLocalReleaseDescriptor);
  }

  async readCurrent(): Promise<ReleasePointer | undefined> {
    return readJsonIfExists(this.#pointerPath("current"), parseReleasePointer);
  }

  async readPending(): Promise<ReleasePointer | undefined> {
    return readJsonIfExists(this.#pointerPath("pending"), parseReleasePointer);
  }

  async readPrevious(): Promise<ReleasePointer | undefined> {
    return readJsonIfExists(this.#pointerPath("previous"), parseReleasePointer);
  }

  async currentRelease(): Promise<LocalReleaseDescriptor | undefined> {
    const ptr = await this.readCurrent();
    if (!ptr) return undefined;
    return readJsonIfExists(
      resolveSafeHomePath(this.home, ptr.releaseFile),
      parseLocalReleaseDescriptor,
    );
  }

  /**
   * Returns the `linger-computer-daemon` executable inside the active V2
   * `backend` bundle when present on disk, or `undefined` to fall back to the
   * Shell-bundled daemon binary.
   */
  async currentDaemonExecutable(
    platform: NodeJS.Platform = process.platform,
  ): Promise<string | undefined> {
    const release = await this.currentRelease().catch(() => undefined);
    if (!release || release.modules.backend.source === "shell") {
      return undefined;
    }
    const binaryName =
      platform === "win32"
        ? "linger-computer-daemon.exe"
        : "linger-computer-daemon";
    try {
      const backendDir = resolveSafeHomePath(
        this.home,
        release.modules.backend.path,
      );
      const candidate = path.join(backendDir, "computer-daemon", binaryName);
      return existsSync(candidate) ? candidate : undefined;
    } catch {
      return undefined;
    }
  }

  async beginPending(pointer: ReleasePointer): Promise<void> {
    const validated = parseReleasePointer(pointer);
    await writeJsonAtomic(this.#pointerPath("pending"), validated);
  }

  async clearPending(): Promise<void> {
    await rm(this.#pointerPath("pending"), { force: true });
  }

  /**
   * Crash-safe pointer promotion:
   *   1. Save existing `current.json` to `previous.json`
   *   2. Atomically replace `current.json` with `pending.json` (+ confirmedAt)
   *   3. Remove `pending.json`
   */
  async commitPending(): Promise<ReleasePointer> {
    const pending = await this.readPending();
    if (!pending) {
      throw new Error("No pending release to commit");
    }
    const existingCurrent = await this.readCurrent();
    if (existingCurrent && existingCurrent.appVersion !== pending.appVersion) {
      await writeJsonAtomic(this.#pointerPath("previous"), existingCurrent);
    }
    const confirmed: ReleasePointer = {
      ...pending,
      confirmedAt: new Date().toISOString(),
    };
    await writeJsonAtomic(this.#pointerPath("current"), confirmed);
    await rm(this.#pointerPath("pending"), { force: true });
    return confirmed;
  }

  /**
   * Rolls back a failed release and records it in `denylist.json`.
   * - If `failedVersion` failed BEFORE commit (`current.json !== failedVersion`),
   *   `current.json` already points to the last healthy release; only `pending.json`
   *   is discarded so we never double-downgrade to `previous.json`.
   * - If `failedVersion` failed AFTER commit (`current.json === failedVersion`,
   *   e.g. post-commit crash watchdog), restores `previous.json` into `current.json`.
   */
  async rollbackToPrevious(
    failedVersion: string,
    stage: DenylistEntry["stage"],
    reason: string,
    options: {
      readonly keepPending?: boolean;
      readonly skipDenylist?: boolean;
    } = {},
  ): Promise<ReleasePointer | undefined> {
    if (!options.skipDenylist) {
      await this.addDenylist({
        appVersion: failedVersion,
        failedAt: new Date().toISOString(),
        stage,
        reason,
      });
    }
    if (!options.keepPending) {
      await rm(this.#pointerPath("pending"), { force: true });
    }
    const current = await this.readCurrent();
    if (current && current.appVersion !== failedVersion) {
      return current;
    }
    const previous = await this.readPrevious();
    if (previous) {
      await writeJsonAtomic(this.#pointerPath("current"), {
        ...previous,
        updatedAt: new Date().toISOString(),
      } satisfies ReleasePointer);
    }
    return previous;
  }

  async readDenylist(): Promise<DenylistState> {
    return (
      (await readJsonIfExists(this.#denylistPath(), parseDenylistState)) ?? {
        schema: DENYLIST_SCHEMA,
        entries: [],
      }
    );
  }

  async isDenylisted(appVersion: string): Promise<boolean> {
    const list = await this.readDenylist();
    return list.entries.some((entry) => entry.appVersion === appVersion);
  }

  async addDenylist(entry: DenylistEntry): Promise<void> {
    const existing = await this.readDenylist();
    const filtered = existing.entries.filter(
      (item) => item.appVersion !== entry.appVersion,
    );
    await writeJsonAtomic(this.#denylistPath(), {
      schema: DENYLIST_SCHEMA,
      entries: [...filtered, entry],
    } satisfies DenylistState);
  }

  async readLocalmodelsDenylist(): Promise<LocalmodelsDenylistState> {
    const file = this.#localmodelsDenylistPath();
    if (!existsSync(file)) return { schema: 1, entries: [] };
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as {
        schema?: unknown;
        entries?: unknown;
      };
      if (parsed.schema !== 1 || !Array.isArray(parsed.entries)) {
        return { schema: 1, entries: [] };
      }
      const entries: LocalmodelsDenylistEntry[] = [];
      for (const raw of parsed.entries) {
        if (
          raw &&
          typeof raw === "object" &&
          typeof (raw as { version?: unknown }).version === "string" &&
          typeof (raw as { sha256?: unknown }).sha256 === "string" &&
          typeof (raw as { attempts?: unknown }).attempts === "number" &&
          typeof (raw as { permanent?: unknown }).permanent === "boolean" &&
          typeof (raw as { reason?: unknown }).reason === "string" &&
          typeof (raw as { failedAt?: unknown }).failedAt === "string"
        ) {
          const item = raw as LocalmodelsDenylistEntry;
          entries.push({
            version: item.version,
            sha256: item.sha256.toLowerCase(),
            attempts: item.attempts,
            permanent: item.permanent,
            reason: item.reason,
            failedAt: item.failedAt,
            ...(typeof item.retryAfter === "string"
              ? { retryAfter: item.retryAfter }
              : {}),
          });
        }
      }
      return { schema: 1, entries };
    } catch {
      return { schema: 1, entries: [] };
    }
  }

  async isLocalmodelsBlocked(
    version: string,
    sha256: string,
    nowMs = Date.now(),
  ): Promise<boolean> {
    const normalizedSha = sha256.toLowerCase();
    const list = await this.readLocalmodelsDenylist();
    const entry = list.entries.find(
      (item) => item.version === version && item.sha256 === normalizedSha,
    );
    if (!entry) return false;
    if (entry.permanent) return true;
    if (!entry.retryAfter) return false;
    const retryMs = Date.parse(entry.retryAfter);
    return Number.isFinite(retryMs) && nowMs < retryMs;
  }

  async recordLocalmodelsFailure(options: {
    readonly version: string;
    readonly sha256: string;
    readonly reason: string;
    readonly permanent?: boolean;
    readonly nowMs?: number;
  }): Promise<LocalmodelsDenylistEntry> {
    const nowMs = options.nowMs ?? Date.now();
    const normalizedSha = options.sha256.toLowerCase();
    const existing = await this.readLocalmodelsDenylist();
    const prior = existing.entries.find(
      (item) =>
        item.version === options.version && item.sha256 === normalizedSha,
    );
    const attempts = (prior?.attempts ?? 0) + 1;
    const permanent =
      Boolean(options.permanent) ||
      Boolean(prior?.permanent) ||
      attempts >= LOCALMODELS_MAX_TRANSIENT_ATTEMPTS;
    const delayMs = Math.min(
      LOCALMODELS_BACKOFF_BASE_MS * 2 ** Math.min(attempts - 1, 8),
      LOCALMODELS_BACKOFF_MAX_MS,
    );
    const nextEntry: LocalmodelsDenylistEntry = {
      version: options.version,
      sha256: normalizedSha,
      attempts,
      permanent,
      reason: options.reason.slice(0, 500),
      failedAt: new Date(nowMs).toISOString(),
      ...(permanent
        ? {}
        : { retryAfter: new Date(nowMs + delayMs).toISOString() }),
    };
    const filtered = existing.entries.filter(
      (item) =>
        !(item.version === options.version && item.sha256 === normalizedSha),
    );
    const entries = [...filtered, nextEntry].slice(
      -LOCALMODELS_MAX_DENYLIST_ENTRIES,
    );
    await writeJsonAtomic(this.#localmodelsDenylistPath(), {
      schema: 1,
      entries,
    } satisfies LocalmodelsDenylistState);
    return nextEntry;
  }

  async clearLocalmodelsFailure(
    version: string,
    sha256: string,
  ): Promise<void> {
    const normalizedSha = sha256.toLowerCase();
    const existing = await this.readLocalmodelsDenylist();
    const filtered = existing.entries.filter(
      (item) => !(item.version === version && item.sha256 === normalizedSha),
    );
    if (filtered.length === existing.entries.length) return;
    await writeJsonAtomic(this.#localmodelsDenylistPath(), {
      schema: 1,
      entries: filtered,
    } satisfies LocalmodelsDenylistState);
  }

  /**
   * Reference-counted garbage collection: protects `current`, `previous`, and
   * `pending` release descriptors plus their referenced store/infra directories.
   */
  async gc(options: GcOptions = {}): Promise<GcResult> {
    const nowMs = options.nowMs ?? Date.now();
    const minAgeMs = options.minAgeMs ?? DEFAULT_GC_MIN_AGE_MS;

    const pointers = [
      await this.readCurrent(),
      await this.readPrevious(),
      await this.readPending(),
    ].filter((p): p is ReleasePointer => p !== undefined);

    const pinnedReleases = new Set<string>();
    const pinnedModules = new Set<string>();
    const pinnedNodeDeps = new Set<string>();

    for (const ptr of pointers) {
      pinnedReleases.add(ptr.appVersion);
      const desc = await readJsonIfExists(
        resolveSafeHomePath(this.home, ptr.releaseFile),
        parseLocalReleaseDescriptor,
      ).catch(() => undefined);
      if (!desc) continue;
      pinnedNodeDeps.add(path.basename(desc.infra.nodeDeps));
      for (const [modId, mod] of Object.entries(desc.modules)) {
        if (!mod || mod.source === "shell") continue;
        pinnedModules.add(`${modId}/${mod.artifactId}`);
      }
    }

    const isOldEnough = async (dirPath: string): Promise<boolean> => {
      try {
        const info = await stat(dirPath);
        return nowMs - info.mtimeMs >= minAgeMs;
      } catch {
        return false;
      }
    };

    const removedReleases: string[] = [];
    for (const version of await readdir(this.releasesDir).catch(() => [])) {
      if (pinnedReleases.has(version)) continue;
      const full = path.join(this.releasesDir, version);
      if (!(await isOldEnough(full))) continue;
      await rm(full, { recursive: true, force: true }).catch(() => undefined);
      removedReleases.push(version);
    }

    const removedModules: string[] = [];
    for (const modId of await readdir(this.storeDir).catch(() => [])) {
      const modRoot = path.join(this.storeDir, modId);
      for (const artifactId of await readdir(modRoot).catch(() => [])) {
        const key = `${modId}/${artifactId}`;
        if (pinnedModules.has(key)) continue;
        const full = path.join(modRoot, artifactId);
        if (!(await isOldEnough(full))) continue;
        await rm(full, { recursive: true, force: true }).catch(() => undefined);
        removedModules.push(key);
      }
    }

    const removedNodeDeps: string[] = [];
    const nodeDepsRoot = path.join(this.infraDir, "node-deps");
    for (const shortId of await readdir(nodeDepsRoot).catch(() => [])) {
      if (pinnedNodeDeps.has(shortId)) continue;
      const full = path.join(nodeDepsRoot, shortId);
      if (!(await isOldEnough(full))) continue;
      await rm(full, { recursive: true, force: true }).catch(() => undefined);
      removedNodeDeps.push(shortId);
    }

    return { removedReleases, removedModules, removedNodeDeps };
  }
}
