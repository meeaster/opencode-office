{ config, lib, pkgs, ... }:
let
  o = config.office;
  inherit (lib) mkOption types;
  cfg = config.office.design;
  settings = { inherit (cfg) port url oauth; executor_app = cfg.executorApp; opencode_mcp = cfg.opencodeMcp; };
  keys = {
    DOOP_DB_PASSWORD.generate = "hex";
    DOOP_SECRETS_ENCRYPTION_KEYS = { generate = "base64"; prefix = "k1:"; };
    DOOP_BETTER_AUTH_SECRET.generate = "hex";
  };
in {
  options.office.design = {
    enable = lib.mkEnableOption "Doop";
    port = mkOption { type = types.port; default = 41441; };
    url = mkOption { type = types.str; default = ""; };
    executorApp = lib.mkEnableOption "Doop Executor app";
    oauth = mkOption { type = types.bool; default = true; };
    opencodeMcp = mkOption { type = types.bool; default = !cfg.executorApp; };
  };
  config = lib.mkMerge [
    { office.opencode.corePatches.design = lib.mkIf (o.opencode.bundles ? design) (import ../secrets/plugin.nix { inherit o pkgs lib; }); }
    (lib.mkIf cfg.enable (lib.mkMerge [
      { warnings = lib.optional (!o.opencode.enable) "office.design: plugin undelivered; enable office.opencode.enable"; }
      { office.opencode.bundles.design = lib.mkIf o.opencode.enable { inherit settings; }; }
      {
        office.compose.enable = lib.mkDefault true;
        office.compose.services.design = {
          source = ../../../packages/design/compose.yaml;
          generated = lib.mapAttrs (name: _: "design.${name}") keys;
          environment = {
            DOOP_PORT = toString cfg.port;
            DOOP_URL = cfg.url;
            DOOP_EXECUTOR_APP = lib.boolToString cfg.executorApp;
            DOOP_OAUTH = lib.boolToString cfg.oauth;
          };
        };
        office.secretStore.enable = lib.mkDefault true;
        office.secretStore.entries = lib.mapAttrs' (name: v: lib.nameValuePair "design.${name}" v) keys //
          lib.optionalAttrs cfg.opencodeMcp { "design.DOOP_AGENT_KEY".pattern = "^dpk_"; };
        office.executor.apps.doop = lib.mkIf cfg.executorApp { owner = "design"; source = ../../../packages/design/executor-app; inherit settings; };
      }
    ]))
  ];
}
