{ config, lib, ... }: {
  options.office.commit-hooks.enable = lib.mkEnableOption "generation-bound pre-commit in the workspace Git root";
  config = lib.mkIf config.office.commit-hooks.enable {
    office.tools.pre-commit = { bins = [ "pre-commit" ]; floors.commit-hooks = "4.7.0"; };
  };
}
