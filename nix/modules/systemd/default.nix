{ config, lib, pkgs, ... }:
let
  o = config.office;
  helper = pkgs.callPackage ../../pkgs/office.nix {};
  current = "${config.home.homeDirectory}/.local/share/office/current.json";
in {
  config = {
    assertions = lib.mapAttrsToList (id: service: {
      assertion = builtins.match "[A-Za-z0-9][A-Za-z0-9._-]*" id != null
        && !(lib.hasPrefix "job-" id) && lib.hasPrefix "${builtins.storeDir}/" service.unit;
      message = "office.services.${id}: use a simple service id outside job-* and a store unit";
    }) o.services;
    # Withdraw the previous owner's recorded services before its manifest and claim disappear.
    home.activation.officeWithdraw = lib.hm.dag.entryBetween [ "officeClaim" "linkGeneration" ] [ "writeBoundary" "officeGuard" ] ''
      if [[ -e ${lib.escapeShellArg current} ]]; then
        run ${pkgs.coreutils}/bin/env PATH="${pkgs.systemd}/bin:$PATH" OFFICE_MANIFEST=${lib.escapeShellArg current} ${helper}/bin/office down --withdraw ${o.manifestFile}
      fi
    '';
    home.activation.officeRestart = lib.mkIf (lib.any (s: s.afterUpgrade == "restart") (lib.attrValues o.services)
      || lib.any (job: job.enable) (lib.attrValues o.jobs))
      (lib.hm.dag.entryAfter [ "officeClaim" "linkGeneration" "reloadSystemd" "officeSkills" "officeShell" "onFilesChange" "officePlugins" "officeSeeds" ] ''
        run ${pkgs.coreutils}/bin/env PATH="${pkgs.systemd}/bin:$PATH" OFFICE_MANIFEST=${o.manifestFile} ${helper}/bin/office up --activation
      '');
  };
}
