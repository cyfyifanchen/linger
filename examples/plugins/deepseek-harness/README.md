# DeepSeek Harness Plugin Bundle

Thin declarative plugin bundle for running `@deepseek-ai/dsh` (`dsh --profile acp`) directly on Linger's native ACP 1.0 runner — with zero JavaScript bridge code.

## Contents

- `manifest.json`: declarative local plugin registration (`id: "dsh"`, `command: "dsh"`, `args: ["--profile", "acp"]`, `npm_package: "@deepseek-ai/dsh@0.2.2-rc.5"`, allowlisted `DEEPSEEK_API_KEY` and `DEEPSEEK_BASE_URL`).
- `icon.svg`: static brand icon rendered via isolated `data:image/svg+xml` URLs.

## Packaging & Importing

1. Build the `.zip` archive:
   ```sh
   (cd examples/plugins && zip -r deepseek-harness.zip deepseek-harness/manifest.json deepseek-harness/icon.svg)
   ```
2. In Linger Desktop, open **Settings › Plugins** on this Computer and import `deepseek-harness.zip`. Desktop provisions missing npm commands with lifecycle scripts disabled. Packages that require installation scripts may need a separate installation on PATH. Import leaves the plugin disabled.
3. Open **Configure**, review the plugin, save the API key and enable it. TeamHub and Agent Service forward the configuration to your Computer, which stores the key in its private settings file. Check the model catalog before assigning an Agent.
