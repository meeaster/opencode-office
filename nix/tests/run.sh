#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
# shellcheck source=stores.sh
source nix/tests/stores.sh
die() { echo "$*" >&2; exit 2; }
plan=false
jobs=1
keep_going=false
cold=false
keep_store=false
accel=auto
while (($#)); do
  case $1 in
    --list|--plan) plan=true; shift ;;
    --kvm|--tcg)
      [[ $accel == auto ]] || die "Choose only one of --kvm or --tcg"
      accel=${1#--}; shift ;;
    --cold) cold=true; shift ;;
    --keep-store) keep_store=true; shift ;;
    --keep-going) keep_going=true; shift ;;
    --jobs) [[ ${2:-} =~ ^[1-4]$ ]] || die "Expected --jobs 1 to --jobs 4"; jobs=$2; shift 2 ;;
    *) break ;;
  esac
done
if [[ -n ${NIX_OFFICE_EXTRA:-} ]]; then
  [[ $NIX_OFFICE_EXTRA == /* && -d $NIX_OFFICE_EXTRA ]] || die "Expected an absolute NIX_OFFICE_EXTRA directory"
fi
tier() {
  local -n names=$1
  local name
  while read -r name; do
    [[ -z $name || $name == '#'* ]] && continue
    [[ -f nix/tests/scenarios/$name.sh ]] || die "Unknown $1 scenario: $name"
    names+=("$name")
  done <"nix/tests/$1.txt"
}
fast=()
nightly=()
tier fast
tier nightly
# Produces an input for nix/bootstrap/test-container, not a verdict. Name it to run it.
manual=(bootstrap-stage)
is_fast() { [[ " ${fast[*]} " == *" $1 "* ]]; }
is_nightly() { [[ " ${nightly[*]} " == *" $1 "* ]]; }
is_manual() { [[ " ${manual[*]} " == *" $1 "* ]]; }
all=()
slow=()
for file in nix/tests/scenarios/*.sh; do
  name=${file##*/}
  name=${name%.sh}
  if is_manual "$name"; then continue; fi
  all+=("$name")
  if is_nightly "$name"; then
    if is_fast "$name"; then die "Scenario in two tiers: $name"; fi
  elif ! is_fast "$name"; then slow+=("$name"); fi
done
if [[ ${1:-} == affected ]]; then
  (($# <= 2)) || die "Expected affected [BASE]"
  source nix/tests/affected.sh
  affected "${2-HEAD}"
  set -- "${selected[@]}"
fi
if (($# <= 1)); then
  case ${1-all} in
    all) set -- "${all[@]}" ;;
    fast) set -- "${fast[@]}" ;;
    nightly) set -- "${nightly[@]}" ;;
    slow)
      echo "slow leaves out nightly: ${nightly[*]}" >&2
      set -- "${slow[@]}" ;;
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
  ((jobs > 1)) && [[ ${scenarios[*]} == 'lifecycle-manager update-manager' || ${scenarios[*]} == 'update-manager lifecycle-manager' ]]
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
      *)
        if is_fast "$name"; then group=fast
        elif is_nightly "$name"; then group=nightly
        elif is_manual "$name"; then group=manual
        else group=slow; fi ;;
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
# Under WSL, Docker's disk file grows on the Windows drive.
disk=/
if [[ -d /mnt/c ]]; then disk=/mnt/c; fi
min_free=${NIX_OFFICE_MIN_FREE_GB:-60}
[[ $min_free =~ ^[0-9]{1,6}$ ]] || die "Expected NIX_OFFICE_MIN_FREE_GB to be a whole number"
free=$(df -Pk "$disk" | tail -1 | tr -s ' ' | cut -d' ' -f4)
((free >= 10#$min_free * 1048576)) ||
  die "Only $((free / 1048576)) GB free on $disk, need $min_free GB. List old test stores with $PWD/nix/tests/clean-stores.sh (add --delete to remove them), or set NIX_OFFICE_MIN_FREE_GB."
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
created=false
passed=false
used=()
# shellcheck disable=SC2329 # the EXIT trap runs it
finish() {
  local name
  # Remove before releasing the guard, so no other run can pick the store up.
  if $cold && $created; then
    if $passed && ! $keep_store && docker volume rm "$store" >/dev/null; then
      rm -f "$store_records/$store"
      used=()
      echo "Removed cold store $store"
    else
      echo "Kept cold store $store. Remove it with: docker volume rm $store"
    fi
  fi
  for name in "${used[@]}"; do record_use "$name" || echo "Could not record use of $name" >&2; done
  docker rm -v "${guards[@]}" >/dev/null
  rm -rf "$stage"
}
trap finish EXIT
kind=cold
if docker volume inspect "$store" >/dev/null 2>&1; then
  $cold && die "Cold run needs a new NIX_OFFICE_STORE volume: $store already exists"
  kind=warm
else
  docker volume create --label office.store="$store" --label office.run="$id" "$store" >/dev/null
  [[ $(docker volume inspect -f '{{index .Labels "office.run"}}' "$store") == "$id" ]] || die "Store was not created by this run"
  created=true
fi
[[ $(docker volume inspect -f '{{index .Labels "office.store"}}' "$store") == "$store" ]] || die "Wrong store label: $store"
users=$(docker ps -q --filter "volume=$store")
[[ -z $users ]] || die "Store already in use: $store"
used=("$store")
record_use "$store"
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
    # These build publisher tool recipes, so sandbox the builds as hosts do. Nix needs
    # user namespaces for that, which Docker's default seccomp profile blocks.
    bloodshot|native-releases|tools-upstream) set -- --security-opt seccomp=unconfined -e NIX_OFFICE_SANDBOX=true "$@" ;;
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
  grep -m1 '^GITHUB API LIMIT' "$log" >"$stage/github-limit.${scenario/:/-}" || rm "$stage/github-limit.${scenario/:/-}"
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

# Opt in only fixtures read and shown to be safe together on one store. Alone:
# guests, GC, store-wide scans, results that depend on what the store already
# holds, live publisher tiers, deadlines under 20s on a real server, the largest
# closures, and anything unlisted, including new and consumer scenarios.
independent() {
  case $1 in
    eval|admission-amd|admission-boundaries|admission-cli|admission-controls|admission-evaluation|\
    admission-owner|admission-publication|admission-selected|admission-stage|admission-tool-age|\
    agent-assets|agent-claude|agent-image|agent-skills|apply|bootstrap-build|bootstrap-recorder|\
    bootstrap-seed|cli|consumer-upgrade|desktop-plugins|evals|foundation|foundation-diagnostics|\
    foundation-distribution|foundation-runtime|helper-ui|lifecycle-held|lifecycle-jobs|\
    native-examples|native-startup|runner|services-compose|services-providers|services-secrets|\
    tools-catalog-eval|tools-compat-floors|tools-compat-map|tools-compat-project|tools-compat-refusal|\
    tools-hooks|tools-lint|tools-policy|tools-selection|tools-shared|tools-shell|tools-upstream|\
    update-admission|update-channels|update-combined|update-discovery|update-input|update-lock|update-modes|update-workspace|\
    windows|windows-browser|windows-desktop-api|workspace-diagnostics|workspace-git|workspace-hooks|\
    workspace-seeds) return 0 ;;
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
  token=$(docker create --name "$peer-run" --label office.run="$id" "$image" true) || return 1
  guards+=("$token")
  # Check after reserving: clean-stores.sh may have just removed it.
  [[ $(docker volume inspect -f '{{index .Labels "office.store"}}' "$peer") == "$peer" ]] || return 1
  users=$(docker ps -q --filter "volume=$peer") || return 1
  [[ -z $users ]] || return 1
  used+=("$peer")
  record_use "$peer"
}

