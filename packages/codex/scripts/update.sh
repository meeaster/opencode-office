#!/bin/sh
# The codex package's daily job: Codex's own updater, `codex update`, on the standalone launcher
# only. It runs with the variables below and none of the caller's others, so no provider key or
# proxy setting reaches it, even from a terminal's `office cron run`.
set -eu
launcher=$(/bin/sh "$(dirname "$0")/launcher.sh") || { status=$?; [ "$status" -eq 2 ] && exit 0; exit "$status"; }
set -- CI=1 CODEX_NON_INTERACTIVE=1 "PATH=${launcher%/*}:$PATH"

for name in HOME LANG LC_ALL USER LOGNAME TMPDIR XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME XDG_CACHE_HOME XDG_RUNTIME_DIR CODEX_HOME; do
  if value=$(printenv "$name"); then set -- "$@" "$name=$value"; fi
done

echo "running $launcher update"
cd /
exec env -i "$@" "$launcher" update </dev/null
