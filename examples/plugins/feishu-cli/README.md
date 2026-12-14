# Feishu CLI connector

This read-only example uses the [official CLI](https://github.com/larksuite/cli)
as the signed-in user. It runs a bundled stdio MCP server because the tested
CLI has no native MCP server command. The plugin never receives an app secret,
access token or arbitrary shell command from the Agent.

## Install and authorize

1. Install Node.js 20 or newer and `npm install -g @larksuite/cli@1.0.101`
   on the Computer. Check `node --version` and `lark-cli --version`. The bridge
   looks in `~/.local/bin` for the CLI before searching PATH.
2. In the same OS account and home directory used by the Computer, run
   `lark-cli config init` if needed. Use an approved Feishu app and
   `lark-cli auth login --scope "<approved scopes>"` with the actual scopes
   for the operations you need. Check `lark-cli auth status --verify`.
   The CLI owns its session. A connected MCP transport alone does not prove
   access to a particular Feishu resource.
3. In **Settings → Plugins**, import the ZIP, review it, allow unverified
   local plugins and enable **Feishu CLI**. Under **Connectors**, check the
   seven tools. Ask an Agent to check `status` first, then search for a known
   file. Uninstalling the plugin leaves the external CLI and login intact.

| MCP tool          | CLI command                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------ |
| `status`          | `--version` and `auth status --json` with only login availability or a diagnostic returned |
| `search_files`    | `drive +search`                                                                            |
| `read_document`   | `docs +fetch`                                                                              |
| `search_messages` | `im +messages-search`                                                                      |
| `list_messages`   | `im +chat-messages-list`                                                                   |
| `search_people`   | `contact +search-user`                                                                     |
| `agenda`          | `calendar +agenda`                                                                         |

Search and message lists return one page of at most 20 results. Use an outline
for large documents. The bridge limits each command to 30 seconds and 1 MiB.

## Build the macOS or Linux ZIP

Copy this example directory outside the workspace to build it independently.
Run the following commands in the copy. Only the manifest and the executable
belong in the ZIP. The executable includes the MCP SDK and input validation.

```sh
npm install --ignore-scripts
npm run build
npm test
zip -X feishu-cli.zip manifest.json bin/linger-feishu-mcp.cjs
```

For an existing MCP server, declare a connector with its own ID, name,
transport and executable plus arguments for stdio, or URL for HTTP.
The server supplies tools through `tools/list`. A plain CLI needs a bridge
such as [server.mjs](server.mjs) to translate typed tool calls into fixed
commands. Keep that bridge in the package.
