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
