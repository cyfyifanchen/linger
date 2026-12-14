import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const allScopes = execFileSync(
  process.execPath,
  ["bin/linger-feishu-mcp.cjs", "--scopes"],
  { encoding: "utf8" },
);

async function start(t, login) {
  const scope =
    login === "ready"
      ? allScopes
      : login === "limited"
        ? "search:docs:read search:message"
        : "";
  const home = await mkdtemp(join(tmpdir(), "feishu-mcp-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, ".local", "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(bin, "lark-cli"),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") console.log("lark-cli test");
else if (args[0] === "auth") {
  if (${login === "unconfigured"}) process.exit(3);
  console.log(JSON.stringify({identities:{user:{available:${login !== "signed-out"},scope:${JSON.stringify(scope)}}}, private:"never expose"}));
}
else if (args[0] === "calendar") {
  console.error(JSON.stringify({error:{subtype:"not_configured",message:"never expose"}}));
  process.exitCode = 3;
} else console.log(JSON.stringify(args));
`,
    { mode: 0o700 },
  );
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["bin/linger-feishu-mcp.cjs"],
      env: { HOME: home },
    }),
  );
  t.after(() => client.close());
  return client;
}

for (const login of ["unconfigured", "signed-out", "no-scopes"]) {
  test(`the adapter reports ${login} without exposing any tools`, async (t) => {
    const client = await start(t, login);
    await assert.rejects(client.listTools(), {
      data: { code: "authentication_required" },
    });
    await assert.rejects(client.callTool({ name: "agenda", arguments: {} }), {
      code: -32601,
    });
  });
}

test("partial authorization exposes only fully granted operations", async (t) => {
  const client = await start(t, "limited");
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    "search_files",
    "status",
  ]);
  const denied = await client.callTool({
    name: "search_messages",
    arguments: { query: "test" },
  });
  assert.equal(denied.isError, true);
});

test("the packaged server only exposes scoped reads and never relays auth output", async (t) => {
  const client = await start(t, "ready");
  const { tools } = await client.listTools();
  assert.equal(tools.length, 7);
  assert.ok(tools.every((tool) => tool.annotations.readOnlyHint));
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const status = await call("status");
  assert.deepEqual(JSON.parse(status.content[0].text), {
    version: "lark-cli test",
    userAvailable: true,
  });
  const query = "--as=bot $(false)";
  const files = await call("search_files", { query });
  assert.deepEqual(JSON.parse(files.content[0].text), [
    "drive",
    "+search",
    "--query=" + query,
    "--page-size=10",
    "--as=user",
  ]);
  for (const [name, args] of [
    ["search_messages", { query: "memo", limit: 21 }],
    ["read_document", { doc: "file:///private/file" }],
    ["list_messages", { chat_id: "oc_test", as: "bot" }],
    ["search_people", { query: "" }],
  ])
    assert.equal((await call(name, args)).isError, true);
  const failure = await call("agenda");
  assert.equal(failure.isError, true);
  assert.match(failure.content[0].text, /not_configured/);
  assert.doesNotMatch(failure.content[0].text, /never expose/);
});

test("the login helper uses the installed Computer's home and sends secrets on stdin", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "login-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, ".linger/plugins/feishu-cli/bin");
  const cli = join(home, ".local/bin");
  await mkdir(bin, { recursive: true });
  await mkdir(cli, { recursive: true });
  for (const file of ["login.command", "linger-feishu-mcp.cjs"]) {
    await copyFile(join("bin", file), join(bin, file));
  }
  await writeFile(
    join(cli, "lark-cli"),
    `#!/bin/bash
set -eu
case "$1 $2" in
  'config init')
    [[ "$*" == "config init --brand feishu --app-id cli_test --app-secret-stdin" ]]
    read -r value
    [[ "$value" == "test-only-secret" ]]
    touch "$HOME/configured" ;;
  'auth login')
    [[ -f "$HOME/configured" && "$3" == "--scope" && "$4" == "${allScopes}" ]] ;;
  'auth status')
    [[ "$3" == "--verify" ]]
    echo '{"identities":{"user":{"verified":true}}}' ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  const log = execFileSync("bash", [join(bin, "login.command"), "--repair"], {
    input: "cli_test\ntest-only-secret\n",
    encoding: "utf8",
    env: { HOME: tmpdir(), PATH: process.env.PATH },
    stdio: ["pipe", "pipe", "pipe"],
  });
  assert.match(log, /Login complete/);
  assert.doesNotMatch(log, /test-only-secret/);
});
