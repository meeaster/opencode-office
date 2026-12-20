#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
image=nixos/nix:2.36.0@sha256:746280551ddc1c72177d1a597c05eacac86dfaa18d5d649bf86411278bcd5470
die() { echo "$*" >&2; exit 2; }
plan=false
jobs=1
cold=false
accel=auto
while (($#)); do
  case $1 in
    --list|--plan) plan=true; shift ;;
    --kvm|--tcg)
      [[ $accel == auto ]] || die "Choose only one of --kvm or --tcg"
      accel=${1#--}; shift ;;
    --cold) cold=true; shift ;;
    --jobs) [[ ${2:-} =~ ^[12]$ ]] || die "Expected --jobs 1 or --jobs 2"; jobs=$2; shift 2 ;;
    *) break ;;
  esac
done
if [[ -n ${NIX_OFFICE_EXTRA:-} ]]; then
  [[ $NIX_OFFICE_EXTRA == /* && -d $NIX_OFFICE_EXTRA ]] || die "Expected an absolute NIX_OFFICE_EXTRA directory"
fi
fast=()
while read -r name; do
  [[ -z $name || $name == '#'* ]] && continue
  [[ -f nix/tests/scenarios/$name.sh ]] || die "Unknown fast scenario: $name"
  fast+=("$name")
done <nix/tests/fast.txt
is_fast() { [[ " ${fast[*]} " == *" $1 "* ]]; }
if [[ ${1:-} == affected ]]; then
  (($# <= 2)) || die "Expected affected [BASE]"
  source nix/tests/affected.sh
  affected "${2-HEAD}"
  set -- "${selected[@]}"
fi
if (($# <= 1)); then
  case ${1-all} in
    all) set -- nix/tests/scenarios/*.sh ;;
    fast) set -- "${fast[@]}" ;;
    slow)
      set --
      for file in nix/tests/scenarios/*.sh; do
        name=${file##*/}
        if ! is_fast "${name%.sh}"; then set -- "$@" "$file"; fi
      done ;;
  esac
fi
(($#)) || die "Empty tier"
scenarios=()
for file in "$@"; do
  case $file in
    extra:*)
      [[ $file =~ ^extra:[a-zA-Z0-9_-]+$ && -n ${NIX_OFFICE_EXTRA:-} && -f "$NIX_OFFICE_EXTRA/${file#extra:}.sh" ]] || die "Unknown consumer scenario: $file"
      matches=("$file") ;;
    lock) [[ $# == 1 ]] || die "Run lock separately"; matches=(lock) ;;
    eval) matches=(eval) ;;
    *\*)
      [[ $file =~ ^[a-zA-Z0-9_-]+\*$ ]] || die "Expected a prefix like 'tools-*'"
      matches=(nix/tests/scenarios/"${file%'*'}"*.sh)
      [[ -f ${matches[0]} ]] || die "No scenarios match $file" ;;
    *)
      name=${file#nix/tests/scenarios/}
      name=${name%.sh}
      [[ $name =~ ^[a-zA-Z0-9_-]+$ ]] || die "Unknown selector: $file"
      [[ -f nix/tests/scenarios/$name.sh ]] || die "Unknown scenario: $file"
      matches=("$name") ;;
  esac
  for match in "${matches[@]}"; do
    name=${match##*/}
    name=${name%.sh}
    [[ " ${scenarios[*]} " != *" $name "* ]] || die "Duplicate scenario: $name"
    scenarios+=("$name")
  done
done

manager_pair() {
  ((jobs == 2)) && [[ ${scenarios[*]} == 'lifecycle-manager update-manager' || ${scenarios[*]} == 'update-manager lifecycle-manager' ]]
}
steps=("${scenarios[@]}")
if [[ ${steps[0]} != lock ]]; then steps=(prepare "${steps[@]}"); fi
if $plan; then
  echo "VM acceleration policy: $accel" >&2
  if manager_pair; then
    echo "Managers serial unless a dedicated warm NIX_OFFICE_PEER_STORE and resource checks allow a second prepare and parallel guests" >&2
  fi
  history=/dev/null
  if [[ -n ${NIX_OFFICE_OUT:-} && -f $NIX_OFFICE_OUT/runs.jsonl ]]; then history=$NIX_OFFICE_OUT/runs.jsonl; fi
  for name in "${steps[@]}"; do
    case $name in
      prepare) group=setup ;;
      eval|lock|extra:*) group=standalone ;;
      *) if is_fast "$name"; then group=fast; else group=slow; fi ;;
    esac
    printf '%s\t%s\n' "$group" "$name"
  done | jq -nRr --slurpfile runs "$history" '
    (reduce $runs[].results[] as $r ({}; .[$r.name] = $r.ms)) as $last |
    inputs | split("\t") | . + [if $last[.[1]] then "\($last[.[1]] / 1000)s" else "-" end] | @tsv'
  exit
fi

