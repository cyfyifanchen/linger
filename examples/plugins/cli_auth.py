"""Check a trusted CLI Skill ZIP outside Linger, with optional interactive login."""

import argparse
import json
from pathlib import Path
import subprocess
import sys
import zipfile


def strings(value):
    return isinstance(value, list) and bool(value) and all(
        isinstance(item, str) and item and "\0" not in item for item in value
    )


def read_spec(path):
    with zipfile.ZipFile(path) as archive:
        if archive.getinfo("manifest.json").file_size > 65536:
            raise ValueError("Manifest too large")
        spec = json.loads(archive.read("manifest.json"))["x_cli_auth"]
    rules, scopes = spec["require"], spec["scopes"]
    if not (
        isinstance(spec["program"], str)
        and strings(spec["check"])
        and strings(spec["login"])
        and isinstance(rules, dict)
        and rules
        and all(key and isinstance(value, bool) for key, value in rules.items())
        and isinstance(scopes["field"], str)
        and scopes["field"]
        and strings(scopes["all"])
    ):
        raise ValueError("Invalid CLI authorization settings")
    return spec


def field(doc, path):
    for key in path.split("."):
        if not isinstance(doc, dict):
            return None
        doc = doc.get(key)
    return doc


def check(program, spec):
    try:
        proc = subprocess.run(
            [program, *spec["check"]], capture_output=True,
            timeout=25, stdin=subprocess.DEVNULL,
        )
        status = json.loads(proc.stdout)
    except (subprocess.TimeoutExpired, OSError, ValueError):
        return "unknown"
    missing = False
    for path, expected in spec["require"].items():
        actual = field(status, path)
        if not isinstance(actual, bool):
            missing = True
        elif actual != expected:
            return "unverified"
    if proc.returncode or missing:
        return "unknown"
    scopes = spec["scopes"]
    granted = field(status, scopes["field"])
    if isinstance(granted, str):
        granted = granted.split()
    if not isinstance(granted, list) or not all(isinstance(x, str) for x in granted):
        return "unknown"
    return "ready" if set(scopes["all"]).issubset(granted) else "missing_scope"


def authorize(program, spec, interactive):
    state = check(program, spec)
    if not interactive or state not in ("unverified", "missing_scope"):
        return state
    if input("Run the displayed login command once? [y/N] ").strip().lower() != "y":
        return "cancelled"
    try:
        subprocess.run([program, *spec["login"]], check=True, timeout=300)
    except (OSError, subprocess.CalledProcessError, subprocess.TimeoutExpired):
        return "login_failed"
    return check(program, spec)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("program", type=Path, help="Explicit trusted executable path")
    parser.add_argument("--authorize", action="store_true", help="Offer login if needed")
    args = parser.parse_args()
    try:
        spec = read_spec(args.archive)
    except (OSError, zipfile.BadZipFile, ValueError, KeyError, TypeError):
        parser.error("Expected a trusted ZIP with a valid x_cli_auth manifest")
    if not args.program.is_absolute() or args.program.name != spec["program"]:
        parser.error("Check the executable name and supply an absolute path")
    for key in ("check", "login"):
        print(key, json.dumps([str(args.program), *spec[key]]))
    if not sys.stdin.isatty() or input("Run this trusted check? [y/N] ").strip().lower() != "y":
        return 2
    result = authorize(args.program, spec, args.authorize)
    print(result)
    return 0 if result == "ready" else 1


if __name__ == "__main__":
    sys.exit(main())
