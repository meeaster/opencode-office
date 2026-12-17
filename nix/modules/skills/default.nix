{ config, lib, pkgs, ... }:
let
  inherit (lib) mkOption types;
  o = config.office;
  cfg = o.skills;
  selected = lib.filterAttrs (_: x: x.enable) cfg.sources;
  plan = pkgs.writeText "office-skills.json" (builtins.toJSON {
    inherit (o) dir stateDir;
    offers = lib.mapAttrs (_: x: { inherit (x) enable; source = "${x.source}"; }) cfg.sources;
    wanted = if cfg.enable then lib.mapAttrs (_: x: "${x.source}") o.agent.skills else {};
  });
  run = "${pkgs.bun}/bin/bun --no-install --no-env-file --config=/dev/null ${./links.mjs} ${plan}";
in {
  options.office.skills = {
    enable = lib.mkEnableOption "standalone skills";
    sources = mkOption {
      type = types.attrsOf (types.submodule {
        options = {
          source = mkOption { type = types.path; };
          enable = mkOption { type = types.bool; default = true; };
        };
      });
      default = {};
    };
  };
  config = lib.mkMerge [
    {
      home.activation.officeSkills = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
        ${if cfg.enable then "run ${run} apply" else ''
          if [[ -f ${lib.escapeShellArg "${o.stateDir}/skills.json"} ]]; then run ${run} apply; fi
        ''}
      '';
    }
    (lib.mkIf cfg.enable {
      warnings = lib.optional (!o.opencode.enable) "office.skills: plugin undelivered; enable office.opencode.enable";
      office.agent.skills = lib.mapAttrs (_: v: { inherit (v) source; }) selected;
      office.opencode.bundles = lib.mkIf o.opencode.enable { skills = {}; };
      office.checks.skills = "${run} check";
      home.packages = [ (pkgs.writeShellScriptBin "office-skills" ''
        exec ${run} "''${1:-list}"
      '') ];
    })
  ];
}
