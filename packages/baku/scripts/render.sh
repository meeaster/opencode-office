#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "Usage: mise run baku:render scene.blend output.png [frame] | scene.blend output-dir first last" >&2
  exit 2
}

(( $# >= 2 && $# <= 4 )) || usage
[[ -f $1 && $1 == *.blend ]] || { echo "Expected a saved .blend file: $1" >&2; exit 2; }
[[ $# == 4 || $2 == *.png ]] || usage
[[ $# == 2 || $3 =~ ^-?[0-9]+$ ]] || usage
[[ $# != 4 || $4 =~ ^-?[0-9]+$ ]] || usage

settings=$(office --office "$OFFICE_ROOT" settings get baku)
exe=$(jq -er '.windows_blender' <<<"$settings")
if [[ $exe == true ]]; then
  exe="$OFFICE_ROOT/.office/data/baku/blender.exe"
  [[ -x $exe ]] || { echo "Run office up to install Windows Blender" >&2; exit 1; }
  exe=$(realpath "$exe")
fi
device=$(jq -er '.hip_device' <<<"$settings")
[[ -x $exe ]] || { echo "Check baku.windows_blender: cannot run $exe" >&2; exit 1; }

scene=$(wslpath -w "$(realpath "$1")")
if (( $# == 4 )); then
  mkdir -p -- "$2"
else
  mkdir -p -- "$(dirname -- "$2")"
fi
output=$(wslpath -w "$(realpath -- "$2")")
script=$(wslpath -w "$(realpath "$(dirname "$0")/render.py")")
exec "$exe" --background --factory-startup --disable-autoexec "$scene" \
  --python-exit-code 1 --python "$script" -- "$device" "$output" "${@:3}"
