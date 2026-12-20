import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { windowsPrivatePath } from "@linger/local-installation/windows-private";
import { afterEach, describe, expect, it } from "vitest";

import {
  createV2DatabaseBackupHooks,
  redactDatabaseSecrets,
  resolveDatabaseConnection,
  resolvePostgresTool,
  type PostgresExecFn,
} from "./v2-db-backup.js";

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

interface LogEntry {
  level: "info" | "warn" | "error";
  event: string;
  fields: Record<string, unknown>;
}

function makeTestLog() {
  const entries: LogEntry[] = [];
  return {
    entries,
    logger: {
      info: (event: string, fields: Record<string, unknown>) =>
        entries.push({ level: "info", event, fields }),
      warn: (event: string, fields: Record<string, unknown>) =>
        entries.push({ level: "warn", event, fields }),
      error: (event: string, fields: Record<string, unknown>) =>
        entries.push({ level: "error", event, fields }),
    },
  };
}

async function seedLocalInstance(
  home: string,
  options: { port?: number; servicesEnv?: string } = {},
): Promise<void> {
  const instanceDir = path.join(home, "instances", "desktop");
  await mkdir(instanceDir, { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(instanceDir, "instance.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        name: "desktop",
        mode: "source-native",
        root: instanceDir,
        port: 3000,
        source: {
          repo: path.join(home, "source"),
          ports: {
            web: 3000,
            teamhub: 8080,
            nodeServices: 8081,
            document: 8082,
            postgres: options.port ?? 54321,
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  await writeFile(
    path.join(instanceDir, "services.env"),
    options.servicesEnv ??
      "# Generated instance secrets\nLINGER_POSTGRES_PASSWORD='super-secret-pg-pass'\nLINGER_SECRET_SEED=abc\n",
    "utf8",
  );
}

describe("v2-db-backup helpers", () => {
  it("resolves DB config from <home>/instances/desktop/{instance.json,services.env} when TEAMHUB_DATABASE_URL is unset", async () => {
    const home = await makeTempDir("linger-db-conn-");
    await seedLocalInstance(home, {
      port: 55432,
      servicesEnv:
        '# comment line\nLINGER_POSTGRES_PASSWORD="quoted-secret-123"\nOTHER=1\n',
    });

    const conn = await resolveDatabaseConnection({ home, env: {} });
    expect(conn).toEqual({
      source: "local-instance",
      args: [
        "--host",
        "127.0.0.1",
        "--port",
        "55432",
        "--username",
        "simplexai",
        "--dbname",
        "simplexai",
      ],
      password: "quoted-secret-123",
      sslmode: "disable",
    });
    expect(conn?.args.join(" ")).not.toContain("quoted-secret-123");
  });

  it("extracts password from TEAMHUB_DATABASE_URL into PGPASSWORD and strips it from argv", async () => {
    const home = await makeTempDir("linger-db-envurl-");
    const conn = await resolveDatabaseConnection({
      home,
      env: {
        TEAMHUB_DATABASE_URL:
          "postgres://simplexai:my%2Fsecret%40pass@127.0.0.1:54399/simplexai?sslmode=disable",
      },
    });
    expect(conn).toEqual({
      source: "env",
      args: [
        "--dbname",
        "postgres://simplexai@127.0.0.1:54399/simplexai?sslmode=disable",
      ],
      password: "my/secret@pass",
    });
    expect(conn?.args.join(" ")).not.toContain("my/secret@pass");
    expect(conn?.args.join(" ")).not.toContain("my%2Fsecret%40pass");
  });

  it("discovers bundled pg_dump/pg_restore and sets LD_LIBRARY_PATH / DYLD_LIBRARY_PATH / Windows PATH", async () => {
    const home = await makeTempDir("linger-pg-tools-");
    const installerDir = path.join(home, "installer");
    const sha = "a".repeat(64);

    // Linux bundled postgres in tools/native/components/<sha>/
    const linuxPgRoot = path.join(home, "tools", "native", "components", sha);
    await mkdir(path.join(linuxPgRoot, "bin"), { recursive: true });
    await mkdir(path.join(linuxPgRoot, "lib"), { recursive: true });
    await writeFile(path.join(linuxPgRoot, "bin", "pg_dump"), "", "utf8");
    await writeFile(path.join(linuxPgRoot, "bin", "pg_restore"), "", "utf8");
    await mkdir(installerDir, { recursive: true });
    await writeFile(
      path.join(installerDir, "distribution.json"),
      JSON.stringify({
        platform: "linux",
        arch: "x64",
        nativeSources: [{ target: "linux-x64", sha256: sha }],
      }),
      "utf8",
    );

    const linuxDump = resolvePostgresTool("pg_dump", {
      home,
      installerDirectory: installerDir,
      platform: "linux",
      arch: "x64",
      env: { LD_LIBRARY_PATH: "/existing/lib" },
    });
    expect(linuxDump.source).toBe("bundled");
    expect(linuxDump.executable).toBe(path.join(linuxPgRoot, "bin", "pg_dump"));
    expect(linuxDump.env.LD_LIBRARY_PATH).toBe(
      `${path.join(linuxPgRoot, "lib")}:/existing/lib`,
    );

    // macOS bundled postgres via scan with DYLD_LIBRARY_PATH
    const macRestore = resolvePostgresTool("pg_restore", {
      home,
      platform: "darwin",
      arch: "arm64",
      env: { DYLD_LIBRARY_PATH: "/opt/lib" },
    });
    expect(macRestore.source).toBe("bundled");
    expect(macRestore.executable).toBe(
      path.join(linuxPgRoot, "bin", "pg_restore"),
    );
    expect(macRestore.env.DYLD_LIBRARY_PATH).toBe(
      `${path.join(linuxPgRoot, "lib")}:/opt/lib`,
    );

    // Windows bundled postgres prefers <sha>-utf8 and normalizes case-insensitive Path -> PATH
    const winPgRoot = path.join(
      home,
      "tools",
      "native",
      "components",
      `${sha}-utf8`,
    );
    await mkdir(path.join(winPgRoot, "bin"), { recursive: true });
    await mkdir(path.join(winPgRoot, "lib"), { recursive: true });
    await writeFile(path.join(winPgRoot, "bin", "pg_dump.exe"), "", "utf8");
    const winDump = resolvePostgresTool("pg_dump", {
      home,
      platform: "win32",
      arch: "x64",
      env: { Path: "C:\\Windows\\System32" },
    });
    expect(winDump.source).toBe("bundled");
    expect(winDump.executable).toBe(path.join(winPgRoot, "bin", "pg_dump.exe"));
    expect(winDump.env.Path).toBeUndefined();
    expect(winDump.env.PATH).toBe(
      `${path.join(winPgRoot, "bin")};${path.join(winPgRoot, "lib")};C:\\Windows\\System32`,
    );

    // Explicit env override wins over bundled binaries
    const envOverride = resolvePostgresTool("pg_dump", {
      home,
      platform: "linux",
      arch: "x64",
      env: { LINGER_PG_DUMP_BIN: "/custom/bin/pg_dump" },
    });
    expect(envOverride.source).toBe("env");
    expect(envOverride.executable).toBe("/custom/bin/pg_dump");

    // Packaged resourcesPath discovery works when tools/native/components is empty
    const emptyHome = await makeTempDir("linger-pg-empty-home-");
    const resourcesPath = await makeTempDir("linger-pg-resources-");
    await mkdir(path.join(resourcesPath, "postgres", "bin"), {
      recursive: true,
    });
    await mkdir(path.join(resourcesPath, "postgres", "lib"), {
      recursive: true,
    });
    await writeFile(
      path.join(resourcesPath, "postgres", "bin", "pg_restore"),
      "",
      "utf8",
    );
    const resRestore = resolvePostgresTool("pg_restore", {
      home: emptyHome,
      resourcesPath,
      platform: "linux",
      arch: "x64",
      env: {},
    });
    expect(resRestore.source).toBe("bundled");
    expect(resRestore.executable).toBe(
      path.join(resourcesPath, "postgres", "bin", "pg_restore"),
    );
    expect(resRestore.env.LD_LIBRARY_PATH).toBe(
      path.join(resourcesPath, "postgres", "lib"),
    );

    // Falls back to system PATH when nothing is bundled
    const fallback = resolvePostgresTool("pg_dump", {
      home: emptyHome,
      platform: "linux",
      arch: "x64",
      env: {},
    });
    expect(fallback.source).toBe("path");
    expect(fallback.executable).toBe("pg_dump");
  });

  it("creates private 0o700 backups dir and 0o600 dump file, passes PGPASSWORD only via env, and follows custom install home lazily", async () => {
    const defaultHome = await makeTempDir("linger-db-default-home-");
    const customHome = await makeTempDir("linger-db-custom-home-");
    await seedLocalInstance(customHome, { port: 54888 });

    const pgRoot = path.join(
      customHome,
      "tools",
      "native",
      "components",
      "b".repeat(64),
    );
    await mkdir(path.join(pgRoot, "bin"), { recursive: true });
    await mkdir(path.join(pgRoot, "lib"), { recursive: true });
    await writeFile(path.join(pgRoot, "bin", "pg_dump"), "", "utf8");
    await writeFile(path.join(pgRoot, "bin", "pg_restore"), "", "utf8");
    await writeFile(path.join(pgRoot, "bin", "psql"), "", "utf8");

    let activeHome = defaultHome;
    const { entries, logger } = makeTestLog();
    const calls: Array<{
      file: string;
      args: readonly string[];
      env: NodeJS.ProcessEnv;
      input?: string;
    }> = [];
    const mockExec: PostgresExecFn = async (file, args, opts) => {
      calls.push({ file, args, env: opts.env, input: opts.input });
      const fileIdx = args.indexOf("--file");
      if (fileIdx >= 0 && args[fileIdx + 1] && args[fileIdx + 1] !== "-") {
        if (process.platform === "win32")
          await windowsPrivatePath(args[fileIdx + 1]!, "file");
        await writeFile(args[fileIdx + 1]!, "PGDMP-TEST-DATA", "utf8");
        if (process.platform !== "win32") {
          // Simulate a looser umask to verify backupDatabase tightens mode back to 0o600.
          await chmod(args[fileIdx + 1]!, 0o644);
        }
      }
      if (args.includes("--file") && args[args.indexOf("--file") + 1] === "-") {
        return { stdout: "CREATE TABLE restored_ok (id int);\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };

    const hooks = createV2DatabaseBackupHooks({
      getHome: () => activeHome,
      log: logger,
      platform: process.platform === "win32" ? "win32" : "linux",
      arch: "x64",
      env: {},
      exec: mockExec,
    });

    // Switch to custom install location after hook creation (mirrors Setup choosing custom home).
    activeHome = customHome;
    const relBackup = await hooks.backupDatabase("0.1.11-v2test.3");
    expect(relBackup).toBe(
      "instances/desktop/backups/pre-0.1.11-v2test.3.dump",
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.file).toBe(path.join(pgRoot, "bin", "pg_dump"));
    expect(calls[0]?.args).toEqual([
      "--format=custom",
      "--file",
      expect.any(String),
      "--host",
      "127.0.0.1",
      "--port",
      "54888",
      "--username",
      "simplexai",
      "--dbname",
      "simplexai",
    ]);
    expect(calls[0]?.args.join(" ")).not.toContain("super-secret-pg-pass");
    expect(calls[0]?.env.PGPASSWORD).toBe("super-secret-pg-pass");
    expect(calls[0]?.env.PGSSLMODE).toBe("disable");
    expect(calls[0]?.env.LC_MESSAGES).toBe("C");

    const dumpAbsPath = path.join(customHome, relBackup!);
    const dumpTarget = calls[0]?.args[2];
    if (process.platform === "win32") {
      expect(dumpTarget).toContain(`${dumpAbsPath}.`);
      expect(dumpTarget).toMatch(/\.tmp$/);
    } else {
      expect(dumpTarget).toBe(dumpAbsPath);
    }

    if (process.platform !== "win32") {
      expect(calls[0]?.env.LD_LIBRARY_PATH).toBe(path.join(pgRoot, "lib"));
      const dirMode =
        (await stat(path.join(customHome, "instances/desktop/backups"))).mode &
        0o777;
      const fileMode =
        (
          await stat(
            path.join(
              customHome,
              "instances/desktop/backups/pre-0.1.11-v2test.3.dump",
            ),
          )
        ).mode & 0o777;
      expect(dirMode).toBe(0o700);
      expect(fileMode).toBe(0o600);
    } else {
      await windowsPrivatePath(path.dirname(dumpAbsPath), "directory");
      await windowsPrivatePath(dumpAbsPath, "file");
    }

    await hooks.restoreDatabase(relBackup!);
    expect(calls).toHaveLength(4);
    // 1. Validate archive BEFORE touching DB.
    expect(calls[1]?.file).toBe(path.join(pgRoot, "bin", "pg_restore"));
    expect(calls[1]?.args).toEqual(["--list", dumpAbsPath]);
    expect(calls[1]?.env.LC_MESSAGES).toBe("C");
    // 2. Render archive SQL to stdout.
    expect(calls[2]?.file).toBe(path.join(pgRoot, "bin", "pg_restore"));
    expect(calls[2]?.args).toEqual([
      "--no-owner",
      "--no-privileges",
      "--file",
      "-",
      dumpAbsPath,
    ]);
    // 3. Apply schema reset + SQL restore in ONE atomic psql transaction.
    expect(calls[3]?.file).toBe(path.join(pgRoot, "bin", "psql"));
    expect(calls[3]?.args).toEqual([
      "--single-transaction",
      "--set=ON_ERROR_STOP=1",
      "--no-psqlrc",
      "--host",
      "127.0.0.1",
      "--port",
      "54888",
      "--username",
      "simplexai",
      "--dbname",
      "simplexai",
    ]);
    expect(calls[3]?.input).toContain("DROP SCHEMA IF EXISTS");
    expect(calls[3]?.input).toContain("CREATE TABLE restored_ok");
    expect(calls[3]?.env.PGPASSWORD).toBe("super-secret-pg-pass");
    expect(calls[3]?.env.LC_MESSAGES).toBe("C");
    expect(
      entries.some((e) => e.event === "release_orchestrator.db_backed_up"),
    ).toBe(true);
    expect(
      entries.some((e) => e.event === "release_orchestrator.db_restored"),
    ).toBe(true);
  });

  it("skips backup and restore cleanly in Thin Client mode (no local instance)", async () => {
    const emptyHome = await makeTempDir("linger-db-thin-");
    const { entries, logger } = makeTestLog();
    let invoked = false;
    const hooks = createV2DatabaseBackupHooks({
      getHome: () => emptyHome,
      log: logger,
      env: {},
      exec: async () => {
        invoked = true;
        return { stdout: "", stderr: "" };
      },
    });

    expect(await hooks.backupDatabase("0.1.11-v2test.3")).toBeUndefined();
    await hooks.restoreDatabase(
      "instances/desktop/backups/pre-0.1.11-v2test.3.dump",
    );
    expect(invoked).toBe(false);
    expect(
      entries.some(
        (e) =>
          e.event ===
          "release_orchestrator.db_backup_skipped_no_local_instance",
      ),
    ).toBe(true);
    expect(
      entries.some(
        (e) =>
          e.event ===
          "release_orchestrator.db_restore_skipped_no_local_instance",
      ),
    ).toBe(true);
  });

  it("validates dump before touching psql, propagates errors strictly, and redacts secrets", async () => {
    const home = await makeTempDir("linger-db-errors-");
    await seedLocalInstance(home, { port: 54999 });
    const { logger } = makeTestLog();

    // 1. Corrupt or missing dump fails at `pg_restore --list` and NEVER invokes psql.
    const invalidCalls: string[] = [];
    const invalidDumpHooks = createV2DatabaseBackupHooks({
      getHome: () => home,
      log: logger,
      env: {},
      exec: async (file, args) => {
        invalidCalls.push(`${path.basename(file)} ${args[0] ?? ""}`);
        throw Object.assign(new Error("Command failed"), {
          code: 1,
          stderr:
            "pg_restore: error: input file does not appear to be a valid archive\n",
        });
      },
    });
    await expect(
      invalidDumpHooks.restoreDatabase(
        "instances/desktop/backups/corrupt.dump",
      ),
    ).rejects.toThrow("Database backup validation (pg_restore --list) failed");
    expect(invalidCalls).toEqual(["pg_restore --list"]);

    // 2. Exit 1 from pg_restore SQL extraction MUST reject before psql runs.
    let callIdx = 0;
    const strictHooks = createV2DatabaseBackupHooks({
      getHome: () => home,
      log: logger,
      env: {},
      exec: async () => {
        callIdx += 1;
        if (callIdx === 1) return { stdout: "TOC", stderr: "" }; // --list succeeds
        throw Object.assign(new Error("Command failed"), {
          code: 1,
          stderr:
            "pg_restore: error: could not execute query: ERROR: corrupt dump\npg_restore: warning: errors ignored on restore: 1\n",
        });
      },
    });
    await expect(
      strictHooks.restoreDatabase("instances/desktop/backups/pre-test.dump"),
    ).rejects.toThrow("Database restore (pg_restore) failed");

    // 3. psql failure inside single transaction rejects with redacted message (never leaking PGPASSWORD).
    let psqlFailIdx = 0;
    const failHooks = createV2DatabaseBackupHooks({
      getHome: () => home,
      log: logger,
      env: {},
      exec: async () => {
        psqlFailIdx += 1;
        if (psqlFailIdx <= 2) return { stdout: "SELECT 1;\n", stderr: "" };
        throw Object.assign(new Error("psql failed super-secret-pg-pass"), {
          code: "ENOENT",
          stderr:
            "fatal: password authentication failed for super-secret-pg-pass postgres://simplexai:super-secret-pg-pass@127.0.0.1:54999/simplexai",
        });
      },
    });
    let thrown = "";
    try {
      await failHooks.restoreDatabase(
        "instances/desktop/backups/pre-test.dump",
      );
    } catch (error) {
      thrown = error instanceof Error ? error.message : String(error);
    }
    expect(thrown).toContain("Database restore (psql) failed");
    expect(thrown).not.toContain("super-secret-pg-pass");
    expect(thrown).toContain("[redacted]");

    expect(
      redactDatabaseSecrets(
        "postgres://simplexai:top%20secret@127.0.0.1:5432/simplexai top secret",
        "top secret",
      ),
    ).toBe(
      "postgres://simplexai:[redacted]@127.0.0.1:5432/simplexai [redacted]",
    );
  });

  it.skipIf(process.platform === "win32")(
    "streams reset + pg_restore into one psql --single-transaction and aborts psql without EOF on mid-stream pg_restore failure",
    async () => {
      const home = await makeTempDir("linger-db-stream-");
      await seedLocalInstance(home, { port: 54998 });
      const { logger } = makeTestLog();
      const binDir = path.join(home, "stub-bin");
      await mkdir(binDir, { recursive: true });
      const dumpRel = "instances/desktop/backups/pre-stream.dump";
      const dumpAbs = path.join(home, dumpRel);
      await mkdir(path.dirname(dumpAbs), { recursive: true });
      await writeFile(dumpAbs, "PGDMP-STREAM", "utf8");

      const capturedFile = path.join(home, "psql-stdin.txt");
      const markerFile = path.join(home, "psql-eof.txt");
      const modeFile = path.join(home, "pg-restore-mode.txt");
      const psqlReadyFile = path.join(home, "psql-ready.txt");

      const pgRestoreStub = path.join(binDir, "pg_restore");
      const psqlStub = path.join(binDir, "psql");
      await writeFile(
        pgRestoreStub,
        `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("--list")) {
  process.stdout.write("1; TABLE public users\\n");
  process.exit(0);
}
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
process.stdout.write("CREATE TABLE users (id int);\\n");
if (mode === "fail") {
  const deadline = Date.now() + 5000;
  const failOncePsqlReady = () => {
    if (fs.existsSync(${JSON.stringify(psqlReadyFile)}) || Date.now() >= deadline) {
      process.stderr.write("pg_restore: error: unexpected end of archive\\n");
      process.exit(1);
    }
    setTimeout(failOncePsqlReady, 10);
  };
  failOncePsqlReady();
} else {
  process.stdout.write("INSERT INTO users VALUES (1);\\n");
  process.exit(0);
}
`,
        "utf8",
      );
      await writeFile(
        psqlStub,
        `#!${process.execPath}
const fs = require("node:fs");
let data = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { data += chunk; });
process.stdin.on("end", () => {
  fs.writeFileSync(${JSON.stringify(capturedFile)}, data, "utf8");
  fs.writeFileSync(${JSON.stringify(markerFile)}, "COMMITTED_EOF", "utf8");
  process.exit(0);
});
process.on("SIGTERM", () => {
  fs.writeFileSync(${JSON.stringify(markerFile)}, "ABORTED_SIGTERM", "utf8");
  process.exit(143);
});
fs.writeFileSync(${JSON.stringify(psqlReadyFile)}, "ready", "utf8");
`,
        "utf8",
      );
      await chmod(pgRestoreStub, 0o755);
      await chmod(psqlStub, 0o755);

      const hooks = createV2DatabaseBackupHooks({
        getHome: () => home,
        log: logger,
        env: {
          LINGER_PG_RESTORE_BIN: pgRestoreStub,
          LINGER_PSQL_BIN: psqlStub,
        },
      });

      // 1. Happy path: schema reset + full dump SQL flow into psql and commit cleanly on EOF.
      await writeFile(modeFile, "ok", "utf8");
      await hooks.restoreDatabase(dumpRel);
      const { readFile } = await import("node:fs/promises");
      expect(await readFile(markerFile, "utf8")).toBe("COMMITTED_EOF");
      const receivedSql = await readFile(capturedFile, "utf8");
      expect(receivedSql).toContain("DROP SCHEMA IF EXISTS");
      expect(receivedSql).toContain("CREATE TABLE users (id int);");
      expect(receivedSql).toContain("INSERT INTO users VALUES (1);");

      // 2. Mid-stream pg_restore failure: psql MUST be terminated instead of receiving EOF.
      await rm(markerFile, { force: true });
      await rm(psqlReadyFile, { force: true });
      await writeFile(modeFile, "fail", "utf8");
      await expect(hooks.restoreDatabase(dumpRel)).rejects.toThrow(
        "Database restore (pg_restore) failed: pg_restore: error: unexpected end of archive",
      );
      expect(await readFile(markerFile, "utf8")).toBe("ABORTED_SIGTERM");
    },
    15_000,
  );
});
