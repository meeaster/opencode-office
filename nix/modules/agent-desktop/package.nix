{ pkgs, office, upstream ? null }:
let
  inherit (pkgs) lib;
  cfg = office.agent-desktop;
  releases = lib.importJSON ../../../packages/agent-desktop/releases.json;
  pin = lib.findFirst (r: r.version == cfg.version) (throw "Unknown agent-desktop release") releases;
  key = builtins.substring 0 16 (builtins.hashString "sha256" office.dir);
  launcher = version: digest: pkgs.writeShellScript "agent-desktop" ''
    set -eu
    [[ -e /proc/sys/fs/binfmt_misc/WSLInterop ]] || { echo "agent-desktop requires Windows and WSL interop" >&2; exit 1; }
    export PATH=${pkgs.coreutils}/bin:/usr/bin
    exe="$(dirname "$(readlink -f "$0")")/../agent-desktop.exe"
    echo "${digest}  $exe" | sha256sum -c --status ||
      { echo "Agent Desktop executable does not match ${version}" >&2; exit 1; }
    exec ${pkgs.bash}/bin/bash ${../../../packages/agent-desktop/launch.sh} "$exe" ${key} "$@"
  '';
  fixed = pkgs.stdenvNoCC.mkDerivation rec {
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
      cp ${launcher version (lib.removePrefix "sha256:" pin.digests."agent-desktop.exe")} "$out/bin/agent-desktop"
    '';
  };
  known = lib.findFirst (r: r.version == upstream.version) null releases;
in if upstream == null then fixed else pkgs.runCommand "agent-desktop-launcher-${upstream.version}" {
  inherit (upstream) version;
  passthru.provenance = upstream.provenance;
} ''
  mkdir -p "$out/bin"
  cp ${upstream}/agent-desktop.exe "$out/"
  digest=$(sha256sum "$out/agent-desktop.exe" | cut -d' ' -f1)
  ${lib.optionalString (known != null) ''
    test "$digest" = "${lib.removePrefix "sha256:" known.digests."agent-desktop.exe"}"
  ''}
  substitute ${launcher upstream.version "@digest@"} "$out/bin/agent-desktop" --replace-fail '@digest@' "$digest"
  chmod +x "$out/bin/agent-desktop"
''
