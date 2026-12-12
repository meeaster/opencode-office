#!/bin/bash
set -eu
export OFFICE_DESKTOP_LAUNCHER_PID=$$
exec "$DESKTOP_LAUNCHER" --office "$(cd ../../.. && pwd)" applied desktop serve
