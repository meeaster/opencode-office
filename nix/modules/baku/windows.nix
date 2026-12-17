{ pkgs, lib, office }:
let
  cfg = office.baku;
  scripts = ../../../packages/baku/scripts;
  managed = cfg.windowsBlender == true;
  pin = {
    source = "upstream-release";
    version = "5.3.1";
    releaseDate = "2026-12-08T10:09:00Z";
    sha256 = "7545c1e6e505297e8ba63d2cd6939daeba6c90c91946a8f6b7ef741e334b8005";
    url = "https://download.blender.org/release/Blender5.3/blender-5.3.1-windows-x64.zip";
  };
  data = "${office.stateDir}/baku";
  executable = if managed then "${data}/blender.exe" else cfg.windowsBlender;
  settings = pkgs.writeText "baku.json" (builtins.toJSON {
    windows_blender = executable;
    hip_device = cfg.hipDevice;
  });
  render = pkgs.runCommand "windows-render" {} ''
    mkdir "$out"
    cp ${scripts}/render.py "$out/"
    substitute ${scripts}/render.sh "$out/render.sh" \
      --replace-fail 'settings=$(office --office "$OFFICE_ROOT" settings get baku)' 'settings=$(cat ${settings})' \
      --replace-fail 'mise run baku:render' 'office-baku-render'
  '';
  install = pkgs.writeText "install-blender.py" ''
    import sys, tempfile
    from pathlib import Path
    sys.path.insert(0, "${scripts}")
    from windows import SYSTEM, activate, command, install_root, windows

    office, device, archive, link = sys.argv[1:]
    root = install_root(office)
    target = root / "blender-${pin.version}-windows-x64"
    if not target.exists():
        root.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=root) as stage:
            command(SYSTEM / "tar.exe", "-xf", windows(archive), "-C", windows(stage))
            (Path(stage) / target.name).rename(target)
    activate(target / "blender.exe", device, Path(link))
  '';
in {
  provenance = lib.optional managed pin;
  command = pkgs.writeShellScriptBin "office-baku-render" ''
    set -euo pipefail
    export PATH=${lib.makeBinPath [ pkgs.coreutils pkgs.jq ]}:/usr/bin
    [[ -e /proc/sys/fs/binfmt_misc/WSLInterop ]] || { echo "Windows Blender requires WSL interop" >&2; exit 1; }
    ${lib.optionalString managed ''
      if [[ ''${1:-} == install ]]; then
        exec ${pkgs.python3}/bin/python3 -I ${install} ${office.name} ${lib.escapeShellArg cfg.hipDevice} \
          ${pkgs.fetchurl { inherit (pin) url sha256; }} ${lib.escapeShellArg executable}
      fi
    ''}
    exec ${pkgs.bash}/bin/bash ${render}/render.sh "$@"
  '';
}
