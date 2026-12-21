import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, statSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";

import { buildShellSeedManifest } from "../../apps/desktop/scripts/build-shell-seed-manifest.mjs";
import { planBundleBuilds } from "../../apps/desktop/scripts/compute-bundle-inputs.mjs";
import { sha256Hex } from "../sync-install-stack-pin.mjs";
import {
  CANONICAL_RELEASE_BASE_URL,
  DEFAULT_KIT_PUBLIC_KEY_ID,
  parseArgs,
  parseLocalmodelsVersion,
  runResolve,
} from "./localmodels-pin-resolve.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const DISTRIBUTION_FILES = [
  "apps/desktop/distribution/darwin-arm64.json",
  "apps/desktop/distribution/linux-x64.json",
  "apps/desktop/distribution/win32-x64.json",
] as const;

const NON_DIST_PIN_FILES = [
  "scripts/installs/stack.sh",
  "scripts/installs/stack.ps1",
  "scripts/install/install.sh",
  "scripts/install/install.ps1",
  "scripts/installs/README.md",
] as const;

const ALL_TARGETS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
  "win32-x64",
] as const;

// Use a far-future synthetic version so createRepoFixture() overlay tests
// always exercise a real version transition against committed 0.2.x pins.
const SYNTHETIC_OVERRIDE_VERSION = "0.99.5";

