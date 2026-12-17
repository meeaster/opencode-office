source /src/nix/modules/tools/npm.bash

test "$(zig-0.15 version)" = 0.15.2
timeout 30 termctrl show --wait-for 'PTY-42' -- bash -c 'echo PTY-42; read -r reply' >screen
grep -F PTY-42 screen
check terminal-control "capture a live terminal"
