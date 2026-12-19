owner
with_opencode
sed -i '2i\  office.opencode.enable = true;' office.nix
commit opencode
activate
root=$HOME/office/evals
skills=$(jq -er .opencodeConfig "$MANIFEST")/skills
if command -v office-eval; then fail "office-eval installed by default"; fi
test ! -e "$skills/eval-audit"
test ! -e "$skills/eval-mine"
test ! -e "$skills/eval-run"
test ! -e "$root"
pass "evals disabled by default"

sed -i '2i\  office.evals.enable = true;' office.nix
commit evals
activate
office-eval --help | grep -w audit
office-eval audit --format json | jq -e '.runIds == [] and .models == []'
skills=$(jq -er .opencodeConfig "$MANIFEST")/skills
test -s "$skills/eval-audit/SKILL.md"
test -s "$skills/eval-mine/SKILL.md"
test -s "$skills/eval-run/SKILL.md"
for file in .gitignore README.md models/README.md process-references/default.md panels/default.yaml; do
  test -f "$root/$file"
done
office check
pass "eval CLI, skills and seed files delivered"

pinned=$(nix eval --no-update-lock-file --raw .#homeConfigurations.personal.config.office.tools.opencode.package.outPath)/bin/opencode
test -x "$pinned"
bash -x "$(command -v office-eval)" --help 2>"$HOME/eval.trace"
grep -Fx "+ export OFFICE_EVALS_OPENCODE_BIN=$pinned" "$HOME/eval.trace"
grep -Fx '+ export OFFICE_EVALS_DEFAULT_TIMEOUT=600' "$HOME/eval.trace"
pass "evals use the selected OpenCode binary and default timeout"

echo mine >"$root/README.md"
rm "$root/panels/default.yaml"
sed -i '2i\  office.opencode.environment = { LD_LIBRARY_PATH = "/fixture/lib"; OPENCODE_CLAUDE_PATH = "/fixture/claude"; OTHER_SETTING = "private"; };' office.nix
commit environment
activate
grep -Fx mine "$root/README.md"
test ! -e "$root/panels/default.yaml"
pass "reactivation preserves eval edits and deletions"
bash -x "$(command -v office-eval)" --help 2>"$HOME/env.trace"
grep -Fx '+ export LD_LIBRARY_PATH=/fixture/lib' "$HOME/env.trace"
grep -Fx '+ export OPENCODE_CLAUDE_PATH=/fixture/claude' "$HOME/env.trace"
if grep -E 'export (OTHER_SETTING|OPENCODE_CONFIG_DIR)=' "$HOME/env.trace"; then
  fail "inherited unrelated OpenCode settings"
fi
pass "evals forward only the configured library and Claude paths"
