#!/bin/bash
# Harness only: simulated observation/time and bytes. Stop before escalation.
set -euo pipefail
test "$UID" -ne 0
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
mkdir -m700 "$tmp/home"
echo existing >"$tmp/home/.profile"
export HOME="$tmp/home" fixture="$tmp"
unset NIX_CONFIG NIX_CACHE_HOME
mkdir "$tmp/tree"
cd "$tmp/tree"
cp /src/flake.{lock,nix} .
mkdir -p nix/{bootstrap,modules}
cp /src/nix/bootstrap/{bootstrap.sh,nix.conf,pins.json} nix/bootstrap/
cp /src/nix/modules/default.nix nix/modules/
git init -qb main
git add .
commit() { git -c user.name=fixture -c user.email=fixture@example.invalid commit -qm fixture; }
commit
rev=$(git rev-parse HEAD)
digest=$(git archive --format=tar HEAD | sha256sum)
approval=$rev:${digest%% *}
cat >"$HOME/recorder.sh" <<'RECORDER'
cd "$fixture/tree"
source nix/bootstrap/bootstrap.sh
store=$fixture/store-root
platform() { USER=fixture; reviewed; }
fresh() { absent "$store"; }
clock() { echo $(( $(date +%s) + $(<"$fixture/advance") )); }
fetch() {
  echo "fetch $1" >>"$fixture/actions"
  if [[ $1 == "$authority" ]]; then
    local value="$hash 200 64 Thu, 19 Nov 2026 21:00:57 GMT \"23c4380dd13783549fc2ee42a8d7a944\""
    if [[ -e $fixture/bad-sidecar ]]; then value="${value/$hash/$(printf '%064d' 0)}"; fi
    if [[ -e $fixture/no-time ]]; then value="$hash 200 64  \"$etag\""; fi
    echo "$value"
    if [[ -e $fixture/failed-transfer ]]; then return 18; fi
  elif [[ $1 == "$metadata" ]]; then
    if [[ -e $fixture/failed-transfer ]]; then echo "$hash"; return 18; fi
    if [[ -e $fixture/bad-sidecar ]]; then echo wrong; else echo "$hash"; fi
  else
    [[ $1 == "$url" && $2 == -o ]]
    [[ $TMPDIR == "$runtime/tmp" && $3 == "$TMPDIR/"* ]]
    echo damaged >"$3"
  fi
}
admin() { die "unexpected escalation"; }
if [[ -e $fixture/local-age ]]; then release_age() { age=first-seen; authority=; }; fi
if [[ -e $fixture/elapsed ]]; then
  clock() { if [[ -v epoch ]]; then echo $((epoch + $(<"$fixture/elapsed"))); else date +%s; fi; }
fi
main "$@"
RECORDER
cd "$tmp"
run() { bash "$HOME/recorder.sh" "$@" "$approval" --yes >result 2>&1 || { cat result; exit 1; }; }
reject() {
  if bash "$HOME/recorder.sh" "$1" "$approval" --yes >result 2>&1; then echo "unexpected success: $*"; exit 1; fi
  grep -F "$2" result || { cat result; exit 1; }
}
snapshot() {
  (cd "$HOME"; find . -mindepth 1 -printf '%p %m %y %l\n' | sort; find . -type f -exec sha256sum {} + | sort)
}
echo 0 >advance
snapshot >before
run plan
grep -F 'Create system group nixbld' result
grep -F 'sudo -k /usr/bin/env -i /bin/bash /root/admin.sh apply fixture ' result
snapshot >after
cmp before after
mkdir -p "$HOME/.config/nix"
echo foreign >"$HOME/.config/nix/nix.conf"
reject apply conflict
grep foreign "$HOME/.config/nix/nix.conf"
rm "$HOME/.config/nix/nix.conf"; rmdir "$HOME/.config/nix" "$HOME/.config"
mkdir store-root; reject apply conflict; rmdir store-root
echo 'throw "not reviewed"' >tree/nix/modules/default.nix
reject apply 'needs review'
(cd tree; git add .; commit)
reject apply 'needs review'
git -C tree checkout -q "$rev"
approval="$rev:$(printf '%064d' 0)"
reject apply 'needs review'
approval=$rev:${digest%% *}
test ! -e actions
touch failed-transfer; reject apply 'publication evidence unavailable'; rm failed-transfer
touch bad-sidecar; reject apply 'publication evidence mismatch'; rm bad-sidecar
touch no-time; reject apply 'publication evidence mismatch'; rm no-time
echo 259199 >elapsed
reject apply 'young upstream publication'
test ! -e "$HOME/.office-bootstrap"
echo 259200 >elapsed
reject apply 'unreviewed or changed'
rm elapsed
grep -Fx "fetch https://releases.nixos.org/nix/nix-2.36.0/nix-2.36.0-x86_64-linux.tar.xz" actions
touch no-time; reject apply 'publication evidence mismatch'; rm no-time
run uninstall
touch local-age
: >actions
touch failed-transfer; reject apply 'checksum unavailable'; rm failed-transfer
touch bad-sidecar; reject apply 'checksum unavailable'; rm bad-sidecar
reject apply 'first-seen pending'
reject apply 'first-seen pending'
[[ $(wc -l <actions) == 3 && ! -e store-root ]]
chmod 644 "$HOME/.office-bootstrap/seen"
reject apply unsafe
chmod 600 "$HOME/.office-bootstrap/seen"
echo 259201 >advance
reject apply unreviewed
test ! -e store-root
run uninstall
snapshot >after; cmp before after
echo 'PASS: simulated observation, clock and corrupt bytes; review and age refusals before install; exact home rollback'
