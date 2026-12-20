{ config, lib, pkgs, ... }:
let
  inherit (config.office.workspace) references;
in {
  options.office.workspace.references = import ../repos/entries.nix { inherit lib; references = true; };
  options.office.references.refresh.enable = lib.mkEnableOption "daily reference refresh";
  config = lib.mkIf (references != {}) {
    office.cli.commands.references = {
      description = "List and refresh reference checkouts";
      executable = "${pkgs.callPackage ../../pkgs/office.nix {}}/libexec/office-references";
    };
    office.jobs.references-update = lib.mkIf config.office.references.refresh.enable {
      schedule = lib.mkDefault "*-*-* 06:00:00 UTC";
      command = ''exec "$OFFICE_CRON_COMMAND" references update'';
    };
    office.agent.instructions.references = lib.concatStringsSep "\n" (
      [ "# Read-only references (office references update)" ] ++
      lib.mapAttrsToList (name: r: "- `references/${name}/`: ${r.description} (${r.url})") references);
  };
}
