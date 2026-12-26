{ pkgs }:
let
  inherit (pkgs) lib;
  src = ./runtime;
  lock = ./runtime/package-lock.json;
  ledger = lib.importJSON ../../policy/ledger.json;
in {
  deps = assert (import ../../policy/coverage.nix { inherit lib; }).npm lock;
    pkgs.buildNpmPackage {
      inherit src;
      pname = "desktop-runtime";
      version = "1.0.0";
      npmDeps = pkgs.importNpmLock { npmRoot = src; };
      npmConfigHook = pkgs.importNpmLock.npmConfigHook;
      npmFlags = [ "--ignore-scripts" ];
      dontNpmBuild = true;
      installPhase = "mkdir -p $out; cp -rL node_modules $out/";
    };
  acquisitions = lib.mapAttrs' (_: p:
    let pin = ledger.${p.resolved}; in lib.nameValuePair ("desktop-" + pin.name) {
      inherit (pin) source version url releaseDate;
      hash = pin.integrity;
    }) (removeAttrs (lib.importJSON lock).packages [ "" ]);
}
