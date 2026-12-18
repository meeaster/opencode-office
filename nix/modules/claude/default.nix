{ config, lib, pkgs, ... }:
let
  inherit (config.office) agent stateDir;
  cfg = config.office.claude;
  package = import ./package.nix { inherit lib pkgs; native = config.office.tools.claude.package; };
  executable = if cfg.provision then "${package}/bin/claude" else "claude";
  json = pkgs.formats.json {};
  configDir = pkgs.linkFarm "office-claude" (lib.mapAttrsToList (id: skill: {
    name = "skills/${id}"; path = skill.source;
  }) agent.skills ++ [ {
    name = ".claude-plugin/plugin.json";
    path = json.generate "plugin.json" { name = "office-${config.office.name}"; };
  } ]);
  mcp = json.generate "office-mcp.json" {
    mcpServers = lib.mapAttrs (_: m: {
      command = lib.head m.launch;
      args = lib.tail m.launch;
      env = m.environment;
    }) agent.mcp;
  };
in {
  options.office.claude = {
    enable = lib.mkEnableOption "Claude Code delivery";
    provision = lib.mkEnableOption "generation-owned Claude Code instead of an installed claude on PATH";
    acceptLicense = lib.mkEnableOption "acceptance of Anthropic's unfree Claude Code license";
  };
  config = lib.mkIf cfg.enable {
    assertions = [{
      assertion = !cfg.provision || cfg.acceptLicense;
      message = "office.claude.provision requires explicit office.claude.acceptLicense";
    }];
    office.tools.claude = lib.mkIf cfg.provision {
      source = lib.mkDefault "upstream";
      stock = (import pkgs.path {
        inherit (pkgs.stdenv.hostPlatform) system;
        config.allowUnfreePredicate = p: lib.getName p == "claude-code";
      }).claude-code;
      exposed = package;
      bins = [ "claude" ];
      floors.claude = "2.1.331";
    };
    office.opencode.environment.OPENCODE_CLAUDE_PATH = lib.mkIf (cfg.provision && config.office.opencode.enable) executable;
    office.agent.runtimes = [ "claude" ];
    office.manifest.claude = { inherit executable; inherit (cfg) provision; configDir = "${configDir}"; mcp = "${mcp}"; };
    home.packages = [ (pkgs.writeShellScriptBin "office-claude" ''
      set -eu
      ${import ../../lib/app-guard.nix "Claude"}
      export DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 CLAUDE_CONFIG_DIR=${lib.escapeShellArg "${stateDir}/claude"}
      mkdir -p "$CLAUDE_CONFIG_DIR"
      ${import ../../lib/claude.nix { inherit lib pkgs; inherit (config.office) dir; }}
      unset FORCE_AUTOUPDATE_PLUGINS
      exec ${executable} --plugin-dir ${configDir} --mcp-config ${mcp} \
        ${lib.optionalString (agent.instructionsFile != null) "--append-system-prompt-file ${agent.instructionsFile}"} "$@"
    '') ];
  };
}
