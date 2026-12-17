{ config, lib, pkgs, ... }:
let
  inherit (lib) mkOption types;
  o = config.office;
  cfg = o.opencode;
  json = pkgs.formats.json {};
  bundle = types.submodule ({ name, config, ... }: {
    options = {
      origin = mkOption { type = types.enum [ "core" "local" "external" ]; default = "core"; };
      id = mkOption { type = types.strMatching "[a-zA-Z0-9][a-zA-Z0-9._-]*"; default = name; };
      source = mkOption { type = types.path; default = ../../../packages + "/${name}"; };
      patch = mkOption { type = types.lines; default = ""; };
      dependencies = mkOption { type = types.nullOr types.path; default = null; };
      settings = mkOption { type = types.attrsOf json.type; default = {}; };
      assets = mkOption { type = types.listOf (types.strMatching "[a-zA-Z0-9_-][a-zA-Z0-9_.-]*");
        default = lib.optional (builtins.pathExists (config.source + "/skills")) "skills"; };
    };
  });
  plugins = lib.mapAttrs (name: b: let
    prefix = { core = "office.core."; local = "office.${o.name}."; external = ""; }.${b.origin};
    id = prefix + b.id;
    entry = import ../../lib/plugin.nix {
      inherit pkgs name prefix;
      patch = lib.optionalString (b.origin == "core") (cfg.corePatches.${name} or "") + "\n" + b.patch;
      inherit (b) source dependencies id;
      core = b.origin == "core";
    };
  in {
    inherit id;
    inherit (b) settings;
    bundle = "${entry}";
    assets = lib.genAttrs b.assets (asset: "${b.source}/${asset}");
  }) cfg.bundles;
  plan = json.generate "office-plugins.json" {
    inherit plugins;
    inherit (cfg) serviceSettings;
    inherit (o) dir stateDir name;
    inherit (cfg) overlayRevision;
  };
  generation = builtins.unsafeDiscardStringContext (builtins.baseNameOf "${plan}");
  applied = "${o.stateDir}/applied/${generation}";
  run = "${pkgs.bun}/bin/bun --no-install --no-env-file --config=/dev/null ${./apply.mjs} ${plan}";
  panels = lib.mapAttrs (name: file: pkgs.linkFarm "office-panel-${name}" [
    { name = "gui-experimental.cjs"; path = file; }
    { name = "package.json"; path = json.generate "package.json" {
      name = "office-${name}";
      exports."./gui-experimental" = "./gui-experimental.cjs";
    }; }
  ]) cfg.panels;
  gui = pkgs.linkFarm "office-gui-config" [{
    name = "opencode.json";
    path = json.generate "opencode.json" { plugins = lib.mapAttrsToList (_: dir: "file://${dir}") panels; };
  }];
in {
  options.office.opencode = {
    serviceSettings = mkOption { type = types.attrsOf json.type; default = {}; internal = true; };
    corePatches = mkOption { type = types.attrsOf types.lines; default = {}; };
    bundles = mkOption { type = types.attrsOf bundle; default = {}; };
    overlayRevision = mkOption { type = types.ints.unsigned; default = 0; };
    panels = mkOption { type = types.attrsOf types.path; default = {}; };
    integration = {
      enable = lib.mkEnableOption "OpenCode authoring skills and skill filters";
      ignore_claude_synced_skills = mkOption { type = types.bool; default = true; };
      ignore_skill_folders = mkOption { type = types.listOf types.nonEmptyStr; default = []; };
    };
  };
  config = lib.mkMerge [
    {
      assertions = [
        { assertion = cfg.enable || (cfg.bundles == {} && cfg.panels == {});
          message = "OpenCode plugin and panel delivery requires office.opencode.enable"; }
        { assertion = lib.all (n: builtins.match "[a-zA-Z0-9][a-zA-Z0-9_-]*" n != null)
            (lib.attrNames (cfg.bundles // cfg.panels));
          message = "Use a package name, not a path, for bundles and panels"; }
        { assertion = lib.length (lib.unique (lib.mapAttrsToList (_: b: b.id) plugins)) == lib.length (lib.attrNames plugins);
          message = "OpenCode bundle IDs must be unique"; }
      ];
      home.activation.officePlugins = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
        ${if cfg.bundles == {} && cfg.serviceSettings == {} then ''
          if [[ -f ${lib.escapeShellArg "${o.stateDir}/applied/current.json"} ]]; then run ${run}; fi
        '' else "run ${run}"}
      '';
    }
    (lib.mkIf cfg.integration.enable {
      assertions = [{ assertion = cfg.enable;
        message = "office.opencode.integration requires office.opencode.enable"; }];
      office.opencode.bundles.opencode.settings = {
        inherit (cfg.integration) ignore_claude_synced_skills ignore_skill_folders;
      };
    })
    (lib.mkIf (cfg.bundles != {} || cfg.serviceSettings != {}) {
      office.manifest.applied = applied;
      office.checks.plugins = "${run} check";
    })
    (lib.mkIf (cfg.bundles != {}) {
      # Root all plugin and asset inputs in the held unit's closure.
      office.opencode.environment.OFFICE_PLUGIN_PLAN = "${plan}";
      office.agent.plugins = lib.mapAttrs' (name: b: lib.nameValuePair b.id {
        opencode.source = "${applied}/${name}";
      }) plugins;
    })
    (lib.mkIf (cfg.panels != {}) {
      office.manifest.panelConfig = "${gui}";
      home.packages = [ (pkgs.writeShellScriptBin "office-panels" ''
        set -eu
        export OPENCODE_CONFIG_DIR=${gui}
        exec "$@"
      '') ];
    })
  ];
}
