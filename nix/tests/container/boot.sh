#!/usr/bin/env bash
set -euo pipefail
export NIX_CONFIG=$'experimental-features = nix-command flakes\nbuild-users-group =\nsandbox = false\nwarn-dirty = false\nflake-registry =\nnix-path =\nuse-registries = false'
export NIX_CACHE_HOME=/nix/office-cache
if [[ $1 == prepare || $1 == lock ]]; then
  mkdir -p "$NIX_CACHE_HOME"; chown -R 0:0 "$NIX_CACHE_HOME"
fi
export PATH=/nix/var/nix/profiles/default/bin:$PATH
echo 'dev:x:1000:1000::/home/dev:/bin/bash' >> /etc/passwd
echo 'dev:x:1000:' >> /etc/group
mkdir -p /home/dev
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
  chown -R 1000:1000 /nix
  exit
fi
if [[ $1 == update-input ]]; then echo "127.0.0.1 api.github.com github.com codeload.github.com static.rust-lang.org" >>/etc/hosts; fi
boot=${BOOT:?missing prepared tools}
chown -R 1000:1000 /src /home/dev
exec "$boot/bin/setpriv" --reuid=1000 --regid=1000 --clear-groups --reset-env \
  "$boot/bin/env" PATH="$boot/bin:/nix/var/nix/profiles/default/bin" HOME=/home/dev USER=dev NIX_CACHE_HOME="$NIX_CACHE_HOME" NIX_CONFIG="$NIX_CONFIG" \
  "$boot/bin/bash" nix/tests/lib.sh "$@"
