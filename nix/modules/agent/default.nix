{ config, lib, pkgs, ... }:
let
  inherit (lib) mkOption types;
  cfg = config.office.agent;
  inherit (config.office) secrets;
  json = pkgs.formats.json {};
  strings = mkOption { type = types.attrsOf types.str; default = {}; };
  collection = options: mkOption {
    type = types.attrsOf (types.submodule { inherit options; });
    default = {};
  };
  mcp = types.submodule ({ name, config, ... }: {
    options = {
      command = mkOption { type = types.unique { message = "Choose one MCP command."; } (types.nonEmptyListOf types.str); };
      environment = strings;
      secretEnv = strings;
      launch = mkOption { type = types.listOf types.str; readOnly = true; };
    };
    config.launch = if config.secretEnv == {} then config.command else [
      "${pkgs.writeShellScript "office-mcp-${name}" ''
        set -eu
        ${lib.concatStrings (lib.mapAttrsToList (var: key: ''
          file=${lib.escapeShellArg (secrets.${key}.path or "/missing")}
          [[ -f $file && -s $file && -O $file && $(${pkgs.coreutils}/bin/stat -c %a "$file") =~ ^[46]00$ ]] || {
            echo "MCP secret $file must be a nonempty file owned by the current user with mode 400 or 600" >&2
            exit 1
          }
          export ${var}="$(< "$file")"
        '') config.secretEnv)}
        exec "$@"
      ''}"
    ] ++ config.command;
  });
in {
  options.office.agent = {
    skills = collection { source = mkOption { type = types.path; }; };
    mcp = mkOption { type = types.attrsOf mcp; default = {}; };
    instructions = strings;
    plugins = collection {
      opencode = mkOption {
        type = types.nullOr (types.submodule {
          options.source = mkOption { type = types.path; };
          options.options = mkOption { type = json.type; default = {}; };
        });
        default = null;
      };
    };
    runtimes = mkOption { type = types.listOf types.str; default = []; };
    instructionsFile = mkOption { type = types.nullOr types.package; readOnly = true; };
  };
  config = {
    office.agent.instructionsFile = if cfg.instructions == {} then null else
      pkgs.writeText "office-${config.office.name}-instructions.md"
        (lib.concatStringsSep "\n" (lib.attrValues cfg.instructions));
    assertions = lib.concatLists (lib.mapAttrsToList (n: m: lib.mapAttrsToList (var: key: {
      assertion = builtins.match "[A-Za-z_][A-Za-z_0-9]*" var != null && secrets ? ${key};
      message = "office.agent.mcp.${n}.secretEnv.${var}: use a valid variable and declare office.secrets.${key}";
    }) m.secretEnv) cfg.mcp) ++ lib.mapAttrsToList (n: _: {
      assertion = builtins.match "[A-Za-z0-9][A-Za-z0-9._-]*" n != null;
      message = "office.agent.skills.${n}: use one directory name";
    }) cfg.skills;
    warnings = lib.optional (cfg.runtimes == [] && (cfg.skills // cfg.mcp // cfg.plugins // cfg.instructions) != {})
      "office.agent: no runtime enabled; contributions will not be delivered";
  };
}
