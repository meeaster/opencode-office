#!/bin/bash
set -eu
root=$(dirname "$(readlink -f "$0")")
export LD_LIBRARY_PATH="$root/opt/rocm-7.2.4/lib:$root/opt/rocm/lib:/usr/lib/wsl/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export HSA_ENABLE_DXG_DETECTION=1 BAKU_GPU=1 BAKU_CYCLES_DEVICE=HIP
# Keep ba update's install link separate from this launcher.
export BAKU_INSTALL="$root/bin"
exec "${XDG_DATA_HOME:-$HOME/.local/share}/baku/current/bin/ba" "$@"