store=${NIX_OFFICE_STORE:?set NIX_OFFICE_STORE to a dedicated nix-office-... volume}
[[ $store =~ ^nix-office-[a-z0-9-]+$ ]] || exit 2
command -v jq >/dev/null || { echo "Install jq to record test results" >&2; exit 2; }
started=$(date +%s%3N)
commit=$(git rev-parse HEAD)
changes=$(git status --porcelain)
dirty=false
if [[ -n $changes ]]; then dirty=true; fi
id=$(cat /proc/sys/kernel/random/uuid)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
out=${NIX_OFFICE_OUT:-$stage/out}
mkdir -p "$out"
out=$(realpath "$out")
# Tolerate tracked removals in a working tree without tolerating tar read errors.
screen() {
  while IFS= read -r -d '' file; do
  [[ -e $file || -L $file ]] || continue
  case ${file##*/} in
    office.local.json|.env|*.pem|*.key) echo "Refusing private source $file" >&2; exit 2 ;;
  esac
  printf '%s\0' "$file"
  done
}
git ls-files -co --exclude-standard -z | screen | tar --null --no-recursion -T - -cf "$stage/src.tar"
extra=()
if [[ -n ${NIX_OFFICE_EXTRA:-} ]]; then
  mkdir "$stage/extra"
  (cd "$NIX_OFFICE_EXTRA"
   find . -name .git -prune -o -print0 | screen | tar --null --no-recursion -T - -cf -) |
    tar -xf - -C "$stage/extra"
  chmod -R a+rX "$stage/extra"
  extra=(-v "$stage/extra:/extra:ro")
fi

# Reserve the old single-container name across the whole run, including GC.
guard=$(docker create --name "$store-run" --label office.run="$id" "$image" true)
guards=("$guard")
trap 'docker rm -v "${guards[@]}" >/dev/null; rm -rf "$stage"' EXIT
kind=cold
if docker volume inspect "$store" >/dev/null 2>&1; then
  $cold && die "Cold run needs a new NIX_OFFICE_STORE volume: $store already exists"
  kind=warm
else
  docker volume create --label office.store="$store" --label office.run="$id" "$store" >/dev/null
  [[ $(docker volume inspect -f '{{index .Labels "office.run"}}' "$store") == "$id" ]] || die "Store was not created by this run"
fi
[[ $(docker volume inspect -f '{{index .Labels "office.store"}}' "$store") == "$store" ]] || die "Wrong store label: $store"
users=$(docker ps -q --filter "volume=$store")
[[ -z $users ]] || die "Store already in use: $store"
echo "run $id store $store ($kind) logs $out"
logs=$out
if [[ -e $out/runs.jsonl ]]; then logs=$out/$id; mkdir "$logs"; fi
mkdir "$stage/results"
run() {
  local scenario=$1 start status=0 artifact export_dir dest=$logs log
  if [[ $scenario == extra:* && ${#scenarios[@]} -gt 1 ]]; then
    dest=$logs/$scenario
    mkdir "$dest"
  fi
  log=$dest/$scenario.log
  shift
  start=$(date +%s%3N)
  echo "== $scenario"
  # Only an empty export directory crosses the host boundary, never earlier evidence.
  export_dir=$(mktemp -d "$stage/exports.XXXXXXXX")
  chmod 777 "$export_dir"
  local entry=$scenario
  if [[ $scenario == prepare-peer ]]; then entry=prepare; fi
  case $entry in
    apply) set -- --network=none "$@" ;;
    prepare)
      if [[ $kind == warm ]] && docker run --rm --label office.run="$id" -v "$store:/nix:ro" "$image" test -f /nix/.office-dev-store; then
        set -- --user 1000:1000 -e HOME=/tmp -e USER=dev --tmpfs /src:uid=1000,gid=1000 "$@"
      fi ;;
    lifecycle-manager|update-manager|lifecycle-reboot|services-engine-guest)
      local device=/dev/kvm:/dev/kvm:rw reason=
      if [[ $accel == tcg ]]; then
        reason="forced by --tcg"
      elif [[ $accel == auto ]]; then
        if [[ $(docker context inspect --format '{{.Endpoints.docker.Host}}') != unix://* ]]; then
          reason="non-local Docker endpoint"
        elif ! docker run --rm --device "$device" "$image" test -c /dev/kvm 2>/dev/null; then
          reason="Docker cannot map /dev/kvm"
        fi
      fi
      if [[ -z $reason ]]; then set -- --device "$device" "$@"; fi
      set -- -e "VM_POLICY=$accel" -e "TCG_REASON=$reason" "$@" ;;
  esac
  docker run --rm --label office.run="$id" --name "$id-${scenario/:/-}" \
    "$@" -e "BOOT=$boot" "${extra[@]}" -v "$store:/nix" -v "$stage/src.tar:/src.tar:ro" -v "$export_dir:/out" \
    "$image" bash -euc 'mkdir -p /src; cd /src; tar xf /src.tar; exec bash nix/tests/container/boot.sh "$@"' bash "$entry" \
    2>&1 | tee "$log" || status=$?
  if grep -E 'channels\.nixos\.org|flake-registry\.json|nixexprs\.tar\.' "$log"; then
    echo "Unpinned registry or channel acquisition in $scenario" >&2
    status=1
  fi
  if ((status == 0)); then
    if [[ $entry == prepare ]]; then
      cp "$export_dir/boot" "$stage/$scenario.boot" || status=$?
    else
      while IFS= read -r -d '' artifact; do
        cp -- "$artifact" "$dest/" || status=$?
      done < <(find "$export_dir" -maxdepth 1 -type f -print0)
    fi
  fi
  jq -cn --arg name "$scenario" --arg store "$store" --arg log "$log" --argjson status "$status" \
    --argjson ms "$(($(date +%s%3N) - start))" '{name:$name,store:$store,log:$log,status:$status,ms:$ms}' >"$stage/results/$scenario"
  return "$status"
}

# Opt in only reviewed fixtures. Guests, GC, external acquisition, readiness
# deadlines, heavy tool suites and unknown consumers run alone.
independent() {
  case $1 in
    eval|admission-evaluation|agent-skills|foundation|\
    services-providers|services-secrets|tools-compat-floors|tools-compat-map|tools-compat-refusal|\
    tools-hooks|tools-lint|tools-policy|tools-shared|tools-shell|update-discovery|update-lock|\
    workspace-diagnostics|workspace-git|workspace-hooks|workspace-seeds) return 0 ;;
    *) return 1 ;;
  esac
}

