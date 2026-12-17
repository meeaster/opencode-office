# Reuse the page's own decoders, projections and request validation. Only
# runtime imports enter this closure, not the package SDK or Office CLI.
{ pkgs, name, settings ? {}, prepare ? "" }:
let
  src = ./runtime;
  ledger = pkgs.lib.importJSON ./ledger.json;
  admitted = pin: let entry = ledger.${pin.resolved} or {}; in
    entry.verdict or null == "allowed" && entry.integrity or null == pin.integrity &&
    entry.version or null == pin.version && entry.sfw or null == "1.16.1";
  pins = (pkgs.lib.importJSON ./runtime/package-lock.json).packages;
  deps = assert pkgs.lib.all admitted (builtins.attrValues (removeAttrs pins [ "" ]));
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
  package = ../../../packages + "/${name}/desktop";
  adapter = ../. + "/${name}/desktop.mjs";
  runtime = pkgs.runCommand "desktop-${name}" {} ''
    mkdir -p "$out/desktop/server"
    cd "$out"
    ${pkgs.lib.optionalString (name != "cron") ''
      ln -s ${deps}/node_modules .
      cp ${./effect.mjs} effect.mjs
    ''}
    cp ${adapter} index.mjs
    cp ${pkgs.writeText "settings.json" (builtins.toJSON settings)} settings.json
    ${if name == "cron" then "" else if name == "atlassian" then "cp ${package}/*.ts desktop/" else
      "cp ${package}/server/*.ts desktop/server/"}
    chmod -R u+w desktop
    ${prepare}
  '';
in "${runtime}/index.mjs"
