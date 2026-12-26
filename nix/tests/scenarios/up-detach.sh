#!/usr/bin/env bash
# lib.sh sources scenarios with TESTS, pass and fail. Also allow a standalone
# run with local Bun and jq: all service and provider calls are fixtures.
if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  set -euo pipefail
  TESTS=$(cd "$(dirname "$0")/.." && pwd)
  pass() { echo "PASS: $*"; }
  fail() { echo "FAIL: $*" >&2; exit 1; }
fi
root=$(cd "$TESTS/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
home=$tmp/home
mkdir -p "$home/.config/systemd/user" "$tmp/bin" "$tmp/state/approved" \
  "$tmp/xdg-config" "$tmp/xdg-data" "$tmp/xdg-state" "$tmp/run"

cat >"$tmp/bin/systemd-run" <<SH
#!$(command -v bash)
set -eu
printf '%s\0' "\$@" >"$tmp/args"
if [ -e "$tmp/fail" ]; then
  echo "dbus unavailable" >&2
  exit 7
fi
if [[ -e "$tmp/run-worker" ]]; then
  worker_env=()
  while [[ \$1 != -- ]]; do
    if [[ \$1 == --setenv=* ]]; then
      key=\${1#--setenv=}
      if [[ \$key == *=* ]]; then worker_env+=("\$key")
      else worker_env+=("\$key=\${!key}"); fi
    fi
    shift
  done
  shift
  cd /
  exec env -i "\${worker_env[@]}" "\$@"
fi
SH
cat >"$tmp/bin/provider" <<'SH'
#!/bin/sh
set -eu
test "$#" = 2 && test "$1" = up && test "$2" = --upgrade || exit 1
test "$OFFICE_DETACHED_UPGRADE" = 1
test -z "${INVOCATION_ID+x}${OFFICE_UPDATE_TRANSACTION+x}${OFFICE_UPDATE_ROLLBACK+x}${OPENCODE_SERVER_PASSWORD+x}"
printf '%s\0' "$OFFICE_MANIFEST" "$DOCKER_HOST" "$DOCKER_CONTEXT" "$WSL_INTEROP" "$XDG_CACHE_HOME" >"$HOME/provider"
SH
cat >"$tmp/bin/systemctl" <<'SH'
#!/bin/sh
if [ "$1" = --user ] && [ "$2" = show ]; then
  printf 'FragmentPath=\nActiveState=inactive\nMainPID=0\nInvocationID=\nNeedDaemonReload=no\nLoadState=not-found\n'
  exit 0
fi
exit 1
SH
chmod +x "$tmp/bin/"*

write_manifest() {
  jq -n --arg dir "$tmp" --arg state "$tmp/state" --arg claim "$tmp/claim" --argjson services "$1" \
    '{name:"test",dir:$dir,stateDir:$state,machine:{managing:true,claim:$claim},services:$services,
      lifecycle:{},tools:{},secrets:{},checks:{},jobs:{},jobPrograms:{}}' >"$tmp/manifest.json"
}
write_manifest '{}'
jq -n --arg dir "$tmp" --arg state "$tmp/state" '{name:"test",dir:$dir,stateDir:$state}' >"$tmp/claim"

default_env=(
  env
  -u OFFICE_MANIFEST -u OFFICE_DETACHED_UPGRADE -u OFFICE_VERBOSE -u XDG_CACHE_HOME
  -u DOCKER_HOST -u DOCKER_CONTEXT -u WSL_INTEROP
  -u XDG_CONFIG_HOME -u XDG_DATA_HOME -u XDG_STATE_HOME -u XDG_RUNTIME_DIR
  -u DBUS_SESSION_BUS_ADDRESS -u INVOCATION_ID -u UNRELATED_VARIABLE
  "PATH=$tmp/bin:$PATH"
  "HOME=$home"
)
base_env=("${default_env[@]}" "OFFICE_MANIFEST=$tmp/manifest.json")
bun_cmd=(bun --no-install --no-env-file --config=/dev/null "$root/nix/helper/main.ts")

"${base_env[@]}" "${bun_cmd[@]}" up --help >"$tmp/out" 2>"$tmp/err"
printf '%s\n' 'Usage: office up [--upgrade [--detach]]' | cmp - "$tmp/out"
test ! -s "$tmp/err"
for args in "--detach" "--activation --detach" "--detach --upgrade" "--upgrade --detach extra" "--upgrade --activation"; do
  rm -f "$tmp/args"
  # shellcheck disable=SC2086
  if "${base_env[@]}" "${bun_cmd[@]}" up $args >"$tmp/out" 2>"$tmp/err"; then
    fail "accepted office up $args"
  fi
  grep -Fx "office: usage: office up [--upgrade [--detach]]" "$tmp/err" >/dev/null || { cat "$tmp/err"; fail "wrong usage for $args"; }
  test ! -e "$tmp/args" || fail "launched systemd-run for invalid $args"
done
pass "detach requires upgrade and invalid combinations keep the usage error"

rm -f "$tmp/args"
if "${base_env[@]}" OFFICE_DETACHED_UPGRADE=1 "${bun_cmd[@]}" up --upgrade --detach >"$tmp/out" 2>"$tmp/err"; then
  fail "accepted recursive detach"
fi
grep -F "office: refusing recursive detached upgrade" "$tmp/err" >/dev/null || { cat "$tmp/err"; fail "unclear recursive refusal"; }
test ! -e "$tmp/args" || fail "recursive detach launched systemd-run"
pass "detached worker refuses to detach again"

mv "$tmp/claim" "$tmp/saved"
if "${base_env[@]}" "${bun_cmd[@]}" up --upgrade --detach >"$tmp/out" 2>"$tmp/err"; then
  fail "accepted missing machine claim"
fi
grep -F 'no machine claim' "$tmp/err" >/dev/null
test ! -e "$tmp/args" || fail "missing machine claim still detached"
mv "$tmp/saved" "$tmp/claim"
pass "machine claim is checked before scheduling"

write_manifest '{"sample":{"unit":"/nix/store/00000000000000000000000000000000-test","afterUpgrade":"hold"}}'
touch "$home/.config/systemd/user/office-test-sample.service"
rm -f "$tmp/args"
if "${base_env[@]}" "${bun_cmd[@]}" up --upgrade --detach >"$tmp/out" 2>"$tmp/err"; then
  fail "ignored unmanaged unit"
fi
grep -F "office-test-sample.service: refusing to replace an unmanaged unit" "$tmp/err" >/dev/null || { cat "$tmp/err"; fail "unmanaged unit not rejected synchronously"; }
test ! -e "$tmp/args" || fail "unmanaged unit still detached"
rm -f "$home/.config/systemd/user/office-test-sample.service"
jq '.services' "$tmp/manifest.json" >"$tmp/state/approved/receipt.json"
if "${base_env[@]}" "${bun_cmd[@]}" up --upgrade --detach >"$tmp/out" 2>"$tmp/err"; then
  fail "ignored missing approved unit"
fi
grep -F 'edited, shadowed or stale unit' "$tmp/err" >/dev/null
test ! -e "$tmp/args" || fail "stale approved unit still detached"
rm "$tmp/state/approved/receipt.json"
"${base_env[@]}" "${bun_cmd[@]}" up --upgrade --detach >"$tmp/out" 2>"$tmp/err"
test -s "$tmp/args" || fail "new service did not detach"
write_manifest '{}'
pass "existing services are validated before detaching; a new service is allowed"

unit=office-upgrade@test.service
bun_path=$(bun --no-install --no-env-file --config=/dev/null -e 'process.stdout.write(process.execPath)')
launch=(--user --collect "--unit=$unit" --service-type=exec --property=WorkingDirectory=/)
unset_keys="BUN_OPTIONS NODE_OPTIONS NODE_PATH OFFICE_UPDATE_TRANSACTION OFFICE_UPDATE_ROLLBACK"
worker=(-- "$bun_path" --no-install --no-env-file --config=/dev/null "$root/nix/helper/main.ts" up --upgrade)
check_launch() {
  test ! -s "$tmp/err" || { cat "$tmp/err"; fail "detach wrote stderr"; }
  printf 'scheduled %s; check journalctl --user -u %s and office status\n' "$unit" "$unit" | cmp - "$tmp/out"
  printf '%s\0' "${launch[@]}" "$@" "${worker[@]}" | cmp - "$tmp/args" || fail "wrong systemd-run invocation"
}

"${base_env[@]}" "${bun_cmd[@]}" up --upgrade --detach >"$tmp/out" 2>"$tmp/err" || { cat "$tmp/err"; fail "minimal detached upgrade failed"; }
check_launch "--property=UnsetEnvironment=$unset_keys DOCKER_HOST DOCKER_CONTEXT" \
  --setenv=OFFICE_DETACHED_UPGRADE=1 "--setenv=OFFICE_MANIFEST=$tmp/manifest.json" --setenv=PATH --setenv=HOME
pass "undefined optional environment variables are omitted"

mkdir -p "$home/.local/share/office"
cp "$tmp/manifest.json" "$home/.local/share/office/current.json"
"${default_env[@]}" "${bun_cmd[@]}" up --upgrade --detach >"$tmp/out" 2>"$tmp/err"
check_launch "--property=UnsetEnvironment=$unset_keys OFFICE_MANIFEST DOCKER_HOST DOCKER_CONTEXT" \
  --setenv=OFFICE_DETACHED_UPGRADE=1 --setenv=PATH --setenv=HOME
pass "default manifest and Docker selection are protected from stale manager overrides"

if "${base_env[@]}" PATH="$tmp/run" "$bun_path" "${bun_cmd[@]:1}" up --upgrade --detach >"$tmp/out" 2>"$tmp/err"; then
  fail "ignored missing systemd-run"
fi
grep -F 'office: failed: systemd-run' "$tmp/err" >/dev/null || { cat "$tmp/err"; fail "unclear spawn error"; }
test ! -s "$tmp/out" || fail "missing systemd-run wrote confirmation"
pass "missing systemd-run fails cleanly"

touch "$tmp/fail"
if "${base_env[@]}" "${bun_cmd[@]}" up --upgrade --detach >"$tmp/out" 2>"$tmp/err"; then
  fail "ignored systemd-run failure"
fi
grep -F "systemd-run" "$tmp/err" >/dev/null || { cat "$tmp/err"; fail "failure omits systemd-run"; }
grep -F "dbus unavailable" "$tmp/err" >/dev/null || { cat "$tmp/err"; fail "failure omits stderr"; }
grep -F "exit 7" "$tmp/err" >/dev/null || { cat "$tmp/err"; fail "failure omits exit status"; }
test ! -s "$tmp/out" || fail "failure wrote confirmation"
rm -f "$tmp/fail"
pass "systemd-run failure reports status and stderr"

# Replay the recorded command in a fresh environment, with no user manager.
touch "$tmp/run-worker"
jq --arg provider "$tmp/bin/provider" '.lifecycle.sample=$provider' "$tmp/manifest.json" >"$tmp/relative=manifest.json"
cache=$'cache=with\nnewline'
start=$(date +%s%N)
(
  cd "$tmp"
  "${base_env[@]}" OFFICE_MANIFEST=relative=manifest.json OFFICE_VERBOSE=1 \
    XDG_CONFIG_HOME="$tmp/xdg-config" XDG_DATA_HOME="$tmp/xdg-data" XDG_STATE_HOME="$tmp/xdg-state" \
    XDG_CACHE_HOME="$cache" XDG_RUNTIME_DIR="$tmp/run" DBUS_SESSION_BUS_ADDRESS="unix:path=$tmp/bus" \
    DOCKER_HOST="unix://socket=fixture" DOCKER_CONTEXT=fixture WSL_INTEROP=/run/fixture \
    INVOCATION_ID=caller OFFICE_UPDATE_TRANSACTION=1 OFFICE_UPDATE_ROLLBACK=1 \
    OPENCODE_SERVER_PASSWORD=fixture UNRELATED_VARIABLE=unrelated \
    "${bun_cmd[@]}" up --upgrade --detach
) >"$tmp/out" 2>"$tmp/err" || { cat "$tmp/err"; fail "detached worker upgrade failed"; }
elapsed=$(( ($(date +%s%N) - start) / 1000000 ))
(( elapsed >= 1900 )) || fail "detached worker did not wait before upgrading (${elapsed}ms)"
check_launch "--property=UnsetEnvironment=$unset_keys" \
  --setenv=OFFICE_DETACHED_UPGRADE=1 "--setenv=OFFICE_MANIFEST=$tmp/relative=manifest.json" \
  --setenv=PATH --setenv=HOME --setenv=XDG_CONFIG_HOME --setenv=XDG_DATA_HOME --setenv=XDG_STATE_HOME \
  --setenv=XDG_CACHE_HOME --setenv=XDG_RUNTIME_DIR --setenv=DBUS_SESSION_BUS_ADDRESS --setenv=OFFICE_VERBOSE \
  --setenv=DOCKER_HOST --setenv=DOCKER_CONTEXT --setenv=WSL_INTEROP
printf '%s\0' "$tmp/relative=manifest.json" "unix://socket=fixture" fixture /run/fixture "$cache" | cmp - "$home/provider"
pass "worker waits then upgrades providers with the selected manifest and environment"
