#!/bin/sh
set -eu
exec "${OFFICE_CRON_COMMAND:-office}" --office "$PWD" applied host-opencode-upgrade
