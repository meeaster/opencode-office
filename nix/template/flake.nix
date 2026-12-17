{
  inputs.office.url = "github:meeaster/opencode-office";
  outputs = inputs@{ office, ... }:
    let
      profiles = {
        personal = { inherit inputs; modules = [ ./office.nix ]; };
        work = { inherit inputs; modules = [ ./office.nix office.homeModules.notes ./work.nix ]; };
      };
    in {
      homeConfigurations = builtins.mapAttrs (_: office.lib.mkOffice) profiles;
      officeSelections = builtins.mapAttrs (_: office.lib.toolSelection) profiles;
    };
}
