{ pkgs }:
let
  locked = pname: version: releaseDate: script:
    let
      src = ./. + "/${pname}";
      # Node 26's V8 lacks a symbol required by the locked better-sqlite3.
      nodejs = if pname == "openwiki" then pkgs.nodejs_24 else pkgs.nodejs_26;
      lock = src + "/package-lock.json";
      pin = (builtins.fromJSON (builtins.readFile lock)).packages."node_modules/${pname}";
    in assert pin.version == version;
       assert (import ../../policy/coverage.nix { inherit (pkgs) lib; }).npm lock;
       pkgs.buildNpmPackage {
      inherit pname version src nodejs;
      passthru.provenance = {
        inherit version releaseDate;
        source = "npm";
        artifacts = map (p: p.resolved) (pkgs.lib.attrValues (removeAttrs (pkgs.lib.importJSON lock).packages [ "" ]));
        url = pin.resolved;
        hash = pin.integrity;
        lockSha256 = builtins.hashFile "sha256" lock;
      };
      npmDeps = pkgs.importNpmLock { npmRoot = src; };
      npmConfigHook = pkgs.importNpmLock.npmConfigHook;
      npmFlags = [ "--ignore-scripts" ];
      dontNpmBuild = true;
      nativeBuildInputs = [ pkgs.makeWrapper pkgs.python3 pkgs.autoPatchelfHook ];
      buildInputs = [ pkgs.stdenv.cc.cc.lib ];
      installPhase = pkgs.lib.optionalString (pname == "openwiki") ''
        (cd node_modules/better-sqlite3 && ${nodejs}/bin/node \
          ${nodejs}/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js rebuild --nodedir=${nodejs})
      '' + ''
        mkdir -p "$out/libexec/${pname}" "$out/bin"
        cp -rL node_modules "$out/libexec/${pname}/"
        makeWrapper "$out/libexec/${pname}/node_modules/${pname}/${script}" "$out/bin/${pname}" \
          --prefix PATH : ${pkgs.lib.makeBinPath [ nodejs pkgs.bun ]}
      '';
    };
in {
  opencode-drive = locked "opencode-drive" "2.5.0" "2026-12-01T03:56:09.575Z" "bin/opencode-drive";
  openwiki = locked "openwiki" "0.9.0" "2026-11-05T08:39:39.467Z" "dist/cli/cli.js";
}
