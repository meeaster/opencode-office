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
timer=office-personal-job-office-update.timer
state=$HOME/.local/state/office/personal/updates
git config --global user.name Fixture
git config --global user.email fixture@example.invalid
mkdir config office
cp /tests/old.json config/tools.lock.json
cp /tests/hold.nix config/flake.nix
echo '{"nodes":{"root":{}},"root":"root","version":7}' >config/flake.lock
git -C config init -q
git -C config add .
git -C config commit -qm start
cat >notify <<'SH'
#!/bin/sh
set -eu
test ! -f "$HOME/refuse-notify"
echo "$1" >>"$HOME/messages"
while test -f "$HOME/pause"; do sleep 1; done
SH
cat >admit <<'SH'
#!/bin/sh
set -eu
test "$2" = --json
jq -e --slurpfile new /tests/new.json '. == $new[0]' "${1%#personal}/tools.lock.json" >/dev/null
out=$(nix eval --offline --no-update-lock-file --raw "path:${1%#personal}#homeConfigurations.personal.activationPackage.outPath")
echo '{"ok":true,"tools":{"opencode":{"status":"admitted","reason":"guest fixture"}}}' | jq --arg out "$out" '.paths=[{path:"profile personal",evidence:{outPath:$out}}]'
SH
chmod +x notify admit
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=api.github.com \
  -addext subjectAltName=DNS:api.github.com -keyout key -out cert 2>/dev/null
export NODE_EXTRA_CA_CERTS=$HOME/cert
systemctl --user import-environment NODE_EXTRA_CA_CERTS NIX_CONFIG
cat >metadata.js <<'JS'
const pin = (await Bun.file("/tests/new.json").json()).tools.opencode
const artifact = pin.systems["x86_64-linux"]
Bun.serve({hostname:"127.0.0.1",port:443,tls:{key:Bun.file("key"),cert:Bun.file("cert")},fetch(req) {
  if (!req.url.endsWith("/repos/anomalyco/opencode/releases?per_page=100")) return new Response("",{status:404})
  return Response.json([{tag_name:"v"+pin.version,draft:false,prerelease:false,published_at:pin.published,
    assets:[{name:"opencode-linux-x64.tar.gz",created_at:"2026-12-09T20:39:36Z",browser_download_url:artifact.url,digest:"sha256:"+Buffer.from(artifact.hash.slice(7),"base64").toString("hex")}]}])
}})
JS
bun metadata.js &
"$gen/activate"
office update --check
jq -e '.status == "available"' "$state/last.json"
# The OpenCode fixture plugin starts this child in the actual service.
cat >attempt-update <<'SH'
set -eu
exec >attempt-log 2>&1
trap 'echo "$?" >attempt-result' EXIT
while test ! -f run-update; do sleep 1; done
state=$HOME/.local/state/office/personal/updates
manifest=$HOME/.local/share/office/current.json
office update --check
jq -e '.status == "available"' "$state/last.json"
before=$(realpath "$manifest")
cp /tests/restart.nix config/flake.nix
if office update >refusal 2>&1; then exit 1; fi
grep -F 'refusing to restart the calling service' refusal
jq -e '.status == "failed" and .phase == "preflight"' "$state/last.json"
test "$(realpath "$manifest")" = "$before"
test ! -e "$state/transaction.json"
git -C config diff --exit-code HEAD -- tools.lock.json
cp /tests/hold.nix config/flake.nix
office update
SH
touch pause
office up
old=$(pid)
v1=$(realpath "$manifest")
office status | jq -e '.running.version == "2.5.0" and .running.problems == []'
for _ in {1..75}; do [[ -s messages ]] && break; sleep 1; done
cat timer-errors || :
cat "$state/last.json"
grep -Fx 'Office updates: opencode 2.5.0 -> 2.5.1' messages
refuse 'already running' office update
systemctl --user stop "$timer"
rm pause
for _ in {1..30}; do [[ $(jq -r .status "$state/last.json") == notified ]] && break; sleep 1; done
jq -e '.status == "notified"' "$state/last.json"
test "$(wc -l <messages)" = 1
touch refuse-notify
refuse 'delivery failed' office update --timer
rm refuse-notify
test "$(pid)" = "$old"
pass "persistent notify timer, sanitized delivery, concurrent manual refusal and delivery failure"
# Miss two events while the persistent timer is stopped. Nothing else is
# scheduled: a recurring tick just after the catch-up is a legitimate second run.
drop=$HOME/.config/systemd/user/$timer.d
mkdir "$drop"
missed=$(date +%s)
printf '[Timer]\nOnCalendar=\nOnCalendar=@%s\nOnCalendar=@%s\n' "$((missed + 2))" "$((missed + 3))" >"$drop/missed.conf"
systemctl --user daemon-reload
while (($(date +%s) < missed + 4)); do sleep .2; done
test "$(wc -l <messages)" = 1
systemctl --user start "$timer"
# "elapsed" means the service has finished and the timer has nothing left to run.
for _ in {1..30}; do [[ $(systemctl --user show -p SubState --value "$timer") == elapsed ]] && break; sleep 1; done
test "$(systemctl --user show -p SubState --value "$timer")" = elapsed
test "$(wc -l <messages)" = 2
systemctl --user stop "$timer"
rm -r "$drop"
systemctl --user daemon-reload
for _ in {1..30}; do [[ $(systemctl --user show -p ActiveState --value "${timer%.timer}.service") == inactive ]] && break; sleep 1; done
test "$(systemctl --user show -p ActiveState --value "${timer%.timer}.service")" = inactive
test "$(systemctl --user show "$timer" -p Persistent --value)" = yes
for _ in {1..30}; do [[ $(jq -r .status "$state/last.json") == notified ]] && break; sleep 1; done
jq -e '.status == "notified"' "$state/last.json"
pass "single catch-up after missed calendar events"
# Keep the notification schedule out of the manual failure injections.
"$quiet/activate"
touch run-update
for _ in {1..240}; do [[ -s attempt-result ]] && break; sleep 1; done
grep -qx 0 attempt-result || { cat attempt-log refusal; fail "in-service update"; }
rm attempt-update run-update
test "$(pid)" = "$old"
office status | jq -e '.running.version == "2.5.0" and .desired.version == "2.5.1" and .updates.pending == ["opencode"]'
kill -9 "$old"
OFFICE_MANIFEST=$v1 office check --wait --timeout 150 | jq -e '.version == "2.5.0" and .problems == []'
pass "in-service check and held update succeed, self-restart refused before activation, hold survives crash"
"$quiet/activate"
git -C config revert --no-edit HEAD
cp /tests/broken.nix config/flake.nix
refuse 'failed, rolled back' office update
grep -F 'missing skills: absent' refusal
office status | jq -e '.running.version == "2.5.0" and .running.problems == [] and
  .approved.opencode.unit == .desired.units.opencode.unit and .updates.last.phase == "readiness"'
