---
name: feishu-inbox
description: Verify Feishu login and message search access, connect on request, or check for messages in a time window using the installed lark-cli.
---

# Feishu inbox

Use the local CLI in the Computer owner's environment. Never switch accounts,
read credential files, display raw output or ask for secrets in chat. Only
handle personal access requests from the owner in their direct chat. In a
shared Room, ask the owner to continue privately. Never initiate login from
a background task or on behalf of another participant.

## Check access first

Use Bash and jq. If a dependency is missing, report it and stop.
Run the check again after any setup or authorization.

```bash
cli=$(command -v lark-cli || printf %s "$HOME/.local/bin/lark-cli")
"$cli" auth status --verify --json 2>&1 | jq -c '
  .identities.user as $u |
  {available:$u.available, verified:$u.verified,
   search:(($u.scope // "") | split(" ") | index("search:message") != null),
   reason:.error.subtype, code:.error.code}'
```

- For a status-only request, report the flags and stop without signing in.
- All three true means ready. Skip login and perform the requested read.
- For an explicit connection or read request with a signed-out user or
  missing search permission, explain the requested read access and use the
  login step once. If verification is inconclusive, report the problem.
  Never start another login on a network failure or quota error.
- If `reason` is `not_configured`, ask whether to register a new app or use
  an existing one. Only with explicit approval for a new app, use the same
  flow below with `config init --new --brand feishu` in place of the login
  arguments, then check again before user login. For an existing app, have
  the owner configure it locally with `lark-cli config init`.

## Connect in the owner's chat

Keep the command running until the CLI finishes. It handles device polling
and stores the grant. Send only the public verification URL to the sponsor
through the pipeline. Never copy a device code into a message or command.
Keep the shell session alive if it yields. Do not run a second copy.

```bash
set -o pipefail
cli=$(command -v lark-cli || printf %s "$HOME/.local/bin/lark-cli")
"$cli" auth login --json --scope search:message 2>&1 |
  jq -Rr --unbuffered '
    (if startswith("https://") then . else
       fromjson? | select(.event == "device_authorization") | .verification_uri_complete
     end) | strings |
    select(test("^https://(accounts|open|passport)\\.(feishu\\.cn|larksuite\\.com)/[^<>[:space:]]+$"))' |
  while IFS= read -r url; do
    printf '[Feishu](<%s> "linger:authorize/feishu-inbox")\n' "$url" |
      teamhub message direct --file - >/dev/null || exit 1
  done
```

On denial, timeout or failed delivery, stop and let the owner decide when to
retry. A click or successful exit alone never proves access. Recheck the three
flags before resuming the original request. If any are missing, stop and
report what is still needed.

## Read only when requested

Set START and END to the requested ISO 8601 times with timezone and whole
seconds. Ask for the time range if missing. Search once.

```bash
cli=$(command -v lark-cli || printf %s "$HOME/.local/bin/lark-cli")
"$cli" im +messages-search --as=user --start="${START:?}" --end="${END:?}" --page-size=1 --no-reactions 2>&1 |
  jq -c 'if .ok then {ok:true,returned:((.data.items // .data.messages) | if type=="array" then length else null end)} else {ok:false,code:.error.code} end'
```

Report only the returned page count or numeric error code. Never infer an
empty inbox from a failed search. Error 99991403 means the monthly API quota
is exhausted. Signing in again cannot fix that.
