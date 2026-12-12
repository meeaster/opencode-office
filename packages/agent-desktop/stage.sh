#!/usr/bin/env bash
set -euo pipefail
[[ $OFFICE_TOOL_NAME == agent-desktop-windows && $(uname -m) == x86_64 ]]
archive=$(python3 -c 'import json, sys; print(next(r["archive"] for r in json.load(open("releases.json")) if r["version"] == sys.argv[1]))' "$OFFICE_TOOL_VERSION")
asset="agent-desktop-v${OFFICE_TOOL_VERSION}-x86_64-pc-windows-msvc.tar.gz"
download=$(mktemp)
trap 'rm -f -- "$download"' EXIT
curl -fLsS --retry 2 --max-time 90 -o "$download" \
  "https://github.com/vercel-labs/agent-desktop/releases/download/v${OFFICE_TOOL_VERSION}/$asset"
printf '%s  %s\n' "$archive" "$download" | sha256sum -c
tar -xOf "$download" agent-desktop.exe > "$OFFICE_STAGE_DIR/agent-desktop.exe"
chmod 0755 "$OFFICE_STAGE_DIR/agent-desktop.exe"
printf 'mise staged Windows asset %s\n' "$asset"
