{ config, lib, pkgs, ... }:
let
  cfg = config.office.agent-desktop;
  releases = lib.importJSON ../../../packages/agent-desktop/releases.json;
  pin = lib.findFirst (r: r.version == cfg.version) (throw "Unknown agent-desktop release") releases;
  key = builtins.substring 0 16 (builtins.hashString "sha256" config.office.dir);
  agent = pkgs.stdenvNoCC.mkDerivation rec {
    pname = "agent-desktop-windows";
    inherit (pin) version;
    passthru.provenance = {
      source = "upstream-release";
      inherit version;
      releaseDate = pin.published;
      sha256 = pin.archive;
      url = "https://github.com/vercel-labs/agent-desktop/releases/download/v${version}/agent-desktop-v${version}-x86_64-pc-windows-msvc.tar.gz";
    };
    src = pkgs.fetchurl { inherit (passthru.provenance) url sha256; };
    dontUnpack = true;
    dontFixup = true;
    installPhase = ''
      mkdir -p "$out/bin"
      tar -xOf "$src" agent-desktop.exe > "$out/agent-desktop.exe"
      echo "${lib.removePrefix "sha256:" pin.digests."agent-desktop.exe"}  $out/agent-desktop.exe" | sha256sum -c
      chmod +x "$out/agent-desktop.exe"
      cp ${pkgs.writeShellScript "agent-desktop" ''
        set -eu
        [[ -e /proc/sys/fs/binfmt_misc/WSLInterop ]] || { echo "agent-desktop requires Windows and WSL interop" >&2; exit 1; }
        export PATH=${pkgs.coreutils}/bin:/usr/bin
        exe="$(dirname "$(readlink -f "$0")")/../agent-desktop.exe"
        echo "${lib.removePrefix "sha256:" pin.digests."agent-desktop.exe"}  $exe" | sha256sum -c --status ||
          { echo "Agent Desktop executable does not match ${version}" >&2; exit 1; }
        exec ${pkgs.bash}/bin/bash ${../../../packages/agent-desktop/launch.sh} "$exe" ${key} "$@"
      ''} "$out/bin/agent-desktop"
    '';
  };
in {
  options.office.agent-desktop = {
    enable = lib.mkEnableOption "Windows Agent Desktop";
    version = lib.mkOption { type = lib.types.enum (map (r: r.version) releases); default = "1.3.1"; };
  };
  config = lib.mkIf cfg.enable {
    office.tools.agent-desktop-windows = { package = agent; bins = [ "agent-desktop" ]; floors.agent-desktop = cfg.version; };
    office.agent.mcp.agent-desktop.command = [ "${agent}/bin/agent-desktop" "mcp" ];
    office.checks.agent-desktop = "${agent}/bin/agent-desktop --version";
  };
}
