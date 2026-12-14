#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const local = join(homedir(), ".local", "bin", "lark-cli");
const executable = existsSync(local) ? local : "lark-cli";
const run = promisify(execFile);
const identity = { name: "feishu-cli", version: "1.1.0" };
const server = new McpServer(identity);
const query = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\0]+$/);
const page = z.number().int().min(1).max(20).default(10);

async function cli(args, signal) {
  const { stdout } = await run(executable, args, {
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
    signal,
  });
  return stdout.trim();
}

function result(text, isError = false) {
  return { content: [{ type: "text", text }], isError };
}

function failureMessage(error) {
  if (error.killed) return "Feishu CLI request timed out or was cancelled.";
  if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return "Response too large. Narrow the search or request an outline.";
  }
  // CLI errors may include private URLs or login details. Only return a structured code.
  let code;
  try {
    code = JSON.parse(error.stdout || error.stderr).error?.subtype;
  } catch {
    // Process and network failures may have no JSON output.
  }
  const reason = /^[a-z_]{1,64}$/.test(code ?? "") ? code : "cli_error";
  return `Feishu CLI failed (${reason}). Check lark-cli auth status and the required permissions.`;
}

function tool(name, description, shape, handle) {
  server.registerTool(
    name,
    {
      description,
      inputSchema: z.strictObject(shape),
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (args, { signal }) => {
      try {
        return result(await handle(args, signal));
      } catch (error) {
        return result(failureMessage(error), true);
      }
    },
  );
}

const reads = [];
function read(name, scopes, description, shape, command) {
  reads.push({ name, scopes, description, shape, command });
}

async function userScopes(signal) {
  try {
    const status = JSON.parse(await cli(["auth", "status", "--json"], signal));
    const user = status.identities.user;
    return user.available === true
      ? new Set((user.scope ?? "").split(/\s+/))
      : null;
  } catch (error) {
    if (error.code === 3) return null;
    throw error;
  }
}

async function start() {
  if (process.argv[2] === "--scopes") {
    const scopes = new Set(reads.flatMap((read) => read.scopes));
    process.stdout.write([...scopes].join(" "));
    return;
  }
  const version = await cli(["--version"]);
  const granted = await userScopes();
  const available = reads.filter(({ scopes }) =>
    scopes.every((scope) => granted?.has(scope)),
  );
  if (!available.length) {
    // Do not register tools on the unauthenticated server, even for direct calls.
    const locked = new Server(identity, { capabilities: { tools: {} } });
    locked.setRequestHandler(ListToolsRequestSchema, () => {
      throw new McpError(-32000, "Sign in to Feishu CLI on this Computer.", {
        code: "authentication_required",
      });
    });
    await locked.connect(new StdioServerTransport());
    return;
  }
  for (const { name, description, shape, command } of available) {
    tool(name, description, shape, (args, signal) =>
      cli([...command(args), "--as=user"], signal),
    );
  }
  tool(
    "status",
    "Check the local Feishu CLI version and user login without contacting Feishu.",
    {},
    async (_, signal) => {
      try {
        return JSON.stringify({
          version,
          userAvailable: Boolean(await userScopes(signal)),
        });
      } catch (error) {
        return JSON.stringify({ version, diagnostic: failureMessage(error) });
      }
    },
  );
  await server.connect(new StdioServerTransport());
}

read(
  "search_files",
  ["search:docs:read"],
  "Find Feishu files and documents by keyword.",
  { query: query.max(30), limit: page },
  ({ query, limit }) => [
    "drive",
    "+search",
    `--query=${query}`,
    `--page-size=${limit}`,
  ],
);

read(
  "read_document",
  ["docx:document:readonly"],
  "Read a Feishu document by URL or token. Request an outline for large documents.",
  {
    doc: z
      .string()
      .regex(
        /^(?:[a-zA-Z0-9_-]+|https:\/\/[a-zA-Z0-9.-]+\.(?:feishu\.cn|larksuite\.com)\/\S+)$/,
      ),
    outline: z.boolean().default(false),
  },
  ({ doc, outline }) => [
    "docs",
    "+fetch",
    `--doc=${doc}`,
    "--doc-format=markdown",
    ...(outline ? ["--scope=outline"] : []),
  ],
);

read(
  "search_messages",
  ["search:message", "im:message.reactions:read"],
  "Search visible messages by keyword.",
  { query, limit: page },
  ({ query, limit }) => [
    "im",
    "+messages-search",
    `--query=${query}`,
    `--page-size=${limit}`,
  ],
);

read(
  "list_messages",
  [
    "im:message.group_msg:get_as_user",
    "im:message.p2p_msg:get_as_user",
    "im:message.reactions:read",
  ],
  "List messages in a Feishu chat.",
  { chat_id: z.string().regex(/^oc_[a-zA-Z0-9_-]+$/), limit: page },
  ({ chat_id, limit }) => [
    "im",
    "+chat-messages-list",
    `--chat-id=${chat_id}`,
    `--page-size=${limit}`,
  ],
);

read(
  "search_people",
  ["contact:user:search"],
  "Search the Feishu directory by name.",
  { query: query.max(50), limit: page },
  ({ query, limit }) => [
    "contact",
    "+search-user",
    `--query=${query}`,
    `--page-size=${limit}`,
  ],
);

const time = z.iso.datetime({ offset: true }).optional();
read(
  "agenda",
  ["calendar:calendar.event:read"],
  "Read calendar events for an ISO 8601 time range. Defaults to today.",
  { start: time, end: time },
  ({ start, end }) => [
    "calendar",
    "+agenda",
    ...(start ? [`--start=${start}`] : []),
    ...(end ? [`--end=${end}`] : []),
  ],
);

start().catch(() => {
  process.stderr.write(
    "Cannot start Feishu CLI connector. Install lark-cli and check its version.\n",
  );
  process.exitCode = 1;
});
