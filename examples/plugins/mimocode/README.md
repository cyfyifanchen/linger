# MiMoCode runtime

This ZIP is a single [manifest.json](manifest.json). It launches the locally
installed CLI over ACP. No models, credentials or binaries ship in the ZIP.

1. Install [MiMo Code](https://mimo.mi.com/docs/en-US/integration/mimo-code)
   on the Computer running the Agent. For the tested version, run
   `npm install -g @mimo-ai/cli@0.1.18` and check `mimo --version`.
   Make sure the Computer can find `mimo` on PATH or in `~/.local/bin`.
2. From this folder run `zip -X mimocode.zip manifest.json`. Import the ZIP
   in Desktop under **Settings → Plugins**. Review the package and allow
   unverified local plugins on that Computer.
3. Choose **Set up** and enter a [MiMo API key](https://mimo.mi.com/platform/console/api-keys).
   The Computer supplies the key to the CLI as `XIAOMI_API_KEY`.
   This example deliberately requires a key because the CLI can advertise models
   before a usable login exists. For a subscription, follow **Subscription**,
   copy the plan key into the same field and select the matching regional
   Token Plan model. A pay-as-you-go key uses the standard Xiaomi models.
   Opening the optional HTTPS `subscription_url` does not authorize the CLI.
4. Choose **MiMoCode** when creating a local Agent. The model menu comes from
   the ACP session. Confirm account access by sending a short request.

To package another ACP runtime, change the ID, name, executable and arguments.
List the environment fields the CLI actually accepts. Omit `allowed_env` for
a CLI that handles its own login. Start the ACP server over standard input and
output and return its model catalog in the session. Zip the manifest at the
archive root. A CLI that installs itself on first run should be installed
outside the plugin directory so it does not modify the approved package.