pids=()
results=()
failed=0
# Wait for any one running scenario.
reap() {
  local done_pid pid left=()
  wait -n -p done_pid "${pids[@]}" || failed=1
  for pid in "${pids[@]}"; do [[ $pid == "$done_pid" ]] || left+=("$pid"); done
  pids=("${left[@]}")
}
drain() { while ((${#pids[@]})); do reap; done; }
stopping() { ((failed)) && ! $keep_going; }
# Each worker is capped at 3 GiB. Start another only with that much to spare.
room() { awk '/^MemAvailable:/ {exit !($2 >= 4194304)}' "${NIX_OFFICE_MEMINFO:-/proc/meminfo}"; }
pair=false
if manager_pair; then
  if reserve_peer; then
    pair=true
    steps=(prepare prepare-peer "${scenarios[@]}")
  else
    echo "Managers serial: need two free warm stores, 14 GiB available, 2 GiB free swap and Docker >=16 GiB/6 CPUs"
  fi
fi
if ((jobs > 1)) && ! $pair; then
  # Run the shared pool first, then everything that needs the store to itself.
  shared=()
  alone=()
  for scenario in "${steps[@]}"; do
    if independent "$scenario"; then shared+=("$scenario"); else alone+=("$scenario"); fi
  done
  if [[ ${steps[0]} == prepare ]]; then alone=("${alone[@]:1}"); shared=(prepare "${shared[@]}"); fi
  steps=("${shared[@]}" "${alone[@]}")
  cpus=$(($(docker info --format '{{.NCPU}}') / jobs))
  ((cpus <= 4)) || cpus=4
  ((cpus >= 1)) || cpus=1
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
    while ((${#pids[@]})) && ! stopping && { ((${#pids[@]} >= jobs)) || ! room; }; do reap; done
    options=(--cpus="$cpus" --memory=3g)
    for path in temproots profiles/per-user gcroots/auto gcroots/per-user; do
      options+=(--tmpfs "/nix/var/nix/$path:uid=1000,gid=1000")
    done
  else
    drain
  fi
  if stopping; then break; fi
  case $scenario in
    prepare|prepare-peer|lock) ;;
    *) if [[ $volume == "$store" ]]; then boot=$(<"$stage/prepare.boot"); else boot=$(<"$stage/prepare-peer.boot"); fi ;;
  esac
  store=$volume run "$scenario" "${options[@]}" &
  pids+=("$!")
  if ((${#options[@]} == 0)); then drain; fi
  # Nothing can run without the prepared tools, whatever the failure policy.
  if ((failed)) && [[ $scenario == prepare* ]]; then break; fi
done
drain
for scenario in "${steps[@]}"; do
  if [[ -s $stage/results/$scenario ]]; then results+=("$stage/results/$scenario"); fi
done
jq -cs --arg id "$id" --arg commit "$commit" --argjson dirty "$dirty" --arg kind "$kind" \
  --arg store "$store" --argjson jobs "$jobs" --argjson keepGoing "$keep_going" --argjson ms "$(($(date +%s%3N) - started))" \
  --argjson scenarios "$(jq -cn --args '$ARGS.positional' "${scenarios[@]}")" \
  '{id:$id,commit:$commit,dirty:$dirty,store:$store,kind:$kind,jobs:$jobs,keepGoing:$keepGoing,scenarios:$scenarios,ms:$ms,results:.}' \
  "${results[@]}" | tee -a "$out/runs.jsonl" | jq -r '
    (.results[] | "\(if .status == 0 then "PASS" else "FAIL (\(.status))" end) \(.name) \(.ms/1000)s \(.log)"),
    ((.scenarios - [.results[].name])[] | "not run: \(.)"),
    ([.results[] | select(.status != 0) | .name] | select(length > 0) | "Failed: \(join(" "))"),
    "Total: \(.ms/1000)s"'
cat "$stage"/github-limit.* 2>/dev/null | head -n 1 || :
# Set only here: an interrupted run must never count as passed.
((failed)) || passed=true
exit "$failed"
