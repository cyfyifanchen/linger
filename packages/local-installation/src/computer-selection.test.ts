import { markProfile } from "./test-support/runtime-profile.js";
import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { initializeInstance } from "./instance.js";
import { writeSetupChoice } from "./setup-selection.js";
import { connectComputer } from "./computer.js";
import { runLocalmodels } from "./localmodels-tool.js";
vi.mock("./localmodels-tool.js", () => ({
  // This distribution ships no localmodels tool.
  pinnedToolSource: () => undefined,
  localmodelsStateDirectory: (home: string) =>
    path.join(home, "runtime", "localmodels", "state"),
  runLocalmodels: vi.fn(),
}));
vi.mock("./process.js", async (original) => {
  const actual = await original<typeof import("./process.js")>();
  const { withComputerFixture } = await import("./test-support/computer.js");
  return { ...actual, runProcess: withComputerFixture(actual.runProcess) };
});
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
it("binds selected Codex argv and environment while an unsupported unselected global Claude is present", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "computer-selection-"));
  roots.push(root);
  const computer = path.join(root, "computer");
  const calls = path.join(root, "calls.jsonl");
  const codex = path.join(root, "codex"),
    claude = path.join(root, "claude-2.0.24");
  await writeFile(codex, "fixture");
  await writeFile(claude, "unsupported global Claude");
  vi.stubEnv("LINGER_CLAUDE_PATH", claude);
  vi.stubEnv("LINGER_PI_PATH", "/unselected/pi");
  vi.stubEnv("LINGER_ANTIGRAVITY_PATH", path.join(root, "agy"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", "/unselected/claude-profile");
  vi.stubEnv("LINGER_CODEX_PATH", codex);
  const profile = path.join(root, "runtime", "harness", "runtime", "codex");
  await mkdir(profile, { recursive: true });
  await writeFile(path.join(profile, "auth.json"), "{}", { mode: 0o600 });
  await markProfile(profile, ["auth.json"]);
  await writeFile(
    computer,
    `#!${process.execPath}\nconst fs=require('fs');const args=process.argv.slice(2),env=process.env;fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify({args,claude:env.LINGER_CLAUDE_PATH,pi:env.LINGER_PI_PATH,antigravity:env.LINGER_ANTIGRAVITY_PATH,claudeProfile:env.CLAUDE_CONFIG_DIR,codex:env.LINGER_CODEX_PATH,codexProfile:env.CODEX_HOME})+'\\n');if(args[0]==='login'){if(args.includes('--claude-path')||env.LINGER_CLAUDE_PATH||env.LINGER_PI_PATH)process.exit(9);fs.writeFileSync(args[args.indexOf('--config')+1],'{}');}if(args[0]==='daemon'&&args[1]==='status')console.log(JSON.stringify({daemon:{state:'running',reconciled: true, gateway_state:'connected',active_operations:0},runtimes:[{type:'codex',status:'ready'}]}));\n`,
    { mode: 0o700 },
  );
  const instance = await initializeInstance({
    home: root,
    name: "selected",
    computerExecutable: computer,
  });
  await writeSetupChoice(instance, "codex");
  const result = await connectComputer(instance, {
    interactive: false,
    authorize: async () => path.join(root, "enrollment.token"),
  });
  expect(result.state).toBe("ready");
  const records = (await readFile(calls, "utf8"))
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as {
          args: string[];
          claude?: string;
          pi?: string;
          antigravity?: string;
          claudeProfile?: string;
          codex?: string;
          codexProfile?: string;
        },
    );
  expect(records.find((row) => row.args[0] === "login")?.args).toContain(
    "--codex-path",
  );
  for (const row of records) {
    expect(row.args).not.toContain("--claude-path");
    expect(row.claude).toBeUndefined();
    expect(row.pi).toBeUndefined();
    expect(row.antigravity).toBeUndefined();
    expect(row.claudeProfile).toBeUndefined();
    expect(row.codex).toBe(codex);
    expect(row.codexProfile).toBe(profile);
  }
  expect(runLocalmodels).not.toHaveBeenCalled();
});
