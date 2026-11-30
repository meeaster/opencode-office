#!/bin/sh
# Upgrade the managed host's native OpenCode through the office's narrow service operation.
set -eu
exec "${OFFICE_CRON_COMMAND:-office}" --office "$PWD" host-opencode-upgrade
