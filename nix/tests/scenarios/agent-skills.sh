owner
third_party
mkdir -p custom
cp "$HOME/ticker/skill/SKILL.md" custom
sed -i 's/ticker/custom/g' custom/SKILL.md
cat >local.nix <<'NIX'
{ inputs, pkgs, ... }: {
  office = {
    ticker.enable = true;
    atlassian.enable = true;
    catalog = [ "twg" ];
    skills = {
      enable = true;
      sources = {
        custom.source = ./custom;
        # Exercise the real skills archive without realizing Blender.
        style-pack.source = "${import (inputs.office.outPath + "/nix/modules/baku/style-pack.nix") { inherit pkgs; }}";
        pinned.source = inputs.ticker.outPath + "/skill";
        optional = { enable = false; source = ./custom; };
      };
    };
    claude.enable = true;
    codex.enable = true;
  };
}
NIX
commit runtimes
activate
office-skills list | tee "$HOME/list"
grep -E '^optional[[:space:]]+disabled' "$HOME/list"
skills="$HOME/office/.agents/skills"
test -f "$skills/custom/SKILL.md" && test -f "$skills/pinned/SKILL.md" || fail "standalone skills"
test ! -e "$skills/optional"
for id in style-pack twg twg-jira twg-confluence; do
  grep -E "^$id[[:space:]]+enabled.*linked$" "$HOME/list"
  test -s "$skills/$id/SKILL.md"
done
test -s "$skills/style-pack/references/anatomy.md"
twg --version
pass "Baku style-pack and screened TWG skills discovered"
office check
pass "package, local and flake-pinned skills; disabled offer listed"
home=$(jq -r .codex.home "$MANIFEST")
office-codex --version
office-codex mcp list --json | jq -e 'any(.[]; .name == "ticker")'
test -s "$home/skills/pinned/SKILL.md"
grep -F 'Use ticker' "$home/AGENTS.md"
test ! -e "$HOME/.codex/config.toml"
pass "native Codex parses scoped MCP, config delivered without global settings"
mkdir "$HOME/bin"
cat >"$HOME/bin/claude" <<'SCRIPT'
#!/usr/bin/env bash
set -eu
test "$1" = --plugin-dir
test -f "$2/skills/custom/SKILL.md"
test "$3" = --mcp-config
jq -e '.mcpServers.ticker.command' "$4"
test "$5" = --append-system-prompt-file
grep 'Use ticker' "$6"
test "$7" = --settings
if [[ $8 != owner.json ]]; then
  grep -q 'claude-md-and-agents-md' "$8"
fi
test "${CLAUDE_CODE_PLUGIN_DIRS%%:*}" = owner
export CLAUDE_PLUGIN_ROOT=${CLAUDE_CODE_PLUGIN_DIRS##*:}
hook=$(jq -er '.hooks.SessionStart[0].hooks[0].command' "$CLAUDE_PLUGIN_ROOT/hooks/hooks.json")
bash -ec "$hook" | grep 'target path'
SCRIPT
chmod +x "$HOME/bin/claude"
(cd "$HOME/office"; export PATH=$HOME/bin:$PATH CLAUDE_CODE_PLUGIN_DIRS=owner
 office-claude --settings owner.json
 office-claude)
pass "Claude contract fixture retains owner settings"
rm "$skills/custom"
if office-skills check; then fail "missed drift"; fi
activate
test -f "$skills/custom/SKILL.md"
rm "$skills/custom"
mkdir "$skills/custom"
echo mine >"$skills/custom/SKILL.md"
if office-skills apply; then fail "overwrote replacement"; fi
pass "drift detected, missing link repaired and collision refused"
echo '{}' >local.nix
commit withdrawal
activate
test ! -e "$home/config.toml"
test ! -L "$skills/pinned"
test ! -L "$skills/ticker"
grep -Fx mine "$skills/custom/SKILL.md"
! command -v office-codex || fail "still installed"
! command -v office-claude || fail "still installed"
pass "withdrawal preserves owner replacement"
