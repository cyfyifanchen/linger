import { generateKeyPairSync, sign } from "node:crypto";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ManifestError,
  channelFeedUrls,
  evaluateShellCompatibility,
  isInRolloutBucket,
  localmodelsPythonTargetFor,
  localmodelsTargetFor,
  rolloutBucketFor,
  shellArchivePackageFor,
  shellPackageFor,
  verifyAnyManifest,
  verifyAppManifestV3,
  type AppManifestV3,
} from "./update-manifest.js";

function makeKeys() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKey,
    publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function makeArtifact(id: string) {
  return {
    artifactId: `${id}-a1b2c3d4e5f6`,
    format: "tar.zst" as const,
    url: `https://cdn.example.com/linger/bundles/${id}/${id}-a1b2c3d4e5f6.tar.zst`,
    sha256: "a".repeat(64),
    size: 4096,
  };
}

function makeManifestV3(overrides: Partial<AppManifestV3> = {}): AppManifestV3 {
  return {
    schema: 3,
    channel: "stable",
    releaseId: "2026.11.24.01",
    appVersion: "0.3.0",
    publishedAt: "2026-11-24T12:00:00Z",
    rollout: { percent: 100 },
    compat: {
      minShellVersion: "0.3.0",
      minNativeDepsHash: `sha256:${"b".repeat(64)}`,
      runnerGatewayProtocol: 1,
      dbSchemaEpoch: 892,
      rollbackSafe: true,
    },
    compatIndex: [
      {
        maxShellVersion: "0.2.99",
        appVersion: "0.2.18",
        manifestUrl:
          "https://cdn.example.com/linger/releases/app-v0.2.18/app-manifest.json",
        signatureUrl:
          "https://cdn.example.com/linger/releases/app-v0.2.18/app-manifest.json.sig",
      },
      {
        maxShellVersion: "0.2.99",
        appVersion: "0.2.15",
        manifestUrl:
          "https://cdn.example.com/linger/releases/app-v0.2.15/app-manifest.json",
        signatureUrl:
          "https://cdn.example.com/linger/releases/app-v0.2.15/app-manifest.json.sig",
      },
    ],
    bundles: {
      web: {
        arch: "noarch",
        originAppVersion: "0.3.0",
        inputHash: "1".repeat(64),
        artifact: makeArtifact("web"),
      },
      backend: {
        arch: "per-target",
        originAppVersion: "0.3.0",
        inputHash: "2".repeat(64),
        nativeDepsHash: `sha256:${"b".repeat(64)}`,
        targets: { "darwin-arm64": makeArtifact("backend") },
      },
      "node-native-deps": {
        arch: "per-target",
        originAppVersion: "0.2.0",
        inputHash: "3".repeat(64),
        targets: { "darwin-arm64": makeArtifact("node-native-deps") },
      },
    },
    ...overrides,
  };
}

