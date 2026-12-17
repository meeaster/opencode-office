{
  inputs.office.url = "github:meeaster/opencode-office";
  outputs = inputs@{ office, ... }: {
    homeConfigurations = {
      personal = office.lib.mkOffice { inherit inputs; modules = [ ./office.nix ]; };
      work = office.lib.mkOffice {
        inherit inputs;
        modules = [ ./office.nix office.homeModules.notes ./work.nix ];
      };
    };
  };
}
