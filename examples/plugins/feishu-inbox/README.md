# Feishu Inbox

A two-file Skill for macOS and Linux. The official CLI owns login, polling
and credentials. The Skill selects the command and requested scope. Linger
renders a link to the provider in the sponsor's private chat.

## Install

1. Install `jq` and `@larksuite/cli` (tested with 1.0.101) for the account
   running the Computer. Use the same home directory across Runtimes.
2. Build the ZIP from this directory.

   ```sh
   zip -X feishu-inbox.zip manifest.json skills/feishu-inbox/SKILL.md
   ```

3. Import the ZIP in Settings → Plugins and enable Feishu Inbox. Installation
   and activation do not initiate login. For typed MCP tools and sign-in in
   Settings, the [MCP connector](../feishu-cli/README.md) is a separate package.

## First use

Ask the Agent in a direct chat to check for messages in a time window.
An existing verified grant with `search:message` is reused. Otherwise follow
the connection link and review the permissions in your browser. New app
registration requires separate consent. An access check alone never signs in.
The Skill rechecks permissions before searching, returning at most one match
as a count. API quota limits can still prevent reads.

For other CLI Skills, declare `"authorization": {"origins": ["https://login.example.org"]}`
in the plugin manifest. Send `[App](<https://login.example.org/verify> "linger:authorize/my-plugin")`
with `teamhub message direct`. Substitute the plugin ID, the plain app name and the provider's
public HTTPS verification URL. Only send links from the expected provider to
the owner. Keep private device codes and tokens inside the CLI. Older clients
can display the same Markdown as a regular link.

Disabling removes the Skill from discovery. The CLI stays signed in and may
still be called through a shell. Sign out separately to end the CLI session.
