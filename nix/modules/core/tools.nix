{ config, lib, pkgs, ... }:
let
  inherit (lib) mkOption types;
  inherit (config.office) tools;
  tool = types.submodule ({ name, config, ... }: {
    options = {
      package = mkOption {
        type = types.package;
        default = pkgs.${name} or (throw "office.tools.${name}: set package explicitly");
      };
      floors = mkOption { type = types.attrsOf types.str; default = {}; };
      bins = mkOption { type = types.listOf (types.strMatching "[a-zA-Z0-9_+.-]+"); default = []; };
      hold = mkOption { type = types.nullOr types.str; default = null; };
      provenance = mkOption {
        type = (pkgs.formats.json {}).type;
        default = config.package.provenance or {
          source = "nixpkgs";
          version = lib.getVersion config.package;
        };
      };
    };
  });
  verified = id: t: pkgs.symlinkJoin {
    name = "office-tool-${lib.strings.sanitizeDerivationName id}";
    paths = [ (lib.getBin t.package) ];
    postBuild = lib.concatMapStrings (bin: ''
      test -f "$out/bin/${bin}" && test -x "$out/bin/${bin}" || {
        echo ${lib.escapeShellArg "office.tools.${id}: no executable ${bin}"} >&2; exit 1
      }
    '') (lib.unique t.bins);
  };
in {
  options.office.tools = mkOption { type = types.attrsOf tool; default = {}; };
  config = {
    assertions = lib.concatLists (lib.mapAttrsToList (id: t:
      let version = lib.getVersion t.package; in [
        {
          assertion = t.floors != {} && t.bins != [];
          message = "office.tools.${id}: remove the stale override or declare bins and a consumer floor";
        }
        {
          assertion = t.hold == null || t.hold == version;
          message = "office.tools.${id}: select a package matching hold ${toString t.hold} (got ${version})";
        }
      ] ++ lib.mapAttrsToList (who: floor: {
        assertion = import ../tools/at-least.nix lib version floor;
        message = "office.tools.${id}: ${who} needs >= ${floor}; got ${version}";
      }) t.floors) tools);
    home.packages = lib.mapAttrsToList verified tools;
    office.manifest.tools = lib.mapAttrs (_: t: {
      inherit (t) floors hold provenance;
      version = lib.getVersion t.package;
      bins = lib.genAttrs t.bins (bin: "${lib.getBin t.package}/bin/${bin}");
    }) tools;
  };
}
