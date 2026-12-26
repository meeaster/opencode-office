{ config, lib, pkgs, ... }:
let
  inherit (lib) mkOption types;
  o = config.office;
  cfg = o.opencode;
  json = pkgs.formats.json {};
  sops = if (o.tools ? sops) && (o.tools.sops ? package) then o.tools.sops.package else pkgs.sops;
  helper = pkgs.callPackage ../../pkgs/office.nix {};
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
      patch = b.patch;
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
    binding = {
      sops = "${sops}/bin/sops";
      inherit (o.secretStore) identity;
      secretsDir = o.secretStore.directory;
      officeBin = "${helper}/bin/office";
    };
  };
  generation = builtins.unsafeDiscardStringContext (builtins.baseNameOf "${plan}");
  applied = "${o.stateDir}/applied/${generation}";
  run = "${pkgs.bun}/bin/bun --no-install --no-env-file --config=/dev/null ${./apply.mjs} ${plan}";
  # Rune confines icon and module paths to each plugin's own directory.
  desktopPlugins = pkgs.runCommand "office-rune-plugins" {} (''
    mkdir -p "$out"
  '' + lib.concatStrings (lib.mapAttrsToList (name: dir: ''
    test -s ${dir}/plugin.toml
    test -s ${dir}/init.js
    cp -R ${dir} "$out/office-${name}"
  '') cfg.desktopPlugins));
in {
  options.office.opencode = {
    serviceSettings = mkOption { type = types.attrsOf json.type; default = {}; internal = true; };
    bundles = mkOption { type = types.attrsOf bundle; default = {}; };
    pluginPlan = mkOption { type = types.package; internal = true; readOnly = true; };
    overlayRevision = mkOption { type = types.ints.unsigned; default = 0; };
    desktopPlugins = mkOption { type = types.attrsOf types.path; default = {}; };
    integration = {
      enable = lib.mkEnableOption "OpenCode authoring skills and skill filters";
      ignore_claude_synced_skills = mkOption { type = types.bool; default = true; };
      ignore_skill_folders = mkOption { type = types.listOf types.nonEmptyStr; default = []; };
    };
  };
  config = lib.mkMerge [
    {
      assertions = [
        { assertion = cfg.enable || (cfg.bundles == {} && cfg.desktopPlugins == {});
          message = "OpenCode server and desktop plugin delivery requires office.opencode.enable"; }
        { assertion = lib.all (n: builtins.match "[a-zA-Z0-9][a-zA-Z0-9_-]*" n != null)
            (lib.attrNames (cfg.bundles // cfg.desktopPlugins));
          message = "Use a package name, not a path, for bundles and desktop plugins"; }
        { assertion = lib.length (lib.unique (lib.mapAttrsToList (_: b: b.id) plugins)) == lib.length (lib.attrNames plugins);
          message = "OpenCode bundle IDs must be unique"; }
      ];
      # Materialize plugins before activation publishes any watched configuration.
      home.activation.officePlugins = lib.hm.dag.entryBetween [ "linkGeneration" ] [ "writeBoundary" "officeWithdraw" ] ''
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
      office.opencode.pluginPlan = plan;
      office.agent.plugins = lib.mapAttrs' (name: b: lib.nameValuePair b.id {
        opencode.source = "${applied}/${name}";
      }) plugins;
    })
    (lib.mkIf cfg.enable {
      office.windows.installs = lib.mkIf o.windows.enable {
        rune = {
          kind = "sync";
          adapter = "rune";
          source = desktopPlugins;
          target = { root = "roaming"; path = "rune-opencode.stable/plugins"; };
        };
        opencode = lib.mkIf cfg.windowsDesktop {
          kind = "installer";
          adapter = "opencode";
          source = "https://github.com/anomalyco/opencode/releases/download";
          version = lib.getVersion o.tools.opencode.package;
          target = { root = "local"; path = "Programs/OpenCode"; };
        };
      };
      home.activation.officeDesktopPlugins = lib.hm.dag.entryAfter [ "officeClaim" ] ''
        run ${pkgs.bun}/bin/bun --no-install --no-env-file --config=/dev/null ${../../helper}/desktop-plugins.ts ${o.name} ${desktopPlugins} ${lib.escapeShellArg config.xdg.dataHome}
      '';
    })
  ];
}
