args@{ config, lib, pkgs, ... }:
let
  inherit (lib) types mkOption;
  o = config.office;
  u = o.update;
  argv = types.listOf types.nonEmptyStr;
  scheduled = u.mode != "manual";
in {
  options.office.update = {
    mode = mkOption { type = types.enum [ "manual" "notify" "automatic" ]; default = "manual"; };
    schedule = mkOption { type = types.nonEmptyStr; default = "daily"; };
    directory = mkOption { type = types.nullOr (types.strMatching "/.+"); default = null; };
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
  };
  config = lib.mkMerge [
    {
      assertions = [
        { assertion = !scheduled || u.directory != null; message = "office.update.directory is required for scheduled updates"; }
        { assertion = u.mode != "notify" || u.notifyCommand != []; message = "office.update.notifyCommand is required in notify mode"; }
        { assertion = u.admitCommand != []; message = "office.update.admitCommand cannot be empty"; }
      ];
      office.manifest.update = u // {
        recipes = "${../tools}/recipes";
        system = pkgs.stdenv.hostPlatform.system;
        reviewedSource = if u.mode == "automatic" && args ? inputs.self then args.inputs.self.outPath else null;
        profilePath = "${config.home.homeDirectory}/.local/state/nix/profiles/home-manager";
        path = lib.makeBinPath [ config.home.path pkgs.gitMinimal pkgs.bash pkgs.coreutils pkgs.util-linux pkgs.systemd ];
        flock = "${pkgs.util-linux}/bin/flock";
      };
    }
    (lib.mkIf scheduled {
      office.jobs.office-update = {
        inherit (u) schedule;
        command = ''
          export PATH="${lib.makeBinPath [ pkgs.util-linux pkgs.systemd ]}:$PATH:/nix/var/nix/profiles/default/bin:/run/current-system/sw/bin:/usr/bin"
          # sd-switch can stop the changed cron oneshot during activation.
          # Run the switch in its own transient unit outside that cgroup.
          exec ${pkgs.systemd}/bin/systemd-run --user --collect --no-block \
            --setenv=PATH ${lib.optionalString (o.cron.git != null) "--setenv=GIT_AUTHOR_NAME --setenv=GIT_AUTHOR_EMAIL --setenv=GIT_COMMITTER_NAME --setenv=GIT_COMMITTER_EMAIL"} \
            "$OFFICE_CRON_COMMAND" update --timer
        '';
      };
    })
  ];
}
