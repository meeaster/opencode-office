owner
cp "$TESTS"/fixtures/engine-{vm.nix,init.sh} .
cp "$TESTS/fixtures/engine-reboot.nix" office.nix
commit reboot
gen=$(build)
sed -i s/approved-A/pending-B/ office.nix
v2=$(build)
sed -i '/jobs.daily = {/a\      enable = false;' office.nix
disabled=$(build)
source "$TESTS/fixtures/engine-run.bash"
cp "$TESTS/fixtures/engine-manager.bash" "$HOME/guest/manager"
cp "$TESTS/fixtures/engine-reboot.bash" "$HOME/guest/run"
printf 'gen=%s\nv2=%s\ndisabled=%s\nphase=1\n' "$gen" "$v2" "$disabled" >"$HOME/guest/inputs"
boot 2030-01-01T09:00:00
sed -i s/phase=1/phase=2/ "$HOME/guest/inputs"
boot 2030-01-01T15:00:00
