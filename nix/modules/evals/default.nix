{ config, lib, pkgs, ... }:
let
  cfg = config.office.evals;
  inherit (cfg) web;
  env = config.office.opencode.environment;
  root = lib.escapeShellArg config.office.dir;
  provider = lib.types.strMatching "[a-z0-9][a-z0-9-]*";
  cli = pkgs.writeShellScriptBin "office-eval" ''
    export OFFICE_DIR=${root}
    export OFFICE_EVALS_OPENCODE_BIN=${lib.escapeShellArg (lib.getExe config.office.tools.opencode.package)}
    # Bun's native watcher needs libstdc++ even outside a development shell.
    export LD_LIBRARY_PATH=${lib.escapeShellArg (lib.concatStringsSep ":" (
      lib.optional ((env.LD_LIBRARY_PATH or "") != "") env.LD_LIBRARY_PATH
      ++ [ (lib.makeLibraryPath [ pkgs.stdenv.cc.cc.lib ]) ]
    ))}''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}
    export OFFICE_EVALS_SUBSCRIPTION_PROVIDERS=${lib.escapeShellArg (lib.concatStringsSep "," cfg.subscriptionProviders)}
    for key in "''${!OFFICE_EVALS_RESERVE_@}"; do unset "$key"; done
    ${lib.concatStringsSep "\n" (lib.mapAttrsToList (id: policy:
      "export OFFICE_EVALS_RESERVE_${lib.toUpper (lib.replaceStrings [ "-" ] [ "_" ] id)}=${policy}"
    ) cfg.reserve)}
    ${lib.optionalString (env ? OPENCODE_CLAUDE_PATH) "export OPENCODE_CLAUDE_PATH=${lib.escapeShellArg env.OPENCODE_CLAUDE_PATH}"}
    export OFFICE_EVALS_DEFAULT_TIMEOUT=${toString cfg.defaultTimeoutSeconds}
    exec ${pkgs.bun}/bin/bun --no-install --no-env-file --config=/dev/null \
      ${../../../packages/evals/src}/cli.ts "$@"
  '';
  serve = pkgs.writeShellScript "office-evals-web-serve" ''
    ${lib.optionalString (web.serveHost != null) "export OFFICE_EVALS_SERVE_HOST=${lib.escapeShellArg web.serveHost}"}
    exec ${cli}/bin/office-eval serve --host 127.0.0.1 --port ${toString web.port} \
      --web-dir ${lib.escapeShellArg web.webDir} ${lib.optionalString (web.basePath != "") "--base-path ${lib.escapeShellArg web.basePath}"}
  '';
  ready = pkgs.writeShellScript "office-evals-web-ready" ''
    set -euo pipefail
    url=http://127.0.0.1:${toString web.port}${web.basePath}
    probe() {
      ${pkgs.curl}/bin/curl --fail --silent --show-error --noproxy '*' --max-time 3 "$@"
    }
    probe --retry 10 --retry-connrefused --retry-delay 1 "$url/api/health" |
      ${pkgs.jq}/bin/jq -e '.ok == true' >/dev/null
    dir=${lib.escapeShellArg web.webDir}
    if [[ -e $dir || -L $dir ]]; then
      [[ -s $dir/index.html ]] && probe "$url/" | ${pkgs.diffutils}/bin/cmp - "$dir/index.html" || {
        echo "Build the viewer in $dir and restart evals-web" >&2
        exit 1
      }
    fi
  '';
in {
  options.office.evals = {
    enable = lib.mkEnableOption "Office structured evals module";
    defaultTimeoutSeconds = lib.mkOption { type = lib.types.ints.positive; default = 600; };
    reserve = lib.mkOption {
      type = lib.types.attrsOf (lib.types.enum [ "daily" "none" ]);
      default = {};
      description = "Usage reserve by provider ID for supported subscription windows.";
    };
    subscriptionProviders = lib.mkOption {
      type = lib.types.listOf provider;
      default = [];
      description = "Provider IDs to count as subscription usage in addition to detected subscriptions.";
    };
    web = {
      enable = lib.mkEnableOption "Office evals loopback web service";
      port = lib.mkOption { type = lib.types.ints.between 1 65535; default = 8789; };
      serveHost = lib.mkOption {
        type = lib.types.nullOr (lib.types.strMatching "[A-Za-z0-9-]+([.][A-Za-z0-9-]+)*");
        default = null;
        description = "Exact additional read-only Serve hostname without port.";
      };
      basePath = lib.mkOption { type = lib.types.strMatching "(/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*"; default = ""; };
      webDir = lib.mkOption { type = lib.types.strMatching "/.+"; default = "${config.office.dir}/evals/web"; };
    };
  };
  config = lib.mkMerge [
    {
      assertions = [
        { assertion = !web.enable || cfg.enable;
          message = "office.evals.web requires office.evals.enable"; }
        { assertion = !cfg.enable || config.office.opencode.enable;
          message = "office.evals requires office.opencode.enable"; }
        { assertion = lib.all provider.check (lib.attrNames cfg.reserve);
          message = "office.evals.reserve keys must be lowercase provider IDs containing only letters, digits and hyphens"; }
      ];
    }
    (lib.mkIf cfg.enable {
      home.packages = [ cli ];
      office.agent.skills = {
        eval-audit.source = ../../../packages/evals/skills/eval-audit;
        eval-mine.source = ../../../packages/evals/skills/eval-mine;
        eval-run.source = ../../../packages/evals/skills/eval-run;
      };
      office.seeds.evals.source = ../../../packages/evals/seed;
      office.services.evals-web = lib.mkIf web.enable {
        unit = "${pkgs.writeText "office-${config.office.name}-evals-web.service" ''
          [Unit]
          Description=Office evals web ${config.office.name}
          StartLimitIntervalSec=30s
          StartLimitBurst=3
          [Service]
          Type=exec
          ExecStart=${serve}
          ExecStartPost=${ready}
          UMask=0077
          Restart=on-failure
          RestartSec=5
          [Install]
          WantedBy=default.target
        ''}";
      };
      office.checks.evals = ''
        test -d ${root}/evals && ${cli}/bin/office-eval --help >/dev/null
      '';
      office.checks.evals-web = lib.mkIf web.enable "${ready}";
    })
  ];
}
