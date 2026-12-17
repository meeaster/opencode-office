mkdir "$HOME/guest"
vm=$(realpath "$gen/home-path")
source "$TESTS/fixtures/engine-session.bash"
truncate -s 8G "$HOME/disk"
"$vm/bin/mkfs.ext4" -q -F "$HOME/disk"
boot() {
  timeout 1500 "$vm/bin/guest" "$1" | stdbuf -oL tr -d '\r' | tee "$HOME/console"
  grep -qx GUEST-PASS "$HOME/console"
}
