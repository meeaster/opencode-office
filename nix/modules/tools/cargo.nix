{ pkgs }:
let
  crate = pname: version: releaseDate: hash:
    let
      url = "https://static.crates.io/crates/${pname}/${pname}-${version}.crate";
      src = pkgs.fetchurl { inherit url; sha256 = hash; name = "${pname}-${version}.tar.gz"; };
      lock = (import ../../policy/coverage.nix { inherit (pkgs) lib; }).crate pname version hash;
    in builtins.seq lock (pkgs.rustPlatform.buildRustPackage {
      inherit pname version src;
      passthru.provenance = {
        source = "cargo";
        artifacts = map (p: "https://static.crates.io/crates/${p.name}/${p.name}-${p.version}.crate")
          (builtins.filter (p: p ? source) (builtins.fromTOML (builtins.readFile lock)).package);
        inherit version releaseDate hash url;
      };
      cargoLock.lockFile = lock;
      nativeBuildInputs = [ pkgs.pkg-config ];
      buildInputs = [ pkgs.openssl ];
    });
in {
  cargo-fframes = crate "cargo-fframes" "1.4.4" "2026-12-07T02:58:01.116317Z"
    "13aab5d9f761878bfdc8105c6d641857dbe56e00f9c7ee01f157ad48c1f5a748";
}
