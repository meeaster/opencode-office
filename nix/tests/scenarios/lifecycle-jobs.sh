owner
cp "$TESTS/fixtures/lifecycle-office.nix" office.nix
cp -r "$TESTS/fixtures/third-party/skill" .
sed -i '/jobs.sample = {/i\    jobs.failure = { schedule = "daily"; command = "exit 23"; };' office.nix
commit jobs
mkdir -p "$HOME/office"
activate
program=$(jq -r .jobPrograms.sample "$MANIFEST")
office run-job sample
test "$(wc -l <"$HOME/office/runs")" = 1
rc=0
office run-job failure || rc=$?
test "$rc" = 23
pass "manual job in workspace with noninteractive PATH, Git identity and exact exit status"
if office run-job sample --timer "$program"; then fail "timer not started"; fi
sed -i '/jobs.sample = {/a\      enable = false;' office.nix
activate
if office run-job sample; then fail "manual disabled"; fi
if office run-job sample --timer "$program"; then fail "stale timer"; fi
test ! -e "$HOME/.config/systemd/user/office-personal-job-sample.timer"
test "$(wc -l <"$HOME/office/runs")" = 1
pass "disabled and stale job rejected; HM withdrew timer"
sed -i '/jobs.failure/d' office.nix
activate
if office run-job failure; then fail "removed manual job"; fi
echo 'throw "project must not be evaluated"' >flake.nix
office release
test ! -e "$HOME/.local/state/office/machine.json"
test -s "$HOME/office/runs"
pass "removed job rejected; source-less release preserves job data"
