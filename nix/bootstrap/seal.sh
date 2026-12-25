#!/usr/bin/env bash
# Rewrite the fingerprints of flake.nix and flake.lock in pins.json, and of
# pins.json in bootstrap.sh. Review the change first. --check only reports.
set -euo pipefail
cd "$(dirname "$0")/../.."
pins=nix/bootstrap/pins.json script=nix/bootstrap/bootstrap.sh
sum() { sha256sum | cut -d' ' -f1; }
new_pins=$(sed -E "s/(\"flake\": \")[0-9a-f]+/\1$(sum <flake.nix)/; s/(\"lock\": \")[0-9a-f]+/\1$(sum <flake.lock)/" "$pins")
new_script=$(sed -E "s|(/pins.json\" )[0-9a-f]{64}|\1$(sum <<<"$new_pins")|" "$script")
if [[ ${1:-} != --check ]]; then
  printf '%s\n' "$new_pins" >"$pins"
  printf '%s\n' "$new_script" >"$script"
elif [[ $new_pins != "$(<"$pins")" || $new_script != "$(<"$script")" ]]; then
  echo "stale bootstrap fingerprints: run nix/bootstrap/seal.sh" >&2
  exit 1
fi
