import { sleep } from "@linger/service-kit";
import { afterEach, expect, it, vi } from "vitest";
import {
  configuredNpmRegistry,
  npmRegistryEnvironment,
  npmTarballUrl,
  probeNpmRegistries,
} from "./npm-registry.js";

afterEach(() => vi.unstubAllEnvs());

const slow = (bytes: number) =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(bytes));
      },
    }),
  );

const timed = (
  totalBytes: number,
  durationMs: number,
  chunks = 4,
  signal?: AbortSignal,
) =>
  new Response(
    new ReadableStream<Uint8Array>({
      async start(controller) {
        const chunkSize = Math.ceil(totalBytes / chunks);
        let sent = 0;
        const stepMs = durationMs / chunks;
        for (let i = 0; i < chunks && sent < totalBytes; i += 1) {
          try {
            await sleep(stepMs, signal);
          } catch {
            return;
          }
          const size = Math.min(chunkSize, totalBytes - sent);
          sent += size;
          try {
            controller.enqueue(new Uint8Array(size));
          } catch {
            return;
          }
        }
        try {
          controller.close();
        } catch {
          // Reader already cancelled when the round ended early.
        }
      },
    }),
  );

it("puts the registry that delivers more of the probe first", async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "performance"],
  });
  try {
    const requested: string[] = [];
    const probe = probeNpmRegistries(
      new AbortController().signal,
      async (url, init) => {
        requested.push((url as URL | string).toString());
        expect(init?.redirect).toBe("error");
        return (url as URL | string).toString().includes("npmmirror")
          ? slow(4096)
          : slow(16);
      },
      20,
    );
    await vi.advanceTimersByTimeAsync(20);
    const order = await probe;
    expect(order).toMatchObject([
      { registry: "https://registry.npmmirror.com/", bytes: 4096 },
      { registry: "https://registry.npmjs.org/", bytes: 16 },
    ]);
    expect(requested.sort()).toEqual([
      "https://cdn.npmmirror.com/packages/pnpm/11.7.0/pnpm-11.7.0.tgz",
      "https://registry.npmjs.org/pnpm/-/pnpm-11.7.0.tgz",
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it("prefers the faster registry when both finish the full tarball within the probe window", async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "performance"],
  });
  try {
    const probe = probeNpmRegistries(
      new AbortController().signal,
      async (url, init) =>
        (url as URL | string).toString().includes("npmmirror")
          ? timed(32 * 1024, 16, 4, init?.signal ?? undefined)
          : timed(32 * 1024, 140, 4, init?.signal ?? undefined),
      400,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const order = await probe;
    expect(order[0]?.registry).toBe("https://registry.npmmirror.com/");
    expect(order[1]?.registry).toBe("https://registry.npmjs.org/");
  } finally {
    vi.useRealTimers();
  }
});

it("stops a probe round early once one registry delivers the probe target", async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "performance"],
  });
  try {
    const target = 1024 * 1024;
    const startedAt = performance.now();
    const order = await probeNpmRegistries(
      new AbortController().signal,
      async (url) => {
        if ((url as URL | string).toString().includes("npmmirror"))
          return new Response(new Uint8Array(target * 2));
        return new Response(
          new ReadableStream({ pull: () => new Promise(() => {}) }),
        );
      },
      4_000,
    );
    expect(order[0]?.registry).toBe("https://registry.npmmirror.com/");
    expect(performance.now() - startedAt).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("recovers from a single-round hiccup through best-of-three confirmation", async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "performance"],
  });
  try {
    let mirrorCalls = 0;
    const probe = probeNpmRegistries(
      new AbortController().signal,
      async (url, init) => {
        if ((url as URL | string).toString().includes("npmmirror")) {
          mirrorCalls += 1;
          return mirrorCalls === 1
            ? timed(32 * 1024, 160, 4, init?.signal ?? undefined)
            : timed(32 * 1024, 16, 4, init?.signal ?? undefined);
        }
        return timed(32 * 1024, 80, 4, init?.signal ?? undefined);
      },
      400,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const order = await probe;
    expect(mirrorCalls).toBe(3);
    expect(order[0]?.registry).toBe("https://registry.npmmirror.com/");
  } finally {
    vi.useRealTimers();
  }
});

