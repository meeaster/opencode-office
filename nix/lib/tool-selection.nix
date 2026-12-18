# Home Manager checks every assertion before exposing even config.office.
# Resolve the same modules lazily for initial discovery. Export only metadata:
# evaluating or building a profile still requires the full Home Manager checks.
{ home-manager, pkgs }:
{ modules, inputs ? {}, extraSpecialArgs ? {} }:
let
  path = home-manager + "/modules";
  lib = import (path + "/lib/stdlib-extended.nix") pkgs.lib;
  hmModules = import (path + "/modules.nix") { inherit pkgs lib; check = true; minimal = false; };
  evaluated = lib.evalModules {
    class = "homeManager";
    specialArgs = { modulesPath = toString path; inherit inputs; } // extraSpecialArgs;
    modules = [ ../modules ] ++ modules ++ hmModules ++ [{
      programs.home-manager.path = home-manager.outPath;
      nixpkgs = { config = lib.mkDefault pkgs.config; inherit (pkgs) overlays; };
    }];
  };
  o = evaluated.config.office;
in {
  inherit (o) policy;
  update = {
    recipes = "${../modules/tools/recipes}";
    inherit (pkgs.stdenv.hostPlatform) system;
  };
  tools = lib.mapAttrs (_: t:
    { inherit (t) source recipe hold floors; }
    // lib.optionalAttrs (t.minAgeHours != null) { inherit (t) minAgeHours; }) o.tools;
}
