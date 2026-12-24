#!/usr/bin/env bash
set -euo pipefail
export NIX_CONFIG=$'experimental-features = nix-command flakes\nbuild-users-group =\nsandbox-fallback = false\nwarn-dirty = false\nflake-registry =\nnix-path =\nuse-registries = false\nsandbox = '"${NIX_OFFICE_SANDBOX:-false}"
export NIX_CACHE_HOME=/nix/office-cache
# Once initialized, build as the store owner. Walking the whole (possibly
# multi-GB) store to change ownership dominates small warm runs.
export PATH=/nix/var/nix/profiles/default/bin:$PATH
if ((EUID == 0)); then
  if [[ $1 == prepare || $1 == lock ]]; then
    rm -f /nix/.office-dev-store
    mkdir -p "$NIX_CACHE_HOME"; chown -R 0:0 "$NIX_CACHE_HOME"
  fi
  echo 'dev:x:1000:1000::/home/dev:/bin/bash' >> /etc/passwd
  echo 'dev:x:1000:' >> /etc/group
  mkdir -p /home/dev
fi
git init -q -b main
git add -f .
if [[ ${1:-} == lock ]]; then
  nix flake lock
  cp flake.lock /out/flake.lock
  exit
fi
test -s flake.lock
git -c user.name=fixture -c user.email=fixture@example.invalid commit -qm fixture
if [[ $1 == prepare ]]; then
  nix build --no-update-lock-file --no-link --print-out-paths .#boot >/out/boot
  if ((EUID == 0)); then
    # run.sh mounts these for parallel workers. Docker would create a missing one as root.
    mkdir -p /nix/var/nix/{temproots,profiles/per-user,gcroots/auto,gcroots/per-user}
    chown -R 1000:1000 /nix
    touch /nix/.office-dev-store
  fi
  exit
fi
if [[ $1 == update-input ]]; then echo "127.0.0.1 api.github.com github.com codeload.github.com static.rust-lang.org" >>/etc/hosts; fi
# Release downloads stay real; only GitHub's API is simulated here.
if [[ $1 == update-automatic ]]; then echo "127.0.0.1 api.github.com" >>/etc/hosts; fi
boot=${BOOT:?missing prepared tools}
chown -R 1000:1000 /src /home/dev
groups=(--clear-groups)
if [[ -c /dev/kvm ]]; then groups=(--groups "$("$boot/bin/stat" -c %g /dev/kvm)"); fi
exec "$boot/bin/setpriv" --reuid=1000 --regid=1000 "${groups[@]}" --reset-env \
  "$boot/bin/env" PATH="$boot/bin:/nix/var/nix/profiles/default/bin" HOME=/home/dev USER=dev NIX_CACHE_HOME="$NIX_CACHE_HOME" NIX_CONFIG="$NIX_CONFIG" \
  VM_POLICY="${VM_POLICY:-}" TCG_REASON="${TCG_REASON:-}" "$boot/bin/bash" nix/tests/lib.sh "$@"
