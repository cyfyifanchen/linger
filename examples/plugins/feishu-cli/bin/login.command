#!/bin/bash
set -euo pipefail
umask 077

# Use the Computer's home even when launched from Finder in an isolated profile.
bin=$(cd "$(dirname "$0")" && pwd -P)
case "$bin" in
    */.linger/plugins/feishu-cli/bin)
        export HOME="${bin%/.linger/plugins/feishu-cli/bin}"
        export CFFIXED_USER_HOME="$HOME"
        ;;
esac
cli="$HOME/.local/bin/lark-cli"
[[ -x "$cli" ]] || cli="$(command -v lark-cli)"
echo "Feishu CLI  ·  Linger"
echo "Computer home: $HOME"
if [[ "${1:-}" == "--repair" ]] || ! "$cli" auth status --json >/dev/null 2>&1; then
    read -r -p "Existing Feishu App ID: " app_id
    [[ "$app_id" =~ ^cli_[[:alnum:]]+$ ]] || exit 1
    echo "Use the existing app $app_id. No new app will be created."
    echo "Find the App Secret in the app's Credentials & Basic Info page."
    echo "https://open.feishu.cn/app/$app_id/baseinfo"
    read -r -s -p "App Secret (hidden, press Return when done): " secret
    printf '\n'
    [[ -n "$secret" ]] || exit 1
    printf '%s\n' "$secret" | "$cli" config init --brand feishu --app-id "$app_id" --app-secret-stdin
    unset secret
fi
echo "Review the requested read permissions in Feishu and complete browser authorization."
scopes=$(node "$bin/linger-feishu-mcp.cjs" --scopes)
"$cli" auth login --scope "$scopes"
"$cli" auth status --verify --json | node -e '
  const result = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  if (result.identities?.user?.verified !== true) {
    console.error("User login could not be verified.");
    process.exit(1);
  }'
echo "Login complete. Return to Linger."
