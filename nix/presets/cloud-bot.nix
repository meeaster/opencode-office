# Preset: a headless bot deployed as a container (office.lib.ociImage). An OpenCode server only,
# listening on the container network, state under /state, nothing else selected.
{ config, lib, pkgs, ... }:
{
  home.username = lib.mkDefault "bot";
  home.homeDirectory = lib.mkDefault "/home/bot";
  office.dir = lib.mkDefault "${config.office.opencode.server.stateDir}/work";
  office.stateDir = lib.mkDefault "${config.office.opencode.server.stateDir}/office";
  # Nothing reads manuals or MIME data in a bot: keep Home Manager's defaults out of the image.
  programs.man.enable = lib.mkDefault false;
  manual.manpages.enable = lib.mkDefault false;
  xdg.mime.enable = lib.mkDefault false;
  news.display = lib.mkDefault "silent";
  # Home Manager links every glibc locale (222 MB); a bot needs one.
  i18n.glibcLocales = lib.mkDefault (pkgs.glibcLocales.override { allLocales = false; locales = [ "C.UTF-8/UTF-8" ]; });
  # Probe the authenticated /api/info endpoint from the container network; the bot itself needs no helper.
  office.helper.enable = lib.mkDefault false;
  office.opencode = {
    enable = lib.mkDefault true;
    server = {
      enable = lib.mkDefault true;
      hostname = lib.mkDefault "0.0.0.0";
      stateDir = lib.mkDefault "/state";
      environment.OPENCODE_DISABLE_MODELS_FETCH = lib.mkDefault "1";
    };
  };
}