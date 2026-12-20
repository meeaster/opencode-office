{ config, lib, pkgs, ... }:
let
  inherit (lib) types mkOption;
  cfg = config.office.datadog;
  tools = import ../aws/tools.nix { inherit pkgs lib; };
in {
  options.office.datadog = {
    enable = lib.mkEnableOption "Datadog";
    pup = mkOption { type = types.bool; default = true; };
    opencodeMcp = mkOption { type = types.bool; default = true; };
    site = mkOption { type = types.strMatching "(((us|ap)[0-9]+[.])?datadoghq[.]com|datadoghq[.]eu)"; default = "datadoghq.com"; };
    toolsets = mkOption { type = types.listOf (types.strMatching "[a-z][a-z0-9_-]*"); default = []; };
  };
  config = lib.mkIf cfg.enable {
    assertions = [{ assertion = lib.unique cfg.toolsets == cfg.toolsets; message = "office.datadog.toolsets must be unique"; }];
    office.tools.pup = lib.mkIf cfg.pup { package = lib.mkDefault tools.pup; bins = [ "pup" ]; floors.datadog = "3.2.1"; };
    office.opencode.settings.mcp.servers.datadog = lib.mkIf (config.office.opencode.enable && cfg.opencodeMcp) {
      type = "remote";
      url = "https://mcp.${cfg.site}/v1/mcp" + lib.optionalString (cfg.toolsets != []) "?toolsets=${lib.concatStringsSep "," cfg.toolsets}";
    };
  };
}