import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import {
  BUNDLE_IDS,
  computeBundleInputHash,
  computeLocalmodelsBundleSpecs,
  computeNativeDepsHash,
  planBundleBuilds,
} from "../../scripts/compute-bundle-inputs.mjs";
import {
  assembleManifestV3,
  packageBackendBundle,
  packageNodeNativeDepsBundle,
  packageWebBundle,
  packDeterministicTarZst,
  signManifestV3,
  summarizeManifestRelease,
} from "../../scripts/build-app-bundles.mjs";
import { resolveTargetModelsManifest } from "../../scripts/stage-v2-node-native-deps.mjs";
import { verifyAppManifestV3 } from "./update-manifest.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const SAMPLE_LOCKFILE = `lockfileVersion: '9.0'
packages:
  '@livekit/rtc-ffi-bindings@0.13.34':
    resolution: {integrity: sha512-livekitRtcHash==}
  'better-sqlite3@11.0.0':
    resolution: {integrity: sha512-sqliteHash==}
  'sharp@0.34.1':
    resolution: {integrity: sha512-sharpHash==}
  'hono@4.12.31':
    resolution: {integrity: sha512-honoPureJsHash==}
`;

async function createMiniRepo(): Promise<string> {
  const root = await makeTempDir("linger-mini-repo-");
  const files: Record<string, string> = {
    ".node-version": "26.6.0\n",
    "pnpm-lock.yaml": SAMPLE_LOCKFILE,
    "apps/web/src/App.tsx": "export const App = () => 'v1';\n",
    "apps/node-services/src/main.ts": "export const run = () => 'v1';\n",
    "apps/node-services/prompts/memory/system.md": "# Prompt v1\n",
    "apps/teamhub/cmd/teamhub/main.go": "package main\nfunc main() {}\n",
    "apps/computer/local-daemon/cmd/main.go": "package main\nfunc main() {}\n",
    "apps/linger-installer/src/main.ts": "export const install = () => {};\n",
    "packages/service-kit/src/index.ts": "export const kit = 1;\n",
    "skills/builtin/catalog.yaml": "skills: []\n",
  };
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
  return root;
}

describe("V2 bundle versioning & inputHash planner", () => {
  it("keeps nativeDepsHash stable when pure JS deps change, and bumps when native dep changes", () => {
    const base = computeNativeDepsHash(SAMPLE_LOCKFILE, {
      target: "darwin-arm64",
      nodeMajor: "26",
    });
    expect(base.packageCount).toBe(3); // @livekit/rtc-ffi-bindings, better-sqlite3, sharp (not hono)

    const pureJsEdited = SAMPLE_LOCKFILE.replace(
      "honoPureJsHash==",
      "honoPureJsHashV2==",
    );
    const afterJsEdit = computeNativeDepsHash(pureJsEdited, {
      target: "darwin-arm64",
      nodeMajor: "26",
    });
    expect(afterJsEdit.hash).toBe(base.hash);

    const nativeEdited = SAMPLE_LOCKFILE.replace(
      "sharpHash==",
      "sharpHashV2==",
    );
    const afterNativeEdit = computeNativeDepsHash(nativeEdited, {
      target: "darwin-arm64",
      nodeMajor: "26",
    });
    expect(afterNativeEdit.hash).not.toBe(base.hash);
  });

  it("reuses unchanged bundles and rebuilds only affected modules on web-only or shared-package edits", async () => {
    const repo = await createMiniRepo();
    const initialPlan = planBundleBuilds(repo, { useFs: true });
    expect(initialPlan.toBuild).toEqual([...BUNDLE_IDS]);

    // Build a synthetic previous Schema 3 manifest from the initial plan.
    const fakeBuilt: Record<string, unknown> = {};
    for (const id of BUNDLE_IDS) {
      const entry = initialPlan.bundles[id]!;
      const art = {
        fileName: `${id}-111111111111.tar.zst`,
        artifactId: `${id}-111111111111`,
        sha256: "a".repeat(64),
        size: 1024,
      };
      fakeBuilt[id] =
        entry.arch === "noarch"
          ? art
          : { "darwin-arm64": art, "win32-x64": art, "linux-x64": art };
    }
    const prevManifest = assembleManifestV3({
      appVersion: "0.2.14",
      plan: initialPlan,
      builtArtifacts: fakeBuilt,
      baseUrl: "https://cdn.example.com/linger",
    });

    // 1. Edit ONLY apps/web/src/App.tsx -> only `web` should rebuild (backend + node-native-deps reused)!
    await writeFile(
      path.join(repo, "apps/web/src/App.tsx"),
      "export const App = () => 'v2';\n",
    );
    const webOnlyPlan = planBundleBuilds(repo, {
      useFs: true,
      prevManifest,
    });
    expect(webOnlyPlan.toBuild).toEqual(["web"]);
    expect(webOnlyPlan.reused).toEqual(["backend", "node-native-deps"]);

    // 2. Edit ONLY apps/teamhub/cmd/teamhub/main.go -> only `backend` rebuilds (`web` and `node-native-deps` reused!)
    await writeFile(
      path.join(repo, "apps/web/src/App.tsx"),
      "export const App = () => 'v1';\n",
    );
    await writeFile(
      path.join(repo, "apps/teamhub/cmd/teamhub/main.go"),
      "package main\nfunc main() { println(2) }\n",
    );
    const backendOnlyPlan = planBundleBuilds(repo, {
      useFs: true,
      prevManifest,
    });
    expect(backendOnlyPlan.toBuild).toEqual(["backend"]);
    expect(backendOnlyPlan.reused).toEqual(["web", "node-native-deps"]);

    // 3. Edit ONLY packages/service-kit -> triggers `web` + `backend`, NEVER `node-native-deps`!
    const baselineDepsHash = computeBundleInputHash(repo, "node-native-deps", {
      useFs: true,
    }).inputHash;
    await writeFile(
      path.join(repo, "packages/service-kit/src/index.ts"),
      "export const kit = 2;\n",
    );
    const kitPlan = planBundleBuilds(repo, { useFs: true, prevManifest });
    expect(kitPlan.toBuild).toEqual(["web", "backend"]);
    expect(kitPlan.reused).toEqual(["node-native-deps"]);
    expect(
      computeBundleInputHash(repo, "node-native-deps", { useFs: true })
        .inputHash,
    ).toBe(baselineDepsHash);
  });

  it("packs deterministic .tar.zst bundles and assembles + Ed25519-signs Schema 3 manifest with inherited URLs", async () => {
    const repo = await createMiniRepo();
    const outDir = await makeTempDir("linger-pack-out-");
    const packed = await packDeterministicTarZst(
      path.join(repo, "apps/web"),
      outDir,
      "web",
    );
    expect(packed.artifactId).toMatch(/^web-[0-9a-f]{12}$/);
    expect(packed.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(packed.size).toBeGreaterThan(0);

    const plan = planBundleBuilds(repo, { useFs: true });
    const builtArtifacts: Record<string, unknown> = {};
    for (const id of BUNDLE_IDS) {
      const entry = plan.bundles[id]!;
      const art =
        id === "web"
          ? packed
          : { ...packed, artifactId: `${id}-${packed.sha256.slice(0, 12)}` };
      builtArtifacts[id] =
        entry.arch === "noarch"
          ? art
          : { "darwin-arm64": art, "win32-x64": art, "linux-x64": art };
    }
    const manifest = assembleManifestV3({
      appVersion: "0.2.15",
      channel: "stable",
      rollout: { percent: 25 },
      plan,
      builtArtifacts,
      baseUrl: "https://cdn.example.com/linger",
      mirrorBaseUrls: ["https://mirror.example.com/linger"],
    });

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privPem = privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString();
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const { bytes, signatureBase64 } = signManifestV3(
      manifest,
      privPem,
      pubPem,
    );
    const verified = verifyAppManifestV3(bytes, signatureBase64, pubPem);
    expect(verified.appVersion).toBe("0.2.15");
    expect(verified.rollout.percent).toBe(25);
    expect(verified.bundles.web.artifact.mirrors).toEqual([
      `https://mirror.example.com/linger/bundles/web/${packed.fileName}`,
    ]);

    // P2: When a subsequent release rebuilds artifacts (even with plan=BUILD)
    // and `web`'s deterministic .tar.zst sha256 matches the previous manifest,
    // assembleManifestV3 automatically inherits originAppVersion and URL.
    const nextBackend = {
      ...packed,
      fileName: "backend-bbbbbbbbbbbb.tar.zst",
      artifactId: "backend-bbbbbbbbbbbb",
      sha256: "b".repeat(64),
    };
    const nextManifest = assembleManifestV3({
      appVersion: "0.2.16",
      channel: "stable",
      plan,
      prevManifest: manifest,
      builtArtifacts: {
        ...builtArtifacts,
        backend: {
          "darwin-arm64": nextBackend,
          "win32-x64": nextBackend,
          "linux-x64": nextBackend,
        },
      },
      baseUrl: "https://cdn-new.example.com/linger",
    });
    expect(nextManifest.bundles.web.originAppVersion).toBe("0.2.15");
    expect(nextManifest.bundles.web.artifact.url).toBe(
      manifest.bundles.web.artifact.url,
    );
    expect(nextManifest.bundles.backend.originAppVersion).toBe("0.2.16");
    expect(nextManifest.bundles.backend.targets["darwin-arm64"]?.url).toBe(
      "https://cdn-new.example.com/linger/bundles/backend/backend-bbbbbbbbbbbb.tar.zst",
    );
  });

  it("resolves target-specific model manifests from pnpm-lock.yaml including CRLF", () => {
    const lockfile = [
      "lockfileVersion: '9.0'",
      "packages:",
      "  '@livekit/local-inference-darwin-arm64@0.2.7':",
      "    resolution: {integrity: sha512-darwinArmHash==}",
      "    cpu: [arm64]",
      "    os: [darwin]",
      "  '@livekit/local-inference-linux-x64-gnu@0.2.7':",
      "    resolution: {integrity: sha512-linuxX64Hash==}",
      "    cpu: [x64]",
      "    os: [linux]",
      "  '@livekit/local-inference-win32-x64-msvc@0.2.7':",
      "    resolution: {integrity: sha512-winX64Hash==}",
      "    cpu: [x64]",
      "    os: [win32]",
      "snapshots:",
      "  '@livekit/local-inference@0.2.7': {}",
    ].join("\r\n");

    const mac = resolveTargetModelsManifest(lockfile, "darwin-arm64");
    expect(Object.keys(mac.packages)).toEqual([
      "@livekit/local-inference-darwin-arm64",
    ]);
    const linux = resolveTargetModelsManifest(lockfile, "linux-x64");
    expect(Object.keys(linux.packages)).toEqual([
      "@livekit/local-inference-linux-x64-gnu",
    ]);
    const win = resolveTargetModelsManifest(lockfile, "win32-x64");
    expect(Object.keys(win.packages)).toEqual([
      "@livekit/local-inference-win32-x64-msvc",
    ]);
  });

  it("packages web, backend (with models.json & teamhub-cli filtering), and node-native-deps into flat GitHub Release URLs", async () => {
    const repo = await createMiniRepo();
    await writeFile(
      path.join(repo, "pnpm-lock.yaml"),
      `${SAMPLE_LOCKFILE}  '@livekit/local-inference-darwin-arm64@0.2.7':\n    resolution: {integrity: sha512-macModelHash==}\n    cpu: [arm64]\n    os: [darwin]\n  '@livekit/local-inference-win32-x64-msvc@0.2.7':\n    resolution: {integrity: sha512-winModelHash==}\n    cpu: [x64]\n    os: [win32]\n`,
      "utf8",
    );

    const webDist = await makeTempDir("linger-web-dist-");
    await writeFile(
      path.join(webDist, "index.html"),
      "<!doctype html><h1>Web</h1>\n",
    );
    const staticHost = path.join(repo, "apps/web/static-host.mjs");
    await mkdir(path.dirname(staticHost), { recursive: true });
    await writeFile(staticHost, "export const host = true;\n");

    const outDir = await makeTempDir("linger-bundles-out-");
    const unbundledHost = path.join(outDir, "unbundled-static-host.mjs");
    await writeFile(
      unbundledHost,
      'import sirv from "sirv";\nconsole.log(sirv);\n',
    );
    await expect(
      packageWebBundle({
        webDistDir: webDist,
        staticHostPath: unbundledHost,
        outDir: path.join(outDir, "bundles/web"),
      }),
    ).rejects.toThrow("standalone bundled static-host.mjs");

    const webPacked = await packageWebBundle({
      webDistDir: webDist,
      staticHostPath: staticHost,
      outDir: path.join(outDir, "bundles/web"),
    });
    expect(webPacked.fileName).toMatch(/^web-[0-9a-f]{12}\.tar\.zst$/);

    const teamhubDir = await makeTempDir("linger-th-");
    await writeFile(path.join(teamhubDir, "teamhub"), "bin");
    const nsDir = await makeTempDir("linger-ns-");
    await mkdir(path.join(nsDir, "dist"), { recursive: true });
    await writeFile(
      path.join(nsDir, "dist/supervisor.js"),
      "console.log(1);\n",
    );
    const daemonDir = await makeTempDir("linger-daemon-");
    await writeFile(path.join(daemonDir, "linger-computer-daemon"), "bin");
    const cliDir = await makeTempDir("linger-cli-");
    await writeFile(path.join(cliDir, "teamhub"), "#!/bin/sh\n");
    await writeFile(path.join(cliDir, "teamhub.exe"), "winbin");
    await writeFile(path.join(cliDir, "teamhub.cmd"), "@echo off\n");

    const macBackend = await packageBackendBundle({
      target: "darwin-arm64",
      repoRoot: repo,
      outDir: path.join(outDir, "bundles/backend"),
      teamhubDir,
      nodeServicesDir: nsDir,
      skillsDir: path.join(repo, "skills/builtin"),
      computerDaemonDir: daemonDir,
      teamhubCliDir: cliDir,
      signed: "developer-id",
    });
    expect(macBackend.signed).toBe("developer-id");

    // Extract and inspect the packed macOS backend bundle layout.
    const extractDir = await makeTempDir("linger-extract-");
    const tarFile = path.join(extractDir, "backend.tar");
    await pipeline(
      createReadStream(macBackend.filePath),
      createZstdDecompress(),
      createWriteStream(tarFile),
    );
    execFileSync("tar", ["-xf", tarFile, "-C", extractDir]);
    const extractedModels = JSON.parse(
      await readFile(
        path.join(extractDir, "node-services/models.json"),
        "utf8",
      ),
    ) as { packages: Record<string, unknown> };
    expect(Object.keys(extractedModels.packages)).toEqual([
      "@livekit/local-inference-darwin-arm64",
    ]);
    const extractedPkg = JSON.parse(
      await readFile(
        path.join(extractDir, "node-services/package.json"),
        "utf8",
      ),
    ) as { type: string };
    expect(extractedPkg.type).toBe("module");
    const cliFiles = execFileSync("tar", ["-tf", tarFile], {
      encoding: "utf8",
    });
    expect(cliFiles).toContain("computer-daemon/teamhub-cli/teamhub");
    expect(cliFiles).not.toContain("teamhub.cmd");
    expect(cliFiles).not.toContain("teamhub.exe");

    const depsSrc = await makeTempDir("linger-deps-src-");
    await mkdir(path.join(depsSrc, "node_modules"), { recursive: true });
    await writeFile(path.join(depsSrc, "node_modules/marker.txt"), "ok\n");
    const macDeps = await packageNodeNativeDepsBundle({
      sourceDir: depsSrc,
      target: "darwin-arm64",
      outDir: path.join(outDir, "bundles/node-native-deps"),
      signed: "developer-id",
    });

    const plan = planBundleBuilds(repo, { useFs: true });
    const builtArtifacts = {
      web: webPacked,
      backend: {
        "darwin-arm64": macBackend,
        "win32-x64": macBackend,
        "linux-x64": macBackend,
      },
      "node-native-deps": {
        "darwin-arm64": macDeps,
        "win32-x64": macDeps,
        "linux-x64": macDeps,
      },
    };
    const manifest = assembleManifestV3({
      appVersion: "0.2.15",
      channel: "stable",
      releaseNotesUrl:
        "https://github.com/simplexai-labs/linger/releases/tag/app-v0.2.15",
      rollout: { percent: 100, urgent: true },
      plan,
      builtArtifacts,
      baseUrl:
        "https://github.com/simplexai-labs/linger/releases/download/app-v0.2.15",
      urlLayout: "flat",
    });

    expect(manifest.bundles.web.artifact.url).toBe(
      `https://github.com/simplexai-labs/linger/releases/download/app-v0.2.15/${webPacked.fileName}`,
    );
    expect(manifest.bundles.backend.targets["darwin-arm64"]?.url).toBe(
      `https://github.com/simplexai-labs/linger/releases/download/app-v0.2.15/${macBackend.fileName}`,
    );
    expect(manifest.releaseNotesUrl).toBe(
      "https://github.com/simplexai-labs/linger/releases/tag/app-v0.2.15",
    );

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privPem = privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString();
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const { bytes, signatureBase64 } = signManifestV3(
      manifest,
      privPem,
      pubPem,
    );
    const verified = verifyAppManifestV3(bytes, signatureBase64, pubPem);
    expect(verified.rollout.urgent).toBe(true);

    // Summarize a subsequent release where only web changed and backend was
    // rebuilt identically (SHA-256 deduplicated) -> only web is uploaded!
    const changedWeb = {
      ...webPacked,
      fileName: "web-cccccccccccc.tar.zst",
      artifactId: "web-cccccccccccc",
      sha256: "c".repeat(64),
    };
    const nextManifest = assembleManifestV3({
      appVersion: "0.2.16",
      channel: "stable",
      plan,
      prevManifest: manifest,
      builtArtifacts: {
        ...builtArtifacts,
        web: changedWeb,
      },
      baseUrl:
        "https://github.com/simplexai-labs/linger/releases/download/app-v0.2.16",
      urlLayout: "flat",
    });
    const summary = summarizeManifestRelease({
      manifest: nextManifest,
      plan,
      prevManifest: manifest,
      builtArtifacts: {
        ...builtArtifacts,
        web: changedWeb,
      },
    });
    expect(summary.changedBundles).toEqual(["web"]);
    expect(summary.inheritedBundles).toEqual(["backend", "node-native-deps"]);
    expect(summary.filesToUpload.map((f) => f.fileName)).toEqual([
      "web-cccccccccccc.tar.zst",
    ]);
  });

  it("plans, assembles, inherits, and summarizes external localmodels and localmodels-python bundles from distribution/*.json without local uploads", async () => {
    const repo = await createMiniRepo();
    const targets = [
      {
        target: "darwin-arm64",
        platform: "darwin",
        arch: "arm64",
        py: "python/bin/python3.12",
      },
      {
        target: "linux-x64",
        platform: "linux",
        arch: "x64",
        py: "python/bin/python3.12",
      },
      {
        target: "win32-x64",
        platform: "win32",
        arch: "x64",
        py: "python/python.exe",
      },
    ] as const;

    const writeDistributions = async (opts: {
      kitVersion: string;
      kitShaDigit: string;
      pyVersion: string;
      pyShaDigit: string;
      pgShaDigit?: string;
      cliContract?: string;
    }) => {
      for (const t of targets) {
        const filePath = path.join(
          repo,
          "apps/desktop/distribution",
          `${t.target}.json`,
        );
        await mkdir(path.dirname(filePath), { recursive: true });
        await writeFile(
          filePath,
          JSON.stringify(
            {
              platform: t.platform,
              arch: t.arch,
              localmodelsTool: {
                version: opts.kitVersion,
                url: `https://releases.heylinger.com/cli/localmodels/${opts.kitVersion}/${t.target}.tgz`,
                mirrors: [
                  `https://registry.npmjs.org/@simplexai/localmodels-${t.target}/-/localmodels-${t.target}-${opts.kitVersion}.tgz`,
                ],
                sha256: opts.kitShaDigit.repeat(64),
                bytes: 2_189_594,
                sourceCommit: "a".repeat(40),
                manifestSha256: "b".repeat(64),
                ...(opts.cliContract !== undefined
                  ? { cliContract: opts.cliContract }
                  : {}),
                pythonRuntime: {
                  package: `@simplexai/localmodels-python-${t.target}`,
                  version: opts.pyVersion,
                  url: `https://releases.heylinger.com/cli/localmodels/python/${opts.pyVersion}/${t.target}.tgz`,
                  sha256: opts.pyShaDigit.repeat(64),
                  bytes: 11_374_357,
                  manifestSha256: "c".repeat(64),
                  python: t.py,
                },
              },
              nativeSources: [
                {
                  target: t.target,
                  file: `native/postgres-${t.target}.tar.gz`,
                  sha256: (opts.pgShaDigit ?? "9").repeat(64),
                  bytes: 10_000_000,
                },
              ],
            },
            null,
            2,
          ),
          "utf8",
        );
      }
    };

    await writeDistributions({
      kitVersion: "0.2.0",
      kitShaDigit: "1",
      pyVersion: "3.12.16-r20261026.h111111111111",
      pyShaDigit: "2",
      cliContract: "4.0",
    });

    const initialPlan = planBundleBuilds(repo, { useFs: true });
    expect(initialPlan.bundles.localmodels?.cliContract).toBe("4.0");
    expect(initialPlan.toBuild).toEqual([...BUNDLE_IDS]);
    expect(initialPlan.external).toEqual(["localmodels", "localmodels-python"]);
    expect(initialPlan.bundles.localmodels?.action).toBe("EXTERNAL");
    expect(initialPlan.bundles["localmodels-python"]?.action).toBe("EXTERNAL");

    const fakeBuilt: Record<string, unknown> = {};
    for (const id of BUNDLE_IDS) {
      const entry = initialPlan.bundles[id]!;
      const art = {
        fileName: `${id}-111111111111.tar.zst`,
        artifactId: `${id}-111111111111`,
        sha256: "a".repeat(64),
        size: 1024,
      };
      fakeBuilt[id] =
        entry.arch === "noarch"
          ? art
          : { "darwin-arm64": art, "win32-x64": art, "linux-x64": art };
    }

    const v1Manifest = assembleManifestV3({
      appVersion: "0.2.7",
      channel: "stable",
      plan: initialPlan,
      builtArtifacts: fakeBuilt,
      baseUrl:
        "https://github.com/simplexai-labs/linger/releases/download/desktop-v0.2.7",
      urlLayout: "flat",
    });

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privPem = privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString();
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const signedV1 = signManifestV3(v1Manifest, privPem, pubPem);
    const verifiedV1 = verifyAppManifestV3(
      signedV1.bytes,
      signedV1.signatureBase64,
      pubPem,
    );
    expect(verifiedV1.bundles.localmodels?.version).toBe("0.2.0");
    expect(verifiedV1.bundles.localmodels?.originAppVersion).toBe("0.2.7");
    expect(verifiedV1.bundles["localmodels-python"]?.originAppVersion).toBe(
      "0.2.7",
    );

    // Changing nativeSources (PostgreSQL) must NOT invalidate localmodels or localmodels-python.
    await writeDistributions({
      kitVersion: "0.2.0",
      kitShaDigit: "1",
      pyVersion: "3.12.16-r20261026.h111111111111",
      pyShaDigit: "2",
      pgShaDigit: "8",
      cliContract: "4.0",
    });
    const pgOnlyPlan = planBundleBuilds(repo, {
      useFs: true,
      prevManifest: v1Manifest,
    });
    expect(pgOnlyPlan.external).toEqual([]);
    expect(pgOnlyPlan.reused).toEqual([
      "web",
      "backend",
      "node-native-deps",
      "localmodels",
      "localmodels-python",
    ]);

    // Bumping ONLY localmodels thin kit (same pythonRuntime) marks ONLY localmodels as EXTERNAL,
    // keeps toBuild=[], inherits localmodels-python originAppVersion, and uploads 0 local archives.
    await writeDistributions({
      kitVersion: "0.2.1",
      kitShaDigit: "3",
      pyVersion: "3.12.16-r20261026.h111111111111",
      pyShaDigit: "2",
      pgShaDigit: "8",
      cliContract: "4.0",
    });
    const kitOnlyPlan = planBundleBuilds(repo, {
      useFs: true,
      prevManifest: v1Manifest,
    });
    expect(kitOnlyPlan.toBuild).toEqual([]);
    expect(kitOnlyPlan.external).toEqual(["localmodels"]);
    expect(kitOnlyPlan.reused).toEqual([
      "web",
      "backend",
      "node-native-deps",
      "localmodels-python",
    ]);

    const v2Manifest = assembleManifestV3({
      appVersion: "0.2.8",
      channel: "stable",
      plan: kitOnlyPlan,
      builtArtifacts: {},
      prevManifest: v1Manifest,
      baseUrl:
        "https://github.com/simplexai-labs/linger/releases/download/desktop-v0.2.8",
      urlLayout: "flat",
    });
    expect(v2Manifest.bundles.localmodels?.originAppVersion).toBe("0.2.8");
    expect(v2Manifest.bundles.localmodels?.version).toBe("0.2.1");
    expect(v2Manifest.bundles["localmodels-python"]?.originAppVersion).toBe(
      "0.2.7",
    );

    const v2Summary = summarizeManifestRelease({
      manifest: v2Manifest,
      plan: kitOnlyPlan,
      builtArtifacts: {},
      prevManifest: v1Manifest,
    });
    expect(v2Summary.changedBundles).toEqual(["localmodels"]);
    expect(v2Summary.inheritedBundles).toEqual([
      "web",
      "backend",
      "node-native-deps",
      "localmodels-python",
    ]);
    expect(v2Summary.filesToUpload).toEqual([]);
    expect(v2Summary.externalBundles).toEqual([
      expect.objectContaining({
        bundleId: "localmodels",
        status: "changed",
        originAppVersion: "0.2.8",
        version: "0.2.1",
      }),
      expect.objectContaining({
        bundleId: "localmodels-python",
        status: "inherited",
        originAppVersion: "0.2.7",
      }),
    ]);

    // Reject 3-part semver cliContract values (kits declare MAJOR.MINOR like "4.0").
    await writeDistributions({
      kitVersion: "0.2.1",
      kitShaDigit: "3",
      pyVersion: "3.12.16-r20261026.h111111111111",
      pyShaDigit: "2",
      cliContract: "4.0.0",
    });
    expect(() => computeLocalmodelsBundleSpecs(repo, { useFs: true })).toThrow(
      /cliContract/,
    );

    // Fail closed if one target distribution file is missing.
    await writeDistributions({
      kitVersion: "0.2.1",
      kitShaDigit: "3",
      pyVersion: "3.12.16-r20261026.h111111111111",
      pyShaDigit: "2",
      cliContract: "3.2",
    });
    await rm(path.join(repo, "apps/desktop/distribution/win32-x64.json"));
    expect(() => computeLocalmodelsBundleSpecs(repo, { useFs: true })).toThrow(
      /Incomplete apps\/desktop\/distribution\/\*\.json/,
    );
  });
});
