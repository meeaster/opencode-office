{ config, lib, pkgs, ... }:
let
  inherit (lib) mkOption types;
  o = config.office;
  cfg = o.github;
  tools = import ../aws/tools.nix { inherit pkgs lib; };
  settings = { inherit (cfg) act readonly jira; opencode_mcp = cfg.opencodeMcp; executor_app = cfg.executorApp; };
in {
  options.office.github = {
    enable = lib.mkEnableOption "GitHub";
    act = mkOption { type = types.bool; default = true; };
    readonly = lib.mkEnableOption "request only GitHub read tools";
    opencodeMcp = mkOption { type = types.bool; default = true; };
    executorApp = lib.mkEnableOption "GitHub Executor app";
    jira = mkOption {
      default = [];
      type = types.listOf (types.submodule {
        options = {
          repository = mkOption { type = types.strMatching "[a-zA-Z0-9-]+/([a-zA-Z0-9._-]+|[*])"; };
          site = mkOption { type = types.strMatching "https://[a-zA-Z0-9.-]+(:[0-9]+)?/?"; };
        };
      });
    };
  };
  config = lib.mkMerge [
    { office.opencode.corePatches.github = lib.mkIf (o.opencode.bundles ? github) (import ../secrets/plugin.nix { inherit o pkgs lib; }); }
    (lib.mkIf cfg.enable (lib.mkMerge [
      { warnings = lib.optional (!o.opencode.enable) "office.github: plugin undelivered; enable office.opencode.enable"; }
      { office.opencode.bundles.github = lib.mkIf o.opencode.enable { inherit settings; }; }
      {
        assertions = [{ assertion = lib.length (lib.unique (map (x: lib.toLower x.repository) cfg.jira)) == lib.length cfg.jira; message = "duplicate GitHub Jira mapping"; }];
        office.desktop.pages.github = lib.mkIf (o.desktop.enable) ../../../packages/github/desktop/ui;
        office.desktop.apis.github = lib.mkIf (o.desktop.enable) (import ../desktop/adapt.nix {
          inherit pkgs;
          name = "github";
          settings = { inherit (cfg) jira; gh = "${lib.getBin o.tools.gh.package}/bin/gh"; };
          prepare = ''
            cp ${../../../packages/github/jira.ts} jira.ts
            substituteInPlace desktop/server/gh.ts --replace-fail '@office/core/tools/applied' '../../effect.mjs'
          '';
        });
        office.tools.gh = lib.mkIf o.desktop.enable { bins = [ "gh" ]; floors.desktop = "2.104.0"; };
        office.manifest.github = settings;
        office.tools = {
          actionlint = { bins = [ "actionlint" ]; floors.github = "1.7.12"; };
          shellcheck = { bins = [ "shellcheck" ]; floors.github = "0.11.0"; };
          zizmor = { bins = [ "zizmor" ]; floors.github = "1.33.1"; };
          act = lib.mkIf cfg.act { package = lib.mkDefault tools.act; bins = [ "act" ]; floors.github = "0.2.99"; };
        };
        office.checks.act = lib.mkIf cfg.act ''docker info >/dev/null 2>&1 || echo "act needs Docker" >&2'';
        office.executor.apps.github = lib.mkIf cfg.executorApp { source = ../../../packages/github/executor-app; };
        office.secretStore = lib.mkIf cfg.opencodeMcp {
          enable = lib.mkDefault true;
          entries."github.GITHUB_TOKEN".pattern = "^(github_pat_|ghp_|gho_|ghu_|ghs_)|^[a-f0-9]{40}$";
        };
      }
    ]))
  ];
}
