{ pkgs }:
let
  inherit (pkgs) lib;
  catalog = import ./catalog.nix { inherit pkgs; };
  machine = lib.filterAttrs (_: item: item ? baseline) catalog;
  entry = id: item:
    let
      shipped = lib.getVersion item.package;
      # ImageMagick calls its release revision _N in mise and -N in nixpkgs.
      normalize = lib.replaceStrings [ "_" "-" ] [ "." "." ];
      delta = builtins.compareVersions (normalize shipped) (normalize item.baseline);
    in {
      inherit (item) baseline consumers;
      inherit shipped;
      executables = item.bins;
      source = item.package.provenance.source or "nixpkgs";
      difference = if delta == 0 then "same" else if delta < 0 then "older" else "newer";
    };
  rows = lib.mapAttrs entry machine;
  floors = lib.mapAttrs (id: item: {
    inherit (item) minimum bins;
    shipped = lib.getVersion item.package;
    satisfied = import ./at-least.nix lib (lib.getVersion item.package) item.minimum;
  }) (lib.filterAttrs (_: item: item.minimum != "0") catalog);
in {
  inherit floors;
  intentionalRemovals = [ "openwiki" "terminal-control" ];
  tools = lib.mapAttrs (id: item: {
    variants = { ${id} = item; };
    verdict = "unrun";
  }) rows;
}
