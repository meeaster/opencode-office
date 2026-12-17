#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
image=nixos/nix:2.36.0@sha256:746280551ddc1c72177d1a597c05eacac86dfaa18d5d649bf86411278bcd5470
store=${NIX_OFFICE_STORE:?set NIX_OFFICE_STORE to a dedicated nix-office-... volume}
[[ $store =~ ^nix-office-[a-z0-9-]+$ ]] || exit 2
id=$(cat /proc/sys/kernel/random/uuid)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
out=${NIX_OFFICE_OUT:-$stage/out}
mkdir -p "$out"
out=$(realpath "$out")
# Tolerate tracked removals in a working tree without tolerating tar read errors.
git ls-files -co --exclude-standard -z | while IFS= read -r -d '' file; do
  [[ -e $file || -L $file ]] || continue
  case ${file##*/} in
    office.local.json|.env|*.pem|*.key) echo "Refusing private source $file" >&2; exit 2 ;;
  esac
  printf '%s\0' "$file"
done | tar --null --no-recursion -T - -cf "$stage/src.tar"
if ! docker volume inspect "$store" >/dev/null 2>&1; then
  docker volume create --label office.store="$store" --label office.run="$id" "$store" >/dev/null
fi
[[ $(docker volume inspect -f '{{index .Labels "office.store"}}' "$store") == "$store" ]] || exit 2
echo "run $id store $store"
if [[ $# == 0 || $1 == all ]]; then
  set -- nix/tests/scenarios/*.sh
fi
for file in "$@"; do
  scenario=$(basename "$file" .sh)
  [[ $scenario == lock || -f nix/tests/scenarios/$scenario.sh ]] || exit 2
  echo "== $scenario"
  # Only an empty export directory crosses the host boundary, never earlier evidence.
  export_dir=$(mktemp -d "$stage/exports.XXXXXXXX")
  chmod 777 "$export_dir"
  docker run --rm --label office.run="$id" --name "$store-run" \
    -v "$store:/nix" -v "$stage/src.tar:/src.tar:ro" -v "$export_dir:/out" \
    "$image" bash -euc 'mkdir -p /src; cd /src; tar xf /src.tar; exec bash nix/tests/container/boot.sh "$@"' bash "$scenario" \
    2>&1 | tee "$out/$scenario.log"
  while IFS= read -r -d '' artifact; do
    cp -- "$artifact" "$out/"
  done < <(find "$export_dir" -maxdepth 1 -type f -print0)
done
