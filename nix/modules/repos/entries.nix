{ lib, references ? false }:
let
  inherit (lib) mkOption types;
  entry = types.submodule {
    options = {
      usage = mkOption {
        type = types.enum [ "workspace" "executable" "both" ];
        default = "workspace";
        description = "Use executable for scripts, plugins, hooks, builds, agent delivery or PATH; both applies the same admission when also used as workspace content.";
      };
      url = mkOption ({
        type = if references then types.nonEmptyStr else types.nullOr types.nonEmptyStr;
        description = "Public Git URL; authenticate separately with SSH or a credential helper.";
      } // lib.optionalAttrs (!references) { default = null; });
      ref = mkOption { type = types.nullOr (types.strMatching "[a-zA-Z0-9_./][a-zA-Z0-9_./+-]*"); default = null; };
      description = mkOption { type = types.str; default = ""; };
      owner = mkOption { type = types.nonEmptyStr; default = "office.nix"; };
    };
  };
in mkOption {
  type = types.attrsOf (types.unique { message = "Duplicate workspace entry; choose a distinct checkout name."; } entry);
  default = {};
}
