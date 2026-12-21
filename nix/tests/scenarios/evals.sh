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
jq -e '.services | has("evals-web") | not' "$MANIFEST"
skills=$(jq -er .opencodeConfig "$MANIFEST")/skills
test -s "$skills/eval-audit/SKILL.md"
test -s "$skills/eval-mine/SKILL.md"
test -s "$skills/eval-run/SKILL.md"
for file in .gitignore README.md FORMATS.md models/README.md process-references/default.md panels/default.yaml audits/roster.yaml; do
  test -f "$root/$file"
done
office check
pass "eval CLI, skills and seed files delivered"

pinned=$(nix eval --no-update-lock-file --raw .#homeConfigurations.personal.config.office.tools.opencode.package.outPath)/bin/opencode
test -x "$pinned"
OFFICE_EVALS_OPENCODE_BIN="$pinned" bun --no-install --no-env-file --config=/dev/null test /src/packages/evals/test/judge.integration.ts
pass "selected OpenCode serves isolated judges against the loopback fixture"
bash -x "$(command -v office-eval)" --help 2>"$HOME/eval.trace"
grep -Fx "+ export OFFICE_EVALS_OPENCODE_BIN=$pinned" "$HOME/eval.trace"
grep -Fx '+ export OFFICE_EVALS_DEFAULT_TIMEOUT=600' "$HOME/eval.trace"
pass "evals use the selected OpenCode binary and default timeout"

echo mine >"$root/README.md"
rm "$root/panels/default.yaml"
sed -i '2i\  office.opencode.environment = { LD_LIBRARY_PATH = "/fixture/lib"; OPENCODE_CLAUDE_PATH = "/fixture/claude"; OTHER_SETTING = "private"; };' office.nix
sed -i '2i\  office.evals.reserve.example-plan = "daily"; office.evals.subscriptionProviders = [ "example-plan" "second" ];' office.nix
sed -i '2i\  office.evals.web = { enable = true; port = 18789; serveHost = "viewer.example"; basePath = "/results"; webDir = "/home/dev/office/evals/test site"; };' office.nix
commit environment-and-web
activate
grep -Fx mine "$root/README.md"
test ! -e "$root/panels/default.yaml"
pass "reactivation preserves eval edits and deletions"
bash -x "$(command -v office-eval)" --help 2>"$HOME/env.trace"
grep -Fx '+ export OFFICE_EVALS_SUBSCRIPTION_PROVIDERS=example-plan,second' "$HOME/env.trace"
grep -Fx '+ export OFFICE_EVALS_RESERVE_EXAMPLE_PLAN=daily' "$HOME/env.trace"
grep -E '^\+ export LD_LIBRARY_PATH=/fixture/lib:/nix/store/[^:]+/lib(:|$)' "$HOME/env.trace"
grep -Fx '+ export OPENCODE_CLAUDE_PATH=/fixture/claude' "$HOME/env.trace"
if grep -E 'export (OTHER_SETTING|OPENCODE_CONFIG_DIR)=' "$HOME/env.trace"; then
  fail "inherited unrelated OpenCode settings"
fi
pass "evals forward only the configured library and Claude paths"

office-eval serve --help | grep -F 'office-eval serve'
unit=$(jq -er '.services."evals-web" | select(.afterUpgrade == "hold") | .unit' "$MANIFEST")
grep -Fx StartLimitBurst=3 "$unit"
jq -e '.checks."evals-web"' "$MANIFEST"
start=$(sed -n 's/^ExecStart=//p' "$unit")
ready=$(sed -n 's/^ExecStartPost=//p' "$unit")
grep -F -- 'office-eval serve --host 127.0.0.1 --port 18789' "$start"
start_web() {
  "$start" >"$HOME/evals-web.log" 2>&1 &
  pid=$!
  trap 'kill "$pid" 2>/dev/null || true' EXIT
}
stop_web() {
  kill "$pid"
  wait "$pid" || test "$?" = 143
  trap - EXIT
}
start_web
"$ready" || { cat "$HOME/evals-web.log"; fail "API-only readiness"; }
test "$(curl -sS -o "$HOME/hint" -w '%{http_code}' http://127.0.0.1:18789/results/)" = 503
grep -Fi 'build the viewer' "$HOME/hint"
stop_web
mkdir "$root/test site"
start_web
if "$ready"; then fail "empty viewer passed readiness"; fi
stop_web
pass "absent bundle allows API-only mode; an empty bundle fails readiness"
echo 'fixture site' >"$root/test site/index.html"
start_web
"$ready" || { cat "$HOME/evals-web.log"; fail "evals web readiness"; }
curl -fsS http://127.0.0.1:18789/results/ | grep -Fx 'fixture site'
curl -fsS http://127.0.0.1:18789/results/api/audits | jq -e '.audits == [] and (.roster | map(.role)) == ["auditor","auditor","auditor","checker","challenger"]'
stop_web
pass "held evals web unit serves the configured directory under the loopback base path"
start_web
"$ready"
curl -fsS -H 'Host: viewer.example' http://127.0.0.1:18789/results/api/health | jq -e '.ok'
test "$(curl -sS -H 'Host: other.example' -o /dev/null -w '%{http_code}' http://127.0.0.1:18789/results/api/health)" = 403
stop_web
pass "viewer reads accept only loopback and the configured Serve host"
