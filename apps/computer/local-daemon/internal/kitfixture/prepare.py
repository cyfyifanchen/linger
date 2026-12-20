"""Fetch the pinned, code-only npm kit for isolated Computer CI runners."""

import hashlib
import io
import json
import os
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


def main():
    target = "win32-x64" if sys.platform == "win32" else "linux-x64"
    distribution = (
        pathlib.Path(__file__).resolve().parents[4] / "desktop" / "distribution"
    )
    source = json.loads((distribution / f"{target}.json").read_text(encoding="utf-8"))[
        "localmodelsTool"
    ]
    with urllib.request.urlopen(source["url"], timeout=45) as response:
        archive = response.read(source["bytes"] + 1)
    # The runner deletes RUNNER_TEMP between jobs. Use an isolated directory per test binary.
    root = pathlib.Path(tempfile.mkdtemp(dir=os.environ["RUNNER_TEMP"]))
    package = root / "localmodels"
    package.mkdir()
    unpack(source, archive, package)
    if not (package / "inference.py").is_file():
        raise RuntimeError(
            "Publish and pin a native inference Kit before running Computer CI"
        )
    print(root)


if __name__ == "__main__":
    main()
