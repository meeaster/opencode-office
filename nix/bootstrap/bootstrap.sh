#!/bin/bash
set -euo pipefail
umask 077
root=$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
here=$root/nix/bootstrap
owner=$HOME
state=$owner/.office-bootstrap
store=/nix
runtime=$state/runtime
profile=$runtime/.nix-profile
manifest=$state/generation/home-files/.local/share/office/current.json
action=${1:-}
yes=${2:-}
die() { echo "bootstrap: $*" >&2; exit 1; }
exists() { [[ -e $1 || -L $1 ]]; }
absent() { ! exists "$1" || die "conflict: $1"; }
private() {
  if [[ $2 == 600 ]]; then [[ -f $1 ]] || die "expected regular file: $1"
  else [[ -d $1 ]] || die "expected directory: $1"; fi
  [[ ! -L $1 && -O $1 && $(stat -c %a "$1") == "$2" ]] || die "unsafe ownership or mode: $1"
}
check() {
  [[ -f $1 && ! -L $1 && $(sha256sum <"$1") == "$2  -" ]] || die "unreviewed or changed: $1"
}
pin() {
  # The exact JSON serialization is sealed before extracting scalar fields.
  sed -n "s/^ *\"$1\": \"\\([^\"]*\\)\",*$/\\1/p" "$here/pins.json"
}
consent() {
  echo "$1"
  [[ $yes == --yes ]] && return
  local reply
  read -r -p 'Type yes to proceed: ' reply </dev/tty && [[ $reply == yes ]] || die "declined"
}
clock() { date +%s; }
fetch() { curl -qfsS --proto '=https' --connect-timeout 15 --max-time 600 "$@"; }

host() {
  [[ $(uname -sm) == 'Linux x86_64' && $UID != 0 ]] || die "use an ordinary Linux x86-64 account"
  [[ $owner =~ ^/[a-zA-Z0-9_./-]+$ && $owner == "$(realpath "$owner")" && -O $owner &&
     $(stat -c %a "$owner") =~ ^[57][05][05]$ && -w $owner ]] || die "unsafe home"
  [[ $root =~ ^/[a-zA-Z0-9_./-]+$ ]] || die "use a simple absolute checkout path"
  for path in "$owner"/{.config/nix,.nix-profile,.nix-channels,.local/state/nix}; do absent "$path"; done
  platform
}

platform() {
  absent /etc/nix
  absent /etc/xdg/nix
  if command -v nix >/dev/null; then die "foreign Nix on PATH"; fi
  for cmd in git sudo tar xz curl; do command -v "$cmd" >/dev/null || die "base system needs $cmd"; done
  export USER
  USER=$(id -un)
  [[ $USER =~ ^[a-z_][a-z0-9_-]*$ ]] || die "unsupported account name"
  export GIT_NO_REPLACE_OBJECTS=1 GIT_OPTIONAL_LOCKS=0
  revision=$(git -C "$root" rev-parse --verify HEAD)
  local changes
  changes=$(git -C "$root" status --porcelain --untracked-files=normal)
  [[ -z $changes ]] || die "use a clean reviewed commit"
  for path in flake.lock flake.nix; do
    git -C "$root" show "$revision:$path" | cmp - "$root/$path" || die "commit mismatch: $path"
  done
}

# The seed's only two external inputs are sealed by their full lock (including
# narHashes). Event times and reachability come from the reviewed verifier output.
seed() {
  check "$here/pins.json" de273b0367ab8385a7663ed64e2b66c163a7309035da1ac0d8e5279e4f24da4c
  check "$here/nix.conf" b9d1a3789cf0e26648223d75af25e32bc1cb92cf3d112de4124a677c4137a2ed
  check "$root/flake.lock" "$(pin lock)"
  check "$root/flake.nix" "$(pin flake)"
  for key in nixpkgsEvent homeManagerEvent; do
    local event
    event=$(date -d "$(pin "$key")" +%s)
    (( $(clock) >= event + 259200 )) || die "young seed: $key"
  done
  version=$(pin version)
  url=$(pin url)
  hash=$(pin hash)
  metadata=$(pin metadata)
  [[ $url == "https://releases.nixos.org/nix/nix-$version/nix-$version-x86_64-linux.tar.xz" &&
     $metadata == "$url.sha256" && $hash =~ ^[0-9a-f]{64}$ ]] || die "missing release pin"
}

