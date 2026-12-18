#!/bin/bash
# Run once via the reviewed bootstrap. No paths or code from the user's home.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/root LC_ALL=C
cd /
umask 022
fail() { echo "administrator: $*" >&2; exit 1; }
absent() { [[ ! -e $1 && ! -L $1 ]] || fail "conflict: $1"; }
owned() { [[ ! -L $1 && $(stat -c %u:%a "$1") == "0:$2" ]] || fail "unsafe $1"; }
[[ $UID == 0 && $# == 6 ]] || fail "expected administrator invocation"
action=$1 account=$2 identity=$3 config=$4 docker=$5 digest=$6
[[ $account =~ ^[a-z_][a-z0-9_-]*$ && $(id -u "$account") != 0 &&
   $identity =~ ^[0-9a-f]{64}$ && $docker =~ ^(yes|no)$ ]] || fail "invalid request"
[[ $digest == c4d1aed088f62aa729823cffa3269e880de6ce6102fecb8909f2821eedb2f2eb ]] || fail "wrong release"
[[ $(printf '%s\n' "$config" | sha256sum) == "25763e691f4a1cbd714f3be6ea008c26f32a18681510b5312294a12b03aedee3  -" ]] || fail "wrong config"
backup=/etc/nix/rollback
unit=/etc/systemd/system/nix-daemon.service
link=/etc/systemd/system/multi-user.target.wants/nix-daemon.service
linger=/var/lib/systemd/linger/$account
files=(/etc/{passwd,group,shadow,gshadow,subuid,subgid}{,-})
accounts() {
  for f in "${files[@]}"; do
    if [[ -e $f || -L $f ]]; then
      [[ -f $f && ! -L $f ]] || fail "unsafe $f"
      stat -c '%n %u %g %a' "$f"
      sha256sum "$f"
    fi
  done
}
start() {
  systemctl daemon-reload
  systemctl enable --now nix-daemon.service
  for i in {1..100}; do
    if [[ -S /nix/var/nix/daemon-socket/socket ]]; then return; fi
    sleep .05
  done
  fail "daemon socket unavailable"
}
stop() { systemctl disable --now nix-daemon.service; }
preflight() {
  for f in /nix /etc/nix "$unit" "$link" /etc/systemd/system/nix-daemon.socket; do absent "$f"; done
  [[ -d /run/systemd/system ]] || fail "boot with systemd"
  for u in nix-daemon.service nix-daemon.socket; do
    [[ $(systemctl show -p LoadState --value "$u") == not-found ]] || fail "foreign $u"
  done
  if getent group nixbld; then fail "foreign build group"; fi
  for i in {1..4}; do
    if getent passwd "nixbld$i"; then fail "foreign builder"; fi
  done
  accounts >/dev/null
  if [[ $docker == yes ]]; then
    absent "$linger"
    if [[ ! -d /var/lib/systemd/linger ]]; then new_linger_dir=yes; fi
    for tool in /usr/bin/{newuidmap,newgidmap}; do owned "$tool" 4755; done
    for f in /etc/subuid /etc/subgid; do
      awk -F: -v user="$account" -v uid="$(id -u "$account")" '
        NF != 3 || $1 == user || $1 == uid || $2 !~ /^[0-9]+$/ || $3 !~ /^[0-9]+$/ ||
        ($2 < 1065536 && $2 + $3 > 1000000) {exit 1}' "$f" || fail "need free range and unassigned account in $f"
    done
    for db in passwd group; do
      getent "$db" | awk -F: '$3 >= 1000000 && $3 < 1065536 {exit 1}' || fail "occupied subordinate IDs"
    done
  fi
}
install_nix() {
  preflight
  scratch=$(mktemp -d /var/tmp/nix-admin.XXXXXXXX)
  trap 'rm -rf -- "$scratch"' EXIT
  cat >"$scratch/release"
  [[ $(sha256sum <"$scratch/release") == "$digest  -" ]] || fail "archive changed"
  tar --no-same-owner -xf "$scratch/release" -C "$scratch"
  dist=$scratch/nix-2.36.0-x86_64-linux
  mkdir -m755 /etc/nix /nix
  install -d -m700 "$backup" "$backup/original"
  for f in "${files[@]}"; do
    if [[ -e $f ]]; then cp -a "$f" "$backup/original/"; fi
  done
  groupadd --system nixbld
  for i in {1..4}; do
    useradd -r -l -M -N -d /var/empty -s /usr/sbin/nologin -g nixbld -G nixbld "nixbld$i"
  done
  if [[ $docker == yes ]]; then
    usermod --add-subuids 1000000-1065535 --add-subgids 1000000-1065535 "$account"
    if [[ ${new_linger_dir:-} == yes ]]; then touch "$backup/new-linger-dir"; fi
    loginctl enable-linger "$account"
  fi
  accounts >"$backup/expected"
  printf '%s\n' "$config" >/etc/nix/nix.conf
  install -d -m1775 -g nixbld /nix/store
  cp -a "$dist"/store/* /nix/store/
  chmod -R a-w /nix/store/*
  local releases=(/nix/store/*-nix-2.36.0)
  [[ ${#releases[@]} == 1 && -x ${releases[0]}/bin/nix-daemon ]] || fail "missing Nix release"
  ln -s "${releases[0]}" /nix/office
  /nix/office/bin/nix-store --load-db <"$dist/.reginfo"
  ln -s "${releases[0]}" /nix/var/nix/gcroots/office
  cat >"$unit" <<'UNIT'
[Unit]
Description=Nix multi-user daemon
After=local-fs.target

[Service]
ExecStart=/nix/office/bin/nix-daemon --daemon
Restart=on-failure
LimitNOFILE=1048576

[Install]
WantedBy=multi-user.target
UNIT
  sha256sum "$unit" /etc/nix/nix.conf >"$backup/system"
  printf '%s %s %s\n' "$identity" "$account" "$docker" >"$backup/identity"
  printf '%s\n' "$identity" >/nix/.office-owner
  stat -c '%d:%i' /nix /nix/store /nix/var/nix/db >"$backup/inodes"
  start
}
check_inventory() {
  local actual
  actual=$(find /nix/store -mindepth 1 -maxdepth 1 -printf '%f\0' | sort -z | sha256sum)
  [[ $actual == "$expected" ]] || fail "store paths changed; manual removal required"
}
remove_nix() {
  local expected
  IFS= read -r expected || fail "missing install inventory"
  owned /etc/nix 755
  owned "$backup" 700
  owned /nix 755
  owned /nix/.office-owner 644
  [[ $(<"$backup/identity") == "$identity $account $docker" && $(</nix/.office-owner) == "$identity" ]] || fail "foreign installation"
  stat -c '%d:%i' /nix /nix/store /nix/var/nix/db | cmp - "$backup/inodes" || fail "replaced store"
  accounts | cmp - "$backup/expected" || fail "account files changed"
  sha256sum -c "$backup/system"
  [[ -L $link && $(readlink -f "$link") == "$unit" ]] || fail "changed unit"
  [[ -z $(find /etc/nix -mindepth 1 -maxdepth 1 ! -name rollback ! -name nix.conf -print -quit) ]] || fail "foreign config"
  [[ -z $(find /nix -mindepth 1 -maxdepth 1 ! -name .office-owner ! -name office ! -name store ! -name var -print -quit) ]] || fail "foreign store data"
  check_inventory
  if [[ $docker == yes ]]; then
    owned "$linger" 644
    loginctl disable-linger "$account"
    if [[ -f $backup/new-linger-dir && -d /var/lib/systemd/linger ]]; then rmdir /var/lib/systemd/linger; fi
  fi
  stop
  check_inventory
  rm "$unit"
  systemctl daemon-reload
  for f in "${files[@]}"; do
    if [[ -e $backup/original/${f##*/} ]]; then cp -a --remove-destination "$backup/original/${f##*/}" "$f"
    else rm -f "$f"; fi
  done
  rm -rf --one-file-system /nix "$backup"
  rm /etc/nix/nix.conf
  rmdir /etc/nix
}
case $action in
  apply) install_nix ;;
  uninstall) remove_nix ;;
  *) fail "unknown action" ;;
esac
