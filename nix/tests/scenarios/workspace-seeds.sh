owner
mkdir -p "$HOME/office" seeds
cd "$HOME/office"
echo v1 >identical
echo owner >different
cd -
default_seeds='office.seeds = { notes.source = ./seeds; identical.source = ./seeds/auto; different.source = ./seeds/auto; handoff = { source = ./seeds/auto; owner = "initial"; }; };'
declare_seed() {
  cat >office.nix <<EOF
{ ... }: {
  home = { username = "dev"; homeDirectory = "/home/dev"; stateVersion = "26.11"; };
  office.name = "${1:-personal}";
  ${2-$default_seeds}
}
EOF
}
version() {
  for file in auto edit deleted; do echo "$1" >"seeds/$file"; done
  chmod +x seeds/auto
}
version v1
declare_seed
commit first
first=$(build)
"$first/activate"
root=$HOME/office
store=$root/.office/seeds
receipt=$store/receipts.json
test -x "$root/notes/auto" && test -w "$root/notes/auto" && test ! -L "$root/notes/auto" || fail "copy mode"
jq -e '.receipts.identical.existing and .receipts.different.existing' "$receipt"
pass "writable executable copy; identical and different owner files never adopted"
echo mine >"$root/notes/edit"
rm "$root/notes/deleted"
version v2
commit second
second=$(build)
"$second/activate"
grep -x v2 "$root/notes/auto"
grep -x mine "$root/notes/edit"
grep -x v1 "$root/identical"
grep -x owner "$root/different"
test ! -e "$root/notes/deleted"
grep -x v2 "$store/$(jq -r '.receipts["notes/deleted"].sha256' "$receipt")"
"$HOME/.nix-profile/libexec/office-seeds" diff | grep -F 'pending notes/edit'
"$HOME/.nix-profile/libexec/office-seeds" diff notes/edit >"$HOME/diff"
grep -x '+v2' "$HOME/diff"
grep -x '+mine' "$HOME/diff"
test "$(grep -cx -- '-v1' "$HOME/diff")" = 2
"$HOME/.nix-profile/libexec/office-seeds" diff identical | grep 'manual review'
pass "untouched update, deleted receipt advances, two-sided pending diff and manual review"
"$HOME/.nix-profile/libexec/office-seeds" settle notes/edit
"$HOME/.nix-profile/libexec/office-seeds" diff | grep 'No seeds'
grep -x mine "$root/notes/edit"
"$first/activate"
grep -x v1 "$root/notes/auto"
test ! -e "$root/notes/deleted"
grep -x mine "$root/notes/edit"
"$HOME/.nix-profile/libexec/office-seeds" diff notes/edit | grep -x '+v1'
pass "settle preserves edits; rollback tracks only untouched content"
base=$(jq -r '.receipts["notes/edit"].sha256' "$receipt")
cp "$receipt" "$HOME/saved"
echo corrupt >"$store/$base"
if "$HOME/.nix-profile/libexec/office-seeds" settle notes/edit >"$HOME/error" 2>&1; then fail "settled corrupt base"; fi
grep 'corrupt stored seed' "$HOME/error"
cmp "$HOME/saved" "$receipt"
echo v2 >"$store/$base"
pass "corrupt original blocks settlement"
declare_seed personal 'office.seeds = { notes.source = ./seeds; handoff = { source = ./seeds/auto; owner = "replacement"; }; };'
activate
grep -x v1 "$root/handoff"
jq -e '.receipts.handoff.existing and (.receipts.identical == null)' "$receipt"
pass "new claimant cannot replace prior owner's file"
cp "$receipt" "$HOME/saved"
declare_seed other
if activate >"$HOME/error" 2>&1; then fail "second office took over seeds"; fi
grep 'another office owns' "$HOME/error"
cmp "$HOME/saved" "$receipt"
pass "second office cannot take over this workspace's receipts"
declare_seed personal ''
activate
jq -e '.receipts == {}' "$receipt"
grep -x mine "$root/notes/edit"
test ! -e "$root/notes/deleted"
declare_seed other 'office.dir = "/home/dev/other"; office.seeds."notes/edit".source = ./seeds/edit;'
activate
grep -x v2 "$HOME/other/notes/edit"
grep -x mine "$root/notes/edit"
pass "withdrawal keeps files; second office has independent receipts"
ln -s "$HOME" "$root/link"
declare_seed personal 'office.seeds = { aaa.source = ./seeds/edit; "link/escape".source = ./seeds/edit; };'
if activate >"$HOME/error" 2>&1; then fail "accepted symlink"; fi
grep 'expected a directory' "$HOME/error"
test ! -e "$HOME/escape"
test ! -e "$root/aaa"
declare_seed personal 'office.seeds = { aaa.source = ./seeds/edit; more.source = ./seeds; "more/edit".source = ./seeds/edit; };'
if activate >"$HOME/error" 2>&1; then fail "accepted duplicate"; fi
grep 'duplicate seed destination' "$HOME/error"
test ! -e "$root/aaa"
pass "unsafe parent and directory overlap rejected before any seed write"
