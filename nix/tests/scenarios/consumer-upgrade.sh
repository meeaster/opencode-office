# A small consumer moves from the last published release to this checkout by
# changing only its lock, keeps every owner override, and can go back.
pin=$TESTS/fixtures/previous-release.json
previous="github:meeaster/opencode-office/$(jq -er .rev "$pin")?narHash=$(jq -er '.narHash | @uri' "$pin")"
mkdir "$HOME/office-config"
cd "$HOME/office-config"
nix flake init -t "$previous"
git init -q
sed -i '/^      profiles = {/i\      local = { office.policy.sources.flakes = [ "file:///src" ]; };
  s/^      profiles = {/      profiles = builtins.mapAttrs (_: args: args \/\/ { modules = [ local ] ++ args.modules; }) {/' flake.nix
mkdir seeds
echo first >seeds/kept
echo first >seeds/edited
cat >office.nix <<'NIX'
{ lib, pkgs, ... }: {
  home = { username = "dev"; homeDirectory = "/home/dev"; stateVersion = "26.11"; };
  office = {
    name = lib.mkDefault "personal";
    catalog = [ "jq" "ripgrep" ];
    # An owner wrapper that carries only a version, as in nix/examples/personal.
    tools.jq.package = (pkgs.writeShellScriptBin "jq" ''
      exec ${pkgs.jq}/bin/jq --monochrome-output "$@"
    '') // { inherit (pkgs.jq) version; };
    seeds.notes.source = ./seeds;
    secretStore = { enable = true; entries."owner.KEY".file = true; };
    shell = { enable = true; editZshrc = true; plugins = [ "git" ]; theme = "disabled"; };
    cli.commands.hello = { description = "Owner command"; executable = pkgs.writeShellScript "hello" "echo hello"; };
  };
}
NIX
echo 'export FROM_OWNER=yes' >"$HOME/.zshrc"
commit consumer
nix flake lock --override-input office "$previous"
commit previous
before=$(build)
"$before/activate"
hash -r
echo mine >"$HOME/office/notes/edited"
office secrets init >/dev/null
printf kept | office secrets set owner.KEY
office check
jq -S '.tools | map_values({source, version})' "$MANIFEST" >"$HOME/tools-before"
pass "previous release $(jq -r .version "$pin") builds, activates and checks for a small consumer"

nix flake lock --override-input office "$OFFICE"
commit upgrade
test "$(git diff --name-only HEAD~1)" = flake.lock
after=$(build)
test "$after" != "$before"
"$after/activate"
hash -r
office check
owner_state() {
  grep -qx mine "$HOME/office/notes/edited"
  grep -qx first "$HOME/office/notes/kept"
  test "$(office secrets get owner.KEY)" = kept
  test "$(office hello)" = hello
  grep -qx 'export FROM_OWNER=yes' "$HOME/.zshrc"
  test "$(grep -c init.zsh "$HOME/.zshrc")" = 1
  grep -F -- --monochrome-output "$(readlink -f "$HOME/.nix-profile/bin/jq")"
  jq -e '.name == "personal"' "$HOME/.local/state/office/machine.json"
}
owner_state
office status --json | jq -e '.tools.jq.source == "configured"'
jq -S '.tools | map_values({source, version})' "$MANIFEST" | diff "$HOME/tools-before" - || echo "tool selection changed with the release"
jq -e '.tools | has("jq") and has("ripgrep")' "$MANIFEST"
pass "lock-only upgrade keeps the wrapper, edited seed, secret, shell line and owner command"

"$before/activate"
hash -r
office check
owner_state
pass "previous generation reactivates with the same owner state"