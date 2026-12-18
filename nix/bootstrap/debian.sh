#!/bin/bash
# Private disposable Debian fixture. Never invoked by install.
set -euo pipefail
[[ -f /.dockerenv && $PWD == /src && ! -e /nix && $UID == 0 ]]
if command -v sudo; then exit 1; fi
useradd -m -l -K SUB_UID_COUNT=0 -K SUB_GID_COUNT=0 dev
mkdir -p /etc/systemd/system/multi-user.target.wants /var/lib/systemd/linger
mkdir /bridge
mkfifo /bridge/{request,response}
chown dev /bridge/{request,response}
cd /src
hash=$(sha256sum <fixture.tar.gz)
hash=${hash%% *}
# Same binary and registration mechanism; no official archive or age evidence.
sed -i "s/$(sed -n 's/.*"hash": "\([^"]*\)".*/\1/p' nix/bootstrap/pins.json)/$hash/" nix/bootstrap/admin.sh
sed -i 's/^sandbox = true/sandbox = false/' nix/bootstrap/nix.conf
sed -i "s/25763e691f4a1cbd714f3be6ea008c26f32a18681510b5312294a12b03aedee3/$(sha256sum nix/bootstrap/nix.conf | cut -d' ' -f1)/" nix/bootstrap/{admin,bootstrap}.sh
# No systemd or setuid mapping helpers in slim. Exercise real subordinate allocation.
sed -i '/boot with systemd/d; /for tool in .*newuidmap/d' nix/bootstrap/admin.sh
cat >/bridge/manager <<'MANAGER'
systemctl() {
  case $1 in
    show) echo not-found ;;
    daemon-reload) ;;
    enable)
      ln -s "$unit" "$link"
      /nix/office/bin/nix-daemon --daemon </dev/null >/bridge/daemon.log 2>&1 &
      echo $! >/bridge/pid
      ;;
    disable) kill "$(< /bridge/pid)"; rm "$link" ;;
    *) exit 2 ;;
  esac
}
loginctl() {
  case $1 in
    enable-linger) touch "$linger" ;;
    disable-linger) rm "$linger" ;;
    *) exit 2 ;;
  esac
}
MANAGER
cat >/bridge/client <<'CLIENT'
set -euo pipefail
source nix/bootstrap/bootstrap.sh
[[ $UID != 0 ]]
platform() { USER=dev; }
service() { [[ -S /nix/var/nix/daemon-socket/socket ]]; }
clock() { date +%s; }
fetch() {
  if [[ $1 == "$metadata" ]]; then echo "$hash"; else cp fixture.tar.gz "$3"; fi
}
admin() {
  local inventory=-
  if [[ $action == uninstall ]]; then IFS= read -r inventory; fi
  echo "$action $identity_sum $inventory" >/bridge/request
  read -r result </bridge/response
  [[ $result == done ]]
}
build() {
  if [[ -e /bridge/interrupt ]]; then exit 23; fi
  nix build --offline --out-link "$state/generation" --expr "
    derivation { name = \"bootstrap-smoke\"; system = builtins.currentSystem;
      builder = builtins.storePath \"$(sed 's|/bin/bash$||' shell)\" + \"/bin/bash\";
      args = [ \"-c\" \"echo \$UID > \$out\" ]; }" --impure
  ln -s "$(readlink "$state/generation")" "$state/helper"
  ln -s "$(readlink "$state/generation")" "$state/manager"
}
verify_generation() {
  [[ $(outputs) == "$(<"$state/installed")" ]]
  settings
  builder=$(cat "$state/generation")
  [[ $(id -gn "$builder") == nixbld && ! -w $state/generation ]]
  echo "real daemon build: client $UID, builder $builder, output read-only"
}
release_age() { age=first-seen; }
review=fixture
yes=--yes docker=yes
host
seed
hash=$(sha256sum <fixture.tar.gz)
hash=${hash%% *}
# Simulate the admission interval only for these local test bytes.
if [[ -f $state/seen ]]; then clock() { echo $(( $(date +%s) + 259201 )); }; fi
run
CLIENT
chmod a+r fixture.tar.gz shell
as_user() {
  setpriv --reuid=dev --regid=dev --clear-groups --reset-env bash /bridge/client "$1" >/bridge/result 2>&1 || {
    local status=$?; cat /bridge/result; return "$status"
  }
  tail -3 /bridge/result
}
handoff() {
  local verb identity inventory pid status=0
  as_user "$1" &
  pid=$!
  read -rt 15 verb identity inventory <>/bridge/request || { cat /bridge/result; exit 1; }
  [[ $verb == "$1" ]]
  echo "administrator handoff: $verb"
  local -a command=(/usr/bin/env -i /bin/bash -c "$(cat /bridge/manager nix/bootstrap/admin.sh)" office-admin "$verb" dev "$identity" "$(<nix/bootstrap/nix.conf)" yes "$hash")
  if [[ $verb == uninstall ]]; then
    # Add a path after the user check and before the privileged handoff.
    touch /nix/store/late
    if "${command[@]}" <<<"$inventory" 2>/bridge/refusal; then exit 1; fi
    grep -F 'store paths changed' /bridge/refusal
    test -f /nix/store/late
    rm /nix/store/late
    "${command[@]}" <<<"$inventory"
  else
    "${command[@]}" <fixture.tar.gz
  fi
  echo "done" >/bridge/response
  wait "$pid" || status=$?
  [[ $status == "$2" ]]
}
snapshot() {
  find /home/dev /etc /var/lib/systemd /root -printf '%p %y %m %U %G %l\n' | sort
  find /home/dev /etc /var/lib/systemd /root -type f -exec sha256sum {} + | sort
}
echo "Fixture: simulated checksum and time; local harness closure, no release observation"
snapshot >/bridge/before
as_user plan
mkdir /etc/nix
if as_user apply; then exit 1; fi
grep 'conflict: /etc/nix' /bridge/result
rmdir /etc/nix
mkdir /nix
if as_user apply; then exit 1; fi
grep 'conflict: /nix' /bridge/result
rmdir /nix
if as_user apply; then exit 1; fi
grep 'first-seen pending' /bridge/result
touch /bridge/interrupt
handoff apply 23
rm /bridge/interrupt
as_user apply
as_user verify
snapshot >/bridge/installed
as_user apply
snapshot >/bridge/repeated
diff -u /bridge/{installed,repeated}
reject() {
  if as_user "$1" >/dev/null; then exit 1; fi
  grep -F "$2" /bridge/result
}
chmod 666 /etc/nix/nix.conf
reject verify "unsafe ownership"
chmod 644 /etc/nix/nix.conf
cp /nix/.office-owner /bridge/owner
echo foreign >/nix/.office-owner
reject uninstall "foreign store"
cat /bridge/owner >/nix/.office-owner
touch /nix/store/foreign
reject uninstall "store or runtime changed"
test -f /nix/store/foreign
rm /nix/store/foreign
handoff uninstall 0
test ! -e /nix
snapshot >/bridge/after
diff -u /bridge/{before,after}
echo 'PASS: Debian offline install, restart after checkpoint, verify, repeat apply, withdrawal and filesystem comparison'
