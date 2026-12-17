{ config, lib, ... }: {
  options.office.secret-scanning.enable = lib.mkEnableOption "gitleaks";
  config = lib.mkIf config.office.secret-scanning.enable {
    office.tools.gitleaks = { bins = [ "gitleaks" ]; floors.secret-scanning = "8.30.1"; };
    office.seeds.".pre-commit-config.yaml" = lib.mkIf config.office.commit-hooks.enable {
      source = ./pre-commit.yaml;
    };
  };
}
