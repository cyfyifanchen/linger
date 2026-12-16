import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const skill = readFileSync(
  new URL("./skills/feishu-inbox/SKILL.md", import.meta.url),
  "utf8",
);
const [check, login, search] = [
  ...skill.matchAll(/```bash\n([\s\S]+?)```/g),
].map((match) => match[1]);

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "inbox-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  mkdirSync(bin);
  const install = (name, body) =>
    writeFileSync(join(bin, name), "#!/bin/bash\nset -eu\n" + body, {
      mode: 0o700,
    });
  install(
    "teamhub",
    `[[ "$*" == 'message direct --file -' ]]
cat >> "$HOME/direct"`,
  );
  return {
    cli: (body) => install("lark-cli", body),
    run: (code) =>
      execFileSync("bash", ["-c", code], {
        env: {
          HOME: home,
          PATH: bin + ":/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin",
          START: "2026-01-01T00:00:00Z",
          END: "2026-01-01T01:00:00Z",
        },
        timeout: 5000,
        encoding: "utf8",
        stdio: "pipe",
      }),
    messages: () => readFileSync(join(home, "direct"), "utf8"),
  };
}

test("login sends only the public verification link to the sponsor before the CLI finishes", (t) => {
  const f = fixture(t);
  f.cli(`[[ "$*" == "auth login --json --scope search:message" ]]
echo '{"event":"device_authorization","verification_uri_complete":"https://accounts.feishu.cn.example.org/"}'
echo '{"event":"device_authorization","verification_uri_complete":"https://accounts.feishu.cn/verify?user_code=example","device_code":"private"}'
for i in {1..100}; do
  if [[ -s "$HOME/direct" ]]; then echo '{"token":"private"}'; exit 0; fi
  sleep .02
done
exit 1`);
  assert.equal(f.run(login), "");
  assert.equal(
    f.messages(),
    '[Feishu](<https://accounts.feishu.cn/verify?user_code=example> "linger:authorize/feishu-inbox")\n',
  );
});

test("cancelled login stays failed", (t) => {
  const f = fixture(t);
  f.cli("exit 3");
  assert.throws(() => f.run(login), { status: 3 });
});

test("status and message output contain no user details or message bodies", (t) => {
  const f = fixture(t);
  f.cli(
    `echo '{"identities":{"user":{"available":true,"verified":true,"userName":"private","scope":"search:message.other"}}}'`,
  );
  assert.deepEqual(JSON.parse(f.run(check)), {
    available: true,
    verified: true,
    search: false,
    reason: null,
    code: null,
  });
  f.cli(`[[ "$*" == *"--page-size=1 --no-reactions"* ]]
echo '{"ok":true,"data":{"items":[{"text":"private"}]}}'`);
  assert.deepEqual(JSON.parse(f.run(search)), { ok: true, returned: 1 });
});
