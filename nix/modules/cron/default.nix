{ config, lib, pkgs, ... }:
let
  o = config.office;
  jobs = lib.filterAttrs (_: job: job.enable) o.jobs;
  helper = pkgs.callPackage ../../pkgs/office.nix {};
  unit = id: "office-${o.name}-job-${id}";
  units = f: lib.mapAttrs' (id: job: lib.nameValuePair (unit id) (f id job)) jobs;
  git = o.cron.git;
  program = id: job: pkgs.writeShellScript "office-job-${id}" ''
    set -eu
    export PATH=${lib.makeBinPath [ config.home.path pkgs.bash pkgs.coreutils pkgs.gitMinimal ]}
    export OFFICE_CRON_COMMAND=${helper}/bin/office
    export OFFICE_STATE=${lib.escapeShellArg o.stateDir}
    ${lib.optionalString (git != null) ''
      export GIT_AUTHOR_NAME=${lib.escapeShellArg git.name} GIT_AUTHOR_EMAIL=${lib.escapeShellArg git.email}
      export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
    ''}
    cd ${lib.escapeShellArg o.dir}
    ${if job.command == null then "" else job.command}
  '';
  launch = id: "${helper}/libexec/office-run-job ${id} --timer ${program id jobs.${id}}";
  # Keep the updater unit byte-identical across switches: sd-switch can stop
  # a changed oneshot while it is still activating its own replacement.
  updateLauncher = pkgs.writeShellScript "office-update-job" ''
    exec ${launch "office-update"}
  '';
in {
  options.office.cron.git = lib.mkOption {
    type = lib.types.nullOr (lib.types.submodule {
      options = {
        name = lib.mkOption { type = lib.types.str; };
        email = lib.mkOption { type = lib.types.str; };
      };
    });
    default = null;
  };
  config = {
    assertions = lib.mapAttrsToList (id: job: {
      assertion = builtins.match "[A-Za-z0-9][A-Za-z0-9._-]*" id != null
        && builtins.match "[^\n\r%]+" job.schedule != null;
      message = "office.jobs.${id}: use a simple unit id and one systemd calendar expression";
    }) o.jobs;
    office.desktop.pages.cron = lib.mkIf (o.desktop.enable && jobs != {}) ../../../packages/cron/desktop/ui;
    office.desktop.apis.cron = lib.mkIf (o.desktop.enable && jobs != {}) (import ../desktop/adapt.nix {
      inherit pkgs;
      name = "cron";
      settings = {
        jobs = lib.mapAttrs (_: job: job.schedule) jobs;
        units = "${config.xdg.configHome}/systemd/user";
        systemd = "${o.desktop.systemd}";
      };
    });
    office.manifest.jobPrograms = lib.mapAttrs (id: job: "${program id job}") jobs;
    home.file.".local/share/office/update-job" = lib.mkIf (jobs ? office-update) {
      source = updateLauncher;
    };
    office.manifest.updateLauncher = lib.mkIf (jobs ? office-update) "${updateLauncher}";
    systemd.user.services = units (id: _: {
      Unit = {
        Description = "Office job ${id}";
        # Only a timer may start the oneshot. Manual runs use the same libexec launcher.
        RefuseManualStart = true;
        X-RestartIfChanged = false;
      };
      Service = {
        Type = "oneshot";
        UMask = "0077";
        ExecStart = if id == "office-update" then "%h/.local/share/office/update-job" else launch id;
      };
    });
    systemd.user.timers = units (id: job: {
      Unit = {
        Description = "Office schedule for ${id}";
        ConditionPathExists = "${o.stateDir}/approved/jobs";
      };
      Timer = { OnCalendar = job.schedule; Persistent = true; AccuracySec = "1s"; };
      Install.WantedBy = [ "timers.target" ];
    });
  };
}
