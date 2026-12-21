import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, readFileSync, statSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CANONICAL_RELEASE_BASE_URL,
  DEFAULT_KIT_PUBLIC_KEY_ID,
  parseLocalmodelsVersion,
} from "../ci/localmodels-pin-resolve.mjs";
import { canonicalLfBytes, sha256Hex } from "../sync-install-stack-pin.mjs";

export const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

export const PINNED_FILES = [
  "apps/desktop/distribution/darwin-arm64.json",
  "apps/desktop/distribution/linux-x64.json",
  "apps/desktop/distribution/win32-x64.json",
  "scripts/installs/stack.sh",
  "scripts/installs/stack.ps1",
  "scripts/install/install.sh",
  "scripts/install/install.ps1",
  "scripts/installs/README.md",
  ".agents/skills/verify-linger/features/first-run-local-model-setup.md",
  ".agents/skills/verify-linger/features/local-models-and-byok.md",
  ".agents/skills/verify-linger/models-setup.spec.ts",
] as const;

export const ALL_TARGETS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
  "win32-x64",
] as const;

const COMMITTED_STACK_SH = canonicalLfBytes(
  readFileSync(path.join(REPO_ROOT, "scripts/installs/stack.sh")),
).toString("utf8");
const COMMITTED_STACK_PS1 = canonicalLfBytes(
  readFileSync(path.join(REPO_ROOT, "scripts/installs/stack.ps1")),
).toString("utf8");

export interface SyntheticReleaseOptions {
  version: string;
  channel?: "stable" | "next";
  sequence?: number;
  keyId?: string;
  sourceCommit?: string;
  cliContract?: string;
  archiveLayout?: string;
  schema?: number;
  minDaemonVersion?: string;
  minLingerVersion?: string;
  maxLingerVersion?: string | null;
  omitTarget?: string;
  omitLaunchers?: boolean;
  mutateManifest?: (manifest: Record<string, unknown>) => void;
  mutateRelease?: (release: Record<string, unknown>) => void;
  tamperManifestBytesAfterSign?: boolean;
  badSignature?: boolean;
  omitSignature?: boolean;
  oversizedSignature?: boolean;
  tamperStackShDigestMismatch?: boolean;
  appendStackShBodyWithMatchingDigest?: string;
  appendStackPs1BodyWithMatchingDigest?: string;
  injectLineInStackShPinBlock?: string;
  mutateStackShText?: (text: string) => string;
  mutateStackPs1Text?: (text: string) => string;
}

export interface SyntheticReleaseBundle {
  version: string;
  npmVersion: string;
  sourceCommit: string;
  keyId: string;
  publicKeys: Record<string, string>;
  manifestBytes: Buffer;
  manifestSha256: string;
  manifestSignature?: string;
  releaseJsonText: string;
  stackShBytes: Buffer;
  stackPs1Bytes: Buffer;
  stackShSha256: string;
  stackPs1Sha256: string;
  kitShaByTarget: Record<string, string>;
  manifestShaByTarget: Record<string, string>;
}

export interface RepoFixtureOptions {
  extraTargets?: string[];
  includeHostFiles?: boolean;
  pinnedVersion?: string;
  targetVersions?: Record<string, string>;
  daemonVersion?: string;
  lingerVersions?: string[];
}

export interface FeedServerOptions {
  channelBundles?: Record<string, SyntheticReleaseBundle>;
}

export interface PinFixtureHarness {
  cleanup: () => Promise<void>;
  createTempDir: (prefix?: string) => Promise<string>;
  createRepoFixture: (opts?: string[] | RepoFixtureOptions) => Promise<string>;
  startFeedServer: (
    bundles: Record<string, SyntheticReleaseBundle>,
    options?: FeedServerOptions,
  ) => Promise<{ baseUrl: string; requests: string[] }>;
}

export function deterministicHex(seed: string, length = 64): string {
  return createHash("sha256").update(seed).digest("hex").slice(0, length);
}

