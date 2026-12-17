source /tests/manager
unit=office-personal-probe.service
timer=office-personal-job-daily.timer
export PATH=$HOME/.nix-profile/bin:$PATH
date -u
if [[ $phase == 1 ]]; then
  test ! -e boot
  mkdir -p office
  "$gen/activate"
  office up
  systemctl --user is-active "$timer"
  test "$(systemctl --user show "$timer" -p Persistent --value)" = yes
  "$v2/activate"
  office status | jq -e '.approved.probe.unit != .desired.units.probe.unit'
  test ! -e office/runs
  test "$(cat starts)" = approved-A
  cat /proc/sys/kernel/random/boot_id >boot
  echo 'PASS: persistent timer armed before noon, A approved with B pending'
else
  test "$(cat boot)" != "$(cat /proc/sys/kernel/random/boot_id)"
  systemctl --user is-active "$unit"
  systemctl --user is-active "$timer"
  for i in {1..60}; do [[ -s office/runs ]] && break; sleep 1; done
  test "$(cat office/runs)" = 2030-01-01
  test "$(cat starts)" = $'approved-A\napproved-A'
  office status | jq -e '.approved.probe.unit != .desired.units.probe.unit'
  echo 'PASS: distinct boot, approved A started automatically, missed noon caught up'
  systemctl --user restart "$timer"
  sleep 5
  test "$(wc -l <office/runs)" = 1
  "$disabled/activate"
  test ! -e ".config/systemd/user/$timer"
  if systemctl --user is-active --quiet "$timer"; then exit 1; fi
  test "$(wc -l <office/runs)" = 1
  echo 'PASS: no duplicate on timer restart, withdrawal removes schedule'
fi
