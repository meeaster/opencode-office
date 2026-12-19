#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
rune=$(cd "${RUNE_SOURCE:?Set RUNE_SOURCE to a Rune checkout}" && pwd)
out=${1:-${OUT_DIR:-"$here/dist"}}
target=${CARGO_TARGET_DIR:-"$here/.build"}
mkdir -p "$target"
project="$target/viewer"
mkdir -p "$project"
stage=$(mktemp -d "$target/bundle.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT

# Cargo path dependencies cannot interpolate environment variables.
cp "$here"/Cargo.{toml,lock} "$project/"
ln -sfn "$rune" "$project/rune"
ln -sfn "$here/src" "$project/src"
cargo build --locked --manifest-path "$project/Cargo.toml" --target-dir "$target" \
  --target wasm32-unknown-unknown --release

bundle="$stage/dist"
wasm-bindgen --target web --no-typescript --remove-name-section \
  --out-dir "$bundle" --out-name app "$target/wasm32-unknown-unknown/release/evals_rune.wasm"
cp "$here/index.html" "$rune"/themes/opencode/assets/fonts/*-LICENSE.txt "$bundle/"
find "$bundle" -type f \( -name '*.wasm' -o -name '*.js' \) -exec gzip -nk -6 {} +
mkdir -p "$out"
cp -R "$bundle/." "$out/"
