import { expect, test, vi } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { saveRuntimeApiKey } from "./runtime-credentials.js";
import { readRuntimeProfile, saveRuntimeProfile } from "./runtime-profile.js";
const instance = path.resolve("/owned/instances/default");
test("uses the daemon to verify API credentials before writing a private native profile", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "credential-"));
  const root = path.join(home, "instances/default");
  try {
    await expect(
      saveRuntimeApiKey(root, "claude", "anthropic", "private-key", undefined, {
        list: async () => {
          throw new Error("private-key");
        },
      }),
    ).rejects.toThrow("Runtime credential configuration failed");
    expect(await readdir(home)).toEqual([]);
    await saveRuntimeApiKey(
      root,
      "pi",
      "openai-compatible",
      "private-key",
      { baseUrl: "http://127.0.0.1:18100/v1", model: "owner-model" },
      {
        check: async () => ({
          ok: true,
          protocol: "openai-chat",
          url: "http://127.0.0.1:18100/v1",
          modelId: "owner-model",
          contextWindow: 32768,
        }),
      },
    );
    const profile = await readRuntimeProfile(home, "pi");
    expect(profile?.contents.get("models.json")).toContain(
      '"contextWindow":32768',
    );
    await saveRuntimeProfile(home, "pi", { "auth.json": "{}" });
    expect((await readdir(profile!.directory)).sort()).toEqual([
      "auth.json",
      "linger-auth.json",
    ]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
test("rejects malformed user input before upstream access", async () => {
  const localmodels = vi.fn();
  for (const [runtime, provider, key, model] of [
    ["claude", "openai", "key", undefined],
    ["pi", "openai", "key\nextra", undefined],
    [
      "pi",
      "openai-compatible",
      "key",
      { baseUrl: "http://169.254.169.254/latest", model: "model" },
    ],
  ] as const) {
    await expect(
      saveRuntimeApiKey(instance, runtime, provider, key, model, {
        check: localmodels,
        list: localmodels,
      }),
    ).rejects.toThrow();
  }
  expect(localmodels).not.toHaveBeenCalled();
});
