owner
root=$HOME/office
repo=$root/repos/demo
ref=$root/references/example
up=$HOME/upstream
git init -q "$up"
(cd "$up" || exit; echo original >tracked; commit original; git branch topic; git branch stale)
git clone --bare -q "$up" "$HOME/up.git"
git -C "$up" remote add origin "$HOME/up.git"
cp office.nix empty
sed -i '$d' office.nix
cat >>office.nix <<'EOF'
  office.workspace = {
    repos.demo = { url = "/home/dev/up.git"; ref = "topic"; description = "Working copy"; };
    repos.local.description = "Private notes";
    references.example = { url = "/home/dev/up.git"; ref = "main"; description = "Example"; owner = "example-module"; };
    references.relative.url = "../../../up.git";
  };
}
EOF
instructions=$(nix build --no-update-lock-file --no-link --print-out-paths .#homeConfigurations.personal.config.office.agent.instructionsFile)
grep -Fx -- "- \`repos/demo/\`: Working copy (/home/dev/up.git)" "$instructions"
grep -Fx -- "- \`repos/local/\`: Private notes (local only)" "$instructions"
grep -Fx -- "- \`references/example/\`: Example (/home/dev/up.git)" "$instructions"
test "$(grep -Fc 'prefer the listed local checkout when it contains the requested revision' "$instructions")" = 1
pass "one local-first rule and declared origins for both inventories"
gen=$(build)
"$gen/activate"
test ! -e "$repo"
office references list | grep -F $'example\t/home/dev/up.git @ main\texample-module'
if office check >"$HOME/missing" 2>&1; then fail "missing reference passed check"; fi
office workspace sync
office check
test ! -e "$root/repos/local"
test "$(git -C "$repo" branch --show-current)" = topic
test "$(git -C "$ref" rev-parse --is-shallow-repository)" = true
test -z "$(git -C "$ref" branch --show-current)"
grep -x original "$root/references/relative/tracked"
pass "activation and list run no network; explicit clone, local only, shallow detached reference"
git -C "$repo" worktree add -q -b merged "$root/worktrees/done" origin/main
git -C "$repo" worktree add -q -b locked "$root/worktrees/keep" origin/main
git -C "$repo" worktree lock "$root/worktrees/keep"
git -C "$repo" worktree add -q -b dirty "$root/worktrees/active" origin/main
echo private >"$root/worktrees/active/local"
git -C "$repo" worktree add -q -b gone "$root/worktrees/gone" origin/main
rm -r "$root/worktrees/gone"
office workspace check 2>"$HOME/leftovers"
grep 'worktrees/done: .*merged into' "$HOME/leftovers"
grep 'worktrees/gone: prunable' "$HOME/leftovers"
if grep -E 'worktrees/(keep|active)' "$HOME/leftovers"; then fail "unsafe cleanup advice"; fi
pass "only merged clean unlocked and prunable worktrees reported"
(cd "$repo" || exit; echo local >tracked; commit local; echo staged >tracked; git add tracked; echo dirty >tracked; echo private >untracked)
git -C "$repo" config remote.origin.fetch '+refs/heads/*:refs/heads/*'
before=$(git -C "$repo" rev-parse HEAD)
old=$(git -C "$repo" rev-parse origin/main)
snapshot() {
  test "$(git -C "$repo" branch --show-current)" = topic
  test "$(git -C "$repo" rev-parse HEAD)" = "$before"
  sha256sum "$repo"/{.git/index,tracked,untracked} "$root/worktrees/active/local" | cmp - "$HOME/snapshot"
}
sha256sum "$repo"/{.git/index,tracked,untracked} "$root/worktrees/active/local" >"$HOME/snapshot"
(cd "$up" || exit; echo changed >tracked; commit changed; git tag new; git push -q origin main main:topic :stale --tags)
"$gen/activate"
snapshot
test "$(git -C "$repo" rev-parse origin/main)" = "$old"
office workspace sync
snapshot
test "$(git -C "$repo" rev-parse origin/main)" = "$(git -C "$up" rev-parse HEAD)"
test "$(git -C "$repo" rev-parse origin/stale)" = "$old"
test -z "$(git -C "$repo" tag -l new)"
grep -x changed "$ref/tracked"
pass "remote refs advance without prune, tags, local refspec, branch, index or file changes"
git -C "$ref" switch -qc mine
echo staged >"$ref/tracked"
git -C "$ref" add tracked
echo dirty >"$ref/tracked"
if office references update >"$HOME/error" 2>&1; then fail "overwrote dirty reference"; fi
grep 'dirty tracked reference' "$HOME/error"
test "$(git -C "$ref" branch --show-current)" = mine
git -C "$ref" show :tracked | grep -x staged
grep -x dirty "$ref/tracked"
pass "D10 refuses dirty tracked reference before refresh"
git -C "$ref" restore --staged --worktree tracked
git -C "$repo" config --unset remote.origin.url
cat >>"$repo/.git/config" <<'EOF'
[remote "origin"]
    url = https://user:dummy-canary@example.invalid/repo
EOF
(cd "$up" || exit; echo newest >tracked; commit newest; git push -q origin main)
if office workspace sync >"$HOME/error" 2>&1; then fail "mismatched origin"; fi
grep 'mismatched origin' "$HOME/error" >/dev/null
if grep -qFf <(printf '%s\n' dummy-canary) "$HOME/error"; then fail "credential leak"; fi
grep -x newest "$ref/tracked"
test "$(git -C "$ref" rev-parse mine)" = "$(git -C "$up" rev-parse HEAD~)"
git -C "$repo" remote set-url origin "$HOME/up.git"
git -C "$repo" config url."$up".insteadOf "$HOME/up.git"
if office workspace sync >"$HOME/error" 2>&1; then fail "accepted origin redirect"; fi
grep 'insteadOf' "$HOME/error"
git -C "$repo" config --unset url."$up".insteadOf
pass "redacted failure isolated to wrong origin; insteadOf rejected; reference branch retained"
mv "$repo" "$HOME/aside"
ln -s "$HOME/aside" "$repo"
if office workspace sync >"$HOME/error" 2>&1; then fail "followed checkout link"; fi
grep 'not a link' "$HOME/error"
unlink "$repo"
git clone -q --separate-git-dir="$HOME/foreign" "$HOME/up.git" "$repo"
if office workspace sync >"$HOME/error" 2>&1; then fail "accepted foreign metadata"; fi
grep 'metadata outside' "$HOME/error"
test ! -e "$HOME/foreign/FETCH_HEAD"
mv "$repo" "$HOME/separate"
mv "$HOME/aside" "$repo"
pass "redirected checkout and external Git metadata refused"
cp empty office.nix
activate
snapshot
test -z "$(office references list)"
grep -x newest "$ref/tracked"
"$gen/activate"
snapshot
office references list | grep example-module
pass "withdrawal and rollback retain owner bytes, worktrees and branches"
