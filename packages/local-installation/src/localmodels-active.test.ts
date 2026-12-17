import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", { spy: true });
import { tarCommand } from "./archive.js";
import {
  ACTIVE_KIT_MANIFEST_KIND_APP_V3,
  ACTIVE_KIT_RECORD_SCHEMA,
  BUNDLED_KIT_RECORD_SCHEMA,
  DEFAULT_DESKTOP_UPDATE_PUBLIC_KEY_SPKI_BASE64,
  DEFAULT_KIT_PUBLIC_KEY_ID,
  DEFAULT_KIT_PUBLIC_KEY_SPKI_BASE64,
  KitManifestError,
  MAX_ACTIVE_KIT_FILE_BYTES,
  MAX_TOOL_MANIFEST_BYTES,
  MINIMUM_RUNTIME_BASELINES,
  activeKitFilePath,
  allowedChannelsForBaseline,
  allowedChannelsForPolicy,
  bundledKitFilePath,
  compareKitVersion,
  currentKitTarget,
  isChannelAllowedForBaseline,
  isChannelAllowedForPolicy,
  isInRollout,
  isKitCompatibilityError,
  localmodelsToolsRoot,
  normalizeKitChannel,
  parseEd25519SpkiBase64,
  productionKitPublicKeys,
  readVerifiedActiveKit,
  refreshBundledKitRecordIfPresent,
  resolveConfiguredKitChannel,
  resolveEffectiveToolSource,
  rolloutBucketFor,
  verifyAndValidateLocalmodelsManifest,
  verifyDesktopAppManifestLocalmodels,
  verifyLocalmodelsManifestV2,
  writeActiveKitRecord,
  type ActiveKitRecord,
} from "./localmodels-active.js";
import { localmodelsComputerTool } from "./localmodels-computer.js";
import {
  ensureLocalmodelsTool,
  installedPinnedTool,
  pinnedToolSource,
  type LocalmodelsToolSource,
} from "./localmodels-tool.js";
import { REGION_SCHEMA, regionFile } from "./region.js";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

const tempRoots: string[] = [];

async function reopenDirectories(dir: string): Promise<void> {
  await chmod(dir, 0o700);
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      await reopenDirectories(path.join(dir, entry.name));
    }
  }
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    tempRoots.splice(0).map(async (dir) => {
      if (process.platform !== "win32" && existsSync(dir)) {
        await reopenDirectories(dir).catch(() => undefined);
      }
      await rm(dir, { recursive: true, force: true });
    }),
  );
});

async function makeTempHome(prefix = "linger-active-kit-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  await mkdir(path.dirname(regionFile(dir)), { recursive: true });
  await writeFile(
    regionFile(dir),
    JSON.stringify({
      schema: REGION_SCHEMA,
      region: "global",
      resolved_at: new Date().toISOString(),
      method: "probe",
    }),
  );
  return dir;
}

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function deriveTestSigner(
  keyId: string,
  seedHex: string,
): {
  keyId: string;
  priv: KeyObject;
  pub: KeyObject;
  publicKeys: Record<string, KeyObject>;
  sign: (raw: string) => string;
} {
  const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  const priv = createPrivateKey({
    key: Buffer.concat([pkcs8Prefix, Buffer.from(seedHex, "hex")]),
    format: "der",
    type: "pkcs8",
  });
  const pub = createPublicKey(priv.export({ format: "pem", type: "pkcs8" }));
  return {
    keyId,
    priv,
    pub,
    publicKeys: { [keyId]: pub },
    sign: (raw: string) =>
      cryptoSign(null, Buffer.from(raw, "utf8"), priv).toString("base64"),
  };
}

async function createInstalledKitDir(
  toolsRoot: string,
  shaHex: string,
  version: string,
  sourceCommit: string,
): Promise<{
  kitDir: string;
  python: string;
  moduleDir: string;
  manifestSha256: string;
  toolSource: LocalmodelsToolSource;
}> {
  const kitDir = path.join(toolsRoot, shaHex);
  const pythonRel =
    process.platform === "win32" ? "python/python.exe" : "python/bin/python3";
  const moduleRel = "modules";
  const python = path.join(kitDir, ...pythonRel.split("/"));
  const moduleDir = path.join(kitDir, moduleRel);
  await mkdir(path.dirname(python), { recursive: true });
  await mkdir(path.join(moduleDir, "localmodels"), { recursive: true });

  const pythonBody = "#!/bin/sh\necho ok\n";
  const initBody = "# localmodels\n";
  await writeFile(python, pythonBody, { mode: 0o700 });
  await writeFile(path.join(moduleDir, "localmodels", "__init__.py"), initBody);
  await writeFile(
    path.join(kitDir, "package.json"),
    JSON.stringify({ name: "@simplex/localmodels", version }),
  );
  const toolManifest = {
    schemaVersion: 1,
    platform: process.platform,
    arch: process.arch,
    sourceCommit,
    python: pythonRel,
    moduleDir: moduleRel,
    assets: {
      [pythonRel]: sha256Hex(pythonBody),
      "modules/localmodels/__init__.py": sha256Hex(initBody),
    },
  };
  const toolJsonRaw = JSON.stringify(toolManifest);
  const manifestSha256 = sha256Hex(toolJsonRaw);
  await writeFile(path.join(kitDir, "tool.json"), toolJsonRaw, { mode: 0o600 });

  const target = currentKitTarget();
  return {
    kitDir,
    python,
    moduleDir,
    manifestSha256,
    toolSource: {
      url: `https://downloads.example.com/kits/${version}/${target}.tgz`,
      sha256: shaHex,
      bytes: 102400,
      version,
      sourceCommit,
      manifestSha256,
      runtimeBaselines: {
        claude: "2.1.282",
        codex: "0.166.0",
        pi: "1.2.0",
      },
    },
  };
}

async function packKitArchive(
  tempParent: string,
  version: string,
  sourceCommit: string,
): Promise<{
  archiveBytes: Buffer;
  toolSource: LocalmodelsToolSource;
}> {
  const stage = path.join(tempParent, `pack-${sourceCommit.slice(0, 8)}`);
  const pkgRoot = path.join(stage, "package");
  const pythonRel =
    process.platform === "win32" ? "python/python.exe" : "python/bin/python3";
  const pythonBody = `#!/bin/sh\necho ${version}\n`;
  const initBody = `# ${version}\n`;
  await mkdir(path.join(pkgRoot, path.dirname(pythonRel)), { recursive: true });
  await mkdir(path.join(pkgRoot, "modules", "localmodels"), {
    recursive: true,
  });
  await writeFile(path.join(pkgRoot, ...pythonRel.split("/")), pythonBody, {
    mode: 0o700,
  });
  await writeFile(
    path.join(pkgRoot, "modules", "localmodels", "__init__.py"),
    initBody,
  );
  await writeFile(
    path.join(pkgRoot, "package.json"),
    JSON.stringify({ name: "@simplex/localmodels", version }),
  );
  const toolJsonRaw = JSON.stringify({
    schemaVersion: 1,
    platform: process.platform,
    arch: process.arch,
    sourceCommit,
    python: pythonRel,
    moduleDir: "modules",
    assets: {
      [pythonRel]: sha256Hex(pythonBody),
      "modules/localmodels/__init__.py": sha256Hex(initBody),
    },
  });
  await writeFile(path.join(pkgRoot, "tool.json"), toolJsonRaw);
  const archivePath = path.join(stage, "kit.tgz");
  execFileSync(tarCommand(), ["-czf", archivePath, "-C", stage, "package"]);
  const archiveBytes = await readFile(archivePath);
  const sha = sha256Hex(archiveBytes);
  const target = currentKitTarget();
  return {
    archiveBytes,
    toolSource: {
      url: `https://downloads.example.com/kits/${version}/${target}.tgz`,
      sha256: sha,
      bytes: archiveBytes.length,
      version,
      sourceCommit,
      manifestSha256: sha256Hex(toolJsonRaw),
      runtimeBaselines: {
        claude: "2.1.282",
        codex: "0.166.0",
        pi: "1.2.0",
      },
    },
  };
}

function buildSignedManifestRaw(
  signer: ReturnType<typeof deriveTestSigner>,
  opts: {
    channel: "next" | "stable";
    version: string;
    npmVersion: string;
    sha256: string;
    sourceCommit: string;
    manifestSha256: string;
    minLingerVersion?: string;
    maxLingerVersion?: string | null;
    minDaemonVersion?: string;
    bytes?: number;
  },
): { manifestRaw: string; signature: string } {
  const target = currentKitTarget();
  const doc = {
    schema: 2,
    keyId: signer.keyId,
    channel: opts.channel,
    sequence: 115,
    publishedAt: "2026-12-06T00:00:00Z",
    version: opts.version,
    npmVersion: opts.npmVersion,
    sourceCommit: opts.sourceCommit,
    compatibility: {
      cliContract: "3.1",
      archiveLayout: "npm-package-v1",
      minLingerVersion: opts.minLingerVersion ?? "0.2.2",
      maxLingerVersion: opts.maxLingerVersion ?? null,
      minDaemonVersion: opts.minDaemonVersion ?? "0.79.0",
      kitPythonMinor: "3.12",
      maxCatalogModels: 256,
      diskSchemas: {
        runtimeIndex: "localmodels.runtime-index/v1",
        libraryStatus: "localmodels.library-status/v1",
        libraryJob: "localmodels.library-job/v1",
        speechStatus: "localmodels.speech-status/v1",
        ttsStatus: "localmodels.tts-status/v1",
      },
      httpContracts: {
        speechSidecar: 1,
        ttsSidecar: 1,
      },
    },
    capabilities: {
      library: "2.1",
      speech: "1.1",
      tts: "1.0",
    },
    rollout: {
      percent: 100,
      salt: opts.version,
    },
    runtimeVersions: {
      claude: "2.1.290",
      codex: "0.170.0",
      pi: "1.3.0",
    },
    runtimeBaselines: {
      claude: "2.1.282",
      codex: "0.166.0",
      pi: "1.2.0",
    },
    kits: {
      [target]: {
        url: `https://downloads.example.com/kits/${opts.version}/${target}.tgz`,
        sha256: opts.sha256,
        bytes: opts.bytes ?? 102400,
        sourceCommit: opts.sourceCommit,
        manifestSha256: opts.manifestSha256,
      },
    },
  };
  const manifestRaw = `${JSON.stringify(doc, null, 2)}\n`;
  return { manifestRaw, signature: signer.sign(manifestRaw) };
}

