#!/usr/bin/env bash
# Lists leftover test stores; --delete removes them. A scheduled job runs this
# with little on PATH: use only Bash, coreutils and Docker.
set -euo pipefail
# shellcheck source=stores.sh
source "$(dirname "$0")/stores.sh"
die() { echo "$*" >&2; exit 2; }
days=3
delete=false
while (($#)); do
  case $1 in
    --delete) delete=true; shift ;;
    --days) [[ ${2:-} =~ ^[0-9]{1,5}$ ]] || die "Expected --days N"; days=$((10#$2)); shift 2 ;;
    *) die "Usage: clean-stores.sh [--days N] [--delete]" ;;
  esac
done

guard=
release() { [[ -z $guard ]] || docker rm -v "$guard" >/dev/null; guard=; }
trap release EXIT

# Succeeds with the idle days in $idle, or fails with why to keep it in $reason.
eligible() {
  local name=$1 info store run created users last used
  reason="cannot inspect it"
  info=$(docker volume inspect -f '{{index .Labels "office.store"}}|{{index .Labels "office.run"}}|{{.CreatedAt}}' "$name") || return 1
  IFS='|' read -r store run created <<<"$info"
  reason="not labelled as a test store"
  [[ $name =~ ^nix-office-[a-z0-9-]+$ && $store == "$name" && -n $run && $run != '<no value>' ]] || return 1
  reason="cannot list its containers"
  users=$(docker ps -aq --filter "volume=$name") || return 1
  reason="a container uses it"
  [[ -z $users ]] || return 1
  reason="unknown age"
  [[ -n $created ]] && last=$(date -d "$created" +%s) || return 1
  if [[ -e $store_records/$name ]]; then
    used=$(<"$store_records/$name")
    [[ $used =~ ^[0-9]+$ ]] || return 1
    # An older record can belong to an earlier volume of the same name.
    ((used <= last)) || last=$used
  fi
  idle=$((($(date +%s) - last) / 86400))
  reason="used $idle days ago"
  ((idle >= days))
}

held() { docker container inspect "$1-run" >/dev/null 2>&1; }

volumes=$(docker volume ls -q --filter label=office.store)
status=0
for name in $volumes; do
  if ! eligible "$name"; then echo "keep $name: $reason"; continue; fi
  if ! $delete; then
    if held "$name"; then echo "keep $name: a run holds $name-run"
    else echo "would delete $name (unused $idle days)"; fi
    continue
  fi
  # Reserve it as a run would, then look again: a run may have just finished.
  if ! guard=$(docker create --name "$name-run" --label office.run="clean-$$" "$image" true); then
    guard=
    echo "keep $name: could not reserve $name-run"
    held "$name" || status=1
    continue
  fi
  if ! eligible "$name"; then
    echo "keep $name: $reason"
  elif docker volume rm "$name" >/dev/null; then
    rm -f "$store_records/$name"
    echo "deleted $name (unused $idle days)"
  else
    echo "keep $name: removal failed"
    status=1
  fi
  release
done
$delete || echo "Nothing deleted. Add --delete to remove the listed stores."
exit "$status"
