{ config, lib, pkgs, ... }:
let
  inherit (lib) mkOption types;
  o = config.office;
  cfg = o.executor;
  settings = { inherit (cfg) port; catalog_apps = cfg.catalogApps; catalog_only_context = cfg.catalogOnlyContext; owner_store = cfg.ownerStore; };
in {
  options.office.executor = {
    enable = lib.mkEnableOption "Executor";
    port = mkOption { type = types.port; default = 41440; };
    ownerStore = mkOption { type = types.strMatching "secrets/[a-zA-Z0-9_-]+[.]enc[.]json"; default = "secrets/executor-owner.enc.json"; };
    catalogOnlyContext = lib.mkEnableOption "listing only catalog apps in session guidance, ignoring retained app folders and old contribution records";
    catalogApps = mkOption { type = types.listOf (types.strMatching "[a-z0-9][a-z0-9-]*"); default = []; };
    apps = mkOption {
      default = {};
      type = types.attrsOf (types.submodule ({ name, ... }: {
        options = {
          owner = mkOption { type = types.strMatching "[a-z0-9][a-z0-9-]*"; default = name; };
          source = mkOption { type = types.path; };
          settings = mkOption { type = (pkgs.formats.json {}).type; default = null; };
        };
      }));
    };
    opencodeApp = lib.mkEnableOption "starter OpenCode app";
    modules = mkOption { type = types.str; default = "${o.dir}/node_modules"; description = "Screened node_modules containing apps and app dependencies"; };
  };
  config = lib.mkMerge [
    { assertions = [
      { assertion = cfg.enable || cfg.apps == {}; message = "Executor apps require office.executor.enable"; }
      { assertion = lib.unique cfg.catalogApps == cfg.catalogApps; message = "office.executor.catalogApps must be unique"; }
    ]; }
    (lib.mkIf cfg.enable (lib.mkMerge [
      { warnings = lib.optional (!o.opencode.enable) "office.executor: plugin undelivered; enable office.opencode.enable"; }
      { office.opencode.bundles.executor = lib.mkIf o.opencode.enable { inherit settings; }; }
      {
        office.cli.commands.apps = {
          description = "Manage Executor apps";
          executable = "${pkgs.callPackage ../../pkgs/office.nix {}}/libexec/office-apps";
        };
        office.secretStore.enable = lib.mkDefault true;
        office.compose.enable = lib.mkDefault true;
        office.compose.services.executor = {
          source = ../../../packages/executor/compose.yaml;
          hook = ./compose.ts;
          environment.EXECUTOR_PORT = toString cfg.port;
        };
        office.executor.apps.opencode = lib.mkIf cfg.opencodeApp { source = ../../../packages/opencode/executor-app; };
        office.manifest.executor = {
          inherit (cfg) port catalogApps modules ownerStore;
          apps = lib.mapAttrs (_: app: { source = "${app.source}"; inherit (app) settings owner; }) cfg.apps;
          tsc = "${pkgs.typescript}/bin/tsc";
        };
        office.checks.executor = "office apps check";
      }
    ]))
  ];
}
