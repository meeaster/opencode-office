"""Capture an installed Office Desktop page from WSL using Rune's headless runner."""

import argparse
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

POWERSHELL = ["/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
              "-NoProfile", "-NonInteractive", "-Command"]


def wslpath(path):
    return Path(subprocess.check_output(["wslpath", "-u", path.strip()], text=True).strip())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("state", type=Path, help="installed executable or legacy office state directory in WSL")
    parser.add_argument("output", type=Path, help="new private directory for view.png and view.json")
    parser.add_argument("--page", help="initial package ID (default: saved page)")
    parser.add_argument("--script", type=Path, help="Rune JSON events")
    parser.add_argument("--size", default="1280x840")
    parser.add_argument("--at", type=float, default=12, help="simulated seconds at 60 fps")
    parser.add_argument("--expect-key", help="element key required in the final tree")
    args = parser.parse_args()
    if not re.fullmatch(r"[1-9]\d{1,3}x[1-9]\d{1,3}", args.size) or not 0 < args.at <= 600:
        parser.error("use WIDTHxHEIGHT and 0 < --at <= 600")

    receipt = args.state / "data/desktop/windows-exe.txt"
    exe = args.state if args.state.is_file() else wslpath(receipt.read_text())
    temp = wslpath(subprocess.check_output(POWERSHELL + [
        "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); [IO.Path]::GetTempPath()"
    ], text=True))
    args.output.mkdir(mode=0o700)
    with tempfile.TemporaryDirectory(dir=temp, prefix="office-capture-") as folder:
        work = Path(folder)
        shutil.copyfile(exe, work / "office-desktop.exe")
        shutil.copyfile(exe.with_name("connection.json"), work / "connection.json")
        prefs = exe.with_name("preferences.json")
        saved = json.loads(prefs.read_text()) if prefs.exists() else {}
        if args.page:
            saved["page"] = args.page
        (work / "preferences.json").write_text(json.dumps(saved))
        themes = exe.with_name("themes")
        if themes.is_dir():
            shutil.copytree(themes, work / "themes")

        flags = f"--snap view.png --tree view.json --scale 1 --size {args.size} --fps 60 --at {args.at}"
        if args.script:
            shutil.copyfile(args.script, work / "events.json")
            flags += " --script events.json"
        result = subprocess.run(POWERSHELL + [
            "$ErrorActionPreference = 'Stop'; "
            r"$p = Start-Process .\office-desktop.exe -WorkingDirectory . -Wait -PassThru "
            f"-RedirectStandardError rune.log -ArgumentList '{flags}'; exit $p.ExitCode"
        ], cwd=work)
        if result.returncode:
            log = work / "rune.log"
            if log.exists():
                shutil.copyfile(log, args.output / log.name)
            raise SystemExit(f"Windows capture failed ({result.returncode}); inspect {args.output}")
        for name in ("view.png", "view.json"):
            shutil.copyfile(work / name, args.output / name)

    tree = json.loads((args.output / "view.json").read_text())
    print(f"{args.output}: {len(tree['elements'])} elements, {len(tree['warnings'])} warnings")
    if args.expect_key and not any(el.get("key") == args.expect_key for el in tree["elements"]):
        raise SystemExit(f"Missing key: {args.expect_key}. Inspect the capture before changing timing.")
    if tree["warnings"]:
        raise SystemExit("Inspect warnings in view.json")


if __name__ == "__main__":
    main()
