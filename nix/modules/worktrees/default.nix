{ config, lib, pkgs, ... }: let
  check = pkgs.writeShellScriptBin "office-worktrees" ''
    export PATH=${lib.makeBinPath [ pkgs.gitMinimal ]}
    set -- ${lib.escapeShellArg config.office.dir}
    ${builtins.readFile ./check.sh}
  '';
in {
  options.office.worktrees.enable = lib.mkEnableOption "Office worktrees";
  config = lib.mkIf config.office.worktrees.enable {
    office.opencode.bundles.worktrees = {};
    home.packages = [ check ];
    office.checks.worktrees = "${check}/bin/office-worktrees";
    office.opencode.settings.worktree.directory = lib.mkDefault "${config.office.dir}/worktrees";
  };
}