it("confirms across rounds when both registries are slow despite a large first-round lead", async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "performance"],
  });
  try {
    let npmCalls = 0;
    let mirrorCalls = 0;
    const probe = probeNpmRegistries(
      new AbortController().signal,
      async (url) => {
        if ((url as URL | string).toString().includes("npmmirror")) {
          mirrorCalls += 1;
          return mirrorCalls === 1
            ? slow(68 * 1024)
            : new Response(new Uint8Array(1024 * 1024));
        }
        npmCalls += 1;
        // A first-round 140 KiB/s beats 17 KiB/s but both are slow.
        return slow(560 * 1024);
      },
    );
    await vi.advanceTimersByTimeAsync(4_000);
    const order = await probe;
    expect(npmCalls).toBe(3);
    expect(mirrorCalls).toBe(3);
    expect(order[0]?.registry).toBe("https://registry.npmmirror.com/");
  } finally {
    vi.useRealTimers();
  }
});

it("short-circuits in round 0 under the default 4s window on a sustained >= 160 KiB/s 2x lead", async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "performance"],
  });
  try {
    let npmCalls = 0;
    let mirrorCalls = 0;
    const probe = probeNpmRegistries(
      new AbortController().signal,
      async (url) => {
        if ((url as URL | string).toString().includes("npmmirror")) {
          mirrorCalls += 1;
          // 80 KiB/s across the 4_000 ms window.
          return slow(320 * 1024);
        }
        npmCalls += 1;
        // 200 KiB/s across the 4_000 ms window (ratio 2.5 >= 2 and >= 160 KiB/s).
        return slow(800 * 1024);
      },
    );
    await vi.advanceTimersByTimeAsync(4_000);
    const order = await probe;
    expect(npmCalls).toBe(1);
    expect(mirrorCalls).toBe(1);
    expect(order[0]?.registry).toBe("https://registry.npmjs.org/");
  } finally {
    vi.useRealTimers();
  }
});

it("measures nothing when neither registry answers", async () => {
  expect(
    await probeNpmRegistries(
      new AbortController().signal,
      async () => {
        throw new TypeError("fetch failed");
      },
      50,
    ),
  ).toMatchObject([
    { registry: "https://registry.npmjs.org/", bytes: 0 },
    { registry: "https://registry.npmmirror.com/", bytes: 0 },
  ]);
});

it("respects a configured registry and points native downloads at the mirror", () => {
  for (const name of [
    "pnpm_config_registry",
    "PNPM_CONFIG_REGISTRY",
    "npm_config_registry",
    "NPM_CONFIG_REGISTRY",
  ])
    vi.stubEnv(name, "");
  expect(configuredNpmRegistry()).toBeUndefined();
  vi.stubEnv("npm_config_registry", "https://r.test/");
  expect(configuredNpmRegistry()).toBe("https://r.test/");
  expect(npmTarballUrl("https://registry.npmjs.org/", "npm", "1.0.0")).toBe(
    "https://registry.npmjs.org/npm/-/npm-1.0.0.tgz",
  );
  expect(npmRegistryEnvironment("https://registry.npmjs.org/")).toEqual({
    pnpm_config_registry: "https://registry.npmjs.org/",
  });
  expect(
    npmRegistryEnvironment("https://registry.npmmirror.com/"),
  ).toMatchObject({
    pnpm_config_registry: "https://registry.npmmirror.com/",
    npm_config_better_sqlite3_binary_host_mirror:
      "https://registry.npmmirror.com/-/binary/better-sqlite3",
  });
});
