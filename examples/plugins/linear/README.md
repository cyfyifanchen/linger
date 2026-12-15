# Linear MCP

This example connects directly to [Linear's hosted MCP server](https://linear.app/docs/mcp)
over Streamable HTTP. The Computer sends the configured personal API key as a
bearer token and discovers tools from the server. No local program is needed.

1. From this directory, run `zip -X linear.zip manifest.json icon.svg` and
   import the ZIP in Linger Desktop under **Settings → Plugins**.
2. In [Linear security settings](https://linear.app/settings/account/security),
   create a personal API key. Start with **Read** and limit the key to the
   teams you want Agents on this Computer to access.
3. Open Linear in Plugins, enter the key without a Bearer prefix, and save
   and enable. Start a new chat and ask the Agent to use Linear MCP to list
   up to three open issues assigned to you.

The standard endpoint offers write tools too. The key's permissions determine
what calls succeed. Disabling the plugin stops new calls through Linger.
Revoke the key in Linear to invalidate it everywhere.

The optional icon is the unmodified dark logomark from
[Linear's brand assets](https://linear.app/brand).
