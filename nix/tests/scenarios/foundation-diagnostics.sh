owner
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
