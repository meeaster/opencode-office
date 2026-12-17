{ lib, stdenvNoCC, fetchurl, autoPatchelfHook, stdenv,
  pin ? (builtins.fromJSON (builtins.readFile ../modules/update/pins.json)).opencode }:
stdenvNoCC.mkDerivation rec {
  pname = "opencode";
  inherit (pin) version;
  src = fetchurl { inherit (pin) url; sha256 = pin.hash; };
  passthru.provenance = pin;
  sourceRoot = ".";
  nativeBuildInputs = [ autoPatchelfHook ];
  buildInputs = [ stdenv.cc.cc.lib ];
  # A Bun-compiled executable carries its program after the ELF image: never strip it.
  dontStrip = true;
  installPhase = ''
    install -Dm755 opencode $out/bin/opencode
  '';
  meta = { mainProgram = "opencode"; platforms = [ "x86_64-linux" ]; };
}
