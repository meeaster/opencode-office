{ lib, stdenvNoCC, fetchurl, autoPatchelfHook, stdenv }:
stdenvNoCC.mkDerivation rec {
  pname = "opencode";
  version = "2.5.1";
  src = fetchurl {
    url = "https://github.com/anomalyco/opencode/releases/download/v${version}/opencode-linux-x64.tar.gz";
    sha256 = "44fb9fb3de611c98ea42a1f5b5fc016952044f69afafd392b86f867b64291def";
  };
  passthru.provenance = { source = "upstream-release"; inherit version; releaseDate = "2026-12-09T20:39:51Z"; url = src.url; hash = src.outputHash; };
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
