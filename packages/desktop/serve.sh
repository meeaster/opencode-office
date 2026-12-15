#!/bin/bash
set -eu
export OFFICE_DESKTOP_LAUNCHER_PID=$$
cd ../../..
exec "$DESKTOP_LAUNCHER" --office "$PWD" applied command desktop serve
