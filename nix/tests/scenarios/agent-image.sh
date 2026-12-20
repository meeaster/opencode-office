owner
cp -R "$TESTS/fixtures/third-party/skill" .
cat >flake.nix <<'NIX'
{
  inputs.office.url = "github:meeaster/opencode-office";
  outputs = inputs@{ office, ... }: let
    bot = office.lib.mkOffice { inherit inputs; modules = [ office.homeModules.cloud-bot ./bot.nix ]; };
    image = office.lib.ociImage bot.pkgs bot;
  in {
    packages.x86_64-linux = { inherit image; inherit (image) prepare; config = bot.config.office.opencode.configDir; };
  };
}
NIX
cat >bot.nix <<'NIX'
{ ... }: {
  home.stateVersion = "26.11";
  office = {
    name = "bot";
    policy.sources.flakes = [ "file:///src" ];
    opencode.server = { stateDir = "/home/dev/state"; passwordSecret = "password"; };
    secrets.password.path = "/run/password";
    scratch.enable = true;
    skills.enable = true;
    agent.skills.ticker.source = ./skill;
    seeds."welcome.md".source = ./skill/SKILL.md;
  };
}
NIX
with_opencode bot.nix
commit bot
build_output() { nix build --no-update-lock-file --no-link --print-out-paths ".#$1"; }
image=$(build_output image)
test -x "$image"
nix-store -qR "$image" >closure
if grep -E "/[a-z0-9]+-(terminal-control|openwiki)-" closure; then fail "removed tool in bot"; fi
prepare=$(build_output prepare)
config=$(build_output config)
"$prepare"
"$prepare"
jq -e '.plugins | length == 2' "$config/opencode.json"
for plugin in scratch skills; do
  path=$(jq -er --arg suffix "/$plugin" '.plugins[].package | select(endswith($suffix))' "$config/opencode.json")
  [[ $path == "$HOME/state/office/applied/"* ]]
  test -s "$path/server.js"
done
cmp skill/SKILL.md "$HOME/state/work/welcome.md"
test -L "$HOME/state/work/.agents/skills/ticker"
cmp "$config/skills/ticker/SKILL.md" "$HOME/state/work/.agents/skills/ticker/SKILL.md"
pass "OCI stream builds; repeated startup delivers config targets, seeds and skill links on the volume"
sed -i '/scratch.enable/a\    opencode.projectConfig = true;' bot.nix
prepare=$(build_output prepare)
"$prepare"
cmp "$(build_output config)/opencode.json" "$HOME/state/office/opencode-config/opencode.json"
pass "project mode publishes the same external config during image preparation"
sed -i '/scratch.enable/a\    secretStore.enable = true;' bot.nix
if build_output image >error 2>&1; then fail "image accepted host secretStore"; fi
grep -F 'office.lib.ociImage: office.secretStore' error
pass "host secret delivery rejected at image build"
