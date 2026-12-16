#!/bin/bash
set -eu
takeover="$PWD/takeover.ts"
cd -- "$OFFICE_SERVER_DIR"
export OPENCODE_DISABLE_AUTOUPDATE=1
if [[ -f "$OFFICE_SERVER_CONFIG" ]]; then
  OPENCODE_CONFIG_CONTENT=$(cat -- "$OFFICE_SERVER_CONFIG")
  export OPENCODE_CONFIG_CONTENT
fi
set_from_command() {
  local OFFICE_COMMAND_OUTPUT
  if OFFICE_COMMAND_OUTPUT=$( (eval "$2") 2>/dev/null ); then
    OFFICE_COMMAND_OUTPUT=${OFFICE_COMMAND_OUTPUT#"${OFFICE_COMMAND_OUTPUT%%[![:space:]]*}"}
    export "$1=${OFFICE_COMMAND_OUTPUT%"${OFFICE_COMMAND_OUTPUT##*[![:space:]]}"}"
  else
    unset "$1"
    printf 'office: could not set %s from its command (output withheld)\n' "$1" >&2
  fi
}
eval "$OFFICE_SERVER_COMMANDS"
unset OFFICE_SERVER_COMMANDS
"$OFFICE_SERVER_BUN" "$takeover"
if [[ -n "$OFFICE_SERVER_STORE" && -f "$OFFICE_SERVER_STORE" ]]; then
  exec sops exec-env --same-process "$OFFICE_SERVER_STORE" 'exec "$HOME/.opencode/bin/opencode" serve --service --hostname "$OFFICE_SERVER_HOST" --port "$OFFICE_SERVER_PORT"'
fi
exec "$HOME/.opencode/bin/opencode" serve --service --hostname "$OFFICE_SERVER_HOST" --port "$OFFICE_SERVER_PORT"
