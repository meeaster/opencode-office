{ config, lib, pkgs, ... }:
let
  inherit (config.office) agent stateDir;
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
  options.office.claude.enable = lib.mkEnableOption "Claude Code delivery (bring your own claude)";
  config = lib.mkIf config.office.claude.enable {
    office.agent.runtimes = [ "claude" ];
    office.manifest.claude = { configDir = "${configDir}"; mcp = "${mcp}"; };
    home.packages = [ (pkgs.writeShellScriptBin "office-claude" ''
      set -eu
      value=false
      for arg in "$@"; do
        if $value; then value=false; continue; fi
        case "$arg" in
          update|upgrade|install|plugin|plugins) echo "blocked: Claude runtime installer" >&2; exit 1 ;;
          --model|--agent|--output-format|--input-format|--settings|--system-prompt|--append-system-prompt|--permission-mode|--session-id|--max-budget-usd|--fallback-model|--effort) value=true ;;
          -p|--print|--) break ;;
          -*) ;;
          *) break ;;

        esac
      done
      export DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 CLAUDE_CONFIG_DIR=${lib.escapeShellArg "${stateDir}/claude"}
      mkdir -p "$CLAUDE_CONFIG_DIR"
      ${import ../../lib/claude.nix { inherit lib pkgs; inherit (config.office) dir; }}
      exec claude --plugin-dir ${configDir} --mcp-config ${mcp} \
        ${lib.optionalString (agent.instructionsFile != null) "--append-system-prompt-file ${agent.instructionsFile}"} "$@"
    '') ];
  };
}