inspect() {
  if ! exists "$state"; then
    absent "$store"
    [[ $action != verify ]] || die "not installed"
    return
  fi
  private "$state" 700
  private "$state/receipt" 600
  [[ $(<"$state/receipt") == "$receipt" ]] || die "receipt or checkout mismatch"
  local entry
  for entry in "$state"/* "$state"/.[!.]* "$state"/..?*; do
    exists "$entry" || continue
    case ${entry##*/} in
      receipt|seen|nix.conf|runtime|helper|manager|generation|installed|inventory|checkpoint) ;;
      *) die "unowned bootstrap file: $entry" ;;
    esac
  done
  if exists "$state/nix.conf"; then
    private "$state/nix.conf" 600
    cmp -s "$here/nix.conf" "$state/nix.conf" || die "changed nix.conf"
  fi
  if exists "$store"; then
    private "$store" 755
    private "$store/.office-owner" 600
    cmp -s "$state/receipt" "$store/.office-owner" || die "foreign store"
  elif exists "$state/installed"; then die "missing store"; fi
  if exists "$runtime"; then
    private "$runtime" 700
    if ! exists "$store" && [[ -n $(ls -A "$runtime") ]]; then die "runtime without store"; fi
  fi
  if exists "$state/checkpoint"; then
    private "$state/checkpoint" 600
    [[ -d $store && -d $runtime ]] || die "missing checkpoint data"
  fi
  if exists "$state/installed"; then
    private "$state/installed" 600
    private "$state/inventory" 600
    [[ -f $state/seen && -f $state/nix.conf && -d $runtime ]] || die "incomplete receipt"
  fi
  if exists "$state/seen"; then
    private "$state/seen" 600
    read -r first identity <"$state/seen"
    [[ $first =~ ^[1-9][0-9]{9}$ && $identity == "$url $hash" ]] || die "invalid first-seen"
    eligible=$((first + 259200))
    echo "eligibleFrom: $(date -u -d "@$eligible" +%FT%TZ)"
  fi
}

admit() {
  if [[ ! -v eligible ]]; then
    consent "Create private receipt and observe $metadata; wait at least 72 hours."
    local checksum
    checksum=$(fetch "$metadata") || die "upstream checksum unavailable or mismatched"
    [[ $checksum == "$hash" ]] || die "upstream checksum unavailable or mismatched"
    if ! exists "$state"; then mkdir "$state"; printf '%s\n' "$receipt" >"$state/receipt"; fi
    printf '%s %s %s\n' "$(clock)" "$url" "$hash" >"$state/seen"
    inspect
  fi
  (( $(clock) >= eligible )) || die "first-seen pending; retry apply at or after eligibleFrom"
}

