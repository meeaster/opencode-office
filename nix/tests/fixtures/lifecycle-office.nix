{ lib, pkgs, ... }: {
  home = { username = "dev"; homeDirectory = "/home/dev"; stateVersion = "26.11"; };
  office = {
    name = "personal";
    opencode.enable = true;
    scratch.enable = true;
    opencode.bundles.scratch.settings.revision = "ticker";
    opencode.server = {
      enable = true;
      passwordSecret = "server";
      environment.OPENCODE_DISABLE_MODELS_FETCH = "1";
      envCommands.TEST_DERIVED = "printf runtime";
      secretEnv.TEST_PRIVATE = "server";
      readinessTimeout = 150;
      afterUpgrade = "hold";
    };
    secrets.server.path = "/home/dev/password";
    agent.skills.ticker.source = ./skill;
    cron.git = { name = "Job"; email = "job@example.invalid"; };
    jobs.sample = {
      schedule = "*-*-* *:*:00/15";
      command = ''
        test "$PWD" = "/home/dev/office"
        test -x "$OFFICE_CRON_COMMAND"
        test "$(git var GIT_AUTHOR_IDENT | cut -d' ' -f1,2)" = "Job <job@example.invalid>"
        test "$GIT_COMMITTER_EMAIL" = job@example.invalid
        date +%s >> runs
      '';
    };
  };
}
