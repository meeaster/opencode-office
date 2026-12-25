#!/bin/bash
set -euo pipefail
umask 077
root=$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
here=$root/nix/bootstrap
owner=$HOME
state=$owner/.office-bootstrap
store=/nix
runtime=$state/runtime
manifest=$state/generation/home-files/.local/share/office/current.json
action=${1:-}
yes=no docker=no admin_copy=no review=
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
  absent /etc/xdg/nix
  if command -v nix >/dev/null; then die "foreign Nix on PATH"; fi
  for cmd in git tar xz curl; do command -v "$cmd" >/dev/null || die "base system needs $cmd"; done
  export USER
  USER=$(id -un)
  [[ $USER =~ ^[a-z_][a-z0-9_-]*$ ]] || die "unsupported account name"
  reviewed
}
reviewed() {
  export GIT_NO_REPLACE_OBJECTS=1 GIT_OPTIONAL_LOCKS=0
  revision=$(git -C "$root" rev-parse --verify HEAD)
  local changes
  changes=$(git -C "$root" status --porcelain --untracked-files=normal)
  [[ -z $changes ]] || die "needs review: local changes"
  local content
  content=$(git -C "$root" archive --format=tar "$revision" | sha256sum)
  [[ $review == "$revision:${content%% *}" ]] || die "needs review: collection revision or content mismatch"
}

# The seed's only two external inputs are sealed by their full lock (including
# narHashes). Event times and reachability come from the reviewed verifier output.
seed() {
  check "$here/pins.json" 3f2e813838bdf9b8001776eb3e6f6e08d154e72ce1220c6f3e5abd3750f92a5c
  check "$here/nix.conf" 25763e691f4a1cbd714f3be6ea008c26f32a18681510b5312294a12b03aedee3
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
  release_age
}

release_age() {
  age=$(pin age)
  case $age in
    first-seen) ;;
    upstream-publication)
      authority=$(pin publicationMetadata)
      published=$(pin publicationTime)
      etag=$(pin publicationETag)
      [[ $authority == "https://nix-releases.s3.amazonaws.com/${metadata#https://releases.nixos.org/}" &&
         $etag =~ ^[0-9a-f]{32}$ && -n $published ]] || die "missing publication pin"
      epoch=$(date -u -d "$published" +%s)
      [[ $(date -u -d "@$epoch" +%FT%TZ) == "$published" ]] || die "invalid publication time"
      echo "Upstream publication: $published ($authority); apply checks live evidence."
      ;;
    *) die "missing release age policy" ;;
  esac
}

publication() {
  local response modified
  # Read storage-managed time and the exact checksum in one S3 GET, without redirects.
  response=$(fetch "$authority" --max-filesize 64 -w ' %{response_code} %{size_download} %header{last-modified} %header{etag}') ||
    die "publication evidence unavailable"
  modified=$(date -u -d "@$epoch" '+%a, %d %b %Y %T GMT')
  [[ $response == "$hash 200 64 $modified \"$etag\"" ]] || die "publication evidence mismatch"
  (( $(clock) >= epoch + 259200 )) || die "young upstream publication"
}

inspect() {
  if ! exists "$state"; then
    fresh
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
      receipt|seen|runtime|helper|manager|generation|installed|inventory|checkpoint) ;;
      *) die "unowned bootstrap file: $entry" ;;
    esac
  done
  if exists "$store"; then
    private "$runtime" 700
    system_files
  else
    fresh
    for entry in installed inventory checkpoint helper manager generation; do absent "$state/$entry"; done
    if exists "$runtime"; then
      [[ -z $(ls -A "$runtime") ]] || die "runtime without store"
    fi
  fi
  if exists "$runtime"; then private "$runtime" 700; fi
  for entry in installed inventory checkpoint; do
    if exists "$state/$entry"; then private "$state/$entry" 600; fi
  done
  if exists "$state/installed"; then
    private "$state/inventory" 600
    private "$state/seen" 600
    private "$runtime" 700
  fi
  if exists "$state/seen"; then
    private "$state/seen" 600
    read -r first identity <"$state/seen"
    [[ $first =~ ^[1-9][0-9]{9}$ && $identity == "$url $hash" ]] || die "invalid age receipt"
    if [[ $age == upstream-publication ]]; then
      [[ $first == "$epoch" ]] || die "publication receipt mismatch"
    fi
    eligible=$((first + 259200))
    echo "eligibleFrom: $(date -u -d "@$eligible" +%FT%TZ)"
  fi
}

admit() {
  local start checksum
  if [[ $age == upstream-publication && ! -f $state/installed ]]; then
    publication
    start=$epoch
  elif [[ ! -v eligible ]]; then
    checksum=$(fetch "$metadata") || die "upstream checksum unavailable or mismatched"
    [[ $checksum == "$hash" ]] || die "upstream checksum unavailable or mismatched"
    start=$(clock)
  fi
  if [[ ! -v eligible ]]; then
    if ! exists "$state"; then mkdir "$state"; printf '%s\n' "$receipt" >"$state/receipt"; fi
    printf '%s %s %s\n' "$start" "$url" "$hash" >"$state/seen"
    inspect
  fi
  (( $(clock) >= eligible )) || die "first-seen pending; retry apply at or after eligibleFrom"
}

