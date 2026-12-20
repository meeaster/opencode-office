#!/usr/bin/env bash
set -euo pipefail

preview=0
if [[ ${1:-} == --local-preview ]]; then
  [[ ${OFFICE_EVALS_VIEWER_LOCAL_PREVIEW:-0} == 1 && -z ${CI:-}${NIX_BUILD_TOP:-}${NIX_STORE:-}${IN_NIX_SHELL:-}${OFFICE_EVALS_VIEWER_RELEASE:-} ]] || exit 1
  preview=1
  shift
fi
if (( $# != 2 )); then
  echo "Usage: $0 [--local-preview] BUNDLE OUTPUT" >&2
  exit 2
fi
bundle=$1
out=$2
mkdir -p "$out/assets"
stage=$(mktemp -d "$out/.publish.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
if (( preview )); then
  # Keep the original manifest and immutable asset names from the private build.
  cp "$bundle"/{build.json,index.html} "$stage/"
  id=$(python3 - "$stage" <<'PY'
import json, pathlib, re, sys
root = pathlib.Path(sys.argv[1])
manifest = json.loads((root / "build.json").read_text())
key = manifest["buildId"]
if (manifest.get("admitted") is not False or not manifest.get("unadmitted")
        or not re.fullmatch("[a-f0-9]{64}", key)
        or f"./assets/{key}/app.{key}.wasm" not in (root / "index.html").read_text()):
    sys.exit("Expected a marked local preview")
print(key)
PY
  )
  cp -R "$bundle/assets/$id" "$stage/assets"
  test -s "$stage/assets/app.$id.wasm"
  test -s "$stage/assets/app.$id.js"
else
  # Include the HTML template and all relative imports in the same cache key.
  digest=$(cd "$bundle" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum)
  id=${digest%% *}
  cp -R "$bundle" "$stage/assets"
  mv "$stage/assets/app.js" "$stage/assets/app.$id.js"
  mv "$stage/assets/app_bg.wasm" "$stage/assets/app.$id.wasm"
  sed "s/__BUILD_ID__/$id/g" "$stage/assets/index.html" > "$stage/index.html"
  rm "$stage/assets/index.html"
  find "$stage/assets" -type f \( -name '*.wasm' -o -name '*.js' \) -exec gzip -nk -6 {} +
  printf '{"buildId":"%s"}\n' "$id" > "$stage/build.json"
fi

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
