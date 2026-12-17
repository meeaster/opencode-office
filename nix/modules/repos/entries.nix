{ lib, references ? false }:
let
  inherit (lib) mkOption types;
  entry = types.submodule {
    options = {
      usage = mkOption {
        type = types.enum [ "workspace" "executable" ];
        default = "workspace";
        description = "Use executable for any code consumed by Office, even if also read as content.";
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
