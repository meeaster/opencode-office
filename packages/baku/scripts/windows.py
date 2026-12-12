import hashlib
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from urllib.request import urlopen

SYSTEM = Path("/mnt/c/Windows/System32")


def command(*args):
    result = subprocess.run(args, capture_output=True, text=True, errors="replace")
    if result.returncode:
        raise RuntimeError((result.stdout + result.stderr).strip() or f"{args[0]} exited {result.returncode}")
    return result.stdout.strip()


def windows(path):
    return command("wslpath", "-w", path)


def install_root(office):
    local = command(SYSTEM / "WindowsPowerShell/v1.0/powershell.exe", "-NoProfile", "-NonInteractive",
                    "-Command", "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $env:LOCALAPPDATA")
    return Path(command("wslpath", "-u", local)) / "Programs" / "Office" / office / "Baku"


def blender_series():
    lib = (Path.home() / ".local/bin/ba").resolve(strict=True).parents[1] / "lib"
    versions = [p.name for p in lib.iterdir() if p.is_dir() and re.fullmatch(r"\d+\.\d+", p.name)]
    if len(versions) != 1:
        raise RuntimeError(f"Cannot determine Blender version from Baku in {lib}")
    return versions[0]


def latest(series, listing):
    patches = re.findall(r'href="blender-' + re.escape(series) + r'\.(\d+)-windows-x64\.zip"', listing)
    if not patches:
        raise RuntimeError(f"No stable Windows x64 Blender {series} release found")
    return f"{series}.{max(map(int, patches))}"


def download(base, version, archive):
    with urlopen(f"{base}blender-{version}.sha256", timeout=60) as response:
        checksums = response.read().decode()
    match = re.search(r"^([0-9a-f]{64})\s+\*?" + re.escape(archive.name) + r"\s*$", checksums, re.M)
    if not match:
        raise RuntimeError(f"No official checksum for {archive.name}")
    digest = hashlib.sha256()
    with urlopen(base + archive.name, timeout=120) as response, archive.open("wb") as dest:
        while chunk := response.read(1024 * 1024):
            digest.update(chunk)
            dest.write(chunk)
    if digest.hexdigest() != match[1]:
        raise RuntimeError(f"SHA-256 mismatch for {archive.name}")


def candidate(root, series, current, upgrade):
    pattern = r"blender-" + re.escape(series) + r"\.(\d+)-windows-x64"
    installed = re.fullmatch(pattern, current.parent.name) if current.parent.parent == root and current.is_file() else None
    if installed and not upgrade:
        return current
    base = f"https://download.blender.org/release/Blender{series}/"
    with urlopen(base, timeout=60) as response:
        version = latest(series, response.read().decode())
    if installed and int(installed[1]) >= int(version.split(".")[-1]):
        return current
    target = root / f"blender-{version}-windows-x64"
    if not target.exists():
        root.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=root) as temp:
            archive = Path(temp) / (target.name + ".zip")
            download(base, version, archive)
            command(SYSTEM / "tar.exe", "-xf", windows(archive), "-C", windows(temp))
            (Path(temp) / target.name).rename(target)
    return target / "blender.exe"


def activate(exe, device, link):
    probe = windows(Path(__file__).with_name("render.py"))
    output = command(exe, "--background", "--factory-startup", "--disable-autoexec",
                     "--python-exit-code", "1", "--python", probe, "--", device)
    selected = next((line for line in output.splitlines() if line.startswith("Cycles HIP:")), None)
    if not selected:
        raise RuntimeError(f"Windows Blender failed to verify HIP: {output}")
    if link.resolve() != exe:
        link.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=link.parent) as temp:
            staged = Path(temp) / "blender.exe"
            staged.symlink_to(exe)
            staged.replace(link)
    print(f"{exe.parent.name}: {selected}")


if __name__ == "__main__":
    office, device, action = sys.argv[1:]
    try:
        link = Path.cwd() / ".office/data/baku/blender.exe"
        exe = candidate(install_root(office), blender_series(), link.resolve(), action == "upgrade")
        activate(exe, device, link)
    except (OSError, RuntimeError) as error:
        sys.exit(f"Windows Blender: {error}")