interface WorkflowStep {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

interface WorkflowJob {
  outputs?: Record<string, string>;
  steps?: WorkflowStep[];
}

interface ParsedWorkflow {
  on: {
    push?: { tags?: string[] };
    workflow_dispatch?: {
      inputs?: Record<
        string,
        { type?: string; required?: boolean; default?: unknown }
      >;
    };
  };
  jobs: Record<string, WorkflowJob>;
}

const tempDirs: string[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function deterministicHex(seed: string, length = 64): string {
  return createHash("sha256").update(seed).digest("hex").slice(0, length);
}

async function createTempDir(prefix = "desktop-override-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createRepoFixture(): Promise<string> {
  const root = await createTempDir("linger-override-repo-");
  for (const rel of [...DISTRIBUTION_FILES, ...NON_DIST_PIN_FILES]) {
    const src = path.join(REPO_ROOT, rel);
    const dst = path.join(root, rel);
    await mkdir(path.dirname(dst), { recursive: true });
    await copyFile(src, dst);
    if (process.platform !== "win32") {
      chmodSync(dst, statSync(src).mode & 0o777);
    }
  }
  return root;
}

async function snapshotFiles(
  root: string,
  relPaths: readonly string[],
): Promise<Record<string, Buffer>> {
  const out: Record<string, Buffer> = {};
  for (const rel of relPaths) {
    out[rel] = await readFile(path.join(root, rel));
  }
  return out;
}

function buildSignedManifestFixture(opts: {
  version: string;
  minLingerVersion?: string;
  maxLingerVersion?: string | null;
  minDaemonVersion?: string;
}) {
  const { version, npmVersion, isPrerelease } = parseLocalmodelsVersion(
    opts.version,
  );
  const sourceCommit = deterministicHex(`commit:${version}`, 40);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const spkiBase64 = (
    publicKey.export({ format: "der", type: "spki" }) as Buffer
  ).toString("base64");

  const kits: Record<string, Record<string, unknown>> = {};
  const kitShaByTarget: Record<string, string> = {};
  const rtShaByTarget: Record<string, string> = {};

  for (let i = 0; i < ALL_TARGETS.length; i += 1) {
    const target = ALL_TARGETS[i];
    const kitSha = deterministicHex(`kit:${version}:${target}`);
    const manifestSha = deterministicHex(`manifest:${version}:${target}`);
    const rtPkg = `@simplexai/localmodels-python-${target}`;
    const rtName = `localmodels-python-${target}`;
    const rtVersion = `3.12.16-r20261202.h${deterministicHex(`rtver:${version}:${target}`, 12)}`;
    const rtSha = deterministicHex(`rtsha:${version}:${target}`);
    const rtManifestSha = deterministicHex(`rtman:${version}:${target}`);
    kitShaByTarget[target] = kitSha;
    rtShaByTarget[target] = rtSha;
    kits[target] = {
      url: `${CANONICAL_RELEASE_BASE_URL}/${version}/${target}.tgz`,
      mirrors: [
        `https://registry.npmjs.org/@simplexai/localmodels-${target}/-/localmodels-${target}-${npmVersion}.tgz`,
        `https://cdn.npmmirror.com/packages/@simplexai/localmodels-${target}/${npmVersion}/localmodels-${target}-${npmVersion}.tgz`,
      ],
      sha256: kitSha,
      bytes: 2_500_000 + i * 100,
      sourceCommit,
      manifestSha256: manifestSha,
      pythonRuntime: {
        package: rtPkg,
        version: rtVersion,
        url: `${CANONICAL_RELEASE_BASE_URL}/python/${rtVersion}/${target}.tgz`,
        mirrors: [
          `https://registry.npmjs.org/${rtPkg}/-/${rtName}-${rtVersion}.tgz`,
          `https://cdn.npmmirror.com/packages/${rtPkg}/${rtVersion}/${rtName}-${rtVersion}.tgz`,
        ],
        sha256: rtSha,
        bytes: 11_600_000 + i * 200,
        manifestSha256: rtManifestSha,
        python:
          target === "win32-x64"
            ? "python/python.exe"
            : "python/bin/python3.12",
      },
    };
  }

  const manifestObj = {
    schema: 2,
    keyId: DEFAULT_KIT_PUBLIC_KEY_ID,
    channel: isPrerelease ? "next" : "stable",
    sequence: 1_050_000_002,
    publishedAt: "2026-12-18T12:00:00Z",
    version,
    npmVersion,
    sourceCommit,
    compatibility: {
      archiveLayout: "npm-package-v2",
      cliContract: "4.0",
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
    runtimeVersions: {
      antigravity: "1.6.0",
      claude: "2.2.10",
      codex: "0.180.0",
      pi: "1.6.1",
    },
    runtimeBaselines: {
      antigravity: "1.5.12",
      claude: "2.1.282",
      codex: "0.166.0",
      pi: "1.2.0",
    },
    kits,
  };

  const manifestBytes = Buffer.from(
    `${JSON.stringify(manifestObj, null, 2)}\n`,
    "utf8",
  );
  const sig = sign(null, manifestBytes, privateKey);
  return {
    version,
    manifestBytes,
    manifestSha256: sha256Hex(manifestBytes),
    manifestSignature: `${sig.toString("base64")}\n`,
    publicKeys: { [DEFAULT_KIT_PUBLIC_KEY_ID]: spkiBase64 },
    kitShaByTarget,
    rtShaByTarget,
  };
}

async function startManifestServer(
  version: string,
  manifestBytes: Buffer,
  manifestSignature: string,
): Promise<{ baseUrl: string; requests: string[] }> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    const reqPath = req.url ?? "/";
    requests.push(reqPath);
    if (reqPath === `/cli/localmodels/${version}/manifest.json`) {
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(manifestBytes);
    }
    if (reqPath === `/cli/localmodels/${version}/manifest.json.sig`) {
      res.writeHead(200, { "content-type": "text/plain" });
      return void res.end(manifestSignature);
    }
    res.writeHead(404).end("not found");
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  servers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind manifest test server");
  }
  return { baseUrl: `http://127.0.0.1:${addr.port}/cli/localmodels`, requests };
}

describe("Part 2B CLI flag validation", () => {
  it("accepts Part 2B flags including --daemon-version and rejects incompatible flag combinations", () => {
    const parsed = parseArgs([
      "--manifest-only",
      "--version",
      "0.2.5",
      "--linger-version",
      "0.2.7",
      "--daemon-version",
      "0.79.0",
      "--apply-distributions",
    ]);
    expect(parsed.manifestOnly).toBe(true);
    expect(parsed.lingerVersion).toBe("0.2.7");
    expect(parsed.daemonVersion).toBe("0.79.0");
    expect(parsed.applyDistributions).toBe(true);

    expect(() =>
      parseArgs([
        "--check",
        "--apply-manifest",
        "/tmp/manifest.json",
        "--sig",
        "/tmp/manifest.json.sig",
      ]),
    ).toThrow(/--check cannot be combined with --apply-manifest/);

    expect(() =>
      parseArgs(["--check", "--manifest-only", "--version", "0.2.5"]),
    ).toThrow(/--check cannot be combined with --apply-manifest/);

    expect(() =>
      parseArgs([
        "--dry-run",
        "--manifest-only",
        "--version",
        "0.2.5",
        "--write-manifest-dir",
        "/tmp/out",
      ]),
    ).toThrow(/--dry-run cannot be combined with --write-manifest-dir/);

    expect(() =>
      parseArgs([
        "--apply-manifest",
        "/tmp/manifest.json",
        "--sig",
        "/tmp/manifest.json.sig",
        "--version",
        "0.2.5",
      ]),
    ).toThrow(/use --expected-version/);

    expect(() =>
      parseArgs([
        "--manifest-only",
        "--version",
        "0.2.5",
        "--allow-script-body-changes",
      ]),
    ).toThrow(/--allow-script-body-changes cannot be combined/);

    expect(() => parseArgs(["--apply-manifest", "/tmp/manifest.json"])).toThrow(
      /--apply-manifest requires --sig/,
    );

    expect(() =>
      parseArgs(["--sig", "/tmp/manifest.json.sig", "--version", "0.2.5"]),
    ).toThrow(/--sig requires --apply-manifest/);

    expect(() =>
      parseArgs(["--version", "0.2.5", "--apply-distributions"]),
    ).toThrow(/require --manifest-only/);

    expect(() =>
      parseArgs(["--version", "0.2.5", "--expected-version", "0.2.5"]),
    ).toThrow(/require --apply-manifest/);
  });
});

describe("Manifest-only mode (--manifest-only, --apply-manifest, and --daemon-version)", () => {
  it("fetches ONLY manifest.json(.sig), enforces --linger-version and --daemon-version, and updates ONLY distributions", async () => {
    const prepareRoot = await createRepoFixture();
    const buildRoot = await createRepoFixture();
    const buildNonDistBefore = await snapshotFiles(
      buildRoot,
      NON_DIST_PIN_FILES,
    );
    const manifestDir = path.join(
      await createTempDir("signed-manifest-"),
      "manifest",
    );

    const fixture = buildSignedManifestFixture({
      version: SYNTHETIC_OVERRIDE_VERSION,
      minLingerVersion: "0.2.4",
      maxLingerVersion: "0.3.0",
      minDaemonVersion: "0.79.0",
    });
    const { baseUrl, requests } = await startManifestServer(
      SYNTHETIC_OVERRIDE_VERSION,
      fixture.manifestBytes,
      fixture.manifestSignature,
    );

    // Incompatible --daemon-version fails closed in --manifest-only with zero writes.
    const prepareBefore = await snapshotFiles(prepareRoot, DISTRIBUTION_FILES);
    await expect(
      runResolve(
        [
          "--manifest-only",
          "--version",
          SYNTHETIC_OVERRIDE_VERSION,
          "--linger-version",
          "0.2.7",
          "--daemon-version",
          "0.78.9",
          "--apply-distributions",
          "--feed-base-url",
          baseUrl,
          "--root",
          prepareRoot,
        ],
        { publicKeys: fixture.publicKeys },
      ),
    ).rejects.toThrow(/incompatible_daemon_version/);
    for (const rel of DISTRIBUTION_FILES) {
      expect(
        Buffer.compare(
          prepareBefore[rel],
          await readFile(path.join(prepareRoot, rel)),
        ),
      ).toBe(0);
    }

    requests.length = 0;
    const staged = await runResolve(
      [
        "--manifest-only",
        "--version",
        SYNTHETIC_OVERRIDE_VERSION,
        "--linger-version",
        "0.2.7",
        "--daemon-version",
        "0.79.0",
        "--write-manifest-dir",
        manifestDir,
        "--apply-distributions",
        "--feed-base-url",
        baseUrl,
        "--root",
        prepareRoot,
      ],
      { publicKeys: fixture.publicKeys },
    );
    expect(staged.exitCode).toBe(0);
    expect(staged.summary?.manifestSha256).toBe(fixture.manifestSha256);
    expect(staged.summary?.changedFiles.sort()).toEqual([
      ...DISTRIBUTION_FILES,
    ]);

    // Never fetches unsigned release.json, stack.sh, or stack.ps1.
    expect(requests.sort()).toEqual([
      `/cli/localmodels/${SYNTHETIC_OVERRIDE_VERSION}/manifest.json`,
      `/cli/localmodels/${SYNTHETIC_OVERRIDE_VERSION}/manifest.json.sig`,
    ]);
    expect((await readdir(manifestDir)).sort()).toEqual([
      "manifest.json",
      "manifest.json.sig",
    ]);

    // Tampered expected SHA-256 fails closed with zero writes.
    const buildBefore = await snapshotFiles(buildRoot, [
      ...DISTRIBUTION_FILES,
      ...NON_DIST_PIN_FILES,
    ]);
    await expect(
      runResolve(
        [
          "--apply-manifest",
          path.join(manifestDir, "manifest.json"),
          "--sig",
          path.join(manifestDir, "manifest.json.sig"),
          "--expected-manifest-sha256",
          "0".repeat(64),
          "--expected-version",
          SYNTHETIC_OVERRIDE_VERSION,
          "--linger-version",
          "0.2.7",
          "--daemon-version",
          "0.79.0",
          "--root",
          buildRoot,
        ],
        { publicKeys: fixture.publicKeys },
      ),
    ).rejects.toThrow(/SHA-256 mismatch/);

    // Incompatible --linger-version fails closed with zero writes.
    await expect(
      runResolve(
        [
          "--apply-manifest",
          path.join(manifestDir, "manifest.json"),
          "--sig",
          path.join(manifestDir, "manifest.json.sig"),
          "--expected-manifest-sha256",
          fixture.manifestSha256,
          "--expected-version",
          SYNTHETIC_OVERRIDE_VERSION,
          "--linger-version",
          "0.4.0",
          "--daemon-version",
          "0.79.0",
          "--root",
          buildRoot,
        ],
        { publicKeys: fixture.publicKeys },
      ),
    ).rejects.toThrow(/incompatible_linger_version/);

    // Incompatible --daemon-version fails closed in --apply-manifest with zero writes.
    await expect(
      runResolve(
        [
          "--apply-manifest",
          path.join(manifestDir, "manifest.json"),
          "--sig",
          path.join(manifestDir, "manifest.json.sig"),
          "--expected-manifest-sha256",
          fixture.manifestSha256,
          "--expected-version",
          SYNTHETIC_OVERRIDE_VERSION,
          "--linger-version",
          "0.2.7",
          "--daemon-version",
          "0.78.0",
          "--root",
          buildRoot,
        ],
        { publicKeys: fixture.publicKeys },
      ),
    ).rejects.toThrow(/incompatible_daemon_version/);

    for (const rel of [...DISTRIBUTION_FILES, ...NON_DIST_PIN_FILES]) {
      expect(
        Buffer.compare(
          buildBefore[rel],
          await readFile(path.join(buildRoot, rel)),
        ),
        rel,
      ).toBe(0);
    }

    // Valid --apply-manifest updates ONLY apps/desktop/distribution/*.json.
    const applied = await runResolve(
      [
        "--apply-manifest",
        path.join(manifestDir, "manifest.json"),
        "--sig",
        path.join(manifestDir, "manifest.json.sig"),
        "--expected-manifest-sha256",
        fixture.manifestSha256,
        "--expected-version",
        SYNTHETIC_OVERRIDE_VERSION,
        "--linger-version",
        "0.2.7",
        "--daemon-version",
        "0.79.0",
        "--root",
        buildRoot,
      ],
      { publicKeys: fixture.publicKeys },
    );
    expect(applied.exitCode).toBe(0);
    expect(applied.summary?.updatedFiles.sort()).toEqual([
      ...DISTRIBUTION_FILES,
    ]);

    const dist = JSON.parse(
      await readFile(
        path.join(buildRoot, "apps/desktop/distribution/linux-x64.json"),
        "utf8",
      ),
    );
    expect(dist.localmodelsTool.version).toBe(SYNTHETIC_OVERRIDE_VERSION);
    expect(dist.localmodelsTool.sha256).toBe(
      fixture.kitShaByTarget["linux-x64"],
    );

    const buildNonDistAfter = await snapshotFiles(
      buildRoot,
      NON_DIST_PIN_FILES,
    );
    for (const rel of NON_DIST_PIN_FILES) {
      expect(
        Buffer.compare(buildNonDistBefore[rel], buildNonDistAfter[rel]),
        rel,
      ).toBe(0);
    }
  });
});

describe("3+1 bundle planning and shell seed manifest with overlaid distributions", () => {
  it("keeps Git HEAD hashes for web/backend/node-native-deps while reading overlaid localmodels pins from disk", async () => {
    const repo = await createRepoFixture();
    await mkdir(path.join(repo, "apps/web/src"), { recursive: true });
    await mkdir(path.join(repo, "apps/teamhub/cmd/teamhub"), {
      recursive: true,
    });
    await writeFile(path.join(repo, "apps/web/src/index.ts"), "export {};\n");
    await writeFile(
      path.join(repo, "apps/teamhub/cmd/teamhub/main.go"),
      "package main\n",
    );
    await writeFile(path.join(repo, ".node-version"), "26.5.0\n");
    await writeFile(path.join(repo, "pnpm-lock.yaml"), "lockfileVersion: 9\n");

    const git = (args: string[]) =>
      execFileSync("git", args, {
        cwd: repo,
        stdio: "ignore",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });
    git(["init", "-q"]);
    git(["add", "."]);
    git(["commit", "-q", "-m", "baseline"]);

    const baselinePlan = planBundleBuilds(repo, { ref: "HEAD" });
    const prevManifest = {
      schema: 3,
      appVersion: "0.2.6",
      compat: {
        minShellVersion: "0.2.6",
        minNativeDepsHash: baselinePlan.nativeDepsHash,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.2.6",
          inputHash: baselinePlan.bundles.web.inputHash,
          artifact: {
            artifactId: "web-prev",
            format: "tar.zst",
            url: "https://example.com/web.tar.zst",
            sha256: "a".repeat(64),
            size: 100,
          },
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.2.6",
          inputHash: baselinePlan.bundles.backend.inputHash,
          nativeDepsHash: baselinePlan.nativeDepsHash,
          targets: {
            "darwin-arm64": { sha256: "b".repeat(64) },
            "win32-x64": { sha256: "c".repeat(64) },
            "linux-x64": { sha256: "d".repeat(64) },
          },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.6",
          inputHash: baselinePlan.bundles["node-native-deps"].inputHash,
          targets: {
            "darwin-arm64": { sha256: "e".repeat(64) },
            "win32-x64": { sha256: "f".repeat(64) },
            "linux-x64": { sha256: "1".repeat(64) },
          },
        },
        localmodels: {
          arch: "per-target",
          originAppVersion: "0.2.6",
          inputHash: baselinePlan.bundles.localmodels.inputHash,
          version: baselinePlan.bundles.localmodels.version,
          targets: baselinePlan.bundles.localmodels.targets,
        },
        "localmodels-python": {
          arch: "per-target",
          originAppVersion: "0.2.6",
          inputHash: baselinePlan.bundles["localmodels-python"].inputHash,
          targets: baselinePlan.bundles["localmodels-python"].targets,
        },
      },
    };

    // Overlay new localmodels version on disk WITHOUT committing to git.
    const fixture = buildSignedManifestFixture({
      version: SYNTHETIC_OVERRIDE_VERSION,
      minLingerVersion: "0.2.4",
      minDaemonVersion: "0.78.0",
    });
    const manifestDir = await createTempDir("manifest-overlay-");
    await writeFile(
      path.join(manifestDir, "manifest.json"),
      fixture.manifestBytes,
    );
    await writeFile(
      path.join(manifestDir, "manifest.json.sig"),
      fixture.manifestSignature,
      "utf8",
    );
    await runResolve(
      [
        "--apply-manifest",
        path.join(manifestDir, "manifest.json"),
        "--sig",
        path.join(manifestDir, "manifest.json.sig"),
        "--expected-manifest-sha256",
        fixture.manifestSha256,
        "--expected-version",
        SYNTHETIC_OVERRIDE_VERSION,
        "--linger-version",
        "0.2.7",
        "--daemon-version",
        "0.79.0",
        "--root",
        repo,
      ],
      { publicKeys: fixture.publicKeys },
    );

    const overlaidPlan = planBundleBuilds(repo, {
      ref: "HEAD",
      distributionsFromFs: true,
      prevManifest,
    });

    // Unchanged 2+1 bundles stay REUSED with identical Git HEAD inputHashes.
    expect(overlaidPlan.bundles.web.action).toBe("REUSED");
    expect(overlaidPlan.bundles.web.inputHash).toBe(
      baselinePlan.bundles.web.inputHash,
    );
    expect(overlaidPlan.bundles.backend.action).toBe("REUSED");
    expect(overlaidPlan.bundles.backend.inputHash).toBe(
      baselinePlan.bundles.backend.inputHash,
    );
    expect(overlaidPlan.bundles["node-native-deps"].action).toBe("REUSED");
    expect(overlaidPlan.bundles["node-native-deps"].inputHash).toBe(
      baselinePlan.bundles["node-native-deps"].inputHash,
    );

    // External 3+1 localmodels bundles pick up the overlaid working-tree pins.
    expect(overlaidPlan.bundles.localmodels.action).toBe("EXTERNAL");
    expect(overlaidPlan.bundles.localmodels.version).toBe(
      SYNTHETIC_OVERRIDE_VERSION,
    );
    expect(
      (
        overlaidPlan.bundles.localmodels.targets?.["linux-x64"] as {
          sha256?: string;
        }
      )?.sha256,
    ).toBe(fixture.kitShaByTarget["linux-x64"]);
    expect(overlaidPlan.bundles["localmodels-python"].action).toBe("EXTERNAL");
    expect(
      (
        overlaidPlan.bundles["localmodels-python"].targets?.["linux-x64"] as {
          sha256?: string;
        }
      )?.sha256,
    ).toBe(fixture.rtShaByTarget["linux-x64"]);

    // Shell seed manifest generated with distributionsFromFs: true matches the overlaid plan.
    const seed = buildShellSeedManifest({
      repoRoot: repo,
      appVersion: "0.2.7",
      target: "linux-x64",
      distributionsFromFs: true,
    });
    expect(seed.bundles.web.inputHash).toBe(baselinePlan.bundles.web.inputHash);
    expect(seed.bundles.backend.inputHash).toBe(
      baselinePlan.bundles.backend.inputHash,
    );
    expect(seed.bundles.localmodels?.version).toBe(SYNTHETIC_OVERRIDE_VERSION);
    expect(seed.bundles.localmodels?.sha256).toBe(
      fixture.kitShaByTarget["linux-x64"],
    );
    expect(seed.bundles.localmodels?.inputHash).toBe(
      overlaidPlan.bundles.localmodels.inputHash,
    );
    expect(seed.bundles["localmodels-python"]?.sha256).toBe(
      fixture.rtShaByTarget["linux-x64"],
    );
    expect(seed.bundles["localmodels-python"]?.inputHash).toBe(
      overlaidPlan.bundles["localmodels-python"].inputHash,
    );
  });
});

