{ pkgs, toolchain ? true }:
let
  pin = pkgs.lib.importJSON ./sfw.json;
  sfw = pkgs.stdenvNoCC.mkDerivation {
    pname = "office-sfw";
    inherit (pin) version;
    src = pkgs.fetchurl { inherit (pin) url; sha256 = pin.hash; };
    nativeBuildInputs = [ pkgs.autoPatchelfHook ];
    buildInputs = [ pkgs.stdenv.cc.cc.lib ];
    dontStrip = true;
    dontUnpack = true;
    installPhase = ''install -Dm755 "$src" "$out/bin/sfw"'';
    passthru.provenance = pin;
  };
in if !toolchain then sfw else pkgs.buildEnv {
  name = "office-admission";
  paths = [ sfw pkgs.nodejs_26 pkgs.cargo pkgs.rustc pkgs.gnutar pkgs.gzip pkgs.coreutils ];
}
