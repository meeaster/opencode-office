{ config, lib, pkgs, ... }:
let
  inherit (lib) mkOption types;
  o = config.office;
  cfg = o.secretStore;
  runtime = types.addCheck types.str (s: lib.hasPrefix "/" s && !builtins.hasContext s &&
    !lib.hasPrefix "/nix/store/" s && !(lib.elem ".." (lib.splitString "/" s)));
in {
  options.office.secretStore = {
    enable = lib.mkEnableOption "age-encrypted office secrets";
    directory = mkOption {
      type = types.enum [ "secrets/provided" "secrets" ];
      default = "secrets/provided";
      description = "Workspace directory for owner-supplied SOPS files.";
    };
    identity = mkOption { type = runtime; default = "${config.home.homeDirectory}/.config/sops/age/keys.txt"; };
    recipients = mkOption { type = types.listOf (types.strMatching "age1[a-z0-9]+"); default = []; };
    entries = mkOption {
      default = {};
      type = types.attrsOf (types.submodule {
        options = {
          generate = mkOption { type = types.nullOr (types.enum [ "hex" "base64" ]); default = null; };
          bytes = mkOption { type = types.ints.between 16 256; default = 32; };
          prefix = mkOption { type = types.str; default = ""; };
          pattern = mkOption { type = types.str; default = ".+"; };
          file = lib.mkEnableOption "private runtime file for a declared agent consumer";
        };
      });
    };
  };
  config = lib.mkMerge [
    { assertions = [{
        assertion = cfg.enable || cfg.entries == {};
        message = "office.secretStore.entries needs office.secretStore.enable";
      }] ++ lib.mapAttrsToList (key: _: {
        assertion = builtins.match "[a-z0-9][a-z0-9-]*[.][A-Z][A-Z0-9_]*" key != null;
        message = "office.secretStore.entries.${key}: use owner.NAME";
      }) cfg.entries;
    }
    (lib.mkIf cfg.enable {
      office.cli.commands.secrets = {
        description = "Manage encrypted secrets";
        executable = "${pkgs.callPackage ../../pkgs/office.nix {}}/libexec/office-secrets";
      };
      office.tools = {
        age = { bins = [ "age" "age-keygen" ]; floors.secrets = "1.3.2"; };
        sops = { bins = [ "sops" ]; floors.secrets = "3.13.3"; };
      };
      office.manifest.secretStore = { inherit (cfg) directory entries identity recipients; };
      office.secrets = lib.mapAttrs (key: _: { path = "${o.stateDir}/secrets/files/${key}"; })
        (lib.filterAttrs (_: e: e.file) cfg.entries);
    })
  ];
}