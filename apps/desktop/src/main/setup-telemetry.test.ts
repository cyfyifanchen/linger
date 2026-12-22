import { writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  hostedHttpsUrl,
  hostedSetupTelemetryUrl,
} from "../../scripts/diagnostics-upload-url.mjs";

import { ConfigStore, configuredUpdateChannelEnv } from "./config.js";
import {
  HOSTED_SETUP_TELEMETRY_URL,
  SetupTelemetryController,
  classifyRamTier,
  inferPrereleaseChannel,
  normalizeOsType,
  normalizeOsVersion,
  resolveSetupTelemetryChannel,
  setupTelemetryUrl,
} from "./setup-telemetry.js";
import { tempDirectory } from "./test-support.js";

const servers: http.Server[] = [];
afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("hosted setup telemetry URL from the build", () => {
  const hosted = "https://diagnostics.example.com/v1/setup-telemetry";

  it("is none without LINGER_SETUP_TELEMETRY_URL", () => {
    expect(hostedSetupTelemetryUrl(undefined)).toBeNull();
    expect(hostedSetupTelemetryUrl("")).toBeNull();
    expect(hostedSetupTelemetryUrl("   ")).toBeNull();
    expect(HOSTED_SETUP_TELEMETRY_URL).toBeUndefined();
  });

  it("keeps an https URL and trims surrounding whitespace", () => {
    expect(hostedSetupTelemetryUrl(` ${hosted}\n`)).toBe(hosted);
  });

  it("validates arbitrary env names through shared hostedHttpsUrl helper", () => {
    expect(hostedHttpsUrl(undefined, "CUSTOM_ENV")).toBeNull();
    expect(hostedHttpsUrl(` ${hosted} `, "CUSTOM_ENV")).toBe(hosted);
    expect(() =>
      hostedHttpsUrl("http://diagnostics.example.com/v1/setup", "CUSTOM_ENV"),
    ).toThrow(/^CUSTOM_ENV must be an https URL/);
  });

  it.each([
    "http://diagnostics.example.com/v1/setup-telemetry",
    "https://user:pass@diagnostics.example.com/v1/setup-telemetry",
    "not a url",
  ])("fails the build for %s without repeating the secret", (value) => {
    expect(() => hostedSetupTelemetryUrl(value)).toThrow(
      /^LINGER_SETUP_TELEMETRY_URL must be an https URL/,
    );
    try {
      hostedSetupTelemetryUrl(value);
    } catch (error) {
      expect((error as Error).message).not.toContain(value);
    }
  });

  it("falls back to hosted URL after config.json", () => {
    expect(setupTelemetryUrl({}, undefined)).toBeUndefined();
    expect(setupTelemetryUrl({}, hosted)).toBe(hosted);
    expect(
      setupTelemetryUrl(
        { setupTelemetryUrl: "https://self.example.com/v1/setup-telemetry" },
        hosted,
      ),
    ).toBe("https://self.example.com/v1/setup-telemetry");
  });

  it.each([
    [hosted, hosted],
    [undefined, undefined],
  ])(
    "bundles %s via esbuild define",
    async (value, expected) => {
      const outfile = path.join(tempDirectory(), "setup-telemetry.mjs");
      await build({
        entryPoints: [path.join(import.meta.dirname, "setup-telemetry.ts")],
        outfile,
        bundle: true,
        platform: "node",
        format: "esm",
        logLevel: "silent",
        define: {
          __HOSTED_SETUP_TELEMETRY_URL__: JSON.stringify(
            hostedSetupTelemetryUrl(value),
          ),
        },
      });
      const bundled = (await import(
        pathToFileURL(outfile).href
      )) as typeof import("./setup-telemetry.js");
      expect(bundled.HOSTED_SETUP_TELEMETRY_URL).toBe(expected);
      expect(bundled.setupTelemetryUrl({})).toBe(expected);
    },
    30_000,
  );
});

describe("setupTelemetry config.json fields", () => {
  it("keeps valid fields and drops invalid setupTelemetryUrl without resetting config", () => {
    const file = path.join(tempDirectory(), "config.json");
    writeFileSync(
      file,
      JSON.stringify({
        computerId: "computer-1",
        setupTelemetryUrl: "http://diagnostics.example.com/v1/setup-telemetry",
        setupTelemetryBaselineVersion: "0.2.6",
        setupTelemetryPrompted: false,
      }),
    );
    const config = new ConfigStore(file).get();
    expect(config.computerId).toBe("computer-1");
    expect(config.setupTelemetryUrl).toBeUndefined();
    expect(config.setupTelemetryBaselineVersion).toBe("0.2.6");
    expect(config.setupTelemetryPrompted).toBe(false);
  });
});

