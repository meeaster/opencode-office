source /src/nix/modules/tools/admit.bash
cd /src
jq -e --slurpfile reviewed nix/policy/releases.json 'all(.[]; . as $pin | $reviewed[0][$pin.url] == $pin)' nix/modules/tools/project-pins.json
nix print-dev-env --no-update-lock-file "$OFFICE" >"$HOME/project.env"
source "$HOME/project.env"
python3 nix/modules/tools/offline.py bash -eu <<'SCRIPT'
test "$(bun --version)" = "$(sed -n 's/^bun = "\(.*\)"/\1/p' mise.toml)"
test "$(pnpm --version)" = "$(sed -n 's/^pnpm = "\(.*\)"/\1/p' mise.toml)"
SCRIPT
pass "exact project Bun and pnpm"
