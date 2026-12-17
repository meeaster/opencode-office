source /src/nix/modules/tools/admit.bash
cd /src
jq -e --slurpfile reviewed nix/policy/releases.json 'all(.[]; . as $pin | $reviewed[0][$pin.url] == $pin)' nix/modules/tools/project-pins.json
nix develop --no-update-lock-file "$OFFICE" --command python3 nix/modules/tools/offline.py bash -eu <<'SCRIPT'
test "$(bun --version)" = "$(sed -n 's/^bun = "\(.*\)"/\1/p' mise.toml)"
test "$(pnpm --version)" = "$(sed -n 's/^pnpm = "\(.*\)"/\1/p' mise.toml)"
echo "PASS: exact project Bun and pnpm"
pnpm install --offline --frozen-lockfile
echo "PASS: frozen repository install"
bash bin/test ./src/features/machine/test/host-env.test.ts
SCRIPT
pass "project unit file"
