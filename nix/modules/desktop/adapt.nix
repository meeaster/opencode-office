# Reuse the page's own decoders, projections and request validation. Only
# runtime imports enter this closure, not the package SDK or Office CLI.
{ pkgs, name, settings ? {}, prepare ? "" }:
let
  inherit (import ./runtime.nix { inherit pkgs; }) deps;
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
