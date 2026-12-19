owner
mkdir modules god-mode
echo original >god-mode/notes
echo original >modules/skill
cat >office.nix <<'NIX'
{ lib, ... }: {
  home = { username = "dev"; homeDirectory = "/home/dev"; stateVersion = "26.11"; };
  office.name = "personal";
  office.update = {
    directory = "/home/dev/candidate";
    workspace = {
      repository = "/home/dev/office-config";
      paths = [ "flake.nix" "flake.lock" "office.nix" "work.nix" "modules" ];
      push = "missing";
    };
    inputs.office = "fixture/never-query";
  };
  home.file."skill".text = builtins.readFile ./modules/skill;
  home.activation.record = lib.hm.dag.entryAfter [ "linkGeneration" ] ''
    echo activated >>/home/dev/switches
    if grep -qx broken /home/dev/skill; then exit 17; fi
  '';
}
NIX
commit initial
mkdir -p "$HOME/.local/state/office"
jq '.nodes.office.locked | {(.url+"#"+.rev):.narHash}' flake.lock >"$HOME/.local/state/office/owner-inputs.json"
chmod 600 "$HOME/.local/state/office/owner-inputs.json"
activate
office --help >"$HOME/help"
grep -Fx '  apply  update  up  down  status  check' "$HOME/help"
grep -Fx '  workspace  secrets' "$HOME/help"
test "$(grep -c '^  ' "$HOME/help")" = 2
office --help --all | grep -Fx '  apps  compose  opencode-desktop  policy  ready  references  release  run-job  seeds'
pass "daily and owner commands, expanded help"

echo edited >modules/skill
git add modules/skill
echo '# dirty' >>office.nix
touch modules/untracked
if office apply --check --json >"$HOME/result" 2>"$HOME/error"; then fail "accepted dirty paths"; fi
jq -e '.status == "conflict"' "$HOME/result"
for file in modules/skill office.nix modules/untracked; do grep -F "$file" "$HOME/error"; done
test ! -e "$HOME/candidate"
git restore office.nix
rm modules/untracked
commit edited
head=$(git rev-parse HEAD)
echo staged >god-mode/notes
git add god-mode/notes
echo dirty >>god-mode/notes
touch god-mode/untracked
git status --porcelain >"$HOME/before"
office apply --check --json >"$HOME/result" || { cat "$HOME/result"; fail "preview"; }
jq -e --arg head "$head" '.status=="available" and .workspace.commit==$head and (.changes|length)==1' "$HOME/result"
grep -qx original "$HOME/skill"
office apply --json | jq -e '.status=="applied"'
grep -qx edited "$HOME/skill"
office apply | jq -e '.status=="already current"'
test "$(wc -l <"$HOME/switches")" = 2
test "$(git rev-parse HEAD)" = "$head"
git status --porcelain | cmp - "$HOME/before"
test ! -e "$HOME/candidate/god-mode"
pass "offline admission, preview, switch and no-op with unrelated edits preserved"

echo broken >modules/skill
git commit -qm broken -- modules/skill
if office apply --json >"$HOME/result"; then fail "accepted failed activation"; fi
jq -e '.status=="failed, rolled back" and .phase=="activation"' "$HOME/result"
grep -qx edited "$HOME/skill"
pass "failed activation restores previous generation"
