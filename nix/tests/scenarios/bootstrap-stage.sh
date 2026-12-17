# Export only the already-present harness Nix and Bash closures. Never admit a release here.
cd /src
source nix/bootstrap/bootstrap.sh
seed
scratch=$(mktemp -d)
dir=$scratch/nix-$version-x86_64-linux
mkdir -p "$dir/store"
client=$(dirname "$(dirname "$(realpath "$(command -v nix)")")")
shell=$(dirname "$(dirname "$(realpath "$(command -v bash)")")")
[[ $client == /nix/store/*-nix-"$version" ]]
nix-store -qR "$client" "$shell" >"$scratch/paths"
mapfile -t paths <"$scratch/paths"
nix-store --dump-db "${paths[@]}" >"$dir/.reginfo"
cp -a "${paths[@]}" "$dir/store/"
echo "$shell/bin/bash" >"$scratch/shell"
tar -C "$scratch" -czf /out/fixture.tar.gz "${dir##*/}"
cp "$scratch/shell" /out/
pass "local Nix and builder staged for offline Debian fixture only"