# A VM sees the entire store over 9p, including its SQLite DB. Never
# overlap a manager with any other user of that store, even during builds.
peer=${NIX_OFFICE_PEER_STORE:-}
headroom() {
  awk '/^MemAvailable:/ {m=$2} /^SwapFree:/ {s=$2} END {exit !(m>=14680064 && s>=2097152)}' /proc/meminfo &&
    docker info --format '{{.MemTotal}} {{.NCPU}}' | awk '$1>=17179869184 && $2>=6 {ok=1} END {exit !ok}'
}
reserve_peer() {
  local token users
  [[ $kind == warm && $peer =~ ^nix-office-[a-z0-9-]+$ && $peer != "$store" ]] || return 1
  headroom || return 1
  [[ $(docker volume inspect -f '{{index .Labels "office.store"}}' "$peer") == "$peer" ]] || return 1
  token=$(docker create --name "$peer-run" --label office.run="$id" "$image" true) || return 1
  guards+=("$token")
  users=$(docker ps -q --filter "volume=$peer") || return 1
  [[ -z $users ]]
}

pids=()
results=()
failed=0
drain() {
  local pid
  for pid in "${pids[@]}"; do wait "$pid" || failed=1; done
  pids=()
}
pair=false
if manager_pair; then
  if reserve_peer; then
    pair=true
    steps=(prepare prepare-peer "${scenarios[@]}")
  else
    echo "Managers serial: need two free warm stores, 14 GiB available, 2 GiB free swap and Docker >=16 GiB/6 CPUs"
  fi
fi
for scenario in "${steps[@]}"; do
  options=()
  volume=$store
  boot=
  if [[ $scenario == prepare-peer ]]; then volume=$peer; fi
  if $pair && [[ $scenario == "${scenarios[0]}" ]] && ! headroom; then
    echo "Managers serial: headroom changed"
    pair=false
  fi
  if $pair && [[ $scenario == *-manager ]]; then
    options=(--cpus=3 --memory=6g --memory-swap=6g)
    if [[ $scenario == "${scenarios[1]}" ]]; then volume=$peer; fi
  elif ((jobs > 1)) && independent "$scenario"; then
    # PID-based temp roots and absolute profile/GC links are container-local.
    options=(--cpus=2 --memory=4g)
    for path in temproots profiles/per-user gcroots/auto gcroots/per-user; do
      options+=(--tmpfs "/nix/var/nix/$path:uid=1000,gid=1000")
    done
  else
    drain
  fi
  (( ! failed )) || break
  results+=("$stage/results/$scenario")
  case $scenario in
    prepare|prepare-peer|lock) ;;
    *) if [[ $volume == "$store" ]]; then boot=$(<"$stage/prepare.boot"); else boot=$(<"$stage/prepare-peer.boot"); fi ;;
  esac
  store=$volume run "$scenario" "${options[@]}" &
  pids+=("$!")
  if ((${#options[@]} == 0 || ${#pids[@]} == jobs)); then drain; fi
done
drain
jq -cs --arg id "$id" --arg commit "$commit" --argjson dirty "$dirty" --arg kind "$kind" \
  --arg store "$store" --argjson jobs "$jobs" --argjson ms "$(($(date +%s%3N) - started))" \
  --argjson scenarios "$(jq -cn --args '$ARGS.positional' "${scenarios[@]}")" \
  '{id:$id,commit:$commit,dirty:$dirty,store:$store,kind:$kind,jobs:$jobs,scenarios:$scenarios,ms:$ms,results:.}' \
  "${results[@]}" | tee -a "$out/runs.jsonl" | jq -r '
    (.results[] | "\(if .status == 0 then "PASS" else "FAIL (\(.status))" end) \(.name) \(.ms/1000)s \(.log)"),
    ((.scenarios - [.results[].name])[] | "not run: \(.)"),
    "Total: \(.ms/1000)s"'
exit "$failed"
