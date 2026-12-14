import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("the packaged server only exposes scoped reads and never relays auth output", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "feishu-mcp-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, ".local", "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(bin, "lark-cli"),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") console.log("lark-cli test");
else if (args[0] === "auth") console.log(JSON.stringify({identities:{user:{available:true}}, private:"never expose"}));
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
