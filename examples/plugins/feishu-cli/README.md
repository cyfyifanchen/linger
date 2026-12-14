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
   Without a user session or any usable read
   permission, the plugin reports **Sign-in required** and
   withholds its tools. A configured app alone does not sign in a user.
3. In a local terminal on that Computer run
   `~/.linger/plugins/feishu-cli/bin/login.command`. For an isolated home,
   use the absolute path to the installed script in that home. Do not run
   login in an Agent sandbox. Use an existing approved app. Enter its ID
   and secret only at the prompts, then follow the browser authorization
   link. Pass `--repair` to replace an incorrect app configuration. The
   CLI owns its session and keeps it after plugin removal.
4. In the plugin settings choose **Save & check**. Under **Connectors**,
   check the tools. Full authorization exposes seven. Partial authorization
   exposes only reads with all required scopes and the status tool. Ask an
   Agent to check `status` and search for a known file. Each operation still depends on its own granted scopes and
   resource access. A local login alone does not verify those permissions.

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
The server supplies tools through `tools/list`. A plain CLI needs a bridge
such as [server.mjs](server.mjs) to translate typed tool calls into fixed
commands. Keep that bridge in the package.
