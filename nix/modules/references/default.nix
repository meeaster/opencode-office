{ config, lib, ... }:
let
  inherit (config.office.workspace) references;
in {
  options.office.workspace.references = import ../repos/entries.nix { inherit lib; references = true; };
  config = lib.mkIf (references != {}) {
    office.agent.instructions.references = lib.concatStringsSep "\n" (
      [ "# Read-only references (office references update)" ] ++
      lib.mapAttrsToList (name: r: "- `references/${name}/`: ${r.description}") references);
  };
}
