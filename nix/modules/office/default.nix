{ config, lib, pkgs, ... }:
let
  o = config.office;
  text = ''
    # The ${o.name} office

    Office root: `${o.dir}`. Resolve office-relative paths from there, even inside repos and worktrees.

    ${builtins.readFile ../../../packages/office/session-scope.txt}
    Move with tools.opencode.session.move({ directory: "<absolute target path>" }), omitting sessionID. Wait until the next tool call for work there.

    ${lib.optionalString o.opencode.server.enable "- The OpenCode server runs in service mode: after a restart, interrupted turns and subagents resume automatically. Interrupted tool calls are cancelled, not replayed — check side effects before retrying, and check a subagent's status before re-prompting it."}
    - Edit module sources and office.nix in the configuration flake, never generated files in the store. Review changes before Home Manager switch.
    - Only the owner may reveal or save credentials. Keep secrets, age identities and decrypted state outside Git and out of Nix.
    - Preview updates with office update --check; office update applies them. Inspect Compose services with office compose status.
    - Configure office.jobs and office.cron.git in Nix. Inspect systemd timers with systemctl --user list-timers. The owner manages GitHub login; never run gh auth login, logout or switch for them.
    - Prefer releases at least ${toString o.policy.minimumReleaseAgeHours}h old. Honor configured tool exceptions. If the owner explicitly approves a shorter wait (including zero), use a supported exception only for the named release or tool. Keep screening and dependency checks. Report blocked downloads. Never bypass wrappers.
  '';
in {
  options.office.office.enable = lib.mkEnableOption "workspace guidance";
  config = lib.mkMerge [
    { office.opencode.corePatches.office = lib.mkIf (o.opencode.bundles ? office) (''
      test -f packages/office/plugin/instructions.ts
      cp ${../../lib/guidance.mjs} packages/office/plugin/instructions.ts
    ''); }
    (lib.mkIf o.office.enable {
      warnings = lib.optional (!o.opencode.enable) "office.office: plugin undelivered; enable office.opencode.enable";
      office.opencode.bundles.office = lib.mkIf o.opencode.enable {
        settings = { inherit text; };
        source = ./.;
      };
      home.packages = [ (pkgs.writeShellScriptBin "office-instructions" ''
        root=${lib.escapeShellArg o.dir}
        case "$(${pkgs.coreutils}/bin/realpath -m -- "''${1:-$root}")/" in
          "$root/"*) ${pkgs.coreutils}/bin/cat ${pkgs.writeText "instructions" text} ;;
        esac
      '') ];
    })
  ];
}
