{ config, lib, pkgs, ... }:
let
  cfg = config.office.agent-desktop;
  releases = lib.importJSON ../../../packages/agent-desktop/releases.json;
  stock = import ./package.nix { inherit pkgs; inherit (config) office; };
  agent = config.office.tools.agent-desktop-windows.executables.agent-desktop;
in {
  options.office.agent-desktop = {
    enable = lib.mkEnableOption "Windows Agent Desktop";
    version = lib.mkOption { type = lib.types.enum (map (r: r.version) releases); default = "1.3.1"; };
  };
  config = lib.mkIf cfg.enable {
    office.tools.agent-desktop-windows = { inherit stock; bins = [ "agent-desktop" ]; floors.agent-desktop = cfg.version; };
    office.agent.mcp.agent-desktop.command = [ agent "mcp" ];
    office.checks.agent-desktop = "${agent} --version";
  };
}
