set -euo pipefail
trap 'echo "FAIL: guest line $LINENO" >&2' ERR
cd "$HOME"
source /tests/inputs
export DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/bus
dbus-daemon --config-file="$vm/share/dbus-1/session.conf" --address="$DBUS_SESSION_BUS_ADDRESS" --fork --nopidfile
sd=$(dirname "$(dirname "$(readlink -f "$vm/bin/systemctl")")")
SYSTEMD_UNIT_PATH="$sd/example/systemd/user:" "$sd/lib/systemd/systemd" --user &
for i in {1..50}; do
  state=$(systemctl --user is-system-running 2>/dev/null || :)
  [[ $state == running || $state == degraded ]] && break
  sleep .2
done
systemctl --user status --no-pager || :
umask 077
cat /proc/sys/kernel/random/uuid >password
export PATH=$HOME/.nix-profile/bin:$PATH
export SYSTEMD_COLORS=0
unit=office-personal-opencode.service
timer=office-personal-job-sample.timer
manifest=$HOME/.local/share/office/current.json
approved=$HOME/.local/state/office/personal/approved
pid() { systemctl --user show -p MainPID --value "$unit"; }
invocation() { systemctl --user show -p InvocationID --value "$unit"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "PASS: $* (guest +${SECONDS}s)"; }
refuse() {
  local text=$1
  shift
  if "$@" >refusal 2>&1; then fail "accepted: $*"; fi
  grep -F "$text" refusal || { cat refusal; fail "expected $text"; }
}
"$gen/activate"
v1unit=$(jq -r .services.opencode.unit "$manifest")
v1manifest=$(realpath "$manifest")
start=$(sed -n 's/^ExecStart=//p' "$v1unit")
path=$HOME/.config/systemd/user/$unit
test ! -e "$path"
if systemctl --user is-active --quiet "$timer"; then fail "timer started before up"; fi
cp "$v1unit" "$path"
refuse 'unmanaged unit' office up
cmp "$v1unit" "$path"
rm -f "$path"
systemctl --user daemon-reload
pass "pre-existing service refused; timers wait for up"

bun -e 'Bun.serve({hostname:"127.0.0.1",port:4096,fetch:()=>new Response("other")})' &
other=$!
for _ in {1..30}; do curl -sf http://127.0.0.1:4096/ >/dev/null && break; sleep 1; done
refuse 'unknown listener' office up
kill "$other"
wait "$other" || :
systemd-run --user --unit=foreign "$start"
office check --wait --timeout 150 | jq -e '.pid > 1'
refuse 'belongs to foreign.service' office up
systemctl --user is-active foreign.service
systemctl --user stop foreign.service
pass "unrelated and other-service listeners left alone"

"$start" >unmanaged.log 2>&1 &
standalone=$!
office check --wait --timeout 150 | jq -e --argjson pid "$standalone" '.pid == $pid'
mv password good
cat /proc/sys/kernel/random/uuid >password
refuse 'HTTP 401' office up
kill -0 "$standalone"
mv good password
office up
if kill -0 "$standalone" 2>/dev/null; then fail "unmanaged listener survived"; fi
first=$(pid)
initial=$(invocation)
office status | jq -e --argjson pid "$first" --arg inv "$initial" '
  .units.opencode.pid == $pid and .running.pid == $pid and
  .approved.opencode.verified.invocation == $inv and .running.version == "2.5.1" and
  (.running.loaded.skills | index("ticker")) != null'
test "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:4096/api/info)" = 401
nix-store --query --roots "$v1unit" | grep -F "$approved/"
pass "authenticated guarded takeover, identity receipt, loaded skills and GC root"

systemctl --user is-active "$timer"
test "$(systemctl --user show "$timer" -p Persistent --value)" = yes
for _ in {1..45}; do [[ -s office/runs ]] && break; sleep 1; done
test -s office/runs
systemctl --user stop "$timer"
systemctl --user stop "${timer%.timer}.service"
count=$(wc -l <office/runs)
refuse "may be requested by dependency only" systemctl --user start "${timer%.timer}.service"
test "$(wc -l <office/runs)" = "$count"
pass "an independent oneshot start cannot duplicate a timer firing"
"$HOME/.nix-profile/libexec/office-run-job" sample
test "$(wc -l <office/runs)" = "$((count + 1))"
sleep 16
test "$(wc -l <office/runs)" = "$((count + 1))"
systemctl --user start "$timer"
for _ in {1..12}; do
  [[ $(wc -l <office/runs) -gt $((count + 1)) ]] && break
  sleep 1
