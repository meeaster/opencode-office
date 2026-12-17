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
  if [[ $1 == "$metadata" ]]; then
    if [[ -e $fixture/failed-transfer ]]; then echo "$hash"; return 18; fi
    if [[ -e $fixture/bad-sidecar ]]; then echo wrong; else echo "$hash"; fi
  else
    [[ $1 == "$url" && $2 == -o ]]
    echo damaged >"$3"
  fi
}
admin() { die "unexpected escalation"; }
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
