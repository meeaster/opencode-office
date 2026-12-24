{ pkgs, office, upstream ? null }:
let
  inherit (pkgs) lib;
  cfg = office.baku;
  hip = import ./hip.nix { inherit pkgs lib; };
  version = "0.6.1";
  pin = {
    source = "upstream-release";
    inherit version;
    releaseDate = "2026-12-14T00:07:19Z";
    sha256 = "182d3aaf7a930e3e9af3e64d5513d037b9e275691b5fc99cd3aec47c413281c3";
    url = "https://github.com/anomalyco/baku/releases/download/v${version}/baku-${version}-linux-x64.tar.zst";
  };
  deps = lib.makeLibraryPath (with pkgs; [
    stdenv.cc.cc.lib zlib libGL libx11 libxrender libxi libxfixes libxkbcommon
    libxxf86vm libxext libsm libice wayland vulkan-loader libdrm libxrandr
    libxcb libxml2 openssl numactl elfutils zstd
  ]);
in pkgs.stdenvNoCC.mkDerivation {
  pname = "baku";
  version = if upstream == null then version else upstream.version;
  passthru.provenance = if upstream == null then pin else office.tools.baku.lockedProvenance;
  src = if upstream == null then pkgs.fetchurl { inherit (pin) url sha256; } else upstream;
  nativeBuildInputs = [ pkgs.zstd pkgs.patchelf pkgs.makeWrapper ];
  dontFixup = true;
  installPhase = ''
    mkdir -p "$out/runtime" "$out/bin"
    cp -r bin lib skills "$out/runtime/"
    for program in "$out/runtime/bin/"{ba,ba-daemon}; do
      patchelf --set-interpreter ${pkgs.stdenv.cc.bintools.dynamicLinker} "$program"
    done
    makeWrapper "$out/runtime/bin/ba" "$out/bin/ba" \
      --prefix LD_LIBRARY_PATH : "$out/runtime/lib:$out/runtime/lib/lib:${deps}" \
      ${lib.optionalString cfg.wslHip ''
        --prefix LD_LIBRARY_PATH : "${hip}/opt/rocm-7.2.4/lib:${hip}/opt/rocm/lib:/usr/lib/wsl/lib" \
        --set HSA_ENABLE_DXG_DETECTION 1 --set BAKU_GPU 1 --set BAKU_CYCLES_DEVICE HIP \
      ''}--set BAKU_PREFIX "$out/runtime" --set BAKU_INSTALL "$out/bin"
    test -s "$out/runtime/skills/baku/SKILL.md"
    ${lib.optionalString (upstream != null) ''HOME="$TMPDIR" "$out/bin/ba" --version | grep -F "$version"''}
  '';
}
