{ inputs, lib, pkgs, ... }: {
  imports = [ inputs.office.homeModules.ai-dev ];
  home = {
    username = "dev";
    homeDirectory = "/home/dev";
    stateVersion = "26.11";
    packages = [ pkgs.gitMinimal ];
  };
  office = {
    name = lib.mkDefault "personal";
    claude.enable = false;
    catalog = [ "uv" "jq" ];
    toolsLock = ./tools.lock.json;
    tools.uv.source = "upstream";
    tools.opencode = { source = "upstream"; hold = "2.5.1"; };
    tools.jq.package = pkgs.callPackage ./packages/jq.nix {};
    update = {
      mode = "automatic";
      directory = "/home/dev/office-config";
    };
  };
}
