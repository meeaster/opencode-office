owner
cp "$TESTS/fixtures/lifecycle-office.nix" office.nix
with_opencode
cp -r "$TESTS/fixtures/third-party/skill" .
sed -i '/jobs.sample = {/i\    jobs.failure = { schedule = "daily"; command = "exit 23"; };' office.nix
git init -q --bare "$HOME/source.git"
git init -q "$HOME/upstream"
(cd "$HOME/upstream"; touch entry; commit entry; git push "$HOME/source.git" main)
sed -i '/jobs.failure =/a\    workspace.references.demo.url = "/home/dev/source.git"; references.refresh.enable = true;' office.nix
commit jobs
mkdir -p "$HOME/office"
activate
program=$(jq -r .jobPrograms.sample "$MANIFEST")
unit=$HOME/.config/systemd/user/office-personal-job-sample
grep -Fx 'Persistent=true' "$unit.timer"
grep -Fx 'OnCalendar=*-*-* *:*:00/15' "$unit.timer"
grep -F "/libexec/office-run-job sample --timer $program" "$unit.service"
grep -Fx 'OnCalendar=*-*-* 06:00:00 UTC' "$HOME/.config/systemd/user/office-personal-job-references-update.timer"
"$HOME/.nix-profile/libexec/office-run-job" references-update
test -f "$HOME/office/references/demo/entry"
pass "opt-in reference refresh installs the daily timer and runs manually"
"$HOME/.nix-profile/libexec/office-run-job" sample
test "$(wc -l <"$HOME/office/runs")" = 1
rc=0
"$HOME/.nix-profile/libexec/office-run-job" failure || rc=$?
test "$rc" = 23
pass "manual job in workspace with noninteractive PATH, Git identity and exact exit status"
mkdir -p "$HOME/.local/state/office/personal/approved"
if "$HOME/.nix-profile/libexec/office-run-job" sample --timer "$program"; then fail "timer not started"; fi
sed -i 's|date +%s|date +%F|' office.nix
activate
new=$(jq -r .jobPrograms.sample "$MANIFEST")
test "$new" != "$program"
echo '["office-personal-job-sample.timer"]' >"$HOME/.local/state/office/personal/approved/jobs"
if "$HOME/.nix-profile/libexec/office-run-job" sample --timer "$program"; then fail "changed script"; fi
rm "$HOME/.local/state/office/personal/approved/jobs"
pass "stale timer rejected even while job remains enabled"
sed -i '/jobs.sample = {/a\      enable = false;' office.nix
activate
if "$HOME/.nix-profile/libexec/office-run-job" sample; then fail "manual disabled"; fi
if "$HOME/.nix-profile/libexec/office-run-job" sample --timer "$program"; then fail "stale timer"; fi
test ! -e "$HOME/.config/systemd/user/office-personal-job-sample.timer"
test "$(wc -l <"$HOME/office/runs")" = 1
pass "disabled and stale job rejected; HM withdrew timer"
sed -i '/jobs.failure/d' office.nix
activate
if "$HOME/.nix-profile/libexec/office-run-job" failure; then fail "removed manual job"; fi
echo 'throw "project must not be evaluated"' >flake.nix
office release
test ! -e "$HOME/.local/state/office/machine.json"
test -s "$HOME/office/runs"
pass "removed job rejected; source-less release preserves job data"
