import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

import { windowsTreeTermination } from "@linger/local-installation/process";
import type {
  DelegationExecutionResult,
  DelegationOperation,
  DelegationRequest,
  SkydiveDelegationHandler,
} from "@open-skydive/core";

export interface SkydiveDelegationLogger {
  info(event: string, fields: Record<string, unknown>): void;
  warn(event: string, fields: Record<string, unknown>): void;
}

export type PlaywrightCdpLoopbackExecutor = (
  operation: Extract<
    DelegationOperation,
    { readonly kind: "playwright_cdp_query" }
  >,
  signal: AbortSignal,
) => Promise<string>;

export type ConnectedAppLoopbackExecutor = (
  operation: Extract<
    DelegationOperation,
    { readonly kind: "connected_app_call" }
  >,
  signal: AbortSignal,
) => Promise<string>;

export type BundledPiRpcSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface SkydiveDelegationBridgeOptions {
  readonly computerToolsDir?: string | (() => string | undefined);
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  readonly timeoutMs?: number;
  readonly maxReadBytes?: number;
  readonly maxOutputBytes?: number;
  readonly useMacSeatbelt?: boolean;
  readonly log?: SkydiveDelegationLogger;
  readonly spawnPi?: BundledPiRpcSpawn;
  readonly cdpExecutor?: PlaywrightCdpLoopbackExecutor;
  readonly connectedAppExecutor?: ConnectedAppLoopbackExecutor;
}

const DEFAULT_DELEGATION_EXEC_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_FILE_READ_BYTES = 256 * 1024;
const DEFAULT_MAX_RPC_OUTPUT_BYTES = 128 * 1024;
const MAC_SANDBOX_EXEC_BIN = "/usr/bin/sandbox-exec";

const STRIPPED_EXACT_ENV_KEYS = new Set([
  "electron_run_as_node",
  "node_path",
  "node_options",
]);

/**
 * Strips Electron runtime flags and ALL `SKYDIVE_CONTROL_*` / `SKYDIVE_AUTH_*` /
 * `*CONTROL_TOKEN*` control-plane credentials case-insensitively [Round-1 P1-4],
 * and redirects `TMPDIR`, `HOME`, and `PI_CODING_AGENT_DIR` into the ephemeral
 * per-call Seatbelt-writable scratch directory so `@earendil-works/pi-coding-agent`
 * can acquire `trust.json.lock` even during read-only (`fs.read`) delegations
 * without ever granting write access to real `~/.pi/agent` or `$HOME`.
 */
export function sanitizeDelegatedChildEnv(
  source: Readonly<NodeJS.ProcessEnv>,
  scratchTmpDir?: string,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(source)) {
    if (val === undefined) continue;
    const lower = key.toLowerCase();
    if (
      STRIPPED_EXACT_ENV_KEYS.has(lower) ||
      lower.startsWith("skydive_control_") ||
      lower.startsWith("skydive_auth_") ||
      lower.includes("control_token")
    ) {
      continue;
    }
    sanitized[key] = val;
  }
  if (scratchTmpDir) {
    const scratchHomeDir = path.join(scratchTmpDir, "home");
    const scratchPiAgentDir = path.join(scratchTmpDir, "pi-agent");
    mkdirSync(scratchHomeDir, { recursive: true, mode: 0o700 });
    mkdirSync(scratchPiAgentDir, { recursive: true, mode: 0o700 });

    const sourcePiAgentDir =
      source.PI_CODING_AGENT_DIR?.trim() ||
      path.join(source.HOME?.trim() || os.homedir(), ".pi", "agent");
    for (const cfgName of ["models.json", "settings.json", "auth.json"]) {
      const srcCfg = path.join(sourcePiAgentDir, cfgName);
      try {
        if (existsSync(srcCfg)) {
          const lst = lstatSync(srcCfg);
          if (lst.isFile() && !lst.isSymbolicLink() && lst.size <= 512 * 1024) {
            copyFileSync(srcCfg, path.join(scratchPiAgentDir, cfgName));
          }
        }
      } catch {
        // Best-effort read-only config staging; never fail delegation startup.
      }
    }

    sanitized.TMPDIR = scratchTmpDir;
    sanitized.HOME = scratchHomeDir;
    sanitized.PI_CODING_AGENT_DIR = scratchPiAgentDir;
  }
  return sanitized;
}