describe("desktop-release.yml manifest-only localmodels_version override", () => {
  it("validates manifest-only Ed25519 handoff, Linger/Daemon gates, 3+1 plan-bundles integration, CodeQL env hygiene, and zero-change tag path", async () => {
    const raw = await readFile(
      path.join(REPO_ROOT, ".github/workflows/desktop-release.yml"),
      "utf8",
    );
    const wf = YAML.parse(raw) as ParsedWorkflow;

    expect(wf.on.push?.tags).toEqual(["desktop-v*"]);
    const inputs = wf.on.workflow_dispatch?.inputs ?? {};
    expect(inputs.localmodels_version?.type).toBe("string");
    expect(inputs.localmodels_version?.default).toBe("");
    expect(inputs.allow_prerelease_localmodels?.type).toBe("boolean");
    expect(inputs.allow_prerelease_localmodels?.default).toBe(false);

    // CodeQL Actions hygiene: never interpolate inputs.* or github.event.* inside run:.
    for (const [jobName, job] of Object.entries(wf.jobs)) {
      for (const step of job.steps ?? []) {
        if (!step.run) continue;
        expect(step.run, `${jobName}:${step.name ?? step.id}`).not.toMatch(
          /\$\{\{\s*inputs\./,
        );
        expect(step.run, `${jobName}:${step.name ?? step.id}`).not.toMatch(
          /\$\{\{\s*github\.event\./,
        );
      }
    }

    expect(wf.jobs.prepare.outputs?.daemon_version).toBe(
      "${{ steps.version.outputs.daemon_version }}",
    );
    expect(wf.jobs.prepare.outputs?.localmodels_version).toBe(
      "${{ steps.version.outputs.localmodels_version }}",
    );
    expect(wf.jobs.prepare.outputs?.localmodels_allow_prerelease).toBe(
      "${{ steps.version.outputs.localmodels_allow_prerelease }}",
    );
    expect(wf.jobs.prepare.outputs?.localmodels_manifest_sha256).toBe(
      "${{ steps.localmodels_manifest.outputs.manifest_sha256 }}",
    );
    expect(wf.jobs.prepare.outputs?.localmodels_distributions_changed).toBe(
      "${{ steps.localmodels_manifest.outputs.distributions_changed || 'false' }}",
    );

    const prepareSteps = wf.jobs.prepare.steps ?? [];
    const versionStep = prepareSteps.find((s) => s.id === "version");
    expect(versionStep?.run).toContain("apps/computer/package.json");
    expect(versionStep?.run).toContain('echo "daemon_version=$daemon_version"');

    const resolveStep = prepareSteps.find(
      (s) => s.id === "localmodels_manifest",
    );
    expect(resolveStep?.if).toBe(
      "steps.version.outputs.localmodels_version != ''",
    );
    expect(resolveStep?.run).toContain("--manifest-only");
    expect(resolveStep?.run).toContain('--linger-version "$DESKTOP_VERSION"');
    expect(resolveStep?.run).toContain('--daemon-version "$DAEMON_VERSION"');
    expect(resolveStep?.run).toContain("--write-manifest-dir");
    expect(resolveStep?.run).toContain("--apply-distributions");
    expect(resolveStep?.run).toContain("distributions_changed=");

    // Daemon MinimumVersions check runs in prepare BEFORE fan-out when overridden.
    const daemonTestStep = prepareSteps.find((s) =>
      (s.run ?? "").includes("TestDesktopKitInstallsRuntimesTheDaemonAccepts"),
    );
    expect(daemonTestStep?.if).toBe(
      "steps.version.outputs.localmodels_version != ''",
    );
    expect(daemonTestStep?.run).toContain(
      "go test ./internal/provider/native -run TestDesktopKitInstallsRuntimesTheDaemonAccepts -count=1",
    );

    const uploadStep = prepareSteps.find(
      (s) => s.with?.name === "localmodels-signed-manifest",
    );
    expect(uploadStep?.if).toBe(
      "steps.version.outputs.localmodels_version != ''",
    );
    expect(uploadStep?.with?.path).toBe(".linger-runtime/localmodels-manifest");

    // build, build-win32, and plan-bundles all download and re-verify the signed
    // manifest (with --linger-version and --daemon-version) before reading distributions.
    for (const jobName of ["build", "build-win32", "plan-bundles"]) {
      const steps = wf.jobs[jobName].steps ?? [];
      const downloadIdx = steps.findIndex(
        (s) => s.with?.name === "localmodels-signed-manifest",
      );
      const applyIdx = steps.findIndex((s) =>
        (s.run ?? "").includes("--apply-manifest"),
      );
      const consumerIdx =
        jobName === "plan-bundles"
          ? steps.findIndex((s) => s.id === "plan")
          : steps.findIndex(
              (s) => s.uses === "./.github/actions/desktop-build",
            );
      expect(downloadIdx, jobName).toBeGreaterThan(-1);
      expect(applyIdx, jobName).toBeGreaterThan(downloadIdx);
      expect(consumerIdx, jobName).toBeGreaterThan(applyIdx);
      expect(steps[downloadIdx]?.if).toBe(
        "needs.prepare.outputs.localmodels_version != ''",
      );
      expect(steps[applyIdx]?.if).toBe(
        "needs.prepare.outputs.localmodels_version != ''",
      );
      expect(steps[applyIdx]?.run).toContain(
        '--expected-manifest-sha256 "$LOCALMODELS_MANIFEST_SHA256"',
      );
      expect(steps[applyIdx]?.run).toContain(
        '--linger-version "$DESKTOP_VERSION"',
      );
      expect(steps[applyIdx]?.run).toContain(
        '--daemon-version "$DAEMON_VERSION"',
      );
    }

    // plan-bundles passes --distributions-from-fs on override and protects pre-3+1 baselines.
    const planStep = (wf.jobs["plan-bundles"].steps ?? []).find(
      (s) => s.id === "plan",
    );
    expect(planStep?.env?.LOCALMODELS_VERSION).toBe(
      "${{ needs.prepare.outputs.localmodels_version }}",
    );
    expect(planStep?.env?.LOCALMODELS_DISTRIBUTIONS_CHANGED).toBe(
      "${{ needs.prepare.outputs.localmodels_distributions_changed }}",
    );
    expect(planStep?.run).toContain("--distributions-from-fs");
    expect(planStep?.run).toContain("prev_has_localmodels");
    expect(planStep?.run).toContain(
      "localmodels-override-requires-3plus1-shell",
    );

    // apps/desktop/build.mjs passes distributionsFromFs: true to writeShellSeedManifest.
    const buildMjsRaw = await readFile(
      path.join(REPO_ROOT, "apps/desktop/build.mjs"),
      "utf8",
    );
    expect(buildMjsRaw).toContain("distributionsFromFs: true");

    // app-release.yml is prerelease-only and does not expose a build-time localmodels override input.
    const appReleaseRaw = await readFile(
      path.join(REPO_ROOT, ".github/workflows/app-release.yml"),
      "utf8",
    );
    const appWf = YAML.parse(appReleaseRaw) as ParsedWorkflow;
    expect(
      appWf.on.workflow_dispatch?.inputs?.localmodels_version,
    ).toBeUndefined();
  });
});
