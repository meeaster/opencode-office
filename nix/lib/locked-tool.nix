{ pkgs, toolsLock }:
let
  inherit (pkgs) lib;
  recipes = ../modules/tools/recipes;
  lock = if toolsLock == null || !builtins.pathExists toolsLock then {}
    else lib.importJSON toolsLock;
in id:
let
  pin = if lock.version or null == 1 then lock.tools.${id} or null else null;
  recipe = lib.importJSON (recipes + "/${id}/recipe.json");
in
if (builtins.readDir recipes).${id} or null != "directory"
then throw "office.tools.${id}: no upstream recipe; set package explicitly"
else if pin == null
then throw "office.tools.${id}: missing tools.lock.json entry for ${pkgs.stdenv.hostPlatform.system}; run office update"
else import ./tool.nix { inherit pkgs recipe pin; }
