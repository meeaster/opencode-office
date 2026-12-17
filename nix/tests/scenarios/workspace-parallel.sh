owner
root=$HOME/office
git init -q "$HOME/source"
(cd "$HOME/source"; echo one >file; commit one)
git clone -q --bare "$HOME/source" "$HOME/origin"
mkdir -p "$root/repos"
a=$root/repos/a
b=$root/repos/b
git clone -q "$HOME/origin" "$a"
git clone -q "$HOME/origin" "$b"
git -C "$a" worktree add -q -b linked "$root/repos/c"
sed -i '$d' office.nix
cat >>office.nix <<'EOF'
  office.workspace.repos = {
    a.url = "/home/dev/origin";
    b.url = "/home/dev/origin";
    c.url = "/home/dev/origin";
  };
}
EOF
activate
git -C "$HOME/source" commit -qm two --allow-empty
git -C "$HOME/source" push -q "$HOME/origin" main
# The first writer of a's shared ref store must rendezvous with b, never c.
mkfifo "$HOME/ready"
cat >"$HOME/upload-a" <<'EOF'
#!/bin/sh
set -eu
mkdir "$HOME/writing" || { touch "$HOME/overlap"; exit 1; }
trap 'rmdir "$HOME/writing"' EXIT
if [ ! -e "$HOME/first" ]; then
  touch "$HOME/first"
  read -r other <"$HOME/ready"
fi
echo a >>"$HOME/calls"
git-upload-pack "$@"
EOF
cat >"$HOME/upload-b" <<'EOF'
#!/bin/sh
set -eu
echo b >"$HOME/ready"
exec git-upload-pack "$@"
EOF
chmod +x "$HOME"/upload-?
git -C "$a" config remote.origin.uploadpack "$HOME/upload-a"
git -C "$b" config remote.origin.uploadpack "$HOME/upload-b"
timeout 15 office workspace sync
test ! -e "$HOME/overlap"
test "$(wc -l <"$HOME/calls")" = 2
for checkout in "$a" "$b"; do
  test "$(git -C "$checkout" rev-parse origin/main)" = "$(git -C "$HOME/source" rev-parse HEAD)"
done
pass "fetches sharing refs serialize; unrelated fetches rendezvous in parallel"
