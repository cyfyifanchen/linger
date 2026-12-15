# Feishu CLI connector

This read-only example uses the [official CLI](https://github.com/larksuite/cli)
as the signed-in user. It runs a bundled stdio MCP server because the tested
CLI has no native MCP server command. The plugin never receives an app secret,
access token or arbitrary shell command from the Agent.

## Install and authorize

1. Install Node.js 20 or newer and `npm install -g @larksuite/cli@1.0.101`
   on the Computer. Check `node --version` and `lark-cli --version`. The bridge
   looks in `~/.local/bin` for the CLI before searching PATH.
2. In **Settings → Plugins**, select **Import plugin** and choose the ZIP.
   Review the package, allow unverified local plugins and enable **Feishu CLI**.
   If no read tool is authorized, enabling opens the local browser. Confirm
   app registration if no app is configured, then approve user access.
3. Open the connector in plugin settings to sign in again or grant missing
   scopes. The CLI owns the session and keeps it after plugin removal.
   Partial grants expose only reads with all required scopes plus `status`.
   Full access exposes eight tools. A local login does not verify resource
   access or available API quota.
4. Ask the Agent for recent messages. `recent_messages` searches a time range
   without a keyword or chat ID, by default the last 24 hours. This is a page
   of visible messages, not an unread count. Error `99991403` indicates that
   the organization has exhausted its monthly API quota. Check usage with
   the administrator or wait for reset. Reauthorization cannot restore quota.

To use an existing approved app before the first login, run
`~/.linger/plugins/feishu-cli/bin/login.command` on the Computer, outside
the Agent sandbox. Use the installed script's absolute path for an isolated
home. Enter the app credentials only at the prompts. Pass `--repair` to
replace an incorrect app configuration. The script also supports older hosts.

| MCP tool          | CLI command                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------ |
| `status`          | `--version` and `auth status --json` with only login availability or a diagnostic returned |
| `search_files`    | `drive +search`                                                                            |
| `read_document`   | `docs +fetch`                                                                              |
| `search_messages` | `im +messages-search`                                                                      |
| `recent_messages` | `im +messages-search --start ... --end ...`                                                |
| `list_messages`   | `im +chat-messages-list`                                                                   |
| `search_people`   | `contact +search-user`                                                                     |
| `agenda`          | `calendar +agenda`                                                                         |

Search and message lists return one page of at most 20 results. Use an outline
for large documents. The bridge limits each command to 30 seconds and 1 MiB.

## Build the macOS or Linux ZIP

Copy this example directory outside the workspace to build it independently.
Run the following commands in the copy. The ZIP contains the manifest,
the bundled MCP server with input validation, and the terminal login helper.

```sh
npm install --ignore-scripts
npm run build
npm test
zip -X feishu-cli.zip manifest.json bin/linger-feishu-mcp.cjs bin/login.command
```

For an existing MCP server, declare a connector with its own ID, name,
transport and executable plus arguments for stdio, or URL for HTTP.
The server supplies tools through `tools/list`. To expose a plain CLI as MCP tools, bundle a
bridge such as [server.mjs](server.mjs) that maps typed calls to fixed
commands. For direct shell use, see the
[Feishu Inbox Skill experiment](../feishu-inbox/README.md).
