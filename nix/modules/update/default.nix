args@{ config, lib, pkgs, ... }:
let
  inherit (lib) types mkOption;
  o = config.office;
  u = o.update;
  argv = types.listOf types.nonEmptyStr;
  scheduled = u.mode != "manual";
in {
  options.office.update = {
    requireToolUpdates = lib.mkEnableOption "failing office check for enabled tools without a scheduled recipe, exact hold or documented exemption";
    mode = mkOption { type = types.enum [ "manual" "notify" "automatic" ]; default = "manual"; };
    schedule = mkOption { type = types.nonEmptyStr; default = "daily"; };
    directory = mkOption { type = types.nullOr (types.strMatching "/.+"); default = null; };
    workspace = mkOption {
      default = null;
      type = types.nullOr (types.submodule {
        options = {
          repository = mkOption { type = types.strMatching "/.+"; };
          ref = mkOption { type = types.nonEmptyStr; default = "main"; };
          paths = mkOption { type = types.listOf types.nonEmptyStr; };
          push = mkOption { type = types.nullOr (types.strMatching "[a-zA-Z0-9_.-]+"); default = null; };
        };
      });
    };
    profile = mkOption { type = types.strMatching "[A-Za-z0-9_-]+"; default = o.name; };
    keepGenerations = mkOption { type = types.ints.positive; default = 5; };
    commit = mkOption { type = types.bool; default = true; };
    notifyCommand = mkOption { type = argv; default = []; };
    admitCommand = mkOption { type = argv; default = [ "office" "policy" "admit" ]; };
    preflightCommand = mkOption { type = argv; default = []; };
    reviewedLocks = mkOption {
      type = types.listOf (types.strMatching "[0-9a-f]{64}");
      default = [];
      description = "Reviewed SHA-256 digests of complete candidate flake.lock files allowed on the automatic timer.";
    };
    inputs = mkOption {
      type = types.attrsOf (types.strMatching "[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+");
      default = {};
      description = "Floating root GitHub inputs to discover, by input name and exact owner/repository.";
    };
    automaticInputs = mkOption {
      type = types.listOf types.nonEmptyStr;
      default = [];
      description = "NixOS/nixpkgs inputs in office.update.inputs that follow nixos-unstable without reviewedLocks, only for ffmpeg, sqlite, git-filter-repo and nix-direnv.";
    };
  };
  config = lib.mkMerge [
    {
      assertions = [
        { assertion = u.workspace == null || (u.directory != null && u.commit); message = "office.update.workspace requires directory and commit"; }
        { assertion = !scheduled || u.directory != null; message = "office.update.directory is required for scheduled updates"; }
        { assertion = u.mode != "notify" || u.notifyCommand != []; message = "office.update.notifyCommand is required in notify mode"; }
        { assertion = lib.all (name: (u.inputs.${name} or null) == "NixOS/nixpkgs") u.automaticInputs;
          message = "office.update.automaticInputs: name NixOS/nixpkgs entries of office.update.inputs"; }
        { assertion = u.admitCommand != []; message = "office.update.admitCommand cannot be empty"; }
      ];
      office.manifest.update = u // {
        recipes = "${../tools}/recipes";
        system = pkgs.stdenv.hostPlatform.system;
        reviewedSource = if u.mode == "automatic" && args ? inputs.self then args.inputs.self.outPath else null;
        profilePath = "${config.home.homeDirectory}/.local/state/nix/profiles/home-manager";
        path = lib.makeBinPath [ pkgs.gh config.home.path pkgs.gitMinimal pkgs.bash pkgs.coreutils pkgs.util-linux pkgs.systemd ]
          + ":/nix/var/nix/profiles/default/bin:/run/current-system/sw/bin";
        flock = "${pkgs.util-linux}/bin/flock";
      };
    }
    (lib.mkIf scheduled {
      office.jobs.office-update = {
        inherit (u) schedule;
        command = ''
          export PATH="${lib.makeBinPath [ pkgs.util-linux pkgs.systemd ]}:$PATH:/nix/var/nix/profiles/default/bin:/run/current-system/sw/bin:/usr/bin"
          exec "$OFFICE_CRON_COMMAND" update --timer
        '';
      };
    })
  ];
}
