{ lib, ... }: {
  imports = [ ./notes.nix ];
  office.opencode.enable = lib.mkDefault true;
  office.claude.enable = lib.mkDefault true;
}