describe("localmodels Schema v2 shared manifest vectors", () => {
  it("matches contracts/fixtures/localmodels-manifest-vectors.json byte-for-byte", async () => {
    const fixturePath = path.join(
      repoRoot,
      "contracts",
      "fixtures",
      "localmodels-manifest-vectors.json",
    );
    const fixture = JSON.parse(await readFile(fixturePath, "utf8")) as {
      productionKeyId: string;
      productionPublicKeySpkiBase64: string;
      keys: Record<string, string>;
      manifestCases: Array<{
        name: string;
        manifestRaw: string;
        signature: string;
        options: {
          target: string;
          lingerVersion?: string;
          daemonVersion?: string;
          allowMissingLingerVersion?: boolean;
          allowMissingDaemonVersion?: boolean;
          maxCatalogModelsCap?: number;
          minimumRuntimeBaselines?: Record<string, string>;
        };
        expectOk: boolean;
        expectErrorCode?: string;
        expectCompatibilityError?: boolean;
        expectVersion?: string;
        expectSha256?: string;
      }>;
      versionCases: Array<{ a: string; b: string; expectCompare: number }>;
      channelCases: Array<{
        channel: string;
        candidateVersion: string;
        baselineVersion: string;
        configuredChannel?: string;
        expectAllowed: boolean;
      }>;
      rolloutCases: Array<{
        computerId: string;
        salt: string;
        percent: number;
        expectBucket: number;
        expectIncluded: boolean;
      }>;
    };

    expect(DEFAULT_KIT_PUBLIC_KEY_ID).toBe(fixture.productionKeyId);
    expect(DEFAULT_KIT_PUBLIC_KEY_SPKI_BASE64).toBe(
      fixture.productionPublicKeySpkiBase64,
    );
    expect(
      productionKitPublicKeys()[DEFAULT_KIT_PUBLIC_KEY_ID]?.asymmetricKeyType,
    ).toBe("ed25519");

    const publicKeys: Record<string, KeyObject> = {};
    for (const [id, spki] of Object.entries(fixture.keys)) {
      publicKeys[id] = parseEd25519SpkiBase64(spki);
    }

    for (const tc of fixture.manifestCases) {
      if (tc.expectOk) {
        const { manifest, kit } = verifyAndValidateLocalmodelsManifest(
          tc.manifestRaw,
          tc.signature,
          { ...tc.options, publicKeys },
        );
        expect(manifest.version, tc.name).toBe(tc.expectVersion);
        expect(kit.sha256, tc.name).toBe(tc.expectSha256);
      } else {
        let caught: unknown;
        try {
          verifyAndValidateLocalmodelsManifest(tc.manifestRaw, tc.signature, {
            ...tc.options,
            publicKeys,
          });
        } catch (err) {
          caught = err;
        }
        expect(caught, tc.name).toBeInstanceOf(KitManifestError);
        expect((caught as KitManifestError).code, tc.name).toBe(
          tc.expectErrorCode,
        );
        expect(isKitCompatibilityError(caught), tc.name).toBe(
          tc.expectCompatibilityError,
        );
      }
    }

    for (const tc of fixture.versionCases) {
      expect(compareKitVersion(tc.a, tc.b), `${tc.a} vs ${tc.b}`).toBe(
        tc.expectCompare,
      );
    }

    for (const tc of fixture.channelCases) {
      const label = `${tc.channel} ${tc.candidateVersion} over ${tc.baselineVersion} (policy=${tc.configuredChannel ?? "default"})`;
      expect(
        isChannelAllowedForPolicy(
          tc.channel,
          tc.candidateVersion,
          tc.baselineVersion,
          tc.configuredChannel,
        ),
        label,
      ).toBe(tc.expectAllowed);
      if (tc.configuredChannel === undefined) {
        expect(
          isChannelAllowedForBaseline(
            tc.channel,
            tc.candidateVersion,
            tc.baselineVersion,
          ),
          label,
        ).toBe(tc.expectAllowed);
      }
    }

    for (const tc of fixture.rolloutCases) {
      expect(rolloutBucketFor(tc.computerId, tc.salt)).toBe(tc.expectBucket);
      expect(
        isInRollout(tc.computerId, { percent: tc.percent, salt: tc.salt }),
      ).toBe(tc.expectIncluded);
    }

    // Empty explicit publicKeys map must fail closed.
    const first = fixture.manifestCases[0]!;
    expect(() =>
      verifyLocalmodelsManifestV2(first.manifestRaw, first.signature, {
        publicKeys: {},
      }),
    ).toThrow(KitManifestError);

    expect(allowedChannelsForBaseline("0.1.0")).toEqual(["stable"]);
    expect(allowedChannelsForBaseline("0.2.0")).toEqual(["stable"]);
    expect(allowedChannelsForBaseline("0.1.0.dev112")).toEqual(["stable"]);
    expect(allowedChannelsForBaseline("0.2.0rc4")).toEqual(["stable"]);
    expect(allowedChannelsForBaseline("")).toEqual(["stable"]);
    expect(allowedChannelsForBaseline(undefined)).toEqual(["stable"]);

    expect(allowedChannelsForPolicy(undefined)).toEqual(["stable"]);
    expect(allowedChannelsForPolicy("stable")).toEqual(["stable"]);
    expect(allowedChannelsForPolicy("unknown")).toEqual(["stable"]);
    expect(allowedChannelsForPolicy("next")).toEqual(["next", "stable"]);
    expect(allowedChannelsForPolicy("beta")).toEqual(["next", "stable"]);
    expect(allowedChannelsForPolicy("canary")).toEqual(["next", "stable"]);

    expect(normalizeKitChannel("beta")).toBe("next");
    expect(normalizeKitChannel("CANARY")).toBe("next");
    expect(normalizeKitChannel("next")).toBe("next");
    expect(normalizeKitChannel("stable")).toBe("stable");
    expect(normalizeKitChannel("bogus")).toBeUndefined();

    expect(resolveConfiguredKitChannel(undefined, {})).toBe("stable");
    expect(resolveConfiguredKitChannel("beta", {})).toBe("next");
    expect(resolveConfiguredKitChannel("canary", {})).toBe("next");
    expect(
      resolveConfiguredKitChannel("stable", {
        LINGER_UPDATE_CHANNEL: "beta",
      }),
    ).toBe("next");
    expect(
      resolveConfiguredKitChannel("canary", {
        LINGER_LOCALMODELS_UPDATE_CHANNEL: "stable",
        LINGER_UPDATE_CHANNEL: "canary",
      }),
    ).toBe("stable");
    expect(
      resolveConfiguredKitChannel("stable", {
        LINGER_LOCALMODELS_UPDATE_CHANNEL: "next",
      }),
    ).toBe("next");
    expect(
      resolveConfiguredKitChannel("invalid", {
        LINGER_LOCALMODELS_UPDATE_CHANNEL: "invalid",
        LINGER_UPDATE_CHANNEL: "invalid",
      }),
    ).toBe("stable");
    expect(
      resolveConfiguredKitChannel("next", {
        LINGER_LOCALMODELS_UPDATE_CHANNEL: "bogus",
        LINGER_UPDATE_CHANNEL: "canary",
      }),
    ).toBe("stable");
    expect(
      resolveConfiguredKitChannel("next", {
        LINGER_UPDATE_CHANNEL: "bogus",
      }),
    ).toBe("stable");
  });

  it("keeps MINIMUM_RUNTIME_BASELINES aligned with Go native.MinimumVersions", async () => {
    const goVersionFile = await readFile(
      path.join(
        repoRoot,
        "apps",
        "computer",
        "local-daemon",
        "internal",
        "provider",
        "native",
        "version.go",
      ),
      "utf8",
    );
    for (const [runtimeName, expected] of Object.entries(
      MINIMUM_RUNTIME_BASELINES,
    )) {
      const match = new RegExp(`"${runtimeName}"\\s*:\\s*"([^"]+)"`).exec(
        goVersionFile,
      );
      expect(match?.[1], `Go MinimumVersions[${runtimeName}]`).toBe(expected);
    }
  });

  it("rejects minDaemonVersion above @linger/computer version and leaves unknown Daemon to Go Daemon", async () => {
    const computerPkg = JSON.parse(
      await readFile(
        path.join(repoRoot, "apps", "computer", "package.json"),
        "utf8",
      ),
    ) as { version: string };
    const [daemonMajor, daemonMinor] = computerPkg.version
      .split(".")
      .map((part) => Number.parseInt(part, 10));
    expect(
      compareKitVersion(computerPkg.version, "0.79.0"),
    ).toBeGreaterThanOrEqual(0);
    const higherDaemonVersion = `${daemonMajor}.${(daemonMinor ?? 0) + 1}.0`;
    const signer = deriveTestSigner("test-daemon-ver", "66".repeat(32));
    const { manifestRaw, signature } = buildSignedManifestRaw(signer, {
      channel: "next",
      version: "0.1.0.dev115",
      npmVersion: "0.1.0-dev.115",
      sha256: "b".repeat(64),
      sourceCommit: "a".repeat(40),
      manifestSha256: "c".repeat(64),
      minDaemonVersion: higherDaemonVersion,
    });

    // A caller that knows the running Daemon rejects the kit itself.
    let caught: unknown;
    try {
      verifyAndValidateLocalmodelsManifest(manifestRaw, signature, {
        publicKeys: signer.publicKeys,
        lingerVersion: "0.2.5",
        daemonVersion: computerPkg.version,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(KitManifestError);
    expect((caught as KitManifestError).code).toBe(
      "incompatible_daemon_version",
    );

    // Direct manifest verification fails closed when daemonVersion is omitted.
    expect(() =>
      verifyAndValidateLocalmodelsManifest(manifestRaw, signature, {
        publicKeys: signer.publicKeys,
        lingerVersion: "0.2.5",
      }),
    ).toThrow(/current Daemon version is missing/);

    // Explicit allowMissingDaemonVersion defers minDaemonVersion to Go Daemon.
    const deferred = verifyAndValidateLocalmodelsManifest(
      manifestRaw,
      signature,
      {
        publicKeys: signer.publicKeys,
        lingerVersion: "0.2.5",
        allowMissingDaemonVersion: true,
      },
    );
    expect(deferred.manifest.version).toBe("0.1.0.dev115");
  });

  it("defers minDaemonVersion in resolveEffectiveToolSource without inventing a running Daemon version", async () => {
    const home = await makeTempHome("linger-defer-daemon-");
    const toolsRoot = localmodelsToolsRoot(home);
    const signer = deriveTestSigner("test-ts-defer-daemon", "67".repeat(32));
    const bundled = await createInstalledKitDir(
      toolsRoot,
      "1".repeat(64),
      "0.1.0.dev112",
      "a".repeat(40),
    );
    const active = await createInstalledKitDir(
      toolsRoot,
      "2".repeat(64),
      "0.1.0.dev115",
      "b".repeat(40),
    );
    const { manifestRaw, signature } = buildSignedManifestRaw(signer, {
      channel: "next",
      version: "0.1.0.dev115",
      npmVersion: "0.1.0-dev.115",
      sha256: "2".repeat(64),
      sourceCommit: "b".repeat(40),
      manifestSha256: active.manifestSha256,
      minDaemonVersion: "9.9.0",
    });
    await writeActiveKitRecord(toolsRoot, {
      schema: ACTIVE_KIT_RECORD_SCHEMA,
      manifestRaw,
      signature,
      target: currentKitTarget(),
      kitDir: active.kitDir,
      updatedAt: "2026-12-06T01:02:03Z",
    });

    // Without daemonVersion, TS resolves active.json and lets Go Daemon enforce minDaemonVersion.
    const deferred = await resolveEffectiveToolSource(
      home,
      bundled.toolSource,
      {
        publicKeys: signer.publicKeys,
        lingerVersion: "0.2.5",
        updateChannel: "next",
        retireStale: true,
      },
    );
    expect(deferred.origin).toBe("active");

    // Passing explicit allowMissingDaemonVersion: false overrides the default
    // deferral and fails closed without retiring active.json when daemonVersion is missing.
    const strictMissingDaemon = await resolveEffectiveToolSource(
      home,
      bundled.toolSource,
      {
        publicKeys: signer.publicKeys,
        lingerVersion: "0.2.5",
        updateChannel: "next",
        allowMissingDaemonVersion: false,
        retireStale: true,
      },
    );
    expect(strictMissingDaemon.origin).toBe("bundled");
    expect(strictMissingDaemon.retiredStale).toBe(false);
    expect(strictMissingDaemon.reason).toBe("active_incompatible");
    expect(existsSync(activeKitFilePath(toolsRoot))).toBe(true);

    // With explicit daemonVersion below minDaemonVersion, TS rejects and retires it.
    const rejected = await resolveEffectiveToolSource(
      home,
      bundled.toolSource,
      {
        publicKeys: signer.publicKeys,
        lingerVersion: "0.2.5",
        daemonVersion: "0.79.0",
        updateChannel: "next",
        retireStale: true,
      },
    );
    expect(rejected.origin).toBe("bundled");
    expect(rejected.retiredStale).toBe(true);
    expect(rejected.reason).toBe("active_incompatible");
  });
});

describe("active.json verification, precedence, and lifecycle reconciliation", () => {
  it("writes/reads verified active.json with 0600 permissions and rejects tamper/traversal/symlink", async () => {
    const home = await makeTempHome();
    const toolsRoot = localmodelsToolsRoot(home);
    const signer = deriveTestSigner("test-ts-active", "33".repeat(32));
    const shaHex = "b".repeat(64);
    const commit = "a".repeat(40);
    const installed = await createInstalledKitDir(
      toolsRoot,
      shaHex,
      "0.1.0.dev115",
      commit,
    );
    const { manifestRaw, signature } = buildSignedManifestRaw(signer, {
      channel: "next",
      version: "0.1.0.dev115",
      npmVersion: "0.1.0-dev.115",
      sha256: shaHex,
      sourceCommit: commit,
      manifestSha256: installed.manifestSha256,
    });
    const record: ActiveKitRecord = {
      schema: ACTIVE_KIT_RECORD_SCHEMA,
      manifestRaw,
      signature,
      target: currentKitTarget(),
      kitDir: installed.kitDir,
      updatedAt: "2026-12-06T01:02:03Z",
    };
    await writeActiveKitRecord(toolsRoot, record);

    if (process.platform !== "win32") {
      const info = await stat(activeKitFilePath(toolsRoot));
      expect(info.mode & 0o777).toBe(0o600);
    }

    const verified = await readVerifiedActiveKit(toolsRoot, {
      publicKeys: signer.publicKeys,
      lingerVersion: "0.2.5",
      daemonVersion: "0.79.0",
    });
    expect(verified?.python).toBe(installed.python);
    expect(verified?.moduleDir).toBe(installed.moduleDir);
    expect(verified?.toolSource.version).toBe("0.1.0.dev115");

    // Traversal rejected on write.
    await expect(
      writeActiveKitRecord(toolsRoot, {
        ...record,
        kitDir: path.join(toolsRoot, "..", shaHex),
      }),
    ).rejects.toThrow(/clean absolute|escapes/);

    // Symlinked kit directory rejected on read.
    if (process.platform !== "win32") {
      const symSha = "d".repeat(64);
      const outside = await mkdtemp(path.join(os.tmpdir(), "linger-outside-"));
      tempRoots.push(outside);
      const realOutside = await createInstalledKitDir(
        outside,
        symSha,
        "0.1.0.dev116",
        commit,
      );
      const symKitDir = path.join(toolsRoot, symSha);
      await symlink(realOutside.kitDir, symKitDir);
      const symSigned = buildSignedManifestRaw(signer, {
        channel: "next",
        version: "0.1.0.dev116",
        npmVersion: "0.1.0-dev.116",
        sha256: symSha,
        sourceCommit: commit,
        manifestSha256: realOutside.manifestSha256,
      });
      await writeActiveKitRecord(toolsRoot, {
        schema: ACTIVE_KIT_RECORD_SCHEMA,
        manifestRaw: symSigned.manifestRaw,
        signature: symSigned.signature,
        target: currentKitTarget(),
        kitDir: symKitDir,
        updatedAt: "2026-12-06T01:02:03Z",
      });
      await expect(
        readVerifiedActiveKit(toolsRoot, {
          publicKeys: signer.publicKeys,
          lingerVersion: "0.2.5",
          daemonVersion: "0.79.0",
        }),
      ).rejects.toThrow(/non-symlink/);
    }

    // Tampered tool.json rejected.
    await writeActiveKitRecord(toolsRoot, record);
    await writeFile(
      path.join(installed.kitDir, "tool.json"),
      JSON.stringify({ tampered: true }),
      { mode: 0o600 },
    );
    await expect(
      readVerifiedActiveKit(toolsRoot, {
        publicKeys: signer.publicKeys,
        lingerVersion: "0.2.5",
        daemonVersion: "0.79.0",
      }),
    ).rejects.toThrow(/sha256 mismatch/);
  });

  it("enforces active > bundled precedence, channel gating, and stale retirement", async () => {
    const home = await makeTempHome();
    const toolsRoot = localmodelsToolsRoot(home);
    const signer = deriveTestSigner("test-ts-prec", "44".repeat(32));
    const commitOld = "1".repeat(40);
    const commitNew = "2".repeat(40);
    const bundledSha = "3".repeat(64);
    const activeSha = "4".repeat(64);

    const bundled = await createInstalledKitDir(
      toolsRoot,
      bundledSha,
      "0.1.0.dev112",
      commitOld,
    );
    const active = await createInstalledKitDir(
      toolsRoot,
      activeSha,
      "0.1.0.dev115",
      commitNew,
    );
    const { manifestRaw, signature } = buildSignedManifestRaw(signer, {
      channel: "next",
      version: "0.1.0.dev115",
      npmVersion: "0.1.0-dev.115",
      sha256: activeSha,
      sourceCommit: commitNew,
      manifestSha256: active.manifestSha256,
      minLingerVersion: "0.2.2",
    });
    await writeActiveKitRecord(toolsRoot, {
      schema: ACTIVE_KIT_RECORD_SCHEMA,
      manifestRaw,
      signature,
      target: currentKitTarget(),
      kitDir: active.kitDir,
      updatedAt: "2026-12-06T01:02:03Z",
    });

    // 1. Unsolicited next active kit on default stable policy is rejected even over a .devN baseline.
    const resDefaultRejected = await resolveEffectiveToolSource(
      home,
      bundled.toolSource,
      {
        publicKeys: signer.publicKeys,
        lingerVersion: "0.2.5",
        retireStale: false,
      },
    );
    expect(resDefaultRejected.origin).toBe("bundled");
    expect(resDefaultRejected.reason).toBe("active_channel_disallowed");
    expect(existsSync(activeKitFilePath(toolsRoot))).toBe(true);

    // 2. Opted-in next policy (Desktop beta/canary or LINGER_LOCALMODELS_UPDATE_CHANNEL=next) selects active.
    const resActive = await resolveEffectiveToolSource(
      home,
      bundled.toolSource,
      {
        publicKeys: signer.publicKeys,
        lingerVersion: "0.2.5",
        updateChannel: "beta",
        retireStale: true,
      },
    );
    expect(resActive.origin).toBe("active");
    expect(resActive.source?.sha256).toBe(activeSha);

    // 3. installedPinnedTool & localmodelsComputerTool pick active kit when updateChannel opts into next.
    const pinned = await installedPinnedTool(home, bundled.toolSource, {
      lingerVersion: "0.2.5",
      publicKeys: signer.publicKeys,
      updateChannel: "canary",
    });
    expect(pinned?.python).toBe(active.python);

    // 2b. Missing lingerVersion fails closed without retiring active.json unless explicitly allowed.
    const missingLinger = await resolveEffectiveToolSource(
      home,
      bundled.toolSource,
      {
        publicKeys: signer.publicKeys,
        retireStale: true,
      },
    );
    expect(missingLinger.origin).toBe("bundled");
    expect(missingLinger.retiredStale).toBe(false);
    expect(missingLinger.reason).toBe("active_incompatible");
    expect(existsSync(activeKitFilePath(toolsRoot))).toBe(true);

    const compTool = await localmodelsComputerTool(home, bundled.toolSource, {
      lingerVersion: "0.2.5",
      updateChannel: "next",
      publicKeys: signer.publicKeys,
    });
    expect(compTool?.python).toBe(active.python);
    expect(compTool?.moduleDirectory).toBe(active.moduleDir);

    // 4. Formal 0.2.0 baseline also accepts opted-in next active kit when Desktop is beta/canary.
    const formalBaseline: LocalmodelsToolSource = {
      ...bundled.toolSource,
      version: "0.2.0",
    };
    const nextOverFormal = await createInstalledKitDir(
      toolsRoot,
      "7".repeat(64),
      "0.2.1rc1",
      commitNew,
    );
    const nextOverFormalManifest = buildSignedManifestRaw(signer, {
      channel: "next",
      version: "0.2.1rc1",
      npmVersion: "0.2.1-rc.1",
      sha256: "7".repeat(64),
      sourceCommit: commitNew,
      manifestSha256: nextOverFormal.manifestSha256,
      minLingerVersion: "0.2.2",
    });
    await writeActiveKitRecord(toolsRoot, {
      schema: ACTIVE_KIT_RECORD_SCHEMA,
      manifestRaw: nextOverFormalManifest.manifestRaw,
      signature: nextOverFormalManifest.signature,
      target: currentKitTarget(),
      kitDir: nextOverFormal.kitDir,
      updatedAt: "2026-12-06T01:02:03Z",
    });
    const resNextOverFormal = await resolveEffectiveToolSource(
      home,
      formalBaseline,
      {
        publicKeys: signer.publicKeys,
        lingerVersion: "0.2.5",
        updateChannel: "beta",
        retireStale: true,
      },
    );
    expect(resNextOverFormal.origin).toBe("active");
    expect(resNextOverFormal.source?.version).toBe("0.2.1rc1");

    // 5. Switching back to default stable policy rejects non-explicit next active kit and retires active.json.
    const resChannel = await resolveEffectiveToolSource(home, formalBaseline, {
      publicKeys: signer.publicKeys,
      lingerVersion: "0.2.5",
      retireStale: true,
    });
    expect(resChannel.origin).toBe("bundled");
    expect(resChannel.retiredStale).toBe(true);
    expect(resChannel.reason).toBe("active_channel_disallowed");
    expect(existsSync(activeKitFilePath(toolsRoot))).toBe(false);

    // 6a. Explicit empty string requestedChannel ("") in active.json is accepted as omitted/unset (Go parity).
    await writeFile(
      activeKitFilePath(toolsRoot),
      JSON.stringify({
        schema: ACTIVE_KIT_RECORD_SCHEMA,
        manifestRaw: nextOverFormalManifest.manifestRaw,
        signature: nextOverFormalManifest.signature,
        target: currentKitTarget(),
        kitDir: nextOverFormal.kitDir,
        updatedAt: "2026-12-06T01:02:03Z",
        requestedChannel: "",
      }),
      { mode: 0o600 },
    );
    const verifiedEmptyRequested = await readVerifiedActiveKit(toolsRoot, {
      publicKeys: signer.publicKeys,
      lingerVersion: "0.2.5",
      daemonVersion: "0.79.0",
    });
    expect(verifiedEmptyRequested?.record.requestedChannel).toBeUndefined();
    const resEmptyRequestedBeta = await resolveEffectiveToolSource(
      home,
      formalBaseline,
      {
        publicKeys: signer.publicKeys,
        lingerVersion: "0.2.5",
        updateChannel: "beta",
        retireStale: false,
      },
    );
    expect(resEmptyRequestedBeta.origin).toBe("active");
    expect(
      resEmptyRequestedBeta.active?.record.requestedChannel,
    ).toBeUndefined();

    // 6. Explicit CLI --channel next (requestedChannel: "next") persists on 0.2.0 baseline even under default stable policy.
    await writeActiveKitRecord(toolsRoot, {
      schema: ACTIVE_KIT_RECORD_SCHEMA,
      manifestRaw: nextOverFormalManifest.manifestRaw,
      signature: nextOverFormalManifest.signature,
      target: currentKitTarget(),
      kitDir: nextOverFormal.kitDir,
      updatedAt: "2026-12-06T01:02:03Z",
      requestedChannel: "next",
    });
    const resExplicitNext = await resolveEffectiveToolSource(
      home,
      formalBaseline,
      {
        publicKeys: signer.publicKeys,
        lingerVersion: "0.2.5",
        retireStale: true,
      },
    );
    expect(resExplicitNext.origin).toBe("active");
    expect(resExplicitNext.source?.version).toBe("0.2.1rc1");
    expect(resExplicitNext.active?.record.requestedChannel).toBe("next");

    // 7. Shell upgrade overtake (bundled >= active) retires even an explicit-next active.json cleanly.
    const newerBundled: LocalmodelsToolSource = {
      ...bundled.toolSource,
      version: "0.2.1",
    };
    const resOvertake = await resolveEffectiveToolSource(home, newerBundled, {
      publicKeys: signer.publicKeys,
      lingerVersion: "0.2.5",
      retireStale: true,
    });
    expect(resOvertake.origin).toBe("bundled");
    expect(resOvertake.retiredStale).toBe(true);
    expect(resOvertake.reason).toBe("bundled_overtook_active");
    expect(existsSync(activeKitFilePath(toolsRoot))).toBe(false);
  });

  it("scopes bundledArchivePath strictly to origin === bundled so active kits never fail Shell archive mismatch", async () => {
    const home = await makeTempHome();
    const staging = await makeTempHome("linger-archive-stage-");
    const bundledPack = await packKitArchive(
      staging,
      "0.1.0.dev112",
      "1".repeat(40),
    );
    const activePack = await packKitArchive(
      staging,
      "0.1.0.dev115",
      "2".repeat(40),
    );

    const shellBundledArchive = path.join(
      staging,
      "bundled-localmodels-kit.tgz",
    );
    await writeFile(shellBundledArchive, bundledPack.archiveBytes);

    let activeDownloadCalls = 0;
    const activeFetcher = (async () => {
      activeDownloadCalls += 1;
      return new Response(new Uint8Array(activePack.archiveBytes), {
        status: 200,
      });
    }) as typeof fetch;

    // Preparing an active kit with the Shell's mismatched bundledArchivePath must NOT
    // validate bundledArchivePath; it prepares the active kit cleanly instead.
    const activeLoc = await ensureLocalmodelsTool(
      home,
      {},
      {
        source: activePack.toolSource,
        origin: "active",
        bundledArchivePath: shellBundledArchive,
        fetcher: activeFetcher,
      },
    );
    expect(activeDownloadCalls).toBe(1);
    expect(activeLoc.sourceCommit).toBe("2".repeat(40));

    // Conversely, preparing origin === "bundled" with a mismatched bundledArchivePath MUST reject it.
    const wrongArchive = path.join(staging, "corrupt-bundled.tgz");
    await writeFile(wrongArchive, Buffer.from("not-the-bundled-kit"));
    await expect(
      ensureLocalmodelsTool(
        home,
        {},
        {
          source: bundledPack.toolSource,
          origin: "bundled",
          bundledArchivePath: wrongArchive,
          fetcher: activeFetcher,
        },
      ),
    ).rejects.toThrow(/size mismatch|checksum mismatch/);
  });

  it("enforces lingerVersion in installedPinnedTool, preserves dev overrides in localmodelsComputerTool, and matches Go size caps", async () => {
    expect(MAX_ACTIVE_KIT_FILE_BYTES).toBe(640 * 1024);
    expect(MAX_TOOL_MANIFEST_BYTES).toBe(4 * 1024 * 1024);

    const home = await makeTempHome();
    const toolsRoot = localmodelsToolsRoot(home);
    const signer = deriveTestSigner("test-ts-quit-dev", "55".repeat(32));
    const commitOld = "1".repeat(40);
    const commitNew = "2".repeat(40);
    const bundledSha = "3".repeat(64);
    const activeSha = "4".repeat(64);

    const bundled = await createInstalledKitDir(
      toolsRoot,
      bundledSha,
      "0.1.0.dev112",
      commitOld,
    );
    const active = await createInstalledKitDir(
      toolsRoot,
      activeSha,
      "0.1.0.dev115",
      commitNew,
    );
    const { manifestRaw, signature } = buildSignedManifestRaw(signer, {
      channel: "stable",
      version: "0.1.0.dev115",
      npmVersion: "0.1.0-dev.115",
      sha256: activeSha,
      sourceCommit: commitNew,
      manifestSha256: active.manifestSha256,
      minLingerVersion: "0.3.0",
    });
    await writeActiveKitRecord(toolsRoot, {
      schema: ACTIVE_KIT_RECORD_SCHEMA,
      manifestRaw,
      signature,
      target: currentKitTarget(),
      kitDir: active.kitDir,
      updatedAt: "2026-12-06T01:02:03Z",
    });

    // installedPinnedTool honors lingerVersion and falls back to bundled without retiring active.json.
    const pinnedIncompat = await installedPinnedTool(home, bundled.toolSource, {
      lingerVersion: "0.2.5",
      publicKeys: signer.publicKeys,
    });
    expect(pinnedIncompat?.python).toBe(bundled.python);
    expect(existsSync(activeKitFilePath(toolsRoot))).toBe(true);

    const pinnedCompat = await installedPinnedTool(home, bundled.toolSource, {
      lingerVersion: "0.3.0",
      publicKeys: signer.publicKeys,
    });
    expect(pinnedCompat?.python).toBe(active.python);

    // LINGER_LOCALMODELS_DEV_* short-circuits localmodelsComputerTool without replacing or retiring active.json.
    const devPy = path.join(home, "dev-python");
    const devMod = path.join(home, "dev-modules");
    vi.stubEnv("LINGER_LOCALMODELS_DEV_PYTHON", devPy);
    vi.stubEnv("LINGER_LOCALMODELS_DEV_MODULE_DIR", devMod);
    const devSentinel = pinnedToolSource();
    const devResult = await localmodelsComputerTool(home, devSentinel, {
      lingerVersion: "0.2.0",
      publicKeys: signer.publicKeys,
    });
    expect(devResult?.python).toBe(devPy);
    expect(devResult?.moduleDirectory).toBe(devMod);
    expect(existsSync(activeKitFilePath(toolsRoot))).toBe(true);

    // readVerifiedActiveKit accepts an explicit options.target without separate platform/arch.
    const altTarget =
      currentKitTarget() === "darwin-arm64" ? "linux-x64" : "darwin-arm64";
    const [altPlat, altArch] = altTarget.split("-") as [string, string];
    const altSha = "9".repeat(64);
    const altKitDir = path.join(toolsRoot, altSha);
    await mkdir(path.join(altKitDir, "python", "bin"), { recursive: true });
    await mkdir(path.join(altKitDir, "modules"), { recursive: true });
    await writeFile(
      path.join(altKitDir, "python", "bin", "python3"),
      "#!/bin/sh\n",
    );
    const altToolJson = JSON.stringify({
      schemaVersion: 1,
      platform: altPlat,
      arch: altArch,
      sourceCommit: commitNew,
      python: "python/bin/python3",
      moduleDir: "modules",
      assets: { "python/bin/python3": "a".repeat(64) },
    });
    await writeFile(path.join(altKitDir, "tool.json"), altToolJson, {
      mode: 0o600,
    });
    const altDoc = {
      schema: 2,
      keyId: signer.keyId,
      channel: "stable",
      sequence: 120,
      publishedAt: "2026-12-06T00:00:00Z",
      version: "0.2.0",
      npmVersion: "0.2.0",
      sourceCommit: commitNew,
      compatibility: {
        cliContract: "3.1",
        archiveLayout: "npm-package-v1",
        minLingerVersion: "0.2.2",
        maxLingerVersion: null,
        minDaemonVersion: "0.79.0",
        kitPythonMinor: "3.12",
        maxCatalogModels: 256,
        diskSchemas: {
          runtimeIndex: "localmodels.runtime-index/v1",
          libraryStatus: "localmodels.library-status/v1",
          libraryJob: "localmodels.library-job/v1",
          speechStatus: "localmodels.speech-status/v1",
          ttsStatus: "localmodels.tts-status/v1",
        },
        httpContracts: { speechSidecar: 1, ttsSidecar: 1 },
      },
      rollout: { percent: 100, salt: "0.2.0" },
      runtimeVersions: { claude: "2.1.290", codex: "0.170.0", pi: "1.3.0" },
      runtimeBaselines: { claude: "2.1.282", codex: "0.166.0", pi: "1.2.0" },
      kits: {
        [altTarget]: {
          url: `https://downloads.example.com/kits/0.2.0/${altTarget}.tgz`,
          sha256: altSha,
          bytes: 102400,
          sourceCommit: commitNew,
          manifestSha256: sha256Hex(altToolJson),
        },
      },
    };
    const altRaw = `${JSON.stringify(altDoc, null, 2)}\n`;
    await writeActiveKitRecord(toolsRoot, {
      schema: ACTIVE_KIT_RECORD_SCHEMA,
      manifestRaw: altRaw,
      signature: signer.sign(altRaw),
      target: altTarget,
      kitDir: altKitDir,
      updatedAt: "2026-12-06T01:02:03Z",
    });
    const verifiedAlt = await readVerifiedActiveKit(toolsRoot, {
      target: altTarget,
      lingerVersion: "0.2.5",
      daemonVersion: "0.79.0",
      publicKeys: signer.publicKeys,
    });
    expect(verifiedAlt?.target).toBe(altTarget);
    expect(verifiedAlt?.kitDir).toBe(altKitDir);
  });

  it("verifies npm-package-v2 active.json against shared python runtime and rejects tampered runtime", async () => {
    const home = await makeTempHome("linger-active-v2-");
    const toolsRoot = localmodelsToolsRoot(home);
    const signer = deriveTestSigner("test-ts-v2", "66".repeat(32));
    const target = currentKitTarget();
    const commit = "e".repeat(40);
    const kitSha = "7".repeat(64);
    const runtimeSha = "8".repeat(64);
    const runtimePkg = `@simplexai/localmodels-python-${target}`;
    const runtimeVersion = "3.12.16-r20260325.1a2b3c4d";
    const runtimeBytes = 12000000;
    const pythonRel =
      process.platform === "win32" ? "python/python.exe" : "python/bin/python3";

    const runtimeDir = path.join(toolsRoot, "python", runtimeSha);
    const pythonPath = path.join(runtimeDir, ...pythonRel.split("/"));
    await mkdir(path.dirname(pythonPath), { recursive: true });
    const pythonBody = "#!/bin/sh\necho v2-python\n";
    await writeFile(pythonPath, pythonBody, { mode: 0o700 });
    const runtimeJsonRaw = JSON.stringify({
      schemaVersion: 1,
      kind: "python-runtime",
      platform: process.platform,
      arch: process.arch,
      pythonVersion: "3.12.16",
      pythonRelease: "20260325",
      sourceSha256: "9".repeat(64),
      python: pythonRel,
      assets: { [pythonRel]: sha256Hex(pythonBody) },
    });
    const runtimeManifestSha = sha256Hex(runtimeJsonRaw);
    await writeFile(path.join(runtimeDir, "runtime.json"), runtimeJsonRaw, {
      mode: 0o600,
    });

    const kitDir = path.join(toolsRoot, kitSha);
    const initBody = "# localmodels v2\n";
    await mkdir(path.join(kitDir, "modules", "localmodels"), {
      recursive: true,
    });
    await writeFile(
      path.join(kitDir, "modules", "localmodels", "__init__.py"),
      initBody,
    );
    const toolJsonRaw = JSON.stringify({
      schemaVersion: 2,
      archiveLayout: "npm-package-v2",
      platform: process.platform,
      arch: process.arch,
      sourceCommit: commit,
      python: pythonRel,
      moduleDir: "modules",
      pythonRuntime: {
        package: runtimePkg,
        version: runtimeVersion,
        sha256: runtimeSha,
        bytes: runtimeBytes,
        manifestSha256: runtimeManifestSha,
        python: pythonRel,
      },
      assets: {
        "modules/localmodels/__init__.py": sha256Hex(initBody),
      },
    });
    const kitManifestSha = sha256Hex(toolJsonRaw);
    await writeFile(path.join(kitDir, "tool.json"), toolJsonRaw, {
      mode: 0o600,
    });

    const manifestDoc = {
      schema: 2,
      keyId: signer.keyId,
      channel: "stable",
      sequence: 201,
      publishedAt: "2026-12-08T00:00:00Z",
      version: "0.2.0",
      npmVersion: "0.2.0",
      sourceCommit: commit,
      compatibility: {
        cliContract: "4.0",
        archiveLayout: "npm-package-v2",
        minLingerVersion: "0.2.3",
        maxLingerVersion: null,
        minDaemonVersion: "0.77.0",
        kitPythonMinor: "3.12",
        maxCatalogModels: 256,
        diskSchemas: {
          runtimeIndex: "localmodels.runtime-index/v1",
          libraryStatus: "localmodels.library-status/v1",
          libraryJob: "localmodels.library-job/v1",
          speechStatus: "localmodels.speech-status/v1",
          ttsStatus: "localmodels.tts-status/v1",
        },
        httpContracts: { speechSidecar: 1, ttsSidecar: 1 },
      },
      rollout: { percent: 100, salt: "0.2.0" },
      runtimeVersions: { claude: "2.1.290", codex: "0.170.0", pi: "1.3.0" },
      runtimeBaselines: { claude: "2.1.282", codex: "0.166.0", pi: "1.2.0" },
      kits: {
        [target]: {
          url: `https://downloads.example.com/kits/0.2.0/${target}.tgz`,
          sha256: kitSha,
          bytes: 1900000,
          sourceCommit: commit,
          manifestSha256: kitManifestSha,
          pythonRuntime: {
            package: runtimePkg,
            version: runtimeVersion,
            url: `https://downloads.example.com/cli/localmodels/python/${runtimeVersion}/${target}.tgz`,
            sha256: runtimeSha,
            bytes: runtimeBytes,
            manifestSha256: runtimeManifestSha,
            python: pythonRel,
          },
        },
      },
    };
    const manifestRaw = `${JSON.stringify(manifestDoc, null, 2)}\n`;
    await writeActiveKitRecord(toolsRoot, {
      schema: ACTIVE_KIT_RECORD_SCHEMA,
      manifestRaw,
      signature: signer.sign(manifestRaw),
      target,
      kitDir,
      updatedAt: "2026-12-08T01:02:03Z",
    });

    const verified = await readVerifiedActiveKit(toolsRoot, {
      lingerVersion: "0.2.3",
      daemonVersion: "0.77.0",
      publicKeys: signer.publicKeys,
    });
    expect(verified?.python).toBe(pythonPath);
    expect(verified?.moduleDir).toBe(path.join(kitDir, "modules"));
    expect(verified?.toolSource.pythonRuntime?.sha256).toBe(runtimeSha);

    const resolved = await resolveEffectiveToolSource(home, undefined, {
      lingerVersion: "0.2.3",
      daemonVersion: "0.77.0",
      publicKeys: signer.publicKeys,
    });
    expect(resolved.origin).toBe("active");
    expect(resolved.source?.pythonRuntime?.manifestSha256).toBe(
      runtimeManifestSha,
    );

    // Refreshing an existing bundled.json must also verify npm-package-v2 kits
    // against their shared Python runtime.
    await writeFile(
      bundledKitFilePath(toolsRoot),
      `${JSON.stringify(
        {
          schema: BUNDLED_KIT_RECORD_SCHEMA,
          kitDir: path.join(toolsRoot, "0".repeat(64)),
          python: path.join(
            toolsRoot,
            "0".repeat(64),
            "python",
            "bin",
            "python3",
          ),
          moduleDirectory: path.join(toolsRoot, "0".repeat(64), "modules"),
          version: "0.1.0.dev116",
          updatedAt: "2026-12-06T00:00:00Z",
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    expect(
      await refreshBundledKitRecordIfPresent(toolsRoot, verified?.toolSource),
    ).toBe(true);
    const refreshedV2Bundled = JSON.parse(
      await readFile(bundledKitFilePath(toolsRoot), "utf8"),
    ) as { kitDir: string; python: string; version?: string };
    expect(refreshedV2Bundled.kitDir).toBe(kitDir);
    expect(refreshedV2Bundled.python).toBe(pythonPath);
    expect(refreshedV2Bundled.version).toBe("0.2.0");

    // Tampering runtime.json must fail closed.
    await writeFile(path.join(runtimeDir, "runtime.json"), '{"tampered":true}');
    await expect(
      readVerifiedActiveKit(toolsRoot, {
        lingerVersion: "0.2.3",
        daemonVersion: "0.77.0",
        publicKeys: signer.publicKeys,
      }),
    ).rejects.toThrow(/runtime\.json sha256 mismatch/i);

    // Symlinked <toolsRoot>/python parent directory must fail closed on POSIX.
    if (process.platform !== "win32") {
      await writeFile(path.join(runtimeDir, "runtime.json"), runtimeJsonRaw, {
        mode: 0o600,
      });
      const outside = await mkdtemp(
        path.join(os.tmpdir(), "linger-rt-outside-"),
      );
      tempRoots.push(outside);
      const outsideRtDir = path.join(outside, runtimeSha);
      const outsidePython = path.join(outsideRtDir, ...pythonRel.split("/"));
      await mkdir(path.dirname(outsidePython), { recursive: true });
      await writeFile(outsidePython, pythonBody, { mode: 0o700 });
      await writeFile(path.join(outsideRtDir, "runtime.json"), runtimeJsonRaw, {
        mode: 0o600,
      });
      await rm(path.join(toolsRoot, "python"), {
        recursive: true,
        force: true,
      });
      await symlink(outside, path.join(toolsRoot, "python"));
      await expect(
        readVerifiedActiveKit(toolsRoot, {
          lingerVersion: "0.2.3",
          daemonVersion: "0.77.0",
          publicKeys: signer.publicKeys,
        }),
      ).rejects.toThrow(/runtime parent must be an owned directory/i);
    }
  });

  it("enforces layout parity: forbids pythonRuntime in npm-package-v1 and requires it across all targets in npm-package-v2", () => {
    const signer = deriveTestSigner("test-ts-parity", "77".repeat(32));
    const commit = "f".repeat(40);
    const makeRuntime = (target: string, pythonRel: string) => ({
      package: `@simplexai/localmodels-python-${target}`,
      version: "3.12.16-r20260325.1a2b3c4d",
      url: `https://downloads.example.com/cli/localmodels/python/3.12.16-r20260325.1a2b3c4d/${target}.tgz`,
      sha256: "2".repeat(64),
      bytes: 12000000,
      manifestSha256: "3".repeat(64),
      python: pythonRel,
    });
    const baseManifest = (
      archiveLayout: string,
      kits: Record<string, unknown>,
    ) => ({
      schema: 2,
      keyId: signer.keyId,
      channel: "next",
      sequence: 205,
      publishedAt: "2026-12-08T00:00:00Z",
      version: "0.2.0rc1",
      npmVersion: "0.2.0-rc.1",
      sourceCommit: commit,
      compatibility: {
        cliContract: "4.0",
        archiveLayout,
        minLingerVersion: "0.2.3",
        maxLingerVersion: null,
        minDaemonVersion: "0.77.0",
        kitPythonMinor: "3.12",
        maxCatalogModels: 256,
        diskSchemas: {
          runtimeIndex: "localmodels.runtime-index/v1",
          libraryStatus: "localmodels.library-status/v1",
          libraryJob: "localmodels.library-job/v1",
          speechStatus: "localmodels.speech-status/v1",
          ttsStatus: "localmodels.tts-status/v1",
        },
        httpContracts: { speechSidecar: 1, ttsSidecar: 1 },
      },
      rollout: { percent: 100, salt: "0.2.0rc1" },
      runtimeVersions: { claude: "2.1.290", codex: "0.170.0", pi: "1.3.0" },
      runtimeBaselines: { claude: "2.1.282", codex: "0.166.0", pi: "1.2.0" },
      kits,
    });

    // 1. npm-package-v1 must forbid pythonRuntime on any target.
    const v1WithRuntimeRaw = `${JSON.stringify(
      baseManifest("npm-package-v1", {
        "linux-x64": {
          url: "https://downloads.example.com/kits/0.2.0rc1/linux-x64.tgz",
          sha256: "4".repeat(64),
          bytes: 1900000,
          sourceCommit: commit,
          manifestSha256: "5".repeat(64),
          pythonRuntime: makeRuntime("linux-x64", "python/bin/python3.12"),
        },
      }),
      null,
      2,
    )}\n`;
    try {
      verifyLocalmodelsManifestV2(
        v1WithRuntimeRaw,
        signer.sign(v1WithRuntimeRaw),
        { publicKeys: signer.publicKeys },
      );
      expect.unreachable("expected v1 manifest with pythonRuntime to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(KitManifestError);
      expect((error as KitManifestError).code).toBe("invalid_kit");
    }

    // 2. npm-package-v2 must reject missing pythonRuntime even on a non-host target.
    const v2MissingNonHostRaw = `${JSON.stringify(
      baseManifest("npm-package-v2", {
        "linux-x64": {
          url: "https://downloads.example.com/kits/0.2.0rc1/linux-x64.tgz",
          sha256: "4".repeat(64),
          bytes: 1900000,
          sourceCommit: commit,
          manifestSha256: "5".repeat(64),
          pythonRuntime: makeRuntime("linux-x64", "python/bin/python3.12"),
        },
        "darwin-arm64": {
          url: "https://downloads.example.com/kits/0.2.0rc1/darwin-arm64.tgz",
          sha256: "6".repeat(64),
          bytes: 1900000,
          sourceCommit: commit,
          manifestSha256: "7".repeat(64),
        },
      }),
      null,
      2,
    )}\n`;
    try {
      verifyAndValidateLocalmodelsManifest(
        v2MissingNonHostRaw,
        signer.sign(v2MissingNonHostRaw),
        {
          target: "linux-x64",
          lingerVersion: "0.2.3",
          daemonVersion: "0.77.0",
          publicKeys: signer.publicKeys,
        },
      );
      expect.unreachable(
        "expected v2 manifest missing pythonRuntime on non-host target to fail",
      );
    } catch (error) {
      expect(error).toBeInstanceOf(KitManifestError);
      expect((error as KitManifestError).code).toBe("invalid_kit");
    }
  });

  it("verifies unified Schema 3 app-manifest.json (manifestKind=app-v3) active.json records", async () => {
    // Pinned Desktop key must parse cleanly.
    expect(() =>
      parseEd25519SpkiBase64(DEFAULT_DESKTOP_UPDATE_PUBLIC_KEY_SPKI_BASE64),
    ).not.toThrow();

    const home = await makeTempHome("linger-app-v3-active-");
    const toolsRoot = localmodelsToolsRoot(home);
    const target = currentKitTarget();
    const [platform, arch] = target.split("-") as [string, string];
    const signer = deriveTestSigner("desktop-update-ed25519", "77".repeat(32));

    const pySha = "a".repeat(64);
    const kitSha = "b".repeat(64);
    const commit = "c".repeat(40);
    const pyRel = "python/bin/python3";

    const runtimeDir = path.join(toolsRoot, "python", pySha);
    await mkdir(path.join(runtimeDir, "python", "bin"), {
      recursive: true,
      mode: 0o700,
    });
    const pyBytes = Buffer.from("#!/bin/sh\necho ok\n", "utf8");
    await writeFile(path.join(runtimeDir, pyRel), pyBytes, { mode: 0o700 });
    const runtimeJsonBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        kind: "python-runtime",
        platform,
        arch,
        pythonVersion: "3.12.16",
        pythonRelease: "20260325",
        sourceSha256: "9".repeat(64),
        python: pyRel,
        assets: { [pyRel]: sha256Hex(pyBytes) },
      }),
      "utf8",
    );
    await writeFile(path.join(runtimeDir, "runtime.json"), runtimeJsonBytes, {
      mode: 0o600,
    });
    const runtimeManifestSha = sha256Hex(runtimeJsonBytes);

    const kitDir = path.join(toolsRoot, kitSha);
    await mkdir(path.join(kitDir, "modules"), {
      recursive: true,
      mode: 0o700,
    });
    const toolJsonBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        archiveLayout: "npm-package-v2",
        platform,
        arch,
        sourceCommit: commit,
        python: pyRel,
        pythonRuntime: {
          package: `@simplexai/localmodels-python-${target}`,
          version: "3.12.16-r20261026.h82f48b18154f",
          sha256: pySha,
          bytes: 12000000,
          manifestSha256: runtimeManifestSha,
          python: pyRel,
        },
        moduleDir: "modules",
        assets: { "modules/__init__.py": "e".repeat(64) },
      }),
      "utf8",
    );
    await writeFile(path.join(kitDir, "tool.json"), toolJsonBytes, {
      mode: 0o600,
    });
    const toolManifestSha = sha256Hex(toolJsonBytes);

    const appManifestRaw = JSON.stringify({
      schema: 3,
      appVersion: "0.3.0-canary.1",
      channel: "canary",
      publishedAt: "2026-12-17T00:00:00Z",
      compat: {
        minShellVersion: "0.2.5",
        minNativeDepsHash: `sha256:${"1".repeat(64)}`,
        dbSchemaVersion: 1,
        rollbackSafe: true,
      },
      bundles: {
        localmodels: {
          arch: "per-target",
          originAppVersion: "0.3.0-canary.1",
          inputHash: "2".repeat(64),
          version: "0.2.0.dev5",
          cliContract: "4.0",
          targets: {
            [target]: {
              artifactId: `localmodels-${target}-bbbbbbbbbbbb`,
              format: "tar.gz",
              url: `https://releases.heylinger.com/cli/localmodels/0.2.0.dev5/${target}.tgz`,
              sha256: kitSha,
              size: 2100000,
              version: "0.2.0.dev5",
              sourceCommit: commit,
              manifestSha256: toolManifestSha,
              cliContract: "4.0",
            },
          },
        },
        "localmodels-python": {
          arch: "per-target",
          originAppVersion: "0.3.0-canary.1",
          inputHash: "3".repeat(64),
          targets: {
            [target]: {
              artifactId: `localmodels-python-${target}-aaaaaaaaaaaa`,
              format: "tar.gz",
              url: `https://releases.heylinger.com/cli/localmodels-python/3.12.16/${target}.tgz`,
              sha256: pySha,
              size: 12000000,
              package: `@simplexai/localmodels-python-${target}`,
              version: "3.12.16-r20261026.h82f48b18154f",
              manifestSha256: runtimeManifestSha,
              python: pyRel,
            },
          },
        },
      },
    });
    const signature = signer.sign(appManifestRaw);

    const verified = verifyDesktopAppManifestLocalmodels(
      appManifestRaw,
      signature,
      { desktopPublicKey: signer.pub, target, lingerVersion: "0.3.0-canary.1" },
    );
    expect(verified.appVersion).toBe("0.3.0-canary.1");
    expect(verified.manifest.schema).toBe(3);
    expect(verified.manifest.version).toBe("0.2.0.dev5");
    expect(verified.manifest.compatibility.cliContract).toBe("4.0");
    expect(verified.kit.pythonRuntime?.sha256).toBe(pySha);

    interface MutableAppManifestDoc {
      compat: {
        minShellVersion?: string;
        maxShellVersion?: string;
      };
      bundles: {
        localmodels: {
          cliContract?: string;
          targets: Record<string, { cliContract?: string; url: string }>;
        };
      };
    }

    // Fails closed when lingerVersion is missing or non-semver unless allowMissingLingerVersion is set.
    expect(() =>
      verifyDesktopAppManifestLocalmodels(appManifestRaw, signature, {
        desktopPublicKey: signer.pub,
        target,
      }),
    ).toThrow(/incompatible_linger_version/);
    expect(() =>
      verifyDesktopAppManifestLocalmodels(appManifestRaw, signature, {
        desktopPublicKey: signer.pub,
        target,
        lingerVersion: "dev",
        allowMissingLingerVersion: true,
      }),
    ).toThrow(/incompatible_linger_version/);
    expect(
      verifyDesktopAppManifestLocalmodels(appManifestRaw, signature, {
        desktopPublicKey: signer.pub,
        target,
        allowMissingLingerVersion: true,
      }).appVersion,
    ).toBe("0.3.0-canary.1");

    // Rejects missing/empty or malformed minShellVersion even when lingerVersion is valid.
    for (const badMinShell of [undefined, "", "not-semver"]) {
      const badMinShellDoc = JSON.parse(
        appManifestRaw,
      ) as MutableAppManifestDoc;
      if (badMinShell === undefined) {
        delete badMinShellDoc.compat.minShellVersion;
      } else {
        badMinShellDoc.compat.minShellVersion = badMinShell;
      }
      const badMinShellRaw = JSON.stringify(badMinShellDoc);
      expect(() =>
        verifyDesktopAppManifestLocalmodels(
          badMinShellRaw,
          signer.sign(badMinShellRaw),
          {
            desktopPublicKey: signer.pub,
            target,
            lingerVersion: "0.3.0-canary.1",
          },
        ),
      ).toThrow(/incompatible_linger_version/);
    }

    // Accepts a shell-capped 3+1 manifest where lingerVersion (release.appVersion)
    // exceeds compat.maxShellVersion, while rejecting malformed or < minShellVersion values.
    const cappedDoc = JSON.parse(appManifestRaw) as MutableAppManifestDoc;
    cappedDoc.compat.maxShellVersion = "0.2.5";
    const cappedRaw = JSON.stringify(cappedDoc);
    const verifiedCapped = verifyDesktopAppManifestLocalmodels(
      cappedRaw,
      signer.sign(cappedRaw),
      {
        desktopPublicKey: signer.pub,
        target,
        lingerVersion: "0.3.0-canary.1",
      },
    );
    expect(verifiedCapped.manifest.compatibility.maxLingerVersion).toBeNull();
    for (const badMaxShell of ["not-semver", "0.2.4"]) {
      const badMaxDoc = JSON.parse(appManifestRaw) as MutableAppManifestDoc;
      badMaxDoc.compat.maxShellVersion = badMaxShell;
      const badMaxRaw = JSON.stringify(badMaxDoc);
      expect(() =>
        verifyDesktopAppManifestLocalmodels(badMaxRaw, signer.sign(badMaxRaw), {
          desktopPublicKey: signer.pub,
          target,
          lingerVersion: "0.3.0-canary.1",
        }),
      ).toThrow(/incompatible_linger_version/);
    }

    // Rejects malformed cliContract ("4.bogus", "4abc", "4.0.0") and relative bundles/ URLs.
    for (const badContract of ["4.bogus", "4abc", "4.0.0"]) {
      const badDoc = JSON.parse(appManifestRaw) as MutableAppManifestDoc;
      badDoc.bundles.localmodels.cliContract = badContract;
      badDoc.bundles.localmodels.targets[target]!.cliContract = badContract;
      const badRaw = JSON.stringify(badDoc);
      expect(() =>
        verifyDesktopAppManifestLocalmodels(badRaw, signer.sign(badRaw), {
          desktopPublicKey: signer.pub,
          target,
          lingerVersion: "0.3.0-canary.1",
        }),
      ).toThrow(/incompatible_cli_contract/);
    }
    const relUrlDoc = JSON.parse(appManifestRaw) as MutableAppManifestDoc;
    relUrlDoc.bundles.localmodels.targets[target]!.url =
      `bundles/localmodels/localmodels-${target}.tgz`;
    const relUrlRaw = JSON.stringify(relUrlDoc);
    expect(() =>
      verifyDesktopAppManifestLocalmodels(relUrlRaw, signer.sign(relUrlRaw), {
        desktopPublicKey: signer.pub,
        target,
        lingerVersion: "0.3.0-canary.1",
      }),
    ).toThrow(/invalid_kit/);

    // Preserves empty cliContract verbatim when omitted (aligned with Go verifier).
    const noContractDoc = JSON.parse(appManifestRaw) as MutableAppManifestDoc;
    delete noContractDoc.bundles.localmodels.cliContract;
    delete noContractDoc.bundles.localmodels.targets[target]!.cliContract;
    const noContractRaw = JSON.stringify(noContractDoc);
    const verifiedNoContract = verifyDesktopAppManifestLocalmodels(
      noContractRaw,
      signer.sign(noContractRaw),
      { desktopPublicKey: signer.pub, target, lingerVersion: "0.3.0-canary.1" },
    );
    expect(verifiedNoContract.manifest.compatibility.cliContract).toBe("");

    // Tampered manifest fails closed.
    expect(() =>
      verifyDesktopAppManifestLocalmodels(
        appManifestRaw.replace("0.3.0-canary.1", "0.3.0-canary.2"),
        signature,
        { desktopPublicKey: signer.pub, target },
      ),
    ).toThrow(KitManifestError);

    const record: ActiveKitRecord = {
      schema: ACTIVE_KIT_RECORD_SCHEMA,
      manifestKind: ACTIVE_KIT_MANIFEST_KIND_APP_V3,
      manifestRaw: appManifestRaw,
      signature,
      target,
      kitDir,
      updatedAt: "2026-12-17T00:00:00Z",
    };
    await writeActiveKitRecord(toolsRoot, record);

    const readBack = await readVerifiedActiveKit(toolsRoot, {
      desktopPublicKey: signer.pub,
      target,
      lingerVersion: "0.3.0-canary.1",
    });
    expect(readBack?.record.manifestKind).toBe(ACTIVE_KIT_MANIFEST_KIND_APP_V3);
    expect(readBack?.manifest.version).toBe("0.2.0.dev5");

    // Signed canary app-v3 active.json stays active over older stable bundled baseline.
    const bundledOld: LocalmodelsToolSource = {
      url: "https://downloads.example.com/old.tgz",
      sha256: "1".repeat(64),
      bytes: 1000,
      version: "0.1.5",
      sourceCommit: "0".repeat(40),
      manifestSha256: "1".repeat(64),
    };
    // Missing lingerVersion fails closed without retiring app-v3 active.json.
    const missingLinger = await resolveEffectiveToolSource(home, bundledOld, {
      desktopPublicKey: signer.pub,
      target,
      retireStale: true,
    });
    expect(missingLinger.origin).toBe("bundled");
    expect(missingLinger.retiredStale).toBe(false);
    expect(missingLinger.reason).toBe("active_incompatible");
    expect(existsSync(activeKitFilePath(toolsRoot))).toBe(true);

    const resolved = await resolveEffectiveToolSource(home, bundledOld, {
      desktopPublicKey: signer.pub,
      target,
      lingerVersion: "0.3.0-canary.1",
      retireStale: true,
    });
    expect(resolved.origin).toBe("active");
    expect(resolved.source?.version).toBe("0.2.0.dev5");

    // Newer Shell bundled baseline absent on disk preserves app-v3 active.json.
    const bundledNewAbsent: LocalmodelsToolSource = {
      ...bundledOld,
      version: "0.2.0",
    };
    const absentOvertake = await resolveEffectiveToolSource(
      home,
      bundledNewAbsent,
      {
        desktopPublicKey: signer.pub,
        target,
        lingerVersion: "0.3.0",
        retireStale: true,
      },
    );
    expect(absentOvertake.origin).toBe("bundled");
    expect(absentOvertake.retiredStale).toBe(false);
    expect(absentOvertake.reason).toBe("bundled_overtook_active");
    expect(existsSync(activeKitFilePath(toolsRoot))).toBe(true);

    // Once the newer Shell bundled baseline is verified on disk, it overtakes
    // and retires the stale app-v3 active.json and syncs bundled.json.
    const stagedBundledNew = await createInstalledKitDir(
      toolsRoot,
      "1".repeat(64),
      "0.2.0",
      "0".repeat(40),
    );
    await writeFile(
      bundledKitFilePath(toolsRoot),
      `${JSON.stringify({
        schema: BUNDLED_KIT_RECORD_SCHEMA,
        kitDir: path.join(toolsRoot, "9".repeat(64)),
        python: stagedBundledNew.python,
        moduleDirectory: stagedBundledNew.moduleDir,
        version: "0.1.5",
        updatedAt: "2026-12-16T00:00:00Z",
      })}\n`,
      { mode: 0o600 },
    );
    const overtaken = await resolveEffectiveToolSource(
      home,
      stagedBundledNew.toolSource,
      {
        desktopPublicKey: signer.pub,
        target,
        lingerVersion: "0.3.0",
        retireStale: true,
      },
    );
    expect(overtaken.origin).toBe("bundled");
    expect(overtaken.retiredStale).toBe(true);
    expect(overtaken.reason).toBe("bundled_overtook_active");
    expect(existsSync(activeKitFilePath(toolsRoot))).toBe(false);
    const syncedAppV3Bundled = JSON.parse(
      await readFile(bundledKitFilePath(toolsRoot), "utf8"),
    ) as { kitDir: string; version?: string };
    expect(syncedAppV3Bundled.kitDir).toBe(stagedBundledNew.kitDir);
    expect(syncedAppV3Bundled.version).toBe("0.2.0");
  });

  it("compares 4-segment hotfix and alpha/beta kit versions consistently with Go", () => {
    expect(compareKitVersion("0.1.0.dev71.1", "0.1.0.dev71")).toBe(1);
    expect(compareKitVersion("0.1.0.dev71.1", "0.1.0-dev.71.1")).toBe(0);
    expect(compareKitVersion("0.1.0.dev71.1", "0.1.0.dev72")).toBe(-1);
    expect(compareKitVersion("0.1.0a1", "0.1.0-alpha.1")).toBe(0);
    expect(compareKitVersion("0.1.0a1", "0.1.0-beta.1")).toBe(-1);
    expect(compareKitVersion("0.1.0b2.1", "0.1.0-beta.2")).toBe(1);
    expect(compareKitVersion("0.1.0b2.1", "0.1.0rc1")).toBe(-1);

    // Signed manifests pairing PEP 440 a/b with npm alpha/beta prerelease tags verify cleanly.
    const signer = deriveTestSigner("test-ts-alpha-beta", "88".repeat(32));
    for (const pair of [
      { version: "0.1.0a1", npmVersion: "0.1.0-alpha.1" },
      { version: "0.1.0b2.1", npmVersion: "0.1.0-beta.2.1" },
    ]) {
      const { manifestRaw, signature } = buildSignedManifestRaw(signer, {
        channel: "next",
        version: pair.version,
        npmVersion: pair.npmVersion,
        sha256: "a".repeat(64),
        sourceCommit: "b".repeat(40),
        manifestSha256: "c".repeat(64),
      });
      const verified = verifyAndValidateLocalmodelsManifest(
        manifestRaw,
        signature,
        {
          publicKeys: signer.publicKeys,
          lingerVersion: "0.2.5",
          daemonVersion: "0.79.0",
        },
      );
      expect(verified.manifest.version).toBe(pair.version);
      expect(verified.manifest.npmVersion).toBe(pair.npmVersion);
    }

    const mismatched = buildSignedManifestRaw(signer, {
      channel: "next",
      version: "0.1.0a1",
      npmVersion: "0.1.0-beta.1",
      sha256: "a".repeat(64),
      sourceCommit: "b".repeat(40),
      manifestSha256: "c".repeat(64),
    });
    expect(() =>
      verifyAndValidateLocalmodelsManifest(
        mismatched.manifestRaw,
        mismatched.signature,
        {
          publicKeys: signer.publicKeys,
          lingerVersion: "0.2.5",
          daemonVersion: "0.79.0",
        },
      ),
    ).toThrow(/does not match npmVersion/);
  });

  it("retires active.json only after verifying the replacement kit on disk and syncs bundled.json", async () => {
    const home = await makeTempHome();
    const toolsRoot = localmodelsToolsRoot(home);
    const signer = deriveTestSigner("test-ts-bundled-sync", "77".repeat(32));

    const oldBundled = await createInstalledKitDir(
      toolsRoot,
      "1".repeat(64),
      "0.1.0.dev113",
      "1".repeat(40),
    );
    const midBundled = await createInstalledKitDir(
      toolsRoot,
      "2".repeat(64),
      "0.1.0.dev115",
      "2".repeat(40),
    );
    const activeKit = await createInstalledKitDir(
      toolsRoot,
      "3".repeat(64),
      "0.1.0.dev120",
      "3".repeat(40),
    );

    // Seed bundled.json pointing at oldBundled (dev113) and active.json at dev120.
    await writeFile(
      bundledKitFilePath(toolsRoot),
      `${JSON.stringify(
        {
          schema: BUNDLED_KIT_RECORD_SCHEMA,
          kitDir: oldBundled.kitDir,
          python: oldBundled.python,
          moduleDirectory: oldBundled.moduleDir,
          version: "0.1.0.dev113",
          updatedAt: "2026-12-06T00:00:00Z",
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    const signedActive = buildSignedManifestRaw(signer, {
      channel: "next",
      version: "0.1.0.dev120",
      npmVersion: "0.1.0-dev.120",
      sha256: "3".repeat(64),
      sourceCommit: "3".repeat(40),
      manifestSha256: activeKit.manifestSha256,
    });
    await writeActiveKitRecord(toolsRoot, {
      schema: ACTIVE_KIT_RECORD_SCHEMA,
      manifestRaw: signedActive.manifestRaw,
      signature: signedActive.signature,
      target: currentKitTarget(),
      kitDir: activeKit.kitDir,
      updatedAt: "2026-12-06T01:02:03Z",
    });

    // Quadrant 3: Shell upgraded bundled dev113 -> dev115 while active dev120 stays newer.
    // localmodelsComputerTool(installIfMissing: false) keeps active dev120 AND refreshes bundled.json to dev115.
    const activeResult = await localmodelsComputerTool(
      home,
      midBundled.toolSource,
      {
        installIfMissing: false,
        lingerVersion: "0.2.5",
        updateChannel: "next",
        publicKeys: signer.publicKeys,
      },
    );
    expect(activeResult?.python).toBe(activeKit.python);
    const syncedBundled = JSON.parse(
      await readFile(bundledKitFilePath(toolsRoot), "utf8"),
    ) as { kitDir: string; version?: string };
    expect(syncedBundled.kitDir).toBe(midBundled.kitDir);
    expect(syncedBundled.version).toBe("0.1.0.dev115");

    // Offline BYOK/Subscription Shell upgrade: new_bundled (dev125) > active (dev120),
    // but new_bundled is absent on disk -> must return undefined WITHOUT deleting active.json.
    const absentNewBundled: LocalmodelsToolSource = {
      url: `https://downloads.example.com/kits/0.1.0.dev125/${currentKitTarget()}.tgz`,
      sha256: "4".repeat(64),
      bytes: 102400,
      version: "0.1.0.dev125",
      sourceCommit: "4".repeat(40),
      manifestSha256: "5".repeat(64),
    };
    expect(
      await localmodelsComputerTool(home, absentNewBundled, {
        installIfMissing: false,
        lingerVersion: "0.2.5",
        updateChannel: "next",
        publicKeys: signer.publicKeys,
      }),
    ).toBeUndefined();
    expect(existsSync(activeKitFilePath(toolsRoot))).toBe(true);
    const afterAbsentBundled = JSON.parse(
      await readFile(bundledKitFilePath(toolsRoot), "utf8"),
    ) as { kitDir: string; version?: string };
    expect(afterAbsentBundled.kitDir).toBe(midBundled.kitDir);

    // Offline Shell upgrade with a damaged new_bundled kit on disk -> must also preserve active.json.
    const damagedNewBundled = await createInstalledKitDir(
      toolsRoot,
      "6".repeat(64),
      "0.1.0.dev126",
      "6".repeat(40),
    );
    await writeFile(
      path.join(damagedNewBundled.kitDir, "tool.json"),
      '{"corrupt":true}',
      { mode: 0o600 },
    );
    expect(
      await localmodelsComputerTool(home, damagedNewBundled.toolSource, {
        installIfMissing: false,
        lingerVersion: "0.2.5",
        updateChannel: "next",
        publicKeys: signer.publicKeys,
      }),
    ).toBeUndefined();
    expect(existsSync(activeKitFilePath(toolsRoot))).toBe(true);

    // Offline Shell upgrade to an npm-package-v2 kit whose shared Python runtime is absent on disk ->
    // must return undefined WITHOUT deleting active.json.
    const missingRuntimeV2Bundled: LocalmodelsToolSource = {
      url: `https://downloads.example.com/kits/0.2.0/${currentKitTarget()}.tgz`,
      sha256: "7".repeat(64),
      bytes: 1900000,
      version: "0.2.0",
      sourceCommit: "7".repeat(40),
      manifestSha256: "9".repeat(64),
      pythonRuntime: {
        package: "linger-python-3.12",
        version: "3.12.10",
        url: `https://downloads.example.com/cli/localmodels/python/3.12.10/${currentKitTarget()}.tgz`,
        sha256: "e".repeat(64),
        bytes: 40000000,
        manifestSha256: "f".repeat(64),
        python: "python/bin/python3.12",
      },
    };
    expect(
      await localmodelsComputerTool(home, missingRuntimeV2Bundled, {
        installIfMissing: false,
        lingerVersion: "0.2.5",
        updateChannel: "next",
        publicKeys: signer.publicKeys,
      }),
    ).toBeUndefined();
    expect(existsSync(activeKitFilePath(toolsRoot))).toBe(true);

    // Quadrant 2 (equal version): Shell upgraded to bundled dev120 == active dev120 (verified on disk).
    // localmodelsComputerTool(installIfMissing: false) retires active.json cleanly without downloading.
    const equalResult = await localmodelsComputerTool(
      home,
      activeKit.toolSource,
      {
        installIfMissing: false,
        lingerVersion: "0.2.5",
        updateChannel: "next",
        publicKeys: signer.publicKeys,
      },
    );
    expect(equalResult?.python).toBe(activeKit.python);
    expect(existsSync(activeKitFilePath(toolsRoot))).toBe(false);
    const equalBundled = JSON.parse(
      await readFile(bundledKitFilePath(toolsRoot), "utf8"),
    ) as { kitDir: string; version?: string };
    expect(equalBundled.kitDir).toBe(activeKit.kitDir);

    // Explicit target override in resolveEffectiveToolSource is honored by bundled.json refresh.
    const altTarget =
      currentKitTarget() === "darwin-arm64" ? "linux-x64" : "darwin-arm64";
    const [altPlat, altArch] = altTarget.split("-") as [string, string];
    const altSha = "8".repeat(64);
    const altKitDir = path.join(toolsRoot, altSha);
    await mkdir(path.join(altKitDir, "python", "bin"), { recursive: true });
    await mkdir(path.join(altKitDir, "modules"), { recursive: true });
    await writeFile(
      path.join(altKitDir, "python", "bin", "python3"),
      "#!/bin/sh\n",
    );
    const altToolJson = JSON.stringify({
      schemaVersion: 1,
      platform: altPlat,
      arch: altArch,
      sourceCommit: "8".repeat(40),
      python: "python/bin/python3",
      moduleDir: "modules",
      assets: { "python/bin/python3": "a".repeat(64) },
    });
    await writeFile(path.join(altKitDir, "tool.json"), altToolJson, {
      mode: 0o600,
    });
    const altSource: LocalmodelsToolSource = {
      url: `https://downloads.example.com/kits/0.1.0.dev121/${altTarget}.tgz`,
      sha256: altSha,
      bytes: 102400,
      version: "0.1.0.dev121",
      sourceCommit: "8".repeat(40),
      manifestSha256: sha256Hex(altToolJson),
    };
    const altRes = await resolveEffectiveToolSource(home, altSource, {
      target: altTarget,
      lingerVersion: "0.2.5",
      retireStale: true,
    });
    expect(altRes.origin).toBe("bundled");
    const altBundled = JSON.parse(
      await readFile(bundledKitFilePath(toolsRoot), "utf8"),
    ) as { kitDir: string; version?: string };
    expect(altBundled.kitDir).toBe(altKitDir);
    expect(altBundled.version).toBe("0.1.0.dev121");
  });

  it("refuses to retire active.json on bundled_overtook_active when the overtaking bundled kit is absent or damaged on disk", async () => {
    const home = await makeTempHome();
    const toolsRoot = localmodelsToolsRoot(home);
    const signer = deriveTestSigner("test-overtake-guard", "81".repeat(32));

    const oldBundled = await createInstalledKitDir(
      toolsRoot,
      "1".repeat(64),
      "0.2.0",
      "1".repeat(40),
    );
    const activeKit = await createInstalledKitDir(
      toolsRoot,
      "2".repeat(64),
      "0.2.1",
      "2".repeat(40),
    );
    await writeFile(
      bundledKitFilePath(toolsRoot),
      `${JSON.stringify({
        schema: BUNDLED_KIT_RECORD_SCHEMA,
        kitDir: oldBundled.kitDir,
        python: oldBundled.python,
        moduleDirectory: oldBundled.moduleDir,
        version: "0.2.0",
        updatedAt: "2026-12-05T00:00:00Z",
      })}\n`,
      { mode: 0o600 },
    );
    const signedActive = buildSignedManifestRaw(signer, {
      channel: "stable",
      version: "0.2.1",
      npmVersion: "0.2.1",
      sha256: "2".repeat(64),
      sourceCommit: "2".repeat(40),
      manifestSha256: activeKit.manifestSha256,
    });
    await writeActiveKitRecord(toolsRoot, {
      schema: ACTIVE_KIT_RECORD_SCHEMA,
      manifestRaw: signedActive.manifestRaw,
      signature: signedActive.signature,
      target: currentKitTarget(),
      kitDir: activeKit.kitDir,
      updatedAt: "2026-12-06T01:02:03Z",
    });

    // Absent overtaking bundled kit (0.2.2) must leave active.json and bundled.json intact.
    const absentBundled: LocalmodelsToolSource = {
      url: `https://downloads.example.com/kits/0.2.2/${currentKitTarget()}.tgz`,
      sha256: "3".repeat(64),
      bytes: 102400,
      version: "0.2.2",
      sourceCommit: "3".repeat(40),
      manifestSha256: "4".repeat(64),
    };
    const absentRes = await resolveEffectiveToolSource(home, absentBundled, {
      publicKeys: signer.publicKeys,
      lingerVersion: "0.2.5",
      retireStale: true,
    });
    expect(absentRes.origin).toBe("bundled");
    expect(absentRes.reason).toBe("bundled_overtook_active");
    expect(absentRes.retiredStale).toBe(false);
    expect(existsSync(activeKitFilePath(toolsRoot))).toBe(true);

    // Damaged overtaking bundled kit on disk must also preserve active.json.
    const damagedBundled = await createInstalledKitDir(
      toolsRoot,
      "5".repeat(64),
      "0.2.3",
      "5".repeat(40),
    );
    await writeFile(
      path.join(damagedBundled.kitDir, "tool.json"),
      '{"corrupt":true}',
      { mode: 0o600 },
    );
    const damagedRes = await resolveEffectiveToolSource(
      home,
      damagedBundled.toolSource,
      {
        publicKeys: signer.publicKeys,
        lingerVersion: "0.2.5",
        retireStale: true,
      },
    );
    expect(damagedRes.origin).toBe("bundled");
    expect(damagedRes.reason).toBe("bundled_overtook_active");
    expect(damagedRes.retiredStale).toBe(false);
    expect(existsSync(activeKitFilePath(toolsRoot))).toBe(true);
    const bundledAfter = JSON.parse(
      await readFile(bundledKitFilePath(toolsRoot), "utf8"),
    ) as { kitDir: string; version?: string };
    expect(bundledAfter.kitDir).toBe(oldBundled.kitDir);
    expect(bundledAfter.version).toBe("0.2.0");
  });

  it("defers active.json retirement and bundled.json refresh in ensureLocalmodelsTool until staging succeeds", async () => {
    const home = await makeTempHome();
    const staging = await makeTempHome("linger-ensure-defer-");
    const toolsRoot = localmodelsToolsRoot(home);
    const signer = deriveTestSigner("test-ensure-defer", "82".repeat(32));

    await mkdir(path.dirname(regionFile(home)), { recursive: true });
    await writeFile(
      regionFile(home),
      JSON.stringify({
        schema: REGION_SCHEMA,
        region: "global",
        resolved_at: new Date().toISOString(),
        method: "probe",
      }),
      { mode: 0o600 },
    );

    const oldBundled = await createInstalledKitDir(
      toolsRoot,
      "1".repeat(64),
      "0.2.0",
      "1".repeat(40),
    );
    const activeKit = await createInstalledKitDir(
      toolsRoot,
      "2".repeat(64),
      "0.2.1",
      "2".repeat(40),
    );
    await writeFile(
      bundledKitFilePath(toolsRoot),
      `${JSON.stringify({
        schema: BUNDLED_KIT_RECORD_SCHEMA,
        kitDir: oldBundled.kitDir,
        python: oldBundled.python,
        moduleDirectory: oldBundled.moduleDir,
        version: "0.2.0",
        updatedAt: "2026-12-05T00:00:00Z",
      })}\n`,
      { mode: 0o600 },
    );
    const signedActive = buildSignedManifestRaw(signer, {
      channel: "stable",
      version: "0.2.1",
      npmVersion: "0.2.1",
      sha256: "2".repeat(64),
      sourceCommit: "2".repeat(40),
      manifestSha256: activeKit.manifestSha256,
    });
    await writeActiveKitRecord(toolsRoot, {
      schema: ACTIVE_KIT_RECORD_SCHEMA,
      manifestRaw: signedActive.manifestRaw,
      signature: signedActive.signature,
      target: currentKitTarget(),
      kitDir: activeKit.kitDir,
      updatedAt: "2026-12-06T01:02:03Z",
    });

    const newBundledPack = await packKitArchive(
      staging,
      "0.2.2",
      "3".repeat(40),
    );

    // Offline failure (no explicit origin passed -> goes through resolveToolForPrepare):
    // must reject without deleting active.json or modifying bundled.json.
    await expect(
      ensureLocalmodelsTool(
        home,
        {},
        {
          source: newBundledPack.toolSource,
          publicKeys: signer.publicKeys,
          fetcher: async () => new Response(null, { status: 404 }),
        },
      ),
    ).rejects.toThrow();
    expect(existsSync(activeKitFilePath(toolsRoot))).toBe(true);
    const bundledOffline = JSON.parse(
      await readFile(bundledKitFilePath(toolsRoot), "utf8"),
    ) as { kitDir: string; version?: string };
    expect(bundledOffline.kitDir).toBe(oldBundled.kitDir);

    // Online success: stages 0.2.2, retires active.json, and refreshes bundled.json to 0.2.2.
    const staged = await ensureLocalmodelsTool(
      home,
      {},
      {
        source: newBundledPack.toolSource,
        publicKeys: signer.publicKeys,
        fetcher: async () =>
          new Response(new Uint8Array(newBundledPack.archiveBytes), {
            headers: {
              "content-length": String(newBundledPack.archiveBytes.length),
            },
          }),
      },
    );
    expect(staged.sourceCommit).toBe("3".repeat(40));
    expect(existsSync(activeKitFilePath(toolsRoot))).toBe(false);
    const bundledOnline = JSON.parse(
      await readFile(bundledKitFilePath(toolsRoot), "utf8"),
    ) as { kitDir: string; version?: string };
    expect(bundledOnline.kitDir).toBe(
      path.join(toolsRoot, newBundledPack.toolSource.sha256),
    );
    expect(bundledOnline.version).toBe("0.2.2");
  });

  it("keeps excludeKitDir when clearActiveKitRecord fails with EBUSY so bundled.json is never overwritten with active.kitDir", async () => {
    const home = await makeTempHome();
    const toolsRoot = localmodelsToolsRoot(home);
    const signer = deriveTestSigner("test-ebusy-exclude", "83".repeat(32));

    const priorBundled = await createInstalledKitDir(
      toolsRoot,
      "1".repeat(64),
      "0.2.0",
      "1".repeat(40),
    );
    const equalActive = await createInstalledKitDir(
      toolsRoot,
      "2".repeat(64),
      "0.2.1",
      "2".repeat(40),
    );
    await writeFile(
      bundledKitFilePath(toolsRoot),
      `${JSON.stringify({
        schema: BUNDLED_KIT_RECORD_SCHEMA,
        kitDir: priorBundled.kitDir,
        python: priorBundled.python,
        moduleDirectory: priorBundled.moduleDir,
        version: "0.2.0",
        updatedAt: "2026-12-05T00:00:00Z",
      })}\n`,
      { mode: 0o600 },
    );
    const signedActive = buildSignedManifestRaw(signer, {
      channel: "stable",
      version: "0.2.1",
      npmVersion: "0.2.1",
      sha256: "2".repeat(64),
      sourceCommit: "2".repeat(40),
      manifestSha256: equalActive.manifestSha256,
    });
    await writeActiveKitRecord(toolsRoot, {
      schema: ACTIVE_KIT_RECORD_SCHEMA,
      manifestRaw: signedActive.manifestRaw,
      signature: signedActive.signature,
      target: currentKitTarget(),
      kitDir: equalActive.kitDir,
      updatedAt: "2026-12-06T01:02:03Z",
    });

    const activePath = activeKitFilePath(toolsRoot);
    const actualFsPromises =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    const rmSpy = vi
      .spyOn(fsPromises, "rm")
      .mockImplementation(async (target, opts) => {
        if (String(target) === activePath) {
          throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
        }
        return actualFsPromises.rm(target, opts);
      });

    try {
      // Equal-version overtake (new_bundled == active, same kitDir) with EBUSY unlink failure:
      // active.json stays on disk, so bundled.json must keep priorBundled (not active.kitDir).
      const equalRes = await resolveEffectiveToolSource(
        home,
        equalActive.toolSource,
        {
          publicKeys: signer.publicKeys,
          lingerVersion: "0.2.5",
          retireStale: true,
        },
      );
      expect(equalRes.origin).toBe("bundled");
      expect(equalRes.reason).toBe("bundled_overtook_active");
      expect(equalRes.retiredStale).toBe(false);
      expect(existsSync(activePath)).toBe(true);
      const bundledAfterEqual = JSON.parse(
        await readFile(bundledKitFilePath(toolsRoot), "utf8"),
      ) as { kitDir: string; version?: string };
      expect(bundledAfterEqual.kitDir).toBe(priorBundled.kitDir);
      expect(bundledAfterEqual.version).toBe("0.2.0");

      // Channel-disallowed active kit pointing at the same kitDir as bundled with EBUSY failure:
      // bundled.json must also remain untouched.
      const signedNext = buildSignedManifestRaw(signer, {
        channel: "next",
        version: "0.2.1rc1",
        npmVersion: "0.2.1-rc.1",
        sha256: "2".repeat(64),
        sourceCommit: "2".repeat(40),
        manifestSha256: equalActive.manifestSha256,
      });
      await writeActiveKitRecord(toolsRoot, {
        schema: ACTIVE_KIT_RECORD_SCHEMA,
        manifestRaw: signedNext.manifestRaw,
        signature: signedNext.signature,
        target: currentKitTarget(),
        kitDir: equalActive.kitDir,
        updatedAt: "2026-12-06T01:02:03Z",
      });
      const disallowedRes = await resolveEffectiveToolSource(
        home,
        equalActive.toolSource,
        {
          publicKeys: signer.publicKeys,
          lingerVersion: "0.2.5",
          updateChannel: "stable",
          retireStale: true,
        },
      );
      expect(disallowedRes.origin).toBe("bundled");
      expect(disallowedRes.reason).toBe("active_channel_disallowed");
      expect(disallowedRes.retiredStale).toBe(false);
      const bundledAfterDisallowed = JSON.parse(
        await readFile(bundledKitFilePath(toolsRoot), "utf8"),
      ) as { kitDir: string; version?: string };
      expect(bundledAfterDisallowed.kitDir).toBe(priorBundled.kitDir);
      expect(bundledAfterDisallowed.version).toBe("0.2.0");
    } finally {
      rmSpy.mockRestore();
    }
  });
});
