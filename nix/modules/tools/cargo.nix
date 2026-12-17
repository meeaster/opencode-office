{ pkgs }:
let
  crate = pname: version: releaseDate: hash: extra:
    let
      url = "https://static.crates.io/crates/${pname}/${pname}-${version}.crate";
      src = pkgs.fetchurl { inherit url; sha256 = hash; name = "${pname}-${version}.tar.gz"; };
      # Take the dependency pins from the published crate itself.
      lock = pkgs.runCommand "${pname}-Cargo.lock" {} ''
        tar xOzf ${src} ${pname}-${version}/Cargo.lock > "$out"
      '';
    in pkgs.rustPlatform.buildRustPackage ({
      inherit pname version src;
      passthru.provenance = { source = "cargo"; inherit version releaseDate hash url; };
      cargoLock.lockFile = lock;
      nativeBuildInputs = [ pkgs.pkg-config ];
      buildInputs = [ pkgs.openssl ];
    } // extra);
in {
  terminal-control = crate "terminal-control" "1.2.1" "2026-09-04T15:12:50.029103Z"
    "d5467b4786c3eb69d0aa9668c9aebc4b66e6a20b0605427d45fdeaa4816cedd4" {
      nativeBuildInputs = [ pkgs.zig_0_15 pkgs.pkg-config pkgs.rustPlatform.bindgenHook ];
      preBuild = ''
        export ZIG_GLOBAL_CACHE_DIR="$TMPDIR/zig"
      '';
    };
  cargo-fframes = crate "cargo-fframes" "1.4.4" "2026-12-07T02:58:01.116317Z"
    "13aab5d9f761878bfdc8105c6d641857dbe56e00f9c7ee01f157ad48c1f5a748" {
      nativeBuildInputs = [ pkgs.pkg-config pkgs.rustPlatform.bindgenHook ];
      buildInputs = [ pkgs.openssl pkgs.alsa-lib pkgs.ffmpeg pkgs.fontconfig ];
    };
}
