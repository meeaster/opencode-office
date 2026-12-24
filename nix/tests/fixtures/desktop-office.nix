{ pkgs, ... }:
let
  provider = name: version: (pkgs.writeShellScriptBin name ''
    exec ${pkgs.bun}/bin/bun --no-install --no-env-file ${./provider.mjs} ${name} "$@"
  '') // { inherit version; };
in {
  home = { username = "dev"; homeDirectory = "/home/dev"; stateVersion = "26.11"; };
  office = {
    name = "personal";
    desktop.enable = true;
    desktop.systemd = pkgs.runCommand "fixture-systemd" {} ''
      mkdir -p "$out/bin"
      ln -s ${provider "systemctl" "1"}/bin/systemctl "$out/bin/"
      ln -s ${provider "journalctl" "1"}/bin/journalctl "$out/bin/"
      ln -s ${pkgs.systemd}/bin/systemd-analyze "$out/bin/"
    '';
    github = { enable = true; act = false; opencodeMcp = false; };
    atlassian = {
      enable = true; skills = false; opencodeMcp = false;
      jira = { site = "https://example.atlassian.net"; boards = [ 123 ]; };
    };
    tools.gh.package = (pkgs.writeShellScriptBin "gh" "exit 91") // { version = "2.104.0"; };
    tools.gh.exposed = provider "gh" "2.104.0";
    tools.twg.package = provider "twg" "1.5.0";
    workflows.enable = true;
    knowledge.enable = true;
    jobs.test = { schedule = "*-*-* 07:00:00 UTC"; command = "true"; };
    opencode = {
      enable = true;
      package = pkgs.bun // { version = "2.5.1"; };
      server = { enable = true; passwordSecret = "password"; };
    };
    secrets.password.path = "/home/dev/password";
  };
}
