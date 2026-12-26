#!/usr/bin/env bash
set -euo pipefail
if ! declare -F pass >/dev/null; then
  pass() { echo "PASS: $*"; }
  fail() { echo "FAIL: $*" >&2; exit 1; }
fi
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
home=$tmp/home
mkdir -p "$home/.config/systemd/user" "$tmp/bin" "$tmp/state/approved" \
  "$tmp/xdg-config" "$tmp/xdg-data" "$tmp/xdg-state" "$tmp/run"

cat >"$tmp/bin/systemd-run" <<SH
#!/bin/sh
printf '%s\n' "\$@" >"$tmp/args"
if [ -e "$tmp/fail" ]; then
  echo "dbus unavailable" >&2
  exit 7
fi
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

base_env=(
  env
  -u OFFICE_DETACHED_UPGRADE
  -u XDG_CONFIG_HOME -u XDG_DATA_HOME -u XDG_STATE_HOME -u XDG_RUNTIME_DIR
  -u DBUS_SESSION_BUS_ADDRESS -u INVOCATION_ID -u UNRELATED_VARIABLE
  "PATH=$tmp/bin:$PATH"
  "HOME=$home"
  "OFFICE_MANIFEST=$tmp/manifest.json"
)
bun_cmd=(bun --no-install --no-env-file --config=/dev/null "$root/nix/helper/main.ts")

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

write_manifest '{"sample":{"unit":"/nix/store/00000000000000000000000000000000-test","afterUpgrade":"hold"}}'
touch "$home/.config/systemd/user/office-test-sample.service"
rm -f "$tmp/args"
if "${base_env[@]}" "${bun_cmd[@]}" up --upgrade --detach >"$tmp/out" 2>"$tmp/err"; then
  fail "ignored unmanaged unit"
fi
grep -F "office-test-sample.service: refusing to replace an unmanaged unit" "$tmp/err" >/dev/null || { cat "$tmp/err"; fail "unmanaged unit not rejected synchronously"; }
test ! -e "$tmp/args" || fail "unmanaged unit still detached"
rm -f "$home/.config/systemd/user/office-test-sample.service"
write_manifest '{}'
pass "existing services are validated before detaching"

rm -f "$tmp/args"
"${base_env[@]}" \
  XDG_CONFIG_HOME="$tmp/xdg-config" \
  XDG_DATA_HOME="$tmp/xdg-data" \
  XDG_STATE_HOME="$tmp/xdg-state" \
  XDG_RUNTIME_DIR="$tmp/run" \
  DBUS_SESSION_BUS_ADDRESS="unix:path=$tmp/bus" \
  INVOCATION_ID="caller-invocation" \
  UNRELATED_VARIABLE="do-not-forward" \
  "${bun_cmd[@]}" up --upgrade --detach >"$tmp/out" 2>"$tmp/err" || { cat "$tmp/err"; fail "detached upgrade failed"; }
test ! -s "$tmp/err" || { cat "$tmp/err"; fail "detach wrote stderr"; }
unit=$(sed -n 's/^scheduled \(office-test-upgrade-[0-9][0-9]*\); check journalctl --user -u \1 and office status$/\1/p' "$tmp/out")
test -n "$unit" || { cat "$tmp/out"; fail "unclear confirmation"; }
printf 'scheduled %s; check journalctl --user -u %s and office status\n' "$unit" "$unit" | cmp - "$tmp/out"
if grep -qE 'INVOCATION_ID|UNRELATED_VARIABLE' "$tmp/args"; then fail "forwarded INVOCATION_ID or unrelated environment"; fi
bun_path=$(bun --no-install --no-env-file --config=/dev/null -e 'process.stdout.write(process.execPath)')
expected=(
  --user --collect "--unit=$unit"
  "--setenv=OFFICE_DETACHED_UPGRADE=1"
  "--setenv=PATH=$tmp/bin:$PATH"
  "--setenv=OFFICE_MANIFEST=$tmp/manifest.json"
  "--setenv=HOME=$home"
  "--setenv=XDG_CONFIG_HOME=$tmp/xdg-config"
  "--setenv=XDG_DATA_HOME=$tmp/xdg-data"
  "--setenv=XDG_STATE_HOME=$tmp/xdg-state"
  "--setenv=XDG_RUNTIME_DIR=$tmp/run"
  "--setenv=DBUS_SESSION_BUS_ADDRESS=unix:path=$tmp/bus"
  --
  "$bun_path" --no-install --no-env-file --config=/dev/null "$root/nix/helper/main.ts" up --upgrade
)
printf '%s\n' "${expected[@]}" | cmp - "$tmp/args" || { cat "$tmp/args"; fail "wrong systemd-run invocation"; }
pass "systemd-run receives the exact bun command and defined environment"

rm -f "$tmp/args" "$tmp/out" "$tmp/err"
"${base_env[@]}" "${bun_cmd[@]}" up --upgrade --detach >"$tmp/out" 2>"$tmp/err" || { cat "$tmp/err"; fail "minimal detached upgrade failed"; }
unit=$(sed -n 's/^scheduled \(office-test-upgrade-[0-9][0-9]*\); check journalctl --user -u \1 and office status$/\1/p' "$tmp/out")
test -n "$unit" || { cat "$tmp/out"; fail "unclear minimal confirmation"; }
expected=(
  --user --collect "--unit=$unit"
  "--setenv=OFFICE_DETACHED_UPGRADE=1"
  "--setenv=PATH=$tmp/bin:$PATH"
  "--setenv=OFFICE_MANIFEST=$tmp/manifest.json"
  "--setenv=HOME=$home"
  --
  "$bun_path" --no-install --no-env-file --config=/dev/null "$root/nix/helper/main.ts" up --upgrade
)
printf '%s\n' "${expected[@]}" | cmp - "$tmp/args" || { cat "$tmp/args"; fail "forwarded an undefined optional variable"; }
pass "undefined optional environment variables are omitted"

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

rm -f "$tmp/args" "$tmp/out" "$tmp/err"
start=$(date +%s%N)
"${base_env[@]}" OFFICE_DETACHED_UPGRADE=1 "${bun_cmd[@]}" up --upgrade >"$tmp/out" 2>"$tmp/err" || { cat "$tmp/err"; fail "detached worker upgrade failed"; }
end=$(date +%s%N)
elapsed=$(( (end - start) / 1000000 ))
(( elapsed >= 1900 )) || fail "detached worker did not wait before upgrading (${elapsed}ms)"
test ! -e "$tmp/args" || fail "detached worker respawned systemd-run"
test ! -s "$tmp/err" || { cat "$tmp/err"; fail "detached worker wrote stderr"; }
pass "detached worker waits briefly then upgrades without respawning"

pass "up --upgrade --detach contract"
