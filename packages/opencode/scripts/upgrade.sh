#!/bin/sh
set -eu
# Screen the native updater and activate it according to the last synced server policy.
exec "${OFFICE_CRON_COMMAND:-office}" --office "$PWD" applied command opencode upgrade
