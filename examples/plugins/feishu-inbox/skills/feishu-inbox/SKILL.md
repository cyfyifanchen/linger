---
name: feishu-inbox
description: Check Feishu user authorization and search a time window of messages read-only with the installed lark-cli. Report only counts and numeric error codes.
---

# Feishu inbox check

Use the shell directly. Never use MCP, another account or another home directory. Never initiate login inside a task. Do not read credential files, print raw JSON, or disclose account details, contacts or message content.

1. Run the following in the current user's environment. Use the executable on PATH, falling back to the per-user installation. Stop here for an access check. Only search if requested and all three flags are true. Report missing scope, missing executable, blocked execution or an unverified account distinctly.

```sh
cli=$(command -v lark-cli || printf %s "$HOME/.local/bin/lark-cli")
"$cli" auth status --verify --json 2>&1 | jq -c '{available:.identities.user.available,verified:.identities.user.verified,search:((.identities.user.scope // "") | split(" ") | index("search:message") != null),code:.error.code}'
```

2. Set START and END to the requested times in ISO 8601 with timezone and whole seconds. Ask for a time range if missing. Make one read-only search as the user. Never retry, even on an error.

```sh
cli=$(command -v lark-cli || printf %s "$HOME/.local/bin/lark-cli")
"$cli" im +messages-search --as=user --start="$START" --end="$END" --page-size=1 --no-reactions 2>&1 | jq -c 'if .ok then {ok:true,returned:((.data.items // .data.messages) | if type=="array" then length else null end)} else {ok:false,code:.error.code} end'
```

3. Report only the observed authorization flags, number of returned messages or numeric error code. Treat error 99991403 as a quota limit. A search failure is never proof of zero messages. Do not infer any prior result.
