{ config, lib, pkgs, ... }:
let
  cfg = config.office.baku;
  windows = import ./windows.nix { inherit pkgs lib; office = config.office; };
  hip = import ./hip.nix { inherit pkgs lib; };
  version = "0.6.1";
  pin = {
    source = "upstream-release";
    inherit version;
    releaseDate = "2026-12-14T00:07:19Z";
    sha256 = "182d3aaf7a930e3e9af3e64d5513d037b9e275691b5fc99cd3aec47c413281c3";
    url = "https://github.com/anomalyco/baku/releases/download/v${version}/baku-${version}-linux-x64.tar.zst";
  };
  skills = pin // {
    sha256 = "edba0fb02736ac0db3e17f35c3fb97d35c698da873304fd43c7305ba87fdb134";
    url = "https://codeload.github.com/anomalyco/baku/tar.gz/refs/tags/v${version}";
  };
  deps = lib.makeLibraryPath (with pkgs; [
    stdenv.cc.cc.lib zlib libGL libx11 libxrender libxi libxfixes libxkbcommon
    libxxf86vm libxext libsm libice wayland vulkan-loader libdrm libxrandr
    libxcb libxml2 openssl numactl elfutils zstd
  ]);
  baku = pkgs.stdenvNoCC.mkDerivation {
    pname = "baku";
    inherit version;
    passthru.provenance = pin // { dependencies = [ skills ] ++ lib.optionals cfg.wslHip hip.provenance ++ windows.provenance; };
    src = pkgs.fetchurl { inherit (pin) url sha256; };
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
      tar xzf ${pkgs.fetchurl { inherit (skills) url sha256; }} --strip-components=3 \
        -C "$out/runtime/skills" baku-${version}/.opencode/skills/style-pack
      cd "$out/runtime/skills"
      test -s style-pack/references/anatomy.md
      test -s baku/SKILL.md
      # The upstream description contains a colon followed by a space.
      substituteInPlace style-pack/SKILL.md --replace-fail $'\ndescription: ' $'\ndescription: >-\n  '
    '';
  };
  probe = pkgs.writeShellScript "baku-probe" ''
    export PATH=${lib.makeBinPath [ pkgs.coreutils pkgs.gnugrep ]}
    [[ -c /dev/dxg ]] || { echo "Baku HIP needs WSL2 /dev/dxg and an AMD Windows driver" >&2; exit 1; }
    exec ${pkgs.bash}/bin/bash ${./probe.sh} ${baku}/bin/ba
  '';
in {
  options.office.baku = {
    enable = lib.mkEnableOption "Baku headless Blender";
    wslHip = lib.mkEnableOption "Cycles HIP with WSL ROCm";
    windowsBlender = lib.mkOption { type = lib.types.either lib.types.bool (lib.types.strMatching "/.+"); default = false; };
    hipDevice = lib.mkOption { type = lib.types.str; default = ""; };
  };
  config = lib.mkIf cfg.enable {
    home.packages = lib.optional (cfg.windowsBlender != false) windows.command;
    office.agent.instructions.baku-windows = lib.mkIf (cfg.windowsBlender != false) "For Windows Cycles HIP use office-baku-render scene.blend output.png [frame] or scene.blend frames-dir first last.";
    office.tools.baku = { package = baku; bins = [ "ba" ]; floors.baku = version; };
    office.agent.skills = lib.genAttrs [ "baku" "style-pack" ] (id: { source = "${baku}/runtime/skills/${id}"; });
    office.agent.instructions.baku = lib.mkIf cfg.wslHip "For Cycles set device: 'GPU' and check that the result reports HIP.";
    office.checks.baku = ''
      ${baku}/bin/ba --version
      ${lib.optionalString cfg.wslHip "${probe}"}
    '';
    home.activation.bakuProbe = lib.mkIf cfg.wslHip (lib.hm.dag.entryBefore [ "writeBoundary" ] ''
      run ${probe}
    '');
  };
}
