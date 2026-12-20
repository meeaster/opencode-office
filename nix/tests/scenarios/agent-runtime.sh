owner
with_opencode
third_party
cp -r "$TESTS/fixtures/agent-probe" probe
mkdir -p probe/data "$HOME/office/workflows/demo/skill" "$HOME/office/knowledge/articles"
echo first >probe/data/value
mkdir -p vendor/plugin deps/example
echo 'export const id = "vendor.example"' >deps/example/index.js
cat >vendor/plugin/index.ts <<'TS'
import { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { id } from "example"
export default Plugin.define({ id, effect: () => Effect.void })
TS
echo '# Discovery' >"$HOME/office/knowledge/articles/fixture.md"
printf '%s\n' '---' 'description: Demo fixture.' '---' 'Sample body' >"$HOME/office/workflows/demo/skill/SKILL.md"
umask 077
cat /proc/sys/kernel/random/uuid >"$HOME/private-marker"
jq -n --rawfile marker "$HOME/private-marker" '{probe:{local:"private-fixture",marker:$marker}}' >"$HOME/office/office.local.json"
cat > local.nix <<'NIX'
{ ... }: {
  office = {
    ticker.enable = true;
    secrets.server.path = "/home/dev/password";
    opencode = {
      enable = true;
      bundles.probe = { source = ./probe; origin = "local"; settings.version = "one"; assets = [ "data" ]; };
      bundles.vendor = { source = ./vendor; origin = "external"; id = "vendor.example"; dependencies = ./deps; };
      integration.enable = true;
      server = {
        enable = true;
        passwordSecret = "server";
        environment.OPENCODE_DISABLE_MODELS_FETCH = "1";
      };
    };
    skills.enable = true;
    fanout.enable = true;
    office.enable = true;
    knowledge.enable = true;
    workflows.enable = true;
    scratch.enable = true;
    worktrees.enable = true;
    warming.enable = true;
    artifact-share = { enable = true; url = "https://example.invalid/reports"; };
  };
}
NIX
commit plugins
umask 077
cat /proc/sys/kernel/random/uuid >"$HOME/password"
activate
office-instructions | grep -F "The OpenCode server runs in service mode: after a restart, interrupted turns and subagents resume automatically. Interrupted tool calls are cancelled, not replayed — check side effects before retrying, and check a subagent's status before re-prompting it."
pass "offline plugin build, activation and restart guidance"
office-workflows-check 2>"$HOME/workflow-warnings"
grep -F 'demo/skill/SKILL.md: missing README.md' "$HOME/workflow-warnings"
if grep -Fq 'Sample body' "$HOME/workflow-warnings"; then fail "workflow content in diagnostics"; fi
grep -q 'office.nix' "$(jq -r .applied "$MANIFEST")/office/package/skills/office/SKILL.md"
pass "workflow warnings without exposing content; scoped Nix guidance"
start() {
  local unit command
  unit=$(jq -r .services.opencode.unit "$MANIFEST")
  command=$(sed -n 's/^ExecStart=//p' "$unit")
  setsid "$command" >"$HOME/server.log" 2>&1 </dev/null &
  pid=$!
  trap 'kill -- -"$pid" 2>/dev/null || :' EXIT
  office check --wait --timeout 12 >"$HOME/ready.log" || { tail "$HOME/server.log"; return 1; }
  jq .loaded.skills "$HOME/ready.log"
}
start
test ! -f "$HOME/office/contract-error" || { cat "$HOME/office/contract-error"; fail contracts; }
jq -e '.blocked == "denied" and .allowed and .effect == "ask" and .hidden and
  .search[0].id == "demo" and (.search[0] | has("content") | not) and
  (.entries.knowledge | contains("fixture.md")) and (.entries.office | contains("/home/dev/office")) and
  (.entries["artifact-share"] | contains("share-artifact")) and
  .entries.scratch and .entries.worktrees' "$HOME/office/contracts.json"
pass "delivered workflow permission, inspect and search contracts; prompt guidance and knowledge index"
jq -e '.loaded | (.plugins | index("office.personal.probe")) and (.plugins | index("example.ticker")) and
  (.plugins | index("vendor.example")) and (.plugins | index("office.core.warming")) and
  (.skills | index("fixture-one-first")) and (.skills | index("write-workflow")) and
  (.skills | index("share-artifact")) and (.skills | index("fanout")) and
  (.skills | index("skill-creator")) and (.skills | index("knowledge-base"))' "$HOME/ready.log"
jq -e '.previous == null and .privateRead' "$HOME/office/probe.json"
office check
pass "real OpenCode loads scoped plugin IDs and discovers skills"
test "$(stat -c %a "$HOME/office/.office/runtime/settings.json")" = 600
grep -qFf "$HOME/private-marker" "$HOME/office/.office/runtime/settings.json"
bun --no-install --no-env-file --config=/dev/null -e '
  const read = async name => (await Bun.file(process.env.HOME + "/" + name).text()).trim()
  const password = await read("password")
  const marker = await read("private-marker")
  for (const route of ["config", "plugin", "skill"]) {
    const response = await fetch("http://127.0.0.1:4096/api/" + route, {
      headers: { authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64") }
    })
    if (!response.ok || (await response.text()).includes(marker)) process.exit(1)
  }'
ps axww -o args >"$HOME/args"
nix-store -qR "$(build)" >"$HOME/paths"
mapfile -t paths <"$HOME/paths"
if LC_ALL=C grep -raFl -f "$HOME/private-marker" -- "${paths[@]}" "$HOME/server.log" "$HOME/args"; then
  fail "private overlay entered the closure, logs or argv"
else
  test "$?" = 1
fi
pass "private overlay outside closure, API, logs and process arguments"
old=$(jq -r .applied "$MANIFEST")
chmod 644 "$old/probe/settings.json"
if office check; then fail "accepted world-readable retained settings"; fi
chmod 600 "$old/probe/settings.json"
office check
pass "retained private settings drift is reported"
sed -i 's/version = "one"/version = "two"/' local.nix
echo second >probe/data/value
commit update
activate
new=$(jq -r .applied "$MANIFEST")
test "$old" != "$new"
jq -e '.packages.probe.version == "two"' "$HOME/office/.office/runtime/settings.json" >/dev/null
jq -e '.packages.probe.version == "one"' "$old/probe/settings.json" >/dev/null
mkdir -p "$HOME/office/workflows/added/skill"
cp "$HOME/office/workflows/demo/skill/SKILL.md" "$HOME/office/workflows/added/skill/"
for i in {1..40}; do
  office status >"$HOME/status"
  jq -e '.running.loaded.skills | index("added")' "$HOME/status" >/dev/null && break
  sleep .25
done
jq -e --argjson pid "$pid" '.running | .pid == $pid and (.loaded.skills | index("added")) and
  (.loaded.skills | index("fixture-one-first")) and (.problems | length > 0)' "$HOME/status"
jq -e '.version == "one" and .asset == "first"' "$HOME/office/probe.json"
pass "live workflow discovery; held server still reads old settings and assets"
kill -- -"$pid"
wait "$pid" || :
start
jq -e '.previous == "one" and .version == "two" and .asset == "second"' "$HOME/office/probe.json"
jq -e '.loaded.skills | index("fixture-two-second")' "$HOME/ready.log"
pass "new server reads new generation and previous full-ID storage"
kill -- -"$pid"
wait "$pid" || :
trap - EXIT
echo '{}' >local.nix
commit withdraw
activate
jq -e '.packages == {}' "$HOME/office/.office/runtime/settings.json"
test -f "$old/probe/settings.json"
test -f "$HOME/office/knowledge/articles/fixture.md"
test -f "$HOME/office/workflows/demo/skill/SKILL.md"
pass "withdrawal removes current delivery, retains held data and owner content"
