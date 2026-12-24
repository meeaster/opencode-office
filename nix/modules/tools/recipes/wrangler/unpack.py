"""Assemble a flat runtime tree without npm lifecycle scripts or bundled modules."""

import json
import re
import sys
import tarfile
from pathlib import Path

for package in json.loads(sys.argv[1]):
    name = package["name"]
    if not re.fullmatch(r"(?:@[\w.-]+/)?[\w-][\w.-]*", name):
        raise ValueError(f"invalid npm name: {name}")
    target = Path(name)
    target.mkdir(parents=True)
    # DefinitelyTyped uses e.g. "node v18.19/" instead of "package/".
    root = None
    with tarfile.open(package["path"], "r:gz") as archive:
        for member in archive:
            parts = Path(member.name).parts
            if (not parts or member.name.startswith("/") or ".." in parts or "node_modules" in parts
                    or (root is not None and parts[0] != root)
                    or (len(parts) == 1 and not member.isdir())
                    or not (member.isfile() or member.isdir())):
                raise ValueError(f"unexpected member in {name}: {member.name}")
            root = parts[0]
            if len(parts) > 1:
                member.name = str(Path(*parts[1:]))
                archive.extract(member, target, filter="data")
    manifest = json.loads((target / "package.json").read_text())
    if manifest["name"] != name or manifest["version"] != package["version"]:
        raise ValueError(f"manifest mismatch: {name}")
