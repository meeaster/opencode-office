{ lib, pkgs }:
let
  pin = (import ../../policy/coverage.nix { inherit lib; }).npmPin "@anthropic-ai/claude-code-linux-x64";
  native = pkgs.stdenvNoCC.mkDerivation {
    pname = "claude-code";
    inherit (pin) version;
    src = pkgs.fetchurl { inherit (pin) url hash; };
    nativeBuildInputs = [ pkgs.autoPatchelfHook ];
    buildInputs = [ pkgs.stdenv.cc.cc.lib ];
    dontStrip = true;
    installPhase = ''
      install -Dm755 claude "$out/bin/claude"
    '';
  };
in (pkgs.writeShellScriptBin "claude" ''
  ${import ../../lib/app-guard.nix "Claude"}
  export DISABLE_AUTOUPDATER=1 DISABLE_INSTALLATION_CHECKS=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
  unset FORCE_AUTOUPDATE_PLUGINS
  export USE_BUILTIN_RIPGREP=0
  export PATH=${lib.makeBinPath (with pkgs; [ procps ripgrep bubblewrap socat ])}:"$PATH"
  export LD_LIBRARY_PATH=${lib.makeLibraryPath [ pkgs.alsa-lib ]}''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}
  exec ${native}/bin/claude "$@"
'') // { inherit (pin) version; provenance = pin; }
