# A real realization, separate from cheap evaluation and the installer recorder.
# Use only the harness store and client. Do not run the installer or activate.
cd /src
source nix/bootstrap/bootstrap.sh
seed
revision=$(git rev-parse HEAD)
content=$(git archive --format=tar HEAD | sha256sum)
review="$revision:${content%% *}"
mkdir -m700 "$state" "$runtime"
cp "$here/nix.conf" "$state/nix.conf"
export HOME="$runtime" NIX_USER_CONF_FILES="$state/nix.conf"
settings
build
outputs >"$state/installed"
verify_generation
"$state/helper/bin/gh" --version | grep "^gh version "
jq -e '.name == "personal" and .machine.managing == false and .services == {} and .tools == {}' "$manifest"
test ! -e "$owner/.local/share/office/current.json"
pass "real seed builds with locked helper and Home Manager, without activation"
