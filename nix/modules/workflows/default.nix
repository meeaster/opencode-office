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
    office.opencode.bundles.workflows = {};
    home.packages = [ check ];
    office.checks.workflows = "${check}/bin/office-workflows-check";
  };
}
