{ config, lib, pkgs, ... }:
let
  inherit (lib) mkOption types;
  o = config.office;
  json = pkgs.formats.json {};
  runtimePath = (types.addCheck types.str (s:
    lib.hasPrefix "/" s && !(lib.hasInfix "//" s) && !(builtins.hasContext s) &&
    !(lib.hasPrefix "${builtins.storeDir}/" s) &&
    !(lib.any (part: lib.elem part [ "." ".." ]) (lib.splitString "/" s)))) // { description = "absolute runtime string outside the Nix store"; };
  registry = type: mkOption { type = types.attrsOf type; default = {}; };
  record = options: registry (types.submodule { inherit options; });
  str = mkOption { type = types.str; };
  managing = o.machine.manage || o.tools != {} || o.services != {} || o.lifecycle != {} || o.agent.runtimes != [] ||
    lib.any (job: job.enable) (lib.attrValues o.jobs);
  claim = "${config.home.homeDirectory}/.local/state/office/machine.json";
  identity = pkgs.writeText "office-owner.json" (builtins.toJSON {
    inherit (o) name dir stateDir;
  });
  usage = builtins.fromJSON (builtins.readFile ../../helper/usage.json);
  helper = pkgs.callPackage ../../pkgs/office.nix {
    # Admission keeps its trusted gh. Only the selected CLI belongs on the user's PATH.
    exposeGh = !(o.tools ? gh) || o.tools.gh.exposed == pkgs.gh;
  };
in {
  imports = [ ./tools.nix ];
  options.office = {
    name = mkOption { type = types.strMatching "[a-z0-9][a-z0-9-]{0,31}"; };
    dir = mkOption { type = runtimePath; default = "${config.home.homeDirectory}/office"; };
    stateDir = mkOption { type = runtimePath; default = "${config.home.homeDirectory}/.local/state/office/${o.name}"; };
    helper.enable = mkOption { type = types.bool; default = true; };
    cli.commands = record {
      description = mkOption { type = types.nonEmptyStr; };
      executable = mkOption {
        type = types.coercedTo types.package toString
          (types.addCheck types.str (s: lib.hasPrefix "${builtins.storeDir}/" s && builtins.hasContext s));
        description = "Executable in the Nix store, e.g. a writeShellScript derivation.";
      };
    };
    machine.manage = mkOption {
      type = types.bool;
      default = false;
      description = "Set true for other machine-wide resources.";
    };
    seeds = record {
      source = mkOption { type = types.unique { message = "Duplicate seed destination; choose a distinct path."; } types.path; };
      owner = mkOption { type = types.nonEmptyStr; default = "office"; };
    };
    jobs = record {
      enable = mkOption { type = types.bool; default = true; };
      schedule = str;
      command = mkOption { type = types.nullOr types.str; default = null; };
    };
    checks = registry types.str;
    secrets = record { path = mkOption { type = runtimePath; }; };
    lifecycle = registry types.str;
    services = record {
      unit = str;
      afterUpgrade = mkOption { type = types.enum [ "hold" "restart" ]; default = "hold"; };
    };
    policy.minimumReleaseAgeHours = mkOption { type = types.ints.unsigned; default = 72; };
    manifest = mkOption { type = json.type; default = {}; };
    manifestFile = mkOption { type = types.package; readOnly = true; };
  };
  config = {
    assertions = lib.mapAttrsToList (name: job: {
      assertion = job.command != null;
      message = "office.jobs.${name}: remove the stale override or enable the module defining its command";
    }) o.jobs ++ lib.mapAttrsToList (name: _: {
      assertion = builtins.match "[a-z][a-z0-9-]*" name != null &&
        !(builtins.hasAttr name (usage.Core // usage.Maintenance)) && name != "help";
      message = "office.cli.commands.${name}: invalid or reserved office command name";
    }) o.cli.commands;
    home.packages = lib.optional o.helper.enable helper;
    office.manifest = {
      inherit (o) name dir stateDir cli jobs services lifecycle policy;
      machine = { inherit claim managing; };
      seeds = lib.mapAttrs (_: seed: "${seed.source}") o.seeds;
      secrets = lib.mapAttrs (_: secret: secret.path) o.secrets;
      checks = lib.mapAttrs (n: script: "${pkgs.writeShellScript "office-check-${n}" ''
        set -euo pipefail
        ${script}
      ''}") o.checks;
    };
    office.manifestFile = json.generate "office-${o.name}.json" o.manifest;
    home.file.".local/share/office/current.json".source = o.manifestFile;
    home.activation.officeGuard = lib.hm.dag.entryBefore [ "writeBoundary" ] ''
      officeClaimFile=${lib.escapeShellArg claim}
      if [[ -e "$officeClaimFile" ]]; then
        officeOwner=$(${pkgs.jq}/bin/jq -er '.name | strings' "$officeClaimFile")
        if [[ "$officeOwner" != ${lib.escapeShellArg o.name} ]]; then
          echo "Office $officeOwner owns this user ($officeClaimFile). Stop its services and activate $officeOwner without machine contributions to withdraw the claim. Use office release from $officeOwner when available." >&2
          exit 1
        fi
      fi
    '';
    home.activation.officeClaim = lib.hm.dag.entryAfter [ "writeBoundary" ] (if managing then ''
      run ${pkgs.coreutils}/bin/install -Dm600 ${identity} "$officeClaimFile"
    '' else ''
      run ${pkgs.coreutils}/bin/rm -f "$officeClaimFile"
    '');
  };
}
