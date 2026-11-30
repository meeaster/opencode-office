#!/bin/sh
# Prints Codex's standalone launcher, ~/.local/bin/codex, a link to the release that
# ~/.codex/packages/standalone/current selects, as its installer makes it. Fails saying so for
# another launcher (status 1) or none (2).
set -u
launcher=$HOME/.local/bin/codex
current=${CODEX_HOME:-$HOME/.codex}/packages/standalone/current
message="Codex needs its standalone ~/.local/bin/codex launcher for unattended updates"

if [ ! -e "$launcher" ]; then
  echo "$message; mise run codex:install installs it" >&2
  exit 2
fi

target=$(realpath -- "$launcher" 2>/dev/null) || target=""

# Standalone releases use one of these two layouts.
for entry in bin/codex codex; do
  if [ -n "$target" ] && [ -e "$current/$entry" ] && [ "$target" = "$(realpath -- "$current/$entry" 2>/dev/null)" ]; then
    printf '%s\n' "$launcher"
    exit 0
  fi
done

echo "$message" >&2
exit 1
