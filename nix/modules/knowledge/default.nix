{ config, lib, pkgs, ... }:
let
  inherit (lib) types mkOption;
  cfg = config.office.knowledge;
  model = mkOption { type = types.strMatching "[^/#[:space:]]+/[^#[:space:]]+(#[^/#[:space:]]+)?"; };
  m = cfg.maintenance;
in {
  options.office.knowledge = {
    enable = lib.mkEnableOption "knowledge index, authoring skill and maintenance";
    maintenance = {
      enabled = lib.mkEnableOption "daily maintenance";
      directories = mkOption { type = types.nonEmptyListOf (types.addCheck types.nonEmptyStr
        (s: !(lib.hasPrefix "/" s || lib.elem ".." (lib.splitString "/" s)))); default = [ "." ]; };
      schedule = mkOption { type = types.strMatching "([01][0-9]|2[0-3]):[0-5][0-9]"; default = "09:00"; };
      timezone = mkOption { type = types.nonEmptyStr; default = "local"; };
      models = mkOption { type = types.nullOr (types.submodule {
        options = { coordinator = model; investigator = model; writer = model; };
      }); default = null; };
    };
  };
  config = lib.mkIf cfg.enable {
    assertions = [{ assertion = !m.enabled || m.models != null;
      message = "knowledge.maintenance requires coordinator, investigator and writer models"; }];
    office.desktop.pages.knowledge = lib.mkIf (config.office.desktop.enable) ../../../packages/knowledge/desktop/ui;
    office.seeds.knowledge.source = ../../../packages/knowledge/seed/knowledge;
    office.opencode.bundles.knowledge = {
      source = pkgs.runCommand "knowledge-assets" {} ''
        mkdir "$out"
        cp -r ${../../../packages/knowledge}/{skills,maintenance} "$out/"
        chmod -R u+w "$out/maintenance"
        substituteInPlace "$out/maintenance/review.py" \
          --replace-fail 'Path(__file__).resolve()' 'Path(__file__).absolute()' \
          --replace-fail 'next((path.parent for path in PACKAGE.parents if path.name == ".office"), None)' 'Path(json.loads((PACKAGE.parent / "settings.json").read_text())["root"])' \
          --replace-fail 'office is None or PACKAGE.parent.parent != office / ".office/runtime/plugins/knowledge"' 'PACKAGE.parent.name != "knowledge" or PACKAGE.parent.parent.parent.name != "applied"'
      '';
      settings.maintenance = lib.filterAttrs (_: v: v != null) m;
      assets = [ "skills" "maintenance" ];
    };
    home.packages = lib.optionals m.enabled [ pkgs.python3 pkgs.bun ];
    office.opencode.settings.experimental = lib.mkIf m.enabled {
      codemode_agents = lib.mkDefault true;
      subagent_depth = lib.mkDefault 2;
    };
  };
}
