#!/usr/bin/env bash
set -euo pipefail
[[ $OFFICE_TOOL_NAME == twg ]]
case $(uname -s) in Linux) os=linux ;; Darwin) os=darwin ;; *) echo "twg: no Atlassian binary for $(uname -s)" >&2; exit 1 ;; esac
case $(uname -m) in x86_64 | amd64) arch=x64 ;; aarch64 | arm64) arch=arm64 ;; *) echo "twg: no Atlassian binary for $(uname -m)" >&2; exit 1 ;; esac
asset="twg-$os-$arch-v$OFFICE_TOOL_VERSION"
curl -fLsS --retry 2 --max-time 600 -o "$OFFICE_STAGE_DIR/twg" "https://teamwork-graph.atlassian.com/cli/$asset"
chmod 0755 "$OFFICE_STAGE_DIR/twg"
printf 'staged %s\n' "$asset"
