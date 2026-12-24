{ pkgs, office, upstream ? null }:
let
  cfg = office.browser;
  chrome = if cfg.systemChrome then "/usr/bin/google-chrome-stable" else "${pkgs.chromium}/bin/chromium";
  fixed = pkgs.stdenvNoCC.mkDerivation rec {
    pname = "agent-browser";
    version = "0.43.0";
    passthru.provenance = {
      source = "upstream-release";
      inherit version;
      releaseDate = "2026-11-12T23:09:31Z";
      url = "https://github.com/vercel-labs/agent-browser/releases/download/v${version}/agent-browser-linux-x64";
      sha256 = "8e69c9fb662514c9cf36e4911e94e913742ba066e55102486350e049dd847612";
    };
    src = pkgs.fetchurl { inherit (passthru.provenance) url sha256; };
    dontUnpack = true;
    nativeBuildInputs = [ pkgs.autoPatchelfHook pkgs.makeWrapper ];
    buildInputs = [ pkgs.stdenv.cc.cc.lib pkgs.openssl ];
    installPhase = ''
      install -Dm755 "$src" "$out/bin/agent-browser"
      wrapProgram "$out/bin/agent-browser" --set AGENT_BROWSER_EXECUTABLE_PATH ${chrome}
    '';
  };
in {
  inherit chrome;
  package = if upstream == null then fixed else (pkgs.writeShellScriptBin "agent-browser" ''
    export AGENT_BROWSER_EXECUTABLE_PATH=${chrome}
    exec ${upstream}/bin/agent-browser "$@"
  '') // { inherit (upstream) version provenance; };
}