export async function snapshotFiles(
  root: string,
  relPaths: readonly string[],
): Promise<Record<string, Buffer>> {
  const out: Record<string, Buffer> = {};
  for (const rel of relPaths) {
    out[rel] = await readFile(path.join(root, rel));
  }
  return out;
}

function replaceBlock(
  source: string,
  beginMarker: string,
  endMarker: string,
  replacement: string,
): string {
  const pattern = new RegExp(
    `^${beginMarker}\\n[\\s\\S]*?\\n${endMarker}$`,
    "m",
  );
  if (!pattern.test(source)) {
    throw new Error(`Missing ${beginMarker}..${endMarker}`);
  }
  return source.replace(pattern, replacement);
}

export function buildSyntheticRelease(
  opts: SyntheticReleaseOptions,
): SyntheticReleaseBundle {
  const { version, npmVersion, isPrerelease } = parseLocalmodelsVersion(
    opts.version,
  );
  const channel = opts.channel ?? (isPrerelease ? "next" : "stable");
  const keyId = opts.keyId ?? DEFAULT_KIT_PUBLIC_KEY_ID;
  const sourceCommit =
    opts.sourceCommit ?? deterministicHex(`commit:${version}`, 40);
  const runtimeVersions = {
    antigravity: "1.6.0",
    claude: "2.2.10",
    codex: "0.180.0",
    pi: "1.6.1",
  };
  const runtimeBaselines = {
    antigravity: "1.5.12",
    claude: "2.1.282",
    codex: "0.166.0",
    pi: "1.2.0",
  };

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const spkiBase64 = (
    publicKey.export({ format: "der", type: "spki" }) as Buffer
  ).toString("base64");

  const manifestKits: Record<string, Record<string, unknown>> = {};
  const releaseKits: Record<string, Record<string, unknown>> = {};
  const releaseRuntimes: Record<string, Record<string, unknown>> = {};
  const kitShaByTarget: Record<string, string> = {};
  const manifestShaByTarget: Record<string, string> = {};
  const stackShKitLines: string[] = [];
  const stackShBootstrapLines: string[] = [];
  const stackPs1KitLines: string[] = [];
  const stackPs1BootstrapLines: string[] = [];

  for (let i = 0; i < ALL_TARGETS.length; i += 1) {
    const target = ALL_TARGETS[i];
    const pythonPath =
      target === "win32-x64" ? "python/python.exe" : "python/bin/python3.12";
    const kitSha = deterministicHex(`kit:${version}:${target}`);
    const manifestSha = deterministicHex(`manifest:${version}:${target}`);
    const inventorySha = deterministicHex(`inv:${version}:${target}`);
    const kitBytes = 2_400_000 + i * 111;
    const rtPkg = `@simplexai/localmodels-python-${target}`;
    const rtName = `localmodels-python-${target}`;
    const rtVersion = `3.12.16-r20261201.h${deterministicHex(`rtver:${version}:${target}`, 12)}`;
    const rtSha = deterministicHex(`rtsha:${version}:${target}`);
    const rtManifestSha = deterministicHex(`rtman:${version}:${target}`);
    const rtInvSha = deterministicHex(`rtinv:${version}:${target}`);
    const rtSourceSha = deterministicHex(`rtsrc:${version}:${target}`);
    const rtBytes = 11_500_000 + i * 500;
    const rtCdnUrl = `${CANONICAL_RELEASE_BASE_URL}/python/${rtVersion}/${target}.tgz`;
    const rtMirrors = [
      `https://registry.npmjs.org/${rtPkg}/-/${rtName}-${rtVersion}.tgz`,
      `https://cdn.npmmirror.com/packages/${rtPkg}/${rtVersion}/${rtName}-${rtVersion}.tgz`,
    ];

    kitShaByTarget[target] = kitSha;
    manifestShaByTarget[target] = manifestSha;
    if (opts.omitTarget !== target) {
      const entry: Record<string, unknown> = {
        url: `${CANONICAL_RELEASE_BASE_URL}/${version}/${target}.tgz`,
        mirrors: [
          `https://registry.npmjs.org/@simplexai/localmodels-${target}/-/localmodels-${target}-${npmVersion}.tgz`,
          `https://cdn.npmmirror.com/packages/@simplexai/localmodels-${target}/${npmVersion}/localmodels-${target}-${npmVersion}.tgz`,
        ],
        sha256: kitSha,
        bytes: kitBytes,
        sourceCommit,
        manifestSha256: manifestSha,
      };
      if ((opts.archiveLayout ?? "npm-package-v2") !== "npm-package-v1") {
        entry.pythonRuntime = {
          package: rtPkg,
          version: rtVersion,
          url: rtCdnUrl,
          mirrors: rtMirrors,
          sha256: rtSha,
          bytes: rtBytes,
          manifestSha256: rtManifestSha,
          python: pythonPath,
        };
      }
      manifestKits[target] = entry;
    }

    releaseKits[target] = {
      bootstrap: {
        entries: 380,
        files: 365,
        inventorySha256: inventorySha,
        moduleDir: "modules",
        python: pythonPath,
      },
      bytes: kitBytes,
      manifestSha256: manifestSha,
      pythonRuntime: {
        bytes: rtBytes,
        manifestSha256: rtManifestSha,
        package: rtPkg,
        python: pythonPath,
        sha256: rtSha,
        version: rtVersion,
      },
      sha256: kitSha,
      sourceCommit,
      url: `https://registry.npmjs.org/@simplexai/localmodels-${target}/-/localmodels-${target}-${npmVersion}.tgz`,
    };
    releaseRuntimes[target] = {
      bytes: rtBytes,
      cdnUrl: rtCdnUrl,
      manifestSha256: rtManifestSha,
      package: rtPkg,
      sha256: rtSha,
      url: rtMirrors[0],
      version: rtVersion,
    };
    if (target !== "win32-x64") {
      stackShKitLines.push(
        `STACK_KIT_${target.replaceAll("-", "_")}='${kitSha}'`,
      );
      stackShBootstrapLines.push(
        `  ${target}) manifest='${manifestSha}'; inventory='${inventorySha}'; bytes='${kitBytes}'; files='365'; entries='380'; python='${pythonPath}'; modules='modules'; rt_package='${rtPkg}'; rt_version='${rtVersion}'; rt_py_version='3.12.16'; rt_py_release='20261201'; rt_source_sha='${rtSourceSha}'; rt_kit='${rtSha}'; rt_manifest='${rtManifestSha}'; rt_inventory='${rtInvSha}'; rt_bytes='${rtBytes}'; rt_files='1020'; rt_entries='1140' ;;`,
      );
    }
    stackPs1KitLines.push(`    '${target}' = '${kitSha}'`);
    stackPs1BootstrapLines.push(
      [
        `    '${target}' = @{`,
        `        manifest = '${manifestSha}'`,
        `        inventory = '${inventorySha}'`,
        `        bytes = '${kitBytes}'`,
        `        files = '365'`,
        `        entries = '380'`,
        `        python = '${pythonPath}'`,
        `        modules = 'modules'`,
        `        rt_package = '${rtPkg}'`,
        `        rt_version = '${rtVersion}'`,
        `        rt_py_version = '3.12.16'`,
        `        rt_py_release = '20261201'`,
        `        rt_source_sha = '${rtSourceSha}'`,
        `        rt_kit = '${rtSha}'`,
        `        rt_manifest = '${rtManifestSha}'`,
        `        rt_inventory = '${rtInvSha}'`,
        `        rt_bytes = '${rtBytes}'`,
        `        rt_files = '1020'`,
        `        rt_entries = '1140'`,
        `    }`,
      ].join("\n"),
    );
  }

  const runtimesPair = Object.entries(runtimeVersions)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  const baselinesPair = Object.entries(runtimeBaselines)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");

  const shPinBlock = [
    "# >>> release pin",
    `STACK_VERSION='${version}'`,
    `STACK_SOURCE_COMMIT='${sourceCommit}'`,
    `STACK_NPM_VERSION='${npmVersion}'`,
    `STACK_CAPABILITIES='{"library":"2.1","speech":"1.1","tts":"1.0"}'`,
    "# shellcheck disable=SC2034",
    `STACK_RUNTIMES='${runtimesPair}'`,
    "# shellcheck disable=SC2034",
    `STACK_RUNTIME_BASELINES='${baselinesPair}'`,
    ...stackShKitLines,
    ...(opts.injectLineInStackShPinBlock
      ? [opts.injectLineInStackShPinBlock]
      : []),
    "# <<< release pin",
  ].join("\n");

  const shBootBlock = [
    "# >>> bootstrap targets",
    'case "$target" in',
    ...stackShBootstrapLines,
    "  *) die 'release lacks bootstrap pins' ;;",
    "esac",
    "# <<< bootstrap targets",
  ].join("\n");

  const ps1PinBlock = [
    "# >>> release pin",
    `$StackVersion = '${version}'`,
    `$StackSourceCommit = '${sourceCommit}'`,
    `$StackNpmVersion = '${npmVersion}'`,
    "$StackKits = @{",
    ...stackPs1KitLines,
    "}",
    "$StackBootstrap = @{",
    ...stackPs1BootstrapLines,
    "}",
    "# <<< release pin",
  ].join("\n");

  let stackShText = replaceBlock(
    COMMITTED_STACK_SH,
    "# >>> release pin",
    "# <<< release pin",
    shPinBlock,
  );
  stackShText = replaceBlock(
    stackShText,
    "# >>> bootstrap targets",
    "# <<< bootstrap targets",
    shBootBlock,
  );
  if (opts.appendStackShBodyWithMatchingDigest) {
    stackShText += `${opts.appendStackShBodyWithMatchingDigest}\n`;
  }
  if (opts.mutateStackShText) {
    stackShText = opts.mutateStackShText(stackShText);
  }

  let stackPs1Text = replaceBlock(
    COMMITTED_STACK_PS1,
    "# >>> release pin",
    "# <<< release pin",
    ps1PinBlock,
  );
  if (opts.appendStackPs1BodyWithMatchingDigest) {
    stackPs1Text += `${opts.appendStackPs1BodyWithMatchingDigest}\n`;
  }
  if (opts.mutateStackPs1Text) {
    stackPs1Text = opts.mutateStackPs1Text(stackPs1Text);
  }

  const canonicalSh = canonicalLfBytes(Buffer.from(stackShText, "utf8"));
  const canonicalPs1 = canonicalLfBytes(Buffer.from(stackPs1Text, "utf8"));
  const stackShSha256 = sha256Hex(canonicalSh);
  const stackPs1Sha256 = sha256Hex(canonicalPs1);

  const manifestObj: Record<string, unknown> = {
    schema: opts.schema ?? 2,
    keyId,
    channel,
    sequence: opts.sequence ?? 1_050_000_001,
    publishedAt: "2026-12-17T12:00:00Z",
    version,
    npmVersion,
    sourceCommit,
    compatibility: {
      archiveLayout: opts.archiveLayout ?? "npm-package-v2",
      cliContract: opts.cliContract ?? "4.0",
      diskSchemas: {
        libraryJob: "localmodels.library-job/v1",
        libraryStatus: "localmodels.library-status/v1",
        runtimeIndex: "localmodels.runtime-index/v1",
        speechStatus: "localmodels.speech-status/v1",
        ttsStatus: "localmodels.tts-status/v1",
      },
      httpContracts: { speechSidecar: 1, ttsSidecar: 1 },
      kitPythonMinor: "3.12",
      maxCatalogModels: 256,
      maxLingerVersion:
        opts.maxLingerVersion !== undefined ? opts.maxLingerVersion : null,
      minDaemonVersion: opts.minDaemonVersion ?? "0.78.0",
      minLingerVersion: opts.minLingerVersion ?? "0.2.4",
    },
    rollout: { percent: 100, salt: version },
    runtimeVersions,
    runtimeBaselines,
    kits: manifestKits,
  };
  if (opts.mutateManifest) opts.mutateManifest(manifestObj);

  const signedManifestBytes = Buffer.from(
    `${JSON.stringify(manifestObj, null, 2)}\n`,
    "utf8",
  );
  const sigBuf = sign(null, signedManifestBytes, privateKey);
  if (opts.badSignature) sigBuf[0] ^= 0xff;
  const manifestBytes = opts.tamperManifestBytesAfterSign
    ? Buffer.concat([signedManifestBytes, Buffer.from(" ")])
    : signedManifestBytes;
  const manifestSignature = opts.omitSignature
    ? undefined
    : opts.oversizedSignature
      ? `${"A".repeat(5000)}\n`
      : `${sigBuf.toString("base64")}\n`;

  const releaseObj: Record<string, unknown> = {
    schemaVersion: 1,
    archiveLayout: "npm-package-v2",
    baseUrl: `${CANONICAL_RELEASE_BASE_URL}/${version}`,
    version,
    npmVersion,
    sourceCommit,
    runtimeVersions,
    runtimeBaselines,
    kits: releaseKits,
    runtimes: releaseRuntimes,
    ...(opts.omitLaunchers
      ? {}
      : {
          launchers: {
            "stack.sh": {
              version,
              sourceCommit,
              sha256: stackShSha256,
              bytes: canonicalSh.length,
            },
            "stack.ps1": {
              version,
              sourceCommit,
              sha256: stackPs1Sha256,
              bytes: canonicalPs1.length,
            },
          },
        }),
  };
  if (opts.mutateRelease) opts.mutateRelease(releaseObj);

  const servedStackShBytes = opts.tamperStackShDigestMismatch
    ? Buffer.concat([canonicalSh, Buffer.from("# tampered-after-digest\n")])
    : canonicalSh;

  return {
    version,
    npmVersion,
    sourceCommit,
    keyId,
    publicKeys: { [DEFAULT_KIT_PUBLIC_KEY_ID]: spkiBase64 },
    manifestBytes,
    manifestSha256: sha256Hex(manifestBytes),
    manifestSignature,
    releaseJsonText: `${JSON.stringify(releaseObj, null, 2)}\n`,
    stackShBytes: servedStackShBytes,
    stackPs1Bytes: canonicalPs1,
    stackShSha256,
    stackPs1Sha256,
    kitShaByTarget,
    manifestShaByTarget,
  };
}

