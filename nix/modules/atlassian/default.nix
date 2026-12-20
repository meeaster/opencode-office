{ config, lib, pkgs, ... }:
let
  inherit (lib) types mkOption;
  cfg = config.office.atlassian;
  tools = import ../tools/npm.nix { inherit pkgs; };
  skills = pkgs.runCommand "twg-skills" {} ''
    mkdir -p "$out"
    OFFICE_PACKAGE_DATA="$out" OFFICE_TOOL=${config.office.tools.twg.package}/bin/twg \
      ${pkgs.bash}/bin/bash ${../../../packages/atlassian/collect-skills.sh}
  '';
in {
  options.office.atlassian = {
    enable = lib.mkEnableOption "Atlassian";
    twg = mkOption { type = types.bool; default = true; };
    skills = mkOption { type = types.bool; default = true; };
    opencodeMcp = mkOption { type = types.bool; default = true; };
    jira = mkOption {
      default = null;
      type = types.nullOr (types.submodule {
        options = {
          site = mkOption { type = types.strMatching "https://[a-z0-9][a-z0-9-]*[.]atlassian[.]net"; };
          boards = mkOption { type = types.nonEmptyListOf (types.ints.between 1 2147483647); };
        };
      });
    };
  };
  config = lib.mkIf cfg.enable {
    assertions = [{ assertion = cfg.jira == null || lib.unique cfg.jira.boards == cfg.jira.boards; message = "office.atlassian.jira.boards must be unique"; }];
    office.desktop.pages.atlassian = lib.mkIf (config.office.desktop.enable && cfg.twg) ../../../packages/atlassian/desktop/ui;
    office.desktop.apis.atlassian = lib.mkIf (config.office.desktop.enable && cfg.twg) (import ../desktop/adapt.nix {
      inherit pkgs;
      name = "atlassian";
      settings = { inherit (cfg) jira; twg = "${lib.getBin config.office.tools.twg.package}/bin/twg"; };
      prepare = ''
        substituteInPlace desktop/twg.ts --replace-fail '@office/core/tools/applied' '../effect.mjs'
      '';
    });
    office.manifest.atlassian = { inherit (cfg) jira; };
    office.tools.twg = lib.mkIf cfg.twg {
      package = lib.mkIf (!(lib.elem "twg" (config.office.catalog or []))) (lib.mkDefault tools.twg);
      bins = [ "twg" ];
      floors.atlassian = "1.5.0";
    };
    office.agent.skills = lib.mkIf (cfg.twg && cfg.skills) (lib.genAttrs [ "twg" "twg-jira" "twg-confluence" ]
      (id: { source = "${skills}/skills/${id}"; }));
    office.opencode.settings.mcp.servers.atlassian = lib.mkIf (config.office.opencode.enable && cfg.opencodeMcp) {
      type = "remote"; url = "https://mcp.atlassian.com/v2/mcp";
    };
  };
}