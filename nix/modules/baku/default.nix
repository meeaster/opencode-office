{ config, lib, pkgs, ... }:
let
  cfg = config.office.baku;
  hip = import ./hip.nix { inherit pkgs lib; };
  stylePack = import ./style-pack.nix { inherit pkgs; };
  stock = import ./package.nix { inherit pkgs; inherit (config) office; };
  baku = config.office.tools.baku;
  probe = pkgs.writeShellScript "baku-probe" ''
    export PATH=${lib.makeBinPath [ pkgs.coreutils pkgs.gnugrep ]}
    [[ -c /dev/dxg ]] || { echo "Baku HIP needs WSL2 /dev/dxg and an AMD Windows driver" >&2; exit 1; }
    exec ${pkgs.bash}/bin/bash ${./probe.sh} ${baku.executables.ba}
  '';
in {
  options.office.baku = {
    enable = lib.mkEnableOption "Baku headless Blender";
    wslHip = lib.mkEnableOption "Cycles HIP with WSL ROCm";
  };
  config = lib.mkIf cfg.enable {
    office.tools.baku = {
      inherit stock; bins = [ "ba" ]; floors.baku = stock.version;
      companions = [ stylePack.provenance ] ++ lib.optionals cfg.wslHip hip.provenance;
    };
    office.agent.skills = {
      baku.source = "${baku.package}/runtime/skills/baku";
      style-pack.source = "${stylePack}";
    };
    office.agent.instructions.baku = lib.mkIf cfg.wslHip "For Cycles set device: 'GPU' and check that the result reports HIP.";
    office.checks.baku = ''
      ${baku.executables.ba} --version
      ${lib.optionalString cfg.wslHip "${probe}"}
    '';
    home.activation.bakuProbe = lib.mkIf cfg.wslHip (lib.hm.dag.entryBefore [ "writeBoundary" ] ''
      run ${probe}
    '');
  };
}
