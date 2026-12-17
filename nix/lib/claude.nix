{ lib, pkgs, dir }:
let
  # Preserve the relative paths expected by the existing SessionStart hook.
  guidance = pkgs.linkFarm "claude-office-guidance" [
    { name = "office/session-scope.txt"; path = ../../packages/office/session-scope.txt; }
    { name = "claude/claude-plugin/.claude-plugin"; path = ../../packages/claude/claude-plugin/.claude-plugin; }
    { name = "claude/claude-plugin/hooks"; path = ../../packages/claude/claude-plugin/hooks; }
    { name = "claude/claude-plugin/session-move.txt"; path = ../../packages/claude/claude-plugin/session-move.txt; }
  ];
in ''
  root=${lib.escapeShellArg dir}
  if [[ $(pwd -P)/ == "$root/"* ]]; then
    export CLAUDE_CODE_PLUGIN_DIRS="''${CLAUDE_CODE_PLUGIN_DIRS:+$CLAUDE_CODE_PLUGIN_DIRS:}${guidance}/claude/claude-plugin"
    settings=yes
    for arg in "$@"; do
      case "$arg" in
        --settings|--settings=*) settings=no ;;
        --) break ;;
      esac
    done
    if [[ $settings == yes ]]; then set -- --settings ${../../packages/claude/settings.json} "$@"; fi
  fi
''
