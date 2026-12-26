{ config, lib, pkgs, ... }:
let
  cfg = config.office.blood;
  version = "0.0.23";
  rev = "f3fc22cb0beab5bef698feaf274a7d472deb61af";
  releases = lib.importJSON ../../policy/releases.json;
  compiler = releases."https://github.com/anomalyco/blood/releases/download/v${version}/blood-${version}-linux-x86_64.tar.gz";
  source = releases."https://codeload.github.com/anomalyco/blood/tar.gz/${rev}";
  archive = pkgs.fetchurl { inherit (source) url; sha256 = source.hash; };
  stock = pkgs.stdenvNoCC.mkDerivation {
    pname = "blood";
    inherit version;
    src = pkgs.fetchurl { inherit (compiler) url; sha256 = compiler.hash; };
    passthru = {
      provenance = compiler // { dependencies = [ source ]; };
      inherit rev;
    };
    nativeBuildInputs = [ pkgs.makeWrapper pkgs.patchelf pkgs.clang pkgs.lld ];
    # Blood binds the sysroot to the exact executable. Patch once, rebuild the
    # store from the matching sources and keep fixup from changing either.
    dontFixup = true;
    dontUnpack = true;
    installPhase = ''
      root="$out/share/blood/${version}"
      mkdir -p "$out/bin" "$root" src
      tar xzf "$src" -C "$root" blood
      patchelf --set-interpreter ${pkgs.stdenv.cc.bintools.dynamicLinker} \
        --set-rpath ${lib.makeLibraryPath [ pkgs.stdenv.cc.cc.lib pkgs.zlib ]} "$root/blood"
      tar xzf ${archive} --strip-components=1 -C src
      export HOME="$TMPDIR/home" BLOOD_CC="${pkgs.clang}/bin/clang"
      mkdir -p "$HOME"
      (cd src; BLOOD_STD_STORE=0 "$root/blood" build --std-store "$root/std-store")
      test -s "$root/std-store/sysroot.k2"
      mkdir -p "$root/skills"
      mv src/pkg src/LICENSE "$root/"
      mv src/skills/blood "$root/skills/"
      test -s "$root/skills/blood/SKILL.md"
      makeWrapper "$root/blood" "$out/bin/blood" \
        --set-default BLOOD_CC "$BLOOD_CC" \
        --set-default BLOOD_STD_STORE "$root/std-store" \
        --suffix PATH : ${lib.makeBinPath [ pkgs.clang pkgs.lld ]}
      ln -s blood "$out/bin/blood-${version}"
      ln -s "$root/std-store" "$out/bin/std-store"
    '';
    meta.platforms = [ "x86_64-linux" ];
  };
  tool = config.office.tools.blood;
in {
  options.office.blood.enable = lib.mkEnableOption "Blood compiler, standard library, packages and coding skill";
  options.office.blood.zeroDay = lib.mkEnableOption "zero-hour admission for the reviewed blood binary and matching source";
  config = lib.mkMerge [
    (lib.mkIf cfg.zeroDay {
      office.policy.zeroDayBundles.blood = [ compiler.url source.url ];
    })
    (lib.mkIf cfg.enable {
      office.tools.blood = {
        inherit stock;
        minAgeHours = lib.mkIf cfg.zeroDay 0;
        bins = [ "blood" "blood-${version}" ];
        floors.blood = version;
      };
      office.agent.skills.blood.source = "${tool.package}/share/blood/${version}/skills/blood";
      office.checks.blood = ''${tool.executables.blood} --version'';
    })
  ];
}
