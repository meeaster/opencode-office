#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export CARGO_TARGET_DIR="$tmp/target"
: "${RUNE_SOURCE:?Set RUNE_SOURCE to the pinned Rune checkout}"

refuse() {
  local message=$1
  shift
  if env "$@" bash "$here/build.sh" "$tmp/viewer" >"$tmp/log" 2>&1; then
    echo "Unexpected build success: $*" >&2
    exit 1
  fi
  grep -F "$message" "$tmp/log" || { cat "$tmp/log"; exit 1; }
  test ! -e "$tmp/viewer"
}

unset OFFICE_EVALS_VIEWER_LOCAL_PREVIEW VIEWER_CARGO_HOME WASM_BINDGEN_ARCHIVE
refuse "Viewer build blocked"
export OFFICE_EVALS_VIEWER_LOCAL_PREVIEW=1
refuse "outside CI" CI=1
refuse "outside CI" OFFICE_EVALS_VIEWER_RELEASE=1
refuse "outside CI" NIX_BUILD_TOP="$tmp"

if (( $(date -u +%s) < $(date -ud '2026-12-22T05:59:02Z' +%s) )); then
  refuse "Rune preview age"
  echo "Preview compilation pending Rune eligibility" >&2
  exit 77
fi

bash "$here/build.sh" "$tmp/viewer"
python3 - "$tmp/viewer" <<'PY'
import json, pathlib, sys
root = pathlib.Path(sys.argv[1])
data = json.loads((root / "build.json").read_text())
assert data["admitted"] is False
assert set(data["unadmitted"]) == {"collection-receipts-skipped", "local-toolchain"}
key = data["buildId"]
assert (root / "assets" / key / f"app.{key}.wasm").read_bytes().startswith(b"\0asm")
PY
