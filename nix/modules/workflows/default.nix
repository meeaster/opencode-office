{ config, lib, ... }: {
  options.office.workflows.enable = lib.mkEnableOption "Office workflows";
  config = lib.mkIf config.office.workflows.enable {
    office.opencode.bundles.workflows = {};
  };
}
