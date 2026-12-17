source /src/nix/modules/tools/admit.bash
cd /src
jq -e --slurpfile reviewed nix/policy/releases.json 'all(.[]; . as $pin | $reviewed[0][$pin.url] == $pin)' nix/modules/tools/project-pins.json
nix print-dev-env --no-update-lock-file "$OFFICE" >"$HOME/project.env"
source "$HOME/project.env"
# Fixture provisioners supply a separately admitted offline mirror and store.
if [[ -d "$HOME/admitted-pnpm" ]]; then
  export XDG_CACHE_HOME="$HOME/admitted-pnpm/cache" XDG_DATA_HOME="$HOME/admitted-pnpm/data"
fi
if python3 nix/modules/tools/offline.py bash -eu >project.log 2>&1 <<'SCRIPT'
test "$(bun --version)" = "$(sed -n 's/^bun = "\(.*\)"/\1/p' mise.toml)"
test "$(pnpm --version)" = "$(sed -n 's/^pnpm = "\(.*\)"/\1/p' mise.toml)"
echo "PASS: exact project Bun and pnpm"
pnpm install --offline --frozen-lockfile
echo "PASS: frozen repository install"
bash bin/test ./src/features/machine/test/host-env.test.ts
SCRIPT
then
  cat project.log
  test -d "$HOME/admitted-pnpm" || fail "unexpected install without admitted offline store"
  grep -Fx 'PASS: frozen repository install' project.log
  pass "project unit file"
else
  cat project.log
  test ! -d "$HOME/admitted-pnpm" || fail "admitted offline store failed"
  grep -Fx 'PASS: exact project Bun and pnpm' project.log
  grep -F 'ERR_PNPM_NO_OFFLINE_META: Failed to resolve ' project.log | grep -F ' in package mirror '
  if grep -F 'PASS: frozen repository install' project.log; then fail "project unit failure"; fi
  pass "BLOCKED: missing admitted offline store $HOME/admitted-pnpm for pnpm-lock.yaml; install and unit file did not run to completion"
fi
