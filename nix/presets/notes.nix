{ lib, ... }: {
  office.tools.ripgrep = {
    floors.notes = lib.mkDefault "14";
    bins = lib.mkDefault [ "rg" ];
  };
}