function escapeSeatbeltString(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function tryRealpath(candidate: string): string {
  try {
    return realpathSync(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

/**
 * Builds an OS-enforced macOS Seatbelt (`sandbox-exec`) profile isolating `pi`
 * and any child process it forks with global `default-deny` on `file-read-data`
 * and `file-write*` [Round-2 P1-3]:
 * - Blocks reading ALL filesystem data (including `/etc`, `/private/etc`, `/var`,
 *   `/Users`, `/Volumes`, `/opt`, and system temp) EXCEPT system runtime dylibs,
 *   `realNodeRoot`, `toolsRoot`, `guardDir`, `scratchDir`, and `canonicalGrantedRoots`.
 * - Blocks ALL filesystem writes everywhere EXCEPT `/dev/null`, `scratchDir`,
 *   and (ONLY when `allowWorkspaceWrite === true`) `canonicalGrantedRoots`.
 */
const BROAD_FORBIDDEN_GRANT_ROOTS = new Set([
  "/",
  "/System",
  "/System/Volumes",
  "/System/Volumes/Data",
  "/System/Volumes/Data/Users",
  "/System/Volumes/Data/private",
  "/System/Volumes/Data/private/var",
  "/System/Volumes/Data/private/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/opt",
  "/var",
  "/private",
  "/private/var",
  "/etc",
  "/private/etc",
  "/tmp",
  "/private/tmp",
  "/Users",
  "/Volumes",
  "/Applications",
  "/Library",
]);

function isSafeGrantedWorkspaceSubpath(realCandidate: string): boolean {
  const normalized = realCandidate.replace(/\/+$/, "") || "/";
  return !BROAD_FORBIDDEN_GRANT_ROOTS.has(normalized);
}

export function buildMacSeatbeltProfile(params: {
  readonly canonicalGrantedRoots: readonly string[];
  readonly toolsRoot: string;
  readonly guardDir: string;
  readonly scratchDir: string;
  readonly allowWorkspaceWrite: boolean;
  readonly nodeExecPath?: string;
}): string {
  const realTools = tryRealpath(params.toolsRoot);
  const realGuard = tryRealpath(params.guardDir);
  const realScratch = tryRealpath(params.scratchDir);
  const realNodeExec = tryRealpath(params.nodeExecPath ?? process.execPath);
  const candidateNodePrefix = tryRealpath(
    path.dirname(path.dirname(realNodeExec)),
  );

  // IMPORTANT: Never include `/System` or `/System/Volumes/Data` here — on APFS
  // macOS, `/System/Volumes/Data` firmlinks the entire Data volume (`/Users`,
  // `/private/etc`, `/private/var`)! Only allow narrow OS dylib/dyld subpaths.
  const systemRuntimeReadPaths = [
    "/System/Library",
    "/System/Cryptexes",
    "/System/Volumes/Preboot",
    "/usr/lib",
    "/usr/bin",
    "/bin",
    "/sbin",
    "/usr/sbin",
    "/usr/share",
    "/Library/Frameworks",
    "/Library/Preferences",
    "/Library/Apple",
    "/dev",
    "/private/var/db/timezone",
    "/private/var/db/dyld",
    "/private/var/select",
  ];

  const safeGrantedRoots = params.canonicalGrantedRoots
    .map(tryRealpath)
    .filter(isSafeGrantedWorkspaceSubpath);

  const siblingPackagedRuntimeDir = path.resolve(realTools, "../../runtime");

  const readSubpaths = new Set<string>([
    ...systemRuntimeReadPaths,
    realGuard,
    realScratch,
    ...safeGrantedRoots,
  ]);
  if (isSafeGrantedWorkspaceSubpath(realTools)) {
    readSubpaths.add(realTools);
  }
  if (
    existsSync(siblingPackagedRuntimeDir) &&
    isSafeGrantedWorkspaceSubpath(tryRealpath(siblingPackagedRuntimeDir))
  ) {
    readSubpaths.add(tryRealpath(siblingPackagedRuntimeDir));
  }
  if (isSafeGrantedWorkspaceSubpath(candidateNodePrefix)) {
    readSubpaths.add(candidateNodePrefix);
  }

  const lines: string[] = [
    "(version 1)",
    "(allow default)",
    "(deny file-read-data)",
    "(allow file-read-metadata)",
    `(allow file-read* file-read-data file-read-metadata (literal "/") (literal "${escapeSeatbeltString(realNodeExec)}"))`,
  ];
  for (const allowedRead of readSubpaths) {
    lines.push(
      `(allow file-read* file-read-data file-read-metadata (subpath "${escapeSeatbeltString(allowedRead)}"))`,
    );
  }
  lines.push("(deny file-write*)");
  lines.push(
    `(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper") (subpath "${escapeSeatbeltString(realScratch)}"))`,
  );
  if (params.allowWorkspaceWrite) {
    for (const root of safeGrantedRoots) {
      lines.push(
        `(allow file-write* (subpath "${escapeSeatbeltString(root)}"))`,
      );
    }
  }
  return lines.join("\n");
}

/**
 * Generates a read-only (`0444`) in-process Pi extension (`pi-grant-guard.mjs`)
 * loaded via `--no-extensions --extension <path>` across ALL platforms (macOS,
 * Linux, Windows) so EVERY subsequent LLM tool call inside `pi` undergoes
 * `fs.realpathSync` containment checks against `canonicalGrantedRoots` before
 * any tool executes [Round-2 P1-3].
 */
export function buildPiGrantGuardExtensionSource(params: {
  readonly canonicalGrantedRoots: readonly string[];
  readonly defaultCwd: string;
  readonly allowedTools: readonly string[];
  readonly allowWorkspaceWrite: boolean;
  readonly osSandboxActive: boolean;
}): string {
  const cfgJson = JSON.stringify({
    roots: params.canonicalGrantedRoots,
    cwd: params.defaultCwd,
    allowedTools: params.allowedTools,
    allowWrite: params.allowWorkspaceWrite,
    osSandboxActive: params.osSandboxActive,
  });
  return [
    `import fs from "node:fs";`,
    `import path from "node:path";`,
    `const CFG = ${cfgJson};`,
    `const CANONICAL_ROOTS = CFG.roots.map((r) => { try { return fs.realpathSync(r); } catch { return path.resolve(r); } });`,
    `const ALLOWED_TOOLS = new Set(CFG.allowedTools);`,
    `function withinRoots(realCandidate) {`,
    `  for (const root of CANONICAL_ROOTS) {`,
    `    const rel = path.relative(root, realCandidate);`,
    `    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) return true;`,
    `  }`,
    `  return false;`,
    `}`,
    `function checkCandidatePath(rawValue, isWrite) {`,
    `  if (typeof rawValue !== "string" || rawValue.trim().length === 0 || rawValue.includes("\\0")) {`,
    `    return "invalid_empty_or_null_path";`,
    `  }`,
    `  if (/^file:\\/\\//i.test(rawValue) || /^[\\/\\\\]{2}/.test(rawValue)) {`,
    `    return "disallowed_uri_or_unc_path";`,
    `  }`,
    `  const resolved = path.resolve(CFG.cwd, rawValue);`,
    `  if (!isWrite) {`,
    `    try {`,
    `      const real = fs.realpathSync(resolved);`,
    `      return withinRoots(real) ? undefined : "outside_granted_roots";`,
    `    } catch {`,
    `      let cur = path.dirname(resolved);`,
    `      while (!fs.existsSync(cur)) {`,
    `        const p = path.dirname(cur);`,
    `        if (p === cur) return "outside_granted_roots";`,
    `        cur = p;`,
    `      }`,
    `      try {`,
    `        return withinRoots(fs.realpathSync(cur)) ? undefined : "outside_granted_roots";`,
    `      } catch {`,
    `        return "outside_granted_roots";`,
    `      }`,
    `    }`,
    `  }`,
    `  if (!CFG.allowWrite) return "write_scope_not_granted";`,
    `  if (fs.existsSync(resolved)) {`,
    `    try {`,
    `      const lst = fs.lstatSync(resolved);`,
    `      if (lst.isSymbolicLink()) return "symlink_write_forbidden";`,
    `      const realParent = fs.realpathSync(path.dirname(resolved));`,
    `      return withinRoots(path.join(realParent, path.basename(resolved))) ? undefined : "outside_granted_roots";`,
    `    } catch {`,
    `      return "outside_granted_roots";`,
    `    }`,
    `  }`,
    `  let cur = path.dirname(resolved);`,
    `  const segs = [path.basename(resolved)];`,
    `  while (!fs.existsSync(cur)) {`,
    `    const p = path.dirname(cur);`,
    `    if (p === cur) return "outside_granted_roots";`,
    `    segs.unshift(path.basename(cur));`,
    `    cur = p;`,
    `  }`,
    `  try {`,
    `    const realAnc = fs.realpathSync(cur);`,
    `    return withinRoots(path.join(realAnc, ...segs)) ? undefined : "outside_granted_roots";`,
    `  } catch {`,
    `    return "outside_granted_roots";`,
    `  }`,
    `}`,
    `export default function registerSkydiveGrantGuard(pi) {`,
    `  pi.on("tool_call", async (event) => {`,
    `    const toolName = String(event?.toolName ?? "");`,
    `    if (!ALLOWED_TOOLS.has(toolName)) {`,
    `      return { block: true, reason: "tool_not_in_delegation_scope:" + toolName };`,
    `    }`,
    `    if (toolName === "bash" || toolName === "powershell") {`,
    `      if (!CFG.osSandboxActive) {`,
    `        return { block: true, reason: "shell_requires_os_kernel_sandbox" };`,
    `      }`,
    `      return undefined;`,
    `    }`,
    `    const input = event?.input;`,
    `    if (!input || typeof input !== "object") {`,
    `      return { block: true, reason: "invalid_tool_input" };`,
    `    }`,
    `    const isWrite = toolName === "write" || toolName === "edit";`,
    `    const candidates = [];`,
    `    for (const k of ["path", "file_path", "filePath", "directory", "cwd", "target", "destination"]) {`,
    `      if (typeof input[k] === "string") candidates.push(input[k]);`,
    `    }`,
    `    if (Array.isArray(input.paths)) {`,
    `      for (const item of input.paths) candidates.push(String(item));`,
    `    }`,
    `    if (candidates.length === 0 && (toolName === "ls" || toolName === "find" || toolName === "grep")) {`,
    `      candidates.push(CFG.cwd);`,
    `    }`,
    `    if (candidates.length === 0 && !toolName.startsWith("mcp__")) {`,
    `      return { block: true, reason: "missing_target_path_argument" };`,
    `    }`,
    `    for (const cand of candidates) {`,
    `      const violation = checkCandidatePath(cand, isWrite);`,
    `      if (violation) {`,
    `        return { block: true, reason: "TARGET_OUTSIDE_GRANTED_WORKSPACE:" + violation };`,
    `      }`,
    `    }`,
    `    return undefined;`,
    `  });`,
    `}`,
    ``,
  ].join("\n");
}

function canonicalizeGrantedRoots(
  grantedRoots: readonly string[],
): readonly string[] {
  const canonical: string[] = [];
  for (const raw of grantedRoots) {
    if (
      typeof raw !== "string" ||
      raw.trim().length === 0 ||
      raw.includes("\0")
    ) {
      continue;
    }
    try {
      const real = realpathSync(raw);
      if (statSync(real).isDirectory() && isSafeGrantedWorkspaceSubpath(real)) {
        canonical.push(real);
      }
    } catch {
      // Skip non-existent or inaccessible roots.
    }
  }
  return canonical;
}

function isWithinCanonicalRoots(
  realCandidate: string,
  canonicalRoots: readonly string[],
): boolean {
  for (const root of canonicalRoots) {
    const rel = path.relative(root, realCandidate);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

function resolveExistingPathWithinGrants(
  candidatePath: string,
  canonicalRoots: readonly string[],
): string | undefined {
  if (!path.isAbsolute(candidatePath) || candidatePath.includes("\0")) {
    return undefined;
  }
  try {
    const real = realpathSync(candidatePath);
    return isWithinCanonicalRoots(real, canonicalRoots) ? real : undefined;
  } catch {
    return undefined;
  }
}

function resolveWritableFileWithinGrants(
  candidateFilePath: string,
  canonicalRoots: readonly string[],
): string | undefined {
  if (!path.isAbsolute(candidateFilePath) || candidateFilePath.includes("\0")) {
    return undefined;
  }
  const resolved = path.resolve(candidateFilePath);
  if (existsSync(resolved)) {
    try {
      const linfo = lstatSync(resolved);
      if (linfo.isSymbolicLink() || !linfo.isFile()) {
        return undefined;
      }
      const realParent = realpathSync(path.dirname(resolved));
      const canonicalFile = path.join(realParent, path.basename(resolved));
      return isWithinCanonicalRoots(canonicalFile, canonicalRoots)
        ? canonicalFile
        : undefined;
    } catch {
      return undefined;
    }
  }

  let cursor = path.dirname(resolved);
  const missingSegments: string[] = [path.basename(resolved)];
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return undefined;
    }
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }
  try {
    const linfo = lstatSync(cursor);
    if (linfo.isSymbolicLink()) {
      const realAncestor = realpathSync(cursor);
      if (!isWithinCanonicalRoots(realAncestor, canonicalRoots)) {
        return undefined;
      }
    }
    const realAncestor = realpathSync(cursor);
    if (!statSync(realAncestor).isDirectory()) {
      return undefined;
    }
    const finalCanonical = path.join(realAncestor, ...missingSegments);
    return isWithinCanonicalRoots(finalCanonical, canonicalRoots)
      ? finalCanonical
      : undefined;
  } catch {
    return undefined;
  }
}

function killPosixProcessTree(pid: number, signal: NodeJS.Signals): void {
  try {
    // Negative PID targets the entire detached POSIX process group [Round-1 P1-9].
    process.kill(-pid, signal);
    return;
  } catch {
    // Fall back to direct child PID if process group does not exist.
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited.
  }
}

/**
 * Zero-cross-app background delegation executor [D1-02, D3-03]:
 * - Executes pre-authorized `DelegationRequest` operations inside granted
 *   workspace directories (with macOS Seatbelt OS kernel filesystem isolation
 *   and detached POSIX process-group cleanup) with zero cursor/keyboard hijack.
 * - Imports zero source files from sibling `apps/*` packages.
 */
export class SkydiveDelegationBridge implements SkydiveDelegationHandler {
  readonly #computerToolsDir: string | (() => string | undefined) | undefined;
  readonly #platform: NodeJS.Platform;
  readonly #env: Readonly<NodeJS.ProcessEnv>;
  readonly #timeoutMs: number;
  readonly #maxReadBytes: number;
  readonly #maxOutputBytes: number;
  readonly #useMacSeatbelt: boolean;
  readonly #log: SkydiveDelegationLogger | undefined;
  readonly #spawnPi: BundledPiRpcSpawn;
  readonly #cdpExecutor: PlaywrightCdpLoopbackExecutor | undefined;
  readonly #connectedAppExecutor: ConnectedAppLoopbackExecutor | undefined;
  readonly #activeAborts = new Set<AbortController>();
  #stopped = false;

  constructor(options: SkydiveDelegationBridgeOptions = {}) {
    this.#computerToolsDir = options.computerToolsDir;
    this.#platform = options.platform ?? process.platform;
    this.#env = options.env ?? process.env;
    this.#timeoutMs = Math.max(
      500,
      Math.min(
        120_000,
        options.timeoutMs ?? DEFAULT_DELEGATION_EXEC_TIMEOUT_MS,
      ),
    );
    this.#maxReadBytes = Math.max(
      1_024,
      Math.min(1_048_576, options.maxReadBytes ?? DEFAULT_MAX_FILE_READ_BYTES),
    );
    this.#maxOutputBytes = Math.max(
      1_024,
      Math.min(524_288, options.maxOutputBytes ?? DEFAULT_MAX_RPC_OUTPUT_BYTES),
    );
    this.#useMacSeatbelt =
      options.useMacSeatbelt ??
      (this.#platform === "darwin" &&
        options.spawnPi === undefined &&
        existsSync(MAC_SANDBOX_EXEC_BIN));
    this.#log = options.log;
    this.#spawnPi =
      options.spawnPi ??
      ((cmd, args, opts) =>
        spawn(cmd, [...args], { ...opts, windowsHide: true }));
    this.#cdpExecutor = options.cdpExecutor;
    this.#connectedAppExecutor = options.connectedAppExecutor;
  }

  stop(): void {
    this.#stopped = true;
    this.cancelActive();
  }

  cancelActive(): void {
    for (const controller of [...this.#activeAborts]) {
      controller.abort();
    }
    this.#activeAborts.clear();
  }

  async execute(
    authorized: DelegationRequest,
    context: {
      readonly resolvedPiTools: readonly string[];
      readonly grantedWorkspaceRoots: readonly string[];
    },
  ): Promise<DelegationExecutionResult> {
    const startedAt = Date.now();
    if (this.#stopped) {
      return {
        ok: false,
        requestId: authorized.requestId,
        tier: authorized.tier,
        rejectionCode: "TIER_UNAVAILABLE",
        error: "Delegation bridge is stopped",
        durationMs: 0,
      };
    }

    const canonicalRoots = canonicalizeGrantedRoots(
      context.grantedWorkspaceRoots,
    );
    const op = authorized.operation;

    switch (op.kind) {
      case "workspace_file_read": {
        let linfo;
        try {
          linfo = lstatSync(op.filePath);
        } catch {
          return {
            ok: false,
            requestId: authorized.requestId,
            tier: authorized.tier,
            rejectionCode: "EXECUTION_FAILED",
            error: "Target file does not exist",
            durationMs: Math.max(0, Date.now() - startedAt),
          };
        }
        if (linfo.isSymbolicLink()) {
          const realTarget = resolveExistingPathWithinGrants(
            op.filePath,
            canonicalRoots,
          );
          if (!realTarget) {
            return {
              ok: false,
              requestId: authorized.requestId,
              tier: authorized.tier,
              rejectionCode: "TARGET_OUTSIDE_GRANTED_WORKSPACE",
              error: "Symlink target resolves outside granted workspace roots",
              durationMs: Math.max(0, Date.now() - startedAt),
            };
          }
        }
        const realFile = resolveExistingPathWithinGrants(
          op.filePath,
          canonicalRoots,
        );
        if (!realFile) {
          return {
            ok: false,
            requestId: authorized.requestId,
            tier: authorized.tier,
            rejectionCode: "TARGET_OUTSIDE_GRANTED_WORKSPACE",
            error: "Resolved file path is outside granted workspace roots",
            durationMs: Math.max(0, Date.now() - startedAt),
          };
        }
        let fd: number | undefined;
        try {
          fd = openSync(realFile, "r");
          const finfo = fstatSync(fd);
          if (!finfo.isFile()) {
            return {
              ok: false,
              requestId: authorized.requestId,
              tier: authorized.tier,
              rejectionCode: "INVALID_TARGET_RESOURCE",
              error: "Target path is not a regular file",
              durationMs: Math.max(0, Date.now() - startedAt),
            };
          }
          const cap = Math.min(
            this.#maxReadBytes,
            Math.max(1, op.maxBytes ?? this.#maxReadBytes),
          );
          const toRead = Math.min(cap, finfo.size);
          const buf = Buffer.alloc(toRead);
          const bytesRead = toRead > 0 ? readSync(fd, buf, 0, toRead, 0) : 0;
          return {
            ok: true,
            requestId: authorized.requestId,
            tier: authorized.tier,
            output: buf.subarray(0, bytesRead).toString("utf8"),
            durationMs: Math.max(0, Date.now() - startedAt),
          };
        } catch (error) {
          return {
            ok: false,
            requestId: authorized.requestId,
            tier: authorized.tier,
            rejectionCode: "EXECUTION_FAILED",
            error: error instanceof Error ? error.message : String(error),
            durationMs: Math.max(0, Date.now() - startedAt),
          };
        } finally {
          if (fd !== undefined) {
            try {
              closeSync(fd);
            } catch {
              // Ignore close errors.
            }
          }
        }
      }

      case "workspace_file_write": {
        const canonicalDest = resolveWritableFileWithinGrants(
          op.filePath,
          canonicalRoots,
        );
        if (!canonicalDest) {
          return {
            ok: false,
            requestId: authorized.requestId,
            tier: authorized.tier,
            rejectionCode: "TARGET_OUTSIDE_GRANTED_WORKSPACE",
            error:
              "Destination file or symlink target is outside granted workspace roots",
            durationMs: Math.max(0, Date.now() - startedAt),
          };
        }
        const parentDir = path.dirname(canonicalDest);
        const tmpPath = path.join(
          parentDir,
          `.skydive-write-${randomBytes(8).toString("hex")}.tmp`,
        );
        try {
          mkdirSync(parentDir, { recursive: true });
          writeFileSync(tmpPath, op.content, {
            encoding: "utf8",
            mode: 0o600,
            flag: "wx",
          });
          renameSync(tmpPath, canonicalDest);
          return {
            ok: true,
            requestId: authorized.requestId,
            tier: authorized.tier,
            output: `Wrote ${Buffer.byteLength(op.content, "utf8")} bytes`,
            durationMs: Math.max(0, Date.now() - startedAt),
          };
        } catch (error) {
          try {
            rmSync(tmpPath, { force: true });
          } catch {
            // Ignore temp cleanup failure.
          }
          return {
            ok: false,
            requestId: authorized.requestId,
            tier: authorized.tier,
            rejectionCode: "EXECUTION_FAILED",
            error: error instanceof Error ? error.message : String(error),
            durationMs: Math.max(0, Date.now() - startedAt),
          };
        }
      }

      case "pi_rpc_task": {
        const canonicalCwd = resolveExistingPathWithinGrants(
          op.cwd,
          canonicalRoots,
        );
        if (!canonicalCwd) {
          return {
            ok: false,
            requestId: authorized.requestId,
            tier: authorized.tier,
            rejectionCode: "TARGET_OUTSIDE_GRANTED_WORKSPACE",
            error: "Resolved cwd is outside granted workspace roots",
            durationMs: Math.max(0, Date.now() - startedAt),
          };
        }
        try {
          if (!statSync(canonicalCwd).isDirectory()) {
            return {
              ok: false,
              requestId: authorized.requestId,
              tier: authorized.tier,
              rejectionCode: "INVALID_TARGET_RESOURCE",
              error: "pi_rpc_task cwd must be an existing directory",
              durationMs: Math.max(0, Date.now() - startedAt),
            };
          }
        } catch {
          return {
            ok: false,
            requestId: authorized.requestId,
            tier: authorized.tier,
            rejectionCode: "INVALID_TARGET_RESOURCE",
            error: "pi_rpc_task cwd is inaccessible",
            durationMs: Math.max(0, Date.now() - startedAt),
          };
        }

        if (context.resolvedPiTools.length === 0) {
          return {
            ok: false,
            requestId: authorized.requestId,
            tier: authorized.tier,
            rejectionCode: "SCOPE_TIER_MISMATCH",
            error: "No Pi tools resolved for authorized tool scopes",
            durationMs: Math.max(0, Date.now() - startedAt),
          };
        }

        const toolsRoot =
          typeof this.#computerToolsDir === "function"
            ? this.#computerToolsDir()
            : this.#computerToolsDir;
        if (!toolsRoot) {
          return {
            ok: false,
            requestId: authorized.requestId,
            tier: authorized.tier,
            rejectionCode: "TIER_UNAVAILABLE",
            error: "Bundled computer-tools directory is not configured",
            durationMs: Math.max(0, Date.now() - startedAt),
          };
        }
        const piBinary = path.join(
          toolsRoot,
          "bin",
          this.#platform === "win32" ? "pi.exe" : "pi",
        );
        if (!existsSync(piBinary)) {
          return {
            ok: false,
            requestId: authorized.requestId,
            tier: authorized.tier,
            rejectionCode: "TIER_UNAVAILABLE",
            error: `Bundled Pi executable not found at ${piBinary}`,
            durationMs: Math.max(0, Date.now() - startedAt),
          };
        }

        const osSandboxAvailable =
          this.#useMacSeatbelt &&
          this.#platform === "darwin" &&
          existsSync(MAC_SANDBOX_EXEC_BIN);
        if (
          authorized.allowedToolScopes.includes("shell.exec") &&
          !osSandboxAvailable
        ) {
          return {
            ok: false,
            requestId: authorized.requestId,
            tier: authorized.tier,
            rejectionCode: "TIER_UNAVAILABLE",
            error:
              "OS kernel filesystem sandbox is required for shell.exec delegation",
            durationMs: Math.max(0, Date.now() - startedAt),
          };
        }

        const allowWorkspaceWrite =
          authorized.allowedToolScopes.includes("fs.write") ||
          authorized.allowedToolScopes.includes("shell.exec");

        return await this.#runBundledPiRpc({
          piBinary,
          toolsRoot,
          canonicalGrantedRoots: canonicalRoots,
          allowWorkspaceWrite,
          cwd: canonicalCwd,
          allowedTools: context.resolvedPiTools,
          toolsCsv: context.resolvedPiTools.join(","),
          requestId: authorized.requestId,
          prompt: op.prompt,
          startedAt,
        });
      }

      case "playwright_cdp_query": {
        if (!this.#cdpExecutor) {
          return {
            ok: false,
            requestId: authorized.requestId,
            tier: authorized.tier,
            rejectionCode: "TIER_UNAVAILABLE",
            error: "Playwright-CDP loopback executor is not attached",
            durationMs: Math.max(0, Date.now() - startedAt),
          };
        }
        return await this.#runLoopbackCall(authorized, startedAt, (signal) =>
          this.#cdpExecutor!(op, signal),
        );
      }

      case "connected_app_call": {
        if (!this.#connectedAppExecutor) {
          return {
            ok: false,
            requestId: authorized.requestId,
            tier: authorized.tier,
            rejectionCode: "TIER_UNAVAILABLE",
            error: "Connected-App loopback executor is not attached",
            durationMs: Math.max(0, Date.now() - startedAt),
          };
        }
        return await this.#runLoopbackCall(authorized, startedAt, (signal) =>
          this.#connectedAppExecutor!(op, signal),
        );
      }
    }
  }

  async #runLoopbackCall(
    authorized: DelegationRequest,
    startedAt: number,
    fn: (signal: AbortSignal) => Promise<string>,
  ): Promise<DelegationExecutionResult> {
    const abort = new AbortController();
    this.#activeAborts.add(abort);
    const timer = setTimeout(() => abort.abort(), this.#timeoutMs);
    timer.unref?.();
    try {
      const output = await fn(abort.signal);
      return {
        ok: true,
        requestId: authorized.requestId,
        tier: authorized.tier,
        output: output.slice(0, this.#maxOutputBytes),
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    } catch (error) {
      const timedOut = abort.signal.aborted;
      return {
        ok: false,
        requestId: authorized.requestId,
        tier: authorized.tier,
        rejectionCode: timedOut ? "EXECUTION_TIMEOUT" : "EXECUTION_FAILED",
        error: error instanceof Error ? error.message : String(error),
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    } finally {
      clearTimeout(timer);
      this.#activeAborts.delete(abort);
    }
  }

  async #runBundledPiRpc(params: {
    readonly piBinary: string;
    readonly toolsRoot: string;
    readonly canonicalGrantedRoots: readonly string[];
    readonly allowWorkspaceWrite: boolean;
    readonly cwd: string;
    readonly allowedTools: readonly string[];
    readonly toolsCsv: string;
    readonly requestId: string;
    readonly prompt: string;
    readonly startedAt: number;
  }): Promise<DelegationExecutionResult> {
    const abort = new AbortController();
    this.#activeAborts.add(abort);
    const scratchDir = mkdtempSync(path.join(os.tmpdir(), "skydive-pi-sbx-"));
    const guardDir = mkdtempSync(path.join(os.tmpdir(), "skydive-pi-grd-"));
    const useSeatbelt =
      this.#useMacSeatbelt &&
      this.#platform === "darwin" &&
      existsSync(MAC_SANDBOX_EXEC_BIN);
    const guardExtensionPath = path.join(guardDir, "pi-grant-guard.mjs");
    writeFileSync(
      guardExtensionPath,
      buildPiGrantGuardExtensionSource({
        canonicalGrantedRoots: params.canonicalGrantedRoots,
        defaultCwd: params.cwd,
        allowedTools: params.allowedTools,
        allowWorkspaceWrite: params.allowWorkspaceWrite,
        osSandboxActive: useSeatbelt,
      }),
      { encoding: "utf8", mode: 0o444 },
    );

    return await new Promise<DelegationExecutionResult>((resolve) => {
      let settled = false;
      let outputText = "";
      let stderrTail = "";
      let child: ChildProcess | undefined;
      let rl: ReturnType<typeof createInterface> | undefined;

      const cleanupScratch = (): void => {
        try {
          chmodSync(guardExtensionPath, 0o600);
        } catch {
          // Ignore chmod races.
        }
        try {
          rmSync(guardDir, { recursive: true, force: true });
        } catch {
          // Ignore guard cleanup races.
        }
        try {
          rmSync(scratchDir, { recursive: true, force: true });
        } catch {
          // Ignore scratch cleanup races.
        }
      };

      const terminateChild = (): void => {
        if (
          !child ||
          child.pid === undefined ||
          child.exitCode !== null ||
          child.signalCode !== null
        ) {
          return;
        }
        const pid = child.pid;
        if (this.#platform === "win32") {
          const systemRoot =
            this.#env.SystemRoot ?? this.#env.WINDIR ?? "C:\\Windows";
          const killSpec = windowsTreeTermination(
            {
              pid,
              exitCode: child.exitCode,
              signalCode: child.signalCode,
            },
            systemRoot,
          );
          if (killSpec) {
            try {
              spawn(killSpec.command, [...killSpec.args], {
                stdio: "ignore",
                windowsHide: true,
              }).unref();
              return;
            } catch {
              // Fall back to direct kill below.
            }
          }
          child.kill();
          return;
        }
        killPosixProcessTree(pid, "SIGTERM");
        const killTimer = setTimeout(() => {
          if (child && child.exitCode === null && child.signalCode === null) {
            killPosixProcessTree(pid, "SIGKILL");
          }
        }, 750);
        killTimer.unref?.();
      };

      const finish = (result: DelegationExecutionResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        abort.signal.removeEventListener("abort", onAbort);
        this.#activeAborts.delete(abort);
        rl?.close();
        rl = undefined;
        terminateChild();
        cleanupScratch();
        resolve(result);
      };

      const onAbort = (): void => {
        finish({
          ok: false,
          requestId: params.requestId,
          tier: "pi",
          rejectionCode: "EXECUTION_TIMEOUT",
          error: "Bundled Pi RPC task timed out or was cancelled",
          durationMs: Math.max(0, Date.now() - params.startedAt),
        });
      };
      abort.signal.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => abort.abort(), this.#timeoutMs);
      timer.unref?.();

      const piArgs = [
        "--mode",
        "rpc",
        "--no-session",
        "--no-extensions",
        "--no-mcp",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--extension",
        guardExtensionPath,
        "--tools",
        params.toolsCsv,
      ];
      const spawnCommand = useSeatbelt ? MAC_SANDBOX_EXEC_BIN : params.piBinary;
      const spawnArgs = useSeatbelt
        ? [
            "-p",
            buildMacSeatbeltProfile({
              canonicalGrantedRoots: params.canonicalGrantedRoots,
              toolsRoot: params.toolsRoot,
              guardDir,
              scratchDir,
              allowWorkspaceWrite: params.allowWorkspaceWrite,
            }),
            params.piBinary,
            ...piArgs,
          ]
        : piArgs;

      try {
        child = this.#spawnPi(spawnCommand, spawnArgs, {
          cwd: params.cwd,
          env: sanitizeDelegatedChildEnv(this.#env, scratchDir),
          stdio: ["pipe", "pipe", "pipe"],
          detached: this.#platform !== "win32",
          windowsHide: true,
        });
      } catch (error) {
        finish({
          ok: false,
          requestId: params.requestId,
          tier: "pi",
          rejectionCode: "EXECUTION_FAILED",
          error: error instanceof Error ? error.message : String(error),
          durationMs: Math.max(0, Date.now() - params.startedAt),
        });
        return;
      }

      rl = child.stdout ? createInterface({ input: child.stdout }) : undefined;

      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-1_200);
      });

      child.once("error", (error) => {
        finish({
          ok: false,
          requestId: params.requestId,
          tier: "pi",
          rejectionCode: "EXECUTION_FAILED",
          error: error.message,
          durationMs: Math.max(0, Date.now() - params.startedAt),
        });
      });

      child.once("close", (code) => {
        if (settled) return;
        if (code === 0 && outputText.length > 0) {
          finish({
            ok: true,
            requestId: params.requestId,
            tier: "pi",
            output: outputText,
            durationMs: Math.max(0, Date.now() - params.startedAt),
          });
          return;
        }
        finish({
          ok: false,
          requestId: params.requestId,
          tier: "pi",
          rejectionCode: "EXECUTION_FAILED",
          error: `Bundled Pi exited before completing RPC response (code=${String(code)})${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
          durationMs: Math.max(0, Date.now() - params.startedAt),
        });
      });

      rl?.on("line", (line) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        if (
          msg.type === "response" &&
          msg.id === params.requestId &&
          msg.success === false
        ) {
          finish({
            ok: false,
            requestId: params.requestId,
            tier: "pi",
            rejectionCode: "EXECUTION_FAILED",
            error:
              typeof msg.error === "string"
                ? msg.error
                : "Pi RPC rejected prompt command",
            durationMs: Math.max(0, Date.now() - params.startedAt),
          });
          return;
        }
        if (msg.type === "message_update") {
          const assistantEvent = msg.assistantMessageEvent as
            | { readonly type?: string; readonly delta?: string }
            | undefined;
          if (
            assistantEvent?.type === "text_delta" &&
            typeof assistantEvent.delta === "string" &&
            outputText.length < this.#maxOutputBytes
          ) {
            outputText = (outputText + assistantEvent.delta).slice(
              0,
              this.#maxOutputBytes,
            );
          }
          return;
        }
        if (msg.type === "agent_end") {
          if (outputText.length === 0 && Array.isArray(msg.messages)) {
            for (const item of msg.messages as Array<Record<string, unknown>>) {
              if (
                item?.role === "assistant" &&
                typeof item.content === "string"
              ) {
                outputText = item.content.slice(0, this.#maxOutputBytes);
              } else if (
                item?.role === "assistant" &&
                Array.isArray(item.content)
              ) {
                for (const block of item.content as Array<
                  Record<string, unknown>
                >) {
                  if (
                    block?.type === "text" &&
                    typeof block.text === "string"
                  ) {
                    outputText = (outputText + block.text).slice(
                      0,
                      this.#maxOutputBytes,
                    );
                  }
                }
              }
            }
          }
          this.#log?.info("skydive.delegation.pi_completed", {
            request_id: params.requestId,
            tools: params.toolsCsv,
            output_chars: outputText.length,
          });
          finish({
            ok: true,
            requestId: params.requestId,
            tier: "pi",
            output: outputText,
            durationMs: Math.max(0, Date.now() - params.startedAt),
          });
        }
      });

      child.stdin?.on("error", () => {});
      child.stdin?.write(
        `${JSON.stringify({
          id: params.requestId,
          type: "prompt",
          message: params.prompt,
        })}\n`,
      );
    });
  }
}
