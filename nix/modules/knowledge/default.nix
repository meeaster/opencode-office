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
    assertions = [{ assertion = !m.enabled || config.office.opencode.enable;
      message = "knowledge.maintenance requires office.opencode.enable"; }
      { assertion = !m.enabled || m.models != null;
      message = "knowledge.maintenance requires coordinator, investigator and writer models"; }];
    office.desktop.pages.knowledge = lib.mkIf (config.office.desktop.enable) ../../../packages/knowledge/desktop/ui;
    office.desktop.apis.knowledge = lib.mkIf (config.office.desktop.enable) (import ../desktop/adapt.nix {
      inherit pkgs;
      name = "knowledge";
      settings = m;
    });
    office.agent.skills.knowledge-base = lib.mkIf (!config.office.opencode.enable) {
      source = ../../../packages/knowledge/skills/knowledge-base;
    };
    office.seeds.knowledge.source = ../../../packages/knowledge/seed/knowledge;
    warnings = lib.optional (!config.office.opencode.enable)
      "office.knowledge: plugin undelivered; enable office.opencode.enable";
    office.opencode.bundles.knowledge = lib.mkIf config.office.opencode.enable {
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
    office.catalog = lib.optionals m.enabled [ "python" ];
    office.tools = lib.mkIf m.enabled {
      python = { bins = [ "python3" ]; floors.knowledge = "3.11"; };
      bun = { bins = [ "bun" ]; floors.knowledge = "1"; };
    };
    office.opencode.settings.experimental = lib.mkIf m.enabled {
      codemode_agents = lib.mkDefault true;
      subagent_depth = lib.mkDefault 2;
    };
  };
}
