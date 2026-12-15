import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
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
else if (args[0]==="im" && args[2].startsWith("--query=")){
  const code=Number(args[2].slice(8));
  console.error(JSON.stringify({error:{type:code===99991661?"authentication":"api",subtype:"unknown",code,message:"sensitive details",log_id:"private"}}));
  process.exitCode=1;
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
    assert.equal(
      client.getServerCapabilities().experimental["io.linger/authorization"]
        .state,
      "required",
    );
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
  assert.equal(
    client.getServerCapabilities().experimental["io.linger/authorization"]
      .state,
    "partial",
  );
  const denied = await client.callTool({
    name: "search_messages",
    arguments: { query: "test" },
  });
  assert.equal(denied.isError, true);
});

test("the packaged server only exposes scoped reads and never relays auth output", async (t) => {
  const client = await start(t, "ready");
  const { tools } = await client.listTools();
  assert.equal(tools.length, 8);
  assert.ok(tools.every((tool) => tool.annotations.readOnlyHint));
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const status = await call("status");
  assert.deepEqual(JSON.parse(status.content[0].text), {
    version: "lark-cli test",
    userAvailable: true,
  });
  assert.equal(
    client.getServerCapabilities().experimental["io.linger/authorization"]
      .state,
    "ready",
  );
  const recent = JSON.parse((await call("recent_messages")).content[0].text);
  assert.deepEqual(recent.slice(0, 2), ["im", "+messages-search"]);
  for (const boundary of recent.slice(2, 4))
    assert.match(boundary, /T\d{2}:\d{2}:\d{2}\+00:00$/);
  assert.equal(
    Date.parse(recent[3].slice(6)) - Date.parse(recent[2].slice(8)),
    86400000,
  );
  assert.deepEqual(recent.slice(4), ["--page-size=10", "--as=user"]);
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
    ["recent_messages", { hours: 0 }],
    ["recent_messages", { query: "x" }],
    ["recent_messages", { limit: 21 }],
    ["read_document", { doc: "file:///private/file" }],
    ["list_messages", { chat_id: "oc_test", as: "bot" }],
    ["search_people", { query: "" }],
  ])
    assert.equal((await call(name, args)).isError, true);
  for (const [code, reason] of [
    [99991403, "monthly_quota_exceeded"],
    [99992402, "invalid_parameters"],
    [99991672, "app_permission_required"],
    [99991679, "permission_required"],
    [99991661, "authentication_required"],
  ]) {
    const failure = await call("search_messages", { query: String(code) });
    assert.equal(failure.isError, true);
    assert.deepEqual(failure.structuredContent, { error: { reason, code } });
    assert.match(failure.content[0].text, new RegExp(String(code)));
    assert.doesNotMatch(
      JSON.stringify(failure),
      /sensitive details|private|log_id/,
    );
  }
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

test("interactive login is a private RPC and opens only provider verification URLs", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "sign-in-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, ".local/bin");
  await mkdir(bin, { recursive: true });
  const script = async (name, source) =>
    writeFile(join(bin, name), "#!/bin/sh\nset -eu\n" + source, {
      mode: 0o700,
    });
  await script(
    "lark-cli",
    `
 case "$1" in
 --version) echo version;;
 auth)
 case "$2" in
 status)
  if [ ! -f "$HOME/app" ];then echo '{"error":{"subtype":"not_configured"}}' >&2;exit 3;fi
  echo '{"identities":{"user":{"verified":true}}}';;
 login)
  test -f "$HOME/app"
  test "$3" = "--json"
  test "$5" = "${allScopes}"
  echo '{"event":"device_authorization","verification_uri_complete":"https://accounts.feishu.cn/oauth"}'
  ;;
 esac;;
 config)
  echo "https://open.feishu.cn/page/cli?user_code=test" >&2
  touch "$HOME/app";;
 esac`,
  );
  await script(
    process.platform === "darwin" ? "open" : "xdg-open",
    'echo "$1" >> "$HOME/urls"',
  );
  const client = new Client({ name: "owner", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["bin/linger-feishu-mcp.cjs"],
      env: { HOME: home, PATH: bin + ":" + process.env.PATH },
    }),
  );
  t.after(() => client.close());
  const { readFile } = await import("node:fs/promises");
  await assert.rejects(readFile(join(home, "urls")), { code: "ENOENT" });
  const request = () =>
    client.request({ method: "io.linger/authorize", params: {} }, z.object({}));
  assert.deepEqual(await request(), {});
  const urls = await readFile(join(home, "urls"), "utf8");
  assert.equal(
    urls,
    "https://open.feishu.cn/page/cli?user_code=test\nhttps://accounts.feishu.cn/oauth\n",
  );
  await script(
    "lark-cli",
    `if test "$2" = "login"; then echo '{"event":"device_authorization","verification_uri_complete":"https://accounts.feishu.cn.example.org/"}';fi`,
  );
  await assert.rejects(request(), /Authorization incomplete/);
  assert.equal(await readFile(join(home, "urls"), "utf8"), urls);
});
