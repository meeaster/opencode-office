{ config, lib, pkgs, ... }:
let
  inherit (lib) mkOption types;
  o = config.office;
  cfg = o.compose;
  strings = mkOption { type = types.attrsOf types.str; default = {}; };
in {
  options.office.compose = {
    enable = lib.mkEnableOption "held Docker Compose projects";
    dockerDirectory = mkOption { type = types.strMatching "/[^:]*"; default = "/usr/bin"; };
    services = mkOption {
      default = {};
      type = types.attrsOf (types.submodule {
        options = {
          source = mkOption { type = types.path; };
          environment = strings;
          secretFiles = strings;
          generated = strings;
          hook = mkOption { type = types.nullOr types.path; default = null; };
          spawnLabel = mkOption { type = types.nullOr types.str; default = null; };
        };
      });
    };
    override = mkOption { type = types.nullOr types.path; default = null; };
  };
  config = lib.mkMerge [
    { assertions = [{
        assertion = cfg.enable || cfg.services == {};
        message = "office.compose.services needs office.compose.enable";
      }] ++ lib.mapAttrsToList (id: s: {
        assertion = builtins.match "[a-z0-9][a-z0-9-]*" id != null &&
          lib.all (name: builtins.match "[A-Z][A-Z0-9_]*" name != null)
            (lib.attrNames (s.environment // s.secretFiles // s.generated)) &&
          lib.all (key: o.secretStore.entries ? ${key} && lib.hasPrefix "${id}." key) (lib.attrValues s.secretFiles) &&
          lib.all (key: lib.hasPrefix "${id}." key) (lib.attrValues s.generated) &&
          lib.all (key: (o.secretStore.entries.${key}.generate or null) != null) (lib.attrValues s.generated);
        message = "office.compose.services.${id}: use valid names and declare secretFiles and generated keys under office.secretStore.entries";
      }) cfg.services;
    }
    (lib.mkIf cfg.enable {
      office.machine.manage = true;
      systemd.user.services."office-${o.name}-compose" = {
        Unit = {
          Description = "Resume Office Compose after Docker is ready";
          ConditionPathExists = "${o.stateDir}/compose/enabled";
          X-RestartIfChanged = false;
        };
        Install.WantedBy = [ "default.target" ];
        Service = {
          Type = "exec";
          UMask = "0077";
          ExecStart = "${pkgs.writeShellScript "office-compose-boot" ''
            export PATH=${lib.escapeShellArg cfg.dockerDirectory}:${lib.makeBinPath [ config.home.path pkgs.coreutils pkgs.bash ]}:$PATH
            while ! timeout 10 docker info >/dev/null 2>&1; do
              test -f ${lib.escapeShellArg "${o.stateDir}/compose/enabled"} || exit 0
              sleep 5
            done
            exec ${o.lifecycle.compose} boot
          ''}";
        };
      };
      office.cli.commands.compose = {
        description = "Manage Docker Compose services";
        executable = "${pkgs.callPackage ../../pkgs/office.nix {}}/libexec/office-compose";
      };
      office.manifest.compose = {
        services = lib.mapAttrs (_: s: s // {
          source = "${s.source}";
          hook = if s.hook == null then null else "${s.hook}";
        }) cfg.services;
        override = if cfg.override == null then null else "${cfg.override}";
      };
      office.lifecycle.compose = "${pkgs.writeShellScript "office-compose" ''
        export PATH=${lib.escapeShellArg cfg.dockerDirectory}:"$PATH"
        exec ${pkgs.callPackage ../../pkgs/office.nix {}}/bin/office compose "$@"
      ''}";
    })
  ];
}
