# The staged collection is trusted test code. Refuse acquisition without its admission gate.
bun --no-install --no-env-file /src/nix/helper/main.ts policy admit /src --json >"$HOME/admission.json" || fail "collection admission required"
jq -e .ok "$HOME/admission.json"
cd /src
nix develop --no-update-lock-file "$OFFICE" --command python3 nix/modules/tools/offline.py bash -eu <<'SCRIPT'
test "$(bun --version)" = "$(sed -n 's/^bun = "\(.*\)"/\1/p' mise.toml)"
test "$(pnpm --version)" = "$(sed -n 's/^pnpm = "\(.*\)"/\1/p' mise.toml)"
echo "PASS: exact project Bun and pnpm"
pnpm install --offline --frozen-lockfile
echo "PASS: frozen repository install"
bash bin/test ./src/features/machine/test/host-env.test.ts
SCRIPT
pass "project unit file"
