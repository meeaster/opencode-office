{ config, lib, pkgs, ... }:
let
  o = config.office;
  helper = pkgs.callPackage ../../pkgs/office.nix {};
in {
  config = {
    assertions = lib.mapAttrsToList (name: seed: {
      assertion = lib.hasPrefix "${builtins.storeDir}/" "${seed.source}";
      message = "office.seeds.${name}: use a public source from the flake or a derivation";
    }) o.seeds;
    office.checks.seeds = lib.mkIf (o.seeds != {}) "exec ${helper}/libexec/office-seeds diff";
    office.manifest.seedOwners = lib.mapAttrs (_: seed: seed.owner) o.seeds;
    office.manifest.seedDiff = lib.mkIf (o.seeds != {}) "${pkgs.diffutils}/bin/diff";
    home.activation.officeSeeds = lib.hm.dag.entryAfter [ "officeClaim" ] ''
      if [[ ${if o.seeds != {} then "1" else "0"} == 1 || -e ${lib.escapeShellArg "${o.dir}/.office/seeds/receipts.json"} ]]; then
        run env OFFICE_MANIFEST=${o.manifestFile} ${helper}/libexec/office-seeds apply
      fi
    '';
  };
}
