{ config, lib, pkgs, ... }:
let
  inherit (lib) mkOption types;
  cfg = config.office;
  catalog = import ./catalog.nix { inherit pkgs; };
in {
  options.office = {
    catalog = mkOption {
      type = types.listOf (types.enum (lib.attrNames catalog));
      default = [];
      description = "Tools to expose independently of other packages.";
    };
    policy.ages = mkOption {
      type = types.attrsOf types.ints.unsigned;
      default = {};
      description = "Stricter minimum release age in hours per consuming package.";
    };
  };
  config = {
    assertions = [{
      assertion = cfg.policy.minimumReleaseAgeHours >= 72;
      message = "office.policy.minimumReleaseAgeHours must be at least 72";
    }];
    office.tools = lib.genAttrs cfg.catalog (id:
      let item = catalog.${id}; in {
        package = lib.mkDefault item.package;
        bins = item.bins;
        floors.catalog = item.minimum or "0";
      });
  };
}
