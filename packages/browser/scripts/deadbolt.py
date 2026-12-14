"""Connect the current user's Windows Chrome to Deadbolt in this WSL distribution."""

import hashlib
import json
import os
from pathlib import Path, PureWindowsPath
import pwd
import struct
import subprocess
import sys
import tempfile
import tomllib


def output(*args, **kwargs):
    return subprocess.check_output(args, text=True, **kwargs).strip()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def windows(path):
    return output("wslpath", "-w", path)


# The exit status for a bridge that never answered: office check reports it as a warning.
INTEROP_TIMEOUT = 3


class InteropTimeout(Exception):
    pass


def verify(exe, origin, timeout=5, attempts=3):
    hello = b'{"id":"1","type":"hello"}'
    frame = struct.pack("<I", len(hello)) + hello
    # A healthy call takes about 0.15 s. When WSL2 can't open the Hyper-V socket a Windows→WSL
    # call needs, wsl.exe hangs for about 27 s; a fresh attempt usually gets through.
    for _ in range(attempts):
        try:
            data = subprocess.check_output([exe, origin], input=frame, timeout=timeout)
            break
        except subprocess.TimeoutExpired:
            pass
    else:
        raise InteropTimeout(
            f"Windows→WSL interop timed out: the native messaging host didn't answer in {attempts} "
            f"attempts of {timeout} s each (wsl.exe hung); see journalctl -k for order:7 or accept4 failures")
    require(len(data) >= 4 and struct.unpack("<I", data[:4])[0] == len(data) - 4,
            "invalid native messaging response")
    reply = json.loads(data[4:])
    require(reply.get("type") == "hello" and reply.get("id") == "1"
            and reply.get("status") in ("ready", "locked", "not-set-up"),
            "Deadbolt did not answer hello with a usable host")
    return reply["status"]


def native_extension(cli, extension, install):
    if install and not cli.exists():
        with tempfile.NamedTemporaryFile() as installer:
            subprocess.run(["curl", "-fsSL", "https://deadbolt.pw/install", "-o", installer.name], check=True)
            subprocess.run(["sh", installer.name], env={**os.environ, "DEADBOLT_CHANNEL": "dev",
                           "DEADBOLT_INSTALL": str(cli.parent)}, check=True)
    require(cli.is_file(), "Deadbolt CLI missing; run office up")
    config = Path(os.getenv("XDG_CONFIG_HOME", Path.home() / ".config"))
    host_file = config / "google-chrome/NativeMessagingHosts/anomaly.deadbolt.browser.json"
    settings = config / "deadbolt/config.toml"
    entries = tomllib.loads(settings.read_text()).get("extensions", []) if settings.exists() else []
    require(not any(entry.get("build") == "standalone" for entry in entries),
            "a standalone extension is registered; migrate it before enabling browser.deadbolt")
    registered = any(entry.get("dir") == str(extension) for entry in entries)
    if install and not registered:
        subprocess.run([cli, "browser", "install", "--browser", "chrome", "--extension-dir", extension], check=True)
    else:
        require(registered, "Deadbolt extension directory not registered; run office up")
        if install and not host_file.is_file():
            subprocess.run([cli, "browser", "install", "--browser", "chrome"], check=True)
    if install and not (extension / "manifest.json").exists():
        subprocess.run([cli, "update"], check=True)
    manifest = json.loads((extension / "manifest.json").read_text())
    require("nativeMessaging" in manifest["permissions"], "expected the native Deadbolt extension")
    host = json.loads(host_file.read_text())
    require(host["path"] == str(cli) and host["name"] == "anomaly.deadbolt.browser"
            and host["type"] == "stdio", "unexpected Deadbolt native host manifest")
    return host


def run(install):
    user = pwd.getpwuid(os.getuid())
    require(Path(user.pw_dir) == Path.home(), "run Deadbolt setup/check in the WSL user's real home")
    root = PureWindowsPath(windows("/"))
    require(root.drive.lower().startswith(("\\\\wsl.localhost\\", "\\\\wsl$\\")),
            "browser.deadbolt requires a WSL host with Windows interoperability")
    distro = root.drive.split("\\")[-1]
    system = Path(output("wslpath", "-u", "C:\\Windows\\System32"))
    local = output(system / "cmd.exe", "/d", "/c", "echo %LOCALAPPDATA%", cwd=system)
    base = Path(output("wslpath", "-u", local)) / "Deadbolt"
    extension = base / "extension-native"
    cli = Path.home() / ".local/bin/deadbolt"
    host = native_extension(cli, extension, install)
    origin, = host["allowed_origins"]

    source = Path(__file__).with_name("DeadboltWsl.cs").read_text()
    arguments = subprocess.list2cmdline(["-d", distro, "-u", user.pw_name, "--exec", str(cli), "browser-host", origin])
    source += "\nstatic class Target { public const string Origin = %s, Arguments = %s; }\n" % (
        json.dumps(origin), json.dumps(arguments))
    directory = base / "office-wsl-host"
    exe = directory / ("deadbolt-" + hashlib.sha256(source.encode()).hexdigest()[:16] + ".exe")
    manifest_path = directory / "anomaly.deadbolt.browser.json"
    host["path"] = windows(exe)
    key = r"HKCU\Software\Google\Chrome\NativeMessagingHosts\anomaly.deadbolt.browser"
    reg = system / "reg.exe"
    query = subprocess.run([reg, "query", key, "/ve"], capture_output=True, text=True)
    current = query.stdout.partition("REG_SZ")[2].strip()
    target = windows(manifest_path)
    if install:
        require(not current or current.casefold() in (target.casefold(),
                windows(base / "wsl-host/anomaly.deadbolt.browser.json").casefold()),
                "Windows Chrome already has another Deadbolt native host")
        directory.mkdir(exist_ok=True)
        if not exe.exists():
            with tempfile.TemporaryDirectory(dir=directory) as tmp:
                cs = Path(tmp) / "host.cs"
                cs.write_text(source)
                compiler = system.parent / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
                subprocess.run([compiler, "/nologo", "/platform:x64", "host.cs"], cwd=tmp, check=True)
                (cs.parent / "host.exe").replace(exe)
        verify(exe, origin)
        if not manifest_path.exists() or json.loads(manifest_path.read_text()) != host:
            with tempfile.NamedTemporaryFile(mode="w", dir=directory, delete=False) as staged:
                json.dump(host, staged)
            Path(staged.name).replace(manifest_path)
        if current.casefold() != target.casefold():
            subprocess.run([reg, "add", key, "/ve", "/t", "REG_SZ", "/d", target, "/f"], check=True)
        current = output(reg, "query", key, "/ve").partition("REG_SZ")[2].strip()
    require(current.casefold() == target.casefold() and json.loads(manifest_path.read_text()) == host,
            "Windows Chrome host registration needs setup; run office up")
    state = verify(exe, origin)
    print(f"Deadbolt {state}; Windows Chrome → Load unpacked: {windows(extension)}")


def main(action):
    try:
        run({"install": True, "check": False}[action])
    except InteropTimeout as error:
        print(f"Deadbolt: {error}", file=sys.stderr)
        sys.exit(INTEROP_TIMEOUT)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        sys.exit(f"Deadbolt: {error}")


if __name__ == "__main__":
    main(sys.argv[1])
