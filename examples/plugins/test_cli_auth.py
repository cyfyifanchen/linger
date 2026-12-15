import io
import json
import subprocess
import unittest
import zipfile
from unittest.mock import call, patch

from cli_auth import authorize, read_spec

PROGRAM = "/opt/bin/example"
SPEC = {
    "program": "example",
    "check": ["status", "--json"],
    "login": ["login"],
    "require": {"user.active": True, "user.verified": True},
    "scopes": {"field": "permissions", "all": ["read", "list"]},
}


def reply(permissions):
    body = {"user": {"active": True, "verified": True}, "permissions": permissions}
    return subprocess.CompletedProcess([], 0, json.dumps(body))


class CliAuthTest(unittest.TestCase):
    def test_preflight(self):
        timeout = subprocess.TimeoutExpired("status", 25)
        cases = [
            ([reply("read list")], True, "ready"),
            ([subprocess.CompletedProcess([], 1, '{"user":{"active":false}}')], False, "unverified"),
            ([subprocess.CompletedProcess([], 0, '{"user":{"active":true}}')], True, "unknown"),
            ([reply(["read"])], False, "missing_scope"),
            ([reply("read")], True, "cancelled"),
            ([timeout], True, "unknown"),
            ([reply(""), None, reply(["read", "list"])], True, "ready"),
            ([reply("read"), None, reply("read")], True, "missing_scope"),
        ]
        for responses, interactive, expected in cases:
            answer = "n" if expected == "cancelled" else "y"
            with self.subTest(expected=expected), patch(
                "subprocess.run", side_effect=responses
            ) as run, patch("builtins.input", return_value=answer):
                self.assertEqual(authorize(PROGRAM, SPEC, interactive), expected)
                self.assertEqual(run.call_count, len(responses))
                if len(responses) == 3:
                    self.assertEqual(
                        run.call_args_list[1], call([PROGRAM, "login"], check=True, timeout=300)
                    )
                    self.assertEqual(run.call_args_list[0], run.call_args_list[2])

    def test_reject_shell_text_instead_of_argv(self):
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as archive:
            archive.writestr(
                "manifest.json", json.dumps({"x_cli_auth": {**SPEC, "login": "login"}})
            )
        with self.assertRaises(ValueError):
            read_spec(data)
