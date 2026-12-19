import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import { SOURCE_SKELETON_FILES } from "../prepare-source-archive.mjs";

const script = join(process.cwd(), "scripts/ci/desktop-release.sh");
const temporary: string[] = [];

function run(args: string[], env: Record<string, string> = {}, file = script) {
  const result = spawnSync("bash", [file, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: tmpdir(), ...env },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function folder() {
  const dir = mkdtempSync(join(tmpdir(), "desktop-release-"));
  temporary.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temporary.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("desktop-release.sh version", () => {
  it("reads a release tag", () => {
    const result = run(["version", "desktop-v0.16.33"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(
      "tag=desktop-v0.16.33\nversion=0.16.33\nprerelease=false\n",
    );
  });

  it("marks a hyphenated version as a prerelease", () => {
    const result = run(["version", "desktop-v0.16.33-rc.1"]);
    expect(result.stdout).toBe(
      "tag=desktop-v0.16.33-rc.1\nversion=0.16.33-rc.1\nprerelease=true\n",
    );
  });

  it("gives a bare version from a manual run its tag", () => {
    expect(run(["version", "1.2.3"]).stdout).toContain("tag=desktop-v1.2.3\n");
  });

  it.each([
    "v0.16.33",
    "cli-v0.16.33",
    "shell-v0.16.33",
    "app-v0.16.33",
    "desktop-v0.16",
    "desktop-v0.16.33-",
    "",
  ])("rejects %j", (tag) => {
    const result = run(["version", tag]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
  });
});

describe("desktop-release.sh checksums", () => {
  const version = "0.16.33";
  const required = [
    `Linger-${version}-macos-arm64.dmg`,
    `Linger-${version}-linux-x64.tar.gz`,
    `Linger-${version}-windows-x64-setup.exe`,
  ];

  it("lists every file of the version", () => {
    const dir = folder();
    const files = [...required, `Linger-${version}-windows-x64-portable.zip`];
    for (const name of files) writeFileSync(join(dir, name), name);
    writeFileSync(join(dir, "Linger-0.16.32-macos-arm64.dmg"), "older");
    writeFileSync(join(dir, "install.sh"), "#!/bin/sh\n");
    writeFileSync(join(dir, "install.ps1"), "# ps1\n");

    const result = run(["checksums", dir, version]);

    expect(result.status).toBe(0);
    const expected = [...files]
      .sort()
      .map(
        (name) =>
          `${createHash("sha256").update(name).digest("hex")}  ${name}\n`,
      )
      .join("");
    expect(readFileSync(join(dir, "SHA256SUMS.txt"), "utf8")).toBe(expected);
  });

  it("records a reproducible CI build identity with source, assets, and dependency override", () => {
    const dir = folder();
    for (const name of required) writeFileSync(join(dir, name), name);
    const source = { repository: "example/linger", commit: "a".repeat(40) };
    const localmodelsOverride = {
      version: "1.2.3",
      manifestSha256: "b".repeat(64),
    };
    const env = {
      GITHUB_REPOSITORY: source.repository,
      GITHUB_SHA: source.commit,
      LOCALMODELS_VERSION: localmodelsOverride.version,
      LOCALMODELS_MANIFEST_SHA256: localmodelsOverride.manifestSha256,
    };

    const result = run(["checksums", dir, version], env);
    expect(result.status, result.stderr).toBe(0);
    const identity = readFileSync(join(dir, "build-identity.json"), "utf8");
    expect(JSON.parse(identity)).toEqual({
      schema: 1,
      version,
      source,
      localmodelsOverride,
      assets: Object.fromEntries(
        required.map((name) => [
          name,
          { sha256: createHash("sha256").update(name).digest("hex") },
        ]),
      ),
    });
    expect(result.stdout).toContain(
      `${createHash("sha256").update(identity).digest("hex")}  build-identity.json\n`,
    );
    expect(run(["checksums", dir, version], env)).toEqual(result);
  });

  it("refuses to record a dependency override without its manifest digest", () => {
    const dir = folder();
    for (const name of required) writeFileSync(join(dir, name), name);
    const result = run(["checksums", dir, version], {
      GITHUB_REPOSITORY: "example/linger",
      GITHUB_SHA: "a".repeat(40),
      LOCALMODELS_VERSION: "1.2.3",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("verified localmodels override");
    expect(existsSync(join(dir, "SHA256SUMS.txt"))).toBe(false);
  });

  it("refuses a release without one of the installers", () => {
    const dir = folder();
    for (const name of required.slice(0, 2))
      writeFileSync(join(dir, name), name);

    const result = run(["checksums", dir, version]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`Linger-${version}-windows-x64-setup.exe`);
  });

  it("includes changelog.json, app-manifest.json(.sig), manifest-summary.json, and .tar.zst bundles in SHA256SUMS.txt", () => {
    const dir = folder();
    const unifiedFiles = [
      ...required,
      "changelog.json",
      "app-manifest.json",
      "app-manifest.json.sig",
      "manifest-summary.json",
      "web-1234567890ab.tar.zst",
      "backend-darwin-arm64-abcdef123456.tar.zst",
    ];
    for (const name of unifiedFiles) {
      writeFileSync(join(dir, name), name);
    }
    const result = run(["checksums", dir, version]);
    expect(result.status).toBe(0);
    const sums = readFileSync(join(dir, "SHA256SUMS.txt"), "utf8");
    for (const name of unifiedFiles) {
      expect(sums).toContain(`  ${name}\n`);
    }
    // Website /download/latest/* lookup parses exact installer suffixes from SHA256SUMS.txt.
    const lines = sums.trim().split("\n");
    expect(
      lines.filter((l) => l.endsWith(`Linger-${version}-macos-arm64.dmg`)),
    ).toHaveLength(1);
    expect(
      lines.filter((l) =>
        l.endsWith(`Linger-${version}-windows-x64-setup.exe`),
      ),
    ).toHaveLength(1);
    expect(
      lines.filter((l) => l.endsWith(`Linger-${version}-linux-x64.tar.gz`)),
    ).toHaveLength(1);
  });

  // The DMG names its platform like the other packages.
  it("refuses a DMG without macos in its name", () => {
    const dir = folder();
    for (const name of [`Linger-${version}-arm64.dmg`, ...required.slice(1)])
      writeFileSync(join(dir, name), name);

    const result = run(["checksums", dir, version]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`Linger-${version}-macos-arm64.dmg`);
  });
});

describe("desktop-release.sh manifest", () => {
  const version = "0.16.33";
  const packages = {
    "darwin-arm64": `Linger-${version}-macos-arm64.app.tar.gz`,
    "linux-x64": `Linger-${version}-linux-x64.tar.gz`,
    "win32-x64": `Linger-${version}-windows-x64-setup.exe`,
  };
  const release = () => {
    const dir = folder();
    for (const name of Object.values(packages))
      writeFileSync(join(dir, name), name);
    writeFileSync(join(dir, `Linger-${version}-macos-arm64.dmg`), "dmg");
    return dir;
  };
  // A copy of the script beside an update-manifest.ts holding a throwaway
  // key's public half, so the test never needs the release key.
  const checkout = () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const root = folder();
    mkdirSync(join(root, "scripts/ci"), { recursive: true });
    mkdirSync(join(root, "apps/desktop/src/main"), { recursive: true });
    copyFileSync(script, join(root, "scripts/ci/desktop-release.sh"));
    const publicPem = publicKey.export({ type: "spki", format: "pem" });
    writeFileSync(
      join(root, "apps/desktop/src/main/update-manifest.ts"),
      `export const UPDATE_PUBLIC_KEY = \`${publicPem.toString().trim()}\`;\n`,
    );
    const key = join(folder(), "update.pem");
    writeFileSync(
      key,
      privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    );
    return {
      script: join(root, "scripts/ci/desktop-release.sh"),
      key,
      publicKey,
    };
  };

  it("signs a manifest of every platform's package", () => {
    const dir = release();
    const repo = checkout();

    const result = run(
      ["manifest", dir, version],
      { DESKTOP_UPDATE_KEY: repo.key },
      repo.script,
    );

    expect(result.status).toBe(0);
    const bytes = readFileSync(join(dir, "manifest.json"));
    const signature = readFileSync(join(dir, "manifest.json.sig"), "utf8");
    expect(
      verify(null, bytes, repo.publicKey, Buffer.from(signature, "base64")),
    ).toBe(true);
    expect(JSON.parse(bytes.toString())).toEqual({
      schema: 2,
      version,
      packages: Object.fromEntries(
        Object.entries(packages).map(([target, file]) => [
          target,
          {
            file,
            sha256: createHash("sha256").update(file).digest("hex"),
            size: file.length,
          },
        ]),
      ),
    });

    run(["checksums", dir, version]);
    const sums = readFileSync(join(dir, "SHA256SUMS.txt"), "utf8");
    expect(sums).toContain("  manifest.json\n");
    expect(sums).toContain("  manifest.json.sig\n");
  });

  it("includes win32-x64-archive alongside win32-x64 when windows-x64-portable.zip is present", () => {
    const dir = release();
    const portableZip = `Linger-${version}-windows-x64-portable.zip`;
    writeFileSync(join(dir, portableZip), "portable-archive-payload");
    const repo = checkout();

    const result = run(
      ["manifest", dir, version],
      { DESKTOP_UPDATE_KEY: repo.key },
      repo.script,
    );

    expect(result.status).toBe(0);
    const bytes = readFileSync(join(dir, "manifest.json"));
    const signature = readFileSync(join(dir, "manifest.json.sig"), "utf8");
    expect(
      verify(null, bytes, repo.publicKey, Buffer.from(signature, "base64")),
    ).toBe(true);
    const parsed = JSON.parse(bytes.toString()) as {
      schema: number;
      version: string;
      packages: Record<string, { file: string; sha256: string; size: number }>;
    };
    expect(parsed.packages["win32-x64"]).toEqual({
      file: packages["win32-x64"],
      sha256: createHash("sha256").update(packages["win32-x64"]).digest("hex"),
      size: packages["win32-x64"].length,
    });
    expect(parsed.packages["win32-x64-archive"]).toEqual({
      file: portableZip,
      sha256: createHash("sha256")
        .update("portable-archive-payload")
        .digest("hex"),
      size: "portable-archive-payload".length,
    });

    run(["checksums", dir, version]);
    const sums = readFileSync(join(dir, "SHA256SUMS.txt"), "utf8");
    expect(sums).toContain(`  ${portableZip}\n`);
    expect(sums).toContain("  manifest.json\n");
    expect(sums).toContain("  manifest.json.sig\n");
  });

  it("warns and writes nothing without the key", () => {
    const dir = release();

    const result = run(["manifest", dir, version]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("::warning::DESKTOP_UPDATE_KEY_PEM");
    expect(existsSync(join(dir, "manifest.json"))).toBe(false);
  });

  it("refuses a missing key when DESKTOP_REQUIRE_UPDATE_KEY=true", () => {
    const dir = release();

    const result = run(["manifest", dir, version], {
      DESKTOP_REQUIRE_UPDATE_KEY: "true",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("DESKTOP_UPDATE_KEY_PEM is required");
    expect(existsSync(join(dir, "manifest.json"))).toBe(false);
  });

  it("refuses a key installed apps would not accept", () => {
    const dir = release();
    // The throwaway key against this checkout's UPDATE_PUBLIC_KEY.
    const other = checkout();

    const result = run(["manifest", dir, version], {
      DESKTOP_UPDATE_KEY: other.key,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("UPDATE_PUBLIC_KEY");
    expect(existsSync(join(dir, "manifest.json"))).toBe(false);
  });

  it("refuses a release without a platform's package", () => {
    const dir = release();
    rmSync(join(dir, packages["darwin-arm64"]));
    const repo = checkout();

    const result = run(
      ["manifest", dir, version],
      { DESKTOP_UPDATE_KEY: repo.key },
      repo.script,
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(packages["darwin-arm64"]);
  });
});

describe("desktop-release.sh build", () => {
  it("needs a known target and a version", () => {
    expect(
      run(["build", "darwin-x64"], { DESKTOP_VERSION: "1.0.0" }).status,
    ).toBe(1);
    expect(run(["compile", "linux-x64"]).stderr).toContain("DESKTOP_VERSION");
  });

  it("stops before building when a pinned archive has no source", () => {
    const result = run(["build", "linux-x64"], {
      DESKTOP_VERSION: "1.0.0",
      RELEASE_OUT: folder(),
      LINGER_NATIVE_POSTGRES_DIR: folder(),
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("LINGER_NATIVE_DEPS_URL");
  });

  it("keeps the archive folder's address out of the log", () => {
    // A missing file:// folder fails at once; an unresolvable host would wait
    // out curl's retry backoff.
    const result = run(["fetch-native", "linux-x64"], {
      LINGER_NATIVE_POSTGRES_DIR: folder(),
      LINGER_NATIVE_DEPS_URL: `file://${folder()}/private-deps-folder`,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cannot download");
    expect(result.stdout + result.stderr).not.toContain("private-deps-folder");
  });

  it("refuses unsigned darwin-arm64 packaging when DESKTOP_REQUIRE_MACOS_SIGNING=true", () => {
    const root = folder();
    mkdirSync(join(root, "scripts/ci"), { recursive: true });
    mkdirSync(join(root, "apps/desktop/dist/installer"), { recursive: true });
    copyFileSync(script, join(root, "scripts/ci/desktop-release.sh"));
    writeFileSync(
      join(root, "apps/desktop/package.json"),
      `${JSON.stringify({ name: "@linger/desktop", version: "0.0.0" }, null, 2)}\n`,
    );

    const result = run(
      ["package", "darwin-arm64"],
      {
        DESKTOP_VERSION: "1.0.0",
        DESKTOP_REQUIRE_MACOS_SIGNING: "true",
        RELEASE_OUT: folder(),
      },
      join(root, "scripts/ci/desktop-release.sh"),
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("DESKTOP_REQUIRE_MACOS_SIGNING");
  });

  it("prepares minimal shipped and full build archives from one commit for compile", () => {
    const root = folder();
    const out = folder();
    const record = join(root, "build-env.json");
    mkdirSync(join(root, "scripts/ci"), { recursive: true });
    mkdirSync(join(root, "apps/desktop"), { recursive: true });
    copyFileSync(script, join(root, "scripts/ci/desktop-release.sh"));
    copyFileSync(
      join(process.cwd(), "scripts/prepare-source-archive.mjs"),
      join(root, "scripts/prepare-source-archive.mjs"),
    );
    for (const relativePath of SOURCE_SKELETON_FILES) {
      const target = join(root, relativePath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(
        target,
        relativePath === "package.json"
          ? '{"name":"linger"}\n'
          : `${relativePath}\n`,
      );
    }
    writeFileSync(join(root, "README.md"), "full-only\n");
    writeFileSync(
      join(root, "apps/desktop/package.json"),
      `${JSON.stringify({ name: "@linger/desktop", version: "0.0.0" }, null, 2)}\n`,
    );
    writeFileSync(
      join(root, "apps/desktop/build.mjs"),
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        'const pkg = JSON.parse(readFileSync("package.json", "utf8"));',
        "writeFileSync(process.env.RECORD_FILE, JSON.stringify({",
        "  shipped: process.env.LINGER_SOURCE_ARCHIVE_FILE,",
        "  full: process.env.LINGER_BUILD_SOURCE_ARCHIVE_FILE,",
        "  target: process.env.LINGER_DESKTOP_DAEMON_TARGETS,",
        "  version: pkg.version,",
        "}));",
        "",
      ].join("\n"),
    );
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args],
        { encoding: "utf8" },
      ).trim();
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    const head = git("rev-parse", "HEAD");

    const result = run(
      ["compile", "linux-x64"],
      {
        DESKTOP_VERSION: "1.2.3",
        RELEASE_OUT: out,
        RECORD_FILE: record,
      },
      join(root, "scripts/ci/desktop-release.sh"),
    );

    expect(result.status).toBe(0);
    const recorded = JSON.parse(readFileSync(record, "utf8")) as {
      shipped: string;
      full: string;
      target: string;
      version: string;
    };
    expect(recorded.target).toBe("linux-x64");
    expect(recorded.version).toBe("1.2.3");
    expect(recorded.shipped.startsWith(join(out, "source/shipped/"))).toBe(
      true,
    );
    expect(recorded.full.startsWith(join(out, "source/full/"))).toBe(true);

    const paxCommit = (archive: string) => {
      const tar = gunzipSync(readFileSync(archive));
      return /comment=([0-9a-f]{40})\n/.exec(
        tar.subarray(512, 1024).toString(),
      )?.[1];
    };
    expect(paxCommit(recorded.shipped)).toBe(head);
    expect(paxCommit(recorded.full)).toBe(head);

    const listEntries = (archive: string) =>
      execFileSync("tar", ["-tzf", archive], { encoding: "utf8" })
        .trim()
        .split("\n");
    const shippedFiles = listEntries(recorded.shipped).filter(
      (entry) => !entry.endsWith("/"),
    );
    const fullEntries = listEntries(recorded.full);
    expect(shippedFiles).toHaveLength(SOURCE_SKELETON_FILES.length);
    expect(shippedFiles.some((entry) => entry.endsWith("/README.md"))).toBe(
      false,
    );
    expect(fullEntries.some((entry) => entry.endsWith("/README.md"))).toBe(
      true,
    );
    expect(
      JSON.parse(readFileSync(join(root, "apps/desktop/package.json"), "utf8"))
        .version,
    ).toBe("0.0.0");
  });

  function kitWithManifests(manifests: Record<string, unknown>) {
    const staging = folder();
    const moduleDir = join(staging, "package/modules/localmodels");
    mkdirSync(moduleDir, { recursive: true });
    for (const [name, data] of Object.entries(manifests)) {
      const targetPath = join(moduleDir, name);
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, JSON.stringify(data));
    }
    return execFileSync("tar", ["-czf", "-", "-C", staging, "package"], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
  }

  const kitManifests = {
    "catalog.json": {
      components: [{ url: "https://models.example.com/weights" }],
    },
    "engines.json": {
      builds: [{ url: "https://engines.example.com/engine.tgz" }],
    },
  };

  function setupCompileFixture(options: {
    target?: string;
    kitBytes?: Buffer;
    writeStaleBundledKit?: boolean;
  }) {
    const target = options.target ?? "linux-x64";
    const [platform, arch] = target.split("-");
    const kitBytes = options.kitBytes ?? kitWithManifests(kitManifests);
    const kitSha = createHash("sha256").update(kitBytes).digest("hex");
    const root = folder();
    const out = folder();
    const kitDir = folder();
    const record = join(root, "build-env.json");
    mkdirSync(join(root, "scripts/ci"), { recursive: true });
    mkdirSync(join(root, "apps/desktop/distribution"), { recursive: true });
    copyFileSync(script, join(root, "scripts/ci/desktop-release.sh"));
    for (const helper of [
      "scripts/ci/check-localmodels-kit-downloads.mjs",
      "scripts/ci/desktop-smoke-helpers.mjs",
    ]) {
      copyFileSync(join(process.cwd(), helper), join(root, helper));
    }
    copyFileSync(
      join(process.cwd(), "scripts/prepare-source-archive.mjs"),
      join(root, "scripts/prepare-source-archive.mjs"),
    );
    for (const relativePath of SOURCE_SKELETON_FILES) {
      const targetFile = join(root, relativePath);
      mkdirSync(dirname(targetFile), { recursive: true });
      writeFileSync(
        targetFile,
        relativePath === "package.json"
          ? '{"name":"linger"}\n'
          : `${relativePath}\n`,
      );
    }
    writeFileSync(
      join(root, "apps/desktop/package.json"),
      `${JSON.stringify({ name: "@linger/desktop", version: "0.0.0" }, null, 2)}\n`,
    );
    writeFileSync(
      join(root, `apps/desktop/distribution/${target}.json`),
      `${JSON.stringify(
        {
          platform,
          arch,
          localmodelsTool: {
            url: `https://example.com/${target}.tgz`,
            sha256: kitSha,
            bytes: kitBytes.length,
            sourceCommit: "a".repeat(40),
            manifestSha256: "b".repeat(64),
          },
          nativeSources: [],
          voiceTools: [],
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      join(root, "apps/desktop/build.mjs"),
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'mkdirSync("dist/installer", { recursive: true });',
        'writeFileSync("dist/installer/distribution.json", "{}");',
        ...(options.writeStaleBundledKit
          ? [
              'writeFileSync("dist/installer/bundled-localmodels-kit.tgz", "stale");',
            ]
          : []),
        "writeFileSync(process.env.RECORD_FILE, JSON.stringify({",
        "  kitDir: process.env.LINGER_BUNDLED_LOCALMODELS_KIT_DIR ?? '',",
        "}));",
        "",
      ].join("\n"),
    );
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args],
        { encoding: "utf8" },
      ).trim();
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    return {
      root,
      out,
      kitDir,
      record,
      kitBytes,
      script: join(root, "scripts/ci/desktop-release.sh"),
    };
  }

  it("fetch-kit accepts a pinned cached archive with public download hosts", () => {
    const fixture = setupCompileFixture({
      kitBytes: kitWithManifests(kitManifests),
    });
    writeFileSync(join(fixture.kitDir, "linux-x64.tgz"), fixture.kitBytes);
    const result = run(
      ["fetch-kit", "linux-x64"],
      { LINGER_BUNDLED_LOCALMODELS_KIT_DIR: fixture.kitDir },
      fixture.script,
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("localmodels kit for linux-x64 is cached");
  });

  it.each([
    [
      "catalog.json",
      { components: [{ url: "http://10.0.0.4:6001/model" }] },
      "non-public download host 10.0.0.4",
    ],
    [
      "engines-alt.json",
      { builds: [{ provenance: "http://localhost/provenance.json" }] },
      "non-public download host localhost",
    ],
    [
      "download-mirrors.json",
      { mirrors: [{ url: "http://models.example.com/weights.gguf" }] },
      "non-HTTPS download scheme http",
    ],
  ] as const)(
    "fetch-kit declines a pinned cached archive with an invalid URL in %s",
    (name, manifest, reason) => {
      const fixture = setupCompileFixture({
        kitBytes: kitWithManifests({ ...kitManifests, [name]: manifest }),
      });
      writeFileSync(join(fixture.kitDir, "linux-x64.tgz"), fixture.kitBytes);
      const result = run(
        ["fetch-kit", "linux-x64"],
        { LINGER_BUNDLED_LOCALMODELS_KIT_DIR: fixture.kitDir },
        fixture.script,
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${name} uses ${reason}`);
      expect(result.stdout).not.toContain("is cached");
    },
  );

  it("compile rejects a pre-populated kit archive with a non-public host even when fetch-kit is skipped", () => {
    const fixture = setupCompileFixture({
      kitBytes: kitWithManifests({
        ...kitManifests,
        "engines.json": {
          builds: [{ url: "https://192.168.10.117:6001/engine.tgz" }],
        },
      }),
    });
    writeFileSync(join(fixture.kitDir, "linux-x64.tgz"), fixture.kitBytes);
    const result = run(
      ["compile", "linux-x64"],
      {
        DESKTOP_VERSION: "1.2.3",
        RELEASE_OUT: fixture.out,
        RECORD_FILE: fixture.record,
        LINGER_BUNDLED_LOCALMODELS_KIT_DIR: fixture.kitDir,
      },
      fixture.script,
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "engines.json uses non-public download host 192.168.10.117",
    );
    expect(existsSync(fixture.record)).toBe(false);
  });

  it("fetch-kit does not cache a matching download with a non-public mirror", () => {
    const fixture = setupCompileFixture({
      kitBytes: kitWithManifests({
        ...kitManifests,
        "engines.json": {
          builds: [{ mirrors: ["http://[::1]/engine.tgz"] }],
        },
      }),
    });
    const download = join(folder(), "download.tgz");
    writeFileSync(download, fixture.kitBytes);
    const bashEnv = join(folder(), "curl-fixture.sh");
    writeFileSync(
      bashEnv,
      [
        "curl() {",
        "  while [[ $# -gt 0 && $1 != -o ]]; do shift; done",
        '  [[ $# -ge 2 ]] && cp "$KIT_DOWNLOAD" "$2"',
        "}",
        "",
      ].join("\n"),
    );
    const result = run(
      ["fetch-kit", "linux-x64"],
      {
        BASH_ENV: bashEnv.replaceAll("\\", "/"),
        KIT_DOWNLOAD: download,
        LINGER_BUNDLED_LOCALMODELS_KIT_DIR: fixture.kitDir,
      },
      fixture.script,
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "engines.json uses non-public download host ::1",
    );
    expect(readdirSync(fixture.kitDir)).toEqual([]);
  });

  it("stages matching <target>.tgz as bundled-localmodels-kit.tgz when LINGER_BUNDLED_LOCALMODELS_KIT_DIR is set", () => {
    const fixture = setupCompileFixture({});
    writeFileSync(join(fixture.kitDir, "linux-x64.tgz"), fixture.kitBytes);

    const result = run(
      ["compile", "linux-x64"],
      {
        DESKTOP_VERSION: "1.2.3",
        RELEASE_OUT: fixture.out,
        RECORD_FILE: fixture.record,
        LINGER_BUNDLED_LOCALMODELS_KIT_DIR: fixture.kitDir,
      },
      fixture.script,
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(readFileSync(fixture.record, "utf8"))).toEqual({
      kitDir: fixture.kitDir,
    });
    const staged = join(
      fixture.root,
      "apps/desktop/dist/installer/bundled-localmodels-kit.tgz",
    );
    expect(existsSync(staged)).toBe(true);
    expect(readFileSync(staged)).toEqual(fixture.kitBytes);
  });

  it("fails closed when LINGER_BUNDLED_LOCALMODELS_KIT_DIR has a missing, symlink, or mismatched archive", () => {
    const fixture = setupCompileFixture({});

    // Missing file.
    const missing = run(
      ["compile", "linux-x64"],
      {
        DESKTOP_VERSION: "1.2.3",
        RELEASE_OUT: fixture.out,
        RECORD_FILE: fixture.record,
        LINGER_BUNDLED_LOCALMODELS_KIT_DIR: fixture.kitDir,
      },
      fixture.script,
    );
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("regular non-symlink file");
    expect(existsSync(fixture.record)).toBe(false);

    // Wrong size.
    writeFileSync(join(fixture.kitDir, "linux-x64.tgz"), "wrong");
    const wrongSize = run(
      ["compile", "linux-x64"],
      {
        DESKTOP_VERSION: "1.2.3",
        RELEASE_OUT: fixture.out,
        RECORD_FILE: fixture.record,
        LINGER_BUNDLED_LOCALMODELS_KIT_DIR: fixture.kitDir,
      },
      fixture.script,
    );
    expect(wrongSize.status).toBe(1);
    expect(wrongSize.stderr).toContain("size mismatch");
    expect(existsSync(fixture.record)).toBe(false);

    // Same size, wrong sha256.
    const tampered = Buffer.from(fixture.kitBytes);
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    writeFileSync(join(fixture.kitDir, "linux-x64.tgz"), tampered);
    const wrongSha = run(
      ["compile", "linux-x64"],
      {
        DESKTOP_VERSION: "1.2.3",
        RELEASE_OUT: fixture.out,
        RECORD_FILE: fixture.record,
        LINGER_BUNDLED_LOCALMODELS_KIT_DIR: fixture.kitDir,
      },
      fixture.script,
    );
    expect(wrongSha.status).toBe(1);
    expect(wrongSha.stderr).toContain("sha256 mismatch");
    expect(existsSync(fixture.record)).toBe(false);

    // Symlink to valid file.
    const realFile = join(folder(), "real.tgz");
    writeFileSync(realFile, fixture.kitBytes);
    rmSync(join(fixture.kitDir, "linux-x64.tgz"));
    symlinkSync(realFile, join(fixture.kitDir, "linux-x64.tgz"));
    const linked = run(
      ["compile", "linux-x64"],
      {
        DESKTOP_VERSION: "1.2.3",
        RELEASE_OUT: fixture.out,
        RECORD_FILE: fixture.record,
        LINGER_BUNDLED_LOCALMODELS_KIT_DIR: fixture.kitDir,
      },
      fixture.script,
    );
    expect(linked.status).toBe(1);
    expect(linked.stderr).toContain("regular non-symlink file");
    expect(existsSync(fixture.record)).toBe(false);
  });

  it("removes any stale bundled-localmodels-kit.tgz when LINGER_BUNDLED_LOCALMODELS_KIT_DIR is unset", () => {
    const fixture = setupCompileFixture({ writeStaleBundledKit: true });

    const result = run(
      ["compile", "linux-x64"],
      {
        DESKTOP_VERSION: "1.2.3",
        RELEASE_OUT: fixture.out,
        RECORD_FILE: fixture.record,
      },
      fixture.script,
    );

    expect(result.status).toBe(0);
    expect(
      existsSync(
        join(
          fixture.root,
          "apps/desktop/dist/installer/bundled-localmodels-kit.tgz",
        ),
      ),
    ).toBe(false);
  });

  it("fetch-kit and compile stage and verify bundled-localmodels-runtime.tgz when pythonRuntime is pinned", () => {
    const fixture = setupCompileFixture({});
    const rtBytes = Buffer.from("fake-shared-python-runtime-tgz");
    const rtSha = createHash("sha256").update(rtBytes).digest("hex");
    const distPath = join(
      fixture.root,
      "apps/desktop/distribution/linux-x64.json",
    );
    const dist = JSON.parse(readFileSync(distPath, "utf8")) as {
      localmodelsTool: Record<string, unknown>;
    };
    dist.localmodelsTool.pythonRuntime = {
      package: "@simplexai/localmodels-python-linux-x64",
      version: "3.12.16-r20260325.1a2b3c4d",
      url: "https://example.com/python/linux-x64.tgz",
      sha256: rtSha,
      bytes: rtBytes.length,
      manifestSha256: "d".repeat(64),
      python: "python/bin/python3.12",
    };
    writeFileSync(distPath, `${JSON.stringify(dist, null, 2)}\n`);
    writeFileSync(join(fixture.kitDir, "linux-x64.tgz"), fixture.kitBytes);

    // Missing runtime archive fails closed.
    const missingRt = run(
      ["compile", "linux-x64"],
      {
        DESKTOP_VERSION: "1.2.3",
        RELEASE_OUT: fixture.out,
        RECORD_FILE: fixture.record,
        LINGER_BUNDLED_LOCALMODELS_KIT_DIR: fixture.kitDir,
      },
      fixture.script,
    );
    expect(missingRt.status).toBe(1);
    expect(missingRt.stderr).toContain("Python runtime");

    mkdirSync(join(fixture.kitDir, "runtimes"), { recursive: true });
    writeFileSync(join(fixture.kitDir, "runtimes/linux-x64.tgz"), rtBytes);

    const fetched = run(
      ["fetch-kit", "linux-x64"],
      { LINGER_BUNDLED_LOCALMODELS_KIT_DIR: fixture.kitDir },
      fixture.script,
    );
    expect(fetched.status).toBe(0);
    expect(fetched.stdout).toContain(
      "localmodels Python runtime for linux-x64 is cached",
    );

    const compiled = run(
      ["compile", "linux-x64"],
      {
        DESKTOP_VERSION: "1.2.3",
        RELEASE_OUT: fixture.out,
        RECORD_FILE: fixture.record,
        LINGER_BUNDLED_LOCALMODELS_KIT_DIR: fixture.kitDir,
      },
      fixture.script,
    );
    expect(compiled.status).toBe(0);
    const stagedRt = join(
      fixture.root,
      "apps/desktop/dist/installer/bundled-localmodels-runtime.tgz",
    );
    expect(existsSync(stagedRt)).toBe(true);
    expect(readFileSync(stagedRt)).toEqual(rtBytes);
  });
});

describe("desktop-release.sh gitlab-upload", () => {
  it("needs GitLab CI", () => {
    const result = run(["gitlab-upload", ".", "1.0.0"]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("CI_API_V4_URL is not set");
  });

  it.each(["target", "gitlab-release"])(
    "has no %s command: releases publish only on GitHub",
    (command) => {
      expect(run([command]).status).toBe(2);
    },
  );
});

describe("desktop-release.sh github-release", () => {
  const version = "1.0.0-rc.1";
  const tag = `desktop-v${version}`;

  // A gh that records its arguments and has no release yet.
  function release(env: Record<string, string>) {
    const dir = folder();
    const bin = folder();
    const log = join(dir, "gh.log");
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh\necho "$*" >>"${log}"\n[ "$2" != view ]\n`,
    );
    chmodSync(join(bin, "gh"), 0o755);
    writeFileSync(join(dir, "SHA256SUMS.txt"), "");
    const result = run(["github-release", dir, tag, version], {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      ...env,
    });
    let calls = "";
    try {
      calls = readFileSync(log, "utf8");
    } catch {
      // gh was not run
    }
    return { ...result, calls };
  }

  it("publishes to simplexai-labs/linger by default", () => {
    const result = release({
      GITHUB_REPOSITORY: "simplexai-labs/linger",
      GITHUB_SHA: "abc123",
      GH_TOKEN: "token",
    });

    expect(result.status).toBe(0);
    expect(result.calls).toContain(`release create ${tag} `);
    expect(result.calls).toContain("--repo simplexai-labs/linger");
    expect(result.calls).toContain("--target abc123");
    expect(result.calls).toContain("--prerelease");
    expect(result.calls).not.toContain("--latest");
  });

  it("leaves another repository's commit out of a cross-repository release", () => {
    const result = release({
      GITHUB_REPOSITORY: "example/linger-copy",
      GITHUB_SHA: "abc123",
      GH_TOKEN: "token",
    });

    expect(result.status).toBe(0);
    expect(result.calls).toContain("--repo simplexai-labs/linger");
    expect(result.calls).not.toContain("abc123");
  });

  it("creates a stable release as a draft without marking it latest", () => {
    const dir = folder();
    const bin = folder();
    const log = join(dir, "gh.log");
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh\necho "$*" >>"${log}"\n[ "$2" != view ]\n`,
    );
    chmodSync(join(bin, "gh"), 0o755);
    writeFileSync(join(dir, "SHA256SUMS.txt"), "");

    const result = run(["github-release", dir, "desktop-v1.0.0", "1.0.0"], {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      GITHUB_REPOSITORY: "simplexai-labs/linger",
      GH_TOKEN: "token",
    });

    expect(result.status).toBe(0);
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain("--title Linger Desktop 1.0.0 (Beta)");
    expect(calls).toContain("--draft");
    expect(calls).not.toContain("--latest");
    expect(calls).not.toContain("--prerelease");
    expect(result.stdout).toContain(
      "publish desktop-v1.0.0 --staged-checksums",
    );
  });

  it.each([
    "same",
    "changed",
    "missing digest",
    "missing asset",
    "extra asset",
  ])("handles a stable release retry with %s", (scenario) => {
    const dir = folder();
    const bin = folder();
    const log = join(bin, "gh.log");
    const version = "1.0.0";
    const tag = `desktop-v${version}`;
    const packageName = `Linger-${version}-macos-arm64.dmg`;
    const digest = (content: string) =>
      `sha256:${createHash("sha256").update(content).digest("hex")}`;
    writeFileSync(join(dir, packageName), "candidate package");
    const checksums = `${digest("candidate package").slice(7)}  ${packageName}\n`;
    writeFileSync(join(dir, "SHA256SUMS.txt"), checksums);
    const assets: Array<{ name: string; digest?: string }> = [
      {
        name: packageName,
        digest: digest(
          scenario === "changed" ? "published package" : "candidate package",
        ),
      },
      { name: "SHA256SUMS.txt", digest: digest(checksums) },
    ];
    if (scenario === "missing digest") delete assets[0]!.digest;
    if (scenario === "missing asset") assets.pop();
    if (scenario === "extra asset")
      assets.push({ name: "unrelated.txt", digest: digest("") });
    writeFileSync(join(bin, "release.json"), JSON.stringify({ assets }));
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh
echo "$*" >>"${log}"
if [ "$1 $2" = "release view" ]; then
  cat "${join(bin, "release.json")}"
fi
`,
    );
    chmodSync(join(bin, "gh"), 0o755);

    const result = run(["github-release", dir, tag, version], {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      GH_TOKEN: "token",
    });

    expect(result.status).toBe(scenario === "same" ? 0 : 1);
    if (scenario === "same") expect(result.stdout).toContain("already matches");
    else expect(result.stderr).toContain("new version");
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
      expect.stringMatching(/^release view /),
    ]);
  });

  it("needs LINGER_RELEASE_TOKEN to publish from another repository", () => {
    const result = release({ GITHUB_REPOSITORY: "example/linger-copy" });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("LINGER_RELEASE_TOKEN");
    expect(result.calls).toBe("");
  });

  it("refuses a RELEASE_REPO that is not owner/name", () => {
    const result = release({
      RELEASE_REPO: "https://github.com/simplexai-labs/linger",
      GH_TOKEN: "token",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("owner/name");
  });
});

describe("desktop-release.sh publish", () => {
  const officialMetadata = [
    "manifest.json",
    "manifest.json.sig",
    "app-manifest.json",
    "app-manifest.json.sig",
    "manifest-summary.json",
  ];

  function stageRelease(version: string, manifests = officialMetadata) {
    const staged = folder();
    for (const name of [
      `Linger-${version}-macos-arm64.dmg`,
      `Linger-${version}-linux-x64.tar.gz`,
      `Linger-${version}-windows-x64-setup.exe`,
      "changelog.json",
      ...manifests,
    ]) {
      writeFileSync(join(staged, name), name);
    }
    if (manifests.includes("manifest.json")) {
      const file = `Linger-${version}-macos-arm64.app.tar.gz`;
      writeFileSync(join(staged, file), "macOS update");
      const digest = createHash("sha256").update("macOS update").digest("hex");
      const packages = { "darwin-arm64": { file, sha256: digest, size: 12 } };
      writeFileSync(
        join(staged, "manifest.json"),
        JSON.stringify({ schema: 2, version, packages }),
      );
      writeFileSync(
        join(staged, "app-manifest.json"),
        JSON.stringify({
          schema: 3,
          appVersion: version,
          shell: { packages },
          bundles: {},
        }),
      );
    }
    recordChecksums(staged, version);
    return staged;
  }

  function recordChecksums(staged: string, version: string) {
    const result = run(["checksums", staged, version], {
      GITHUB_REPOSITORY: "simplexai-labs/linger",
      GITHUB_SHA: "a".repeat(40),
    });
    expect(result.status, result.stderr).toBe(0);
  }

  function setupPublish(staged: string, rcTags: string[] = []) {
    const dir = folder();
    const bin = folder();
    const log = join(dir, "gh.log");
    const assetsFile = join(dir, "assets.json");
    const rcFile = join(dir, "rc-tags.txt");
    const notes = join(dir, "notes.md");
    const checksums = join(dir, "CI-SHA256SUMS.txt");
    const uploadFixture = join(bin, "upload-fixture.mjs");
    copyFileSync(join(staged, "SHA256SUMS.txt"), checksums);
    const releaseEnv = {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      GH_TOKEN: "fixture-token",
    };
    writeFileSync(rcFile, rcTags.length ? `${rcTags.join("\n")}\n` : "");
    writeFileSync(notes, "Linger Desktop 1.0.0\n\n## Highlights\n\n- Works.\n");
    writeFileSync(
      uploadFixture,
      `
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
const [verb, ...args] = process.argv.slice(2);
const files = args.slice(0, args.indexOf("--repo"));
const release = verb === "create"
  ? { assets: [], isDraft: args.includes("--draft"), body: args[args.indexOf("--notes") + 1] }
  : JSON.parse(readFileSync(${JSON.stringify(assetsFile)}, "utf8"));
if (!release.isDraft || args.includes("--clobber")) process.exit(1);
const limit = Number(process.env.GH_FIXTURE_UPLOAD_LIMIT ?? files.length);
for (const file of files.slice(0, limit)) {
  const name = path.basename(file);
  if (release.assets.some((asset) => asset.name === name)) process.exit(1);
  release.assets.push({
    name,
    digest: "sha256:" + createHash("sha256").update(readFileSync(file)).digest("hex"),
  });
}
writeFileSync(${JSON.stringify(assetsFile)}, JSON.stringify(release));
if (limit < files.length) process.exit(1);
`,
    );
    writeFileSync(
      join(bin, "gh"),
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" | tr '\\n' ' ' | sed 's/ $//' >>"${log}"`,
        `printf '\\n' >>"${log}"`,
        'if [ "$1" = api ] && [ "$2" = repos/simplexai-labs/linger/releases/latest ] && [ "$4" = .tag_name ]; then',
        '  [ -n "${GH_FIXTURE_LATEST_TAG:-}" ] || exit 1',
        '  printf "%s\\n" "$GH_FIXTURE_LATEST_TAG"',
        "  exit 0",
        "fi",
        'if [ "$2" = view ] && [ "$3" != channel-stable ]; then',
        `  cat "${assetsFile}"`,
        "  exit $?",
        "fi",
        'if { [ "$2" = create ] || [ "$2" = upload ]; } && [ "$3" != channel-stable ]; then',
        "  verb=$2",
        "  shift 3",
        `  exec node "${uploadFixture}" "$verb" "$@"`,
        "fi",
        'if [ "$2" = download ]; then',
        '  dest=""',
        '  while [ "$#" -gt 0 ]; do',
        '    if [ "$1" = -D ]; then dest="$2"; shift 2; continue; fi',
        '    if [ "$1" = -p ]; then files="${files:-} $2"; shift 2; continue; fi',
        "    shift",
        "  done",
        '  mkdir -p "$dest"',
        `  for file in $files; do cp "${staged}/$file" "$dest" || exit 1; done`,
        "  exit 0",
        "fi",
        'if [ "$2" = list ]; then',
        `  cat "${rcFile}"`,
        "  exit 0",
        "fi",
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "gh"), 0o755);

    function uploaded(
      names = readdirSync(staged),
      digestOverrides: Record<string, string | null> = {},
      isDraft = true,
    ) {
      writeFileSync(
        assetsFile,
        JSON.stringify({
          isDraft,
          assets: names.map((name) => ({
            name,
            digest: Object.hasOwn(digestOverrides, name)
              ? digestOverrides[name]
              : `sha256:${createHash("sha256")
                  .update(readFileSync(join(staged, name)))
                  .digest("hex")}`,
          })),
        }),
      );
    }

    uploaded();
    function publish(
      tag: string,
      args: string[] = [],
      env: Record<string, string> = {},
    ) {
      return run(["publish", tag, "--staged-checksums", checksums, ...args], {
        ...releaseEnv,
        ...env,
      });
    }
    return { releaseEnv, log, notes, uploaded, assetsFile, publish };
  }

  it("publishes a complete stable draft and removes matching RC prereleases", () => {
    const { log, notes, publish } = setupPublish(stageRelease("1.0.0"), [
      "desktop-v1.0.0-rc.0",
      "desktop-v1.0.0-rc.1",
    ]);

    const result = publish("desktop-v1.0.0", ["--notes-file", notes]);

    expect(result.status, result.stderr).toBe(0);
    const calls = readFileSync(log, "utf8").trim().split("\n");
    expect(calls[0]).toBe(
      "release view desktop-v1.0.0 --repo simplexai-labs/linger --json assets,isDraft",
    );
    expect(calls[1]).toMatch(
      /^release download .* -p build-identity.json -p manifest.json -p app-manifest.json -D /,
    );
    expect(calls[2]).toBe(
      `release edit desktop-v1.0.0 --repo simplexai-labs/linger --notes-file ${notes} --draft=false --latest`,
    );
    expect(calls).toContain(
      "release delete desktop-v1.0.0-rc.0 --repo simplexai-labs/linger --cleanup-tag --yes",
    );
    expect(calls).toContain(
      "release delete desktop-v1.0.0-rc.1 --repo simplexai-labs/linger --cleanup-tag --yes",
    );
  });

  it.each([
    "Linger-1.0.0-windows-x64-setup.exe",
    "build-identity.json",
    ...officialMetadata,
  ])("refuses a partial official upload missing %s", (missing) => {
    const staged = stageRelease("1.0.0");
    const { log, notes, uploaded, publish } = setupPublish(staged);
    uploaded(readdirSync(staged).filter((name) => name !== missing));

    const result = publish("desktop-v1.0.0", ["--notes-file", notes]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(missing);
    expect(readFileSync(log, "utf8")).not.toContain("release edit");
  });

  it.each([
    "missing incremental bundle",
    "asset digest mismatch",
    "missing asset digest",
    "checksums digest mismatch",
    "identity file changed",
  ])("rejects a draft with %s", (scenario) => {
    const version = "1.0.0";
    const staged = stageRelease(version);
    const bundle = "backend-linux-x64-a.tar.zst";
    writeFileSync(join(staged, bundle), "bundle");
    recordChecksums(staged, version);
    const { log, notes, uploaded, publish } = setupPublish(staged);
    const wrongDigest = `sha256:${"b".repeat(64)}`;
    if (scenario === "missing incremental bundle") {
      uploaded(readdirSync(staged).filter((name) => name !== bundle));
    }
    if (scenario === "asset digest mismatch")
      uploaded(undefined, { [bundle]: wrongDigest });
    if (scenario === "missing asset digest")
      uploaded(undefined, { [bundle]: null });
    if (scenario === "checksums digest mismatch")
      uploaded(undefined, { "SHA256SUMS.txt": wrongDigest });
    if (scenario === "identity file changed")
      writeFileSync(join(staged, "build-identity.json"), "{}");

    const result = publish("desktop-v1.0.0", ["--notes-file", notes]);

    expect(result.status).toBe(1);
    expect(readFileSync(log, "utf8")).not.toContain("release edit");
  });

  it("allows a complete unsigned fork release", () => {
    const { log, notes, publish } = setupPublish(stageRelease("1.0.0", []));
    const result = publish("desktop-v1.0.0", ["--notes-file", notes], {
      RELEASE_REPO: "example/linger",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(log, "utf8")).toContain("release edit");
  });

  it.each(["replaced DMG", "removed update archives"])(
    "refuses a draft whose inventory was regenerated after %s",
    (scenario) => {
      const version = "1.0.0";
      const staged = stageRelease(version);
      const bundle = "backend-linux-x64-fixture.tar.zst";
      const archive = `Linger-${version}-macos-arm64.app.tar.gz`;
      writeFileSync(join(staged, bundle), "backend package");
      const appManifest = join(staged, "app-manifest.json");
      const app = JSON.parse(readFileSync(appManifest, "utf8"));
      app.bundles.backend = {
        targets: {
          "linux-x64": {
            url: `https://github.com/simplexai-labs/linger/releases/download/desktop-v${version}/${bundle}`,
            sha256: createHash("sha256")
              .update("backend package")
              .digest("hex"),
          },
        },
      };
      const key = generateKeyPairSync("ed25519").privateKey;
      const body = JSON.stringify(app);
      writeFileSync(appManifest, body);
      writeFileSync(
        join(staged, "app-manifest.json.sig"),
        sign(null, Buffer.from(body), key).toString("base64"),
      );
      recordChecksums(staged, version);
      const { log, notes, uploaded, publish } = setupPublish(staged);
      if (scenario === "replaced DMG")
        writeFileSync(
          join(staged, `Linger-${version}-macos-arm64.dmg`),
          "different DMG",
        );
      else {
        rmSync(join(staged, bundle));
        rmSync(join(staged, archive));
      }
      recordChecksums(staged, version);
      uploaded();

      const result = publish(`desktop-v${version}`, ["--notes-file", notes]);
      expect(result.stderr).toContain("SHA-256");

      expect(result.status, result.stdout).toBe(1);
      expect(readFileSync(log, "utf8")).not.toContain("release edit");
    },
  );

  it("retries a draft upload using the same assembled artifacts", () => {
    const version = "1.0.0";
    const tag = `desktop-v${version}`;
    const staged = stageRelease(version);
    const snapshot = folder();
    const plan = join(folder(), "plan.json");
    const key = join(folder(), "fixture-key.pem");
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(key, privateKey.export({ type: "pkcs8", format: "pem" }), {
      mode: 0o600,
    });
    writeFileSync(
      plan,
      JSON.stringify({
        nativeDepsHash: "a".repeat(64),
        bundles: Object.fromEntries(
          ["web", "backend", "node-native-deps"].map((name) => [
            name,
            { action: "REUSED", inherited: { originAppVersion: "0.9.9" } },
          ]),
        ),
      }),
    );
    function assemble(dir: string) {
      execFileSync(process.execPath, [
        "apps/desktop/scripts/build-app-bundles.mjs",
        "--mode",
        "assemble-manifest",
        "--version",
        version,
        "--plan",
        plan,
        "--base-url",
        "https://example.test/release",
        "--out",
        dir,
        "--sign-key",
        key,
        "--skip-pubkey-check",
      ]);
      recordChecksums(dir, version);
    }
    assemble(staged);
    for (const file of readdirSync(staged)) {
      copyFileSync(join(staged, file), join(snapshot, file));
    }
    const { releaseEnv, log, notes, uploaded, assetsFile, publish } =
      setupPublish(staged);
    rmSync(assetsFile);
    const first = run(["github-release", staged, tag, version], releaseEnv);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain("created draft");
    uploaded();

    const retry = run(["github-release", snapshot, tag, version], releaseEnv);
    expect(retry.status, retry.stderr).toBe(0);
    expect(retry.stdout).toContain("already matches");
    const independentBuild = stageRelease(version);
    assemble(independentBuild);
    expect(
      readFileSync(join(independentBuild, "app-manifest.json"), "utf8"),
    ).not.toBe(readFileSync(join(snapshot, "app-manifest.json"), "utf8"));
    const different = run(
      ["github-release", independentBuild, tag, version],
      releaseEnv,
    );
    expect(different.status).toBe(1);
    expect(different.stderr).toContain("new version");
    const promoted = publish(tag, ["--notes-file", notes]);
    expect(promoted.status, promoted.stderr).toBe(0);
    const calls = readFileSync(log, "utf8").trim().split("\n");
    expect(
      calls.filter((line) => line.startsWith("release create ")),
    ).toHaveLength(1);
    expect(
      calls.filter((line) => line.startsWith("release edit ")),
    ).toHaveLength(1);
    expect(calls.some((line) => line.startsWith("release upload "))).toBe(
      false,
    );
  });

  it("fills a matching interrupted draft before promoting it", () => {
    const version = "1.0.0";
    const tag = `desktop-v${version}`;
    const staged = stageRelease(version);
    const { releaseEnv, assetsFile, log, notes, publish } =
      setupPublish(staged);
    rmSync(assetsFile);
    const interrupted = run(["github-release", staged, tag, version], {
      ...releaseEnv,
      GH_FIXTURE_UPLOAD_LIMIT: "3",
    });
    expect(interrupted.status).toBe(1);
    const partial = JSON.parse(readFileSync(assetsFile, "utf8"));
    expect(partial.assets).toHaveLength(3);
    expect(publish(tag, ["--notes-file", notes]).status).toBe(1);

    const withDifferentAsset = {
      ...partial,
      assets: partial.assets.map(
        (asset: { name: string; digest: string }, index: number) =>
          index === 0
            ? { ...asset, digest: `sha256:${"b".repeat(64)}` }
            : asset,
      ),
    };
    for (const invalid of [
      withDifferentAsset,
      { ...partial, body: "" },
      { ...partial, isDraft: false },
    ]) {
      writeFileSync(assetsFile, JSON.stringify(invalid));
      expect(
        run(["github-release", staged, tag, version], releaseEnv).status,
      ).toBe(1);
    }
    expect(readFileSync(log, "utf8")).not.toContain("release upload");

    writeFileSync(assetsFile, JSON.stringify(partial));
    const result = run(["github-release", staged, tag, version], releaseEnv);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("completed the interrupted upload");
    const complete = JSON.parse(readFileSync(assetsFile, "utf8"));
    expect(complete.assets).toHaveLength(readdirSync(staged).length);
    const upload = readFileSync(log, "utf8")
      .split("\n")
      .find((line) => line.startsWith("release upload "));
    expect(upload).toBeDefined();
    expect(upload).not.toContain("--clobber");
    for (const asset of partial.assets)
      expect(upload).not.toContain(`/${asset.name} `);
    const promoted = publish(tag, ["--notes-file", notes]);
    expect(promoted.status, promoted.stderr).toBe(0);
  });

  it("requires original staging checksums and leaves an already public release untouched", () => {
    const { releaseEnv, log, notes, uploaded, publish } = setupPublish(
      stageRelease("1.0.0"),
    );
    const tag = "desktop-v1.0.0";
    const unanchored = run(["publish", tag, "--notes-file", notes], releaseEnv);
    expect(unanchored.status).toBe(1);
    expect(unanchored.stderr).toContain("original CI staging run");
    expect(existsSync(log)).toBe(false);

    uploaded(undefined, {}, false);
    const result = publish(tag, ["--notes-file", notes]);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(log, "utf8")).not.toMatch(
      /release (edit|upload|create)/,
    );
  });

  it("checks current manifest references and preserves inherited bundle URLs", () => {
    const version = "1.0.0";
    const staged = stageRelease(version);
    const appManifest = join(staged, "app-manifest.json");
    const app = JSON.parse(readFileSync(appManifest, "utf8"));
    const name = "backend-linux-x64-fixture.tar.zst";
    const url = "https://github.com/simplexai-labs/linger/releases/download";
    const artifact = {
      url: `${url}/desktop-v0.9.9/${name}`,
      sha256: "b".repeat(64),
    };
    app.bundles.backend = { targets: { "linux-x64": artifact } };
    writeFileSync(appManifest, JSON.stringify(app));
    recordChecksums(staged, version);
    const inherited = setupPublish(staged);
    const result = inherited.publish(`desktop-v${version}`, [
      "--notes-file",
      inherited.notes,
    ]);
    expect(result.status, result.stderr).toBe(0);

    artifact.url = `${url}/desktop-v${version}/${name}`;
    writeFileSync(appManifest, JSON.stringify(app));
    recordChecksums(staged, version);
    const current = setupPublish(staged);
    const missing = current.publish(`desktop-v${version}`, [
      "--notes-file",
      current.notes,
    ]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain(
      `Manifest reference is missing or its SHA-256 differs for ${name}`,
    );
    expect(readFileSync(current.log, "utf8")).not.toContain("release edit");
  });

  it("refuses prerelease tags and empty notes files", () => {
    const { releaseEnv, notes } = setupPublish(stageRelease("1.0.0"));
    const emptyNotes = join(folder(), "empty.md");
    writeFileSync(emptyNotes, "   \n");

    const pre = run(
      ["publish", "desktop-v1.0.0-rc.1", "--notes-file", notes],
      releaseEnv,
    );
    expect(pre.status).toBe(1);
    expect(pre.stderr).toContain("not prereleases");

    const empty = run(
      ["publish", "desktop-v1.0.0", "--notes-file", emptyNotes],
      releaseEnv,
    );
    expect(empty.status).toBe(1);
    expect(empty.stderr).toContain("empty");
  });

  it("auto-renders release notes from docs/changelog/releases.json when --notes-file is omitted", () => {
    const changelog = JSON.parse(
      readFileSync(join(process.cwd(), "docs/changelog/releases.json"), "utf8"),
    ) as { releases: Array<{ version: string }> };
    const latestStableVersion = changelog.releases.find(
      (entry) => !entry.version.includes("-"),
    )!.version;
    const { log, publish } = setupPublish(stageRelease(latestStableVersion));
    const result = publish(`desktop-v${latestStableVersion}`);

    expect(result.status).toBe(0);
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain(
      `release edit desktop-v${latestStableVersion} --repo simplexai-labs/linger --notes-file `,
    );
    expect(calls).toContain(" --draft=false --latest");

    const missing = publish("desktop-v9.9.9");
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("version 9.9.9 is missing");
  });

  it("refuses --sync-channel-stable on an unsigned fork release", () => {
    const { log, notes, publish } = setupPublish(stageRelease("1.0.0", []));

    const result = publish(
      "desktop-v1.0.0",
      ["--notes-file", notes, "--sync-channel-stable"],
      { RELEASE_REPO: "example/linger" },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("app-manifest.json.sig");
    expect(readFileSync(log, "utf8")).not.toContain("release edit");
  });

  it("syncs legacy channel-stable pointer AFTER publishing desktop-v* as latest when --sync-channel-stable is passed", () => {
    const { log, notes, publish } = setupPublish(stageRelease("1.0.0"));

    const result = publish("desktop-v1.0.0", [
      "--notes-file",
      notes,
      "--sync-channel-stable",
    ]);

    expect(result.status).toBe(0);
    const calls = readFileSync(log, "utf8").trim().split("\n");
    const publishIdx = calls.findIndex(
      (c) =>
        c.includes("release edit desktop-v1.0.0") &&
        c.includes("--draft=false --latest"),
    );
    const downloadIdx = calls.findIndex(
      (c) =>
        c.includes("release download desktop-v1.0.0") &&
        c.includes("-p app-manifest.json.sig"),
    );
    const uploadIdx = calls.findIndex((c) =>
      c.includes("release upload channel-stable"),
    );
    const editChannelIdx = calls.findIndex(
      (c) =>
        c.includes("release edit channel-stable") && c.includes("--prerelease"),
    );
    expect(publishIdx).toBeGreaterThanOrEqual(0);
    expect(downloadIdx).toBeGreaterThan(publishIdx);
    expect(uploadIdx).toBeGreaterThan(downloadIdx);
    expect(editChannelIdx).toBeGreaterThan(uploadIdx);
  });

  it("retries legacy pointer sync for an already public release when it is latest", () => {
    const { log, notes, uploaded, publish } = setupPublish(
      stageRelease("1.0.0"),
    );
    const tag = "desktop-v1.0.0";
    uploaded(undefined, {}, false);
    const result = publish(
      tag,
      ["--notes-file", notes, "--sync-channel-stable"],
      { GH_FIXTURE_LATEST_TAG: tag },
    );
    expect(result.status, result.stderr).toBe(0);
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain(
      "api repos/simplexai-labs/linger/releases/latest --jq .tag_name",
    );
    expect(calls).toContain("release upload channel-stable");
    expect(calls).not.toContain(`release edit ${tag}`);
  });

  it.each(["desktop-v1.0.1", ""])(
    "refuses to sync an already public release when latest is %j",
    (latest) => {
      const { log, notes, uploaded, publish } = setupPublish(
        stageRelease("1.0.0"),
      );
      uploaded(undefined, {}, false);
      const result = publish(
        "desktop-v1.0.0",
        ["--notes-file", notes, "--sync-channel-stable"],
        { GH_FIXTURE_LATEST_TAG: latest },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        latest
          ? "latest stable release is desktop-v1.0.1"
          : "could not verify the latest stable release",
      );
      expect(readFileSync(log, "utf8")).not.toMatch(
        /release (create|edit|upload)/,
      );
    },
  );
});

describe("desktop-release.sh package Docker images", () => {
  const version = "1.2.3";
  const dockerfile = "FROM ubuntu:24.04\n";
  const dockerfileSha = createHash("sha256").update(dockerfile).digest("hex");
  const imageId = `sha256:${"a".repeat(64)}`;
  const revision = "b".repeat(40);
  const provenance = {
    id: imageId,
    repoDigests: [],
    libdmgHfsplusCommit: revision,
  };

  function setupPackage(dockerScript: string) {
    const root = folder();
    const bin = folder();
    const out = folder();
    const log = join(root, "docker.log");
    mkdirSync(join(root, "scripts/ci"), { recursive: true });
    mkdirSync(join(root, "apps/desktop/dist/installer"), { recursive: true });
    mkdirSync(join(root, "apps/desktop/packaging/mac"), { recursive: true });
    copyFileSync(script, join(root, "scripts/ci/desktop-release.sh"));
    writeFileSync(
      join(root, "apps/desktop/package.json"),
      `${JSON.stringify({ name: "@linger/desktop", version: "0.0.0" }, null, 2)}\n`,
    );
    writeFileSync(
      join(root, "apps/desktop/packaging/mac/Dockerfile"),
      dockerfile,
    );
    writeFileSync(
      join(bin, "docker"),
      [
        "#!/bin/sh",
        `echo "$*" >>"${log}"`,
        'if [ "$1" = image ] && [ "$2" = inspect ]; then',
        `  case "$4" in *'"id"'*) echo '${JSON.stringify(provenance)}'; exit 0;; esac`,
        "fi",
        dockerScript,
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "docker"), 0o755);
    writeFileSync(
      join(bin, "python3"),
      [
        "#!/bin/sh",
        `echo "python3 $*" >>"${log}"`,
        'out=""',
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = --out ]; then out="$2"; shift 2; continue; fi',
        "  shift",
        "done",
        'mkdir -p "$out"',
        `: >"$out/Linger-${version}-arm64.dmg"`,
        `: >"$out/Linger-${version}-arm64.app.tar.gz"`,
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "python3"), 0o755);
    return {
      script: join(root, "scripts/ci/desktop-release.sh"),
      bin,
      out,
      log,
    };
  }

  it("reuses a locally cached packaging image when its Dockerfile sha matches", () => {
    const fixture = setupPackage(
      `if [ "$1" = image ] && [ "$2" = inspect ]; then echo "${dockerfileSha}"; exit 0; fi\nexit 1`,
    );

    const result = run(
      ["package", "darwin-arm64"],
      {
        PATH: `${fixture.bin}${delimiter}${process.env.PATH ?? ""}`,
        DESKTOP_VERSION: version,
        RELEASE_OUT: fixture.out,
        DESKTOP_PACKAGING_IMAGE_PREFIX: "ghcr.io/simplexai-labs/linger/desktop",
      },
      fixture.script,
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("reusing cached Docker image dmgtool");
    const calls = readFileSync(fixture.log, "utf8");
    expect(calls).not.toContain("pull ");
    expect(calls).not.toContain("build ");
    expect(calls).toContain(`--dmgtool-image ${imageId}`);
    expect(
      JSON.parse(
        readFileSync(
          join(
            fixture.out,
            "assets",
            `Linger-${version}-macos-packaging-image.json`,
          ),
          "utf8",
        ),
      ),
    ).toEqual(provenance);
  });

  it("pulls and tags the prebuilt GHCR image before building locally", () => {
    const fixture = setupPackage(
      [
        'if [ "$1" = image ] && [ "$2" = inspect ]; then exit 1; fi',
        'if [ "$1" = pull ] || [ "$1" = tag ]; then exit 0; fi',
        "exit 1",
      ].join("\n"),
    );
    const remote = `ghcr.io/simplexai-labs/linger/desktop-dmgtool:${dockerfileSha}`;

    const result = run(
      ["package", "darwin-arm64"],
      {
        PATH: `${fixture.bin}${delimiter}${process.env.PATH ?? ""}`,
        DESKTOP_VERSION: version,
        RELEASE_OUT: fixture.out,
        DESKTOP_PACKAGING_IMAGE_PREFIX:
          "ghcr.io/simplexai-labs/linger/desktop/",
      },
      fixture.script,
    );

    expect(result.status).toBe(0);
    const calls = readFileSync(fixture.log, "utf8");
    expect(calls).toContain(`pull ${remote}`);
    expect(calls).toContain(`tag ${remote} dmgtool`);
    expect(calls).not.toContain("build ");
  });

  it("falls back to a visible docker build when pulling the prebuilt image fails", () => {
    const fixture = setupPackage(
      [
        'if [ "$1" = image ] && [ "$2" = inspect ]; then exit 1; fi',
        'if [ "$1" = pull ]; then exit 1; fi',
        'if [ "$1" = build ]; then exit 0; fi',
        "exit 1",
      ].join("\n"),
    );

    const result = run(
      ["package", "darwin-arm64"],
      {
        PATH: `${fixture.bin}${delimiter}${process.env.PATH ?? ""}`,
        DESKTOP_VERSION: version,
        RELEASE_OUT: fixture.out,
        DESKTOP_PACKAGING_IMAGE_PREFIX: "ghcr.io/simplexai-labs/linger/desktop",
      },
      fixture.script,
    );

    expect(result.status).toBe(0);
    expect(result.stderr).toContain("building dmgtool locally");
    const calls = readFileSync(fixture.log, "utf8");
    expect(calls).toContain(
      `build --label linger.dockerfile.sha256=${dockerfileSha} -t dmgtool`,
    );
    expect(calls).not.toContain("build -q");
  });
});
