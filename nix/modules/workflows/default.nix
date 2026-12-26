{ config, lib, pkgs, ... }:
let
  check = pkgs.writeShellScriptBin "office-workflows-check" ''
    exec ${pkgs.bun}/bin/bun --no-install --no-env-file --config=/dev/null ${./check.mjs} \
      ${lib.escapeShellArgs ([ config.office.dir ] ++ lib.attrNames config.office.agent.skills)}
  '';
in {
  options.office.workflows.enable = lib.mkEnableOption "Office workflows";
  config = lib.mkIf config.office.workflows.enable {
    office.desktop.pages.workflows = lib.mkIf (config.office.desktop.enable) ../../../packages/workflows/desktop/ui;
    office.desktop.apis.workflows = lib.mkIf (config.office.desktop.enable) (import ../desktop/adapt.nix {
      inherit pkgs;
      name = "workflows";
      prepare = ''
        cp ${../../../sdk/skill.ts} skill.ts
        substitute ${../../../packages/workflows/workflow.ts} workflow.ts \
          --replace-fail '@office/core/sdk/skill' './skill.ts'
      '';
    });
    warnings = lib.optional (!config.office.opencode.enable)
      "office.workflows: plugin undelivered; enable office.opencode.enable";
    office.opencode.bundles.workflows = lib.mkIf config.office.opencode.enable {};
    home.packages = [ check ];
    office.checks.workflows = "${check}/bin/office-workflows-check";
  };
}
