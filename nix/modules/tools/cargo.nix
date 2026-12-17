{ pkgs }:
let
  ghostty = rec {
    dependencies = builtins.fromJSON (builtins.readFile ./ghostty-deps.json);
    source = "upstream-release";
    version = "a887df42c56f6de86c0fe6da9c4eeca37931e083";
    releaseDate = "2026-07-11T21:47:59Z";
    url = "https://codeload.github.com/ghostty-org/ghostty/tar.gz/${version}";
    hash = "sha256-+0svn/oK8SWYMEH9vk75TT+nn7ny0iucITwOOEeoZrY=";
  };
  crate = pname: version: releaseDate: hash: extra:
    let
      url = "https://static.crates.io/crates/${pname}/${pname}-${version}.crate";
      src = pkgs.fetchurl { inherit url; sha256 = hash; name = "${pname}-${version}.tar.gz"; };
      lock = (import ../../policy/coverage.nix { inherit (pkgs) lib; }).crate pname version hash;
    in builtins.seq lock (pkgs.rustPlatform.buildRustPackage ({
      inherit pname version src;
      passthru.provenance = {
        source = "cargo";
        artifacts = map (p: "https://static.crates.io/crates/${p.name}/${p.name}-${p.version}.crate")
          (builtins.filter (p: p ? source) (builtins.fromTOML (builtins.readFile lock)).package);
        inherit version releaseDate hash url;
        dependencies = pkgs.lib.optional (pname == "terminal-control") ghostty;
      };
      cargoLock.lockFile = lock;
      nativeBuildInputs = [ pkgs.pkg-config ];
      buildInputs = [ pkgs.openssl ];
    } // extra));
in {
  terminal-control = crate "terminal-control" "1.2.1" "2026-09-04T15:12:50.029103Z"
    "d5467b4786c3eb69d0aa9668c9aebc4b66e6a20b0605427d45fdeaa4816cedd4" {
      nativeBuildInputs = [ pkgs.pkg-config pkgs.rustPlatform.bindgenHook ];
      # portable-pty starts the test command in HOME.
      preCheck = ''
        export RUST_TEST_THREADS=1
        export HOME="$TMPDIR/home"
        mkdir -p "$HOME"
      '';
      # Zig's setup hook would take over Cargo's buildPhase.
      preBuild = ''
        export PATH="${pkgs.zig_0_15}/bin:$PATH"
        test "$(zig version)" = "0.15.2"
        export ZIG_GLOBAL_CACHE_DIR="$TMPDIR/zig"
        export GHOSTTY_SOURCE_DIR="$TMPDIR/ghostty"
        export GHOSTTY_ZIG_SYSTEM_DIR="$TMPDIR/zig-system"
        cp -rL ${pkgs.libghostty-vt.deps} "$GHOSTTY_ZIG_SYSTEM_DIR"
        chmod u+w "$GHOSTTY_ZIG_SYSTEM_DIR"
        ${pkgs.lib.concatMapStrings (pin: ''
          mkdir "$GHOSTTY_ZIG_SYSTEM_DIR/${pin.id}"
          tar xzf ${pkgs.fetchurl { inherit (pin) url hash; }} -C "$GHOSTTY_ZIG_SYSTEM_DIR/${pin.id}" --strip-components=1
        '') ghostty.dependencies}
        mkdir "$GHOSTTY_SOURCE_DIR"
        tar xzf ${pkgs.fetchurl { inherit (ghostty) url hash; }} -C "$GHOSTTY_SOURCE_DIR" --strip-components=1
      '';
    };
  cargo-fframes = crate "cargo-fframes" "1.4.4" "2026-12-07T02:58:01.116317Z"
    "13aab5d9f761878bfdc8105c6d641857dbe56e00f9c7ee01f157ad48c1f5a748" {};
}