reserve() {
  sudo /bin/mkdir -m 0755 /nix
  sudo /bin/chown "$UID:$(id -g)" /nix
}
installer() {
  scratch=$(mktemp -d /tmp/office-bootstrap.XXXXXXXX)
  trap 'rm -rf -- "$scratch"' EXIT
  fetch "$url" -o "$scratch/nix.tar.xz"
  check "$scratch/nix.tar.xz" "$hash"
  tar -xJf "$scratch/nix.tar.xz" -C "$scratch"
  if ! exists "$store"; then
    reserve
    cp "$state/receipt" "$store/.office-owner"
  fi
  NIX_BECOME=false "$scratch/nix-$version-x86_64-linux/install" --no-daemon --no-channel-add --no-modify-profile
  rm -rf -- "$scratch"
  trap - EXIT
}
settings() {
  [[ $(nix --version) == "nix (Nix) $version" ]] || die "wrong Nix"
  local effective line
  effective=$(nix config show)
  while IFS= read -r line; do
    grep -Fxq "$line" <<<"$effective" || die "effective Nix mismatch: $line"
  done <<'CONF'
substituters = https://cache.nixos.org/
trusted-public-keys = cache.nixos.org-1:6NCHdD59X431o0gWypbMrAURkbJ16ZPMQFGspcDShjY=
require-sigs = true
accept-flake-config = false
use-registries = false
CONF
}
build() {
  local flake="git+file://$root?rev=$revision" drv
  nix build --no-update-lock-file --out-link "$state/helper" "$flake#office"
  nix build --no-update-lock-file --out-link "$state/manager" "$flake#home-manager"
  drv=$(nix eval --no-update-lock-file --raw "$flake#lib" --apply "lib: (lib.mkOffice { modules = [{
    home = { username = \"$USER\"; homeDirectory = \"$owner\"; stateVersion = \"26.11\"; };
    office.name = \"personal\";
    office.policy.sources.flakes = [ \"file://$root\" ];
  }]; }).activationPackage.drvPath")
  [[ $drv =~ ^/nix/store/[a-z0-9]{32}-[a-zA-Z0-9.+_-]+\.drv$ ]] || die "invalid generation"
  nix build --out-link "$state/generation" "$drv^*"
}
outputs() {
  for name in helper manager generation; do
    [[ -L $state/$name && $(readlink "$state/$name") == "$store"/store/* ]] || die "bad root: $name"
    printf '%s %s\n' "$name" "$(readlink "$state/$name")"
  done
}
verify() {
  [[ -v eligible && $(clock) -ge $eligible && -f $state/installed && -f $state/nix.conf ]] || die "incomplete installation"
  private "$state/installed" 600
  verify_generation
}
verify_generation() {
  local links
  links=$(outputs)
  [[ $links == "$(<"$state/installed")" && -x $state/generation/activate && -f $manifest &&
     -x $state/helper/bin/office && -x $state/manager/bin/home-manager ]] || die "damaged generation"
  settings
  OFFICE_MANIFEST="$manifest" "$state/helper/bin/office" status >/dev/null
  "$state/manager/bin/home-manager" --version
  echo "Verified seed generation; activation requires separate review."
}

# Only pristine, dedicated trees can be withdrawn. Include additions, modes,
# symlink targets and timestamps; don't follow links into other trees.
inventory() {
  find "$store" "$runtime" -xdev -printf '%p %y %i %m %U %G %s %T@ %C@ %l\0' | LC_ALL=C sort -z | sha256sum
}
checkpoint() {
  private "$state/checkpoint" 600
  local current
  current=$(inventory)
  [[ $current == "$(<"$state/checkpoint")" ]] || die "interrupted store changed; review separately"
  for path in "$state"/{helper,manager,generation,inventory}; do absent "$path"; done
}

uninstall() {
  if ! exists "$state"; then echo "Nothing installed"; return; fi
  if exists "$store"; then
    if exists "$state/installed"; then
      local current links
      current=$(inventory)
      links=$(outputs)
      [[ $current == "$(<"$state/inventory")" ]] || die "store or runtime changed; preserve and review separately"
      [[ $links == "$(<"$state/installed")" ]] || die "changed roots"
    else
      checkpoint
    fi
  fi
  consent "Remove receipt-listed bootstrap files and pristine dedicated runtime/store only; sudo rmdir /nix."
  if exists "$store"; then
    find "$store" "$runtime" -xdev -type d -exec chmod u+w {} +
    find "$store" "$runtime" -xdev -depth -mindepth 1 -delete
    sudo /bin/rmdir /nix
    if exists "$state/installed"; then rm "$state"/{helper,manager,generation,installed,inventory}; fi
    rm -f "$state/checkpoint"
  fi
  if exists "$runtime"; then rmdir "$runtime"; fi
  rm -f "$state"/{seen,nix.conf,receipt}
  rmdir "$state"
}

main() {
  [[ $# -le 2 && $action =~ ^(plan|apply|verify|uninstall)$ && ( -z $yes || $yes == --yes ) ]] ||
    die "usage: install plan|apply|verify|uninstall [--yes]"
  host
  seed
  run
}

run() {
  receipt="Nix $version $url $hash
$owner $UID $root $revision
$state/{receipt,seen,nix.conf,runtime,helper,manager,generation,installed,inventory,checkpoint}
$store (dedicated, including .office-owner)"
  inspect
  echo "$receipt"
  echo "sudo mkdir/chown /nix; single-user, no daemon, channel or profile edits."
  echo "Build locked Home Manager, Office helper and empty personal generation (no switch)."
  echo "Separate consents (not executed): WSL systemd, lingering, daemon units, subuid/subgid, rootless Docker."
  cat "$here/nix.conf"
  case $action in
    plan) return ;;
    uninstall) uninstall; return ;;
    apply) admit ;;
  esac
  export HOME="$runtime" NIX_USER_CONF_FILES="$state/nix.conf" PATH="$profile/bin:$PATH"
  if [[ $action == verify ]] || exists "$state/installed"; then verify; return; fi
  if exists "$store"; then
    checkpoint
    settings
  else
    consent "Download verified Nix, write the above config, create /nix with sudo and run the single-user installer?"
    for path in "$state"/{helper,manager,generation,inventory,checkpoint}; do absent "$path"; done
    if ! exists "$state/nix.conf"; then cp "$here/nix.conf" "$state/nix.conf"; fi
    if ! exists "$runtime"; then mkdir "$runtime"; fi
    installer
    settings
    inventory >"$state/checkpoint"
  fi
  consent "Trust this exact reviewed seed and build its three roots from the frozen lock?"
  build
  outputs >"$state/installed"
  verify
  inventory >"$state/inventory"
  rm "$state/checkpoint"
}
if [[ ${BASH_SOURCE[0]} == "$0" ]]; then main "$@"; fi
