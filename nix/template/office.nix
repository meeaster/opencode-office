{ lib, ... }: {
  home = { username = "dev"; homeDirectory = "/home/dev"; stateVersion = "26.11"; };
  office.name = lib.mkDefault "personal";
}
