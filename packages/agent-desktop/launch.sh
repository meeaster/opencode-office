#!/usr/bin/env bash
set -euo pipefail
exe=$1
office=$2
shift 2

ps=/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe
local_app_data=$("$ps" -NoLogo -NoProfile -NonInteractive -Command '[Console]::Write($env:LOCALAPPDATA)')
parent="$(wslpath -u "$local_app_data")/OpenCodeOffice/agent-desktop/$office"
mkdir -p -- "$parent"

# The Windows executable creates the final directory with its private ACL.
export AGENT_DESKTOP_HOME
AGENT_DESKTOP_HOME=$(wslpath -w "$parent/state")
export WSLENV="${WSLENV:+$WSLENV:}AGENT_DESKTOP_HOME/w"
cd -- "$(dirname -- "$exe")"
exec "$exe" "$@"
