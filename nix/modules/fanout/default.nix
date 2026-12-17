{ config, lib, ... }: {
  options.office.fanout.enable = lib.mkEnableOption "Office fanout";
  config = lib.mkIf config.office.fanout.enable {
    assertions = [{ assertion = config.office.opencode.enable;
      message = "office.fanout requires office.opencode.enable"; }];
    office.opencode.bundles.fanout = {};
    office.opencode.settings.experimental.codemode_agents = lib.mkDefault true;
  };
}