pass "missing skill triggers verified automatic rollback from 2.5.1 to 2.5.0"
cp /tests/restart.nix config/flake.nix
before=$(invocation)
office update
test "$before" != "$(invocation)"
office status | jq -e '.running.version == "2.5.1" and .running.problems == [] and
  (.running.loaded.skills | index("signal")) != null and .updates.pending == []'
pass "verified new invocation, 2.5.1 and loaded contributions"
# A successful downgrade via Home Manager, then a timer-driven switch back.
systemctl --user stop "$timer"
"$rollback/activate"
office status | jq -e '.running.version == "2.5.0" and .running.problems == []'
systemctl --user stop "$timer"
git -C config revert --no-edit HEAD
cp /tests/automatic.nix config/flake.nix
before=$(invocation)
systemctl --user start "$timer"
for _ in {1..240}; do
  if cmp -s config/tools.lock.json /tests/new.json && [[ ! -e $state/transaction.json ]]; then break; fi
  sleep 1
done
cat timer-errors
cat "$state/last.json"
test "$(invocation)" != "$before"
cmp config/tools.lock.json /tests/new.json
git -C config diff --exit-code HEAD -- tools.lock.json
office status | jq -e '.running.version == "2.5.1" and .running.problems == [] and .updates.recoveryRequired == false'
pass "2.5.1 to 2.5.0 rollback, then automatic timer builds, switches, verifies and commits 2.5.1"
office down
