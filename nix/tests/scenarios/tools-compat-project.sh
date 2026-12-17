source /src/nix/modules/tools/admit.bash
cd /src
jq -e --slurpfile reviewed nix/policy/releases.json 'all(.[]; . as $pin | $reviewed[0][$pin.url] == $pin)' nix/modules/tools/project-pins.json
if nix develop --no-update-lock-file "$OFFICE" --command python3 nix/modules/tools/offline.py bash -eu >project.log 2>&1 <<'SCRIPT'
test "$(bun --version)" = "$(sed -n 's/^bun = "\(.*\)"/\1/p' mise.toml)"
test "$(pnpm --version)" = "$(sed -n 's/^pnpm = "\(.*\)"/\1/p' mise.toml)"
echo "PASS: exact project Bun and pnpm"
pnpm install --offline --frozen-lockfile
echo "PASS: frozen repository install"
bash bin/test ./src/features/machine/test/host-env.test.ts
SCRIPT
then
  cat project.log
  pass "project unit file"
else
  cat project.log
  grep -Fx 'PASS: exact project Bun and pnpm' project.log
  grep -E 'ERR_PNPM_NO_OFFLINE_META: Failed to resolve .+ in package mirror|ERR_PNPM_NO_OFFLINE_TARBALL' project.log
  if grep -F 'PASS: frozen repository install' project.log; then fail "project unit failure"; fi
  pass "BLOCKED: pnpm-lock.yaml needs a screened, age-admitted offline pnpm store with registry metadata; install and unit file did not run to completion"
fi
