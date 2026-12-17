{ config, lib, pkgs, ... }: let
  check = pkgs.writeShellScriptBin "office-worktrees" ''
    export PATH=${lib.makeBinPath [ pkgs.gitMinimal ]}
    set -- ${lib.escapeShellArg config.office.dir}
    ${builtins.readFile ./check.sh}
  '';
in {
  options.office.worktrees.enable = lib.mkEnableOption "Office worktrees";
  config = lib.mkIf config.office.worktrees.enable {
    warnings = lib.optional (!config.office.opencode.enable)
      "office.worktrees: plugin undelivered; enable office.opencode.enable";
    office.opencode.bundles.worktrees = lib.mkIf config.office.opencode.enable {};
    home.packages = [ check ];
    office.checks.worktrees = "${check}/bin/office-worktrees";
    office.opencode.settings.worktree.directory = lib.mkIf config.office.opencode.enable (lib.mkDefault "${config.office.dir}/worktrees");
  };
}
