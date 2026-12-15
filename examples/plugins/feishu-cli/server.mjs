#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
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
const identity = { name: "feishu-cli", version: "1.2.1" };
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

// Preserve machine-readable failures, never provider prose, URLs, or credentials.
function cliError(error) {
  for (const raw of [error.stderr, error.stdout]) {
    try {
      const detail = JSON.parse(raw).error;
      if (detail) return detail;
    } catch {
      // Some CLI versions emit diagnostics on the other stream.
    }
  }
  return {};
}

function failure(error) {
  const { code, subtype, type } = cliError(error);
  const numeric = Number.isSafeInteger(code) ? code : undefined;
  let reason = "cli_error";
  let message = "Feishu CLI failed.";
  if (numeric === 99991403) {
    reason = "monthly_quota_exceeded";
    message =
      "The organization's monthly Feishu API quota is exhausted. Ask the administrator to check usage or wait for reset. Do not retry or sign in again.";
  } else if (numeric === 99992402 || subtype === "invalid_parameters") {
    reason = "invalid_parameters";
    message =
      "Feishu rejected a request parameter. Check the search filters and time range.";
  } else if (numeric === 99991672 || subtype === "app_scope_not_applied") {
    reason = "app_permission_required";
    message = "The Feishu administrator must grant this app permission.";
  } else if (
    type === "authorization" ||
    [99991676, 99991679].includes(numeric) ||
    ["missing_scope", "token_scope_insufficient"].includes(subtype)
  ) {
    reason = "permission_required";
    message =
      "Grant the missing permissions in Settings > Plugins > Feishu CLI.";
  } else if (type === "authentication" || subtype === "not_configured") {
    reason = subtype === "not_configured" ? subtype : "authentication_required";
    message = "Sign in from Settings > Plugins > Feishu CLI.";
  } else if (error.killed || error.name === "AbortError") {
    reason = "timeout";
    message = "Feishu CLI request timed out or was cancelled.";
  } else if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    reason = "response_too_large";
    message = "Narrow the search or request an outline.";
  } else if (type === "rate_limit" || numeric === 99991400) {
    reason = "rate_limited";
    message = "Feishu rate limit reached. Try again later.";
  }
  return {
    ...result(
      `${reason}${numeric === undefined ? "" : " (" + numeric + ")"}: ${message}`,
      true,
    ),
    structuredContent: {
      error: { reason, ...(numeric === undefined ? {} : { code: numeric }) },
    },
  };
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
        return failure(error);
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

// Both commands poll in the foreground. Keep the device code in the CLI,
// and open only the provider's HTTPS confirmation page on this Computer.
async function browserStep(args, registration, signal) {
  const child = spawn(executable, args, {
    signal,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const done = new Promise((resolve) => {
    child.once("error", () => resolve(-1));
    child.once("close", (code) => resolve(code));
  });
  const source = registration ? child.stderr : child.stdout;
  (registration ? child.stdout : child.stderr).resume();
  let opened = false;
  try {
    for await (const line of createInterface({ input: source })) {
      if (opened) continue;
      let url;
      if (registration) {
        if (!URL.canParse(line.trim())) continue;
        url = new URL(line.trim());
      } else {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.event !== "device_authorization") continue;
        url = new URL(event.verification_uri_complete);
      }
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.port ||
        !/^(accounts|open|passport)\.(feishu\.cn|larksuite\.com)$/.test(
          url.hostname,
        )
      )
        throw new Error("Invalid verification URL");
      await run(
        process.platform === "darwin" ? "open" : "xdg-open",
        [url.href],
        { signal, timeout: 10000 },
      );
      opened = true;
    }
    if ((await done) !== 0 || !opened)
      throw new Error("Authorization incomplete");
  } finally {
    child.kill();
    await done;
  }
}

function registerAuthorization(host, state, scopes) {
  host.registerCapabilities({
    experimental: { "io.linger/authorization": { state } },
  });
  host.setRequestHandler(
    z.object({ method: z.literal("io.linger/authorize") }),
    async (_, { signal }) => {
      try {
        try {
          await cli(["auth", "status", "--json"], signal);
        } catch (error) {
          if (cliError(error).subtype !== "not_configured") throw error;
          await browserStep(
            ["config", "init", "--new", "--brand", "feishu"],
            true,
            signal,
          );
        }
        await browserStep(
          ["auth", "login", "--json", "--scope", scopes],
          false,
          signal,
        );
        const verified = JSON.parse(
          await cli(["auth", "status", "--verify", "--json"], signal),
        );
        if (verified.identities?.user?.verified !== true) throw new Error();
        return {};
      } catch {
        throw new McpError(-32000, "Authorization incomplete.");
      }
    },
  );
}

async function start() {
  const scopes = [...new Set(reads.flatMap((read) => read.scopes))].join(" ");
  if (process.argv[2] === "--scopes") {
    process.stdout.write(scopes);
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
    registerAuthorization(locked, "required", scopes);
    locked.setRequestHandler(ListToolsRequestSchema, () => {
      throw new McpError(-32000, "Sign in to Feishu CLI on this Computer.", {
        code: "authentication_required",
      });
    });
    await locked.connect(new StdioServerTransport());
    return;
  }
  registerAuthorization(
    server.server,
    available.length === reads.length ? "ready" : "partial",
    scopes,
  );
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
        return JSON.stringify({
          version,
          diagnostic: failure(error).structuredContent.error,
        });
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

const messageScopes = ["search:message", "im:message.reactions:read"];
read(
  "recent_messages",
  messageScopes,
  "Read recent visible messages across Feishu chats without a keyword. Defaults to the last 24 hours. This is a limited page, not an unread count.",
  { hours: z.number().int().min(1).max(168).default(24), limit: page },
  ({ hours, limit }) => {
    // The CLI passes these strings through. Feishu rejects fractional seconds.
    const timestamp = (ms) =>
      new Date(ms).toISOString().slice(0, 19) + "+00:00";
    const end = Date.now();
    return [
      "im",
      "+messages-search",
      `--start=${timestamp(end - hours * 3600000)}`,
      `--end=${timestamp(end)}`,
      `--page-size=${limit}`,
    ];
  },
);

read(
  "search_messages",
  messageScopes,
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
