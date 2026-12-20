#!/usr/bin/env bash
set -euo pipefail

bundle=$1
out=$2
# Include the HTML template and all relative imports in the same cache key.
digest=$(cd "$bundle" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum)
id=${digest%% *}
mkdir -p "$out/assets"
stage=$(mktemp -d "$out/.publish.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
cp -R "$bundle" "$stage/assets"
mv "$stage/assets/app.js" "$stage/assets/app.$id.js"
mv "$stage/assets/app_bg.wasm" "$stage/assets/app.$id.wasm"
sed "s/__BUILD_ID__/$id/g" "$stage/assets/index.html" > "$stage/index.html"
rm "$stage/assets/index.html"
find "$stage/assets" -type f \( -name '*.wasm' -o -name '*.js' \) -exec gzip -nk -6 {} +
printf '{"buildId":"%s"}\n' "$id" > "$stage/build.json"

exec 9<"$out"
flock -x 9

# Publish complete files by rename. Only announce a build once Reload can load it.
if [[ ! -d "$out/assets/$id" ]]; then
  mv -T "$stage/assets" "$out/assets/$id"
fi
mv -T "$stage/index.html" "$out/index.html"
mv -T "$stage/build.json" "$out/build.json"

# A republished hash becomes current again. Keep two earlier bundles for open tabs.
touch "$out/assets/$id"
kept=0
while read -r _ hash; do
  [[ "$hash" != "$id" && "$hash" =~ ^[0-9a-f]{64}$ ]] || continue
  if (( ++kept > 2 )); then
    rm -rf -- "$out/assets/$hash"
  fi
done < <(find "$out/assets" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %f\n' | LC_ALL=C sort -nr)
