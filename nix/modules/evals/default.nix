{ config, lib, pkgs, ... }:
let
  cfg = config.office.evals;
  inherit (cfg) web;
  env = config.office.opencode.environment;
  root = lib.escapeShellArg config.office.dir;
  cli = pkgs.writeShellScriptBin "office-eval" ''
    export OFFICE_DIR=${root}
    export OFFICE_EVALS_OPENCODE_BIN=${lib.escapeShellArg (lib.getExe config.office.tools.opencode.package)}
    ${if env ? LD_LIBRARY_PATH then "export LD_LIBRARY_PATH=${lib.escapeShellArg env.LD_LIBRARY_PATH}" else ''
      # Bun's native watcher needs libstdc++ even outside a development shell.
      export LD_LIBRARY_PATH=${lib.makeLibraryPath [ pkgs.stdenv.cc.cc.lib ]}''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}
    ''}
    ${lib.optionalString (env ? OPENCODE_CLAUDE_PATH) "export OPENCODE_CLAUDE_PATH=${lib.escapeShellArg env.OPENCODE_CLAUDE_PATH}"}
    export OFFICE_EVALS_DEFAULT_TIMEOUT=${toString cfg.defaultTimeoutSeconds}
    exec ${pkgs.bun}/bin/bun --no-install --no-env-file --config=/dev/null \
      ${../../../packages/evals/src}/cli.ts "$@"
  '';
  serve = pkgs.writeShellScript "office-evals-web-serve" ''
    exec ${cli}/bin/office-eval serve --host 127.0.0.1 --port ${toString web.port} \
      --web-dir ${lib.escapeShellArg web.webDir} ${lib.optionalString (web.basePath != "") "--base-path ${lib.escapeShellArg web.basePath}"}
  '';
  ready = pkgs.writeShellScript "office-evals-web-ready" ''
    set -euo pipefail
    prefix=${lib.escapeShellArg web.basePath}
    [[ -z $prefix || $prefix == /* ]]
    while [[ $prefix == */ ]]; do prefix=''${prefix%/}; done
    ${pkgs.curl}/bin/curl --fail --silent --show-error --noproxy '*' --max-time 3 \
      --retry 10 --retry-connrefused --retry-delay 1 "http://127.0.0.1:${toString web.port}$prefix/api/health" |
      ${pkgs.jq}/bin/jq -e '.ok == true' >/dev/null
  '';
in {
  options.office.evals = {
    enable = lib.mkEnableOption "Office structured evals module";
    defaultTimeoutSeconds = lib.mkOption { type = lib.types.ints.positive; default = 600; };
    web = {
      enable = lib.mkEnableOption "Office evals loopback web service";
      port = lib.mkOption { type = lib.types.port; default = 8789; };
      basePath = lib.mkOption { type = lib.types.str; default = ""; };
      webDir = lib.mkOption { type = lib.types.str; default = "${config.office.dir}/evals/web"; };
    };
  };
  config = lib.mkIf cfg.enable {
    assertions = [{ assertion = config.office.opencode.enable;
      message = "office.evals requires office.opencode.enable"; }];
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
  };
}
