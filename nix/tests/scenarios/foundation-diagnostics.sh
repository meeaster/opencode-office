owner
with_opencode
third_party
cp "$TESTS/fixtures/providers.nix" .
git add providers.nix
refuse() {
  local why=$1 needle=$2
  printf '{ pkgs, ... }: { imports = [ ./providers.nix ]; office = { %s }; }\n' "$3" >local.nix
  if build >"$HOME/error" 2>&1; then fail "accepted $why"; fi
  grep -F "$needle" "$HOME/error" || { tail -20 "$HOME/error"; fail "$why: expected $needle"; }
  pass "$why"
}
refuse typo 'office.ticker.enabel' 'ticker.enabel = true;'
refuse type 'office.opencode.server.port' 'opencode.server.port = "4096";'
refuse missing 'enable a provider' 'transcription.enable = true;'
refuse ambiguous 'choose one provider' 'transcription = { enable = true; providers = { a = "one"; b = "two"; }; };'
refuse withdrawn 'select an enabled provider' 'transcription = { enable = true; providers.a = "one"; use = "b"; };'
refuse conflict 'conflicting definition values' 'ticker.enable = true; agent.skills.ticker.source = ./providers.nix; opencode.enable = true;'
grep -F 'office.agent.skills.ticker.source' "$HOME/error"
refuse disabled 'requires office.opencode.enable' 'opencode.server.enable = true;'
refuse password 'passwordSecret' 'opencode = { enable = true; server.enable = true; };'
refuse secret 'office.secrets.token.path' 'secrets.token.path = "/nix/store/example";'
refuse secret-path 'office.secrets.token.path' 'secrets.token.path = ./providers.nix;'
refuse mcp-secret 'declare office.secrets.token' 'agent.mcp.demo = { command = [ "demo" ]; secretEnv.TOKEN = "token"; };'
refuse name 'office.name' 'name = "Bad Office";'
refuse stale-job 'stale override' 'jobs.withdrawn.schedule = "daily";'
refuse stale-tool 'stale override' 'tools.jq.hold = "1";'
refuse floor 'needs >= 99' 'tools.jq = { bins = [ "jq" ]; floors.example = "99"; };'
refuse executable 'no executable absent' 'tools.jq = { bins = [ "absent" ]; floors.example = "1"; };'
echo '{ office.ticker.enable = true; }' >local.nix
build 2>"$HOME/warning"
grep 'no runtime enabled' "$HOME/warning"
pass "optional consumer warns and still builds"

refuse evals-web 'requires office.evals.enable' 'evals.web.enable = true;'
for bad in 'port = 0' 'basePath = "/../results"' 'webDir = "relative"'; do
  refuse "$bad" "office.evals.web.${bad%% *}" "opencode.enable = true; evals = { enable = true; web = { enable = true; $bad; }; };"
done
refuse reserve 'office.evals.reserve' 'opencode.enable = true; evals = { enable = true; reserve.example = "sometimes"; };'
refuse fanout 'office.fanout requires office.opencode.enable' 'fanout.enable = true;'
refuse warming 'office.warming requires office.opencode.enable' 'warming.enable = true;'
refuse integration 'office.opencode.integration requires office.opencode.enable' 'opencode.integration.enable = true;'
refuse maintenance 'knowledge.maintenance requires office.opencode.enable' 'knowledge = { enable = true; maintenance.enabled = true; };'
cat >local.nix <<'NIX'
{ office = {
  claude.enable = true;
  knowledge.enable = true;
  scratch.enable = true;
  worktrees.enable = true;
  workflows.enable = true;
  artifact-share = { enable = true; url = "https://example.invalid"; };
}; }
NIX
activate 2>"$HOME/optional"
for name in scratch knowledge worktrees workflows artifact-share; do
  grep -F "office.$name: plugin undelivered" "$HOME/optional"
done
jq -e '.opencode == null and .checks.worktrees and .checks.workflows' "$MANIFEST"
test -s "$HOME/office/knowledge/origins.md"
test -s "$(jq -er .claude.configDir "$MANIFEST")/skills/knowledge-base/SKILL.md"
office-artifacts --settings | jq -e '.url == "https://example.invalid"'
pass "Claude-only office keeps standalone contributions and names undelivered plugins"