done
test "$(wc -l <office/runs)" -gt "$((count + 1))"
pass "manual run and persistent calendar catch-up"
"$v2/activate"
office up
grep '00/20' "$HOME/.config/systemd/user/$timer"
test "$(systemctl --user list-timers --all --no-legend "$timer" | wc -l)" = 1
test "$(pid)" = "$first"
cmp "$v1unit" "$path"
office status | jq -e '.approved.opencode.unit != .desired.units.opencode.unit'
refuse "pending upgrade" office check
touch "$HOME"/attempt
kill -9 "$first"
OFFICE_MANIFEST=$v1manifest office check --wait --timeout 150 | jq -e --argjson old "$first" '
  .pid != $old and (.loaded.skills | index("ticker")) != null'
grep 'refusing to restart the calling service' "$HOME"/attempt-result
rm "$HOME"/attempt
crashed=$(invocation)
test "$initial" != "$crashed"
cmp "$v1unit" "$path"
pass "held definition survives SIGKILL and in-server upgrade is refused"
office up --upgrade
test "$(invocation)" != "$crashed"
second=$(pid)
office check --wait | jq -e '.loaded.skills | index("signal") != null and index("ticker") == null'
test ! -e "$approved/${v1unit##*/}"
pass "verified explicit upgrade and old root withdrawn"
"$gen/activate"
test "$(pid)" = "$second"
office up --upgrade
office check --wait | jq -e '.loaded.skills | index("ticker") != null'
rolled=$(pid)
test "$rolled" != "$second"

# Keep only future fixture inputs alive in the guest's private store overlay.
# The old generation must really disappear, not just lose its profile link.
plan=/nix/store/$(basename "$(jq -r .applied "$manifest")")
cp "$manifest" old.json
"$v2/activate"
test "$plan" != "/nix/store/$(basename "$(jq -r .applied "$manifest")")"
for future in "$restart" "$disabled"; do
  nix-store --realise "$future" --add-root "$HOME/keep-$(basename "$future")"
done
for profile in "$HOME/.local/state/nix/profiles/home-manager" /nix/var/nix/profiles/per-user/dev/home-manager "$HOME/.nix-profile"; do
  if [[ -L $profile ]]; then nix-env --profile "$profile" --delete-generations old; fi
done
nix-store --query --roots "$gen"
nix-store --delete "$gen"
test ! -e "$gen"
nix-store --gc --max-freed 1
nix-store --query --roots "$plan" | grep -F "$approved/"
test -s "$(jq -r .plugins.scratch.bundle "$plan")"
test "$(pid)" = "$rolled"
kill -9 "$rolled"
OFFICE_MANIFEST=$HOME/old.json office check --wait --timeout 150 | jq -e --argjson old "$rolled" '
  .pid != $old and (.loaded.skills | index("ticker")) != null and
  (.loaded.plugins | index("office.core.scratch")) != null'
rolled=$(pid)
pass "expired profiles and GC preserve the approved plugin closure across crash restart"
"$restart/activate"
test "$(pid)" != "$rolled"
office check --wait | jq -e '.loaded.skills | index("signal") != null'
office check
pass "rollback remains pending until upgrade; restart policy activates changed server"
test "$(systemctl --user list-timers --all --no-legend "$timer" | wc -l)" = 1
"$disabled/activate"
test ! -e "$HOME/.config/systemd/user/$timer"
if systemctl --user is-active --quiet "$timer"; then fail "withdrawn timer active"; fi
refuse "stale or disabled" "$HOME/.nix-profile/libexec/office-run-job" sample
pass "one schedule across switches; disabled job withdrawn"
previous=$(jq -er .opencode.unit "$approved/receipt.json")
refuse 'missing skills: absent' office up --upgrade
jq -e '.opencode.verified == null' "$approved/receipt.json"
test -L "$approved/$(basename "$previous")"
pass "unloaded skill prevents verification of the new invocation"
printf '# owner edit\n' >> "$path"
refuse "edited, shadowed or stale unit" office release
test -s "$approved/receipt.json"
test -e "$HOME/.local/state/office/machine.json"
grep 'owner edit' "$path"
cat "$(jq -r .opencode.unit "$approved/receipt.json")" > "$path"
systemctl --user daemon-reload
pass "release refuses edited units and keeps the claim"
office down
test ! -L "$approved/$(basename "$previous")"
test ! -e "$path"
test ! -e "$approved/receipt.json"
test -e "$HOME/.local/state/office/machine.json"
office release
test ! -e "$HOME/.local/state/office/machine.json"
test -s office/runs
pass "down and release retain mutable job data"