describe("Schema 3 update manifest & compatibility gates", () => {
  it("verifies signed Schema 3 manifest and rejects tampered bytes or non-https URLs", () => {
    const { privateKey, publicPem } = makeKeys();
    const manifest = makeManifestV3();
    const bytes = Buffer.from(JSON.stringify(manifest));
    const sig = sign(null, bytes, privateKey).toString("base64");

    const parsed = verifyAppManifestV3(bytes, sig, publicPem);
    expect(parsed.appVersion).toBe("0.3.0");
    expect(verifyAnyManifest(bytes, sig, publicPem).kind).toBe("v3");

    const tampered = Buffer.from(bytes.toString().replace("0.3.0", "9.9.9"));
    expect(() => verifyAppManifestV3(tampered, sig, publicPem)).toThrow(
      ManifestError,
    );

    const insecure = makeManifestV3();
    insecure.bundles.web.artifact.url = "http://cdn.example.com/web.tar.zst";
    const insecureBytes = Buffer.from(JSON.stringify(insecure));
    const insecureSig = sign(null, insecureBytes, privateKey).toString(
      "base64",
    );
    expect(() =>
      verifyAppManifestV3(insecureBytes, insecureSig, publicPem),
    ).toThrow(ManifestError);
  });

  it("resolves channel feed URLs for CDN and GitHub Releases (native releases/latest for stable)", () => {
    const cdn = channelFeedUrls("https://cdn.example.com/linger", "canary");
    expect(cdn.manifest.toString()).toBe(
      "https://cdn.example.com/linger/channels/canary/app-manifest.json",
    );
    const cdnStable = channelFeedUrls(
      "https://cdn.example.com/linger",
      "stable",
    );
    expect(cdnStable.manifest.toString()).toBe(
      "https://cdn.example.com/linger/channels/stable/app-manifest.json",
    );
    const ghStable = channelFeedUrls(
      "https://github.com/simplexai-labs/linger/releases",
      "stable",
    );
    expect(ghStable.manifest.toString()).toBe(
      "https://github.com/simplexai-labs/linger/releases/latest/download/app-manifest.json",
    );
    expect(ghStable.signature.toString()).toBe(
      "https://github.com/simplexai-labs/linger/releases/latest/download/app-manifest.json.sig",
    );
    const ghBeta = channelFeedUrls(
      "https://github.com/simplexai-labs/linger/releases",
      "beta",
    );
    expect(ghBeta.manifest.toString()).toBe(
      "https://github.com/simplexai-labs/linger/releases/download/channel-beta/app-manifest.json",
    );
  });

  it("selects platform and archive shell packages from Schema 3 shell block", () => {
    const shell = {
      version: "0.2.6",
      packages: {
        "darwin-arm64": {
          file: "Linger-0.2.6-macos-arm64.app.tar.gz",
          url: "https://github.com/simplexai-labs/linger/releases/download/desktop-v0.2.6/Linger-0.2.6-macos-arm64.app.tar.gz",
          sha256: "a".repeat(64),
          size: 1024,
        },
        "win32-x64": {
          file: "Linger-0.2.6-windows-x64-setup.exe",
          url: "https://github.com/simplexai-labs/linger/releases/download/desktop-v0.2.6/Linger-0.2.6-windows-x64-setup.exe",
          sha256: "b".repeat(64),
          size: 2048,
        },
        "win32-x64-archive": {
          file: "Linger-0.2.6-windows-x64-portable.zip",
          url: "https://github.com/simplexai-labs/linger/releases/download/desktop-v0.2.6/Linger-0.2.6-windows-x64-portable.zip",
          sha256: "c".repeat(64),
          size: 3072,
        },
      },
    };
    expect(shellPackageFor(shell, "darwin", "arm64")?.file).toBe(
      "Linger-0.2.6-macos-arm64.app.tar.gz",
    );
    expect(shellArchivePackageFor(shell, "win32", "x64")?.file).toBe(
      "Linger-0.2.6-windows-x64-portable.zip",
    );
    expect(shellArchivePackageFor(shell, "darwin", "arm64")).toBeUndefined();
  });

  it("evaluates minShellVersion and picks highest matching compatIndex fallback for older shells", () => {
    const manifest = makeManifestV3();
    expect(evaluateShellCompatibility(manifest, "0.3.0")).toEqual({
      status: "compatible",
    });

    const fallback = evaluateShellCompatibility(manifest, "0.2.5");
    expect(fallback.status).toBe("compat-fallback");
    if (fallback.status === "compat-fallback") {
      expect(fallback.fallback.appVersion).toBe("0.2.18");
    }

    const noIndex = makeManifestV3({ compatIndex: [] });
    expect(evaluateShellCompatibility(noIndex, "0.2.5")).toEqual({
      status: "shell-upgrade-required",
      minShellVersion: "0.3.0",
    });
  });

  it("buckets rollout deterministically by installId and honors urgent override", () => {
    const bucket = rolloutBucketFor("install-uuid-12345");
    expect(bucket).toBeGreaterThanOrEqual(0);
    expect(bucket).toBeLessThan(100);
    expect(isInRolloutBucket("install-uuid-12345", 0)).toBe(false);
    expect(isInRolloutBucket("install-uuid-12345", 100)).toBe(true);
    expect(isInRolloutBucket("install-uuid-12345", bucket + 1)).toBe(true);
    expect(isInRolloutBucket("install-uuid-12345", bucket)).toBe(false);
    expect(isInRolloutBucket("install-uuid-12345", 0, true)).toBe(true);
  });

  it("verifies signed 3+1 manifests with optional localmodels bundles, stays forward-compatible with legacy 2+1 parsers, and rejects invalid localmodels fields", () => {
    const { privateKey, publicPem } = makeKeys();
    const manifest = makeManifestV3({
      bundles: {
        ...makeManifestV3().bundles,
        localmodels: {
          arch: "per-target",
          originAppVersion: "0.3.0",
          inputHash: "4".repeat(64),
          version: "0.2.0",
          cliContract: "4.0",
          targets: {
            "darwin-arm64": {
              artifactId: "localmodels-darwin-arm64-111111111111",
              format: "tar.gz",
              url: "https://releases.heylinger.com/cli/localmodels/0.2.0/darwin-arm64.tgz",
              mirrors: [
                "https://registry.npmjs.org/@simplexai/localmodels-darwin-arm64/-/localmodels-darwin-arm64-0.2.0.tgz",
              ],
              sha256: "1".repeat(64),
              size: 2_189_594,
              version: "0.2.0",
              sourceCommit: "a".repeat(40),
              manifestSha256: "2".repeat(64),
              cliContract: "4.0",
              runtimeVersions: { pi: "1.5.2" },
              runtimeBaselines: { pi: "1.2.0" },
            },
          },
        },
        "localmodels-python": {
          arch: "per-target",
          originAppVersion: "0.2.5",
          inputHash: "5".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: "localmodels-python-darwin-arm64-333333333333",
              format: "tar.gz",
              url: "https://releases.heylinger.com/cli/localmodels/python/3.12.16-r20261026.h82f48b18154f/darwin-arm64.tgz",
              sha256: "3".repeat(64),
              size: 11_374_357,
              package: "@simplexai/localmodels-python-darwin-arm64",
              version: "3.12.16-r20261026.h82f48b18154f",
              manifestSha256: "4".repeat(64),
              python: "python/bin/python3.12",
            },
          },
        },
      },
    });
    const bytes = Buffer.from(JSON.stringify(manifest));
    const sig = sign(null, bytes, privateKey).toString("base64");

    const parsed = verifyAppManifestV3(bytes, sig, publicPem);
    expect(parsed.bundles.localmodels?.version).toBe("0.2.0");
    expect(localmodelsTargetFor(parsed, "darwin-arm64")?.sourceCommit).toBe(
      "a".repeat(40),
    );
    expect(localmodelsPythonTargetFor(parsed, "darwin-arm64")?.python).toBe(
      "python/bin/python3.12",
    );

    // Legacy 2+1 Zod schema (without localmodels keys) strips unknown keys cleanly.
    const legacyBundlesSchema = z.object({
      schema: z.literal(3),
      bundles: z.object({
        web: z.object({ arch: z.literal("noarch") }),
        backend: z.object({ arch: z.literal("per-target") }),
        "node-native-deps": z.object({ arch: z.literal("per-target") }),
      }),
    });
    const legacyParsed = legacyBundlesSchema.parse(
      JSON.parse(bytes.toString("utf8")),
    );
    expect(Object.keys(legacyParsed.bundles)).toEqual([
      "web",
      "backend",
      "node-native-deps",
    ]);

    // Reject path traversal in localmodels-python.python.
    const badPython = structuredClone(manifest);
    badPython.bundles["localmodels-python"]!.targets["darwin-arm64"]!.python =
      "../python/bin/python3";
    const badPythonBytes = Buffer.from(JSON.stringify(badPython));
    const badPythonSig = sign(null, badPythonBytes, privateKey).toString(
      "base64",
    );
    expect(() =>
      verifyAppManifestV3(badPythonBytes, badPythonSig, publicPem),
    ).toThrow(ManifestError);

    // Reject malformed sourceCommit in localmodels.
    const badCommit = structuredClone(manifest);
    badCommit.bundles.localmodels!.targets["darwin-arm64"]!.sourceCommit =
      "not-a-40-hex-commit";
    const badCommitBytes = Buffer.from(JSON.stringify(badCommit));
    const badCommitSig = sign(null, badCommitBytes, privateKey).toString(
      "base64",
    );
    expect(() =>
      verifyAppManifestV3(badCommitBytes, badCommitSig, publicPem),
    ).toThrow(ManifestError);

    // Reject 3-segment semver or non-numeric cliContract values (real kits use MAJOR.MINOR like "4.0" / "3.2").
    for (const invalidContract of ["4.0.0", "4.bogus", "v4.0"]) {
      const badContract = structuredClone(manifest);
      badContract.bundles.localmodels!.cliContract = invalidContract;
      badContract.bundles.localmodels!.targets["darwin-arm64"]!.cliContract =
        invalidContract;
      const badBytes = Buffer.from(JSON.stringify(badContract));
      const badSig = sign(null, badBytes, privateKey).toString("base64");
      expect(() => verifyAppManifestV3(badBytes, badSig, publicPem)).toThrow(
        ManifestError,
      );
    }

    // Reject relative bundles/ URLs on externally hosted localmodels bundles.
    const relExtUrl = structuredClone(manifest);
    relExtUrl.bundles.localmodels!.targets["darwin-arm64"]!.url =
      "bundles/localmodels/darwin-arm64.tgz";
    const relBytes = Buffer.from(JSON.stringify(relExtUrl));
    const relSig = sign(null, relBytes, privateKey).toString("base64");
    expect(() => verifyAppManifestV3(relBytes, relSig, publicPem)).toThrow(
      ManifestError,
    );

    // Reject embedded credentials in HTTPS url and mirrors on external bundles.
    for (const mutateCreds of [
      (copy: typeof manifest) => {
        copy.bundles.localmodels!.targets["darwin-arm64"]!.url =
          "https://user:pass@releases.heylinger.com/cli/localmodels/0.2.0/darwin-arm64.tgz";
      },
      (copy: typeof manifest) => {
        copy.bundles.localmodels!.targets["darwin-arm64"]!.mirrors = [
          "https://token@registry.npmjs.org/@simplexai/localmodels-darwin-arm64/-/localmodels-darwin-arm64-0.2.0.tgz",
        ];
      },
    ]) {
      const credsManifest = structuredClone(manifest);
      mutateCreds(credsManifest);
      const credsBytes = Buffer.from(JSON.stringify(credsManifest));
      const credsSig = sign(null, credsBytes, privateKey).toString("base64");
      expect(() =>
        verifyAppManifestV3(credsBytes, credsSig, publicPem),
      ).toThrow(ManifestError);
    }
  });
});
