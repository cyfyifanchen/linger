import { describe, expect, it } from "vitest";
import type { InstallerEvent } from "./events.js";
import {
  DAEMON_RUNTIME_SETUP_SCHEMA,
  installRuntimeWithDaemon,
} from "./daemon-runtime-setup.js";

describe("installRuntimeWithDaemon", () => {
  it("delegates install to daemon runtime-setup and streams byte progress", async () => {
    const events: InstallerEvent[] = [];
    const seenArgs: string[][] = [];

    const result = await installRuntimeWithDaemon({
      runtime: "antigravity",
      harnessRoot: "/tmp/linger/runtime/harness",
      daemonExecutable: "/opt/linger/linger-computer-daemon",
      platform: "darwin",
      onEvent: (event) => events.push(event),
      run: async (_exe, args, opts) => {
        seenArgs.push([...args]);
        expect(opts?.capture).toBe(false);
        expect(opts?.onOutput).toBeUndefined();
        opts?.onStdout?.(
          JSON.stringify({
            schema: DAEMON_RUNTIME_SETUP_SCHEMA,
            event: "status",
            status: {
              runtime: "antigravity",
              phase: "installing",
              progress: { completed: 512, total: 1024 },
            },
          }) + "\n",
        );
        opts?.onStdout?.(
          JSON.stringify({
            schema: DAEMON_RUNTIME_SETUP_SCHEMA,
            event: "result",
            status: { runtime: "antigravity", phase: "installed" },
            executable:
              "/tmp/linger/runtime/harness/tools/antigravity/1.5.20/agy",
            version: "1.5.20",
            installed: true,
            authenticated: false,
          }) + "\n",
        );
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    expect(seenArgs[0]).toEqual([
      "runtime-setup",
      "install",
      "--runtime",
      "antigravity",
      "--harness-root",
      "/tmp/linger/runtime/harness",
      "--jsonl",
    ]);
    expect(result).toEqual({
      installed: true,
      authenticated: false,
      executable: "/tmp/linger/runtime/harness/tools/antigravity/1.5.20/agy",
      version: "1.5.20",
      status: { runtime: "antigravity", phase: "installed" },
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "stage",
      stage: "runtime",
      progress: {
        unit: "bytes",
        completed: 512,
        total: 1024,
        subject: "harness",
        name: "antigravity",
      },
    });
  });

  it("propagates structured error code when daemon runtime-setup fails", async () => {
    await expect(
      installRuntimeWithDaemon({
        runtime: "codex",
        harnessRoot: "/tmp/linger/runtime/harness",
        daemonExecutable: "/opt/linger/linger-computer-daemon",
        platform: "linux",
        run: async (_exe, _args, opts) => {
          opts?.onStdout?.(
            JSON.stringify({
              schema: DAEMON_RUNTIME_SETUP_SCHEMA,
              event: "error",
              code: "RUNTIME_SETUP_BUSY",
              message: "Another runtime installation is already running.",
              retryable: true,
            }) + "\n",
          );
          return { code: 1, stdout: "", stderr: "" };
        },
      }),
    ).rejects.toMatchObject({
      code: "RUNTIME_SETUP_BUSY",
      message: "Another runtime installation is already running.",
    });
  });

  it("returns null without spawning the daemon for Linger-managed Pi", async () => {
    let called = false;
    const result = await installRuntimeWithDaemon({
      runtime: "pi",
      harnessRoot: "/tmp/linger/runtime/harness",
      daemonExecutable: "/opt/linger/linger-computer-daemon",
      platform: "darwin",
      run: async () => {
        called = true;
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    expect(result).toBeNull();
    expect(called).toBe(false);
  });
});
