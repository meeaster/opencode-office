#!/bin/bash
# Test double for the distribution/privilege boundary only. No production switch.
set -euo pipefail
cd /src
test "$UID" -ne 0
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
mkdir -m700 "$tmp/home"
echo existing >"$tmp/home/.profile"
export HOME="$tmp/home" fixture="$tmp"
unset NIX_CONFIG NIX_CACHE_HOME
cd "$tmp"
cp /src/flake.{lock,nix} .
mkdir -p nix/bootstrap
cp /src/nix/bootstrap/{bootstrap.sh,nix.conf,pins.json} nix/bootstrap/
# Load the real implementation without invoking its entrypoint.
cat >recorder.sh <<'RECORDER'
source nix/bootstrap/bootstrap.sh
store=$fixture/store-root
platform() { USER=fixture; revision=recorder; }
clock() { echo $(( $(date +%s) + $(<"$fixture/advance") )); }
fetch() {
  echo "fetch $1" >>"$fixture/actions"
  if [[ $1 == "$metadata" ]]; then
    if [[ -e $fixture/failed-transfer ]]; then echo "$hash"; return 18; fi
    if [[ -e $fixture/bad-sidecar ]]; then echo wrong; else echo "$hash"; fi
  else
    [[ $1 == "$url" && $2 == -o ]]
    if [[ -e $fixture/corrupt ]]; then echo damaged >"$3"; else echo recorder >"$3"; fi
  fi
}
sudo() {
  echo "privilege: $*" >>"$fixture/actions"
  case "$*" in
    '/bin/mkdir -m 0755 /nix') mkdir -m 0755 "$store" ;;
    "/bin/chown $UID:$(id -g) /nix") ;;
    '/bin/rmdir /nix') rmdir "$store" ;;
    *) die "unexpected privilege" ;;
  esac
}
tar() {
  [[ $1 == -xJf && $3 == -C && $(<"$2") == recorder ]]
  local dir=$4/nix-$version-x86_64-linux
  mkdir "$dir"
  cat >"$dir/install" <<'SCRIPT'
#!/bin/bash
set -eu
[[ $* == "--no-daemon --no-channel-add --no-modify-profile" && $NIX_BECOME == false ]]
echo "installer $*" >>"$fixture/actions"
mkdir -p "$HOME/.nix-profile/bin"
cat >"$HOME/.nix-profile/bin/nix" <<'NIX'
#!/bin/bash
case "$*" in
  --version) echo "nix (Nix) 2.36.0" ;;
  'config show') cat "$NIX_USER_CONF_FILES" ;;
  *) exit 42 ;;
esac
NIX
sed -i "1c#!$(command -v bash)" "$HOME/.nix-profile/bin/nix"
chmod +x "$HOME/.nix-profile/bin/nix"
SCRIPT
  sed -i "1c#!$(command -v bash)" "$dir/install"
  chmod +x "$dir/install"
}
build() {
  echo build >>"$fixture/actions"
  if [[ -e $fixture/interrupt ]]; then exit 23; fi
  for name in helper manager generation; do
    target=$store/store/$name
    mkdir -p "$target/bin"
    ln -s "$target" "$state/$name"
  done
  mkdir -p "$(dirname "$manifest")"
  echo '{}' >"$manifest"
  for command in helper/bin/office manager/bin/home-manager generation/activate; do
    echo "#!$(command -v bash)" >"$state/$command"
    chmod +x "$state/$command"
  done
}
host
seed
hash=$(echo recorder | sha256sum | cut -d" " -f1)
run
RECORDER
run() { bash recorder.sh "$@" --yes >result 2>&1 || { cat result; exit 1; }; }
reject() {
  if bash recorder.sh "$1" --yes >result 2>&1; then echo "unexpected success: $*"; exit 1; fi
  grep -F "$2" result
}
snapshot() {
  (cd "$HOME"; find . -mindepth 1 -printf '%p %m %y %l\n' | sort; find . -type f -exec sha256sum {} + | sort)
}
echo 0 >advance
snapshot >before
run plan
grep -F 'Separate consents (not executed): WSL systemd, lingering, daemon units, subuid/subgid, rootless Docker.' result
snapshot >after
cmp before after
mkdir -p "$HOME/.config/nix"
echo foreign >"$HOME/.config/nix/nix.conf"
reject apply conflict
grep foreign "$HOME/.config/nix/nix.conf"
rm "$HOME/.config/nix/nix.conf"; rmdir "$HOME/.config/nix" "$HOME/.config"
mkdir store-root; reject apply conflict; rmdir store-root
echo ' ' >>nix/bootstrap/pins.json
reject apply unreviewed
cp /src/nix/bootstrap/pins.json nix/bootstrap/
test ! -e actions
touch failed-transfer; reject apply 'checksum unavailable'; rm failed-transfer
touch bad-sidecar; reject apply 'checksum unavailable'; rm bad-sidecar
reject apply 'first-seen pending'
reject apply 'first-seen pending'
[[ $(wc -l <actions) == 3 && ! -e store-root ]]
run uninstall
snapshot >after; cmp before after
reject apply 'first-seen pending'
echo 259201 >advance
touch corrupt; reject apply unreviewed; rm corrupt
test ! -e store-root
touch interrupt
code=0
bash recorder.sh apply --yes >result 2>&1 || code=$?
[[ $code == 23 ]] || { cat result; exit 1; }
rm interrupt
run apply
run verify
snapshot >installed
cp actions expected
run apply
snapshot >again; cmp installed again; cmp actions expected
[[ $(grep -c '^installer ' actions) == 1 ]]
chmod 644 "$HOME/.office-bootstrap/nix.conf"
reject apply unsafe
chmod 600 "$HOME/.office-bootstrap/nix.conf"
echo extra >>"$HOME/.office-bootstrap/nix.conf"
reject uninstall changed
cat nix/bootstrap/nix.conf >"$HOME/.office-bootstrap/nix.conf"
run uninstall
snapshot >after; cmp before after
test ! -e store-root
cat actions
# A second installation with user data must not be swept on withdrawal.
echo 0 >advance
reject apply 'first-seen pending'
echo 259201 >advance
run apply
echo owner-data >store-root/other
reject uninstall 'store or runtime changed'
grep owner-data store-root/other
echo 'PASS: isolated recorder, simulated clock and bytes; plan, refusals, interrupted apply, resume, verify, repeat and exact home rollback'