describe("hardware and OS normalization", () => {
  it("maps Node platforms to coarse os_type values", () => {
    expect(normalizeOsType("darwin")).toBe("macos");
    expect(normalizeOsType("win32")).toBe("windows");
    expect(normalizeOsType("linux")).toBe("linux");
  });

  it("extracts coarse OS versions without build hashes or kernel tags", () => {
    expect(normalizeOsVersion("darwin", "14.6.1", "23.6.0")).toBe("14.6");
    expect(normalizeOsVersion("darwin", "15.2", "24.2.0")).toBe("15.2");
    expect(normalizeOsVersion("win32", "10.0.22631", "10.0.22631")).toBe("11");
    expect(normalizeOsVersion("win32", "10.0.19045", "10.0.19045")).toBe("10");
    expect(normalizeOsVersion("win32", "11.0.26100", "11.0.26100")).toBe("11");
    expect(normalizeOsVersion("linux", "6.8.0-45-generic", "6.8.0")).toBe(
      "6.8",
    );
    expect(normalizeOsVersion("linux", undefined, "6.12.4-arch1-1")).toBe(
      "6.12",
    );
  });

  it("buckets physical memory bytes into 8G / 16G / 24G / 32G+", () => {
    const gib = (n: number) => Math.round(n * 1024 * 1024 * 1024);
    expect(classifyRamTier(gib(4))).toBe("8G");
    expect(classifyRamTier(gib(7.8))).toBe("8G");
    expect(classifyRamTier(gib(8))).toBe("8G");
    expect(classifyRamTier(gib(15.6))).toBe("16G");
    expect(classifyRamTier(gib(16))).toBe("16G");
    expect(classifyRamTier(gib(18))).toBe("16G");
    expect(classifyRamTier(gib(24))).toBe("24G");
    expect(classifyRamTier(gib(31.3))).toBe("32G+");
    expect(classifyRamTier(gib(32))).toBe("32G+");
    expect(classifyRamTier(gib(64))).toBe("32G+");
    expect(classifyRamTier(gib(128))).toBe("32G+");
  });

  it("maps prerelease versions and resolves effective channels without leaking non-stable builds as stable", () => {
    expect(inferPrereleaseChannel("0.2.7")).toBeUndefined();
    expect(inferPrereleaseChannel("0.2.8-beta.1")).toBe("beta");
    expect(inferPrereleaseChannel("0.2.8-rc.2")).toBe("beta");
    expect(inferPrereleaseChannel("0.2.8-canary.1")).toBe("canary");
    expect(inferPrereleaseChannel("0.1.14-v2test.1")).toBe("canary");

    expect(configuredUpdateChannelEnv({})).toBeUndefined();
    expect(
      configuredUpdateChannelEnv({ LINGER_UPDATE_CHANNEL: " canary " }),
    ).toBe("canary");
    expect(configuredUpdateChannelEnv({ LINGER_UPDATE_CHANNEL: "beta" })).toBe(
      "beta",
    );
    expect(
      configuredUpdateChannelEnv({ LINGER_UPDATE_CHANNEL: "stable" }),
    ).toBe("stable");
    expect(
      configuredUpdateChannelEnv({ LINGER_UPDATE_CHANNEL: "nightly" }),
    ).toBeUndefined();

    // Non-stable active release channel takes highest precedence.
    expect(
      resolveSetupTelemetryChannel({
        activeChannel: "canary",
        currentVersion: "0.2.8",
        envChannel: "stable",
        configChannel: "stable",
      }),
    ).toBe("canary");
    expect(
      resolveSetupTelemetryChannel({
        activeChannel: "beta",
        currentVersion: "0.2.8-canary.1",
        configChannel: "stable",
      }),
    ).toBe("beta");

    // Prerelease version tags override a stable/missing active release channel.
    expect(
      resolveSetupTelemetryChannel({
        activeChannel: "stable",
        currentVersion: "0.1.14-v2test.1",
        configChannel: "stable",
      }),
    ).toBe("canary");
    expect(
      resolveSetupTelemetryChannel({
        activeChannel: "stable",
        currentVersion: "0.2.8-rc.1",
        configChannel: "stable",
      }),
    ).toBe("beta");

    // Env override beats config.json, and defaults cleanly to stable.
    expect(
      resolveSetupTelemetryChannel({
        activeChannel: "stable",
        currentVersion: "0.2.8",
        envChannel: "canary",
        configChannel: "stable",
      }),
    ).toBe("canary");
    expect(
      resolveSetupTelemetryChannel({
        currentVersion: "0.2.8",
        configChannel: "beta",
      }),
    ).toBe("beta");
    expect(resolveSetupTelemetryChannel({ currentVersion: "0.2.8" })).toBe(
      "stable",
    );
  });
});

