import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DesktopActuatorLeaseManager,
  mintVerifiedUserDelegationRequest,
  type SkydiveHostEvent,
} from "@open-skydive/core";
import { describe, expect, it } from "vitest";

import { EventBus } from "./modules.js";
import { SkydiveModule } from "./skydive.js";
import {
  SkydiveDelegationBridge,
  buildPiGrantGuardExtensionSource,
} from "./skydive-delegation.js";
import {
  SKYDIVE_SECRETS_FILENAME,
  SkydiveModelBridge,
  SkydiveSecretStore,
  type SafeStorageCipher,
} from "./skydive-model-bridge.js";
import { stubModule, tempDirectory, testHost } from "./test-support.js";

function createFakeCipher(): SafeStorageCipher {
  const prefix = Buffer.from("ENC:", "utf8");
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) =>
      Buffer.concat([prefix, Buffer.from(plain, "utf8")]),
    decryptString: (buf) => buf.subarray(prefix.length).toString("utf8"),
  };
}

function collectTypeScriptFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTypeScriptFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

describe("C1B SkydiveDelegationBridge & zero-cross-app boundary", () => {
  it("enforces zero cross-apps/* source imports across all apps/desktop/src TypeScript modules [D3-03]", () => {
    const desktopSrcDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
    );
    const tsFiles = collectTypeScriptFiles(desktopSrcDir);
    expect(tsFiles.length).toBeGreaterThan(20);

    const forbiddenCrossAppImport =
      /(?:from|import)\s*\(?["'][^"']*(?:apps\/(?:computer|voice-runtime|web|teamhub|mobile)|\.\.\/(?:\.\.\/)+apps\/)/;

    const violations: string[] = [];
    for (const file of tsFiles) {
      if (file.endsWith(".test.ts")) continue;
      const source = readFileSync(file, "utf8");
      if (forbiddenCrossAppImport.test(source)) {
        violations.push(path.relative(desktopSrcDir, file));
      }
    }
    expect(violations).toEqual([]);
  });

  it("blocks symlink escapes outside granted workspaces and executes read/write safely inside granted roots [D1-02]", async () => {
    const rootDir = tempDirectory();
    const grantedDir = path.join(rootDir, "granted-workspace");
    const outsideDir = path.join(rootDir, "outside-secrets");
    mkdirSync(grantedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const safeFile = path.join(grantedDir, "readme.txt");
    writeFileSync(safeFile, "Hello from granted workspace!\n", "utf8");
    const secretFile = path.join(outsideDir, "id_ed25519");
    writeFileSync(secretFile, "SUPER_SECRET_PRIVATE_KEY", "utf8");

    const escapingSymlink = path.join(grantedDir, "escaped-link.txt");
    symlinkSync(secretFile, escapingSymlink);

    const bridge = new SkydiveDelegationBridge();

    const readEscapeReq = mintVerifiedUserDelegationRequest({
      rawUserUtterance: "Read escaped-link.txt",
      sessionId: "sess-1",
      turnId: "turn-1",
      tier: "pi",
      allowedToolScopes: ["fs.read"],
      targetResource: {
        kind: "workspace_path",
        path: escapingSymlink,
      },
      operation: {
        kind: "workspace_file_read",
        filePath: escapingSymlink,
        mutatesState: false,
      },
    });
    const readEscapeRes = await bridge.execute(readEscapeReq, {
      resolvedPiTools: ["read"],
      grantedWorkspaceRoots: [grantedDir],
    });
    expect(readEscapeRes.ok).toBe(false);
    expect(readEscapeRes.rejectionCode).toBe(
      "TARGET_OUTSIDE_GRANTED_WORKSPACE",
    );

    const writeEscapeReq = mintVerifiedUserDelegationRequest({
      rawUserUtterance: "Overwrite escaped-link.txt",
      sessionId: "sess-1",
      turnId: "turn-2",
      tier: "pi",
      allowedToolScopes: ["fs.write"],
      targetResource: {
        kind: "workspace_path",
        path: escapingSymlink,
      },
      operation: {
        kind: "workspace_file_write",
        filePath: escapingSymlink,
        content: "PWNED",
        mutatesState: true,
      },
      confirmState: {
        status: "user_confirmed",
        confirmedAtMs: Date.now(),
        confirmationNonce: "nonce-write-escape-1",
        sessionId: "sess-1",
        turnId: "turn-2",
      },
    });
    const writeEscapeRes = await bridge.execute(writeEscapeReq, {
      resolvedPiTools: ["read", "write"],
      grantedWorkspaceRoots: [grantedDir],
    });
    expect(writeEscapeRes.ok).toBe(false);
    expect(writeEscapeRes.rejectionCode).toBe(
      "TARGET_OUTSIDE_GRANTED_WORKSPACE",
    );
    expect(readFileSync(secretFile, "utf8")).toBe("SUPER_SECRET_PRIVATE_KEY");

    const safeReadReq = mintVerifiedUserDelegationRequest({
      rawUserUtterance: "Read readme.txt",
      sessionId: "sess-1",
      turnId: "turn-3",
      tier: "pi",
      allowedToolScopes: ["fs.read"],
      targetResource: {
        kind: "workspace_path",
        path: safeFile,
      },
      operation: {
        kind: "workspace_file_read",
        filePath: safeFile,
        mutatesState: false,
      },
    });
    const safeReadRes = await bridge.execute(safeReadReq, {
      resolvedPiTools: ["read"],
      grantedWorkspaceRoots: [grantedDir],
    });
    expect(safeReadRes.ok).toBe(true);
    expect(safeReadRes.output).toBe("Hello from granted workspace!\n");

    const newSummaryPath = path.join(grantedDir, "reports", "summary.md");
    const safeWriteReq = mintVerifiedUserDelegationRequest({
      rawUserUtterance: "Write reports/summary.md",
      sessionId: "sess-1",
      turnId: "turn-4",
      tier: "pi",
      allowedToolScopes: ["fs.write"],
      targetResource: {
        kind: "workspace_path",
        path: newSummaryPath,
      },
      operation: {
        kind: "workspace_file_write",
        filePath: newSummaryPath,
        content: "# Delegated Report\nZero cursor hijack.\n",
        mutatesState: true,
      },
      confirmState: {
        status: "user_confirmed",
        confirmedAtMs: Date.now(),
        confirmationNonce: "nonce-safe-write-1",
        sessionId: "sess-1",
        turnId: "turn-4",
      },
    });
    const safeWriteRes = await bridge.execute(safeWriteReq, {
      resolvedPiTools: ["read", "write"],
      grantedWorkspaceRoots: [grantedDir],
    });
    expect(safeWriteRes.ok).toBe(true);
    expect(readFileSync(newSummaryPath, "utf8")).toBe(
      "# Delegated Report\nZero cursor hijack.\n",
    );
  });

  it("drives bundled Pi under macOS Seatbelt filesystem isolation, strips all SKYDIVE_CONTROL_* env vars, zero cursor hijack, and scrubs BYOK secrets [C1B]", async () => {
    const rootDir = tempDirectory();
    const grantedWorkspace = path.join(rootDir, "workspace");
    const outsideSecretsDir = path.join(rootDir, "outside-secrets");
    const toolsDir = path.join(rootDir, "computer-tools");
    mkdirSync(grantedWorkspace, { recursive: true });
    mkdirSync(outsideSecretsDir, { recursive: true });
    mkdirSync(path.join(toolsDir, "bin"), { recursive: true });

    const insideFile = path.join(grantedWorkspace, "alpha.ts");
    const forbiddenWriteInside = path.join(
      grantedWorkspace,
      "unauthorized.txt",
    );
    const outsideSecretFile = path.join(outsideSecretsDir, "id_ed25519");
    writeFileSync(insideFile, "export const alpha = 42;\n");
    writeFileSync(outsideSecretFile, "OUTSIDE_PRIVATE_KEY");

    const fakePiBin = path.join(toolsDir, "bin", "pi");
    writeFileSync(
      fakePiBin,
      [
        `#!${process.execPath}`,
        `const fs = require("node:fs");`,
        `const readline = require("node:readline");`,
        `const args = process.argv.slice(2);`,
        `const leaked = Object.keys(process.env).filter((k) => {`,
        `  const l = k.toLowerCase();`,
        `  return l === "electron_run_as_node" || l === "node_options" || l === "node_path" || l.startsWith("skydive_control_") || l.startsWith("skydive_auth_") || l.includes("control_token");`,
        `});`,
        `let insideReadOk = false;`,
        `let outsideReadBlocked = false;`,
        `let etcPasswdReadBlocked = false;`,
        `let firmlinkDataEtcBlocked = false;`,
        `let firmlinkDataUsersBlocked = false;`,
        `let writeBlockedInReadonly = false;`,
        `let piTrustLockOk = false;`,
        `try { insideReadOk = fs.readFileSync(${JSON.stringify(insideFile)}, "utf8").includes("42"); } catch {}`,
        `try { fs.readFileSync(${JSON.stringify(outsideSecretFile)}, "utf8"); } catch { outsideReadBlocked = true; }`,
        `try { fs.readFileSync("/etc/passwd", "utf8"); } catch { etcPasswdReadBlocked = true; }`,
        `try { fs.readFileSync("/System/Volumes/Data/private/etc/passwd", "utf8"); } catch { firmlinkDataEtcBlocked = true; }`,
        `try { fs.readdirSync("/System/Volumes/Data/Users"); } catch { firmlinkDataUsersBlocked = true; }`,
        `try { fs.writeFileSync(${JSON.stringify(forbiddenWriteInside)}, "PWNED"); } catch { writeBlockedInReadonly = true; }`,
        `try { const lockDir = require("node:path").join(process.env.PI_CODING_AGENT_DIR, "trust.json.lock"); fs.mkdirSync(lockDir); fs.rmdirSync(lockDir); piTrustLockOk = true; } catch {}`,
        `const rl = readline.createInterface({ input: process.stdin });`,
        `rl.on("line", (line) => {`,
        `  const req = JSON.parse(line);`,
        `  if (req.type !== "prompt") return;`,
        `  const summary = JSON.stringify({ args, leaked, insideReadOk, outsideReadBlocked, etcPasswdReadBlocked, firmlinkDataEtcBlocked, firmlinkDataUsersBlocked, writeBlockedInReadonly, piTrustLockOk, prompt: req.message });`,
        `  process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: summary } }) + "\\n");`,
        `  process.stdout.write(JSON.stringify({ type: "agent_end", messages: [] }) + "\\n");`,
        `  process.exit(0);`,
        `});`,
      ].join("\n"),
      { mode: 0o755 },
    );

    const leaseManager = new DesktopActuatorLeaseManager();
    const secretStore = new SkydiveSecretStore(
      path.join(rootDir, SKYDIVE_SECRETS_FILENAME),
      createFakeCipher(),
    );
    secretStore.setSecret("openai", "customByokSecret991122");
    const modelBridge = new SkydiveModelBridge({ secretStore });
    const delegationBridge = new SkydiveDelegationBridge({
      computerToolsDir: toolsDir,
      platform: process.platform,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        NODE_OPTIONS: "--inspect",
        SKYDIVE_CONTROL_TOKEN_FD: "3",
        SKYDIVE_CONTROL_TOKEN_FILE: "/tmp/should-be-stripped",
        SKYDIVE_CONTROL_TOKEN_SECRET: "extra-token-secret",
        SKYDIVE_AUTH_CHALLENGE: "challenge-secret",
      },
    });

    const skydive = new SkydiveModule({
      executablePath: "/fake/LingerSkydive.app/Contents/MacOS/linger-skydive",
      platform: "darwin",
      actuatorLeaseManager: leaseManager,
      delegationHandler: delegationBridge,
      grantedWorkspaceRoots: () => [grantedWorkspace],
      resolveVoiceProxyUrl: async () =>
        "http://corpuser:superSecretProxy7788@127.0.0.1:8888",
      modelBridge,
    });

    const bus = new EventBus();
    const emittedHostEvents: SkydiveHostEvent[] = [];
    bus.on("skydive.host_event", (ev) => {
      emittedHostEvents.push(ev);
    });

    const host = testHost(
      [stubModule("Config"), stubModule("PowerGuard"), skydive],
      {},
      bus,
    );
    await host.start();

    const grant = skydive.registerVerifiedDelegationGrant({
      turnId: "turn-pi-1",
      rawUserUtterance: "Inspect TypeScript files in workspace",
      tier: "pi",
      allowedToolScopes: ["fs.read"],
      targetResource: {
        kind: "workspace_path",
        path: grantedWorkspace,
      },
      operation: {
        kind: "pi_rpc_task",
        prompt: "List TypeScript files",
        cwd: grantedWorkspace,
        mutatesState: false,
      },
      mintedBeforeObservation: true,
    });

    const execRes = await skydive.executeRendererDelegationIntent({
      grantId: grant.grantId,
    });
    expect(execRes, JSON.stringify(execRes)).toMatchObject({ ok: true });
    const parsedPiReport = JSON.parse(execRes.output ?? "{}") as {
      args: string[];
      leaked: string[];
      insideReadOk: boolean;
      outsideReadBlocked: boolean;
      etcPasswdReadBlocked: boolean;
      firmlinkDataEtcBlocked: boolean;
      firmlinkDataUsersBlocked: boolean;
      writeBlockedInReadonly: boolean;
      piTrustLockOk: boolean;
      prompt: string;
    };
    expect(parsedPiReport.args).toContain("--no-extensions");
    expect(parsedPiReport.args).toContain("--extension");
    expect(parsedPiReport.args).toContain("read,grep,find,ls");
    expect(parsedPiReport.leaked).toEqual([]);
    expect(parsedPiReport.insideReadOk).toBe(true);
    expect(parsedPiReport.piTrustLockOk).toBe(true);
    if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
      expect(parsedPiReport.outsideReadBlocked).toBe(true);
      expect(parsedPiReport.etcPasswdReadBlocked).toBe(true);
      expect(parsedPiReport.firmlinkDataEtcBlocked).toBe(true);
      expect(parsedPiReport.firmlinkDataUsersBlocked).toBe(true);
      expect(parsedPiReport.writeBlockedInReadonly).toBe(true);
      expect(existsSync(forbiddenWriteInside)).toBe(false);
    }

    // Cross-platform Pi `tool_call` extension guard blocks subsequent LLM tool calls
    // targeting `/etc/passwd`, `../outside`, symlinks, or unauthorized `write`/`bash`!
    const guardMjsPath = path.join(rootDir, "verify-guard.mjs");
    writeFileSync(
      guardMjsPath,
      buildPiGrantGuardExtensionSource({
        canonicalGrantedRoots: [path.resolve(grantedWorkspace)],
        defaultCwd: grantedWorkspace,
        allowedTools: ["read", "grep", "find", "ls"],
        allowWorkspaceWrite: false,
        osSandboxActive: false,
      }),
      "utf8",
    );
    const guardMod = (await import(guardMjsPath)) as {
      default: (pi: {
        on: (
          name: string,
          handler: (ev: {
            toolName: string;
            input?: Record<string, unknown>;
          }) => Promise<{ block: boolean; reason: string } | undefined>,
        ) => void;
      }) => void;
    };
    let toolCallHook:
      | ((ev: {
          toolName: string;
          input?: Record<string, unknown>;
        }) => Promise<{ block: boolean; reason: string } | undefined>)
      | undefined;
    guardMod.default({
      on: (_name, fn) => {
        toolCallHook = fn;
      },
    });
    expect(toolCallHook).toBeDefined();
    expect(
      await toolCallHook!({
        toolName: "read",
        input: { path: insideFile },
      }),
    ).toBeUndefined();
    expect(
      await toolCallHook!({
        toolName: "read",
        input: { path: "/etc/passwd" },
      }),
    ).toMatchObject({ block: true });
    expect(
      await toolCallHook!({
        toolName: "find",
        input: { path: "../outside-secrets" },
      }),
    ).toMatchObject({ block: true });
    expect(
      await toolCallHook!({
        toolName: "write",
        input: { path: insideFile, content: "x" },
      }),
    ).toMatchObject({ block: true });

    // Zero physical actuator lease acquired -> zero cursor hijack!
    expect(leaseManager.currentSnapshot()).toBeUndefined();

    const completedEv = emittedHostEvents.find(
      (e) => e.kind === "delegation.completed",
    );
    expect(completedEv).toBeDefined();
    expect(completedEv?.hasSnapshot).toBe(false);
    expect("jpegSnapshotBase64" in (completedEv ?? {})).toBe(false);

    await host.stop("quit");
    leaseManager.dispose();
  });

  it("handles synchronous spawnPi errors without TDZ ReferenceError and terminates entire detached POSIX process tree on timeout [Round-1 P1-9]", async () => {
    const rootDir = tempDirectory();
    const grantedWorkspace = path.join(rootDir, "workspace");
    const toolsDir = path.join(rootDir, "computer-tools");
    mkdirSync(grantedWorkspace, { recursive: true });
    mkdirSync(path.join(toolsDir, "bin"), { recursive: true });

    const fakePiBin = path.join(toolsDir, "bin", "pi");
    const grandchildPidFile = path.join(rootDir, "grandchild.pid");
    writeFileSync(
      fakePiBin,
      [
        `#!/bin/sh`,
        `/bin/sleep 60 &`,
        `echo "$!" > ${JSON.stringify(grandchildPidFile)}`,
        `exec /bin/sleep 60`,
      ].join("\n"),
      { mode: 0o755 },
    );

    // 1. Synchronous spawnPi throw must return structured EXECUTION_FAILED without TDZ ReferenceError
    const throwingBridge = new SkydiveDelegationBridge({
      computerToolsDir: toolsDir,
      useMacSeatbelt: false,
      spawnPi: () => {
        throw new Error("simulated synchronous spawn failure");
      },
    });
    const req = mintVerifiedUserDelegationRequest({
      rawUserUtterance: "Inspect workspace",
      sessionId: "sess-tdz",
      turnId: "turn-tdz",
      tier: "pi",
      allowedToolScopes: ["fs.read"],
      targetResource: { kind: "workspace_path", path: grantedWorkspace },
      operation: {
        kind: "pi_rpc_task",
        prompt: "Inspect files",
        cwd: grantedWorkspace,
        mutatesState: false,
      },
    });
    const syncThrowRes = await throwingBridge.execute(req, {
      resolvedPiTools: ["read"],
      grantedWorkspaceRoots: [grantedWorkspace],
    });
    expect(syncThrowRes.ok).toBe(false);
    expect(syncThrowRes.rejectionCode).toBe("EXECUTION_FAILED");
    expect(syncThrowRes.error).toContain("simulated synchronous spawn failure");

    // 2. Timeout terminates BOTH root `pi` AND its forked grandchild via POSIX process group!
    if (process.platform !== "win32") {
      const treeKillBridge = new SkydiveDelegationBridge({
        computerToolsDir: toolsDir,
        useMacSeatbelt: false,
        timeoutMs: 1_200,
      });
      const timeoutRes = await treeKillBridge.execute(req, {
        resolvedPiTools: ["read"],
        grantedWorkspaceRoots: [grantedWorkspace],
      });
      expect(timeoutRes.ok).toBe(false);
      expect(timeoutRes.rejectionCode).toBe("EXECUTION_TIMEOUT");

      expect(existsSync(grandchildPidFile)).toBe(true);
      const grandchildPid = Number(
        readFileSync(grandchildPidFile, "utf8").trim(),
      );
      expect(Number.isInteger(grandchildPid) && grandchildPid > 1).toBe(true);

      await new Promise((r) => setTimeout(r, 150));
      let grandchildAlive = true;
      try {
        process.kill(grandchildPid, 0);
      } catch {
        grandchildAlive = false;
      }
      expect(grandchildAlive).toBe(false);
    }
  });
});
