# Memory Kit Plugin Bundle

Composite `.zip` plugin bundle demonstrating a **Connector (MCP)** + **Skill** plugin running natively on Linger's Local Computer — with zero custom bridge code.

## Contents

- `manifest.json`: registers the `memory-graph` MCP connector (`stdio`, `@modelcontextprotocol/server-memory@2.2.3`, automatically provisioned under `~/.linger/plugins/memory-kit/runtime/` on import if the command is missing).
- `skills/memory-curator/SKILL.md`: registers the `/memory-curator` skill available to supported Local Computer runtimes (`Codex`, `Claude Code`, `Pi`, `Antigravity`, and external local plugins).
- `icon.svg`: static brand icon rendered via isolated `data:image/svg+xml` URLs.

The connector declares `data_file`. Linger supplies `MEMORY_FILE_PATH` as
`~/.linger/plugin-data/memory-kit/memory-graph/memory.jsonl`. The graph
survives uninstall and reinstall. An existing graph takes precedence
over either legacy file named in the manifest.

For an older installation without `data_file`, disable it and close Desktop
before replacing the installed connector's `data_file` field with this
manifest's declaration. Back up the installation first. Reopen Desktop,
review and enable the updated package, and verify its graph before uninstall.
The changed fingerprint requires fresh approval. The host cannot infer a
missing file declaration from a package name.

## Packaging & Importing

1. Build the `.zip` archive:
   ```sh
   (cd examples/plugins && zip -r memory-kit.zip memory-kit/manifest.json memory-kit/icon.svg memory-kit/skills)
   ```
2. In Linger Desktop, open **Settings › Plugins** on this Computer and import `memory-kit.zip`. Desktop provisions missing npm commands with lifecycle scripts disabled. Packages that require installation scripts may need a separate installation on PATH. Import leaves the plugin disabled.
3. Review the package and enable it. The **Allow unverified local plugins** switch must also be on to run the stdio connector. This policy applies to the whole Computer.
4. Check that Memory Graph reports its tools. The Markdown Skill can be available independently. Typing `/memory-curator` supplies a hint to the model and does not guarantee a tool call.
