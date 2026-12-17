{ config, lib, pkgs, ... }:
let
  o = config.office;
  cfg = o.codex;
  inherit (o.tools.codex) package;
  inherit (o) agent;
  base = ".local/share/office/${o.name}/codex";
  home = "${config.home.homeDirectory}/${base}";
  native = (pkgs.formats.toml {}).generate "config.toml" {
    check_for_update_on_startup = false;
    mcp_servers = lib.mapAttrs (_: m: {
      command = lib.head m.launch;
      args = lib.tail m.launch;
      env = m.environment;
    }) agent.mcp;
  };
in {
  options.office.codex = {
    enable = lib.mkEnableOption "Codex with office-local config";
    package = lib.mkOption { type = lib.types.package; default = pkgs.codex; };
  };
  config = lib.mkIf cfg.enable {
    office.agent.runtimes = [ "codex" ];
    office.manifest.codex.home = home;
    office.tools.codex = { stock = cfg.package; bins = [ "codex" ]; floors.codex = "0"; };
    office.checks.codex = "${package}/bin/codex --version";
    home.file = {
      "${base}/config.toml".source = native;
    } // lib.optionalAttrs (agent.instructionsFile != null) {
      "${base}/AGENTS.md".source = agent.instructionsFile;
    } // lib.mapAttrs' (id: skill: lib.nameValuePair "${base}/skills/${id}" { inherit (skill) source; }) agent.skills;
    home.packages = [ (pkgs.writeShellScriptBin "office-codex" ''
      ${import ../../lib/app-guard.nix "Codex"}
      export CODEX_HOME=${lib.escapeShellArg home}
      exec ${package}/bin/codex "$@"
    '') ];
  };
}