describe("SetupTelemetryController", () => {
  const HOSTED = "https://diagnostics.example.com/v1/setup-telemetry";

  it("records baseline on first install and never prompts", async () => {
    const file = path.join(tempDirectory(), "config.json");
    const config = new ConfigStore(file);
    const controller = new SetupTelemetryController({
      config,
      currentVersion: async () => "0.2.6",
      hostedUrl: HOSTED,
    });

    expect(await controller.getState()).toEqual({ eligible: false });
    expect(config.get().setupTelemetryBaselineVersion).toBe("0.2.6");
    expect(config.get().setupTelemetryPrompted).toBeUndefined();

    // Still ineligible on same version in subsequent launches.
    expect(await controller.getState()).toEqual({ eligible: false });
  });

  it("stays hidden when no receiver URL is configured", async () => {
    const file = path.join(tempDirectory(), "config.json");
    const config = new ConfigStore(file);
    config.update({ setupTelemetryBaselineVersion: "0.2.6" });
    const controller = new SetupTelemetryController({
      config,
      currentVersion: async () => "0.2.7",
      hostedUrl: undefined,
    });

    expect(await controller.getState()).toEqual({ eligible: false });
  });

  it("becomes eligible once after an update and permanently silences on dismiss with zero network calls", async () => {
    const file = path.join(tempDirectory(), "config.json");
    const config = new ConfigStore(file);
    config.update({ setupTelemetryBaselineVersion: "0.2.6" });
    const mockFetch = vi.fn<typeof fetch>();
    const controller = new SetupTelemetryController({
      config,
      currentVersion: async () => "0.2.7",
      hostedUrl: HOSTED,
      fetch: mockFetch,
    });

    expect(await controller.getState()).toEqual({ eligible: true });
    await controller.respond("dismiss");
    await controller.waitForPendingSend();

    expect(config.get().setupTelemetryPrompted).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(await controller.getState()).toEqual({ eligible: false });

    // Even after another future version update, it never prompts again.
    const nextLaunch = new SetupTelemetryController({
      config: new ConfigStore(file),
      currentVersion: async () => "0.2.8",
      hostedUrl: HOSTED,
      fetch: mockFetch,
    });
    expect(await nextLaunch.getState()).toEqual({ eligible: false });
  });

  it("persists prompted immediately on share and sends strictly six anonymous fields with X-Linger-Channel at most once", async () => {
    const received: {
      method?: string;
      url?: string;
      contentType?: string;
      channelHeader?: string | string[];
      body?: Record<string, unknown>;
    }[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push({
          method: req.method,
          url: req.url,
          contentType: req.headers["content-type"],
          channelHeader: req.headers["x-linger-channel"],
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
            string,
            unknown
          >,
        });
        res.writeHead(202).end();
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    const endpoint = `http://127.0.0.1:${port}/v1/setup-telemetry`;

    const file = path.join(tempDirectory(), "config.json");
    const config = new ConfigStore(file);
    config.update({
      setupTelemetryUrl: endpoint,
      setupTelemetryBaselineVersion: "0.2.6",
    });

    const controller = new SetupTelemetryController({
      config,
      currentVersion: async () => "0.2.7",
      currentChannel: async () => "stable",
      envChannel: () => undefined,
      hostedUrl: HOSTED,
      platform: "darwin",
      systemVersion: () => "14.6.1",
      osRelease: () => "23.6.0",
      totalMemoryBytes: () => 24 * 1024 * 1024 * 1024,
      randomUuid: () => "550e8400-e29b-41d4-a716-446655440000",
    });

    expect(await controller.getState()).toEqual({ eligible: true });
    await controller.respond("share");
    // Second call must be strictly ignored.
    await controller.respond("share");
    await controller.waitForPendingSend();

    expect(config.get().setupTelemetryPrompted).toBe(true);
    expect(await controller.getState()).toEqual({ eligible: false });
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      method: "POST",
      url: "/v1/setup-telemetry",
      contentType: "application/json",
      channelHeader: "stable",
      body: {
        deployment_id: "550e8400-e29b-41d4-a716-446655440000",
        os_type: "macos",
        os_version: "14.6",
        ram_tier: "24G",
        app_version: "0.2.7",
        channel: "stable",
      },
    });
    expect(Object.keys(received[0]!.body!).sort()).toEqual([
      "app_version",
      "channel",
      "deployment_id",
      "os_type",
      "os_version",
      "ram_tier",
    ]);
  });

  it("tags active canary releases in both payload and X-Linger-Channel even if config.json still says stable", async () => {
    const received: {
      channelHeader?: string | string[];
      body?: Record<string, unknown>;
    }[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push({
          channelHeader: req.headers["x-linger-channel"],
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
            string,
            unknown
          >,
        });
        res.writeHead(202).end();
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    const endpoint = `http://127.0.0.1:${port}/v1/setup-telemetry`;

    const file = path.join(tempDirectory(), "config.json");
    const config = new ConfigStore(file);
    config.update({
      setupTelemetryUrl: endpoint,
      setupTelemetryBaselineVersion: "0.2.7-canary.3",
      updateChannel: "stable",
    });
    const log = { info: vi.fn(), warn: vi.fn() };

    const controller = new SetupTelemetryController({
      config,
      currentVersion: async () => "0.2.8-canary.1",
      currentChannel: async () => "canary",
      envChannel: () => undefined,
      hostedUrl: HOSTED,
      platform: "linux",
      systemVersion: () => undefined,
      osRelease: () => "6.8.0-45-generic",
      totalMemoryBytes: () => 16 * 1024 * 1024 * 1024,
      randomUuid: () => "11111111-2222-4333-8444-555555555555",
      log,
    });

    await controller.respond("share");
    await controller.waitForPendingSend();

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      channelHeader: "canary",
      body: {
        deployment_id: "11111111-2222-4333-8444-555555555555",
        os_type: "linux",
        os_version: "6.8",
        ram_tier: "16G",
        app_version: "0.2.8-canary.1",
        channel: "canary",
      },
    });
    expect(log.info).toHaveBeenCalledWith("setup_telemetry.sent", {
      app_version: "0.2.8-canary.1",
      channel: "canary",
    });
  });

  it.each([
    {
      name: "signed V2 test packs via prerelease suffix",
      baseline: "0.2.7-v2test.0",
      current: "0.2.7-v2test.1",
      activeChannel: "stable" as const,
      envChannel: undefined,
      configChannel: "stable" as const,
      expectedChannel: "canary" as const,
    },
    {
      name: "beta/rc prerelease installers via prerelease suffix",
      baseline: "0.2.7",
      current: "0.2.8-rc.1",
      activeChannel: undefined,
      envChannel: undefined,
      configChannel: "stable" as const,
      expectedChannel: "beta" as const,
    },
    {
      name: "LINGER_UPDATE_CHANNEL override on stable version strings",
      baseline: "0.2.6",
      current: "0.2.7",
      activeChannel: "stable" as const,
      envChannel: "canary" as const,
      configChannel: "stable" as const,
      expectedChannel: "canary" as const,
    },
    {
      name: "config.json updateChannel fallback",
      baseline: "0.2.6",
      current: "0.2.7",
      activeChannel: undefined,
      envChannel: undefined,
      configChannel: "beta" as const,
      expectedChannel: "beta" as const,
    },
  ])(
    "resolves $expectedChannel for $name",
    async ({
      baseline,
      current,
      activeChannel,
      envChannel,
      configChannel,
      expectedChannel,
    }) => {
      const file = path.join(tempDirectory(), "config.json");
      const config = new ConfigStore(file);
      config.update({
        setupTelemetryBaselineVersion: baseline,
        updateChannel: configChannel,
      });
      const mockFetch = vi.fn<typeof fetch>(
        async () => new Response(null, { status: 204 }),
      );
      const controller = new SetupTelemetryController({
        config,
        currentVersion: async () => current,
        currentChannel: async () => activeChannel,
        envChannel: () => envChannel,
        hostedUrl: HOSTED,
        fetch: mockFetch,
        platform: "win32",
        systemVersion: () => "10.0.22631",
        osRelease: () => "10.0.22631",
        totalMemoryBytes: () => 32 * 1024 * 1024 * 1024,
        randomUuid: () => "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      });

      await controller.respond("share");
      await controller.waitForPendingSend();

      expect(mockFetch).toHaveBeenCalledOnce();
      const [, init] = mockFetch.mock.calls[0]!;
      expect(
        (init?.headers as Record<string, string>)["X-Linger-Channel"],
      ).toBe(expectedChannel);
      expect(JSON.parse(String(init?.body))).toEqual({
        deployment_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        os_type: "windows",
        os_version: "11",
        ram_tier: "32G+",
        app_version: current,
        channel: expectedChannel,
      });
    },
  );

  it("swallows network and HTTP errors silently without retrying or unsetting prompted", async () => {
    const file = path.join(tempDirectory(), "config.json");
    const config = new ConfigStore(file);
    config.update({ setupTelemetryBaselineVersion: "0.2.6" });
    const mockFetch = vi.fn<typeof fetch>(async () => {
      throw new Error("offline");
    });
    const log = { info: vi.fn(), warn: vi.fn() };
    const controller = new SetupTelemetryController({
      config,
      currentVersion: async () => "0.2.7",
      hostedUrl: HOSTED,
      fetch: mockFetch,
      log,
    });

    await expect(controller.respond("share")).resolves.toBeUndefined();
    await expect(controller.waitForPendingSend()).resolves.toBeUndefined();
    expect(config.get().setupTelemetryPrompted).toBe(true);
    expect(mockFetch).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith("setup_telemetry.send_failed", {
      error: "offline",
    });
  });

  it("does not prompt or send on downgrade to an older release or prerelease", async () => {
    const file = path.join(tempDirectory(), "config.json");
    const config = new ConfigStore(file);
    config.update({ setupTelemetryBaselineVersion: "0.2.8" });
    const mockFetch = vi.fn<typeof fetch>();
    const downgraded = new SetupTelemetryController({
      config,
      currentVersion: async () => "0.2.7",
      hostedUrl: HOSTED,
      fetch: mockFetch,
    });

    expect(await downgraded.getState()).toEqual({ eligible: false });
    expect(config.get().setupTelemetryPrompted).toBeUndefined();

    const prereleaseDowngrade = new SetupTelemetryController({
      config: new ConfigStore(file),
      currentVersion: async () => "0.2.8-canary.1",
      hostedUrl: HOSTED,
      fetch: mockFetch,
    });
    expect(await prereleaseDowngrade.getState()).toEqual({ eligible: false });

    await downgraded.respond("share");
    await downgraded.waitForPendingSend();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("becomes eligible on SemVer prerelease-to-next-prerelease and prerelease-to-stable upgrades", async () => {
    const file = path.join(tempDirectory(), "config.json");
    const config = new ConfigStore(file);
    config.update({ setupTelemetryBaselineVersion: "0.2.7-canary.2" });

    const nextCanary = new SetupTelemetryController({
      config,
      currentVersion: async () => "0.2.7-canary.3",
      hostedUrl: HOSTED,
    });
    expect(await nextCanary.getState()).toEqual({ eligible: true });

    const stableUpgrade = new SetupTelemetryController({
      config,
      currentVersion: async () => "0.2.7",
      hostedUrl: HOSTED,
    });
    expect(await stableUpgrade.getState()).toEqual({ eligible: true });
  });

  it("refuses to prompt or send when baselineVersion is malformed non-SemVer", async () => {
    const file = path.join(tempDirectory(), "config.json");
    const config = new ConfigStore(file);
    config.update({ setupTelemetryBaselineVersion: "v0.2.6" });
    const mockFetch = vi.fn<typeof fetch>();
    const controller = new SetupTelemetryController({
      config,
      currentVersion: async () => "0.2.7",
      hostedUrl: HOSTED,
      fetch: mockFetch,
    });

    expect(await controller.getState()).toEqual({ eligible: false });
    await controller.respond("share");
    await controller.waitForPendingSend();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("refuses to send when called before any version update", async () => {
    const file = path.join(tempDirectory(), "config.json");
    const config = new ConfigStore(file);
    config.update({ setupTelemetryBaselineVersion: "0.2.6" });
    const mockFetch = vi.fn<typeof fetch>();
    const controller = new SetupTelemetryController({
      config,
      currentVersion: async () => "0.2.6",
      hostedUrl: HOSTED,
      fetch: mockFetch,
    });

    await controller.respond("share");
    await controller.waitForPendingSend();
    expect(config.get().setupTelemetryPrompted).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
