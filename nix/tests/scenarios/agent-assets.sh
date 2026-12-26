owner
with_opencode
third_party
cat >local.nix <<'NIX'
{ inputs, lib, ... }:
let
  root = inputs.office.outPath + "/packages";
  withPlugin = lib.filter (name: builtins.pathExists (root + "/${name}/plugin/index.ts"))
    (lib.attrNames (builtins.readDir root));
in {
  office = {
    opencode = {
      enable = true;
      bundles = lib.genAttrs withPlugin (_: {});
    };
    office.enable = true;
    artifact-share = {
      enable = true;
      title = "Review site";
      url = "https://example.invalid/reports";
    };
    worktrees.enable = true;
    knowledge = {
      enable = true;
      maintenance = {
        enabled = true;
        models = { coordinator = "test/coordinator"; writer = "test/writer"; investigator = "test/investigator"; };
      };
    };
    warming = { enable = true; models."test/model".cacheTTL = "4m30s"; };
    fanout.enable = true;
  };
}
NIX
commit assets
activate
root="$HOME/office"
delivery=$(jq -r .applied "$MANIFEST")
count=0
for plugin in /src/packages/*/plugin/index.ts; do
  name=$(basename "$(dirname "$(dirname "$plugin")")")
  test -s "$delivery/$name/server.js"
  count=$((count+1))
done
echo "built $count plugins"
test "$count" -ge 14
office check
pass "all collection plugin entrypoints bundled with frozen host externals"
jq -e '.experimental.codemode_agents and .experimental.subagent_depth == 2 and
  .worktree.directory == "/home/dev/office/worktrees"' "$(jq -r .opencodeConfig "$MANIFEST")/opencode.json"
python3 "$delivery/knowledge/package/maintenance/review.py" models | jq -e '.writer == "test/writer"'
mkdir -p "$root/knowledge"
if [[ ! -e "$root/knowledge/origins.md" ]]; then cp -r "$(jq -r .seeds.knowledge "$MANIFEST")/." "$root/knowledge/"; fi
bun "$delivery/knowledge/package/skills/knowledge-base/scripts/kb.mjs" check "$root/knowledge"
office-instructions "$root/repos/example" | grep 'Office root'
test -z "$(office-instructions "$HOME")"
if office-instructions | grep -F 'server runs in service mode'; then fail "serverless restart advice"; fi
pass "knowledge scanner models and provenance checker, guidance scope and fanout flags"
dir="$HOME/.local/share/rune-opencode.stable/plugins/office-warming"
grep -Fx 'id = "office-warming"' "$dir/plugin.toml"
test -s "$dir/init.js"
test -s "$dir/icons/flame.svg"
pass "activation installs the warming desktop plugin, entry and icon"
test ! -e "$root/artifacts/AGENTS.md"
mkdir -p "$root/artifacts/report"
printf '# Sample report\n\nBody.\n' >"$root/artifacts/report/index.md"
office-artifacts --settings | jq -e '.theme == "paper"'
office-artifacts "$HOME/preview"
office-artifacts --prepare
bun --no-install --no-env-file --config=/dev/null "$root/.github/artifact-share/scripts/build-site.ts" "$HOME/prepared" --prepared
grep -q 'Review site' "$HOME/prepared/index.html"
grep -q 'Sample report' "$HOME/prepared/report/index.html"
cmp "$HOME/preview/report/index.html" "$HOME/prepared/report/index.html"
if office-artifacts --prepare; then fail "replaced owner snapshot"; fi
pass "preview, prepare and standalone Pages build; existing snapshot preserved"
repo="$root/repos/sample"
git init -q "$repo"
git -C "$repo" commit -qm init --allow-empty
git -C "$repo" update-ref refs/remotes/origin/main HEAD
git -C "$repo" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main
for branch in clean dirty locked; do
  git -C "$repo" worktree add -q -b "$branch" "$root/worktrees/$branch"
done
git -C "$repo" worktree lock "$root/worktrees/locked"
touch "$root/worktrees/dirty/untracked"
office-worktrees 2>"$HOME/left"
grep 'worktrees/clean' "$HOME/left"
if grep -E '/(dirty|locked)' "$HOME/left"; then fail "unsafe cleanup suggestion"; fi
test -f "$root/worktrees/dirty/untracked"
pass "only clean merged unlocked worktree reported, all preserved"
