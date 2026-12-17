{ config, lib, ... }: {
  options.office.fanout.enable = lib.mkEnableOption "Office fanout";
  config = lib.mkIf config.office.fanout.enable {
    office.opencode.bundles.fanout = {};
    office.opencode.settings.experimental.codemode_agents = lib.mkDefault true;
  };
}
