{
  description = "Office for Home Manager";
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/d815b463e76b8d814df2662ae6eabf3151e1f9aa";
    home-manager = {
      url = "github:nix-community/home-manager/2020811f261f0a8257e5da64fcff740fb11e6b2e";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };
  outputs = { self, nixpkgs, home-manager }:
    let
      system = "x86_64-linux";
      inherit (nixpkgs) lib;
      pkgs = import nixpkgs { inherit system; overlays = [ self.overlays.default ]; };
      collect = dir: load: lib.mapAttrs' (file: _: lib.nameValuePair
        (lib.removeSuffix ".nix" file) (load (dir + "/${file}")))
        (lib.filterAttrs (file: kind: kind == "regular" && lib.hasSuffix ".nix" file)
          (builtins.readDir dir));
    in {
      overlays.default = final: _: {
        officePackages = collect ./nix/pkgs (path: final.callPackage path { });
      };
      homeModules = { default = ./nix/modules; } // collect ./nix/presets lib.id;
      lib = {
        toolSelection = import ./nix/lib/tool-selection.nix { inherit home-manager pkgs; };
        ociImage = import ./nix/lib/oci-image.nix;
        mkOffice = { modules, inputs ? {}, extraSpecialArgs ? {} }:
          home-manager.lib.homeManagerConfiguration {
            inherit pkgs;
            modules = [ self.homeModules.default ] ++ modules;
            extraSpecialArgs = { inherit inputs; } // extraSpecialArgs;
          };
      };
      templates.default = {
        path = ./nix/template;
        description = "An empty office with personal and work profiles";
      };
      devShells.${system}.default = import ./nix/modules/tools/project.nix { inherit pkgs; };
      packages.${system} = pkgs.officePackages // {
        home-manager = home-manager.packages.${system}.home-manager;
        boot = pkgs.buildEnv {
          name = "office-test-tools";
          paths = with pkgs; [
            util-linux jq coreutils findutils gnugrep gnused gawk diffutils bash
            curl git procps iproute2 file gnutar gzip bun openssl getent
          ];
        };
      };
      checks.${system}.empty = (self.lib.mkOffice {
        modules = [{
          home = { username = "dev"; homeDirectory = "/home/dev"; stateVersion = "26.11"; };
          office.name = "empty";
        }];
      }).activationPackage;
    };
}
