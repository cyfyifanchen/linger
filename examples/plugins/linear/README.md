# Linear MCP

This example uses [Linear's hosted MCP server](https://linear.app/docs/mcp).
The manifest declares a Streamable HTTP endpoint. Linger discovers OAuth
and tools from the server. No local program or API key is required.

1. In this directory, run `zip -X linear.zip manifest.json icon.svg`. Import
   the ZIP in **Settings → Plugins** on the updated Desktop. If replacing
   the API key example, remove that package first. This removes the saved
   key from Linger. It does not revoke the key in Linear.
2. Enable Linear. Ask the Agent in private chat to list your open Linear
   issues. Click **Connect Linear** in chat or **Connect** in Plugins.
3. Approve in the browser on the selected Computer. For a first test choose
   read-only access and limit the teams you share. If the Agent has stopped
   waiting, repeat the request.

All Agents on this Computer share the connection. Turning off the plugin
pauses access. In the plugin details you can sign in again or disconnect
on this Computer to forget the local grant. To revoke access at the provider
use Linear's settings.

The optional icon is the unmodified dark logomark from
[Linear's brand assets](https://linear.app/brand).
