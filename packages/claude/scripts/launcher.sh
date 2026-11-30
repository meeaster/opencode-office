#!/bin/sh
# Prints Claude Code's native launcher, ~/.local/bin/claude, a link into Claude's own versions
# folder as its installer makes it. Fails saying so for another launcher (status 1) or none (2).
set -u
launcher=$HOME/.local/bin/claude
versions=${XDG_DATA_HOME:-$HOME/.local/share}/claude/versions
message="Claude Code needs its native ~/.local/bin/claude launcher for unattended updates"

if [ ! -e "$launcher" ]; then
  echo "$message; mise run claude:install installs it" >&2
  exit 2
fi

if [ ! -d "$versions" ] || ! target=$(realpath -- "$launcher" 2>/dev/null) || ! folder=$(realpath -- "$versions" 2>/dev/null) || [ "${target%/*}" != "$folder" ]; then
  echo "$message" >&2
  exit 1
fi

printf '%s\n' "$launcher"
