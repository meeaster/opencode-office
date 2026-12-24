{ stdenv, lib, fetchurl, autoPatchelfHook, zlib, openssl, makeWrapper, staged ? null, version ? "1.100.1" }:
let
  linux = "x86_64-unknown-linux-gnu";
  pin = name: target: hash: {
    source = "upstream-release";
    inherit version hash;
    releaseDate = "2026-11-27T23:59:59Z";
    url = "https://static.rust-lang.org/dist/2026-11-27/${name}-${version}-${target}.tar.xz";
  };
  pins = if staged != null then staged.pins else [
    (pin "rustc" linux "e8e8f0a79da23a7526aea34f2da59e96ea8f51e4ef5e5a3831f71f41e63a495e")
    (pin "cargo" linux "f0a81f7ea2e3238e85fadb3b9f5bc03111ed368697a04dd350567f6ed836d638")
    (pin "rust-std" linux "27c6ff8ce7d6a968dc98c74e0c214a92a1e7b61d7c2b027189040bc649a4bdc1")
    (pin "rust-std" "x86_64-pc-windows-msvc" "d0c5ef973943cc926f5d57716ffbaec82f94f30557da4607a668ba9b09b922a6")
    (pin "rustfmt" linux "26c96dbf9253c9be9c340233d91ca9e385095335fd8a97a2698373e188620461")
    (pin "clippy" linux "b52b5e99cefde12a46f861c39f335a4fc441e5c56bddf1f4884536ebf29a6fd7")
  ];
in stdenv.mkDerivation ({
  pname = "rust-windows";
  inherit version;
  passthru.provenance = builtins.head pins // { dependencies = builtins.tail pins; };
  srcs = if staged != null then staged.sources else map (p: fetchurl { inherit (p) url; sha256 = p.hash; }) pins;
  sourceRoot = ".";
  nativeBuildInputs = [ autoPatchelfHook makeWrapper ];
  buildInputs = [ stdenv.cc.cc.lib zlib openssl ];
  dontStrip = true;
  installPhase = ''
    for installer in */install.sh; do
      bash "$installer" --prefix="$out" --disable-ldconfig
    done
    wrapProgram "$out/bin/rustc" --suffix PATH : ${lib.makeBinPath [ stdenv.cc ]}
  '';
} // lib.optionalAttrs (staged != null) {
  unpackPhase = ''for file in $srcs; do tar xJf "$file"; done'';
  doInstallCheck = true;
  installCheckPhase = ''
    "$out/bin/rustc" --version | grep -F "rustc $version "
    "$out/bin/cargo" --version | grep -F "cargo $version "
    test -d "$out/lib/rustlib/x86_64-pc-windows-msvc/lib"
  '';
})
