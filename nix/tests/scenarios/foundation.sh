nix flake check --no-update-lock-file "$OFFICE"
git -C /src diff --exit-code -- flake.lock
pass "collection builds from committed lock"
owner
git diff --exit-code HEAD~1 -- flake.nix office.nix
nix flake check --no-update-lock-file
build
git diff --exit-code
test ! -e "$MANIFEST"
pass "new consumer outside collection, frozen build without activation"
# Use an independent local input when removing the lock: never resolve the
# unpublished upstream branch while proving that a fresh lock is refused.
sed -i 's|github:meeaster/opencode-office|git+file:///src|' flake.nix
rm flake.lock
if build >"$HOME/missing" 2>&1; then fail "missing lock accepted"; fi
cat "$HOME/missing"
grep -Ei 'lock file.*(changes|update|modifications)|--no-update-lock-file' "$HOME/missing"
git restore flake.nix flake.lock
pass "frozen build refuses missing lock"
hm switch --flake .#personal --no-update-lock-file
hash -r
office check
test ! -e "$HOME/.local/state/office/machine.json"
! command -v opencode || fail "unexpected OpenCode"
! command -v claude || fail "unexpected Claude"
jq -e '.services == {} and .tools == {} and .machine.managing == false' "$MANIFEST"
pass "empty office has no agents or claim"
activate work
jq -e '.name == "work" and .services == {} and .tools.ripgrep.bins.rg' "$MANIFEST"
rg --version
! command -v opencode || fail "unexpected OpenCode"
jq -e '.name == "work"' "$HOME/.local/state/office/machine.json"
pass "agent-free work consumer activates separately"
if activate personal >"$HOME/claim" 2>&1; then fail "second office replaced claim"; fi
grep 'office release' "$HOME/claim"
pass "claim rejects takeover"
