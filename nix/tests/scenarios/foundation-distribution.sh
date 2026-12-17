owner
with_opencode
third_party
echo '{}' >local.nix
activate
jq -e '.tools == {} and .checks == {} and .agent == null and (.machine.managing | not)' "$MANIFEST"
! command -v ticker || fail "disabled ticker installed"
test ! -e "$HOME/.local/state/office/machine.json"
pass "importing a third-party module without enabling it contributes nothing"
cat >local.nix <<'NIX'
{ inputs, ... }: {
  imports = [ inputs.office.homeModules.ai-dev ];
  office.ticker.enable = true;
  office.claude.enable = false;
}
NIX
commit serverless
first=$(build)
activate
test "$(ticker)" = 1.0
test "$(opencode --version)" = "opencode v2.5.1"
jq -e '.services == {} and .agent.plugins == ["example.ticker"] and (.claude == null)' "$MANIFEST"
office check
pass "independent flake and local module extend a preset with serverless OpenCode"
(cd "$HOME/ticker"; sed -i 's/"1.0"/"1.1"/' module.nix; commit v2)
test "$(build)" = "$first"
nix flake update ticker
commit upgrade
test "$(git diff --name-only HEAD~1)" = flake.lock
activate
test "$(ticker)" = 1.1
pass "only the lock changes the selected version"
git revert --no-edit HEAD
test "$(build)" = "$first"
activate
test "$(ticker)" = 1.0
pass "lock revert rebuilds identical generation"
sed -i '/inputs.ticker.url/d;s/inputs.ticker.homeModules.default //' flake.nix
sed -i '/ticker.enable/d' local.nix
nix flake lock
commit withdraw
activate
! command -v ticker || fail "ticker still installed"
jq -e '.agent == {skills:[],plugins:[],mcp:[]} and .checks == {} and (.tools.ticker == null)' "$MANIFEST"
test ! -e "$(jq -r .opencodeConfig "$MANIFEST")/skills/ticker"
pass "removed flake withdraws tool, checks and contributions"