fresh() {
  for path in "$store" /etc/nix /etc/systemd/system/nix-daemon.{service,socket}; do absent "$path"; done
  if getent group nixbld >/dev/null; then die "conflict: build group"; fi
  for path in nixbld{1..4}; do
    if getent passwd "$path" >/dev/null; then die "conflict: $path"; fi
  done
}
system_owned() {
  [[ ! -L $1 && $(stat -c %u:%a "$1") == "0:$2" ]] || die "unsafe ownership or mode: $1"
}
system_files() {
  system_owned /nix 755
  system_owned /nix/.office-owner 644
  [[ $(</nix/.office-owner) == "$identity_sum" ]] || die "foreign store"
  system_owned /etc/nix 755
  system_owned /etc/nix/nix.conf 644
  cmp -s "$here/nix.conf" /etc/nix/nix.conf || die "changed nix.conf"
  system_owned /nix/store 1775
  [[ $(stat -c %G /nix/store) == nixbld && ! -w /nix/store ]] || die "unsafe store"
  [[ -L /nix/office && $(readlink /nix/office) == /nix/store/*-nix-"$version" &&
     ! -w /nix/office/bin/nix && ! -w /nix/office/bin/nix-daemon ]] || die "unsafe Nix release"
  system_owned /nix/var 755
  system_owned /nix/var/nix 755
  system_owned /nix/var/nix/db 755
  system_owned /nix/var/nix/db/db.sqlite 644
  system_owned /etc/systemd/system/nix-daemon.service 644
  local builder
  for builder in nixbld{1..4}; do
    [[ $(id -gn "$builder") == nixbld && $(getent passwd "$builder") == *:/usr/sbin/nologin ]] || die "missing $builder"
  done
  [[ " $(id -Gn) " != *" nixbld "* ]] || die "client in build group"
  [[ $(getent group nixbld) == *:nixbld1,nixbld2,nixbld3,nixbld4 ]] || die "unexpected build group"
  if [[ $docker == yes ]]; then
    for path in /etc/subuid /etc/subgid; do grep -Fxq "$USER:1000000:65536" "$path" || die "missing mapping"; done
    [[ -f /var/lib/systemd/linger/$USER ]] || die "missing lingering"
  fi
}
service() {
  systemctl is-enabled --quiet nix-daemon.service || die "daemon disabled"
  systemctl is-active --quiet nix-daemon.service || die "daemon unavailable"
}
daemon() {
  system_files
  service
  local ping probe
  ping=$(nix store info --json)
  grep -Eq '"trusted":[ ]?(false|0)' <<<"$ping" || die "expected untrusted daemon client: $ping"
  probe=$(nix --option substituters https://invalid.invalid/ \
    --option trusted-public-keys invalid:6NCHdD59X431o0gWypbMrAURkbJ16ZPMQFGspcDShjY= \
    path-info /nix/office 2>&1) || die "daemon probe failed: $probe"
  grep -Ei 'ignor.*(invalid.invalid|substituters)' <<<"$probe" || die "missing cache refusal: $probe"
  grep -Ei 'ignor.*trusted-public-keys' <<<"$probe" || die "missing key refusal: $probe"
}
admin_command() {
  admin_args=("$1" "$USER" "$identity_sum" "$(<"$here/nix.conf")" "$docker" "$hash")
  copy_command=(sudo -k /usr/bin/env -i /bin/bash /root/admin.sh "${admin_args[@]}")
}
admin() {
  local script
  reviewed
  admin_command "$action"
  if [[ $admin_copy == yes ]]; then
    "${copy_command[@]}"
    return
  fi
  script=$(git -C "$root" show "$revision:nix/bootstrap/admin.sh")
  sudo -k /usr/bin/env -i /bin/bash -c "$script" office-admin "${admin_args[@]}"
}
installer() {
  scratch=$(mktemp -d "$TMPDIR/office-bootstrap.XXXXXXXX")
  trap 'rm -rf -- "$scratch"; rmdir "$TMPDIR"' EXIT
  fetch "$url" -o "$scratch/nix.tar.xz"
  check "$scratch/nix.tar.xz" "$hash"
  admin <"$scratch/nix.tar.xz"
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
  reviewed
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
  [[ -v eligible && $(clock) -ge $eligible && -f $state/installed ]] || die "incomplete installation"
  private "$state/installed" 600
  daemon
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

# The daemon updates its own SQLite and lock files. Seal the store entries
# and dedicated home, not timestamps on those live daemon databases.
inventory() {
  # First line is independently reproducible by root without reading user paths.
  find "$store/store" -mindepth 1 -maxdepth 1 -printf '%f\0' | LC_ALL=C sort -z | sha256sum
  {
    find "$store" -mindepth 1 -maxdepth 1 -printf '%p %y %i %m %U %G %l\0'
    find "$store/store" -mindepth 1 -maxdepth 1 -printf '%p %y %i %m %U %G %l\0'
    find "$runtime" -xdev -type f ! -path "$runtime/.cache/*" -exec sha256sum -z {} +
    find "$runtime" -xdev -printf '%p %y %i %m %U %G %l\0'
  } | LC_ALL=C sort -z | sha256sum
}
withdraw() {
  local recorded=$state/checkpoint
  if exists "$state/installed"; then
    recorded=$state/inventory
    [[ $(outputs) == "$(<"$state/installed")" ]] || die "changed roots"
    [[ $(inventory) == "$(<"$state/inventory")" ]] || die "store or runtime changed; preserve and review separately"
  else
    [[ -f $state/checkpoint && $(inventory) == "$(<"$state/checkpoint")" ]] || die "incomplete or changed store"
  fi
  admin <"$recorded"
}
uninstall() {
  if ! exists "$state"; then echo "Nothing installed"; return; fi
  if exists "$store"; then
    echo "Administrator: stop and disable daemon, remove unit, restore account files and optional lingering, delete dedicated /nix and /etc/nix."
  fi
  consent "Remove private receipts, runtime profile and seed generation links and perform the listed rollback?"
  if exists "$store"; then withdraw; fi
  rm -f "$state"/{helper,manager,generation,installed,inventory,checkpoint,seen,receipt}
  rm -rf --one-file-system "$runtime"
  rmdir "$state"
}
main() {
  [[ $action =~ ^(plan|apply|verify|uninstall)$ ]] || die "usage: install plan|apply|verify|uninstall REV:SHA256 [--rootless-docker] [--admin-copy] [--yes]"
  review=${2:-}
  [[ $review =~ ^[0-9a-f]{40}:[0-9a-f]{64}$ ]] || die "needs review: provide approved REV:SHA256"
  shift 2
  for option in "$@"; do
    case $option in
      --admin-copy) admin_copy=yes ;;
      --yes) yes=--yes ;;
      --rootless-docker) docker=yes ;;
      *) die "unexpected option: $option" ;;
    esac
  done
  host
  seed
  run
}
summary() {
  if [[ $age == upstream-publication ]]; then
    echo "User: verify upstream publication and record the release in $state."
  else
    echo "User: observe $metadata and record a private receipt; wait at least 72 hours."
  fi
  if ! exists "$store"; then
    approvals=(
      "Create root-owned /nix and /etc/nix; save protected account rollback files."
      "Create system group nixbld and non-login system users nixbld1 through nixbld4."
      "Install pinned Nix $version from the verified archive into /nix/store; register database and GC root."
      "Write root-owned /etc/nix/nix.conf as below."
      "Write /etc/systemd/system/nix-daemon.service; reload, enable and start it."
    )
    if [[ $docker == yes ]]; then
      approvals+=("Assign $USER 1000000-1065535 in /etc/subuid and /etc/subgid." "Enable lingering for $USER.")
    fi
    printf 'Administrator approval: %s\n' "${approvals[@]}"
    cat "$here/nix.conf"
  fi
  echo "User: trust this reviewed seed and build locked Home Manager, Office helper and empty personal generation (no switch)."
}
run() {
  receipt="Nix $version $url $hash
$owner $UID $root $review docker=$docker
$state/{receipt,seen,runtime,helper,manager,generation,installed,inventory,checkpoint}
$store (dedicated, including .office-owner)"
  identity_sum=$(printf '%s\n' "$receipt" | sha256sum)
  identity_sum=${identity_sum%% *}
  inspect
  echo "$receipt"
  case $action in
    uninstall) uninstall; return ;;
    plan)
      summary
      admin_command apply
      echo "Alternative --admin-copy (after eligibility; bootstrap supplies verified archive on stdin):"
      printf '%q ' "${copy_command[@]}"
      printf '\n'
      return ;;
    apply)
      if ! exists "$state/installed"; then
        summary
        consent "Perform the listed actions?"
      fi
      admit ;;
  esac
  export HOME="$runtime" NIX_REMOTE=daemon PATH="/nix/office/bin:$PATH"
  export TMPDIR="$runtime/tmp"
  if [[ $action == verify ]] || exists "$state/installed"; then verify; return; fi
  if exists "$TMPDIR"; then private "$TMPDIR" 700; fi
  mkdir -p "$TMPDIR"
  if ! exists "$store"; then
    installer
  fi
  daemon
  settings
  if exists "$state/checkpoint"; then
    [[ $(inventory) == "$(<"$state/checkpoint")" ]] || die "interrupted store changed; review separately"
  else
    inventory >"$state/checkpoint"
  fi
  for path in "$state"/{helper,manager,generation,inventory}; do absent "$path"; done
  build
  outputs >"$state/installed"
  verify
  inventory >"$state/inventory"
  rm "$state/checkpoint"
}
if [[ ${BASH_SOURCE[0]} == "$0" ]]; then main "$@"; fi
