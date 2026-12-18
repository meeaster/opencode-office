{ config, lib, ... }:
let
  inherit (lib) mkOption types;
  cfg = config.office.warming;
  duration = min: types.addCheck types.str (s:
    let parts = builtins.match "(([0-9]+)h)?(([0-9]+)m)?(([0-9]+)s)?" s;
        number = n: let v = builtins.elemAt parts n; in if v == null then 0 else lib.toIntBase10 v;
    in parts != null && number 1 * 3600 + number 3 * 60 + number 5 > min);
  optional = type: mkOption { type = types.nullOr type; default = null; };
in {
  options.office.warming = {
    enable = lib.mkEnableOption "OpenCode prompt cache warming and desktop plugin";
    desktopPlugin = mkOption { type = types.bool; default = cfg.enable; };
    cacheTTL = mkOption { type = duration 30; default = "5m"; };
    window = mkOption { type = duration 0; default = "30m"; };
    models = mkOption { type = types.attrsOf (types.submodule {
      options = { cacheTTL = optional (duration 30); window = optional (duration 0); };
    }); default = {}; };
  };
  config = lib.mkMerge [
    (lib.mkIf cfg.desktopPlugin { office.opencode.desktopPlugins.warming = ../../../packages/warming/rune; })
    (lib.mkIf cfg.enable {
      assertions = [{ assertion = config.office.opencode.enable;
        message = "office.warming requires office.opencode.enable"; } { assertion = lib.all (s: builtins.match "[^/#[:space:]]+/[^#[:space:]]+" s != null) (lib.attrNames cfg.models);
        message = "warming.models keys must be provider/model"; }];
      office.opencode.bundles.warming.settings = {
        inherit (cfg) cacheTTL window;
        models = lib.mapAttrs (_: lib.filterAttrs (_: v: v != null)) cfg.models;
      };
    })
  ];
}
