# Feishu Inbox CLI Skill experiment

This example uses one local CLI login across shell-capable Runtimes on the
same Computer. The Agent reads the Skill and invokes the CLI directly.
The ZIP contains no adapter. Desktop imports it as a Skill. For typed tools
and browser sign-in through Settings, see the [MCP connector](../feishu-cli/README.md).

## Try it on macOS or Linux

1. Install `jq` and `@larksuite/cli` (tested with 1.0.101) for the account
   running the Computer. Use the same home directory for setup and execution.
   Configure the Feishu app first. The CLI owns its credentials.
2. Build the ZIP from this directory.

   ```sh
   zip -X feishu-inbox.zip manifest.json skills/feishu-inbox/SKILL.md
   ```

3. Check an existing login with the optional [terminal helper](../cli_auth.py).
   Use the full path to the trusted CLI if it is outside PATH.

   ```sh
   python3 ../cli_auth.py feishu-inbox.zip "$(command -v lark-cli)"
   ```

   Review the arguments before approving execution. Only use trusted packages.
   Add `--authorize` to offer one interactive login when the check detects an
   unverified account or missing scopes. The helper rechecks after login.
   The experimental `x_cli_auth` field is read from the original ZIP by this
   helper alone. Desktop drops it during import.

4. Disable the Feishu MCP connector for this experiment. Import the ZIP
   in Settings → Plugins and enable Feishu Inbox. Ask the Agent to verify
   login and message search permission, then to search a time range and
   report only the number of results or an error code. Switch Runtimes on
   the same Computer and repeat. Verify each run invokes the CLI.
5. Disable the Skill and restore the original connector setting. Disabling
   removes the Skill from discovery. The CLI stays signed in and can still be
   called through a shell. Use the CLI to sign out if needed.

An online token check and the `search:message` scope do not guarantee
available quota. The Skill requests at most one match without reaction
enrichment. The result count applies to that page only.
