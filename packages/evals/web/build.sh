#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
rune=$(cd "${RUNE_SOURCE:?Set RUNE_SOURCE to the pinned Rune checkout}" && pwd)
revision=e323a403da718f63503731d787a38fae4de230af
if [[ $(git --no-lazy-fetch -C "$rune" rev-parse HEAD) != "$revision" ]]; then
  echo "Expected Rune $revision" >&2
  exit 1
fi
preview=${OFFICE_EVALS_VIEWER_LOCAL_PREVIEW:-0}
case "$preview" in
  0) ;;
  1)
    if [[ -n ${CI:-}${NIX_BUILD_TOP:-}${NIX_STORE:-}${IN_NIX_SHELL:-}${out:-}${OFFICE_EVALS_VIEWER_RELEASE:-} ||
          $# != 1 || $1 == -* || -e $1 || -L $1 || $(realpath -m "$1") == /nix/store/* ]]; then
      echo "Local preview needs one new private directory outside CI, release and Nix builds" >&2
      exit 1
    fi
    echo "Building an unadmitted local preview only" >&2
    export VIEWER_CARGO_HOME="${VIEWER_CARGO_HOME:-${CARGO_HOME:-$HOME/.cargo}}"
    ;;
  *) echo "Expected OFFICE_EVALS_VIEWER_LOCAL_PREVIEW=0 or 1" >&2; exit 1 ;;
esac
out=${1:-${OUT_DIR:-"$here/dist"}}
target=${CARGO_TARGET_DIR:-"$here/.build"}
mkdir -p "$target"
stage=$(mktemp -d "$(realpath "$target")/bundle.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
project="$stage/viewer"
mkdir "$project"

# Check collection evidence before running any build tool. Use fresh extraction
# to exclude local Rune edits, patched Cargo sources and prior build scripts.
python3 - "$here" "$revision" "$stage" <<'PY'
import datetime, hashlib, json, os, pathlib, shutil, sys, tomllib

here, revision, stage = sys.argv[1:]
here, stage = pathlib.Path(here), pathlib.Path(stage)
policy = here.parents[2] / "nix/policy"
def read(name):
    return json.loads((policy / name).read_bytes())

def require(ok, what):
    if not ok:
        sys.exit(f"Viewer build blocked: missing or invalid {what}. See docs/nix/services.md.")

def aged(when):
    return when and datetime.datetime.fromisoformat(when) <= datetime.datetime.now(datetime.UTC) - datetime.timedelta(hours=72)

def digest(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()

preview = os.environ.get("OFFICE_EVALS_VIEWER_LOCAL_PREVIEW") == "1"
if preview:
    # The local screening covered these exact locked inputs. A lock change
    # requires a new review even when Cargo has cached the replacements.
    require(digest(here / "Cargo.lock") == "42ecffc328ec11f30725da311766380f4b0fde0166f828903c8b0db81eb9215a",
            "screened preview Cargo.lock")
    # https://github.com/anomalyco/rune/actions/runs/50451728267
    # The owner waived the 72h age floor for this Rune revision on 2026-12-20; previews only.
    require(revision == "e323a403da718f63503731d787a38fae4de230af", "pinned Rune preview revision")
else:
    key = f"github:anomalyco/rune/{revision}"
    proof = read("verified.json").get(key, {})
    require(proof.get("kind") == "forge-event" and proof.get("reachable") and aged(proof.get("time")) and
            read("git.json").get(key) == {k:v for k,v in proof.items() if k != "reachable"},
            f"verified age and reachability for {key}")

    require(digest(policy / "ledger.json") == (policy / "ledger.sha256").read_text().strip(), "ledger checksum")
    ledger = read("ledger.json")
    sfw = read("sfw.json")["version"]
registry = "index.crates.io-1949cf8c6b5b557f"
require(os.getenv("VIEWER_CARGO_HOME"), "VIEWER_CARGO_HOME")
cache = pathlib.Path(os.environ["VIEWER_CARGO_HOME"]) / "registry"
dest = stage / "cargo/registry"
(dest / "cache" / registry).mkdir(parents=True)
for pin in tomllib.loads((here / "Cargo.lock").read_text())["package"]:
    if "source" not in pin:
        continue
    require(pin["source"] == "registry+https://github.com/rust-lang/crates.io-index", "registry")
    name, version = pin["name"], pin["version"]
    archive = f"{name}-{version}.crate"
    url = f"https://static.crates.io/crates/{name}/{archive}"
    if not preview:
        receipt = ledger.get(url, {})
        require(receipt.get("source") == "cargo" and receipt.get("name") == name and receipt.get("version") == version and
                receipt.get("url") == url and receipt.get("verdict") == "allowed" and
                receipt.get("sfw") == sfw and receipt.get("admitted") and aged(receipt.get("releaseDate")) and
                receipt.get("integrity") == pin["checksum"], f"Socket receipt for {archive}")
    path = dest / "cache" / registry / archive
    shutil.copyfile(cache / "cache" / registry / archive, path)
    require(digest(path) == pin["checksum"], archive)
shutil.copytree(cache / "index" / registry, dest / "index" / registry)

if not preview:
    version = "0.2.129"
    url = f"https://github.com/wasm-bindgen/wasm-bindgen/releases/download/{version}/wasm-bindgen-{version}-x86_64-unknown-linux-musl.tar.gz"
    release = read("releases.json").get(url, {})
    evidence = read("verified.json").get(url, {})
    require(evidence.get("kind") == "github-release-api-time" and aged(evidence.get("created")) and
            evidence.get("hash") == release.get("hash") and evidence.get("time") == release.get("releaseDate") and
            release.get("version") == version and release.get("url") == url and aged(release.get("releaseDate")),
            f"admission for {url}")
    require(os.getenv("WASM_BINDGEN_ARCHIVE"), "WASM_BINDGEN_ARCHIVE")
    shutil.copyfile(os.environ["WASM_BINDGEN_ARCHIVE"], stage / "bindgen.tar.gz")
    require(digest(stage / "bindgen.tar.gz") == release["hash"], "wasm-bindgen SHA-256")
PY

mkdir "$project/rune"
git --no-lazy-fetch -C "$rune" --no-replace-objects archive "$revision" | tar -x -C "$project/rune"
if [[ $preview == 1 ]]; then
  bindgen=$(command -v wasm-bindgen) || { echo "Local wasm-bindgen 0.2.129 required" >&2; exit 1; }
  [[ $("$bindgen" --version) == "wasm-bindgen 0.2.129" ]] || { echo "Expected wasm-bindgen 0.2.129" >&2; exit 1; }
else
  bindgen="$stage/wasm-bindgen"
  tar -xz -C "$stage" --strip-components=1 -f "$stage/bindgen.tar.gz" \
    wasm-bindgen-0.2.129-x86_64-unknown-linux-musl/wasm-bindgen
fi
cp "$here"/Cargo.{toml,lock} "$project/"
ln -s "$here/src" "$project/src"
(
  cd "$project"
  export CARGO_HOME="$stage/cargo"
  cargo build --locked --offline --target-dir "$stage/target" --target wasm32-unknown-unknown --release
)

bundle="$stage/dist"
"$bindgen" --target web --no-typescript --remove-name-section \
  --out-dir "$bundle" --out-name app "$stage/target/wasm32-unknown-unknown/release/evals_rune.wasm"
cp "$here/index.html" "$project"/rune/themes/opencode/assets/fonts/*-LICENSE.txt "$bundle/"
cp "$project/rune/LICENSE" "$bundle/Rune-LICENSE.txt"
cp "$here/OpenCode-LICENSE.txt" "$bundle/"
cp "$project/rune/THIRD_PARTY_NOTICES.md" "$bundle/Rune-THIRD-PARTY-NOTICES.txt"
for crate in "$stage"/cargo/registry/src/*/*; do
  for notice in "$crate"/{LICENSE,LICENCE,COPYING,NOTICE}*; do
    if [[ -f $notice ]]; then
      cp "$notice" "$bundle/$(basename "$crate")-$(basename "$notice").txt"
    fi
  done
done
if [[ $preview == 1 ]]; then
  # Publish the marker with the bundle, before a preview server can read it.
  private=$(mktemp -d "$(dirname "$out")/.viewer-preview.XXXXXXXX")
  trap 'rm -rf "$stage" "$private"' EXIT
  bash "$here/publish.sh" "$bundle" "$private"
  python3 - "$private/build.json" <<'PY'
import json, pathlib, sys
manifest = pathlib.Path(sys.argv[1])
data = json.loads(manifest.read_text())
data["admitted"] = False
data["unadmitted"] = ["rune-age-waived-by-owner", "collection-receipts-skipped", "local-toolchain"]
manifest.write_text(json.dumps(data) + "\n")
PY
  mv -T "$private" "$out"
else
  bash "$here/publish.sh" "$bundle" "$out"
fi
