import {
  createHash,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { localmodelsToolsRoot } from "@linger/local-installation/localmodels-active";
import type { LocalReleaseDescriptor } from "@linger/local-installation/release-descriptor";
import { afterEach, describe, expect, it, vi } from "vitest";

import { packDeterministicTarZst } from "../../scripts/build-app-bundles.mjs";
import { BundleStoreModule } from "./bundle-store.js";
import { BundleUpdaterModule } from "./bundle-updater.js";
import {
  ComputerDaemonModule,
  type DaemonChild,
  type SpawnDaemon,
} from "./computer-daemon.js";
import { ConfigStore } from "./config.js";
import { HealthWatchdogModule } from "./health-watchdog.js";
import { EventBus, ModuleHost } from "./modules.js";
import {
  ReleaseOrchestratorModule,
  diffReleaseModules,
  type LocalmodelsApplyOutcome,
} from "./release-orchestrator.js";
import { createProxiedFetch } from "./system-proxy.js";
import type { AppManifestV3 } from "./update-manifest.js";
import { mergeDesktopUpdateState } from "./update-state.js";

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

const noopLog = { info: () => {}, warn: () => {}, error: () => {} };
const configModule = {
  name: "Config",
  dependsOn: [] as const,
  start: async () => {},
  stop: async () => {},
};

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeSignedPayload(manifest: AppManifestV3, privateKey: KeyObject) {
  const bytes = Buffer.from(JSON.stringify(manifest));
  const sig = sign(null, bytes, privateKey).toString("base64");
  return { bytes, sig };
}

function makeDescriptor(
  appVersion: string,
  opts: {
    webSha: string;
    backendSha: string;
    lmSha?: string;
    lmVersion?: string;
    pySha?: string;
  },
): LocalReleaseDescriptor {
  return {
    schema: 1,
    appVersion,
    channel: "stable",
    installedAt: "2026-12-17T00:00:00.000Z",
    source: "incremental-update",
    compat: {
      minShellVersion: "0.2.5",
      minNativeDepsHash: `sha256:${"a".repeat(64)}`,
      runnerGatewayProtocol: 2,
      dbSchemaEpoch: 1,
      rollbackSafe: true,
    },
    infra: {
      node: "infra/node/current",
      postgres: "infra/postgres/current",
      voiceTools: "infra/voice-tools/current",
      nodeDeps: `infra/node-deps/nd-${"a".repeat(16)}`,
    },
    modules: {
      web: {
        artifactId: `web-${opts.webSha.slice(0, 12)}`,
        originAppVersion: appVersion,
        sha256: opts.webSha,
        path: `store/web/web-${opts.webSha.slice(0, 12)}`,
        source: "store",
      },
      backend: {
        artifactId: `backend-${opts.backendSha.slice(0, 12)}`,
        originAppVersion: appVersion,
        sha256: opts.backendSha,
        path: `store/backend/backend-${opts.backendSha.slice(0, 12)}`,
        source: "store",
      },
      ...(opts.lmSha
        ? {
            localmodels: {
              artifactId: `localmodels-darwin-arm64-${opts.lmSha.slice(0, 12)}`,
              originAppVersion: appVersion,
              sha256: opts.lmSha,
              path: `store/localmodels/localmodels-darwin-arm64-${opts.lmSha.slice(0, 12)}`,
              source: "store" as const,
              version: opts.lmVersion ?? "0.2.0",
            },
          }
        : {}),
      ...(opts.pySha
        ? {
            "localmodels-python": {
              artifactId: `localmodels-python-darwin-arm64-${opts.pySha.slice(0, 12)}`,
              originAppVersion: appVersion,
              sha256: opts.pySha,
              path: `store/localmodels-python/localmodels-python-darwin-arm64-${opts.pySha.slice(0, 12)}`,
              source: "store" as const,
              version: "3.12.16",
            },
          }
        : {}),
    },
  };
}

describe("3+1 unified localmodels runtime hot-swap", () => {
  it("downloads only changed localmodels kit (0B python reuse), enforces zero-upload headers, and persists signed manifest snapshot", async () => {
    const home = await makeTempDir("linger-3plus1-home-");
    const payload = await makeTempDir("linger-3plus1-payload-");
    const out = await makeTempDir("linger-3plus1-out-");
    await writeFile(path.join(payload, "index.html"), "v1", "utf8");
    const basePack = await packDeterministicTarZst(payload, out, "base");

    const pyBytes = Buffer.from("shared-python-runtime-archive");
    const pySha = sha256(pyBytes);
    const lmV1Bytes = Buffer.from("localmodels-kit-v1");
    const lmV1Sha = sha256(lmV1Bytes);
    const lmV2Bytes = Buffer.from("localmodels-kit-v2-updated");
    const lmV2Sha = sha256(lmV2Bytes);

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "install-3plus1",
    });
    const bus = new EventBus();
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const fetchedRequests: Array<{
      url: string;
      userAgent: string | null;
      credentials: RequestCredentials | undefined;
      redirect: RequestRedirect | undefined;
    }> = [];

    const nodeDepsHash = `sha256:${"a".repeat(64)}`;
    const manifestV2: AppManifestV3 = {
      schema: 3,
      releaseId: "rel-0.2.7",
      appVersion: "0.2.7",
      channel: "stable",
      publishedAt: "2026-12-17T00:00:00Z",
      compat: {
        minShellVersion: "0.2.5",
        minNativeDepsHash: nodeDepsHash,
        runnerGatewayProtocol: 2,
        dbSchemaEpoch: 1,
        rollbackSafe: true,
      },
      rollout: { percent: 100, urgent: false },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.2.6",
          inputHash: "1".repeat(64),
          artifact: {
            artifactId: `web-${basePack.sha256.slice(0, 12)}`,
            format: "tar.zst",
            url: "bundles/web/web.tar.zst",
            sha256: basePack.sha256,
            size: basePack.size,
          },
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.2.6",
          inputHash: "2".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: `backend-${basePack.sha256.slice(0, 12)}`,
              format: "tar.zst",
              url: "bundles/backend/backend.tar.zst",
              sha256: basePack.sha256,
              size: basePack.size,
            },
          },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.6",
          inputHash: "3".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: `nd-${"a".repeat(16)}`,
              format: "tar.zst",
              url: "bundles/node-native-deps/nd.tar.zst",
              sha256: basePack.sha256,
              size: basePack.size,
            },
          },
        },
        localmodels: {
          arch: "per-target",
          originAppVersion: "0.2.7",
          inputHash: "4".repeat(64),
          version: "0.2.1",
          cliContract: "4.0",
          targets: {
            "darwin-arm64": {
              artifactId: `localmodels-darwin-arm64-${lmV2Sha.slice(0, 12)}`,
              format: "tar.gz",
              url: "https://broken-primary.example.com/lm-v2.tgz",
              mirrors: [
                "https://cdn.example.com/linger/bundles/localmodels/lm-v2.tgz",
              ],
              sha256: lmV2Sha,
              size: lmV2Bytes.length,
              version: "0.2.1",
              sourceCommit: "e".repeat(40),
              manifestSha256: "f".repeat(64),
            },
          },
        },
        "localmodels-python": {
          arch: "per-target",
          originAppVersion: "0.2.6",
          inputHash: "5".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: `localmodels-python-darwin-arm64-${pySha.slice(0, 12)}`,
              format: "tar.gz",
              url: "https://cdn.example.com/linger/localmodels-python/py.tgz",
              sha256: pySha,
              size: pyBytes.length,
              package: "@simplexai/localmodels-python-darwin-arm64",
              version: "3.12.16",
              manifestSha256: "9".repeat(64),
              python: "python/bin/python3.12",
            },
          },
        },
      },
    };
    const signed = makeSignedPayload(manifestV2, privateKey);

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      fetchedRequests.push({
        url,
        userAgent: headers.get("user-agent"),
        credentials: init?.credentials,
        redirect: init?.redirect,
      });
      if (url.endsWith("/app-manifest.json")) {
        return new Response(new Uint8Array(signed.bytes), { status: 200 });
      }
      if (url.endsWith("/app-manifest.json.sig")) {
        return new Response(signed.sig, { status: 200 });
      }
      if (url.includes("broken-primary.example.com")) {
        return new Response("primary down", { status: 503 });
      }
      if (url.endsWith("/lm-v2.tgz")) {
        return new Response(new Uint8Array(lmV2Bytes), { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const updater = new BundleUpdaterModule({
      shellVersion: "0.2.6",
      target: "darwin-arm64",
      publicKey: publicPem,
      fetch: mockFetch,
      checkDelayMs: 60_000,
    });
    const host = new ModuleHost([configModule, store, updater], {
      config,
      log: noopLog,
      bus,
    });
    await host.start();

    // Seed current release 0.2.6 with matching web, backend, node-deps, and
    // an already-extracted shared localmodels-python runtime on disk.
    const extractedPyDir = path.join(
      localmodelsToolsRoot(home),
      "python",
      pySha,
    );
    await mkdir(extractedPyDir, { recursive: true });
    await writeFile(
      path.join(extractedPyDir, "runtime.json"),
      JSON.stringify({ schemaVersion: 1, python: "python/bin/python3.12" }),
      "utf8",
    );
    await store.stageModuleArchive(
      "web",
      `web-${basePack.sha256.slice(0, 12)}`,
      basePack.filePath,
      basePack.sha256,
    );
    await store.stageModuleArchive(
      "backend",
      `backend-${basePack.sha256.slice(0, 12)}`,
      basePack.filePath,
      basePack.sha256,
    );
    await store.stageNodeDepsArchive(
      `nd-${"a".repeat(16)}`,
      basePack.filePath,
      basePack.sha256,
    );
    const currentDesc = makeDescriptor("0.2.6", {
      webSha: basePack.sha256,
      backendSha: basePack.sha256,
      lmSha: lmV1Sha,
      lmVersion: "0.2.0",
      pySha,
    });
    await store.writeReleaseDescriptor(currentDesc);
    await store.beginPending({
      appVersion: "0.2.6",
      releaseFile: "releases/0.2.6/release.json",
      updatedAt: "2026-12-17T00:00:00Z",
    });
    await store.commitPending();

    const stagedEvents: Array<{ version: string; changed: readonly string[] }> =
      [];
    bus.on("bundle.staged", (v, changed) =>
      stagedEvents.push({ version: v, changed }),
    );

    await updater.check();

    expect(stagedEvents).toEqual([
      { version: "0.2.7", changed: ["localmodels"] },
    ]);
    // Verify 0B python reuse + 0B web/backend downloads: only manifest, sig, broken primary, mirror lm-v2.
    expect(fetchedRequests.map((r) => r.url)).toEqual([
      "https://cdn.example.com/linger/channels/stable/app-manifest.json",
      "https://cdn.example.com/linger/channels/stable/app-manifest.json.sig",
      "https://broken-primary.example.com/lm-v2.tgz",
      "https://cdn.example.com/linger/bundles/localmodels/lm-v2.tgz",
    ]);
    for (const req of fetchedRequests) {
      expect(req.userAgent).toBe("linger-desktop");
      expect(req.credentials).toBe("omit");
      expect(req.redirect).toBe("follow");
    }

    const stagedSnap = await store.readSignedManifestSnapshot("0.2.7");
    expect(stagedSnap?.signature).toBe(signed.sig);
    expect(stagedSnap?.rawBytes.equals(signed.bytes)).toBe(true);

    const lmArchive = store.localmodelsArchivePath(
      "localmodels",
      `localmodels-darwin-arm64-${lmV2Sha.slice(0, 12)}`,
    );
    expect((await readFile(lmArchive)).equals(lmV2Bytes)).toBe(true);

    await host.stop("quit");
  });

  it("isolates localmodels download failure so combined web update still stages cleanly", async () => {
    const home = await makeTempDir("linger-3plus1-iso-home-");
    const p1 = await makeTempDir("linger-3plus1-p1-");
    const p2 = await makeTempDir("linger-3plus1-p2-");
    const out = await makeTempDir("linger-3plus1-out-");
    await writeFile(path.join(p1, "index.html"), "web-v1", "utf8");
    await writeFile(path.join(p2, "index.html"), "web-v2", "utf8");
    const v1Pack = await packDeterministicTarZst(p1, out, "v1");
    const v2Pack = await packDeterministicTarZst(p2, out, "v2");
    const v2Bytes = await readFile(v2Pack.filePath);

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "install-iso",
    });
    const bus = new EventBus();
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const lmV1Sha = "1".repeat(64);
    const lmV2Sha = "2".repeat(64);
    const manifest: AppManifestV3 = {
      schema: 3,
      releaseId: "rel-0.2.8",
      appVersion: "0.2.8",
      channel: "stable",
      publishedAt: "2026-12-17T00:00:00Z",
      compat: {
        minShellVersion: "0.2.5",
        minNativeDepsHash: `sha256:${"a".repeat(64)}`,
        runnerGatewayProtocol: 2,
        dbSchemaEpoch: 1,
        rollbackSafe: true,
      },
      rollout: { percent: 100, urgent: false },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.2.8",
          inputHash: "7".repeat(64),
          artifact: {
            artifactId: `web-${v2Pack.sha256.slice(0, 12)}`,
            format: "tar.zst",
            url: "bundles/web/web-v2.tar.zst",
            sha256: v2Pack.sha256,
            size: v2Pack.size,
          },
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.2.6",
          inputHash: "8".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: `backend-${v1Pack.sha256.slice(0, 12)}`,
              format: "tar.zst",
              url: "bundles/backend/backend.tar.zst",
              sha256: v1Pack.sha256,
              size: v1Pack.size,
            },
          },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.6",
          inputHash: "9".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: `nd-${"a".repeat(16)}`,
              format: "tar.zst",
              url: "bundles/node-native-deps/nd.tar.zst",
              sha256: v1Pack.sha256,
              size: v1Pack.size,
            },
          },
        },
        localmodels: {
          arch: "per-target",
          originAppVersion: "0.2.8",
          inputHash: "4".repeat(64),
          version: "0.2.2",
          targets: {
            "darwin-arm64": {
              artifactId: `localmodels-darwin-arm64-${lmV2Sha.slice(0, 12)}`,
              format: "tar.gz",
              url: "https://cdn.example.com/linger/localmodels/broken.tgz",
              sha256: lmV2Sha,
              size: 1234,
              version: "0.2.2",
              sourceCommit: "e".repeat(40),
              manifestSha256: "f".repeat(64),
            },
          },
        },
      },
    };
    const signed = makeSignedPayload(manifest, privateKey);

    const mockFetch: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/app-manifest.json")) {
        return new Response(new Uint8Array(signed.bytes), { status: 200 });
      }
      if (url.endsWith("/app-manifest.json.sig")) {
        return new Response(signed.sig, { status: 200 });
      }
      if (url.endsWith("/web-v2.tar.zst")) {
        return new Response(new Uint8Array(v2Bytes), { status: 200 });
      }
      if (url.endsWith("/broken.tgz")) {
        return new Response("upstream failure", { status: 500 });
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const updater = new BundleUpdaterModule({
      shellVersion: "0.2.6",
      target: "darwin-arm64",
      publicKey: publicPem,
      fetch: mockFetch,
      checkDelayMs: 60_000,
    });
    const host = new ModuleHost([configModule, store, updater], {
      config,
      log: noopLog,
      bus,
    });
    await host.start();

    await store.stageModuleArchive(
      "web",
      `web-${v1Pack.sha256.slice(0, 12)}`,
      v1Pack.filePath,
      v1Pack.sha256,
    );
    await store.stageModuleArchive(
      "backend",
      `backend-${v1Pack.sha256.slice(0, 12)}`,
      v1Pack.filePath,
      v1Pack.sha256,
    );
    await store.stageNodeDepsArchive(
      `nd-${"a".repeat(16)}`,
      v1Pack.filePath,
      v1Pack.sha256,
    );
    await store.writeReleaseDescriptor(
      makeDescriptor("0.2.6", {
        webSha: v1Pack.sha256,
        backendSha: v1Pack.sha256,
        lmSha: lmV1Sha,
        lmVersion: "0.2.0",
      }),
    );
    await store.beginPending({
      appVersion: "0.2.6",
      releaseFile: "releases/0.2.6/release.json",
      updatedAt: "2026-12-17T00:00:00Z",
    });
    await store.commitPending();

    await updater.check();

    // Web still staged cleanly while localmodels stayed on v1 and entered backoff.
    expect(updater.state()).toEqual({
      kind: "staged",
      version: "0.2.8",
      changedModules: ["web"],
    });
    const stagedDesc = await store.readRelease("0.2.8");
    expect(stagedDesc?.modules.web.sha256).toBe(v2Pack.sha256);
    expect(stagedDesc?.modules.localmodels?.sha256).toBe(lmV1Sha);
    expect(await store.isLocalmodelsBlocked("0.2.2", lmV2Sha)).toBe(true);

    await host.stop("quit");
  });

  it("keeps pure localmodels update states completely silent in mergeDesktopUpdateState", () => {
    const lmDiff = {
      changedModules: [] as const,
      nodeDepsChanged: false,
      localmodelsChanged: true,
      scope: "localmodels" as const,
      action: "hot-swap-localmodels" as const,
      requiresDrain: false,
    };

    expect(
      mergeDesktopUpdateState({
        shellState: { kind: "idle" },
        bundleState: {
          kind: "downloading",
          version: "0.2.7",
          changedModules: ["localmodels"],
          bytesDownloaded: 500,
          bytesTotal: 2000,
        },
        hasCustomV2Feed: false,
      }),
    ).toEqual({ kind: "idle" });

    expect(
      mergeDesktopUpdateState({
        shellState: { kind: "idle" },
        bundleState: {
          kind: "staged",
          version: "0.2.7",
          changedModules: ["localmodels", "localmodels-python"],
        },
        orchestratorState: { kind: "ready", version: "0.2.7", diff: lmDiff },
        hasCustomV2Feed: false,
      }),
    ).toEqual({ kind: "idle" });

    expect(
      mergeDesktopUpdateState({
        shellState: { kind: "idle" },
        orchestratorState: { kind: "applying", version: "0.2.7", diff: lmDiff },
        hasCustomV2Feed: false,
      }),
    ).toEqual({ kind: "idle" });

    // Combined web + localmodels downloading still classifies as web scope, never backend.
    expect(
      mergeDesktopUpdateState({
        shellState: { kind: "idle" },
        bundleState: {
          kind: "downloading",
          version: "0.2.8",
          changedModules: ["web", "localmodels"],
          bytesDownloaded: 100,
          bytesTotal: 500,
        },
        hasCustomV2Feed: false,
      }),
    ).toMatchObject({ kind: "downloading", scope: "web" });
  });

  it("silently hot-swaps pure localmodels updates with zero overlay and zero service restarts, and isolates failures", async () => {
    const home = await makeTempDir("linger-orch-lm-pure-");
    const store = new BundleStoreModule({ home });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {});
    const bus = new EventBus();

    const webSha = "a".repeat(64);
    const backendSha = "b".repeat(64);
    const lmV1 = "1".repeat(64);
    const lmV2 = "2".repeat(64);
    const lmV3 = "3".repeat(64);

    const v1 = makeDescriptor("0.2.6", {
      webSha,
      backendSha,
      lmSha: lmV1,
      lmVersion: "0.2.0",
    });
    const v2 = makeDescriptor("0.2.7", {
      webSha,
      backendSha,
      lmSha: lmV2,
      lmVersion: "0.2.1",
    });
    const v3 = makeDescriptor("0.2.8", {
      webSha,
      backendSha,
      lmSha: lmV3,
      lmVersion: "0.2.2",
    });

    expect(diffReleaseModules(v1, v2)).toEqual({
      changedModules: [],
      nodeDepsChanged: false,
      localmodelsChanged: true,
      scope: "localmodels",
      action: "hot-swap-localmodels",
      requiresDrain: false,
    });

    const onProgress = vi.fn();
    const restartServices = vi.fn(async () => {});
    const onComplete = vi.fn();
    let nextOutcome: LocalmodelsApplyOutcome = { ok: true, version: "0.2.1" };
    const applyLocalmodels = vi.fn(async () => nextOutcome);

    const orchestrator = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      restartServices,
      buildHealthProbes: () => [],
      onProgress,
      onComplete,
      applyLocalmodels,
      completePauseMs: 0,
    });
    const host = new ModuleHost([configModule, store, watchdog, orchestrator], {
      config,
      log: noopLog,
      bus,
    });
    await host.start();

    await store.writeReleaseDescriptor(v1);
    await store.beginPending({
      appVersion: "0.2.6",
      releaseFile: "releases/0.2.6/release.json",
      updatedAt: "2026-12-17T00:00:00Z",
    });
    await store.commitPending();
    await store.writeReleaseDescriptor(v2);

    const committed: string[] = [];
    bus.on("release.committed", (v) => committed.push(v));

    await orchestrator.onBundleStaged("0.2.7");
    await vi.waitFor(() => expect(committed).toEqual(["0.2.7"]));

    expect(applyLocalmodels).toHaveBeenCalledTimes(1);
    expect(onProgress).not.toHaveBeenCalled();
    expect(restartServices).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
    expect(orchestrator.completedUpdate()).toBeUndefined();
    expect((await store.readCurrent())?.appVersion).toBe("0.2.7");

    // Failed pure localmodels smoke test must NOT roll back app, must NOT denylist
    // appVersion, and must permanently block only the failed localmodels kit.
    nextOutcome = {
      ok: false,
      errorCode: "smoke_test_failed",
      error: "status check failed",
    };
    await store.writeReleaseDescriptor(v3);
    await orchestrator.onBundleStaged("0.2.8");
    await vi.waitFor(() => expect(applyLocalmodels).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(orchestrator.state()).toEqual({ kind: "idle" }),
    );

    expect((await store.readCurrent())?.appVersion).toBe("0.2.7");
    expect(await store.isDenylisted("0.2.8")).toBe(false);
    expect(await store.isLocalmodelsBlocked("0.2.2", lmV3)).toBe(true);
    expect(orchestrator.rollbackNotice()).toBeUndefined();
    expect(onProgress).not.toHaveBeenCalled();
    expect(restartServices).not.toHaveBeenCalled();

    await host.stop("quit");
  });

  it("keeps committed web/backend release intact when combined localmodels hot-swap fails", async () => {
    const home = await makeTempDir("linger-orch-lm-combined-");
    const store = new BundleStoreModule({ home });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {});
    const bus = new EventBus();

    const v1 = makeDescriptor("0.2.6", {
      webSha: "1".repeat(64),
      backendSha: "b".repeat(64),
      lmSha: "3".repeat(64),
      lmVersion: "0.2.0",
    });
    const v2 = makeDescriptor("0.2.7", {
      webSha: "2".repeat(64),
      backendSha: "b".repeat(64),
      lmSha: "4".repeat(64),
      lmVersion: "0.2.1",
    });

    const restartServices = vi.fn(async () => {});
    const applyLocalmodels = vi.fn(
      async (): Promise<LocalmodelsApplyOutcome> => ({
        ok: false,
        rolledBack: true,
        errorCode: "live_verify_failed",
        error: "post-swap live status exited 1",
      }),
    );

    const orchestrator = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      restartServices,
      buildHealthProbes: () => [
        { name: "web-healthz", check: async () => true },
      ],
      applyLocalmodels,
      completePauseMs: 0,
    });
    const host = new ModuleHost([configModule, store, watchdog, orchestrator], {
      config,
      log: noopLog,
      bus,
    });
    await host.start();

    await store.writeReleaseDescriptor(v1);
    await store.beginPending({
      appVersion: "0.2.6",
      releaseFile: "releases/0.2.6/release.json",
      updatedAt: "2026-12-17T00:00:00Z",
    });
    await store.commitPending();
    await store.writeReleaseDescriptor(v2);

    await orchestrator.onBundleStaged("0.2.7");
    const applied = await orchestrator.applyStaged();
    expect(applied).toBe(true);
    await orchestrator.waitForLocalmodelsPostCommit();

    // Web stayed committed at 0.2.7, never rolled back, never denylisted.
    expect((await store.readCurrent())?.appVersion).toBe("0.2.7");
    expect(await store.isDenylisted("0.2.7")).toBe(false);
    expect(orchestrator.rollbackNotice()).toBeUndefined();
    expect(restartServices).toHaveBeenCalledTimes(1);

    // Only localmodels pointer in 0.2.7 release.json was reverted to v1's kit,
    // and the failed kit was recorded in localmodels-denylist.json.
    const committedDesc = await store.readRelease("0.2.7");
    expect(committedDesc?.modules.web.sha256).toBe("2".repeat(64));
    expect(committedDesc?.modules.localmodels?.sha256).toBe("3".repeat(64));
    expect(await store.isLocalmodelsBlocked("0.2.1", "4".repeat(64))).toBe(
      true,
    );

    await host.stop("quit");
  });

  it("round-trips localmodels.apply_unified RPC over ComputerDaemon stdio and fails cleanly on daemon exit", async () => {
    const dir = await makeTempDir("linger-daemon-rpc-");
    const sentLines: string[] = [];
    let lineCb: ((line: string) => void) | undefined;
    let exitCb: ((code: number | null, reason?: string) => void) | undefined;

    const fakeChild: DaemonChild = {
      write: (line) => {
        sentLines.push(line);
      },
      onLine: (cb) => {
        lineCb = cb;
      },
      onExit: (cb) => {
        exitCb = cb;
      },
      stop: () => {},
      kill: () => {},
    };
    const spawn: SpawnDaemon = () => fakeChild;

    const config = new ConfigStore(path.join(dir, "config.json"), {
      computerId: "comp-1",
      tenantId: "tenant-1",
      serverUrl: "http://127.0.0.1:3000",
    });
    const daemon = new ComputerDaemonModule({
      directory: dir,
      spawn,
      credentials: {
        read: () => ({
          computerId: "comp-1",
          token: "tok",
          gatewayUrl: "http://127.0.0.1:3000",
        }),
        write: () => {},
        clear: () => {},
      } as never,
      env: {},
    });
    const workspaceGrantsModule = {
      name: "WorkspaceGrants",
      dependsOn: [] as const,
      start: async () => {},
      stop: async () => {},
      grantsFile: () => path.join(dir, "grants.json"),
    };
    const bus = new EventBus();
    const host = new ModuleHost([configModule, workspaceGrantsModule, daemon], {
      config,
      log: noopLog,
      bus,
    });
    await host.start();

    // Mark daemon ready.
    lineCb?.(
      JSON.stringify({
        type: "status",
        gateway_state: "online",
        active_operations: 0,
        active_model_invokes: 0,
      }),
    );
    expect(await daemon.waitUntilReady(100)).toBe(true);

    const rpcPromise = daemon.applyUnifiedLocalmodels({
      appManifestRaw: '{"schema":3}',
      appManifestSignature: "c2ln",
      target: "darwin-arm64",
      kitArchivePath: "/tmp/kit.tgz",
      pythonArchivePath: "/tmp/py.tgz",
    });
    expect(sentLines).toHaveLength(1);
    const req = JSON.parse(sentLines[0]!) as Record<string, unknown>;
    expect(req.type).toBe("localmodels.apply_unified");
    expect(req.kit_archive_path).toBe("/tmp/kit.tgz");
    expect(req.python_archive_path).toBe("/tmp/py.tgz");

    lineCb?.(
      JSON.stringify({
        type: "localmodels.apply_unified_result",
        id: req.id,
        ok: true,
        version: "0.2.1",
        previous_version: "0.2.0",
      }),
    );
    expect(await rpcPromise).toEqual({
      ok: true,
      version: "0.2.1",
      previousVersion: "0.2.0",
    });

    // Exit during in-flight RPC resolves cleanly with daemon_exited.
    const exitingPromise = daemon.applyUnifiedLocalmodels({
      appManifestRaw: '{"schema":3}',
      appManifestSignature: "c2ln",
      target: "darwin-arm64",
      kitArchivePath: "/tmp/kit.tgz",
    });
    exitCb?.(1, "boom");
    expect(await exitingPromise).toMatchObject({
      ok: false,
      errorCode: "daemon_exited",
    });

    await host.stop("quit");
  });

  it("fails in-flight applyUnifiedLocalmodels immediately when ComputerDaemonModule terminates", async () => {
    const dir = await makeTempDir("linger-daemon-terminate-");
    let lineCb: ((line: string) => void) | undefined;
    let exitCb: ((code: number | null, reason?: string) => void) | undefined;

    const fakeChild: DaemonChild = {
      write: vi.fn(),
      onLine: (cb) => {
        lineCb = cb;
      },
      onExit: (cb) => {
        exitCb = cb;
      },
      stop: () => {
        exitCb?.(0);
      },
      kill: () => {
        exitCb?.(1);
      },
    };
    const spawn: SpawnDaemon = () => fakeChild;

    const config = new ConfigStore(path.join(dir, "config.json"), {
      computerId: "comp-term-1",
      tenantId: "tenant-1",
      serverUrl: "http://127.0.0.1:3000",
    });
    const daemon = new ComputerDaemonModule({
      directory: dir,
      spawn,
      credentials: {
        read: () => ({
          computerId: "comp-term-1",
          token: "tok",
          gatewayUrl: "http://127.0.0.1:3000",
        }),
        write: () => {},
        clear: () => {},
      } as never,
      env: {},
    });
    const workspaceGrantsModule = {
      name: "WorkspaceGrants",
      dependsOn: [] as const,
      start: async () => {},
      stop: async () => {},
      grantsFile: () => path.join(dir, "grants.json"),
    };
    const bus = new EventBus();
    const host = new ModuleHost([configModule, workspaceGrantsModule, daemon], {
      config,
      log: noopLog,
      bus,
    });
    await host.start();
    lineCb?.(
      JSON.stringify({
        type: "status",
        gateway_state: "online",
        active_operations: 0,
        active_model_invokes: 0,
      }),
    );
    expect(await daemon.waitUntilReady(100)).toBe(true);

    const pending = daemon.applyUnifiedLocalmodels(
      {
        appManifestRaw: '{"schema":3}',
        appManifestSignature: "c2ln",
        target: "darwin-arm64",
        kitArchivePath: "/tmp/kit.tgz",
      },
      60_000,
    );
    // Trigger #terminate() via daemon restart (computer.renamed) — must fail
    // pending RPC immediately with daemon_restarting instead of waiting 60s.
    bus.emit("computer.renamed");
    const res = await pending;
    expect(res).toMatchObject({
      ok: false,
      errorCode: "daemon_restarting",
    });
    await host.stop("quit");
  });

  it("does not penalize transient non-kit error codes (canceled, library_stopping, updater_disabled, update_in_progress) and permanently suppresses unpack_verify_failed", async () => {
    const home = await makeTempDir("linger-orch-lm-cancel-");
    const store = new BundleStoreModule({ home });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {});
    const bus = new EventBus();

    const webSha = "a".repeat(64);
    const backendSha = "b".repeat(64);
    const lmV1 = "1".repeat(64);
    const lmV2 = "2".repeat(64);
    const lmV3 = "3".repeat(64);

    const v1 = makeDescriptor("0.2.6", {
      webSha,
      backendSha,
      lmSha: lmV1,
      lmVersion: "0.2.0",
    });
    const v2 = makeDescriptor("0.2.7", {
      webSha,
      backendSha,
      lmSha: lmV2,
      lmVersion: "0.2.1",
    });
    const v3 = makeDescriptor("0.2.8", {
      webSha,
      backendSha,
      lmSha: lmV3,
      lmVersion: "0.2.2",
    });

    let nextOutcome: LocalmodelsApplyOutcome = {
      ok: false,
      errorCode: "canceled",
      error: "context canceled",
    };
    const applyLocalmodels = vi.fn(async () => nextOutcome);

    const orchestrator = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      restartServices: vi.fn(async () => {}),
      buildHealthProbes: () => [],
      applyLocalmodels,
      completePauseMs: 0,
    });
    const host = new ModuleHost([configModule, store, watchdog, orchestrator], {
      config,
      log: noopLog,
      bus,
    });
    await host.start();

    await store.writeReleaseDescriptor(v1);
    await store.beginPending({
      appVersion: "0.2.6",
      releaseFile: "releases/0.2.6/release.json",
      updatedAt: "2026-12-17T00:00:00Z",
    });
    await store.commitPending();
    await store.writeReleaseDescriptor(v2);

    await orchestrator.onBundleStaged("0.2.7");
    await vi.waitFor(() => expect(applyLocalmodels).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(orchestrator.state()).toEqual({ kind: "idle" }),
    );
    expect(await store.isLocalmodelsBlocked("0.2.1", lmV2)).toBe(false);

    nextOutcome = {
      ok: false,
      errorCode: "library_stopping",
      error: "local models library is stopping",
    };
    await orchestrator.onBundleStaged("0.2.7");
    await vi.waitFor(() => expect(applyLocalmodels).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(orchestrator.state()).toEqual({ kind: "idle" }),
    );
    expect(await store.isLocalmodelsBlocked("0.2.1", lmV2)).toBe(false);

    nextOutcome = {
      ok: false,
      errorCode: "updater_disabled",
      error: "localmodels updater is disabled until tools root is provisioned",
    };
    await orchestrator.onBundleStaged("0.2.7");
    await vi.waitFor(() => expect(applyLocalmodels).toHaveBeenCalledTimes(3));
    await vi.waitFor(() =>
      expect(orchestrator.state()).toEqual({ kind: "idle" }),
    );
    expect(await store.isLocalmodelsBlocked("0.2.1", lmV2)).toBe(false);

    nextOutcome = {
      ok: false,
      errorCode: "update_in_progress",
      error: "another localmodels update is already running",
    };
    await orchestrator.onBundleStaged("0.2.7");
    await vi.waitFor(() => expect(applyLocalmodels).toHaveBeenCalledTimes(4));
    await vi.waitFor(() =>
      expect(orchestrator.state()).toEqual({ kind: "idle" }),
    );
    expect(await store.isLocalmodelsBlocked("0.2.1", lmV2)).toBe(false);
    expect((await store.readLocalmodelsDenylist()).entries).toEqual([]);

    nextOutcome = {
      ok: false,
      errorCode: "unpack_verify_failed",
      error: "corrupt archive",
    };
    await store.writeReleaseDescriptor(v3);
    await orchestrator.onBundleStaged("0.2.8");
    await vi.waitFor(() => expect(applyLocalmodels).toHaveBeenCalledTimes(5));
    await vi.waitFor(() =>
      expect(orchestrator.state()).toEqual({ kind: "idle" }),
    );
    expect(await store.isLocalmodelsBlocked("0.2.2", lmV3)).toBe(true);
    const denylist = await store.readLocalmodelsDenylist();
    expect(denylist.entries[0]?.permanent).toBe(true);

    await host.stop("quit");
  });

  it("enforces zero-upload redirect hardening by rejecting credentialed hops while following signed 302 CDN URLs", async () => {
    const home = await makeTempDir("linger-3plus1-redir-home-");
    const payload = await makeTempDir("linger-3plus1-redir-payload-");
    const out = await makeTempDir("linger-3plus1-redir-out-");
    await writeFile(path.join(payload, "index.html"), "v1", "utf8");
    const basePack = await packDeterministicTarZst(payload, out, "base");

    const lmBytes = Buffer.from("signed-redirect-kit-payload");
    const lmSha = sha256(lmBytes);

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "install-redir",
    });
    const bus = new EventBus();
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const manifest: AppManifestV3 = {
      schema: 3,
      releaseId: "rel-0.2.7",
      appVersion: "0.2.7",
      channel: "stable",
      publishedAt: "2026-12-17T00:00:00Z",
      compat: {
        minShellVersion: "0.2.5",
        minNativeDepsHash: `sha256:${"a".repeat(64)}`,
        runnerGatewayProtocol: 2,
        dbSchemaEpoch: 1,
        rollbackSafe: true,
      },
      rollout: { percent: 100, urgent: false },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.2.6",
          inputHash: "1".repeat(64),
          artifact: {
            artifactId: `web-${basePack.sha256.slice(0, 12)}`,
            format: "tar.zst",
            url: "bundles/web/web.tar.zst",
            sha256: basePack.sha256,
            size: basePack.size,
          },
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.2.6",
          inputHash: "2".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: `backend-${basePack.sha256.slice(0, 12)}`,
              format: "tar.zst",
              url: "bundles/backend/backend.tar.zst",
              sha256: basePack.sha256,
              size: basePack.size,
            },
          },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.6",
          inputHash: "3".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: `nd-${"a".repeat(16)}`,
              format: "tar.zst",
              url: "bundles/node-native-deps/nd.tar.zst",
              sha256: basePack.sha256,
              size: basePack.size,
            },
          },
        },
        localmodels: {
          arch: "per-target",
          originAppVersion: "0.2.7",
          inputHash: "4".repeat(64),
          version: "0.2.1",
          cliContract: "4.0",
          targets: {
            "darwin-arm64": {
              artifactId: `localmodels-darwin-arm64-${lmSha.slice(0, 12)}`,
              format: "tar.gz",
              url: "https://bad-redirect.example.com/lm.tgz",
              mirrors: [
                "https://github.com/simplexai-labs/linger/releases/latest/download/lm.tgz",
              ],
              sha256: lmSha,
              size: lmBytes.length,
              version: "0.2.1",
              sourceCommit: "e".repeat(40),
              manifestSha256: "f".repeat(64),
            },
          },
        },
      },
    };
    const signed = makeSignedPayload(manifest, privateKey);
    const seenUrls: string[] = [];

    const responseWithFinalUrl = (
      body: BodyInit | null,
      status: number,
      finalUrl: string,
    ): Response => {
      const response = new Response(body, { status });
      Object.defineProperty(response, "url", { value: finalUrl });
      return response;
    };

    // Wire through createProxiedFetch and emulate Electron net.fetch rejecting
    // redirect:"manual" (mirroring updater.test.ts), while natively following
    // HTTPS 302 redirects (GitHub Releases / npmmirror).
    const proxiedFetch = createProxiedFetch({
      env: {},
      loginShellEnv: Promise.resolve({}),
      createProxySession: () => {
        throw new Error("should not create proxy session without proxy env");
      },
      defaultFetch: async (input, init) => {
        expect(typeof input).toBe("string");
        if (init?.redirect === "manual") {
          throw new Error("Redirect was cancelled");
        }
        const url = String(input);
        seenUrls.push(url);
        if (url.endsWith("/app-manifest.json")) {
          return responseWithFinalUrl(
            new Uint8Array(signed.bytes),
            200,
            "https://objects.githubusercontent.com/dl/app-manifest.json?sig=1",
          );
        }
        if (url.endsWith("/app-manifest.json.sig")) {
          return responseWithFinalUrl(
            signed.sig,
            200,
            "https://objects.githubusercontent.com/dl/app-manifest.json.sig?sig=1",
          );
        }
        if (url === "https://bad-redirect.example.com/lm.tgz") {
          return responseWithFinalUrl(
            new Uint8Array(lmBytes),
            200,
            "https://user:secret@evil.example.com/lm.tgz",
          );
        }
        if (
          url ===
          "https://github.com/simplexai-labs/linger/releases/latest/download/lm.tgz"
        ) {
          return responseWithFinalUrl(
            new Uint8Array(lmBytes),
            200,
            "https://objects.githubusercontent.com/dl/lm.tgz?X-Amz-Signature=signed123",
          );
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });

    const updater = new BundleUpdaterModule({
      shellVersion: "0.2.6",
      target: "darwin-arm64",
      publicKey: publicPem,
      fetch: proxiedFetch,
      checkDelayMs: 60_000,
    });
    const host = new ModuleHost([configModule, store, updater], {
      config,
      log: noopLog,
      bus,
    });
    await host.start();

    await store.stageModuleArchive(
      "web",
      `web-${basePack.sha256.slice(0, 12)}`,
      basePack.filePath,
      basePack.sha256,
    );
    await store.stageModuleArchive(
      "backend",
      `backend-${basePack.sha256.slice(0, 12)}`,
      basePack.filePath,
      basePack.sha256,
    );
    await store.stageNodeDepsArchive(
      `nd-${"a".repeat(16)}`,
      basePack.filePath,
      basePack.sha256,
    );
    await store.writeReleaseDescriptor(
      makeDescriptor("0.2.6", {
        webSha: basePack.sha256,
        backendSha: basePack.sha256,
      }),
    );
    await store.beginPending({
      appVersion: "0.2.6",
      releaseFile: "releases/0.2.6/release.json",
      updatedAt: "2026-12-17T00:00:00Z",
    });
    await store.commitPending();

    await updater.check();

    expect(seenUrls).toEqual([
      "https://cdn.example.com/linger/channels/stable/app-manifest.json",
      "https://cdn.example.com/linger/channels/stable/app-manifest.json.sig",
      "https://bad-redirect.example.com/lm.tgz",
      "https://github.com/simplexai-labs/linger/releases/latest/download/lm.tgz",
    ]);
    const lmArchive = store.localmodelsArchivePath(
      "localmodels",
      `localmodels-darwin-arm64-${lmSha.slice(0, 12)}`,
    );
    expect((await readFile(lmArchive)).equals(lmBytes)).toBe(true);

    await host.stop("quit");
  });

  it("downloads localmodels-python when shell-seed sha matches but runtime.json is absent on disk (BYOK/Subscription)", async () => {
    const home = await makeTempDir("linger-3plus1-byok-py-home-");
    const srcDir = await makeTempDir("linger-3plus1-byok-py-src-");
    const outDir = await makeTempDir("linger-3plus1-byok-py-out-");
    await writeFile(path.join(srcDir, "index.html"), "base", "utf8");
    const basePack = await packDeterministicTarZst(srcDir, outDir, "base");

    const lmBytes = Buffer.from("thin-kit-v2-bytes");
    const lmSha = sha256(lmBytes);
    const pyBytes = Buffer.from("shared-python-runtime-bytes");
    const pySha = sha256(pyBytes);

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
    });
    const bus = new EventBus();
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const manifest: AppManifestV3 = {
      schema: 3,
      channel: "stable",
      releaseId: "app-0.2.7",
      appVersion: "0.2.7",
      publishedAt: "2026-12-17T00:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.2.6",
        minNativeDepsHash: `sha256:${"a".repeat(64)}`,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 1,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.2.6",
          inputHash: "1".repeat(64),
          artifact: {
            artifactId: `web-${basePack.sha256.slice(0, 12)}`,
            format: "tar.zst",
            url: "bundles/web/web.tar.zst",
            sha256: basePack.sha256,
            size: basePack.size,
          },
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.2.6",
          inputHash: "2".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: `backend-${basePack.sha256.slice(0, 12)}`,
              format: "tar.zst",
              url: "bundles/backend/backend.tar.zst",
              sha256: basePack.sha256,
              size: basePack.size,
            },
          },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.6",
          inputHash: "3".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: `nd-${"a".repeat(16)}`,
              format: "tar.zst",
              url: "bundles/node-native-deps/nd.tar.zst",
              sha256: basePack.sha256,
              size: basePack.size,
            },
          },
        },
        localmodels: {
          arch: "per-target",
          originAppVersion: "0.2.7",
          inputHash: "4".repeat(64),
          version: "0.2.1",
          cliContract: "4.0",
          targets: {
            "darwin-arm64": {
              artifactId: `localmodels-darwin-arm64-${lmSha.slice(0, 12)}`,
              format: "tar.gz",
              url: "https://cdn.example.com/linger/localmodels/lm-v2.tgz",
              sha256: lmSha,
              size: lmBytes.length,
              version: "0.2.1",
              sourceCommit: "e".repeat(40),
              manifestSha256: "f".repeat(64),
            },
          },
        },
        "localmodels-python": {
          arch: "per-target",
          originAppVersion: "0.2.6",
          inputHash: "5".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: `localmodels-python-darwin-arm64-${pySha.slice(0, 12)}`,
              format: "tar.gz",
              url: "https://cdn.example.com/linger/localmodels-python/py.tgz",
              sha256: pySha,
              size: pyBytes.length,
              package: "@simplexai/localmodels-python-darwin-arm64",
              version: "3.12.16-r20261026.h82f48b18154f",
              manifestSha256: "9".repeat(64),
              python: "python/bin/python3.12",
            },
          },
        },
      },
    };
    const signed = makeSignedPayload(manifest, privateKey);
    const fetchedUrls: string[] = [];
    const mockFetch: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      fetchedUrls.push(url);
      if (url.endsWith("/app-manifest.json")) {
        return new Response(new Uint8Array(signed.bytes), { status: 200 });
      }
      if (url.endsWith("/app-manifest.json.sig")) {
        return new Response(signed.sig, { status: 200 });
      }
      if (url.endsWith("/py.tgz")) {
        return new Response(new Uint8Array(pyBytes), { status: 200 });
      }
      if (url.endsWith("/lm-v2.tgz")) {
        return new Response(new Uint8Array(lmBytes), { status: 200 });
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const updater = new BundleUpdaterModule({
      shellVersion: "0.2.6",
      target: "darwin-arm64",
      publicKey: publicPem,
      fetch: mockFetch,
      checkDelayMs: 60_000,
    });
    const host = new ModuleHost([configModule, store, updater], {
      config,
      log: noopLog,
      bus,
    });
    await host.start();

    await store.stageModuleArchive(
      "web",
      `web-${basePack.sha256.slice(0, 12)}`,
      basePack.filePath,
      basePack.sha256,
    );
    await store.stageModuleArchive(
      "backend",
      `backend-${basePack.sha256.slice(0, 12)}`,
      basePack.filePath,
      basePack.sha256,
    );
    await store.stageNodeDepsArchive(
      `nd-${"a".repeat(16)}`,
      basePack.filePath,
      basePack.sha256,
    );
    // Simulate BYOK/Subscription shell-seed: pySha matches manifest, source is
    // "shell", but <home>/tools/localmodels/python/<pySha>/runtime.json does NOT exist.
    const current = makeDescriptor("0.2.6", {
      webSha: basePack.sha256,
      backendSha: basePack.sha256,
      lmSha: "0".repeat(64),
      lmVersion: "0.2.0",
      pySha,
    });
    await store.writeReleaseDescriptor({
      ...current,
      source: "shell-seed",
      modules: {
        ...current.modules,
        localmodels: { ...current.modules.localmodels!, source: "shell" },
        "localmodels-python": {
          ...current.modules["localmodels-python"]!,
          source: "shell",
        },
      },
    });
    await store.beginPending({
      appVersion: "0.2.6",
      releaseFile: "releases/0.2.6/release.json",
      updatedAt: "2026-12-17T00:00:00Z",
    });
    await store.commitPending();

    await updater.check();

    expect(fetchedUrls).toContain(
      "https://cdn.example.com/linger/localmodels-python/py.tgz",
    );
    expect(fetchedUrls).toContain(
      "https://cdn.example.com/linger/localmodels/lm-v2.tgz",
    );
    const stagedDesc = await store.readRelease("0.2.7");
    expect(stagedDesc?.modules["localmodels-python"]?.source).toBe("store");
    const stagedPy = store.localmodelsArchivePath(
      "localmodels-python",
      `localmodels-python-darwin-arm64-${pySha.slice(0, 12)}`,
    );
    expect((await readFile(stagedPy)).equals(pyBytes)).toBe(true);

    await host.stop("quit");
  });

  it("clears BundleUpdater staged state after pure-localmodels apply failure so subsequent checks retry cleanly", async () => {
    const home = await makeTempDir("linger-3plus1-retry-home-");
    const srcDir = await makeTempDir("linger-3plus1-retry-src-");
    const outDir = await makeTempDir("linger-3plus1-retry-out-");
    await writeFile(path.join(srcDir, "index.html"), "base", "utf8");
    const basePack = await packDeterministicTarZst(srcDir, outDir, "base");

    const lmBytes = Buffer.from("thin-kit-retry-bytes");
    const lmSha = sha256(lmBytes);

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
    });
    const bus = new EventBus();
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const manifest: AppManifestV3 = {
      schema: 3,
      channel: "stable",
      releaseId: "app-0.2.7",
      appVersion: "0.2.7",
      publishedAt: "2026-12-17T00:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.2.6",
        minNativeDepsHash: `sha256:${"a".repeat(64)}`,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 1,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.2.6",
          inputHash: "1".repeat(64),
          artifact: {
            artifactId: `web-${basePack.sha256.slice(0, 12)}`,
            format: "tar.zst",
            url: "bundles/web/web.tar.zst",
            sha256: basePack.sha256,
            size: basePack.size,
          },
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.2.6",
          inputHash: "2".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: `backend-${basePack.sha256.slice(0, 12)}`,
              format: "tar.zst",
              url: "bundles/backend/backend.tar.zst",
              sha256: basePack.sha256,
              size: basePack.size,
            },
          },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.6",
          inputHash: "3".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: `nd-${"a".repeat(16)}`,
              format: "tar.zst",
              url: "bundles/node-native-deps/nd.tar.zst",
              sha256: basePack.sha256,
              size: basePack.size,
            },
          },
        },
        localmodels: {
          arch: "per-target",
          originAppVersion: "0.2.7",
          inputHash: "4".repeat(64),
          version: "0.2.1",
          cliContract: "4.0",
          targets: {
            "darwin-arm64": {
              artifactId: `localmodels-darwin-arm64-${lmSha.slice(0, 12)}`,
              format: "tar.gz",
              url: "https://cdn.example.com/linger/localmodels/lm-retry.tgz",
              sha256: lmSha,
              size: lmBytes.length,
              version: "0.2.1",
              sourceCommit: "e".repeat(40),
              manifestSha256: "f".repeat(64),
            },
          },
        },
      },
    };
    const signed = makeSignedPayload(manifest, privateKey);
    let lmDownloadCount = 0;
    const mockFetch: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/app-manifest.json")) {
        return new Response(new Uint8Array(signed.bytes), { status: 200 });
      }
      if (url.endsWith("/app-manifest.json.sig")) {
        return new Response(signed.sig, { status: 200 });
      }
      if (url.endsWith("/lm-retry.tgz")) {
        lmDownloadCount += 1;
        return new Response(new Uint8Array(lmBytes), { status: 200 });
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    let attempt = 0;
    const applyLocalmodels = vi.fn(
      async (): Promise<LocalmodelsApplyOutcome> => {
        attempt += 1;
        if (attempt === 1) {
          return {
            ok: false,
            errorCode: "daemon_restarting",
            error: "daemon restarted mid-swap",
          };
        }
        return { ok: true, version: "0.2.1", previousVersion: "0.2.0" };
      },
    );

    const updater = new BundleUpdaterModule({
      shellVersion: "0.2.6",
      target: "darwin-arm64",
      publicKey: publicPem,
      fetch: mockFetch,
      checkDelayMs: 60_000,
    });
    const orchestrator = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      restartServices: vi.fn(async () => {}),
      buildHealthProbes: () => [],
      applyLocalmodels,
      completePauseMs: 0,
    });
    const host = new ModuleHost(
      [configModule, store, watchdog, updater, orchestrator],
      { config, log: noopLog, bus },
    );
    await host.start();

    await store.stageModuleArchive(
      "web",
      `web-${basePack.sha256.slice(0, 12)}`,
      basePack.filePath,
      basePack.sha256,
    );
    await store.stageModuleArchive(
      "backend",
      `backend-${basePack.sha256.slice(0, 12)}`,
      basePack.filePath,
      basePack.sha256,
    );
    await store.stageNodeDepsArchive(
      `nd-${"a".repeat(16)}`,
      basePack.filePath,
      basePack.sha256,
    );
    await store.writeReleaseDescriptor(
      makeDescriptor("0.2.6", {
        webSha: basePack.sha256,
        backendSha: basePack.sha256,
        lmSha: "0".repeat(64),
        lmVersion: "0.2.0",
      }),
    );
    await store.beginPending({
      appVersion: "0.2.6",
      releaseFile: "releases/0.2.6/release.json",
      updatedAt: "2026-12-17T00:00:00Z",
    });
    await store.commitPending();

    // Attempt 1 stages, triggers silent apply, fails with non-penalized
    // daemon_restarting, and resets BundleUpdater out of staged state.
    await updater.check();
    await vi.waitFor(() => expect(applyLocalmodels).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(updater.state()).toEqual({ kind: "idle" }));
    expect((await store.readCurrent())?.appVersion).toBe("0.2.6");

    // Attempt 2 re-stages from cache (0 extra downloads) and commits 0.2.7.
    await updater.check();
    await vi.waitFor(() => expect(applyLocalmodels).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () =>
      expect((await store.readCurrent())?.appVersion).toBe("0.2.7"),
    );
    expect(lmDownloadCount).toBe(1);

    await host.stop("quit");
  });
});
