{ config, lib, pkgs, ... }:
let
  cfg = config.office.evals;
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
in {
  options.office.evals = {
    enable = lib.mkEnableOption "Office structured evals module";
    defaultTimeoutSeconds = lib.mkOption { type = lib.types.ints.positive; default = 600; };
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
    office.checks.evals = ''
      test -d ${root}/evals && ${cli}/bin/office-eval --help >/dev/null
    '';
  };
}
