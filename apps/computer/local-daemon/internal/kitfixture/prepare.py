"""Fetch the pinned, code-only npm kit for native Computer tests."""

import hashlib
import io
import json
import pathlib
import sys
import tarfile
import tempfile
import urllib.request


def unpack(source, archive, destination):
    if (
        len(archive) != source["bytes"]
        or hashlib.sha256(archive).hexdigest() != source["sha256"]
    ):
        raise ValueError("LocalModels test Kit archive does not match the Desktop pin")
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as kit:
        for entry in kit:
            path = pathlib.PurePosixPath(entry.name)
            if not entry.isfile() or path.parent != pathlib.PurePosixPath(
                "package/modules/localmodels"
            ):
                continue
            if path.name != "engine-update-policy.json" and (
                path.suffix != ".py" or not path.stem.isidentifier()
            ):
                continue
            with kit.extractfile(entry) as data:
                (destination / path.name).write_bytes(data.read())


def prepare(source, cache):
    root = cache / source["sha256"]
    if root.is_dir():
        return root
    for url in [source["url"], *source.get("mirrors", [])]:
        try:
            with urllib.request.urlopen(url, timeout=45) as response:
                archive = response.read(source["bytes"] + 1)
            with tempfile.TemporaryDirectory(dir=cache) as temp:
                staging = pathlib.Path(temp) / "modules"
                package = staging / "localmodels"
                package.mkdir(parents=True)
                unpack(source, archive, package)
                staging.rename(root)
            return root
        except (OSError, ValueError, tarfile.TarError) as error:
            last_error = error
    raise RuntimeError("Cannot fetch the pinned LocalModels test Kit") from last_error


def main():
    target = {"win32": "win32-x64", "darwin": "darwin-arm64"}.get(sys.platform, "linux-x64")
    distribution = (
        pathlib.Path(__file__).resolve().parents[4] / "desktop" / "distribution"
    )
    source = json.loads((distribution / f"{target}.json").read_text(encoding="utf-8"))[
        "localmodelsTool"
    ]
    print(prepare(source, pathlib.Path(sys.argv[1])))


if __name__ == "__main__":
    main()
