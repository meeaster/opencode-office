{ config, lib, ... }: {
  options.office.scratch.enable = lib.mkEnableOption "Office scratch";
  config = lib.mkIf config.office.scratch.enable {
    office.opencode.bundles.scratch = {};
  };
}