export function createPinFixtureHarness(): PinFixtureHarness {
  const tempDirs: string[] = [];
  const servers: http.Server[] = [];

  async function cleanup(): Promise<void> {
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => rm(dir, { recursive: true, force: true })),
    );
  }

  async function createTempDir(prefix = "localmodels-pin-"): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function createRepoFixture(
    optsOrTargets: string[] | RepoFixtureOptions = {},
  ): Promise<string> {
    const opts: RepoFixtureOptions = Array.isArray(optsOrTargets)
      ? { extraTargets: optsOrTargets }
      : optsOrTargets;
    const root = await createTempDir("linger-pin-repo-");
    const filesToCopy: string[] = [...PINNED_FILES];
    if (
      opts.includeHostFiles ||
      opts.daemonVersion !== undefined ||
      opts.lingerVersions !== undefined
    ) {
      filesToCopy.push(
        "apps/computer/package.json",
        "docs/changelog/releases.json",
      );
    }
    for (const rel of filesToCopy) {
      const src = path.join(REPO_ROOT, rel);
      const dst = path.join(root, rel);
      await mkdir(path.dirname(dst), { recursive: true });
      await copyFile(src, dst);
      if (process.platform !== "win32") {
        chmodSync(dst, statSync(src).mode & 0o777);
      }
    }
    for (const extraTarget of opts.extraTargets ?? []) {
      const [platform, arch] = extraTarget.split("-");
      const template = JSON.parse(
        await readFile(
          path.join(REPO_ROOT, "apps/desktop/distribution/linux-x64.json"),
          "utf8",
        ),
      ) as Record<string, unknown>;
      template.platform = platform;
      template.arch = arch;
      await writeFile(
        path.join(root, `apps/desktop/distribution/${extraTarget}.json`),
        `${JSON.stringify(template, null, 2)}\n`,
        "utf8",
      );
    }
    if (opts.pinnedVersion || opts.targetVersions) {
      for (const target of ["darwin-arm64", "linux-x64", "win32-x64"]) {
        const targetVersion =
          opts.targetVersions?.[target] ?? opts.pinnedVersion;
        if (!targetVersion) continue;
        const distPath = path.join(
          root,
          "apps",
          "desktop",
          "distribution",
          `${target}.json`,
        );
        const doc = JSON.parse(await readFile(distPath, "utf8")) as {
          localmodelsTool: { version: string };
        };
        doc.localmodelsTool.version = targetVersion;
        await writeFile(distPath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
      }
    }
    if (opts.daemonVersion !== undefined) {
      const pkgPath = path.join(root, "apps", "computer", "package.json");
      const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as {
        version: string;
      };
      pkg.version = opts.daemonVersion;
      await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
    }
    if (opts.lingerVersions !== undefined) {
      const changelogPath = path.join(
        root,
        "docs",
        "changelog",
        "releases.json",
      );
      const doc = {
        schema: 1,
        releases: opts.lingerVersions.map((version) => ({
          version,
          publishedAt: "2026-12-18",
        })),
      };
      await writeFile(
        changelogPath,
        `${JSON.stringify(doc, null, 2)}\n`,
        "utf8",
      );
    }
    return root;
  }

  async function startFeedServer(
    bundles: Record<string, SyntheticReleaseBundle>,
    options: FeedServerOptions = {},
  ): Promise<{ baseUrl: string; requests: string[] }> {
    const requests: string[] = [];
    const channelBundles = options.channelBundles ?? {};
    const server = http.createServer((req, res) => {
      const reqPath = req.url ?? "/";
      requests.push(reqPath);
      const chanMatch =
        /^\/cli\/localmodels\/(channels\/[^/]+\/[^/]+)\/(manifest\.json(?:\.sig)?)$/.exec(
          reqPath,
        );
      if (chanMatch) {
        const [, channelKey, fileName] = chanMatch;
        const bundle = channelBundles[channelKey];
        if (!bundle) return void res.writeHead(404).end("unknown channel");
        if (fileName === "manifest.json") {
          res.writeHead(200, { "content-type": "application/json" });
          return void res.end(bundle.manifestBytes);
        }
        if (bundle.manifestSignature === undefined) {
          return void res.writeHead(404).end("missing signature");
        }
        res.writeHead(200, { "content-type": "text/plain" });
        return void res.end(bundle.manifestSignature);
      }

      const match = /^\/cli\/localmodels\/([^/]+)\/([^/]+)$/.exec(reqPath);
      if (!match) return void res.writeHead(404).end("not found");
      const [, version, fileName] = match;
      const bundle = bundles[version];
      if (!bundle) return void res.writeHead(404).end("unknown version");
      if (fileName === "manifest.json") {
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(bundle.manifestBytes);
      }
      if (fileName === "manifest.json.sig") {
        if (bundle.manifestSignature === undefined) {
          return void res.writeHead(404).end("missing signature");
        }
        res.writeHead(200, { "content-type": "text/plain" });
        return void res.end(bundle.manifestSignature);
      }
      if (fileName === "release.json") {
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(bundle.releaseJsonText);
      }
      if (fileName === "stack.sh") {
        res.writeHead(200, { "content-type": "text/plain" });
        return void res.end(bundle.stackShBytes);
      }
      if (fileName === "stack.ps1") {
        res.writeHead(200, { "content-type": "text/plain" });
        return void res.end(bundle.stackPs1Bytes);
      }
      res.writeHead(404).end("unknown file");
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Failed to bind local feed test server");
    }
    return {
      baseUrl: `http://127.0.0.1:${address.port}/cli/localmodels`,
      requests,
    };
  }

  return { cleanup, createTempDir, createRepoFixture, startFeedServer };
}
